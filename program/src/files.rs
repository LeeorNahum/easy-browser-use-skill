//! Folders and files on the user's side of a transfer: safe and unique names, moving a finished download, and confirming
//! that a file is really there.
use crate::{common::random_hex, server::ToolError, sys};
use serde_json::{Value, json};
use std::{
    fs, io,
    path::{Path, PathBuf},
};

/// Whether Chrome counts a file from this address as not secure. It then holds the finished file back until the user keeps it, and tells
/// the extension all the while that it is in progress.
pub fn over_plain_http(url: &str) -> bool {
    let Some(rest) = url.strip_prefix("http://") else { return false };
    let host = rest.split(['/', '?', '#']).next().unwrap_or("").rsplit('@').next().unwrap_or("");
    let name = host.split(':').next().unwrap_or("");
    !(host.starts_with("[::1]") || name == "localhost" || name.ends_with(".localhost") || name.starts_with("127."))
}
/// Whether a download Chrome tells of is one it has all of and holds back
pub fn held_back(download: &Value) -> bool {
    let bytes = download["bytes"].as_u64().unwrap_or(0);
    download["state"] == "in_progress" && bytes > 0 && download["totalBytes"] == bytes && over_plain_http(download["url"].as_str().unwrap_or(""))
}

/// The folder a download goes to: the one named, made when it is missing, or Downloads
pub fn resolve_folder(folder: Option<&str>) -> Result<PathBuf, ToolError> {
    let target = match folder {
        Some(folder) if !Path::new(folder).is_absolute() => return Err(ToolError::new("INVALID_ARGUMENT", format!("folder must be a full path, not {folder}."))),
        Some(folder) => PathBuf::from(folder),
        None => sys::downloads_folder(),
    };
    fs::create_dir_all(&target).map_err(|error| ToolError::new("DOWNLOAD_FAILED", format!("Could not create the folder {}: {error}.", target.display())))?;
    Ok(target)
}

/// Windows refuses these characters and names. A name from a page or a header is made safe, never trusted.
pub fn safe_name(name: &str) -> String {
    let last = name.rsplit(['/', '\\']).find(|part| !part.is_empty()).unwrap_or("");
    let clean: String = last.chars().map(|c| if c < ' ' || r#"<>:"|?*"#.contains(c) { '_' } else { c }).collect();
    let clean = clean.trim_end_matches(['.', ' ']).trim();
    let stem = clean.split('.').next().unwrap_or("").to_lowercase();
    let device = ["con", "prn", "aux", "nul"].contains(&stem.as_str()) || (stem.len() == 4 && (stem.starts_with("com") || stem.starts_with("lpt")) && stem.ends_with(|c: char| c.is_ascii_digit()));
    if clean.is_empty() || device { "download".into() } else { clean.chars().take(200).collect() }
}

/// A name in the folder that is not taken yet, the way Chrome numbers them: report.pdf, report (1).pdf, ...
pub fn unique_path(folder: &Path, name: &str) -> PathBuf {
    let (stem, extension) = match name.rfind('.').filter(|at| *at > 0) {
        Some(at) => name.split_at(at),
        None => (name, ""),
    };
    let mut candidate = folder.join(name);
    for n in 1.. {
        if !candidate.exists() {
            break;
        }
        candidate = folder.join(format!("{stem} ({n}){extension}"));
    }
    candidate
}

pub fn move_file(from: &Path, to: &Path) -> io::Result<()> {
    if let Some(folder) = to.parent() {
        fs::create_dir_all(folder)?;
    }
    match fs::rename(from, to) {
        Err(error) if error.kind() == io::ErrorKind::CrossesDevices => {
            fs::copy(from, to)?;
            fs::remove_file(from)
        }
        result => result,
    }
}

/// The file exists, is a file, and, when the size is known, has that size
pub fn confirm_file(path: &Path, expected: Option<u64>) -> Result<Value, ToolError> {
    let shown = path.display();
    let failed = |detail: String| Err(ToolError::new("DOWNLOAD_FAILED", detail));
    let Ok(found) = fs::metadata(path) else { return failed(format!("No file was found at {shown}.")) };
    if !found.is_file() {
        return failed(format!("{shown} is not a file."));
    }
    match expected {
        Some(expected) if expected != found.len() => failed(format!("{shown} has {} bytes where {expected} were expected.", found.len())),
        _ => Ok(json!({ "path": path, "bytes": found.len() })),
    }
}

/// A name for a file still arriving
pub fn part_name() -> String {
    format!(".ebu-{}.part", random_hex(4))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_are_made_safe() {
        for (given, safe) in [("a/b\\report?.pdf", "report_.pdf"), ("con.txt", "download"), ("COM7", "download"), ("", "download"), ("x. . ", "x"), ("../..", "download"), ("ok (1).csv", "ok (1).csv")] {
            assert_eq!(safe_name(given), safe, "{given}");
        }
    }
}
