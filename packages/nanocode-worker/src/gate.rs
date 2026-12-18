use std::{
    future::Future,
    io::{self, Read, Write},
    path::{Path, PathBuf},
    pin::Pin,
    process::{Command, Stdio},
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    thread,
    time::{Duration, Instant},
};

#[cfg(unix)]
use std::os::unix::process::CommandExt;

#[cfg(unix)]
unsafe extern "C" {
    fn setpgid(pid: i32, pgid: i32) -> i32;
    fn kill(pid: i32, sig: i32) -> i32;
}

#[cfg(target_os = "linux")]
unsafe extern "C" {
    fn prctl(option: i32, arg2: usize, arg3: usize, arg4: usize, arg5: usize) -> i32;
}

const MAX_STDOUT_BYTES: usize = 57_344;
const MAX_STDERR_BYTES: usize = 8_192;
const DEFAULT_COMMAND_TIMEOUT: Duration = Duration::from_secs(30);

use nanocode_tool_contracts::{
    Tool, ToolContext, ToolDefinition, ToolInput, ToolOutput, ToolResult,
};
use nanocode_types_core::responses::JsonSchema;
use serde_json::{Value, json};

pub struct JsonlSink {
    seq: AtomicU64,
    request_id: String,
    write_failed: AtomicBool,
}

impl JsonlSink {
    pub fn new(request_id: impl Into<String>) -> Self {
        Self {
            seq: AtomicU64::new(0),
            request_id: request_id.into(),
            write_failed: AtomicBool::new(false),
        }
    }

    pub fn emit(&self, event_type: &str, payload: Value) {
        let seq = self.seq.fetch_add(1, Ordering::Relaxed) + 1;
        let line = json!({
            "protocol_version": 1,
            "request_id": self.request_id,
            "seq": seq,
            "type": event_type,
            "payload": payload,
        });
        let mut stdout = io::stdout().lock();
        if serde_json::to_writer(&mut stdout, &line).is_err()
            || stdout.write_all(b"\n").is_err()
            || stdout.flush().is_err()
        {
            self.write_failed.store(true, Ordering::SeqCst);
        }
    }

    pub fn write_failed(&self) -> bool {
        self.write_failed.load(Ordering::SeqCst)
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum GateMode {
    ReadOnly,
}

pub struct ReadOnlyGate {
    mode: GateMode,
}

impl ReadOnlyGate {
    pub const fn new(mode: GateMode) -> Self {
        Self { mode }
    }

    pub fn check_tool(&self, tool_name: &str, input: &ToolInput) -> Result<(), String> {
        match self.mode {
            GateMode::ReadOnly => self.check_read_only(tool_name, input),
        }
    }

    fn check_read_only(&self, tool_name: &str, input: &ToolInput) -> Result<(), String> {
        match tool_name {
            "read_file" | "Read" | "list_dir" | "Grep" | "Glob" | "view_image" => Ok(()),
            "exec_command" | "shell_command" | "shell" | "Bash" => {
                let raw = input
                    .function_str()
                    .map_err(|err| format!("shell tool {tool_name} requires JSON arguments: {err}"))?;
                let parsed: Value = serde_json::from_str(raw)
                    .map_err(|err| format!("invalid JSON arguments for {tool_name}: {err}"))?;
                let cmd = parsed
                    .get("cmd")
                    .or_else(|| parsed.get("command"))
                    .and_then(Value::as_str)
                    .ok_or_else(|| format!("shell tool {tool_name} missing string cmd"))?;
                validate_readonly_shell(cmd)
            }
            other => Err(format!("tool '{other}' is denied in read-only mode")),
        }
    }
}

pub fn validate_readonly_shell(cmd: &str) -> Result<(), String> {
    let trimmed = cmd.trim();
    if trimmed.is_empty() {
        return Err("empty shell command".to_owned());
    }
    if trimmed.contains('\0') {
        return Err("NUL byte in shell command".to_owned());
    }
    if trimmed
        .chars()
        .any(|ch| ch.is_control() && ch != '\t' && ch != '\n')
    {
        return Err("control character in shell command is denied".to_owned());
    }
    let segments = split_shell_segments(trimmed)?;
    if segments.is_empty() {
        return Err("no executable segments in shell command".to_owned());
    }
    for segment in segments {
        let tokens = tokenize_segment(&segment)?;
        if tokens.is_empty() {
            return Err("empty command segment".to_owned());
        }
        validate_readonly_argv(&tokens)?;
    }
    Ok(())
}

fn split_shell_segments(input: &str) -> Result<Vec<String>, String> {
    let mut segments = Vec::new();
    let mut current = String::new();
    let mut chars = input.chars().peekable();
    let mut in_single = false;
    let mut in_double = false;
    let mut expecting_command = false;

    while let Some(ch) = chars.next() {
        if in_single {
            if ch == '\'' {
                in_single = false;
            }
            current.push(ch);
            continue;
        }
        if in_double {
            if ch == '\\' {
                current.push(ch);
                match chars.next() {
                    Some(next) => current.push(next),
                    None => return Err("dangling escape in double-quoted string".to_owned()),
                }
                continue;
            }
            if ch == '`' {
                return Err("backtick command substitution is denied".to_owned());
            }
            if ch == '$' {
                return Err("shell variable or command expansion '$' is denied".to_owned());
            }
            if ch == '"' {
                in_double = false;
            }
            current.push(ch);
            continue;
        }
        match ch {
            '\'' => {
                in_single = true;
                current.push(ch);
            }
            '"' => {
                in_double = true;
                current.push(ch);
            }
            '\\' => {
                current.push(ch);
                match chars.next() {
                    Some('\n') => return Err("escaped newline is denied".to_owned()),
                    Some(next) => current.push(next),
                    None => return Err("dangling escape at end of command".to_owned()),
                }
            }
            '`' => return Err("backtick command substitution is denied".to_owned()),
            '$' => return Err("shell variable or command expansion '$' is denied".to_owned()),
            '#' => return Err("shell comments '#' are denied".to_owned()),
            '{' | '}' => return Err("shell brace grouping is denied in read-only mode".to_owned()),
            '>' => return Err("output redirection '>' is denied in read-only mode".to_owned()),
            '<' => {
                if chars.peek() == Some(&'(') {
                    return Err("process substitution '<(' is denied".to_owned());
                }
                if chars.peek() == Some(&'<') {
                    return Err("heredoc '<<' is denied in read-only mode".to_owned());
                }
                return Err("input redirection '<' is denied in read-only mode".to_owned());
            }
            '(' | ')' => return Err("subshell grouping is denied in read-only mode".to_owned()),
            ';' | '\n' => {
                let seg = current.trim().to_owned();
                if !seg.is_empty() {
                    segments.push(seg);
                    expecting_command = false;
                } else if expecting_command {
                    return Err("incomplete pipeline or conditional operator".to_owned());
                }
                current.clear();
            }
            '|' => {
                if chars.peek() == Some(&'|') {
                    chars.next();
                } else if chars.peek() == Some(&'&') {
                    return Err("pipe redirection '|&' is denied".to_owned());
                }
                let seg = current.trim().to_owned();
                if seg.is_empty() {
                    return Err("unexpected pipe operator".to_owned());
                }
                segments.push(seg);
                current.clear();
                expecting_command = true;
            }
            '&' => {
                if chars.peek() == Some(&'&') {
                    chars.next();
                    let seg = current.trim().to_owned();
                    if seg.is_empty() {
                        return Err("unexpected '&&' operator".to_owned());
                    }
                    segments.push(seg);
                    current.clear();
                    expecting_command = true;
                } else {
                    return Err("background or fd operator '&' is denied".to_owned());
                }
            }
            _ => current.push(ch),
        }
    }

    if in_single || in_double {
        return Err("unterminated quote in shell command".to_owned());
    }
    let tail = current.trim().to_owned();
    if !tail.is_empty() {
        segments.push(tail);
    } else if expecting_command {
        return Err("trailing pipeline or conditional operator without command".to_owned());
    }
    Ok(segments)
}

fn tokenize_segment(segment: &str) -> Result<Vec<String>, String> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut chars = segment.chars().peekable();
    let mut in_single = false;
    let mut in_double = false;
    let mut has_token = false;

    while let Some(ch) = chars.next() {
        if in_single {
            if ch == '\'' {
                in_single = false;
            } else {
                current.push(ch);
            }
            continue;
        }
        if in_double {
            if ch == '\\' {
                if let Some(next) = chars.next() {
                    current.push(next);
                }
            } else if ch == '"' {
                in_double = false;
            } else {
                current.push(ch);
            }
            continue;
        }
        match ch {
            '\'' => {
                in_single = true;
                has_token = true;
            }
            '"' => {
                in_double = true;
                has_token = true;
            }
            '\\' => {
                has_token = true;
                if let Some(next) = chars.next() {
                    current.push(next);
                }
            }
            ' ' | '\t' => {
                if has_token {
                    tokens.push(std::mem::take(&mut current));
                    has_token = false;
                }
            }
            _ => {
                has_token = true;
                current.push(ch);
            }
        }
    }
    if has_token {
        tokens.push(current);
    }
    Ok(tokens)
}

fn resolve_allowed_command_name(first: &str) -> Result<&str, String> {
    if !first.contains('/') {
        return Ok(first);
    }
    for prefix in ["/usr/bin/", "/bin/", "/usr/local/bin/"] {
        if let Some(name) = first.strip_prefix(prefix)
            && !name.is_empty()
            && !name.contains('/')
            && name != "."
            && name != ".."
        {
            return Ok(name);
        }
    }
    Err(format!(
        "executable path '{first}' is denied in read-only mode"
    ))
}

fn validate_readonly_argv(tokens: &[String]) -> Result<(), String> {
    let Some(first) = tokens.first().map(String::as_str) else {
        return Err("empty command".to_owned());
    };
    if first.contains('=') {
        return Err(format!("environment assignment '{first}' is denied"));
    }
    let cmd = resolve_allowed_command_name(first)?;
    let args = &tokens[1..];
    match cmd {
        "ls" | "cat" | "head" | "tail" | "wc" | "grep" | "egrep" | "fgrep" | "stat" | "file"
        | "cut" | "tr" | "pwd" | "basename" | "dirname" | "realpath" | "readlink" | "diff"
        | "comm" | "jq" | "nl" | "printf" | "echo" | "true" | "false" | "test" | "[" => Ok(()),
        "rg" => validate_rg(args),
        "sort" => validate_sort(args),
        "uniq" => validate_uniq(args),
        "tree" => validate_tree(args),
        "find" => validate_find(args),
        "sed" => validate_sed(args),
        "git" => validate_git(args),
        other => Err(format!("command '{other}' is not in the read-only allowlist")),
    }
}

fn validate_rg(args: &[String]) -> Result<(), String> {
    for arg in args {
        if arg == "--" {
            break;
        }
        if arg == "--pre"
            || arg.starts_with("--pre=")
            || arg == "--pre-glob"
            || arg.starts_with("--pre-glob=")
        {
            return Err(format!("rg flag '{arg}' is denied in read-only mode"));
        }
    }
    Ok(())
}

fn validate_sort(args: &[String]) -> Result<(), String> {
    for arg in args {
        if arg == "--" {
            break;
        }
        if arg == "-o"
            || arg.starts_with("-o")
            || arg == "--output"
            || arg.starts_with("--output=")
            || arg == "--compress-program"
            || arg.starts_with("--compress-program=")
        {
            return Err(format!("sort flag '{arg}' is denied in read-only mode"));
        }
        if arg.starts_with('-') && !arg.starts_with("--") && arg[1..].contains('o') {
            return Err(format!("sort flag '{arg}' is denied in read-only mode"));
        }
    }
    Ok(())
}

fn validate_uniq(args: &[String]) -> Result<(), String> {
    let mut positional = 0usize;
    let mut i = 0usize;
    let mut after_sep = false;
    while i < args.len() {
        let arg = args[i].as_str();
        if !after_sep && arg == "--" {
            after_sep = true;
            i += 1;
            continue;
        }
        if !after_sep && arg.starts_with('-') && arg != "-" {
            if matches!(arg, "-f" | "-s" | "-w" | "--skip-fields" | "--skip-chars" | "--check-chars") {
                if i + 1 >= args.len() {
                    return Err(format!("uniq flag '{arg}' requires a value"));
                }
                i += 2;
            } else {
                i += 1;
            }
            continue;
        }
        positional += 1;
        if positional > 1 {
            return Err("uniq output file argument is denied in read-only mode".to_owned());
        }
        i += 1;
    }
    Ok(())
}

fn validate_tree(args: &[String]) -> Result<(), String> {
    for arg in args {
        if arg == "--" {
            break;
        }
        if arg == "-o"
            || arg.starts_with("-o")
            || (arg.starts_with('-') && !arg.starts_with("--") && arg[1..].contains('o'))
        {
            return Err(format!("tree flag '{arg}' is denied in read-only mode"));
        }
    }
    Ok(())
}

fn validate_find(args: &[String]) -> Result<(), String> {
    for arg in args {
        match arg.as_str() {
            "-exec" | "-execdir" | "-ok" | "-okdir" | "-delete" | "-fprint" | "-fprintf"
            | "-fls" | "-fprint0" => {
                return Err(format!("find action '{arg}' is denied in read-only mode"));
            }
            _ => {}
        }
    }
    Ok(())
}

fn is_readonly_sed_print_expr(expr: &str) -> bool {
    let trimmed = expr.trim();
    if trimmed.is_empty() {
        return false;
    }
    let mut saw_print = false;
    for part in trimmed.split(';') {
        let p = part.trim();
        if p.is_empty() {
            continue;
        }
        let Some(addr) = p.strip_suffix('p') else {
            return false;
        };
        let addr = addr.trim();
        if !addr.is_empty()
            && (addr.split(',').count() > 2
                || !addr.split(',').all(|bound| {
                    let b = bound.trim();
                    b == "$" || (!b.is_empty() && b.chars().all(|c| c.is_ascii_digit()))
                }))
        {
            return false;
        }
        saw_print = true;
    }
    saw_print
}

fn validate_sed(args: &[String]) -> Result<(), String> {
    let mut saw_n = false;
    let mut saw_expr = false;
    let mut i = 0usize;
    let mut after_sep = false;

    while i < args.len() {
        let arg = args[i].as_str();
        if !after_sep && arg == "--" {
            after_sep = true;
            i += 1;
            continue;
        }
        if !after_sep && arg.starts_with('-') {
            match arg {
                "-n" | "--quiet" | "--silent" => {
                    saw_n = true;
                    i += 1;
                }
                "-e" | "--expression" => {
                    let Some(expr) = args.get(i + 1) else {
                        return Err("sed -e requires an expression".to_owned());
                    };
                    if !is_readonly_sed_print_expr(expr) {
                        return Err(format!(
                            "sed expression '{expr}' is denied in read-only mode (only line-range print expressions are allowed)"
                        ));
                    }
                    saw_expr = true;
                    i += 2;
                }
                _ => {
                    return Err(format!("sed flag '{arg}' is denied in read-only mode"));
                }
            }
            continue;
        }
        if !saw_expr {
            if !is_readonly_sed_print_expr(arg) {
                return Err(format!(
                    "sed expression '{arg}' is denied in read-only mode (only line-range print expressions are allowed)"
                ));
            }
            saw_expr = true;
        }
        i += 1;
    }
    if !saw_n || !saw_expr {
        return Err("sed requires -n and a read-only line-range print expression".to_owned());
    }
    Ok(())
}

fn validate_git(args: &[String]) -> Result<(), String> {
    let mut i = 0;
    while i < args.len() {
        let arg = args[i].as_str();
        match arg {
            "-C" => {
                if i + 1 >= args.len() {
                    return Err("git -C requires a directory argument".to_owned());
                }
                i += 2;
            }
            "--no-pager" | "--no-optional-locks" => {
                i += 1;
            }
            _ if arg.starts_with('-') => {
                return Err(format!("git global flag '{arg}' is denied in read-only mode"));
            }
            _ => break,
        }
    }
    let Some(sub) = args.get(i).map(String::as_str) else {
        return Err("git missing subcommand".to_owned());
    };
    let rest = &args[i + 1..];
    for flag in rest {
        if flag == "--" {
            break;
        }
        if matches!(
            flag.as_str(),
            "--ext-diff" | "--textconv" | "--output" | "-o" | "--exec" | "--upload-pack"
        ) || flag.starts_with("--output=")
            || flag.starts_with("--exec=")
            || flag.starts_with("--upload-pack=")
        {
            return Err(format!("git flag '{flag}' is denied in read-only mode"));
        }
    }
    match sub {
        "status" | "diff" | "log" | "show" | "rev-parse" | "ls-files" | "grep" | "describe"
        | "blame" | "shortlog" | "cat-file" | "ls-tree" | "merge-base" | "name-rev"
        | "for-each-ref" => Ok(()),
        "branch" => {
            for flag in rest {
                if matches!(
                    flag.as_str(),
                    "-l" | "--list"
                        | "-a"
                        | "--all"
                        | "-r"
                        | "--remotes"
                        | "-v"
                        | "-vv"
                        | "--verbose"
                        | "--show-current"
                        | "--no-color"
                        | "--color"
                        | "--merged"
                        | "--no-merged"
                ) || flag.starts_with("--color=")
                    || flag.starts_with("--format=")
                    || flag.starts_with("--sort=")
                {
                    continue;
                }
                return Err(format!(
                    "git branch argument '{flag}' is denied in read-only mode"
                ));
            }
            Ok(())
        }
        "tag" => {
            if rest.is_empty() {
                return Ok(());
            }
            let mut saw_list = false;
            for flag in rest {
                if flag == "-l" || flag == "--list" {
                    saw_list = true;
                    continue;
                }
                if flag.starts_with('-') {
                    if matches!(flag.as_str(), "-n" | "--merged" | "--no-merged")
                        || flag.starts_with("-n")
                        || flag.starts_with("--sort=")
                        || flag.starts_with("--format=")
                    {
                        continue;
                    }
                    return Err(format!(
                        "git tag flag '{flag}' is denied in read-only mode"
                    ));
                }
            }
            if saw_list {
                Ok(())
            } else {
                Err("git tag mutation is denied in read-only mode".to_owned())
            }
        }
        other => Err(format!("git subcommand '{other}' is denied in read-only mode")),
    }
}

pub struct ReadOnlyExecTool {
    workspace: PathBuf,
    gate: Arc<ReadOnlyGate>,
    sink: Arc<JsonlSink>,
}

impl ReadOnlyExecTool {
    pub fn new(workspace: PathBuf, gate: Arc<ReadOnlyGate>, sink: Arc<JsonlSink>) -> Self {
        Self {
            workspace,
            gate,
            sink,
        }
    }
}

struct BoundedExecResult {
    exit_code: i32,
    success: bool,
    output: String,
    truncated: bool,
    timed_out: bool,
}

fn read_bounded<R: Read>(mut reader: R, limit: usize) -> (Vec<u8>, bool) {
    let mut kept = Vec::new();
    let mut truncated = false;
    let mut buf = [0u8; 4096];
    loop {
        match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                if kept.len() < limit {
                    let take = (limit - kept.len()).min(n);
                    kept.extend_from_slice(&buf[..take]);
                    if take < n {
                        truncated = true;
                    }
                } else {
                    truncated = true;
                }
            }
            Err(_) => break,
        }
    }
    (kept, truncated)
}

fn terminate_process_group(pid: u32) {
    #[cfg(unix)]
    unsafe {
        let pgid = -(pid as i32);
        kill(pgid, 9);
    }
    #[cfg(not(unix))]
    {
        let _ = pid;
    }
}

struct CancelOnDrop(Arc<AtomicBool>);

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.store(true, Ordering::SeqCst);
    }
}

fn run_bounded_command(
    workspace: &Path,
    cmd: &str,
    timeout: Duration,
    stdout_limit: usize,
    stderr_limit: usize,
    cancelled: Option<Arc<AtomicBool>>,
) -> Result<BoundedExecResult, String> {
    let mut command = Command::new("/bin/sh");
    command
        .arg("-c")
        .arg(cmd)
        .current_dir(workspace)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env_clear()
        .env("PATH", "/usr/local/bin:/usr/bin:/bin")
        .env("LANG", "C.UTF-8")
        .env("LC_ALL", "C.UTF-8")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_PAGER", "cat")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_ASKPASS", "/bin/false")
        .env("GIT_CONFIG_COUNT", "3")
        .env("GIT_CONFIG_KEY_0", "core.fsmonitor")
        .env("GIT_CONFIG_VALUE_0", "false")
        .env("GIT_CONFIG_KEY_1", "core.pager")
        .env("GIT_CONFIG_VALUE_1", "cat")
        .env("GIT_CONFIG_KEY_2", "diff.external")
        .env("GIT_CONFIG_VALUE_2", "");

    #[cfg(unix)]
    unsafe {
        command.pre_exec(|| {
            setpgid(0, 0);
            #[cfg(target_os = "linux")]
            {
                const PR_SET_PDEATHSIG: i32 = 1;
                const SIGKILL: usize = 9;
                prctl(PR_SET_PDEATHSIG, SIGKILL, 0, 0, 0);
            }
            Ok(())
        });
    }

    let mut child = command.spawn().map_err(|err| format!("exec failed: {err}"))?;
    let pid = child.id();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let stdout_handle = thread::spawn(move || {
        stdout
            .map(|r| read_bounded(r, stdout_limit))
            .unwrap_or_else(|| (Vec::new(), false))
    });
    let stderr_handle = thread::spawn(move || {
        stderr
            .map(|r| read_bounded(r, stderr_limit))
            .unwrap_or_else(|| (Vec::new(), false))
    });

    let deadline = Instant::now() + timeout;
    let mut timed_out = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                let is_cancelled = cancelled
                    .as_ref()
                    .is_some_and(|flag| flag.load(Ordering::SeqCst));
                if is_cancelled || Instant::now() >= deadline {
                    timed_out = true;
                    terminate_process_group(pid);
                    let _ = child.kill();
                    break child
                        .wait()
                        .map_err(|err| format!("wait after timeout failed: {err}"))?;
                }
                thread::sleep(Duration::from_millis(10));
            }
            Err(err) => {
                terminate_process_group(pid);
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("wait failed: {err}"));
            }
        }
    };

    let (stdout_bytes, stdout_trunc) = stdout_handle
        .join()
        .unwrap_or_else(|_| (Vec::new(), false));
    let (stderr_bytes, stderr_trunc) = stderr_handle
        .join()
        .unwrap_or_else(|_| (Vec::new(), false));

    let mut combined = String::from_utf8_lossy(&stdout_bytes).into_owned();
    if !stderr_bytes.is_empty() {
        if !combined.is_empty() && !combined.ends_with('\n') {
            combined.push('\n');
        }
        combined.push_str(&String::from_utf8_lossy(&stderr_bytes));
    }

    let exit_code = if timed_out {
        124
    } else {
        status.code().unwrap_or(-1)
    };
    Ok(BoundedExecResult {
        exit_code,
        success: !timed_out && status.success(),
        output: combined,
        truncated: stdout_trunc || stderr_trunc,
        timed_out,
    })
}

impl Tool for ReadOnlyExecTool {
    fn definition(&self) -> ToolDefinition {
        let schema: JsonSchema = serde_json::from_value(json!({
            "type": "object",
            "properties": {
                "cmd": { "type": "string", "description": "Read-only shell command to run inside the workspace" }
            },
            "required": ["cmd"],
            "additionalProperties": false
        }))
        .expect("valid exec_command schema");
        ToolDefinition::Function {
            name: Box::from("exec_command"),
            description: Arc::from("Run a read-only inspection shell command in the workspace."),
            strict: false,
            defer_loading: None,
            asynchronous: false,
            parameters: schema,
            output_schema: None,
        }
    }

    fn execute<'life0, 'life1, 'async_trait>(
        &'life0 self,
        input: ToolInput,
        context: ToolContext<'life1>,
    ) -> Pin<Box<dyn Future<Output = ToolResult> + Send + 'async_trait>>
    where
        'life0: 'async_trait,
        'life1: 'async_trait,
        Self: 'async_trait,
    {
        let call_id = context.call_id().to_owned();
        if let Err(reason) = self.gate.check_tool("exec_command", &input) {
            self.sink.emit(
                "gate.denied",
                json!({ "call_id": call_id, "tool": "exec_command", "reason": reason }),
            );
            let message = format!("blocked by infinite read-only gate: {reason}");
            return Box::pin(async move { Ok(ToolOutput::error(message)) });
        }
        let cmd = match input
            .function_str()
            .ok()
            .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
            .and_then(|v| {
                v.get("cmd")
                    .or_else(|| v.get("command"))
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            }) {
            Some(cmd) => cmd,
            None => {
                return Box::pin(async { Ok(ToolOutput::error("missing string cmd")) });
            }
        };
        self.sink.emit(
            "gate.allowed",
            json!({ "call_id": call_id, "tool": "exec_command", "cmd": cmd }),
        );
        let workspace = self.workspace.clone();
        Box::pin(async move {
            let cancel_flag = Arc::new(AtomicBool::new(false));
            let _cancel_guard = CancelOnDrop(Arc::clone(&cancel_flag));
            let handle = thread::spawn(move || {
                run_bounded_command(
                    &workspace,
                    &cmd,
                    DEFAULT_COMMAND_TIMEOUT,
                    MAX_STDOUT_BYTES,
                    MAX_STDERR_BYTES,
                    Some(cancel_flag),
                )
            });
            let result = loop {
                if handle.is_finished() {
                    break handle
                        .join()
                        .unwrap_or_else(|_| Err("command runner thread panicked".to_owned()));
                }
                nanocode_executor::sleep(Duration::from_millis(10)).await;
            };
            match result {
                Ok(res) => Ok(ToolOutput::from_json(
                    json!({
                        "exit_code": res.exit_code,
                        "output": res.output,
                        "truncated": res.truncated,
                        "timed_out": res.timed_out,
                    }),
                    res.success,
                )),
                Err(err) => Ok(ToolOutput::error(err)),
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allows_readonly_pipeline_and_git_reads() {
        assert!(validate_readonly_shell(
            "ls -1 packages/host/src/*.ts | head -n 25 | wc -l"
        )
        .is_ok());
        assert!(
            validate_readonly_shell("git -C . status --short && git log -n 5 --oneline").is_ok()
        );
        assert!(
            validate_readonly_shell("rg -n 'createEgressProxy' scripts/egress-proxy.mjs").is_ok()
        );
        assert!(
            validate_readonly_shell("sed -n '1,20p;56,75p' packages/host/src/egress.ts").is_ok()
        );
        assert!(validate_readonly_shell("git branch --show-current").is_ok());
        assert!(validate_readonly_shell("git tag -l 'v*'").is_ok());
        assert!(validate_readonly_shell("/usr/bin/wc -l README.md").is_ok());
        assert!(validate_readonly_shell("sort -u README.md | uniq -c").is_ok());
    }

    #[test]
    fn denies_writes_redirections_and_mutations() {
        assert!(validate_readonly_shell("echo NESTED_UNAPPROVED_WRITE_OK > /tmp/out.txt").is_err());
        assert!(validate_readonly_shell("ls -1 | xargs wc -l").is_err());
        assert!(validate_readonly_shell("awk '{print $1}' README.md").is_err());
        assert!(validate_readonly_shell("find . -name '*.tmp' -delete").is_err());
        assert!(validate_readonly_shell("sed -i 's/a/b/' file.txt").is_err());
        assert!(validate_readonly_shell("sed -n '1e id' file.txt").is_err());
        assert!(validate_readonly_shell("sed -n '1w /tmp/pwn' file.txt").is_err());
        assert!(validate_readonly_shell("sed -f script.sed file.txt").is_err());
        assert!(validate_readonly_shell("sed -n ';;' file.txt").is_err());
        assert!(validate_readonly_shell("./cat README.md").is_err());
        assert!(validate_readonly_shell("/tmp/cat README.md").is_err());
        assert!(validate_readonly_shell("sort -o /tmp/out.txt README.md").is_err());
        assert!(validate_readonly_shell("sort --compress-program=sh README.md").is_err());
        assert!(validate_readonly_shell("rg --pre=sh pattern README.md").is_err());
        assert!(validate_readonly_shell("tree -o /tmp/out.txt .").is_err());
        assert!(validate_readonly_shell("uniq README.md /tmp/out.txt").is_err());
        assert!(validate_readonly_shell("uniq -f").is_err());
        assert!(validate_readonly_shell("git push origin main").is_err());
        assert!(validate_readonly_shell("git branch new-branch").is_err());
        assert!(validate_readonly_shell("git tag v1.0.0").is_err());
        assert!(validate_readonly_shell("git tag -l -d v1.0.0").is_err());
        assert!(validate_readonly_shell("git diff --output=/tmp/patch").is_err());
        assert!(validate_readonly_shell("git diff --ext-diff").is_err());
        assert!(validate_readonly_shell("echo $(whoami)").is_err());
        assert!(validate_readonly_shell("echo $HOME").is_err());
        assert!(validate_readonly_shell("echo \"$HOME\"").is_err());
        assert!(validate_readonly_shell("{ ls; }").is_err());
        assert!(validate_readonly_shell("ls # comment").is_err());
        assert!(validate_readonly_shell("ls |").is_err());
        assert!(validate_readonly_shell("ls &&").is_err());
        assert!(validate_readonly_shell("ls && touch /tmp/x").is_err());
    }

    #[test]
    fn bounded_exec_handles_utf8_truncation_and_timeout() {
        let dir = std::env::temp_dir();

        let ok = run_bounded_command(&dir, "printf 'hello'", Duration::from_secs(5), 64, 64, None)
            .expect("printf succeeds");
        assert!(ok.success);
        assert_eq!(ok.exit_code, 0);
        assert_eq!(ok.output, "hello");
        assert!(!ok.truncated);
        assert!(!ok.timed_out);

        let nonzero = run_bounded_command(&dir, "false", Duration::from_secs(5), 64, 64, None)
            .expect("false runs");
        assert!(!nonzero.success);
        assert_eq!(nonzero.exit_code, 1);

        let multibyte = run_bounded_command(
            &dir,
            "printf '한글테스트한글테스트한글테스트'",
            Duration::from_secs(5),
            10,
            64,
            None,
        )
        .expect("multibyte truncation does not panic");
        assert!(multibyte.success);
        assert!(multibyte.truncated);
        assert!(!multibyte.output.is_empty());

        let timed = run_bounded_command(
            &dir,
            "sleep 5",
            Duration::from_millis(120),
            64,
            64,
            None,
        )
        .expect("sleep times out cleanly");
        assert!(!timed.success);
        assert!(timed.timed_out);
        assert_eq!(timed.exit_code, 124);
    }
}
