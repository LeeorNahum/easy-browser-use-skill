//! What differs between Windows, macOS and Linux: processes, replacing a running program, Chrome's native host
//! registration, the Downloads folder and the Mark of the Web.
use crate::common::*;
use std::{
    ffi::OsStr,
    fs, io,
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

#[cfg(windows)]
use windows::{
    Win32::{
        Foundation::*,
        Storage::FileSystem::*,
        System::{Diagnostics::ToolHelp::*, LibraryLoader::*, Registry::*, Threading::*},
    },
    core::{PCWSTR, PWSTR, s, w},
};

#[cfg(windows)]
pub fn wide(text: impl AsRef<OsStr>) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    text.as_ref().encode_wide().chain([0]).collect()
}
#[cfg(windows)]
fn win_error(error: windows::core::Error) -> io::Error {
    match WIN32_ERROR::from_error(&error) {
        Some(code) => io::Error::from_raw_os_error(code.0 as i32),
        None => io::Error::other(error.message()),
    }
}

// ---------- processes ----------

/// The account's name from the system itself, so a harness that trims the environment still finds the same server
pub fn user_name() -> String {
    #[cfg(windows)]
    {
        let mut buffer = [0u16; 257];
        let mut length = buffer.len() as u32;
        if unsafe { windows::Win32::System::WindowsProgramming::GetUserNameW(Some(PWSTR(buffer.as_mut_ptr())), &mut length) }.is_ok() && length > 1 {
            return String::from_utf16_lossy(&buffer[..length as usize - 1]);
        }
    }
    var("USERNAME").or_else(|| var("USER")).unwrap_or_else(|| "user".into())
}

/// Keeps this process's own input and output from being inherited by the programs it starts. A server that held a
/// harness's pipe open would keep the harness waiting for an end that never comes.
pub fn keep_own_handles() {
    #[cfg(windows)]
    unsafe {
        use windows::Win32::System::Console::*;
        for which in [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE] {
            if let Ok(handle) = GetStdHandle(which)
                && !handle.is_invalid()
            {
                let _ = SetHandleInformation(handle, HANDLE_FLAG_INHERIT.0, HANDLE_FLAGS(0));
            }
        }
    }
}

/// What the server keeps of the environment of whoever started it: what the system and Chrome need, the EBU_ settings
/// tests use, and where Claude Code and Codex keep their settings, which an update registers in. An agent's own
/// variables, tokens included, stay with that agent.
fn kept(name: &str) -> bool {
    const KEEP: &[&str] = &[
        "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "PATH", "PATHEXT", "TEMP", "TMP", "USERPROFILE", "USERNAME", "USERDOMAIN", "HOMEDRIVE", "HOMEPATH",
        "LOCALAPPDATA", "APPDATA", "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432", "COMMONPROGRAMFILES", "COMMONPROGRAMFILES(X86)", "PUBLIC",
        "ALLUSERSPROFILE", "COMPUTERNAME", "OS", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "HOME", "USER", "LOGNAME", "SHELL",
        "LANG", "TMPDIR", "DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "DBUS_SESSION_BUS_ADDRESS", "XDG_DATA_HOME", "XDG_CONFIG_HOME", "XDG_RUNTIME_DIR", "XDG_SESSION_TYPE",
        "XDG_CURRENT_DESKTOP",
    ];
    let name = name.to_uppercase();
    name.starts_with("EBU_") || KEEP.contains(&name.as_str())
}

/// Starts a program that outlives this one, with no window, no input or output, and the state folder to work in, so
/// it never holds an agent's folder open
pub fn spawn_detached(program: &Path, args: &[&str], output: Option<fs::File>) -> io::Result<std::process::Child> {
    ensure_state();
    let build = || -> io::Result<Command> {
        let mut command = Command::new(program);
        command.args(args).current_dir(&*STATE).stdin(Stdio::null()).env_clear().envs(std::env::vars().filter(|(k, _)| kept(k)));
        match &output {
            Some(file) => command.stdout(file.try_clone()?).stderr(file.try_clone()?),
            None => command.stdout(Stdio::null()).stderr(Stdio::null()),
        };
        Ok(command)
    };
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let flags = (CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP).0;
        // Out of the harness's job too, when the job allows it, since a job can end everything in it with the harness
        match build()?.creation_flags(flags | CREATE_BREAKAWAY_FROM_JOB.0).spawn() {
            Err(error) if error.raw_os_error() == Some(ERROR_ACCESS_DENIED.0 as i32) => build()?.creation_flags(flags).spawn(),
            result => result,
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        let mut command = build()?;
        // A session of its own, so closing the terminal or the harness does not end it
        unsafe {
            command.pre_exec(|| {
                libc::setsid();
                Ok(())
            })
        };
        command.spawn()
    }
}

/// A command run to its end with no window: whether it succeeded, and what it wrote
pub struct Ran {
    pub ok: bool,
    pub out: String,
    pub err: String,
}
impl Ran {
    /// The last line it said, for a report
    pub fn said(&self) -> String {
        let text = if self.err.trim().is_empty() { &self.out } else { &self.err };
        text.lines().map(str::trim).rfind(|l| !l.is_empty()).unwrap_or("no output").to_string()
    }
}

pub fn hide_window(command: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(CREATE_NO_WINDOW.0);
    }
    #[cfg(not(windows))]
    let _ = command;
}

pub async fn run(mut command: Command, limit: std::time::Duration) -> Ran {
    hide_window(&mut command);
    command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut command = tokio::process::Command::from(command);
    command.kill_on_drop(true);
    let failed = |err: String| Ran { ok: false, out: String::new(), err };
    match tokio::time::timeout(limit, command.output()).await {
        Err(_) => failed(format!("it did not finish within {} s", limit.as_secs())),
        Ok(Err(error)) => failed(error.to_string()),
        Ok(Ok(done)) => Ran { ok: done.status.success(), out: String::from_utf8_lossy(&done.stdout).into_owned(), err: String::from_utf8_lossy(&done.stderr).into_owned() },
    }
}

#[cfg(windows)]
struct Process(HANDLE);
#[cfg(windows)]
impl Process {
    fn open(pid: u32, access: PROCESS_ACCESS_RIGHTS) -> Option<Process> {
        unsafe { OpenProcess(access, false, pid).ok().map(Process) }
    }
}
#[cfg(windows)]
impl Drop for Process {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseHandle(self.0);
        }
    }
}

pub fn alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    #[cfg(windows)]
    {
        let Some(process) = Process::open(pid, PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE) else { return false };
        unsafe { WaitForSingleObject(process.0, 0) == WAIT_TIMEOUT }
    }
    #[cfg(unix)]
    unsafe {
        libc::kill(pid as i32, 0) == 0 || io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
    }
}

pub fn end_process(pid: u32) {
    #[cfg(windows)]
    if let Some(process) = Process::open(pid, PROCESS_TERMINATE) {
        unsafe {
            let _ = TerminateProcess(process.0, 1);
        }
    }
    #[cfg(unix)]
    unsafe {
        libc::kill(pid as i32, libc::SIGKILL);
    }
}

/// The file a process runs from, as the system names it now
pub fn program_of(pid: u32) -> Option<PathBuf> {
    #[cfg(windows)]
    {
        let process = Process::open(pid, PROCESS_QUERY_LIMITED_INFORMATION)?;
        let mut buffer = vec![0u16; 2048];
        let mut length = buffer.len() as u32;
        unsafe { QueryFullProcessImageNameW(process.0, PROCESS_NAME_WIN32, PWSTR(buffer.as_mut_ptr()), &mut length) }.ok()?;
        Some(PathBuf::from(String::from_utf16_lossy(&buffer[..length as usize])))
    }
    #[cfg(target_os = "linux")]
    {
        fs::read_link(format!("/proc/{pid}/exe")).ok()
    }
    #[cfg(all(unix, not(target_os = "linux")))]
    {
        let done = Command::new("ps").args(["-o", "comm=", "-p", &pid.to_string()]).output().ok()?;
        Some(PathBuf::from(String::from_utf8_lossy(&done.stdout).trim())).filter(|p| !p.as_os_str().is_empty())
    }
}

/// When a process began, which tells it from a later one with the same id. 0 when it cannot be asked.
#[cfg(windows)]
pub fn began(pid: u32) -> u64 {
    let Some(process) = Process::open(pid, PROCESS_QUERY_LIMITED_INFORMATION) else { return 0 };
    let mut times = [FILETIME::default(); 4];
    let [created, exited, kernel, user] = &mut times;
    if unsafe { GetProcessTimes(process.0, created, exited, kernel, user) }.is_err() {
        return 0;
    }
    (u64::from(times[0].dwHighDateTime) << 32) | u64::from(times[0].dwLowDateTime)
}
#[cfg(not(windows))]
pub fn began(_: u32) -> u64 {
    0
}

/// The process that started this one, when it still runs. Windows only. log names the file that says when the list had to be read.
#[cfg(windows)]
pub fn started_by(pid: u32, log: &str) -> Option<u32> {
    match parent_asked(pid) {
        Some(parent) => still_its_parent(parent, pid),
        None => {
            log_to(log, &format!("Windows did not say what started process {pid}, so the list of all processes was read"));
            still_its_parent(parent_listed(pid)?, pid)
        }
    }
}
/// Windows gives the number of a process that ended to a later one
#[cfg(windows)]
fn still_its_parent(parent: u32, pid: u32) -> Option<u32> {
    Some(parent).filter(|parent| (1..=began(pid)).contains(&began(*parent)))
}
/// The number of the process that started this one, asked of Windows for this process alone, which takes a small part of a millisecond. The
/// list of all processes can take seconds on a busy computer. Microsoft documents the call and says that it may change or go, so it is looked
/// up when it is needed, and None, for no answer or one that is not about this process, sends the caller to the list.
#[cfg(windows)]
fn parent_asked(pid: u32) -> Option<u32> {
    /// PROCESS_BASIC_INFORMATION
    #[repr(C)]
    #[derive(Default)]
    struct Basic {
        exit_status: usize,
        peb: usize,
        affinity: usize,
        priority: usize,
        pid: usize,
        parent: usize,
    }
    type Query = unsafe extern "system" fn(process: HANDLE, class: i32, out: *mut Basic, size: u32, got: *mut u32) -> i32;
    let query = unsafe { GetProcAddress(GetModuleHandleW(w!("ntdll.dll")).ok()?, s!("NtQueryInformationProcess")) }?;
    let query = unsafe { std::mem::transmute::<unsafe extern "system" fn() -> isize, Query>(query) };
    let process = Process::open(pid, PROCESS_QUERY_LIMITED_INFORMATION)?;
    let (mut basic, mut got) = (Basic::default(), 0);
    let status = unsafe { query(process.0, 0, &mut basic, size_of::<Basic>() as u32, &mut got) };
    (status == 0 && got as usize == size_of::<Basic>() && basic.pid == pid as usize).then_some(basic.parent as u32)
}
#[cfg(windows)]
fn parent_listed(pid: u32) -> Option<u32> {
    let mut entry = PROCESSENTRY32W { dwSize: size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
    unsafe {
        let all = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0).ok()?;
        let mut more = Process32FirstW(all, &mut entry).is_ok();
        while more && entry.th32ProcessID != pid {
            more = Process32NextW(all, &mut entry).is_ok();
        }
        let _ = CloseHandle(all);
        more.then_some(entry.th32ParentProcessID)
    }
}
#[cfg(not(windows))]
pub fn started_by(_: u32, _: &str) -> Option<u32> {
    None
}

/// Whether a process is an easy-browser-use program, since a process id in a file may by now belong to something else
pub fn is_ours(pid: u32) -> bool {
    alive(pid) && program_of(pid).and_then(|p| p.file_name().map(|n| n.to_string_lossy().to_lowercase())).is_some_and(|n| n.starts_with(NAME))
}

/// Returns once the process with this id has ended
pub fn wait_for_end(pid: u32) {
    #[cfg(windows)]
    if let Some(process) = Process::open(pid, PROCESS_SYNCHRONIZE) {
        unsafe {
            WaitForSingleObject(process.0, INFINITE);
        }
        return;
    }
    while alive(pid) {
        std::thread::sleep(std::time::Duration::from_millis(500));
    }
}

/// Whether another process holds this file open in a way that keeps everyone else from writing it, as Chrome holds its
/// profile's lockfile while it runs
#[cfg(windows)]
pub fn held(file: &Path) -> bool {
    match fs::OpenOptions::new().read(true).write(true).open(file) {
        Ok(_) => false,
        Err(error) => matches!(error.raw_os_error().map(|c| WIN32_ERROR(c as u32)), Some(ERROR_SHARING_VIOLATION | ERROR_ACCESS_DENIED | ERROR_LOCK_VIOLATION)),
    }
}

// ---------- replacing a running program ----------

/// A name beside the installed program for a copy of it: .old- waits for a rollback or its last process, .new- has not
/// been put in place
pub fn beside(kind: &str) -> PathBuf {
    let name = format!("{NAME}.{kind}-{}{}", random_hex(4), if cfg!(windows) { ".exe" } else { "" });
    APP.join(name)
}

/// Puts the program `new` at `target` in one step, also while processes run from `target`. The previous program stays
/// under the name `old`. At every moment `target` holds one whole program. Windows keeps a running program's file from
/// being deleted or renamed over while that is its only name, so it gets the second one first.
pub fn put_program(new: &Path, target: &Path, old: &Path) -> io::Result<()> {
    if !target.exists() {
        return rename_over(new, target);
    }
    // A disk without hard links gets a copy, and there the step below fails while the program runs, with nothing changed
    fs::hard_link(target, old).or_else(|_| fs::copy(target, old).map(|_| ()))?;
    rename_over(new, target).inspect_err(|_| drop(fs::remove_file(old)))
}

/// Renames a file over another, replacing it in one step even while programs have it open for reading
pub fn rename_over(from: &Path, to: &Path) -> io::Result<()> {
    #[cfg(windows)]
    {
        // Another program, such as a virus scanner, can hold a new file for a moment
        let end = std::time::Instant::now() + var_ms("EBU_RENAME_MS", 5000);
        loop {
            match posix_rename(from, to) {
                Err(error) if std::time::Instant::now() < end && error.raw_os_error() == Some(ERROR_SHARING_VIOLATION.0 as i32) => std::thread::sleep(std::time::Duration::from_millis(100)),
                result => return result,
            }
        }
    }
    #[cfg(unix)]
    fs::rename(from, to)
}

#[cfg(windows)]
fn posix_rename(from: &Path, to: &Path) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    const REPLACE_IF_EXISTS: u32 = 1;
    const POSIX_SEMANTICS: u32 = 2;
    const IGNORE_READONLY_ATTRIBUTE: u32 = 0x40;
    let path = wide(from);
    let name: Vec<u16> = std::path::absolute(to)?.as_os_str().encode_wide().collect();
    let offset = std::mem::offset_of!(FILE_RENAME_INFO, FileName);
    let size = offset + name.len() * 2 + 2;
    let mut buffer = vec![0u64; size.div_ceil(8).max(size_of::<FILE_RENAME_INFO>().div_ceil(8))];
    unsafe {
        let handle = CreateFileW(PCWSTR(path.as_ptr()), (DELETE | SYNCHRONIZE).0, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, None, OPEN_EXISTING, FILE_FLAGS_AND_ATTRIBUTES(0), None).map_err(win_error)?;
        let info = buffer.as_mut_ptr().cast::<FILE_RENAME_INFO>();
        (*info).Anonymous.Flags = REPLACE_IF_EXISTS | POSIX_SEMANTICS | IGNORE_READONLY_ATTRIBUTE;
        (*info).FileNameLength = (name.len() * 2) as u32;
        std::ptr::copy_nonoverlapping(name.as_ptr(), buffer.as_mut_ptr().cast::<u8>().add(offset).cast::<u16>(), name.len());
        let done = SetFileInformationByHandle(handle, FileRenameInfoEx, buffer.as_ptr().cast(), size as u32);
        let _ = CloseHandle(handle);
        done.map_err(win_error)
    }
}

// ---------- the native host's registration ----------

/// Where this Chrome looks for a native host's manifest: a registry key on Windows, a folder elsewhere
pub fn host_registration() -> String {
    if let Some(key) = var("EBU_HOST_KEY") {
        return key;
    }
    if cfg!(windows) {
        format!(r"HKCU\Software\Google\Chrome\NativeMessagingHosts\{}", *HOST_NAME)
    } else if cfg!(target_os = "macos") {
        home().join("Library/Application Support/Google/Chrome/NativeMessagingHosts").join(format!("{}.json", *HOST_NAME)).to_string_lossy().into_owned()
    } else {
        var("XDG_CONFIG_HOME").map(PathBuf::from).unwrap_or_else(|| home().join(".config")).join("google-chrome/NativeMessagingHosts").join(format!("{}.json", *HOST_NAME)).to_string_lossy().into_owned()
    }
}

#[cfg(windows)]
fn registry(key: &str) -> io::Result<(HKEY, Vec<u16>)> {
    match key.split_once('\\') {
        Some(("HKCU", path)) => Ok((HKEY_CURRENT_USER, wide(path))),
        Some(("HKLM", path)) => Ok((HKEY_LOCAL_MACHINE, wide(path))),
        _ => Err(io::Error::other(format!("{key} is not a registry key"))),
    }
}
/// A text value in the registry, with its variables filled in. An empty name is the key's own value.
#[cfg(windows)]
pub fn registry_text(key: &str, name: &str) -> Option<String> {
    let (root, path) = registry(key).ok()?;
    let name = wide(name);
    let mut buffer = vec![0u16; 4096];
    let mut size = (buffer.len() * 2) as u32;
    unsafe { RegGetValueW(root, PCWSTR(path.as_ptr()), PCWSTR(name.as_ptr()), RRF_RT_REG_SZ, None, Some(buffer.as_mut_ptr().cast()), Some(&mut size)) }.ok().ok()?;
    let text = String::from_utf16_lossy(&buffer[..(size as usize / 2).saturating_sub(1)]);
    Some(text).filter(|t| !t.is_empty())
}

/// The manifest Chrome finds for the native host now
pub fn registered_host() -> Option<PathBuf> {
    let place = host_registration();
    #[cfg(windows)]
    return registry_text(&place, "").map(PathBuf::from);
    #[cfg(unix)]
    return Some(PathBuf::from(place)).filter(|p| p.exists());
}

/// Registers the manifest and returns the file Chrome reads it from
pub fn register_host(manifest: &str) -> io::Result<()> {
    let place = host_registration();
    #[cfg(windows)]
    {
        let file = STATE.join("native-host.json");
        write_whole(&file, manifest.as_bytes())?;
        let (root, path) = registry(&place)?;
        let value = wide(&file);
        unsafe { RegSetKeyValueW(root, PCWSTR(path.as_ptr()), PCWSTR::null(), REG_SZ.0, Some(value.as_ptr().cast()), (value.len() * 2) as u32) }.ok().map_err(win_error)
    }
    #[cfg(unix)]
    write_whole(Path::new(&place), manifest.as_bytes())
}

pub fn unregister_host() -> io::Result<()> {
    let place = host_registration();
    #[cfg(windows)]
    {
        let (root, path) = registry(&place)?;
        unsafe { RegDeleteTreeW(root, PCWSTR(path.as_ptr())) }.ok().map_err(win_error)
    }
    #[cfg(unix)]
    fs::remove_file(place)
}

// ---------- files ----------

/// The Downloads folder the system records for this user
pub fn downloads_folder() -> PathBuf {
    if let Some(folder) = var("EBU_DOWNLOADS") {
        return PathBuf::from(folder); // tests never touch the real one
    }
    #[cfg(windows)]
    if let Some(folder) = registry_text(r"HKCU\Software\Microsoft\Windows\CurrentVersion\Explorer\User Shell Folders", "{374DE290-123F-4565-9164-39C4925E467B}") {
        return PathBuf::from(folder);
    }
    #[cfg(target_os = "linux")]
    if let Ok(done) = Command::new("xdg-user-dir").arg("DOWNLOAD").output() {
        let folder = String::from_utf8_lossy(&done.stdout).trim().to_string();
        if Path::new(&folder).is_absolute() && Path::new(&folder) != home() {
            return PathBuf::from(folder);
        }
    }
    home().join("Downloads")
}

/// Files saved from the web carry the Mark of the Web, as Chrome's own downloads do, so Windows and other programs treat
/// them with the same care
pub fn mark_of_the_web(path: &Path, url: Option<&str>, page: Option<&str>) {
    if !cfg!(windows) {
        return;
    }
    let mut lines = vec!["[ZoneTransfer]".to_string(), "ZoneId=3".to_string()];
    lines.extend(page.map(|p| format!("ReferrerUrl={p}")));
    lines.extend(url.map(|u| format!("HostUrl={u}")));
    let mut stream = path.as_os_str().to_os_string();
    stream.push(":Zone.Identifier");
    if let Err(error) = fs::write(PathBuf::from(stream), lines.join("\r\n") + "\r\n") {
        crate::log!("could not mark a saved file as from the web {} {error}", path.display());
    }
}

/// A command on PATH, as the system would find it
pub fn find_on_path(name: &str) -> Option<PathBuf> {
    let extensions: Vec<String> = if cfg!(windows) {
        var("PATHEXT").unwrap_or_else(|| ".COM;.EXE;.BAT;.CMD".into()).to_lowercase().split(';').filter(|e| [".com", ".exe", ".bat", ".cmd"].contains(e)).map(String::from).collect()
    } else {
        vec![String::new()]
    };
    std::env::split_paths(&std::env::var_os("PATH")?).filter(|d| !d.as_os_str().is_empty()).flat_map(|dir| extensions.iter().map(move |e| dir.join(format!("{name}{e}"))).collect::<Vec<_>>()).find(|f| f.is_file())
}

#[cfg(windows)]
pub fn system32(name: &str) -> PathBuf {
    PathBuf::from(var("SystemRoot").unwrap_or_else(|| r"C:\Windows".into())).join("System32").join(name)
}

/// Whether the screen is locked, when no page can be shown
#[cfg(windows)]
pub fn screen_locked() -> bool {
    use windows::Win32::System::StationsAndDesktops::*;
    unsafe {
        let Ok(desktop) = OpenInputDesktop(DESKTOP_CONTROL_FLAGS(0), false, DESKTOP_READOBJECTS) else { return true };
        let mut name = [0u16; 64];
        let mut length = 0u32;
        let named = GetUserObjectInformationW(HANDLE(desktop.0), UOI_NAME, Some(name.as_mut_ptr().cast()), (name.len() * 2) as u32, Some(&mut length));
        let _ = CloseDesktop(desktop);
        named.is_ok() && !String::from_utf16_lossy(&name).trim_end_matches('\0').eq_ignore_ascii_case("Default")
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    /// What started a process has to be the same whichever way it is asked, or the windows of another browser could be taken for Chrome's
    #[test]
    fn windows_and_the_list_name_the_same_parent_for_every_process() {
        let mut compared = 0;
        let mut entry = PROCESSENTRY32W { dwSize: size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
        let mut all = vec![];
        unsafe {
            let list = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0).unwrap();
            let mut more = Process32FirstW(list, &mut entry).is_ok();
            while more {
                all.push((entry.th32ProcessID, entry.th32ParentProcessID));
                more = Process32NextW(list, &mut entry).is_ok();
            }
            let _ = CloseHandle(list);
        }
        for (pid, listed) in all {
            let started = began(pid);
            // One that ended since, or that may not be asked, says nothing here
            let Some(asked) = parent_asked(pid) else { continue };
            if started == 0 || started != began(pid) {
                continue;
            }
            assert_eq!(asked, listed, "process {pid}");
            compared += 1;
        }
        assert!(compared > 20, "{compared} compared");
        let me = std::process::id();
        assert_eq!(parent_listed(me), parent_asked(me));
        assert!(started_by(me, "test.log").is_some());
    }

    #[test]
    fn a_parent_that_ended_or_whose_number_a_later_process_has_is_none() {
        // cmd starts ping and ends at once
        let shell = Command::new("cmd").args(["/c", "start", "/b", "ping", "-n", "8", "127.0.0.1"]).stdout(Stdio::null()).stdin(Stdio::null()).spawn();
        let mut shell = shell.unwrap();
        let ended = shell.id();
        shell.wait().unwrap();
        let mut entry = PROCESSENTRY32W { dwSize: size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
        let left = unsafe {
            let list = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0).unwrap();
            let mut more = Process32FirstW(list, &mut entry).is_ok();
            while more && entry.th32ParentProcessID != ended {
                more = Process32NextW(list, &mut entry).is_ok();
            }
            let _ = CloseHandle(list);
            more.then_some(entry.th32ProcessID)
        }
        .expect("what the shell left behind");
        assert_eq!((parent_asked(left), parent_listed(left)), (Some(ended), Some(ended)), "both still name the number");
        // Windows keeps an ended process for as long as anyone holds it, as this test did and a virus scanner may for a moment
        drop(shell);
        for _ in 0..50 {
            if began(ended) == 0 {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        assert_eq!(started_by(left, "test.log"), None);
        // This process is older than the one it just started, so it can not be that one's child, whatever the number says
        assert_eq!(still_its_parent(left, std::process::id()), None);
        end_process(left);
        // Without an answer the list is read, and that is noted
        fs::create_dir_all(&*STATE).unwrap();
        let gone = 0x7fff_fff0;
        assert_eq!(parent_asked(gone), None);
        assert_eq!(started_by(gone, "test.log"), None);
        let noted = fs::read_to_string(STATE.join("test.log")).unwrap_or_default();
        assert!(noted.contains("the list of all processes was read"), "{noted}");
        let _ = fs::remove_file(STATE.join("test.log"));
        let _ = fs::remove_dir(&*STATE);
    }
}
