//! What every part of the program shares: where state and the installed copy live, the logs, small files written whole,
//! times, random names, and the words of the extension this program carries.
use serde_json::Value;
use std::{
    env, fs,
    io::Write,
    path::{Path, PathBuf},
    sync::LazyLock,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

include!(concat!(env!("OUT_DIR"), "/extension.rs"));

pub const NAME: &str = "easy-browser-use";
/// The name the extension asks Chrome for. A test's own registration gives another.
pub static HOST_NAME: LazyLock<String> = LazyLock::new(|| var("EBU_HOST_KEY").and_then(|key| Some(key.rsplit_once(r"NativeMessagingHosts\")?.1.to_string())).unwrap_or_else(|| "easy_browser_use".into()));
pub const REPO: &str = "LeeorNahum/easy-browser-use-skill";
pub const PROGRAM: &str = if cfg!(windows) { "easy-browser-use.exe" } else { "easy-browser-use" };

/// This program's version
pub static VERSION: LazyLock<String> = LazyLock::new(|| marked_version().unwrap_or_else(|| env!("CARGO_PKG_VERSION").to_string()));

/// The version a test wrote at the end of a copy of this program, so one build can play several releases
fn marked_version() -> Option<String> {
    if !cfg!(debug_assertions) {
        return None;
    }
    use std::io::{Read, Seek, SeekFrom};
    let mut file = fs::File::open(env::current_exe().ok()?).ok()?;
    file.seek(SeekFrom::End(-40)).ok()?;
    let mut tail = String::new();
    file.read_to_string(&mut tail).ok()?;
    Some(tail.strip_prefix("ebu-test-version:")?.trim().to_string())
}

pub fn var(name: &str) -> Option<String> {
    env::var(name).ok().filter(|v| !v.is_empty())
}
pub fn var_ms(name: &str, default: u64) -> Duration {
    Duration::from_millis(var(name).and_then(|v| v.parse().ok()).unwrap_or(default))
}
/// EBU_FAST shortens the waits for tests
pub static FAST: LazyLock<bool> = LazyLock::new(|| var("EBU_FAST").is_some());

pub fn home() -> PathBuf {
    PathBuf::from(var(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).unwrap_or_else(|| ".".into()))
}

/// Where a per-user program keeps its data
pub fn local_data() -> PathBuf {
    if cfg!(windows) {
        var("LOCALAPPDATA").map(PathBuf::from).unwrap_or_else(|| home().join("AppData").join("Local"))
    } else if cfg!(target_os = "macos") {
        home().join("Library").join("Application Support")
    } else {
        var("XDG_DATA_HOME").map(PathBuf::from).unwrap_or_else(|| home().join(".local").join("share"))
    }
}

/// EBU_STATE_DIR and EBU_PIPE exist for tests, so a test server never meets the real one. The tests in here have a folder of their own.
pub static STATE: LazyLock<PathBuf> = LazyLock::new(|| {
    if cfg!(test) {
        return std::env::temp_dir().join(format!("{NAME}-unit-{}", std::process::id()));
    }
    var("EBU_STATE_DIR").map(PathBuf::from).unwrap_or_else(|| local_data().join(NAME))
});
/// The one installed copy. Chrome loads the extension from here and every registration points here, so these paths
/// stay the same across updates.
pub static APP: LazyLock<PathBuf> = LazyLock::new(|| STATE.join("app"));
pub static INSTALLED: LazyLock<PathBuf> = LazyLock::new(|| APP.join(PROGRAM));
pub static EXTENSION: LazyLock<PathBuf> = LazyLock::new(|| APP.join("extension"));
pub static SERVER_JSON: LazyLock<PathBuf> = LazyLock::new(|| STATE.join("server.json"));

/// The pipe (a socket on macOS and Linux) the server listens on, one per user
pub static PIPE: LazyLock<String> = LazyLock::new(|| {
    var("EBU_PIPE").unwrap_or_else(|| {
        if cfg!(windows) {
            let user: String = crate::sys::user_name().to_lowercase().chars().map(|c| if c.is_ascii_alphanumeric() || "._-".contains(c) { c } else { '_' }).collect();
            format!(r"\\.\pipe\easy-browser-use-{user}")
        } else {
            STATE.join("server.sock").to_string_lossy().into_owned()
        }
    })
});

/// The file this process was started from. It stays the path it had at the start, also after an update moved the file
/// aside.
pub static ME: LazyLock<PathBuf> = LazyLock::new(|| env::current_exe().unwrap_or_else(|_| INSTALLED.clone()));
/// Whether this process runs as the installed copy. Only that copy updates itself.
pub static IS_INSTALLED: LazyLock<bool> = LazyLock::new(|| same_path(&ME, &INSTALLED));

pub fn same_path(a: &Path, b: &Path) -> bool {
    let plain = |p: &Path| {
        let full = std::path::absolute(p).unwrap_or_else(|_| p.to_path_buf()).to_string_lossy().replace('/', std::path::MAIN_SEPARATOR_STR);
        let full = full.strip_prefix(r"\\?\").unwrap_or(&full).to_string();
        if cfg!(windows) { full.to_lowercase() } else { full }
    };
    plain(a) == plain(b)
}

/// The extension build this program carries, from the BUILD constant in its worker. Chrome's running extension reports
/// its own in its hello, so the two show whether Chrome runs the files this program installed.
pub static BUILD: LazyLock<String> = LazyLock::new(|| {
    let worker = extension_file("background.js").and_then(|b| std::str::from_utf8(b).ok()).unwrap_or("");
    let own = worker.split("const BUILD = '").nth(1).and_then(|rest| rest.split('\'').next()).unwrap_or("unknown").to_string();
    // A copy that plays another release in a test plays another build too
    if *VERSION == env!("CARGO_PKG_VERSION") { own } else { format!("{}-2000-01-01.1", *VERSION) }
});
pub fn extension_file(name: &str) -> Option<&'static [u8]> {
    EXTENSION_FILES.iter().find(|(n, _)| *n == name).map(|(_, bytes)| *bytes)
}
pub fn extension_id() -> String {
    extension_file("extension-id.txt").map(|b| String::from_utf8_lossy(b).trim().to_string()).unwrap_or_default()
}

/// The folder for this program's data, which only this user can open: it holds screenshots, logs and the server's token
pub fn ensure_state() {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};
        let _ = fs::DirBuilder::new().recursive(true).mode(0o700).create(&*STATE);
        if fs::metadata(&*STATE).is_ok_and(|m| m.mode() & 0o077 != 0) {
            let _ = fs::set_permissions(&*STATE, fs::Permissions::from_mode(0o700));
        }
    }
    #[cfg(not(unix))]
    let _ = fs::create_dir_all(&*STATE);
}
/// How new files are made: for this user alone. Windows keeps other users out of the folder by itself.
pub fn private() -> fs::OpenOptions {
    #[allow(unused_mut)]
    let mut options = fs::OpenOptions::new();
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options
}

pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as i64
}

/// A moment as 2026-12-23T14:05:09.123Z
pub fn iso(ms: i64) -> String {
    let (days, rest) = (ms.div_euclid(86_400_000), ms.rem_euclid(86_400_000));
    // Civil date from days since 1970, by Howard Hinnant's algorithm
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let (day, month) = (doy - (153 * mp + 2) / 5 + 1, if mp < 10 { mp + 3 } else { mp - 9 });
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z", rest / 3_600_000, rest / 60_000 % 60, rest / 1000 % 60, rest % 1000)
}

pub fn random_hex(bytes: usize) -> String {
    let mut raw = vec![0u8; bytes];
    getrandom::fill(&mut raw).expect("the system's random numbers");
    raw.iter().map(|b| format!("{b:02x}")).collect()
}

/// One line in a log in the state folder. A log that cannot be written never stops the work.
pub fn log_to(file: &str, line: &str) {
    ensure_state();
    let path = STATE.join(file);
    // A log over 5 MB starts again, keeping the one before it
    if fs::metadata(&path).is_ok_and(|m| m.len() > 5 * 1024 * 1024) {
        let _ = fs::rename(&path, STATE.join(format!("{file}.1")));
    }
    if let Ok(mut out) = private().create(true).append(true).open(path) {
        let _ = out.write_all(format!("{} {line}\n", iso(now_ms())).as_bytes());
    }
}
/// Writes a line to server.log
#[macro_export]
macro_rules! log {
    ($($part:tt)*) => { $crate::common::log_to("server.log", &format!($($part)*)) };
}

pub fn read_json(file: &Path) -> Option<Value> {
    serde_json::from_slice(&fs::read(file).ok()?).ok()
}
pub fn write_json(file: &Path, value: &Value) -> std::io::Result<()> {
    write_whole(file, serde_json::to_string_pretty(value)?.as_bytes())
}
/// Writes a file so that it holds either what it held before or all of the new bytes, however this process ends
pub fn write_whole(file: &Path, bytes: &[u8]) -> std::io::Result<()> {
    if let Some(folder) = file.parent() {
        fs::create_dir_all(folder)?;
    }
    let tmp = file.with_file_name(format!("{}.{}.tmp", file.file_name().unwrap_or_default().to_string_lossy(), random_hex(4)));
    let done = (|| {
        let mut out = private().write(true).create_new(true).open(&tmp)?;
        // One that is there already, such as a harness's settings, keeps who may read it
        #[cfg(unix)]
        if let Ok(there) = fs::metadata(file) {
            out.set_permissions(there.permissions())?;
        }
        out.write_all(bytes)?;
        out.sync_all()?;
        drop(out);
        // Another program can hold the old file open for a moment
        for attempt in 0.. {
            match fs::rename(&tmp, file) {
                Err(_) if attempt < 20 => std::thread::sleep(Duration::from_millis(50)),
                result => return result,
            }
        }
        unreachable!()
    })();
    if done.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    done
}

/// [major, minor, patch] of a version, so two compare in order. Anything unreadable is 0.0.0.
pub fn version_parts(version: &str) -> [u64; 3] {
    let mut parts = version.trim_start_matches('v').split(['.', '-', '+']).map(|p| p.parse().unwrap_or(0));
    [parts.next().unwrap_or(0), parts.next().unwrap_or(0), parts.next().unwrap_or(0)]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dates() {
        assert_eq!(iso(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso(1_798_034_709_123), "2026-12-23T14:05:09.123Z");
        assert_eq!(iso(951_782_400_000), "2000-02-29T00:00:00.000Z");
    }

    #[test]
    fn versions_compare_by_number() {
        assert!(version_parts("4.10.0") > version_parts("4.9.9"));
        assert!(version_parts("v4.0.1") > version_parts("4.0.0"));
        assert_eq!(version_parts("nonsense"), [0, 0, 0]);
    }

    #[test]
    fn the_carried_extension_names_its_build() {
        assert!(BUILD.chars().all(|c| c.is_ascii_alphanumeric() || ".-".contains(c)) && BUILD.len() > 5, "{}", *BUILD);
        assert_eq!(extension_id().len(), 32);
    }
}
