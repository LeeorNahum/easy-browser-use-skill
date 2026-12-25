//! Installs, checks and removes easy-browser-use for the current user. The program lives at one path, INSTALLED, and
//! Chrome's native host and each harness are pointed there. It carries the extension's files and writes them beside
//! itself, so the program is the one thing an update replaces. A new version takes that path in one step once the
//! server has paused and finished its running calls, also while older processes still run from it. The previous
//! version waits beside it until every step has passed, the new server runs and the extension is back on the new
//! files, and goes back when any of that fails. A record on disk says a swap has not passed yet, so whatever starts
//! next after a stop finishes it or undoes it.
use crate::{chrome, common::*, harness, ipc::*, render::extension_elsewhere, sys, update};
use serde_json::{Value, json};
use std::{
    borrow::Cow,
    fs, io,
    path::{Path, PathBuf},
    process::Command,
    time::Duration,
};
use tokio::time::sleep;

/// What sets a computer up
pub const COMMAND: &str = if cfg!(windows) {
    "irm https://raw.githubusercontent.com/LeeorNahum/easy-browser-use-skill/main/install.ps1 | iex"
} else {
    "curl -fsSL https://raw.githubusercontent.com/LeeorNahum/easy-browser-use-skill/main/install.sh | sh"
};

/// What a command did, one line each, and how it ends
#[derive(Default)]
pub struct Report {
    pub ok: bool,
    /// It waited for work that ends by itself and changed nothing
    pub deferred: bool,
    /// Everything is removed except, perhaps, the extension in Chrome
    pub extension_left: bool,
    pub lines: Vec<String>,
}
impl Report {
    fn failed(line: impl Into<String>) -> Report {
        Report { lines: vec![line.into()], ..Report::default() }
    }
}

fn state_file(name: &str) -> PathBuf {
    STATE.join(name)
}
fn activation() -> PathBuf {
    state_file("activation.json")
}

// ---------- the extension's files ----------

/// A carried file's bytes, naming this program's own build
fn carried(name: &str) -> Cow<'static, [u8]> {
    let bytes = extension_file(name).unwrap_or(&[]);
    if name.ends_with(".js") && *VERSION != env!("CARGO_PKG_VERSION") {
        let text = String::from_utf8_lossy(bytes);
        if let Some(own) = text.split("const BUILD = '").nth(1).and_then(|rest| rest.split('\'').next()) {
            return Cow::Owned(text.replace(&format!("const BUILD = '{own}'"), &format!("const BUILD = '{}'", *BUILD)).into_bytes());
        }
    }
    Cow::Borrowed(bytes)
}

/// The manifest, with every file it names in this build's own folder
fn manifest() -> Vec<u8> {
    fn place(value: &mut Value) {
        match value {
            Value::String(name) if extension_file(name).is_some() => *name = format!("{}/{name}", *BUILD),
            Value::Array(items) => items.iter_mut().for_each(place),
            Value::Object(fields) => fields.values_mut().for_each(place),
            _ => {}
        }
    }
    let mut manifest: Value = serde_json::from_slice(extension_file("manifest.json").expect("the extension has a manifest")).expect("the manifest is valid JSON");
    place(&mut manifest);
    manifest["version"] = json!(*VERSION);
    serde_json::to_vec_pretty(&manifest).unwrap()
}

/// Writes the extension this program carries into the folder Chrome loads. Each build has a folder of its own, written
/// first, and the manifest that names it is replaced in one step at the end. So whenever Chrome reads the folder, and
/// however a write ends, it finds one whole build. Returns whether anything had to be written.
pub fn write_extension() -> io::Result<bool> {
    let mut wrote = false;
    let mut put = |file: PathBuf, bytes: &[u8]| -> io::Result<()> {
        if fs::read(&file).is_ok_and(|now| now == bytes) {
            return Ok(());
        }
        wrote = true;
        write_whole(&file, bytes)
    };
    for (name, _) in EXTENSION_FILES.iter().filter(|(name, _)| !["manifest.json", "extension-id.txt"].contains(name)) {
        let mut bytes = carried(name).to_vec();
        // The extension asks Chrome for the host by name. A copy registered under another one, for a test, gets an extension that
        // asks for that.
        if *HOST_NAME != "easy_browser_use" && *name == "background.js" {
            bytes = String::from_utf8_lossy(&bytes).replace("'easy_browser_use'", &format!("'{}'", *HOST_NAME)).into_bytes();
        }
        put(EXTENSION.join(&*BUILD).join(name), &bytes)?;
    }
    put(EXTENSION.join("manifest.json"), &manifest())?;
    Ok(wrote)
}

/// Removes what earlier builds left in the extension's folder, once Chrome runs this one. Never while an install may be
/// writing the next build there, or has.
pub fn clean_extension() {
    let Ok(_lock) = take_lock() else { return };
    if installed_build().as_deref() != Some(BUILD.as_str()) {
        return;
    }
    for entry in fs::read_dir(&*EXTENSION).into_iter().flatten().flatten() {
        let name = entry.file_name();
        if name != "manifest.json" && name != BUILD.as_str() {
            let _ = if entry.path().is_dir() { fs::remove_dir_all(entry.path()) } else { fs::remove_file(entry.path()) };
        }
    }
}

/// Removes programs an update moved aside, except one a record still needs. One that a session still runs stays until a
/// later try.
fn clean_programs(keep: Option<&Path>) {
    for entry in fs::read_dir(&*APP).into_iter().flatten().flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let aside = name.starts_with(&format!("{NAME}.old-")) || name.starts_with(&format!("{NAME}.new-"));
        if aside && !keep.is_some_and(|k| same_path(k, &entry.path())) {
            let _ = fs::remove_file(entry.path());
        }
    }
}

/// At the start of the installed server: puts right what an install that stopped partway left. Returns whether Chrome may
/// still run older extension files than the ones there now, so the extension reloads once it connects. An install that
/// is running does all this itself.
pub async fn settle() -> bool {
    let Ok(_lock) = take_lock() else { return false };
    let stopped = activation().exists();
    let wrote = write_extension().unwrap_or_else(|error| {
        crate::log!("the extension's files could not be written: {error}");
        false
    });
    if !stopped {
        clean_programs(None);
    }
    wrote || stopped
}
/// Removes a program an update moved aside, once the last session that ran it has ended
pub fn tidy() {
    if !activation().exists()
        && let Ok(_lock) = take_lock()
    {
        clean_programs(None);
    }
}
/// The new version of an install that stopped runs, and so does its extension
pub fn finish_stopped() {
    if let Ok(_lock) = take_lock() {
        let _ = fs::remove_file(activation());
        clean_programs(None);
    }
}

// ---------- one install at a time ----------

/// One install or uninstall at a time for this user, also when no server runs to hold the others off. Only one process
/// can listen on this name, and the system frees it when that process ends, however it ends.
fn take_lock() -> io::Result<Listener> {
    Listener::bind(&if cfg!(windows) { format!("{}-setup", *PIPE) } else { format!("{}.setup", *PIPE) })
}
/// The same for an install or uninstall, which waits a moment, since the server's housekeeping takes it for a few milliseconds
async fn wait_for_lock() -> io::Result<Listener> {
    let end = now_ms() + 2000;
    loop {
        match take_lock() {
            Err(error) if in_use(&error) && now_ms() < end => sleep(ms(50)).await,
            answer => return answer,
        }
    }
}
const LOCKED: &str = "Another install or uninstall is running. Run this again once it ends.";
fn locked(error: io::Error, what: &str) -> Report {
    if in_use(&error) { Report { deferred: true, lines: vec![LOCKED.into()], ..Report::default() } } else { Report::failed(format!("Could not start the {what}: {error}")) }
}

// ---------- the native host ----------

fn host_manifest() -> Value {
    json!({
        "name": *HOST_NAME,
        "description": "Easy Browser Use: connects the extension to the shared easy-browser-use server",
        "path": *INSTALLED,
        "type": "stdio",
        "allowed_origins": [format!("chrome-extension://{}/", extension_id())],
    })
}
fn register_host() -> Result<(), String> {
    sys::register_host(&serde_json::to_string_pretty(&host_manifest()).unwrap()).map_err(|error| format!("Could not register the native host under {}: {error}", sys::host_registration()))
}
/// What is wrong with the native host's registration, one line each
fn host_problems() -> Vec<String> {
    let Some(file) = sys::registered_host() else { return vec!["The native host is not registered with Chrome.".into()] };
    let Some(manifest) = read_json(&file) else { return vec![format!("The native host's manifest {} is missing or unreadable.", file.display())] };
    let mut problems = Vec::new();
    if !manifest["path"].as_str().is_some_and(|p| same_path(Path::new(p), &INSTALLED)) {
        problems.push("The native host does not start the installed copy.".into());
    }
    if manifest["allowed_origins"] != host_manifest()["allowed_origins"] {
        problems.push("The native host expects a different extension id.".into());
    }
    problems
}

// ---------- the running server ----------

/// The extension as the running server sees it
#[derive(Default, Clone)]
struct State {
    server: bool,
    app: String,
    version: String,
    connected: bool,
    build: Option<String>,
    profile: Option<String>,
    others: Vec<String>,
    /// What run_script needs and does not have
    scripts: Option<String>,
}
async fn state() -> State {
    let Some(mut link) = Control::open().await else { return State::default() };
    let answer = link.request("status", ms(10_000), json!({})).await;
    let text = |v: &Value| v.as_str().map(String::from);
    State {
        server: true,
        app: text(&link.welcome["app"]).unwrap_or_default(),
        version: text(&link.welcome["server"]).unwrap_or_default(),
        connected: answer["extension"]["connected"] == true,
        build: text(&answer["extension"]["build"]),
        profile: text(&answer["profile"]),
        others: answer["others"].as_array().into_iter().flatten().filter_map(text).collect(),
        scripts: Some(crate::text::phrase("status.user_scripts", &[])).filter(|off| answer["missing"].as_array().is_some_and(|all| all.iter().any(|m| m == off))),
    }
}
impl State {
    fn runs(&self, version: &str) -> bool {
        self.server && same_path(Path::new(&self.app), &APP) && self.version == version
    }
    fn where_from(&self) -> &str {
        if self.app.is_empty() { "another copy" } else { &self.app }
    }
}

/// The server that answers within a while, once whoever reconnects has started one
async fn server_back(limit: i64) -> State {
    let end = now_ms() + limit;
    loop {
        let now = state().await;
        if now.server || now_ms() >= end {
            return now;
        }
        sleep(ms(300)).await;
    }
}

async fn gone(pid: u32, limit: i64) -> bool {
    let end = now_ms() + limit;
    while sys::alive(pid) && now_ms() < end {
        sleep(ms(100)).await;
    }
    !sys::alive(pid)
}
/// Whether anything listens on the pipe, without saying hello to it
async fn pipe_held() -> bool {
    connect(&PIPE).await.is_ok()
}

/// The server taken out of service for an install
enum Held {
    /// No server runs
    None,
    /// It admits no calls, its running ones have finished, and it waits
    Link(Control),
    /// It did not take part, so its process was ended
    Stopped(String),
    /// Work that ends by itself holds it, and nothing changed
    Wait { why: String, until: &'static str },
    /// Something that does not end by itself is in the way, with the step for a person
    Blocked { why: String, next: String },
}

/// Takes the server that owns the pipe out of service. One that does not answer is stopped once the system shows it is an
/// easy-browser-use program, and nothing else ever is.
async fn hold_server(verb: &str) -> Held {
    // How long running browser calls get to finish. The longest call an agent can make ends well inside it.
    let drain = var_ms("EBU_DRAIN_MS", 180_000);
    let mut pid = read_json(&SERVER_JSON).and_then(|s| s["pid"].as_u64()).unwrap_or(0) as u32;
    if let Some(mut link) = Control::open().await {
        let answer = link.request("maintenance", drain + Duration::from_secs(15), json!({ "waitMs": drain.as_millis() as u64 })).await;
        if answer["ok"] == true {
            return Held::Link(link);
        }
        if answer["busy"] == true {
            return Held::Wait { why: answer["error"].as_str().unwrap_or("").into(), until: if answer["waitFor"] == "calls" { "they finish" } else { "it ends" } };
        }
        pid = link.pid();
    }
    let mut stopped = None;
    if sys::is_ours(pid) && pid != std::process::id() {
        let program = sys::program_of(pid).unwrap_or_default();
        sys::end_process(pid);
        if !gone(pid, 5000).await {
            return Held::Blocked { why: format!("The server (process {pid}) did not stop."), next: format!("End it, then run the {verb} again.") };
        }
        stopped = Some(format!("Stopped the server (process {pid}) running {}, which did not take part in the {verb}.", program.display()));
    }
    // A process reads as ended a moment before the system closes its handles, the pipe among them
    let end = now_ms() + if stopped.is_some() { 5000 } else { 0 };
    let mut held = pipe_held().await;
    while held && now_ms() < end {
        sleep(ms(100)).await;
        held = pipe_held().await;
    }
    if held {
        return Held::Blocked { why: format!("A program that is not an easy-browser-use server answers on {}.", *PIPE), next: format!("Close the program that holds it, then run the {verb} again.") };
    }
    stopped.map_or(Held::None, Held::Stopped)
}
impl Held {
    /// Why nothing changed, when the server could not be taken
    fn refusal(&self, verb: &str, unchanged: &str) -> Option<String> {
        match self {
            Held::Wait { why, until } => Some(format!("{unchanged}: {why} Run the {verb} again once {until}.")),
            Held::Blocked { why, next } => Some(format!("{unchanged}: {why} {next}")),
            _ => None,
        }
    }
    /// Lets go of a held server without changing anything, so it serves again
    async fn release(self) {
        if let Held::Link(mut link) = self {
            link.request("resume", ms(5000), json!({})).await;
        }
    }
}

/// Restarts a held server: the extension reloads, and the native host starts the installed program. Says what happened,
/// and whether the extension reloaded.
async fn restart(mut link: Control) -> (bool, &'static str) {
    let pid = link.pid();
    let answer = link.request("restart", ms(30_000), json!({})).await;
    drop(link);
    gone(pid, 10_000).await;
    if answer["ok"] != true {
        (false, "The server did not answer the restart, so it may still run the previous version until it restarts.")
    } else if answer["extension"] == "reloaded" {
        (true, "Restarted the server and reloaded the extension.")
    } else {
        (false, "Restarted the server.")
    }
}

/// How long a reloaded extension gets to connect to the new server
fn reconnect_ms() -> i64 {
    var_ms("EBU_RECONNECT_MS", 20_000).as_millis() as i64
}

// ---------- install ----------

/// The version of a program file, as it says itself
async fn version_of(program: &Path) -> Option<String> {
    if !program.exists() {
        return None;
    }
    let mut command = Command::new(program);
    command.arg("--version");
    let ran = sys::run(command, ms(20_000)).await;
    ran.out.trim().rsplit(' ').next().filter(|v| ran.ok && version_parts(v) != [0, 0, 0]).map(String::from)
}
fn same_file(a: &Path, b: &Path) -> bool {
    fs::metadata(a).ok().map(|m| m.len()) == fs::metadata(b).ok().map(|m| m.len()) && fs::read(a).ok() == fs::read(b).ok()
}

/// How a person, or an agent that can use the desktop, loads the extension
fn load_step() -> String {
    format!(
        "in the everyday Chrome profile, type chrome://extensions into the address bar (Chrome does not open it from the command line), turn on Developer mode, choose Load unpacked and select \"{}\", then choose Details on its card and turn on Allow User Scripts, where Chrome shows that switch",
        EXTENSION.display()
    )
}

/// Installs this program as the installed copy and registers it
/// ready is a command that runs once the running browser calls have ended and new ones wait, before anything is changed. What calls
/// the install can bring its own data up to date there. When it fails, nothing is changed.
pub async fn install(update: bool, ready: &[String]) -> Report {
    let _lock = match wait_for_lock().await {
        Ok(lock) => lock,
        Err(error) => return locked(error, "install"),
    };
    let report = install_locked(update, ready).await;
    if update && !report.ok && !report.deferred {
        update::record_failure(&report.lines.join(" "));
    }
    report
}

async fn install_locked(update: bool, ready: &[String]) -> Report {
    let version = VERSION.as_str();
    let app = APP.display();
    let mut lines: Vec<String> = Vec::new();
    ensure_state();
    if let Err(error) = fs::create_dir_all(&*APP) {
        return Report::failed(format!("Could not install into {app}: {error}"));
    }

    // A new version an earlier install left in place without seeing it pass goes back first, so the previous version is
    // never discarded for one that may not run
    let record = read_json(&activation()).unwrap_or(Value::Null);
    let previous = record["old"].as_str().map(PathBuf::from).filter(|p| p.exists());
    clean_programs(previous.as_deref());
    if let Some(previous) = previous {
        let from = record["from"].as_str().unwrap_or("The previous version").to_string();
        lines.push(format!("An earlier install of {} stopped before it finished.", record["to"].as_str().unwrap_or("a new version")));
        let expect = Expect::now(&state().await, installed_build().as_deref());
        let back = roll_back(&previous, &from, expect).await;
        lines.push(back.line);
        if !back.restored {
            return Report { deferred: back.deferred, lines, ..Report::default() };
        }
    }
    let _ = fs::remove_file(activation());

    let before = version_of(&INSTALLED).await;
    let mut target = version.to_string();
    let mut staged = None;
    if same_path(&ME, &INSTALLED) {
        lines.push(format!("{NAME} {version} is installed in {app}."));
    } else if let Some(newer) = before.clone().filter(|b| version_parts(b) > version_parts(version)) {
        lines.push(format!("{app} already holds {newer}, newer than this copy's {version}, so it was kept."));
        target = newer;
    } else if same_file(&ME, &INSTALLED) {
        lines.push(format!("{NAME} {version} is already installed in {app}."));
    } else {
        let file = sys::beside("new");
        let copied = fs::copy(&*ME, &file).and_then(|_| fs::OpenOptions::new().write(true).open(&file)?.sync_all());
        if copied.is_err() || !same_file(&ME, &file) {
            let _ = fs::remove_file(&file);
            return Report::failed(format!("Could not install into {app}: {}", copied.err().map_or("the copy does not match.".into(), |e| e.to_string())));
        }
        staged = Some(file);
    }
    let copy = staged.is_some();
    let drop_staged = |staged: &Option<PathBuf>| staged.iter().for_each(|f| drop(fs::remove_file(f)));

    // The server is taken out of service when the program changes, and when the one running is not the installed copy at
    // this version
    let running = state().await;
    let recorded = read_json(&SERVER_JSON).and_then(|s| s["pid"].as_u64()).unwrap_or(0) as u32;
    let stale = if running.server { !running.runs(&target) } else { sys::alive(recorded) };
    let expect_back = Expect::now(&running, installed_build().as_deref());
    let mut held = if copy || stale { hold_server("install").await } else { Held::None };
    if let Some(why) = held.refusal("install", "Nothing was changed") {
        drop_staged(&staged);
        lines.push(why);
        return Report { deferred: matches!(held, Held::Wait { .. }), lines, ..Report::default() };
    }
    if let Held::Stopped(line) = &held {
        lines.push(line.clone());
    }

    if let Some((program, args)) = ready.split_first() {
        let mut command = std::process::Command::new(program);
        command.args(args);
        let ran = sys::run(command, ms(60_000)).await;
        if !ran.ok {
            drop_staged(&staged);
            held.release().await;
            lines.push(format!("What has to be done before the install did not work, so nothing was changed. {}", ran.said()));
            return Report { deferred: true, lines, ..Report::default() };
        }
    }

    // The swap, on record until every step after it has passed
    let mut previous = None;
    if let Some(new) = &staged {
        let old = sys::beside("old");
        // Without the record a stop could not be put right, so nothing is swapped then
        let recorded = before.as_ref().map_or(Ok(()), |before| write_json(&activation(), &json!({ "from": before, "to": version, "old": old })));
        if let Err(error) = recorded.and_then(|()| sys::put_program(new, &INSTALLED, &old)) {
            drop_staged(&staged);
            let _ = fs::remove_file(activation());
            held.release().await;
            lines.push(format!("Could not install {version}: {} could not be replaced ({error}), so the previous version stays. A program such as a virus scanner may be reading it. Install again in a moment.", INSTALLED.display()));
            return Report { lines, ..Report::default() };
        }
        // A file with no version in it is nothing to go back to
        previous = Some(old).filter(|_| before.is_some());
    }
    stop_here("after the swap");
    let mut failed: Vec<String> = Vec::new();
    if target == version
        && let Err(error) = write_extension()
    {
        failed.push(format!("The extension could not be written to {}: {error}.", EXTENSION.display()));
    }
    stop_here("after the extension");
    // Registered before the restart, so the native host Chrome starts after the reload is the installed one
    match register_host() {
        Ok(()) => lines.push("Registered the native host with Chrome.".into()),
        Err(error) => failed.push(error),
    }

    let mut reloaded = false;
    let was_held = !matches!(held, Held::None);
    if let Held::Link(link) = std::mem::replace(&mut held, Held::None) {
        let (reload, line) = restart(link).await;
        reloaded = reload;
        lines.push(line.into());
    }
    let build = installed_build().unwrap_or_else(|| BUILD.clone());
    if was_held || copy {
        // The native host or an agent session starts a server on the freed pipe. When nobody does, the install starts the
        // installed one, so the new version is seen running before the previous one goes.
        let mut next = server_back(if running.connected { 5000 } else { 1000 }).await;
        if !next.server && previous.is_some() {
            start_server(&INSTALLED, "server.log");
            next = server_back(10_000).await;
        }
        // One from another copy is stopped once more, and so is the installed one when the extension still runs other files
        // than the new ones
        if next.server && (!next.runs(&target) || (copy && !reloaded && next.connected && next.build.as_ref() != Some(&build))) {
            match hold_server("install").await {
                Held::Link(link) => {
                    let (reload, line) = restart(link).await;
                    reloaded |= reload;
                    lines.push(if next.runs(&target) { line.into() } else { format!("Stopped a server from {} that took the pipe. {line}", next.where_from()) });
                }
                Held::Stopped(line) => lines.push(line),
                _ => {}
            }
            next = server_back(5000).await;
            if next.server && !next.runs(&target) && previous.is_none() {
                failed.push(format!("A server from {} keeps taking the pipe. Something registered to that copy starts it: reload Easy Browser Use in chrome://extensions, and restart agent sessions registered to that copy.", next.where_from()));
            }
        }
    }

    // After a reload, the extension starts the new server through the native host. It has to come back on the installed files
    // when it was connected before.
    let expect_extension = reloaded || running.connected;
    let mut now = state().await;
    let end = now_ms() + reconnect_ms();
    while expect_extension && !(now.connected && now.build.as_ref() == Some(&build)) && now_ms() < end {
        sleep(ms(500)).await;
        now = state().await;
    }
    // Files that still differ come from another folder, unless the extension may still run the previous files because Chrome
    // did not reload it
    let differs = now.connected && now.build.as_ref() != Some(&build);
    let elsewhere = (differs && (reloaded || !copy || before.is_none())).then(|| extension_elsewhere(now.build.as_deref(), &build, &EXTENSION.to_string_lossy()));
    let still_old = differs && elsewhere.is_none();
    // The new version counts as installed only once its server runs and the extension is back on its files
    let why = if previous.is_none() {
        None
    } else if !now.server {
        Some("no server started from it".to_string())
    } else if !now.runs(&target) {
        Some(format!("the server that answers runs {} from {}", if now.version.is_empty() { "another version" } else { &now.version }, now.where_from()))
    } else if elsewhere.is_some() {
        Some("Chrome did not run its extension".into())
    } else if still_old {
        Some("Chrome did not reload the extension".into())
    } else if expect_extension && !now.connected {
        Some(format!("the extension did not connect within {} s", reconnect_ms() / 1000))
    } else {
        None
    };

    if why.is_none() {
        let (done, problems) = harness::register_all().await;
        lines.extend(done);
        failed.extend(problems);
    }

    // Any step that failed after the swap puts the previous version back
    if let Some(previous) = previous.as_ref().filter(|_| why.is_some() || !failed.is_empty()) {
        let before = before.unwrap_or_default();
        let back = roll_back(previous, &before, expect_back).await;
        lines.push(format!("{version} was put in {app}, but {}.", why.as_deref().unwrap_or("a later step failed")));
        lines.extend(elsewhere);
        lines.extend(failed);
        lines.push(back.line);
        if still_old && !back.restored {
            lines.push("Reload Easy Browser Use at chrome://extensions of the everyday Chrome profile, then run the install again.".into());
        }
        return Report { lines, ..Report::default() };
    }
    let _ = fs::remove_file(activation());
    clean_programs(None);
    if copy {
        lines.push(match before.filter(|b| b != version) {
            Some(before) => format!("Installed {version} in {app}, replacing {before}."),
            None => format!("Installed {version} in {app}."),
        });
    }

    if let Some(elsewhere) = elsewhere {
        failed.push(elsewhere);
    } else if expect_extension && !now.connected {
        failed.push(format!("The extension was connected before and did not come back within {} s. Reload Easy Browser Use at chrome://extensions of the everyday Chrome profile.", reconnect_ms() / 1000));
    } else if now.connected {
        lines.push("The extension is connected.".into());
        if let Some(profile) = &now.profile {
            let others = if now.others.is_empty() { String::new() } else { format!(" The extension is also in: {}. An agent can name one in a call, and the profile command with a name changes the default.", now.others.join(", ")) };
            lines.push(format!("Agents work in the Chrome profile {profile} by default.{others}"));
        }
    } else if chrome::running() {
        lines.push(format!("The extension is not connected. One step is left for an agent that can use the desktop, or the person at this computer: {}. When Easy Browser Use is already listed there, turn it on and reload it.", load_step()));
    } else {
        lines.push(format!("Chrome is closed, so the extension could not be checked. If Easy Browser Use is not yet in Chrome, an agent that can use the desktop, or the person at this computer, does one step: {}.", load_step()));
    }

    // Only an install that passed clears a failed one on record, an automatic one or one run by hand that saw the extension on
    // the installed files
    let ok = failed.is_empty();
    if ok && (update || (now.connected && now.build.as_ref() == Some(&build) && update::failed_before())) {
        update::record(json!({ "installed": target }));
    }
    lines.extend(failed);
    Report { ok, lines, ..Report::default() }
}

/// Where a test ends this process, to show what a stop at that moment leaves
fn stop_here(at: &str) {
    if cfg!(debug_assertions) && var("EBU_STOP").as_deref() == Some(at) {
        std::process::exit(99);
    }
}

/// The build in the folder Chrome loads, from the manifest there
fn installed_build() -> Option<String> {
    let worker = read_json(&EXTENSION.join("manifest.json"))?["background"]["service_worker"].as_str()?.to_string();
    match worker.split_once('/') {
        Some((build, _)) => Some(build.into()),
        // A flat folder, as the extension is in its repository
        None => fs::read_to_string(EXTENSION.join(worker)).ok()?.split("const BUILD = '").nth(1)?.split('\'').next().map(String::from),
    }
}

// ---------- going back ----------

/// What the extension has to come back to once the previous version is in place again: connected on the files there when it
/// ran the installed files, connected when it ran files from another folder, or nothing when it was not connected
#[derive(Clone, Copy, PartialEq)]
enum Expect {
    Nothing,
    Connected,
    Installed,
}
impl Expect {
    fn now(state: &State, build: Option<&str>) -> Expect {
        match state.connected {
            false => Expect::Nothing,
            true if state.build.as_deref() == build => Expect::Installed,
            true => Expect::Connected,
        }
    }
}
struct Back {
    /// The previous program is in place again
    restored: bool,
    deferred: bool,
    line: String,
}

/// Puts the previous program back in place of a new one that did not pass: the server that now holds the pipe is paused, the
/// program goes back and writes its own extension files, the restart has the extension reload them, and the previous
/// version is then looked for running
async fn roll_back(previous: &Path, version: &str, expect: Expect) -> Back {
    let kept = "The next install puts it back.";
    let held = hold_server("install").await;
    match &held {
        Held::Wait { why, until } => return Back { restored: false, deferred: true, line: format!("{version} could not be put back yet: {why} Run the install again once {until}.") },
        Held::Blocked { why, next } => return Back { restored: false, deferred: false, line: format!("{version} could not be put back: {why} {kept} {next}") },
        _ => {}
    }
    let aside = sys::beside("old");
    if let Err(error) = sys::put_program(previous, &INSTALLED, &aside) {
        held.release().await;
        return Back { restored: false, deferred: false, line: format!("{version} could not be put back ({error}). {kept}") };
    }
    let _ = fs::remove_file(&aside);
    let mut problems = Vec::new();
    let mut command = Command::new(&*INSTALLED);
    command.arg("write-extension");
    let wrote = sys::run(command, ms(30_000)).await;
    if !wrote.ok {
        problems.push(format!("Its extension could not be written: {}.", wrote.said()));
    }
    let _ = fs::remove_file(activation());
    if let Err(error) = register_host() {
        problems.push(error);
    }
    if let Held::Link(link) = held {
        restart(link).await;
    }
    let build = installed_build();
    let mut now = server_back(5000).await;
    if !now.server {
        start_server(&INSTALLED, "server.log");
        now = server_back(10_000).await;
    }
    let back = |s: &State| s.connected && (expect != Expect::Installed || s.build == build);
    let end = now_ms() + reconnect_ms();
    while expect != Expect::Nothing && now.server && !back(&now) && now_ms() < end {
        sleep(ms(500)).await;
        now = state().await;
    }
    let why = if !now.server {
        Some("no server started from it".to_string())
    } else if !now.runs(version) {
        Some(format!("the server that answers runs {} from {}", now.version, now.where_from()))
    } else if expect != Expect::Nothing && !now.connected {
        Some(format!("the extension did not connect within {} s", reconnect_ms() / 1000))
    } else if expect != Expect::Nothing && !back(&now) {
        Some(format!("the extension runs build {}, not {}", now.build.as_deref().unwrap_or("(none reported)"), build.as_deref().unwrap_or("(none)")))
    } else {
        None
    };
    clean_programs(None);
    let mut line = match why {
        Some(why) => format!("{version} is back in {}, but {why}.", APP.display()),
        None => format!("{version} is back in its place."),
    };
    for problem in problems {
        line = format!("{line} {problem}");
    }
    Back { restored: true, deferred: false, line }
}

// ---------- check, profile and uninstall ----------

/// What is missing, one line each, changing nothing
pub async fn check() -> Report {
    let Some(version) = version_of(&INSTALLED).await else {
        return Report::failed(format!("{NAME} is not installed in {}. To install it, run {COMMAND}.", APP.display()));
    };
    let mut missing = Vec::new();
    if version_parts(&VERSION) > version_parts(&version) {
        missing.push(format!("The installed copy is {version}, older than this copy's {}.", *VERSION));
    }
    missing.extend(host_problems());
    if chrome::chrome_path().is_none() {
        missing.push("Chrome could not be found.".into());
    }
    missing.extend(harness::problems().await);
    let now = state().await;
    if now.server && !same_path(Path::new(&now.app), &APP) {
        missing.push(format!("The running server is from {}, not the installed copy.", now.app));
    }
    let build = installed_build().unwrap_or_default();
    if !now.connected {
        missing.push(match (chrome::running(), now.others.is_empty(), &now.profile) {
            (false, ..) => "Chrome is closed, so the extension is not connected.".into(),
            (true, false, Some(profile)) => format!("The Chrome profile agents use by default, {profile}, is not connected. The extension is also in: {}.", now.others.join(", ")),
            _ => "The extension is not connected to the server.".into(),
        });
    } else if now.build.as_ref() != Some(&build) {
        missing.push(extension_elsewhere(now.build.as_deref(), &build, &EXTENSION.to_string_lossy()));
    }
    if let Some(error) = read_json(&update::file()).and_then(|u| u["error"].as_str().map(String::from)) {
        missing.push(format!("The last automatic update failed: {error}"));
    }
    if missing.is_empty() {
        let profile = now.profile.map(|p| format!(" Agents work in the Chrome profile {p} by default.")).unwrap_or_default();
        return Report { ok: true, lines: vec![format!("{NAME} {version} is installed, registered and connected.{profile}{}", now.scripts.map(|off| format!(" {off}")).unwrap_or_default())], ..Report::default() };
    }
    Report { lines: missing, ..Report::default() }
}

/// Names the Chrome profile agents work in, or changes it
pub async fn profile(name: Option<&str>) -> Report {
    if name.is_some() && !state().await.server {
        start_server(&server_program(), "server.log");
        server_back(5000).await;
        sleep(ms(3000)).await; // the extensions connect
    }
    if let Some(name) = name {
        let Some(mut link) = Control::open().await else { return Report::failed("The server could not be started, so nothing was changed.") };
        let answer = link.request("profile", ms(10_000), json!({ "name": name })).await;
        return match answer["name"].as_str() {
            Some(name) => Report { ok: true, lines: vec![format!("Agents now work in the Chrome profile {name} by default.")], ..Report::default() },
            None => Report::failed(answer["error"].as_str().unwrap_or("The server did not answer.")),
        };
    }
    let now = state().await;
    let mut lines = vec![match &now.profile {
        Some(profile) => format!("Agents work in the Chrome profile {profile} by default{}.", if now.connected { "" } else { ", which is not connected" }),
        None => "No Chrome profile is chosen yet. The one the extension is added to is.".into(),
    }];
    if !now.others.is_empty() {
        lines.push(format!("The extension is also in: {}.", now.others.join(", ")));
    }
    Report { ok: true, lines, ..Report::default() }
}

/// Removes the extension (when it is connected), the server and helper, the registrations, and every file. Stops before
/// deleting anything while a server still runs.
pub async fn uninstall() -> Report {
    let _lock = match wait_for_lock().await {
        Ok(lock) => lock,
        Err(error) => return locked(error, "uninstall"),
    };
    let mut lines = Vec::new();
    let first = stop_server().await;
    let removed = first.extension.as_deref() == Some("gone");
    if removed {
        lines.push("The extension was asked to remove itself from Chrome, and it disconnected and did not come back.".into());
    }
    if let Some(refusal) = first.refusal {
        lines.push(format!("{}: {refusal}", if first.extension.is_some() { "Nothing else was removed" } else { "Nothing was removed" }));
        return Report { deferred: first.deferred, lines, ..Report::default() };
    }
    lines.extend(first.line);

    let mut left: Vec<String> = first.left.iter().map(|tab| format!("An agent's tab stayed open in a window that is out of sight, and goes when Chrome is closed: {tab}")).collect();
    if sys::registered_host().is_some() {
        match sys::unregister_host() {
            Ok(()) => lines.push("Removed the native host registration.".into()),
            Err(error) => left.push(format!("The native host registration {} could not be removed: {error}", sys::host_registration())),
        }
    }
    let (done, problems) = harness::remove_all().await;
    lines.extend(done);
    left.extend(problems);

    match remove_files(&mut lines).await {
        Ok(()) => lines.push(format!("Deleted {}.", STATE.display())),
        Err(why) => left.push(why),
    }
    let extension_left = !removed;
    if extension_left {
        let declined = if matches!(first.extension.as_deref(), Some("stayed" | "reconnected" | "failed")) { "The extension did not remove itself from Chrome. " } else { "" };
        left.push(format!("{declined}If Easy Browser Use is still in chrome://extensions of the everyday Chrome profile, remove it there."));
    }
    let only_extension = extension_left && left.len() == 1;
    let ok = left.is_empty();
    lines.extend(left);
    Report { ok, extension_left: only_extension, lines, ..Report::default() }
}

#[derive(Default)]
struct Stopped {
    /// What became of the extension when it was asked to remove itself
    extension: Option<String>,
    /// Agents' tabs that stayed open
    left: Vec<String>,
    line: Option<String>,
    refusal: Option<String>,
    deferred: bool,
}
/// Stops the server that owns the pipe once its running calls end, having the extension remove itself first. Says only what
/// it saw: whether the extension went away after the request, and whether the server process ended.
async fn stop_server() -> Stopped {
    match hold_server("uninstall").await {
        Held::None => Stopped::default(),
        Held::Stopped(line) => Stopped { line: Some(line), ..Stopped::default() },
        Held::Wait { why, until } => Stopped { refusal: Some(format!("{why} Run the uninstall again once {until}.")), deferred: true, ..Stopped::default() },
        Held::Blocked { why, next } => Stopped { refusal: Some(format!("{why} {next}")), ..Stopped::default() },
        Held::Link(mut link) => {
            let pid = link.pid();
            let answer = link.request("uninstall", ms(120_000), json!({})).await;
            drop(link);
            let left = answer["left"].as_array().into_iter().flatten().filter_map(|t| t.as_str().map(String::from)).collect();
            let extension = answer["extension"].as_str().map(String::from);
            if !gone(pid, 10_000).await {
                return Stopped { extension, left, refusal: Some(format!("The server (process {pid}) did not stop. End it, then run the uninstall again.")), ..Stopped::default() };
            }
            Stopped { extension, left, line: Some("Stopped the server.".into()), ..Stopped::default() }
        }
    }
}

/// Deletes the state folder with no server running from it. An agent session still open starts the server again on its next
/// call. Once the program is moved out no server can start from it, and one that started before is stopped, the same
/// checked way, before any other file goes.
async fn remove_files(lines: &mut Vec<String>) -> Result<(), String> {
    // A program that still runs, this one included, cannot be deleted on Windows, but it can be moved out of the folder. It goes
    // to the temporary files, where this deletes it once nothing runs from it.
    let mut moved = Vec::new();
    for entry in fs::read_dir(&*APP).into_iter().flatten().flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with(NAME) && entry.path().is_file() && (cfg!(unix) || fs::remove_file(entry.path()).is_err()) {
            let aside = std::env::temp_dir().join(format!("{NAME}-removed-{}{}", random_hex(4), if cfg!(windows) { ".exe" } else { "" }));
            match fs::rename(entry.path(), &aside) {
                Ok(()) => moved.push(aside),
                Err(error) if entry.path().exists() => return Err(format!("{} could not be removed ({error}). Close the program that has it open, then run the uninstall again.", entry.path().display())),
                Err(_) => {}
            }
        }
    }
    delete_later(&moved);
    sleep(ms(1000)).await; // a server that was starting when the program moved is listening by now
    let mut error = None;
    for _ in 0..3 {
        let late = stop_server().await;
        if let Some(refusal) = late.refusal {
            return Err(format!("A server started again during the uninstall. {} was not deleted: {refusal}", STATE.display()));
        }
        if let Some(line) = late.line {
            lines.push(format!("A server started again during the uninstall. {line}"));
        }
        for _ in 0..10 {
            // The helper stops a moment after the server that ran it, so its files may take a few tries
            error = fs::remove_dir_all(&*STATE).err().filter(|_| STATE.exists());
            if error.is_none() {
                break;
            }
            sleep(ms(250)).await;
        }
        if !pipe_held().await {
            break;
        }
    }
    if pipe_held().await {
        return Err(format!("A server keeps starting on {}. Close the agent sessions that use Easy Browser Use, then run the uninstall again.", *PIPE));
    }
    match error {
        Some(error) => Err(format!("{} could not be deleted ({error}). Delete it once nothing runs from it.", STATE.display())),
        None => Ok(()),
    }
}

/// Deletes files that may still run, a little later and without this process
fn delete_later(files: &[PathBuf]) {
    for file in files {
        if fs::remove_file(file).is_ok() || !cfg!(windows) {
            continue;
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            let mut command = Command::new(sys::system32("cmd.exe"));
            command.raw_arg(format!("/d /c for /l %i in (1,1,20) do @(ping -n 2 127.0.0.1 >nul & del \"{0}\" 2>nul & if not exist \"{0}\" exit)", file.display()));
            command.current_dir(std::env::temp_dir()).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
            sys::hide_window(&mut command);
            let _ = command.spawn();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_manifest_names_files_in_the_builds_own_folder() {
        let manifest: Value = serde_json::from_slice(&manifest()).unwrap();
        assert_eq!(manifest["background"]["service_worker"], format!("{}/background.js", *BUILD));
        assert!(manifest["icons"]["16"].as_str().unwrap().starts_with(BUILD.as_str()));
        assert!(manifest["key"].is_string());
    }
}
