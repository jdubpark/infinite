use std::{
    env, fs,
    io::{self, Read, Write},
    num::NonZeroU32,
    path::Path,
    process::ExitCode,
};

use nanocode::{Model, Thinking, Tools, tools::ToolExposure};
use nanocode_backend_codex::OpenAi;
use nanocode_backend_codex_client::{
    ContentItem, MessagePhase, MessageRole, OpenAiAuthMode, ResponseEvent, ResponseItem,
    ToolDefinition,
    auth::{ChatGptLogin, load_chatgpt_auth},
    responses::{ItemStatus, StrictJsonSchema},
    transport::ResponsesTransport,
};
use nanocode_sync::{Stream, StreamExt, oneshot};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

type Result<T> = std::result::Result<T, &'static str>;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Review {
    system: String,
    prompt: String,
    schema: Value,
}

fn review_schema(schema: Value) -> Result<StrictJsonSchema> {
    let properties = schema["properties"]
        .as_object()
        .ok_or("missing review properties")?;
    let required = schema["required"]
        .as_array()
        .ok_or("missing required fields")?;
    if schema["type"] != "object"
        || schema["additionalProperties"] != false
        || !properties.contains_key("verdict")
        || !properties.contains_key("note")
        || properties.len() != required.len()
        || properties
            .keys()
            .any(|key| !required.iter().any(|name| name.as_str() == Some(key.as_str())))
    {
        return Err("expected a strict review schema");
    }
    Ok(StrictJsonSchema::new("permission_review", schema))
}

fn reviewer_tools() -> Result<Vec<ToolDefinition>> {
    let tools = Tools::builder()
        .without_defaults()
        .exposure(ToolExposure::DirectOnly)
        .build()
        .map_err(|_| "could not build reviewer tools")?
        .with_background_jobs(false);
    definitions(&tools)
}

fn definitions(tools: &Tools) -> Result<Vec<ToolDefinition>> {
    if tools.exposure() != ToolExposure::DirectOnly
        || tools.workspace_enabled()
        || tools.web_search_enabled()
        || tools.image_generation_enabled()
        || tools.background_jobs_enabled()
        || tools.workspace_source().is_some()
        || tools.has_code_mode_host()
        || tools.code_mode_executors().is_some()
        || tools.has_dynamic_providers()
        || !tools.attachable_providers().is_empty()
    {
        return Err("unexpected reviewer tool source");
    }
    let definitions: Vec<_> = tools
        .registered_tools()
        .map(|tool| tool.definition())
        .collect();
    if !definitions.is_empty() {
        return Err("unexpected reviewer tools");
    }
    Ok(definitions)
}

fn emit(event: Value) -> Result<()> {
    let mut out = io::stdout().lock();
    writeln!(out, "{event}")
        .and_then(|()| out.flush())
        .map_err(|_| "could not write reviewer event")
}

const REVIEWER_MARKER: &str = "infinite_nanocode_reviewer";

#[cfg(unix)]
fn check_auth_file(path: &Path, login: bool) -> Result<()> {
    use std::os::unix::fs::MetadataExt;
    let filename = path.file_name().and_then(|name| name.to_str());
    if !path.is_absolute()
        || filename.is_none_or(|name| name.eq_ignore_ascii_case("auth.json"))
        || path.components().any(|c| {
            c.as_os_str()
                .to_str()
                .is_some_and(|part| part.eq_ignore_ascii_case(".codex"))
        })
    {
        return Err("use a dedicated absolute reviewer auth path distinct from auth.json");
    }
    let uid = unsafe { libc::geteuid() };
    let private = |meta: &fs::Metadata, mode: u32| meta.uid() == uid && meta.mode() & 0o777 == mode;
    let parent = path.parent().ok_or("missing auth directory")?;
    let home = env::home_dir().and_then(|home| home.canonicalize().ok());
    if home.is_some_and(|dir| dir.starts_with(parent)) {
        return Err("use a dedicated auth directory outside the home directory root");
    }
    if parent.canonicalize().as_deref().ok() != Some(parent) {
        return Err("use the absolute physical path to the private auth directory");
    }
    for ancestor in parent.ancestors().skip(1) {
        let meta = fs::symlink_metadata(ancestor).map_err(|_| "unreadable login directory")?;
        let shared_temp = meta.uid() == 0 && meta.mode() & 0o1000 != 0;
        if !meta.is_dir()
            || (meta.uid() != 0 && meta.uid() != uid)
            || (meta.mode() & 0o022 != 0 && !shared_temp)
        {
            return Err("unsafe parent of the reviewer login directory");
        }
    }
    let dir = fs::symlink_metadata(parent).map_err(|_| "create a private auth directory first")?;
    if !dir.is_dir() || !private(&dir, 0o700) {
        return Err("the reviewer needs an owner-only auth directory");
    }
    let file = match fs::symlink_metadata(path) {
        Ok(file) => file,
        Err(err) if login && err.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(_) => return Err("reviewer login required"),
    };
    if !file.is_file() || file.nlink() != 1 || !private(&file, 0o600) {
        return Err("the reviewer needs a private regular auth file");
    }
    let bytes = fs::read(path).map_err(|_| "unreadable reviewer login")?;
    let doc: Value = serde_json::from_slice(&bytes).map_err(|_| "invalid reviewer login")?;
    if doc[REVIEWER_MARKER] != true
        || doc["auth_mode"] != "chatgpt"
        || !doc["OPENAI_API_KEY"].is_null()
        || !doc["personal_access_token"].is_null()
    {
        return Err("the reviewer requires its own ChatGPT login");
    }
    Ok(())
}

#[cfg(not(unix))]
fn check_auth_file(_: &Path, _: bool) -> Result<()> {
    Err("reviewer auth file permissions require a Unix host")
}

#[cfg(unix)]
fn publish_login(path: &Path, staged: &Path) -> Result<()> {
    use std::os::unix::fs::OpenOptionsExt;
    let bytes = fs::read(staged).map_err(|_| "missing ChatGPT login")?;
    let mut doc: Value = serde_json::from_slice(&bytes).map_err(|_| "invalid ChatGPT login")?;
    if doc["auth_mode"] != "chatgpt" {
        return Err("expected ChatGPT login");
    }
    doc[REVIEWER_MARKER] = json!(true);
    let mut file = fs::File::create(staged).map_err(|_| "could not mark reviewer login")?;
    serde_json::to_writer(&mut file, &doc).map_err(|_| "could not mark reviewer login")?;
    file.sync_all().map_err(|_| "could not sync reviewer login")?;
    check_auth_file(staged, false)?;
    let mut lock_path = path.as_os_str().to_owned();
    lock_path.push(".lock");
    let lock = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(lock_path)
        .map_err(|_| "could not open reviewer login lock")?;
    lock.try_lock().map_err(|_| "reviewer login is busy")?;
    check_auth_file(path, true)?;
    fs::rename(staged, path).map_err(|_| "could not publish reviewer login")?;
    check_auth_file(path, false)
}

#[cfg(unix)]
async fn login(path: &Path) -> Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let staging = tempfile::tempdir_in(path.parent().ok_or("missing auth directory")?)
        .map_err(|_| "could not create private login directory")?;
    fs::set_permissions(staging.path(), fs::Permissions::from_mode(0o700))
        .map_err(|_| "could not secure login directory")?;
    let staged = staging.path().join("login.json");
    let flow = ChatGptLogin::start_with_paste_fallback(&staged)
        .await
        .map_err(|_| "could not start ChatGPT login")?;
    eprintln!(
        "Open this link in a private browser session.\n{}",
        flow.authorization_url()
    );
    eprintln!("If the browser cannot connect to localhost, paste the full redirect URL here.");
    let (send, receive) = oneshot::channel();
    std::thread::spawn(move || {
        let mut line = String::new();
        if io::stdin().read_line(&mut line).is_ok() && !line.trim().is_empty() {
            let _ = send.send(line.trim().to_owned());
        }
    });
    flow.complete_with_paste(async move { receive.await.ok() })
        .await
        .map_err(|_| "ChatGPT login failed or timed out")?;
    publish_login(path, &staged)?;
    eprintln!("The reviewer is signed in.");
    Ok(())
}

#[cfg(not(unix))]
async fn login(_: &Path) -> Result<()> {
    Err("reviewer auth file permissions require a Unix host")
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
enum ReviewFailure {
    ToolsOffered,
    ToolUse,
    ProviderError,
}

impl ReviewFailure {
    fn report(self) -> &'static str {
        let _ = emit(json!({"type": self}));
        match self {
            Self::ToolsOffered => "the reviewer received tool definitions",
            Self::ToolUse => "the reviewer attempted a tool call",
            Self::ProviderError => "unexpected reviewer output",
        }
    }
}

fn check_output(item: &ResponseItem) -> std::result::Result<(), ReviewFailure> {
    match item {
        ResponseItem::Message {
            role: MessageRole::Assistant,
            ..
        }
        | ResponseItem::Reasoning { .. } => Ok(()),
        ResponseItem::AdditionalTools { .. } => Err(ReviewFailure::ToolsOffered),
        ResponseItem::FunctionCall { .. }
        | ResponseItem::FunctionCallOutput { .. }
        | ResponseItem::LocalShellCall { .. }
        | ResponseItem::ToolSearchCall { .. }
        | ResponseItem::ToolSearchOutput { .. }
        | ResponseItem::CustomToolCall { .. }
        | ResponseItem::CustomToolCallOutput { .. }
        | ResponseItem::WebSearchCall { .. }
        | ResponseItem::ImageGenerationCall { .. } => Err(ReviewFailure::ToolUse),
        _ => Err(ReviewFailure::ProviderError),
    }
}

async fn inspect_stream<E>(
    response: &mut (impl Stream<Item = std::result::Result<ResponseEvent, E>> + Unpin),
) -> std::result::Result<(), ReviewFailure> {
    while let Some(event) = response.next().await {
        match event.map_err(|_| ReviewFailure::ProviderError)? {
            ResponseEvent::OutputItemAdded(item) | ResponseEvent::OutputItemDone(item) => {
                check_output(&item)?;
            }
            ResponseEvent::ToolCallInputDelta { .. } => return Err(ReviewFailure::ToolUse),
            ResponseEvent::Created
            | ResponseEvent::OutputTextDelta(_)
            | ResponseEvent::ReasoningSummaryDelta { .. }
            | ResponseEvent::ReasoningSummaryDone { .. }
            | ResponseEvent::ReasoningContentDelta { .. }
            | ResponseEvent::ReasoningSummaryPartAdded { .. }
            | ResponseEvent::Completed { .. } => {}
            _ => return Err(ReviewFailure::ProviderError),
        }
    }
    Ok(())
}

fn final_text(items: &[ResponseItem]) -> Result<String> {
    let mut text = None;
    for item in items {
        check_output(item).map_err(ReviewFailure::report)?;
        let ResponseItem::Message {
            phase, status, content, ..
        } = item
        else {
            continue;
        };
        if *phase == Some(MessagePhase::Commentary) {
            continue;
        }
        if text.is_some() || status.is_some_and(|s| s != ItemStatus::Completed) {
            return Err("expected one complete review");
        }
        let mut message = String::new();
        for part in content {
            let ContentItem::OutputText { text, .. } = part else {
                return Err("expected reviewer text");
            };
            message.push_str(text);
        }
        text = Some(message);
    }
    text.filter(|s| !s.trim().is_empty())
        .ok_or("missing final review")
}

async fn review(path: &Path, model: Model, thinking: Thinking) -> Result<()> {
    let tools = reviewer_tools()?;
    emit(json!({"type": "init", "tools": tools}))?;
    let mut input = Vec::new();
    io::stdin()
        .take(2_000_001)
        .read_to_end(&mut input)
        .map_err(|_| "could not read review")?;
    if input.len() > 2_000_000 {
        return Err("review exceeds input limit");
    }
    let request: Review = serde_json::from_slice(&input).map_err(|_| "invalid review")?;
    if request.prompt.trim().is_empty() || request.system.trim().is_empty() {
        return Err("missing reviewer instructions or prompt");
    }
    let auth = load_chatgpt_auth(path).map_err(|_| "reviewer login required")?;
    if auth.mode() != OpenAiAuthMode::ChatGpt {
        return Err("expected ChatGPT login");
    }
    let client = OpenAi::builder(auth)
        .model(model)
        .thinking(thinking)
        .transport(ResponsesTransport::Https)
        .websocket_warmup(false)
        .store(false)
        .strict_json_schema(review_schema(request.schema)?)
        .tool_input_deltas(true)
        .max_attempts(NonZeroU32::MIN)
        .build()
        .map_err(|_| "could not build reviewer client")?;
    let mut session = client
        .instructions(request.system)
        .tool_definitions(tools)
        .build()
        .map_err(|_| "could not start review")?;
    let mut turn = session.turn();
    let mut response = turn.create(request.prompt);
    inspect_stream(&mut response)
        .await
        .map_err(ReviewFailure::report)?;
    let result = response.await.map_err(|_| "review failed")?;
    let text = final_text(result.output())?;
    if result.end_turn() == Some(false) {
        return Err("missing final review");
    }
    let usage = result.usage().ok_or("missing review usage")?;
    emit(json!({
        "type": "result",
        "text": text,
        "tool_calls": result.tool_calls().count(),
        "usage": {
            "input_tokens": usage.input_tokens,
            "output_tokens": usage.output_tokens,
            "cached_input_tokens": usage.input_tokens_details.as_ref().map_or(0, |d| d.cached_tokens),
            "reasoning_output_tokens": usage.output_tokens_details.as_ref().map_or(0, |d| d.reasoning_tokens),
        }
    }))
}

fn run() -> Result<()> {
    let args: Vec<_> = env::args().skip(1).collect();
    if args == ["--describe"] && cfg!(unix) {
        return emit(json!({"version": 1, "tools": reviewer_tools()?, "auth": "chatgpt"}));
    }
    let runtime = nanocode_executor::Builder::new_multi_thread()
        .worker_threads(2)
        .build()
        .map_err(|_| "could not start reviewer runtime")?;
    match args.as_slice() {
        [cmd, flag, file] if cmd == "login" && flag == "--auth-file" => {
            let path = Path::new(file);
            check_auth_file(path, true)?;
            runtime.block_on(login(path))
        }
        [flag, file, model_arg, name, effort_arg, effort]
            if flag == "--auth-file" && model_arg == "--model" && effort_arg == "--thinking" =>
        {
            let path = Path::new(file);
            check_auth_file(path, false)?;
            if !name.starts_with("gpt-")
                || !name.as_bytes().get(4).is_some_and(u8::is_ascii_alphanumeric)
                || name.len() > 120
                || !name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
            {
                return Err("expected a GPT model");
            }
            let model = name.parse().map_err(|_| "invalid reviewer model")?;
            let thinking = match effort.as_str() {
                "low" => Thinking::Low,
                "medium" => Thinking::Medium,
                "high" => Thinking::High,
                "xhigh" => Thinking::Xhigh,
                _ => return Err("unsupported reviewer effort"),
            };
            runtime.block_on(review(path, model, thinking))
        }
        _ => Err("use --describe, login --auth-file FILE, or --auth-file FILE --model MODEL --thinking LEVEL"),
    }
}

#[cfg(unix)]
fn restrict_new_files() {
    unsafe {
        libc::umask(0o077);
    }
}

fn main() -> ExitCode {
    #[cfg(unix)]
    restrict_new_files();
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("infinite-nanocode-reviewer: {message}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn new_files_are_private() {
        use std::os::unix::fs::MetadataExt;
        const CHILD: &str = "INFINITE_TEST_REVIEWER_UMASK";
        if env::var_os(CHILD).is_some() {
            unsafe {
                libc::umask(0);
            }
            restrict_new_files();
            let dir = tempfile::tempdir().unwrap();
            let file = fs::File::create(dir.path().join("new")).unwrap();
            assert_eq!(file.metadata().unwrap().mode() & 0o777, 0o600);
            return;
        }
        let status = std::process::Command::new(env::current_exe().unwrap())
            .args(["--exact", "tests::new_files_are_private"])
            .env(CHILD, "1")
            .status()
            .unwrap();
        assert!(status.success());
    }

    #[test]
    fn stream_stops_at_the_first_tool_or_unexpected_item() {
        let call = serde_json::from_value(json!({
            "type": "function_call", "name": "read", "call_id": "one", "arguments": "{}"
        })).unwrap();
        let search = serde_json::from_value(json!({"type": "web_search_call"})).unwrap();
        let cases = [
            (ResponseEvent::OutputItemAdded(call), "tool_use"),
            (ResponseEvent::OutputItemDone(search), "tool_use"),
            (
                ResponseEvent::ToolCallInputDelta {
                    item_id: "one".into(),
                    call_id: None,
                    delta: "input".into(),
                },
                "tool_use",
            ),
            (
                ResponseEvent::OutputItemAdded(ResponseItem::additional_tools(vec![])),
                "tools_offered",
            ),
            (
                ResponseEvent::OutputItemDone(ResponseItem::CompactionTrigger {}),
                "provider_error",
            ),
        ];
        for (event, expected) in cases {
            let mut events = nanocode_sync::stream::iter([
                Ok::<_, ()>(ResponseEvent::Created),
                Ok(event),
                Ok(ResponseEvent::Completed { usage: None, end_turn: Some(true) }),
            ]);
            let failure = nanocode_sync::block_on(inspect_stream(&mut events)).unwrap_err();
            assert_eq!(json!(failure), expected);
            assert!(matches!(
                nanocode_sync::block_on(events.next()),
                Some(Ok(ResponseEvent::Completed { .. }))
            ));
        }
    }

    #[test]
    fn strict_output_keeps_the_hosts_nullable_verdict_fields() {
        let mut schema = json!({
            "type": "object", "additionalProperties": false,
            "properties": {
                "note": {"type": "string"},
                "verdict": {"type": "string", "enum": ["allow", "reject"]},
                "code": {"type": ["string", "null"]}
            },
            "required": ["verdict", "note", "code"]
        });
        let request: Review = serde_json::from_value(json!({
            "system": "instructions", "prompt": "request", "schema": schema
        })).unwrap();
        let format = json!(review_schema(request.schema).unwrap());
        assert_eq!(format["type"], "json_schema");
        assert_eq!(format["strict"], true);
        assert_eq!(format["schema"], schema);
        schema["required"] = json!(["verdict", "note"]);
        assert!(review_schema(schema).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn login_checks_ancestors_before_starting_oauth() {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        let dir = tempfile::tempdir().unwrap();
        let ancestor = dir.path().canonicalize().unwrap();
        let parent = ancestor.join("private");
        fs::create_dir(&parent).unwrap();
        fs::set_permissions(&parent, fs::Permissions::from_mode(0o700)).unwrap();
        let path = parent.join("review.json");
        fs::set_permissions(&ancestor, fs::Permissions::from_mode(0o770)).unwrap();
        assert!(check_auth_file(&path, true).is_err());
        fs::set_permissions(&ancestor, fs::Permissions::from_mode(0o1777)).unwrap();
        let root_owned = fs::metadata(&ancestor).unwrap().uid() == 0;
        assert_eq!(check_auth_file(&path, true).is_ok(), root_owned);
        fs::set_permissions(&ancestor, fs::Permissions::from_mode(0o700)).unwrap();
        assert!(check_auth_file(&path, true).is_ok());
    }

    #[cfg(unix)]
    #[test]
    fn login_preserves_existing_unmarked_credentials_and_obeys_the_refresh_lock() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let parent = dir.path().canonicalize().unwrap();
        fs::set_permissions(&parent, fs::Permissions::from_mode(0o700)).unwrap();
        let target = parent.join("review.json");
        let staged = parent.join("login.json");
        let document = br#"{"auth_mode":"chatgpt"}"#;
        for path in [&target, &staged] {
            fs::write(path, document).unwrap();
            fs::set_permissions(path, fs::Permissions::from_mode(0o600)).unwrap();
        }
        assert!(check_auth_file(&target, false).is_err());
        assert!(check_auth_file(&target, true).is_err());
        assert!(publish_login(&target, &staged).is_err());
        assert_eq!(fs::read(&target).unwrap().as_slice(), document.as_slice());
        fs::remove_file(&target).unwrap();
        let lock = fs::File::open(parent.join("review.json.lock")).unwrap();
        lock.try_lock().unwrap();
        assert!(publish_login(&target, &staged).is_err());
        assert!(!target.exists());
        drop(lock);
        publish_login(&target, &staged).unwrap();
        assert!(check_auth_file(&target, false).is_ok());
        assert!(check_auth_file(&parent.join("auth.json"), true).is_err());
        let nested = parent.join(".codex").join("subdir");
        fs::create_dir_all(&nested).unwrap();
        fs::set_permissions(&nested, fs::Permissions::from_mode(0o700)).unwrap();
        assert!(check_auth_file(&nested.join("review.json"), true).is_err());
    }

    #[test]
    fn only_one_final_message_can_supply_the_report() {
        let answer =
            ResponseItem::message(MessageRole::Assistant, [ContentItem::output_text("report")]);
        let mut comment = answer.clone();
        if let ResponseItem::Message { phase, .. } = &mut comment {
            *phase = Some(MessagePhase::Commentary);
        }
        assert!(final_text(std::slice::from_ref(&comment)).is_err());
        assert_eq!(final_text(&[comment, answer.clone()]).unwrap(), "report");
        assert!(final_text(&[answer.clone(), answer]).is_err());
    }

    #[test]
    fn reviewer_supplies_zero_tool_definitions() {
        assert!(reviewer_tools().unwrap().is_empty());
        let tools = Tools::builder()
            .without_defaults()
            .exposure(ToolExposure::DirectOnly)
            .web_search(true)
            .build()
            .unwrap()
            .with_background_jobs(false);
        assert!(definitions(&tools).is_err());
    }
}
