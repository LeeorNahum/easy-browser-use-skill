//! The desktop helper. It handles the parts of Chrome an extension cannot reach: Save As and Open dialogs, the saved-login
//! list, Chrome's own prompts and bubbles, pages that have to be drawn out of sight, and presses the page takes as a
//! person's. It speaks one JSON object per line on its input and output and handles one request at a time.
//!
//! Windows only. Elsewhere the server runs without it.
#[cfg(windows)]
mod desktop;
#[cfg(windows)]
mod files;
#[cfg(windows)]
mod input;
#[cfg(windows)]
mod login;
#[cfg(windows)]
mod prompts;
#[cfg(windows)]
mod stage;
#[cfg(windows)]
mod uia;

#[cfg(windows)]
pub fn run(args: &[String]) -> i32 {
    desktop::run(args)
}
#[cfg(not(windows))]
pub fn run(_: &[String]) -> i32 {
    eprintln!("the desktop helper runs only on Windows");
    3
}

/// Whether a window of that helper's has the front
pub fn has_front(_helper: u32) -> bool {
    #[cfg(windows)]
    return stage::has_front(_helper);
    #[cfg(not(windows))]
    false
}
/// Gives the user the front back that a helper had when it ended
pub fn put_back_front(_had_it: bool) {
    #[cfg(windows)]
    stage::put_back_front(_had_it);
}

/// Puts back windows a helper that is gone left out of sight
pub fn put_back_windows() {
    #[cfg(windows)]
    stage::put_back_left();
}
