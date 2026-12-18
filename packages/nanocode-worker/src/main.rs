mod gate;

use std::{
    env,
    num::NonZeroU32,
    path::PathBuf,
    pin::Pin,
    process::ExitCode,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    task::{Context, Poll},
    time::Duration,
};

use gate::{GateMode, JsonlSink, ReadOnlyExecTool, ReadOnlyGate};
use nanocode::{
    Model, PromptRequest, Thinking, Tools,
    codex::{OpenAi, OpenAiAuth, transport::ResponsesTransport},
    tools::ToolExposure,
};
use nanocode_backend_codex::BuilderBackend;
use nanocode_code_mode::code_mode::LocalCells;
use nanocode_http::layer::{Body, BoxFuture, Error as HttpError, Layer, Next, Request, Response};
use nanocode_sync::Stream;
use serde_json::json;

#[cfg(unix)]
unsafe extern "C" {
    fn umask(mask: u32) -> u32;
}

struct FailFastLayer {
    failed: Arc<AtomicBool>,
}

impl FailFastLayer {
    fn new() -> Self {
        Self {
            failed: Arc::new(AtomicBool::new(false)),
        }
    }
}

struct FailFastBody {
    inner: Body,
    failed: Arc<AtomicBool>,
    saw_completed: bool,
    tail: Vec<u8>,
}

impl Stream for FailFastBody {
    type Item = Result<Vec<u8>, HttpError>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        match self.inner.as_mut().poll_next(cx) {
            Poll::Pending => Poll::Pending,
            Poll::Ready(Some(Ok(chunk))) => {
                if !self.saw_completed {
                    self.tail.extend_from_slice(&chunk);
                    if self.tail.windows(18).any(|w| w == b"response.completed") {
                        self.saw_completed = true;
                        self.tail.clear();
                    } else if self.tail.len() > 64 {
                        let keep = self.tail.len() - 32;
                        self.tail.drain(..keep);
                    }
                }
                Poll::Ready(Some(Ok(chunk)))
            }
            Poll::Ready(Some(Err(err))) => {
                self.failed.store(true, Ordering::SeqCst);
                Poll::Ready(Some(Err(err)))
            }
            Poll::Ready(None) => {
                if !self.saw_completed {
                    self.failed.store(true, Ordering::SeqCst);
                }
                Poll::Ready(None)
            }
        }
    }
}

struct EmptyBody;

impl Stream for EmptyBody {
    type Item = Result<Vec<u8>, HttpError>;

    fn poll_next(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        Poll::Ready(None)
    }
}

impl Layer for FailFastLayer {
    fn send<'a>(&'a self, request: Request, next: Next<'a>) -> BoxFuture<'a, Result<Response, HttpError>> {
        let failed = Arc::clone(&self.failed);
        Box::pin(async move {
            if failed.load(Ordering::SeqCst) {
                return Err(HttpError::new("fail-fast: prior HTTP attempt failed"));
            }
            match next.send(request).await {
                Ok(mut resp) => {
                    let code = resp.status.as_u16();
                    if code == 401 || code == 403 || code == 407 {
                        failed.store(true, Ordering::SeqCst);
                        return Ok(resp);
                    }
                    let inner = std::mem::replace(&mut resp.body, Box::pin(EmptyBody));
                    resp.body = Box::pin(FailFastBody {
                        inner,
                        failed,
                        saw_completed: code != 200,
                        tail: Vec::new(),
                    });
                    Ok(resp)
                }
                Err(err) => {
                    failed.store(true, Ordering::SeqCst);
                    Err(err)
                }
            }
        })
    }
}

struct CliArgs {
    model: String,
    workspace: PathBuf,
    base_url: Option<String>,
    timeout_secs: u64,
    thinking: Option<Thinking>,
    prompt: String,
}

fn parse_thinking(raw: &str) -> Result<Thinking, String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "none" => Ok(Thinking::None),
        "low" => Ok(Thinking::Low),
        "medium" => Ok(Thinking::Medium),
        "high" => Ok(Thinking::High),
        "xhigh" => Ok(Thinking::Xhigh),
        other => Err(format!("unsupported --thinking '{other}'")),
    }
}

fn parse_args() -> Result<CliArgs, String> {
    let mut args = env::args().skip(1);
    let mut model = String::from("gpt-6.3-astra");
    let mut workspace = env::current_dir().map_err(|err| format!("cwd: {err}"))?;
    let mut base_url: Option<String> = None;
    let mut timeout_secs: u64 = 120;
    let mut thinking: Option<Thinking> = None;
    let mut positional: Vec<String> = Vec::new();
    let mut after_sep = false;

    while let Some(arg) = args.next() {
        if after_sep {
            positional.push(arg);
            continue;
        }
        match arg.as_str() {
            "--" => after_sep = true,
            "--model" | "-m" => {
                model = args.next().ok_or("--model requires a value")?;
            }
            "--cd" | "-C" => {
                workspace = PathBuf::from(args.next().ok_or("--cd requires a path")?);
            }
            "--base-url" => {
                base_url = Some(args.next().ok_or("--base-url requires a URL")?);
            }
            "--timeout-secs" => {
                let raw = args.next().ok_or("--timeout-secs requires a number")?;
                timeout_secs = raw
                    .parse()
                    .map_err(|_| format!("invalid --timeout-secs '{raw}'"))?;
            }
            "--thinking" | "-t" => {
                let raw = args.next().ok_or("--thinking requires a value")?;
                thinking = Some(parse_thinking(&raw)?);
            }
            "--help" | "-h" => {
                println!("Usage: infinite-nanocode-worker [--model MODEL] [--cd DIR] [--base-url URL] [--timeout-secs N] [--thinking LEVEL] -- PROMPT");
                std::process::exit(0);
            }
            other if other.starts_with('-') => {
                return Err(format!("unknown option '{other}'"));
            }
            _ => positional.push(arg),
        }
    }

    let prompt = positional.join(" ");
    if prompt.trim().is_empty() {
        return Err("missing prompt".to_owned());
    }

    Ok(CliArgs {
        model,
        workspace,
        base_url,
        timeout_secs,
        thinking,
        prompt,
    })
}

fn resolve_api_key() -> Result<String, String> {
    env::var("OPENAI_API_KEY")
        .ok()
        .map(|v| v.trim().to_owned())
        .filter(|v| !v.is_empty())
        .ok_or_else(|| "missing required OPENAI_API_KEY (subscriptions are disabled)".to_owned())
}

fn build_gated_tools(
    workspace: PathBuf,
    gate: Arc<ReadOnlyGate>,
    sink: Arc<JsonlSink>,
) -> Result<Tools, String> {
    Tools::builder()
        .without_defaults()
        .tool_with_exposure(
            ReadOnlyExecTool::new(workspace, gate, sink),
            ToolExposure::CodeModeOnly,
        )
        .code_mode_host(LocalCells::new())
        .build()
        .map_err(|err| format!("failed to build gated tools: {err}"))
}

fn main() -> ExitCode {
    #[cfg(unix)]
    unsafe {
        umask(0o077);
    }

    let args = match parse_args() {
        Ok(args) => args,
        Err(err) => {
            eprintln!("infinite-nanocode-worker: {err}");
            return ExitCode::from(2);
        }
    };

    let api_key = match resolve_api_key() {
        Ok(key) => key,
        Err(err) => {
            eprintln!("infinite-nanocode-worker: {err}");
            return ExitCode::from(2);
        }
    };

    let runtime = match nanocode_executor::Builder::new_multi_thread()
        .worker_threads(2)
        .build()
    {
        Ok(rt) => rt,
        Err(err) => {
            eprintln!("infinite-nanocode-worker: executor init failed: {err}");
            return ExitCode::from(1);
        }
    };

    match runtime.block_on(run_worker(args, api_key)) {
        Ok(()) => ExitCode::SUCCESS,
        Err(WorkerError::Timeout(msg)) => {
            eprintln!("infinite-nanocode-worker: {msg}");
            ExitCode::from(124)
        }
        Err(WorkerError::Failed(msg)) => {
            eprintln!("infinite-nanocode-worker: {msg}");
            ExitCode::from(1)
        }
    }
}

enum WorkerError {
    Timeout(String),
    Failed(String),
}

impl From<String> for WorkerError {
    fn from(value: String) -> Self {
        Self::Failed(value)
    }
}

async fn run_worker(args: CliArgs, api_key: String) -> Result<(), WorkerError> {
    let sink = Arc::new(JsonlSink::new("infinite-nanocode-worker"));
    let gate = Arc::new(ReadOnlyGate::new(GateMode::ReadOnly));
    let model: Model = args
        .model
        .parse()
        .map_err(|err| format!("invalid model '{}': {err}", args.model))?;

    let mut openai_builder = OpenAi::builder(OpenAiAuth::api_key(api_key))
        .transport(ResponsesTransport::Https)
        .max_attempts(NonZeroU32::new(1).expect("nonzero"))
        .http_layer(FailFastLayer::new());

    let base_url = args
        .base_url
        .or_else(|| env::var("OPENAI_BASE_URL").ok().filter(|v| !v.trim().is_empty()));
    if let Some(url) = base_url {
        openai_builder = openai_builder.api_base_url(url);
    }

    let openai = openai_builder
        .build()
        .map_err(|err| format!("openai client init failed: {err}"))?;

    let tools = build_gated_tools(args.workspace.clone(), Arc::clone(&gate), Arc::clone(&sink))?;

    let mut builder = openai
        .into_builder()
        .stateless_http()
        .headless(true)
        .model(model)
        .workspace(args.workspace)
        .tools(tools);

    if let Some(thinking) = args.thinking {
        builder = builder.thinking(thinking);
    }

    let (agent, mut agent_events) = builder
        .build()
        .map_err(|err| format!("agent build failed: {err}"))?;

    let turn = agent
        .prompt(PromptRequest::new(args.prompt.as_str()))
        .await
        .map_err(|err| format!("prompt failed: {err}"))?;

    let turn_control = turn.control();
    let aborted_reason = Arc::new(std::sync::Mutex::new(None::<String>));
    let aborted_reason_task = Arc::clone(&aborted_reason);
    let sink_events = Arc::clone(&sink);
    let event_task = nanocode_executor::spawn(async move {
        while let Some(event) = agent_events.recv().await {
            let value = serde_json::to_value(&event)
                .unwrap_or_else(|_| json!({ "raw": format!("{event:?}") }));
            let event_type = value
                .get("type")
                .and_then(|v| v.as_str())
                .unwrap_or("agent.event")
                .to_owned();
            if event_type == "model.attempt.failed" {
                let msg = value
                    .get("error")
                    .and_then(|v| v.as_str())
                    .or_else(|| {
                        value
                            .get("payload")
                            .and_then(|p| p.get("error"))
                            .and_then(|v| v.as_str())
                    })
                    .unwrap_or("model attempt failed")
                    .to_owned();
                if let Ok(mut guard) = aborted_reason_task.lock()
                    && guard.is_none()
                {
                    *guard = Some(msg);
                }
                let _ = turn_control.cancel().await;
                sink_events.emit(&event_type, value);
                continue;
            }
            sink_events.emit(&event_type, value);
            if matches!(event_type.as_str(), "run.completed" | "run.failed") {
                break;
            }
        }
    });

    let deadline = Duration::from_secs(args.timeout_secs);
    let run_future = async {
        let result = turn.result().await;
        let _ = agent.shutdown().await;
        drop(agent);
        event_task
            .await
            .map_err(|err| format!("event stream task failed: {err}"))?;
        if sink.write_failed() {
            return Err("stdout JSONL write failed".to_owned());
        }
        if let Ok(guard) = aborted_reason.lock()
            && let Some(reason) = guard.as_ref()
        {
            return Err(format!("fail-fast abort: {reason}"));
        }
        result.map_err(|err| format!("turn failed: {err}"))
    };

    let outcome = nanocode_executor::timeout(deadline, run_future)
        .await
        .map_err(|_| WorkerError::Timeout(format!("worker timed out after {}s", args.timeout_secs)))?;

    outcome.map(|_| ()).map_err(WorkerError::Failed)
}
