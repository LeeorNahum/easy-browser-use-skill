//! Finding Chrome, telling whether it runs, launching it when it is closed so the user's session restores as usual, and
//! the names of its profiles.
use crate::common::*;
use serde_json::Value;
use std::{
    fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

pub fn chrome_path() -> Option<PathBuf> {
    if let Some(path) = var("EBU_CHROME") {
        return Some(PathBuf::from(path)).filter(|p| p.exists());
    }
    #[cfg(windows)]
    for hive in ["HKCU", "HKLM"] {
        if let Some(path) = crate::sys::registry_text(&format!(r"{hive}\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe"), "").map(PathBuf::from).filter(|p| p.exists()) {
            return Some(path);
        }
    }
    let guesses: Vec<PathBuf> = if cfg!(windows) {
        ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"].into_iter().filter_map(var).map(|root| Path::new(&root).join(r"Google\Chrome\Application\chrome.exe")).collect()
    } else if cfg!(target_os = "macos") {
        let app = "Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
        vec![Path::new("/").join(app), home().join(app)]
    } else {
        return ["google-chrome", "google-chrome-stable"].into_iter().find_map(crate::sys::find_on_path);
    };
    guesses.into_iter().find(|p| p.exists())
}

/// The everyday Chrome's folder, or the one EBU_CHROME_USER_DATA names for a test profile
pub fn user_data() -> PathBuf {
    if let Some(folder) = var("EBU_CHROME_USER_DATA") {
        return PathBuf::from(folder);
    }
    if cfg!(windows) {
        local_data().join("Google").join("Chrome").join("User Data")
    } else if cfg!(target_os = "macos") {
        local_data().join("Google").join("Chrome")
    } else {
        var("XDG_CONFIG_HOME").map(PathBuf::from).unwrap_or_else(|| home().join(".config")).join("google-chrome")
    }
}

/// Whether a Chrome is running on that folder. This tells the everyday Chrome apart from any other.
pub fn running() -> bool {
    #[cfg(windows)]
    {
        let lock = user_data().join("lockfile");
        lock.exists() && crate::sys::held(&lock)
    }
    // A link named for the computer and the process id of the Chrome that holds the folder
    #[cfg(unix)]
    fs::read_link(user_data().join("SingletonLock")).ok().and_then(|to| to.to_string_lossy().rsplit('-').next()?.parse().ok()).is_some_and(crate::sys::alive)
}

/// Launches Chrome so it opens the user's profile and restores whatever their startup setting says. beside is for a Chrome that
/// runs already without this profile: it then starts the profile and its extension with no window.
pub fn launch(profile: Option<&str>, beside: bool) -> Result<PathBuf, String> {
    let Some(chrome) = chrome_path() else { return Err("Chrome is not installed where the system records it.".into()) };
    let mut extra: Vec<String> = var("EBU_CHROME_ARGS").and_then(|v| serde_json::from_str(&v).ok()).unwrap_or_default();
    if beside {
        extra.push("--no-startup-window".into());
    }
    #[allow(unused_mut)]
    let mut command;
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let usual = profile.is_none_or(|p| local_state()["profile"]["last_used"] == p);
        if extra.is_empty() && usual {
            // Started the way the Start menu starts it, through Explorer, so it gets the user's whole environment rather
            // than the trimmed one this server runs with, and so does everything Chrome starts in turn
            command = Command::new(PathBuf::from(var("SystemRoot").unwrap_or_else(|| r"C:\Windows".into())).join("explorer.exe"));
            command.arg(&chrome);
        } else {
            command = Command::new(crate::sys::system32("cmd.exe"));
            let named = profile.map(|p| format!("--profile-directory={p}"));
            let args: String = extra.iter().chain(named.as_ref()).map(|a| format!(" \"{a}\"")).collect();
            command.raw_arg(format!("/d /c start \"\" /min \"{}\"{args}", chrome.display())).current_dir(chrome.parent().unwrap_or(Path::new(".")));
        }
        crate::sys::hide_window(&mut command);
    }
    #[cfg(unix)]
    {
        command = Command::new(&chrome);
        command.args(&extra).args(profile.map(|p| format!("--profile-directory={p}")));
        std::os::unix::process::CommandExt::process_group(&mut command, 0);
    }
    command.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    command.spawn().map_err(|error| format!("Chrome could not be launched from {}: {error}.", chrome.display()))?;
    crate::log!("launched Chrome {}", chrome.display());
    Ok(chrome)
}

/// A profile as Chrome keeps it on disk
pub struct Found {
    pub folder: String,
    pub name: String,
    /// The account it is signed in to
    pub account: Option<String>,
    /// Whether the extension has been in it
    pub set_up: bool,
}
fn local_state() -> Value {
    read_json(&user_data().join("Local State")).unwrap_or(Value::Null)
}
fn storage_in(folder: &str) -> PathBuf {
    user_data().join(folder).join("Local Extension Settings").join(extension_id())
}
/// Chrome's profiles. Two with one name are told apart by their folders.
pub fn profiles() -> Vec<Found> {
    let state = local_state();
    let Some(known) = state["profile"]["info_cache"].as_object() else { return vec![] };
    let text = |v: &Value| v.as_str().map(str::trim).filter(|t| !t.is_empty()).map(String::from);
    known
        .iter()
        .map(|(folder, info)| {
            let mut name = text(&info["name"]).unwrap_or_else(|| folder.clone());
            if known.iter().any(|(other, info)| other != folder && info["name"] == name.as_str()) {
                name = format!("{name} ({folder})");
            }
            Found { folder: folder.clone(), name, account: text(&info["user_name"]), set_up: storage_in(folder).is_dir() }
        })
        .collect()
}
/// The profile whose extension keeps this id in its storage. Chrome gives an extension neither its folder nor its name, so the
/// id is looked for in each profile's copy of that storage.
pub fn profile_of(id: &str) -> Option<Found> {
    profiles().into_iter().find(|p| p.set_up && holds(&storage_in(&p.folder), id.as_bytes()))
}
/// Whether a profile is open in the running Chrome. True when Chrome does not say.
pub fn is_open(folder: &str) -> bool {
    local_state()["profile"]["last_active_profiles"].as_array().is_none_or(|open| open.iter().any(|f| f == folder))
}

fn holds(storage: &Path, id: &[u8]) -> bool {
    let Ok(files) = fs::read_dir(storage) else { return false };
    files.flatten().filter(|f| f.path().extension().is_some_and(|e| e == "log" || e == "ldb")).any(|f| fs::read(f.path()).is_ok_and(|bytes| bytes.windows(id.len()).any(|w| w == id)))
}
