//! Runs the desktop helper as a child process, restarts it when it exits, and sends it one request at a time.
use crate::{common::*, ipc::*, server::ToolError, sys};
use serde_json::{Value, json};
use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    pin::Pin,
    process::Stdio,
    rc::{Rc, Weak},
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::Command,
    sync::{Mutex, mpsc, oneshot, watch},
    task::spawn_local,
    time::{sleep, timeout},
};

/// The helper's own deadline ends this long before the call's, so it has time to put focus back and answer
const GRACE_MS: i64 = 2500;
/// A desktop step is not started with less time than this left
const MIN_START_MS: i64 = 500;

/// What the server does while the helper presses in a page
#[derive(Clone)]
pub struct Press {
    /// Whether the page still agrees, asked just before
    pub agrees: Rc<dyn Fn(Value) -> Pin<Box<dyn Future<Output = Value>>>>,
    /// The press goes out at this moment
    pub sent: Rc<dyn Fn(i64)>,
}

struct Waiting {
    at: Option<i64>,
    press: Option<Press>,
    done: oneshot::Sender<Value>,
}

/// One running helper process
struct Child {
    pid: u32,
    input: mpsc::UnboundedSender<Value>,
    /// None while it starts, then whether it became ready
    ready: watch::Receiver<Option<Result<(), String>>>,
    gone: watch::Receiver<bool>,
    /// It had the front when it was ended
    had_front: Cell<bool>,
}

pub struct Helper {
    me: Weak<Helper>,
    child: RefCell<Option<Rc<Child>>>,
    turn: Mutex<()>,
    waiting: RefCell<HashMap<String, Waiting>>,
    next: Cell<u64>,
    exits: RefCell<Vec<i64>>,
    last_error: RefCell<Option<String>>,
    stopped: Cell<bool>,
    on_event: Box<dyn Fn(Value)>,
}

impl Helper {
    pub fn new(on_event: impl Fn(Value) + 'static) -> Rc<Helper> {
        Rc::new_cyclic(|me| Helper {
            me: me.clone(),
            child: RefCell::default(),
            turn: Mutex::new(()),
            waiting: RefCell::default(),
            next: Cell::new(1),
            exits: RefCell::default(),
            last_error: RefCell::default(),
            stopped: Cell::new(false),
            on_event: Box::new(on_event),
        })
    }

    /// Whether this system has a desktop helper at all
    pub fn supported() -> bool {
        match var("EBU_HELPER_LAUNCH") {
            Some(file) => file != "none",
            None => cfg!(windows),
        }
    }
    pub fn running(&self) -> bool {
        self.child.borrow().is_some()
    }
    pub fn pid(&self) -> Option<u32> {
        self.child.borrow().as_ref().map(|c| c.pid)
    }
    pub fn state(&self) -> Value {
        let recent = self.exits.borrow().iter().filter(|at| now_ms() - **at < 3_600_000).count();
        json!({ "running": self.running(), "pid": self.pid(), "restartsLastHour": recent, "lastError": *self.last_error.borrow() })
    }

    /// The program to run: this one, or the one EBU_HELPER_LAUNCH names for tests, where "none" plays a system without one
    fn command() -> Result<Command, String> {
        if let Some(file) = var("EBU_HELPER_LAUNCH") {
            let spec = read_json(std::path::Path::new(&file)).ok_or("EBU_HELPER_LAUNCH names no readable file")?;
            let mut command = Command::new(spec["command"].as_str().ok_or("EBU_HELPER_LAUNCH names no command")?);
            command.args(spec["args"].as_array().into_iter().flatten().filter_map(Value::as_str));
            return Ok(command);
        }
        if !Self::supported() {
            return Err("this system has no desktop helper".into());
        }
        let mut command = Command::new(server_program());
        command.args(["helper", "--parent", &std::process::id().to_string()]);
        Ok(command)
    }

    /// Waits until the helper is ready, starting it when it is not running
    async fn start(&self) -> Result<Rc<Child>, String> {
        if self.stopped.get() {
            return Err("the server is stopping".into());
        }
        let running = self.child.borrow().clone();
        let child = match running {
            Some(child) => child,
            None => self.launch().inspect_err(|error| *self.last_error.borrow_mut() = Some(error.clone()))?,
        };
        let mut ready = child.ready.clone();
        let outcome = timeout(ms(15_000), ready.wait_for(Option::is_some)).await;
        match outcome {
            Ok(Ok(state)) => state.clone().unwrap().map(|()| child.clone()),
            Ok(Err(_)) => Err(self.last_error.borrow().clone().unwrap_or_else(|| "the helper exited".into())),
            Err(_) => Err("the helper did not say ready within 15 s".into()),
        }
    }

    pub fn start_soon(&self) {
        let Some(me) = self.me.upgrade() else { return };
        spawn_local(async move {
            if let Err(error) = me.start().await {
                crate::log!("the helper did not start: {error}");
            }
        });
    }

    fn launch(&self) -> Result<Rc<Child>, String> {
        ensure_state();
        let mut command = Self::command()?;
        command.current_dir(&*STATE).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
        sys::hide_window(command.as_std_mut());
        let mut process = command.spawn().map_err(|error| format!("the helper could not start ({error})"))?;
        let mut stdin = process.stdin.take().unwrap();
        let mut stdout = BufReader::with_capacity(64 * 1024, process.stdout.take().unwrap());
        let mut stderr = BufReader::new(process.stderr.take().unwrap()).lines();
        let (input, mut lines) = mpsc::unbounded_channel::<Value>();
        let (set_ready, ready) = watch::channel(None);
        let (set_gone, gone) = watch::channel(false);
        let child = Rc::new(Child { pid: process.id().unwrap_or(0), input, ready, gone, had_front: Cell::new(false) });
        *self.child.borrow_mut() = Some(child.clone());

        spawn_local(async move {
            while let Some(message) = lines.recv().await {
                if stdin.write_all(format!("{message}\n").as_bytes()).await.is_err() || stdin.flush().await.is_err() {
                    return;
                }
            }
        });
        spawn_local(async move {
            while let Ok(Some(line)) = stderr.next_line().await {
                log_to("helper.log", &line);
            }
        });
        let me = self.me.upgrade().unwrap();
        let mine = child.clone();
        spawn_local(async move {
            let mut line = Vec::new();
            loop {
                line.clear();
                match stdout.read_until(b'\n', &mut line).await {
                    Ok(n) if n > 0 => {}
                    _ => break,
                }
                let Ok(message) = serde_json::from_slice::<Value>(&line) else { continue };
                match message["type"].as_str().unwrap_or("") {
                    "ready" => {
                        crate::log!("helper ready {}", message["pid"]);
                        *me.last_error.borrow_mut() = None;
                        let _ = set_ready.send(Some(Ok(())));
                    }
                    "event" => (me.on_event)(message),
                    "confirm" => me.confirm(&mine, message),
                    "pressing" => {
                        let press = me.waiting.borrow().get(message["id"].as_str().unwrap_or("")).and_then(|w| w.press.clone());
                        if let Some(press) = press {
                            (press.sent)(message["at"].as_i64().unwrap_or_else(now_ms));
                        }
                    }
                    "response" => {
                        let call = me.waiting.borrow_mut().remove(message["id"].as_str().unwrap_or(""));
                        if let Some(call) = call {
                            let _ = call.done.send(message);
                        }
                    }
                    _ => {}
                }
            }
            let code = process.wait().await.ok().and_then(|s| s.code());
            me.on_exit(&mine, code);
            let _ = set_ready.send(Some(Err(format!("the helper exited with code {}", code.unwrap_or(-1)))));
            let _ = set_gone.send(true);
        });
        Ok(child)
    }

    fn on_exit(&self, child: &Rc<Child>, code: Option<i32>) {
        crate::log!("helper exited {code:?}");
        let had_front = child.had_front.get();
        std::thread::spawn(move || crate::helper::put_back_front(had_front));
        if self.child.borrow().as_ref().is_some_and(|c| Rc::ptr_eq(c, child)) {
            *self.child.borrow_mut() = None;
        }
        for (_, call) in self.waiting.borrow_mut().drain() {
            let _ = call.done.send(json!({ "ok": false, "error": { "code": "HELPER_UNAVAILABLE", "message": "The desktop helper exited during the request, so whether it acted is unknown.", "data": { "outcomeUnknown": true } } }));
        }
        if self.stopped.get() {
            return;
        }
        *self.last_error.borrow_mut() = Some(format!("the helper exited with code {}", code.unwrap_or(-1)));
        // It comes back by itself, sooner after a rare exit and slower when it keeps failing. The one that starts also
        // puts back a window this one left out of sight.
        let mut exits = self.exits.borrow_mut();
        exits.retain(|at| now_ms() - at < 3_600_000);
        exits.push(now_ms());
        let recent = exits.iter().filter(|at| now_ms() - **at < 60_000).count() as u32;
        let me = self.me.upgrade();
        spawn_local(async move {
            sleep(ms(if recent <= 1 { 100 } else { (1000 << (recent - 1).min(5)).min(30_000) })).await;
            if let Some(me) = me
                && !me.stopped.get()
            {
                let _ = me.start().await;
            }
        });
    }

    /// The request's own check answers, within the deadline of the call that sent it. With no check, or a check that
    /// fails, the answer is no.
    fn confirm(&self, child: &Rc<Child>, message: Value) {
        let id = message["id"].clone();
        let found = self.waiting.borrow().get(id.as_str().unwrap_or("")).map(|w| (w.at, w.press.clone()));
        let child = child.clone();
        spawn_local(async move {
            let mut answer = match found {
                Some((at, Some(press))) => with_deadline(at.unwrap_or(i64::MAX), (press.agrees)(message["point"].clone())).await,
                _ => json!({ "go": false, "code": "INTERNAL", "message": "The server had no check for this step." }),
            };
            answer["type"] = json!("confirm");
            answer["id"] = id;
            let _ = child.input.send(answer);
        });
    }

    /// Ends a helper that overran and waits until it is gone, so nothing it was doing can still happen after its caller
    /// hears back
    async fn abandon(&self, child: &Child) {
        child.had_front.set(crate::helper::has_front(child.pid));
        sys::end_process(child.pid);
        let mut gone = child.gone.clone();
        if timeout(ms(2000), gone.wait_for(|g| *g)).await.is_err() {
            crate::log!("the helper {} did not exit after it was ended", child.pid);
        }
    }

    /// One request at a time: each waits for the one before it to answer. The call's deadline bounds the wait in line and
    /// what the helper is given, and limit_ms bounds the request itself. A request whose call has too little time left
    /// is not sent at all, and its caller stops waiting in line once it could no longer be sent.
    pub async fn request(&self, op: &str, mut params: Value, limit_ms: i64, press: Option<Press>) -> Result<Value, ToolError> {
        let start_by = || (ms_left().saturating_sub(GRACE_MS + MIN_START_MS)).max(0);
        let held = || ToolError::new("EXPIRED", "Another desktop action held the helper the whole time, so this step was not started.");
        let not_ready = || ToolError::new("EXPIRED", "The desktop helper was not ready in time, so this step was not started.");
        let _turn = timeout(ms(start_by()), self.turn.lock()).await.map_err(|_| held())?;
        if start_by() == 0 {
            return Err(held());
        }
        let child = timeout(ms(start_by()), self.start()).await.map_err(|_| not_ready())?.map_err(|error| ToolError::new("HELPER_UNAVAILABLE", error))?;
        // What the helper gets is worked out now, after the wait in line
        let budget = limit_ms.min(ms_left().saturating_sub(GRACE_MS));
        if budget < MIN_START_MS {
            return Err(not_ready());
        }
        let id = format!("h{}", self.next.replace(self.next.get() + 1));
        let (done, answer) = oneshot::channel();
        self.waiting.borrow_mut().insert(id.clone(), Waiting { at: deadline(), press, done });
        params["timeoutMs"] = json!(budget);
        let _ = child.input.send(json!({ "type": "request", "id": id, "op": op, "params": params }));
        let answer = match timeout(ms(budget + GRACE_MS - 500), answer).await {
            Ok(Ok(answer)) => answer,
            Ok(Err(_)) => return Err(ToolError::new("HELPER_UNAVAILABLE", "The desktop helper is not running.")),
            Err(_) => {
                self.waiting.borrow_mut().remove(&id);
                // A helper stuck on one action would hold every later one, and could still act, so it is ended first
                self.abandon(&child).await;
                return Err(ToolError::new("TIMEOUT", format!("The desktop helper did not finish {op} within {} s and was stopped, so whether it acted is unknown.", budget / 1000)).with(json!({ "outcomeUnknown": true })));
            }
        };
        if answer["ok"] == true {
            return Ok(answer["result"].clone());
        }
        let error = &answer["error"];
        Err(ToolError::new(error["code"].as_str().unwrap_or("HELPER_UNAVAILABLE"), error["message"].as_str().unwrap_or("")).with(error["data"].clone()))
    }

    /// Closes the helper's input, on which it puts back what it changed on the desktop and exits, and ends it when it
    /// does not
    pub async fn stop(&self) {
        self.stopped.set(true);
        let child = self.child.borrow_mut().take();
        if let Some(child) = child {
            let _ = child.input.send(json!({ "type": "exit" }));
            let mut gone = child.gone.clone();
            if timeout(ms(1000), gone.wait_for(|g| *g)).await.is_err() {
                self.abandon(&child).await;
            }
        }
    }
}
