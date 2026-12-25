//! The pipe between the server and everyone who talks to it, one JSON object per line, and the one deadline each agent
//! call carries.
use crate::{common::*, sys};
use serde_json::{Value, json};
use std::{
    cell::Cell,
    io,
    rc::Rc,
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader},
    sync::{Notify, mpsc},
    time::{sleep, timeout},
};

// ---------- deadlines ----------

tokio::task_local! {
    // The adapter sends the moment it stops waiting, the server keeps a reserve before it to answer in, and every step
    // a call takes, however deep, sees what is left. A step that would start after the deadline does not start, and
    // the agent hears that nothing was done.
    static DEADLINE: i64;
}

/// The server answers this long before the adapter stops waiting
pub const RESERVE_MS: i64 = 3000;

pub async fn with_deadline<T>(at: i64, run: impl Future<Output = T>) -> T {
    DEADLINE.scope(at, run).await
}
/// The deadline of the call this code runs for. Work the server owns, rather than the call that happened to start it,
/// has none.
pub fn deadline() -> Option<i64> {
    DEADLINE.try_with(|at| *at).ok()
}
pub fn ms_left() -> i64 {
    deadline().map_or(i64::MAX, |at| at - now_ms())
}
/// Milliseconds as a duration, with anything past a day as a day
pub fn ms(value: i64) -> Duration {
    Duration::from_millis(value.clamp(0, 86_400_000) as u64)
}

// ---------- one connection ----------

pub trait Stream: AsyncRead + AsyncWrite + Unpin {}
impl<T: AsyncRead + AsyncWrite + Unpin> Stream for T {}

/// The sending half of a connection. Lines wait in a queue until the pipe takes them, so a slow reader is not a failure,
/// and a broken pipe shows up as the end of its Lines.
pub struct Conn {
    pub id: u64,
    queue: mpsc::UnboundedSender<Option<String>>,
    open: Cell<bool>,
    closing: Notify,
    /// The Chrome that started the native host at the other end, or 0
    pub chrome: Cell<u32>,
}
/// The receiving half: each line as JSON, until the connection ends
pub struct Lines {
    reader: BufReader<Box<dyn AsyncRead + Unpin>>,
    conn: Rc<Conn>,
    buffer: Vec<u8>,
}

impl Conn {
    pub fn start(stream: impl Stream + 'static) -> (Rc<Conn>, Lines) {
        thread_local!(static NEXT: Cell<u64> = const { Cell::new(1) });
        let (reader, mut writer) = tokio::io::split(stream);
        let (queue, mut lines) = mpsc::unbounded_channel::<Option<String>>();
        let conn = Rc::new(Conn { id: NEXT.replace(NEXT.get() + 1), queue, open: Cell::new(true), closing: Notify::new(), chrome: Cell::new(0) });
        let mine = conn.clone();
        tokio::task::spawn_local(async move {
            while let Some(Some(line)) = lines.recv().await {
                if writer.write_all(line.as_bytes()).await.is_err() {
                    break;
                }
                if lines.is_empty() && writer.flush().await.is_err() {
                    break;
                }
            }
            mine.end();
            let _ = writer.shutdown().await;
        });
        (conn.clone(), Lines { reader: BufReader::with_capacity(64 * 1024, Box::new(reader)), conn, buffer: Vec::new() })
    }
    /// Queues one line. True unless the connection is already closed.
    pub fn send(&self, message: &Value) -> bool {
        self.open.get() && self.queue.send(Some(format!("{message}\n"))).is_ok()
    }
    /// Closes the connection once what is queued has gone out
    pub fn finish(&self) {
        let _ = self.queue.send(None);
    }
    /// Closes the connection now
    pub fn end(&self) {
        self.open.set(false);
        let _ = self.queue.send(None);
        self.closing.notify_one();
    }
    pub fn is_open(&self) -> bool {
        self.open.get()
    }
}

impl Lines {
    /// The next message. None once the connection has ended. A line that is not JSON is skipped, and only its length is
    /// logged, since it can hold what an agent typed. A caller that stops waiting halfway through a line loses nothing: the part
    /// that came stays for the next time.
    pub async fn next(&mut self) -> Option<Value> {
        loop {
            if !self.conn.is_open() {
                return None;
            }
            let read = tokio::select! {
                read = self.reader.read_until(b'\n', &mut self.buffer) => read.unwrap_or(0),
                _ = self.conn.closing.notified() => 0,
            };
            if read == 0 {
                self.conn.end();
                return None;
            }
            let whole = std::mem::take(&mut self.buffer);
            let line = whole.trim_ascii();
            if line.is_empty() {
                continue;
            }
            match serde_json::from_slice(line) {
                Ok(message) => return Some(message),
                Err(_) => crate::log!("a line of {} bytes on the pipe was not JSON", line.len()),
            }
        }
    }
}

// ---------- listening and connecting ----------

/// Listening is the lock that keeps one server per user: a second one cannot listen
#[cfg(windows)]
pub struct Listener {
    name: String,
    next: tokio::net::windows::named_pipe::NamedPipeServer,
}
#[cfg(windows)]
impl Listener {
    pub fn bind(name: &str) -> io::Result<Listener> {
        let next = tokio::net::windows::named_pipe::ServerOptions::new().first_pipe_instance(true).create(name)?;
        Ok(Listener { name: name.into(), next })
    }
    pub async fn accept(&mut self) -> io::Result<impl Stream + use<>> {
        self.next.connect().await?;
        let fresh = tokio::net::windows::named_pipe::ServerOptions::new().create(&self.name)?;
        Ok(std::mem::replace(&mut self.next, fresh))
    }
}
#[cfg(windows)]
pub async fn connect(name: &str) -> io::Result<impl Stream + use<>> {
    use tokio::net::windows::named_pipe::ClientOptions;
    for _ in 0..40 {
        match ClientOptions::new().open(name) {
            // Every open end is taken until the server opens the next one, a moment later
            Err(error) if error.raw_os_error() == Some(windows::Win32::Foundation::ERROR_PIPE_BUSY.0 as i32) => sleep(ms(25)).await,
            result => return result,
        }
    }
    Err(io::Error::other("the pipe stayed busy"))
}

#[cfg(unix)]
pub struct Listener {
    listener: tokio::net::UnixListener,
    // Held for as long as this process listens. The system lets go of it when the process ends, however it ends.
    _lock: std::fs::File,
}
#[cfg(unix)]
impl Listener {
    pub fn bind(name: &str) -> io::Result<Listener> {
        use std::os::unix::fs::PermissionsExt;
        ensure_state();
        if let Some(folder) = std::path::Path::new(name).parent() {
            std::fs::create_dir_all(folder)?;
        }
        let lock = private().create(true).truncate(false).write(true).open(format!("{name}.lock"))?;
        if lock.try_lock().is_err() {
            return Err(io::ErrorKind::AddrInUse.into());
        }
        let _ = std::fs::remove_file(name);
        let listener = tokio::net::UnixListener::bind(name)?;
        std::fs::set_permissions(name, std::fs::Permissions::from_mode(0o600))?;
        Ok(Listener { listener, _lock: lock })
    }
    pub async fn accept(&mut self) -> io::Result<impl Stream + use<>> {
        Ok(self.listener.accept().await?.0)
    }
}
#[cfg(unix)]
pub async fn connect(name: &str) -> io::Result<impl Stream + use<>> {
    tokio::net::UnixStream::connect(name).await
}

/// Whether binding failed because another process listens there
pub fn in_use(error: &io::Error) -> bool {
    error.kind() == io::ErrorKind::AddrInUse || (cfg!(windows) && error.kind() == io::ErrorKind::PermissionDenied)
}

/// The program that serves: the installed copy when this is it, also after an update replaced its file, else this file
pub fn server_program() -> std::path::PathBuf {
    if *IS_INSTALLED { INSTALLED.clone() } else { ME.clone() }
}

pub fn start_server(program: &std::path::Path, log: &str) {
    // Two starts at once are harmless, since the one that cannot listen exits
    match sys::spawn_detached(program, &["server"], None) {
        Ok(child) => log_to(log, &format!("started the server {}", child.id())),
        Err(error) => log_to(log, &format!("could not start the server {error}")),
    }
}

/// Connects to the server and says hello, starting it from `start` when no one listens. Gives the connection and the
/// server's welcome.
pub async fn connect_server(hello: &Value, limit: Duration, start: Option<&std::path::Path>, log: &str) -> Result<(Rc<Conn>, Lines, Value), String> {
    let end = Instant::now() + limit;
    let mut started: Option<Instant> = None;
    let mut last = "could not reach the server".to_string();
    let mut wait = 100;
    while Instant::now() < end {
        match connect(&PIPE).await {
            Err(error) => {
                last = error.to_string();
                let Some(program) = start else { break };
                // Asked again when the first one found the pipe still held by a server on its way out
                if started.is_none_or(|at| at.elapsed() > Duration::from_secs(3)) {
                    start_server(program, log);
                    started = Some(Instant::now());
                }
            }
            Ok(stream) => {
                let (conn, mut lines) = Conn::start(stream);
                let mut hello = hello.clone();
                hello["token"] = read_json(&SERVER_JSON).map(|s| s["token"].clone()).unwrap_or(Value::Null);
                conn.send(&hello);
                if let Ok(Some(welcome)) = timeout(ms(3000), lines.next()).await
                    && welcome["type"] == "welcome"
                {
                    return Ok((conn, lines, welcome));
                }
                conn.end();
                last = "the server refused the hello".into();
            }
        }
        sleep(ms(wait)).await;
        wait = (wait * 2).min(1000);
    }
    Err(last)
}

// ---------- standard input and output ----------

/// This process's own input, read on a thread of its own, so nothing else waits for it. The channel ends with the input.
pub fn stdin_lines() -> mpsc::UnboundedReceiver<Vec<u8>> {
    let (send, receive) = mpsc::unbounded_channel();
    std::thread::spawn(move || {
        use std::io::BufRead;
        let mut input = std::io::BufReader::new(std::io::stdin().lock());
        loop {
            let mut line = Vec::new();
            match input.read_until(b'\n', &mut line) {
                Ok(n) if n > 0 && send.send(line).is_ok() => {}
                _ => return,
            }
        }
    });
    receive
}

/// Writes one JSON object as a line on this process's output
pub fn print_json(message: &Value) {
    use std::io::Write;
    let mut out = std::io::stdout().lock();
    let _ = out.write_all(format!("{message}\n").as_bytes());
    let _ = out.flush();
}

// ---------- asking the running server ----------

/// The install's link to the running server
pub struct Control {
    conn: Rc<Conn>,
    lines: Lines,
    pub welcome: Value,
    next: u32,
}
impl Control {
    /// None when no server answers. It never starts one.
    pub async fn open() -> Option<Control> {
        let hello = json!({ "type": "hello", "role": "control", "version": *VERSION });
        let (conn, lines, welcome) = connect_server(&hello, ms(3000), None, "server.log").await.ok()?;
        Some(Control { conn, lines, welcome, next: 1 })
    }
    pub fn pid(&self) -> u32 {
        self.welcome["pid"].as_u64().unwrap_or(0) as u32
    }
    /// The server's answer, or an object without ok when it closed the link or did not answer in time
    pub async fn request(&mut self, op: &str, limit: Duration, fields: Value) -> Value {
        let id = self.next;
        self.next += 1;
        let mut message = json!({ "type": "control", "id": id, "op": op });
        for (key, value) in fields.as_object().into_iter().flatten() {
            message[key] = value.clone();
        }
        if !self.conn.send(&message) {
            return json!({ "closed": true });
        }
        let answer = async {
            while let Some(message) = self.lines.next().await {
                if message["type"] == "control-result" && message["id"] == id {
                    return message;
                }
            }
            json!({ "closed": true })
        };
        timeout(limit, answer).await.unwrap_or_else(|_| json!({ "timeout": true }))
    }
}
impl Drop for Control {
    fn drop(&mut self) {
        self.conn.finish();
    }
}

/// Reads frames as Chrome sends them to a native host: a 4-byte length, then that much JSON
pub fn read_frame(input: &mut impl std::io::Read) -> io::Result<Vec<u8>> {
    let mut length = [0u8; 4];
    input.read_exact(&mut length)?;
    let mut body = vec![0; u32::from_le_bytes(length) as usize];
    input.read_exact(&mut body)?;
    Ok(body)
}
