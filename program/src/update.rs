//! Keeps the installed copy current. The server that runs as the installed copy looks up the latest release on GitHub at
//! start and every few hours. When it is newer, it downloads this system's program, checks it against the release's
//! checksums and its own version, and once no browser call or transfer is running, runs the install from it. That
//! install pauses this server, puts the new program in place, has the extension reload and restarts the server. When
//! browser calls start again before it can pause, it changes nothing and the update is tried again a little later. A
//! version whose install failed waits for the next regular check, and its failure stays on record until an install
//! passes. A server running from anywhere else never updates.
use crate::{common::*, ipc::ms, log, server::Server, sys};
use serde_json::{Value, json};
use sha2::Digest;
use std::{
    cell::RefCell,
    fs,
    path::{Path, PathBuf},
    process::Command,
    rc::Rc,
};
use tokio::{task::spawn_local, time::sleep};

const EVERY_MS: i64 = 4 * 3_600_000;
/// The exit code of an install that waited for browser calls and changed nothing
pub const DEFERRED: i32 = 75;

/// This system's file in a release
pub const ASSET: &str = if cfg!(all(windows, target_arch = "x86_64")) {
    "easy-browser-use-windows-x64.exe"
} else if cfg!(windows) {
    "easy-browser-use-windows-arm64.exe"
} else if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
    "easy-browser-use-macos-arm64"
} else if cfg!(target_os = "macos") {
    "easy-browser-use-macos-x64"
} else if cfg!(target_arch = "aarch64") {
    "easy-browser-use-linux-arm64"
} else {
    "easy-browser-use-linux-x64"
};

thread_local! {
    /// The version waiting for the server to be idle, or being installed
    static PENDING: RefCell<Option<String>> = const { RefCell::new(None) };
}
fn set_pending(version: Option<&str>) {
    PENDING.with_borrow_mut(|p| *p = version.map(String::from));
}

pub fn file() -> PathBuf {
    STATE.join("update.json")
}
/// The outcome of the last check or install. A record without an error clears the last one.
pub fn record(mut fields: Value) {
    fields["checked"] = json!(iso(now_ms()));
    fields["looked"] = json!(now_ms());
    let _ = write_json(&file(), &fields);
}
/// An install of this version that did not pass. Only an install that passes replaces this record.
pub fn record_failure(error: &str) {
    record_failed(error, &VERSION);
}
fn record_failed(error: &str, version: &str) {
    record(json!({ "error": error, "failed": version, "failedAt": now_ms() }));
}
/// The outcome of a check, keeping a failed install on record, since a check never shows that the installed copy passed
fn record_check(mut fields: Value) {
    if let Some(last) = read_json(&file()).filter(|l| l["failed"].is_string()) {
        for key in ["error", "failed", "failedAt"] {
            fields[key] = last[key].clone();
        }
    }
    record(fields);
}
pub fn failed_before() -> bool {
    read_json(&file()).is_some_and(|u| u["error"].is_string())
}

/// What status says about updates: the last failure, and a version that is about to be installed
pub fn status() -> Value {
    let error = read_json(&file()).map(|u| u["error"].clone()).unwrap_or(Value::Null);
    json!({ "error": error, "pending": PENDING.with_borrow(Clone::clone) })
}

/// Starts the checks, in a server that runs as the installed copy
pub fn schedule(server: Rc<Server>) {
    if var("EBU_UPDATE").as_deref() == Some("off") {
        return;
    }
    spawn_local(async move {
        sleep(ms(3000)).await;
        loop {
            let again = check(&server).await.unwrap_or_else(|error| {
                set_pending(None);
                log!("update failed: {error}");
                record_check(json!({ "error": error }));
                EVERY_MS
            });
            sleep(ms(again)).await;
        }
    });
}

/// Fetches an address with curl, which Windows, macOS and nearly every Linux carry, so the system's own proxy and
/// certificate settings apply. With a file, the answer goes there.
async fn fetch(url: &str, to: Option<&Path>) -> Result<String, String> {
    #[cfg(windows)]
    let mut command = Command::new(Some(sys::system32("curl.exe")).filter(|c| c.exists()).unwrap_or_else(|| "curl".into()));
    #[cfg(not(windows))]
    let mut command = Command::new("curl");
    command.args(["--fail", "--location", "--silent", "--show-error", "--connect-timeout", "20", "--max-time", "600", "--user-agent", NAME]);
    if let Some(file) = to {
        command.arg("--output").arg(file);
    }
    command.arg(url);
    let ran = sys::run(command, ms(620_000)).await;
    if ran.ok { Ok(ran.out) } else { Err(ran.said()) }
}

/// Looks for a newer release and installs it. Returns how long to wait before the next look.
async fn check(server: &Rc<Server>) -> Result<i64, String> {
    // EBU_UPDATE_SOURCE points tests at a local stand-in for GitHub
    let latest = var("EBU_UPDATE_SOURCE").map(|s| format!("{s}/latest")).unwrap_or_else(|| format!("https://api.github.com/repos/{REPO}/releases/latest"));
    let release = match fetch(&latest, None).await {
        // Before the first release is out there is none to look up
        Err(error) if error.contains("404") => {
            record_check(json!({}));
            return Ok(EVERY_MS);
        }
        // A computer that is offline looks again soon. Only when that goes on for days is it said.
        Err(error) if !*FAST && read_json(&file()).is_none_or(|u| now_ms() - u["looked"].as_i64().unwrap_or_else(now_ms) < 3 * 24 * 3_600_000) => {
            log!("could not look up the latest release: {error}");
            return Ok(10 * 60_000);
        }
        answer => answer.map_err(|error| format!("Could not look up the latest release on GitHub ({error})."))?,
    };
    let release: Value = serde_json::from_str(&release).map_err(|_| "GitHub's answer about the latest release could not be read.".to_string())?;
    let version = release["tag_name"].as_str().unwrap_or("").trim_start_matches('v').to_string();
    if version_parts(&version) <= version_parts(&VERSION) {
        record_check(json!({ "latest": version }));
        return Ok(EVERY_MS);
    }
    // A version whose install failed is tried again at the next regular check, not each time the server starts
    let last = read_json(&file()).unwrap_or(Value::Null);
    let since = now_ms() - last["failedAt"].as_i64().unwrap_or(0);
    if last["failed"] == version.as_str() && since < EVERY_MS {
        log!("the install of {version} failed recently, so it waits for the next check");
        return Ok((EVERY_MS - since).max(60_000));
    }
    log!("a newer version is available {version}");
    let program = download(&release, &version).await?;
    set_pending(Some(&version));
    while !server.is_idle() {
        sleep(ms(if *FAST { 200 } else { 5000 })).await;
    }
    log!("installing {version}");
    let code = install(&program, &version).await?;
    set_pending(None);
    log!("the install of {version} exited with {code}");
    if code == DEFERRED {
        return Ok(var_ms("EBU_UPDATE_RETRY_MS", 10 * 60_000).as_millis() as i64);
    }
    if code != 0 && read_json(&file()).is_none_or(|u| u["failed"] != version.as_str()) {
        record_failed(&format!("The install of {version} stopped with exit code {code}. See update.log in {}.", STATE.display()), &version);
    }
    Ok(EVERY_MS)
}

/// Downloads this system's program from the release and returns its file. One that does not match the release's checksum,
/// or is not the version the release names, is refused.
async fn download(release: &Value, version: &str) -> Result<PathBuf, String> {
    let address = |name: &str| release["assets"].as_array().into_iter().flatten().find(|a| a["name"] == name).and_then(|a| a["browser_download_url"].as_str()).ok_or(format!("The release {version} has no file {name}."));
    let sums = fetch(address("SHA256SUMS")?, None).await.map_err(|error| format!("Could not download the checksums of {version} ({error})."))?;
    let expected = checksum(&sums, ASSET).ok_or(format!("The checksums of {version} name no {ASSET}."))?;
    let folder = STATE.join("update");
    let _ = fs::remove_dir_all(&folder);
    fs::create_dir_all(&folder).map_err(|error| format!("The folder {} could not be made ({error}).", folder.display()))?;
    let file = folder.join(PROGRAM);
    fetch(address(ASSET)?, Some(&file)).await.map_err(|error| format!("Could not download {version} ({error})."))?;
    let bytes = fs::read(&file).map_err(|error| format!("The download of {version} could not be read ({error})."))?;
    if hex(&sha2::Sha256::digest(&bytes)) != expected {
        let _ = fs::remove_file(&file);
        return Err(format!("The download of {version} does not match its checksum, so it was not installed."));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&file, fs::Permissions::from_mode(0o755));
    }
    let mut command = Command::new(&file);
    command.arg("--version");
    let says = sys::run(command, ms(20_000)).await;
    let holds = says.out.trim().rsplit(' ').next().unwrap_or("").to_string();
    if !says.ok || holds != version {
        return Err(format!("The download holds {}, not {version}, so it was not installed.", if holds.is_empty() { "no version" } else { &holds }));
    }
    Ok(file)
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}
/// The checksum a SHA256SUMS file gives for a name
fn checksum(sums: &str, name: &str) -> Option<String> {
    sums.lines().find_map(|line| {
        let (sum, file) = line.trim().split_once(char::is_whitespace)?;
        (file.trim_start().trim_start_matches('*') == name && sum.len() == 64).then(|| sum.to_lowercase())
    })
}

/// Runs the new version's own install, detached, since it restarts this server. Its output goes to update.log. Gives its
/// exit code when this server is still there to hear it.
async fn install(program: &Path, version: &str) -> Result<i32, String> {
    let out = fs::OpenOptions::new().create(true).append(true).open(STATE.join("update.log")).ok();
    let started = sys::spawn_detached(program, &["install", "--update"], out);
    let mut child = started.map_err(|error| format!("Could not start the install of {version} ({error})."))?;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return Ok(status.code().unwrap_or(-1)),
            Ok(None) => sleep(ms(200)).await,
            Err(error) => return Err(format!("The install of {version} could not be followed ({error}).")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checksums_are_read_by_name() {
        let sum = "A".repeat(64);
        let sums = format!("{}  other\n{sum} *{ASSET}\n", "b".repeat(64));
        assert_eq!(checksum(&sums, ASSET), Some("a".repeat(64)));
        assert_eq!(checksum(&sums, "missing"), None);
        assert_eq!(checksum(&format!("abc  {ASSET}"), ASSET), None);
    }
}
