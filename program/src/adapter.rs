//! What each harness registers: an MCP server on stdio for one agent session. It answers initialize, tools/list and ping
//! by itself, so the tools are there the moment the harness asks, and forwards each tools/call to the one server per
//! user over its pipe, starting that server when it is not running. When the server goes, the next call reconnects
//! (restarting it), keeping this session's id and with it the tabs this agent owns. An adapter lives as long as its
//! agent's session, across updates of the program, so the words on this pipe stay readable to an older adapter.
use crate::{call, common::*, ipc::*, render, text};
use serde_json::{Value, json};
use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    rc::Rc,
};
use tokio::{
    sync::{OnceCell, oneshot},
    task::spawn_local,
    time::{sleep, timeout},
};

const LOG: &str = "adapter.log";
const PROTOCOLS: [&str; 4] = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

type Link = Rc<OnceCell<Result<Rc<Conn>, String>>>;

/// One agent's connection
pub struct Adapter {
    session: String,
    /// The program to start when no server runs
    server: std::path::PathBuf,
    client: RefCell<Value>,
    link: RefCell<Link>,
    waiting: RefCell<HashMap<u64, oneshot::Sender<Value>>>,
    next: Cell<u64>,
    /// It has been asked for a tool
    used: Cell<bool>,
    ended: Cell<bool>,
}

/// Why a call has no answer from the server
enum Lost {
    /// No server could be reached, so nothing ran
    Unreachable(String),
    /// The connection ended while the call was out
    Dropped,
}

/// The longest the server may take on a call before the adapter answers for it. The server gets this as the call's
/// deadline and answers before it, so this only passes when the pipe connects but the server goes silent.
fn call_limit(tool: &str) -> i64 {
    var("EBU_CALL_LIMIT_MS").and_then(|v| v.parse().ok()).unwrap_or(match tool {
        "wait_for" | "run_script" => 80_000,
        "download" | "upload" => 150_000,
        _ => 75_000,
    })
}

impl Adapter {
    /// session is None for a session of its own
    pub fn new(client: Value, server: std::path::PathBuf, session: Option<String>) -> Rc<Adapter> {
        Rc::new(Adapter {
            server,
            session: session.unwrap_or_else(|| format!("s-{}", random_hex(6))),
            client: RefCell::new(client),
            link: RefCell::default(),
            waiting: RefCell::default(),
            next: Cell::new(1),
            used: Cell::new(false),
            ended: Cell::new(false),
        })
    }

    async fn connect(self: &Rc<Self>) -> Result<Rc<Conn>, String> {
        let link = self.link.borrow().clone();
        let made = link.get_or_init(|| self.connect_now(link.clone())).await.clone();
        if made.is_err() {
            self.forget(&link);
        }
        made
    }
    fn forget(&self, link: &Link) {
        if Rc::ptr_eq(&self.link.borrow(), link) {
            *self.link.borrow_mut() = Link::default();
        }
    }
    async fn connect_now(self: &Rc<Self>, link: Link) -> Result<Rc<Conn>, String> {
        let mut client = self.client.borrow().clone();
        client["pid"] = json!(std::process::id());
        let hello = json!({ "type": "hello", "role": "adapter", "session": self.session, "client": client, "version": *VERSION });
        let (conn, mut lines, _) = connect_server(&hello, ms(20_000), Some(&self.server), LOG).await?;
        if self.ended.get() {
            conn.end();
        }
        let me = self.clone();
        spawn_local(async move {
            while let Some(message) = lines.next().await {
                if message["type"] == "result"
                    && let Some(call) = message["id"].as_u64().and_then(|id| me.waiting.borrow_mut().remove(&id))
                {
                    let _ = call.send(message);
                }
            }
            me.forget(&link);
            me.waiting.borrow_mut().clear(); // each waiting call hears that its connection ended
            // Reconnects at once (restarting the server if it died), so the server sees this agent is still here and the
            // grace period for its tabs never starts
            sleep(ms(300)).await;
            if !me.ended.get() {
                let _ = me.connect().await;
            }
        });
        Ok(conn)
    }

    async fn call_once(self: &Rc<Self>, tool: &str, args: &Value) -> Result<Value, Lost> {
        let conn = self.connect().await.map_err(Lost::Unreachable)?;
        let id = self.next.replace(self.next.get() + 1);
        let (send, answer) = oneshot::channel();
        self.waiting.borrow_mut().insert(id, send);
        let limit = call_limit(tool);
        // The server sees when this adapter stops waiting, so it starts nothing after that
        if !conn.send(&json!({ "type": "call", "id": id, "tool": tool, "args": args, "deadline": now_ms() + limit })) {
            self.waiting.borrow_mut().remove(&id);
            return Err(Lost::Dropped);
        }
        match timeout(ms(limit), answer).await {
            Ok(Ok(answer)) => Ok(answer),
            Ok(Err(_)) => Err(Lost::Dropped),
            Err(_) => {
                self.waiting.borrow_mut().remove(&id);
                Ok(json!({ "ok": false, "error": { "code": "TIMEOUT", "detail": format!("The server did not answer {tool} within {} s.", limit / 1000) } }))
            }
        }
    }

    /// The result of one tools/call
    pub async fn call(self: &Rc<Self>, tool: &str, args: &Value) -> Value {
        self.used.set(true);
        // Codex and Claude Code both hand the model a tool's structuredContent in place of its text when both are present,
        // which drops the sentence telling the agent what to do next. So every agent gets the text alone. Tests set
        // EBU_STRUCTURED_CONTENT to read the data.
        let structured = var("EBU_STRUCTURED_CONTENT").as_deref() == Some("1");
        let problem = |code: &str, detail: &str| json!({ "content": [{ "type": "text", "text": render::error_text(code, detail, &Value::Null) }], "isError": true });
        let mut answer = self.call_once(tool, args).await;
        if matches!(answer, Err(Lost::Dropped)) {
            // Anything but a read may already have happened in Chrome
            if !text::repeats_safely(tool) {
                return problem("SERVER_RESTARTED", "");
            }
            answer = self.call_once(tool, args).await;
        }
        let answer = match answer {
            Ok(answer) => answer,
            Err(Lost::Dropped) => return problem("SERVER_RESTARTED", ""),
            Err(Lost::Unreachable(why)) => {
                log_to(LOG, &format!("could not reach the server: {why}"));
                return problem("SERVER_UNAVAILABLE", &text::phrase("error.not_started", &[("error", &why)]));
            }
        };
        let data = &answer["data"];
        let mut result = if answer["ok"] == true {
            json!({ "content": answer["content"] })
        } else {
            // The server words its errors, so a session that outlives an update still reads the current text
            let error = &answer["error"];
            let said = match error["text"].as_str() {
                Some(said) => said.to_string(),
                None => render::error_text(error["code"].as_str().unwrap_or("INTERNAL"), error["detail"].as_str().unwrap_or(""), data),
            };
            json!({ "content": [{ "type": "text", "text": said }], "isError": true })
        };
        if structured && data.is_object() {
            result["structuredContent"] = data.clone();
        }
        result
    }

    /// Over before it made a call
    fn leave(&self) {
        self.ended.set(true);
        if let Some(Ok(conn)) = self.link.borrow().get() {
            conn.end();
        }
    }
}

/// The agents one harness process speaks for over this program's input. Claude Code speaks for one and names it in the variables. Codex
/// names one with each tool call, and may serve several. What carries no name is an agent of its own.
struct Harness {
    client: RefCell<Value>,
    unnamed: RefCell<Option<Rc<Adapter>>>,
    named: RefCell<HashMap<String, Rc<Adapter>>>,
}
impl Harness {
    fn is(&self, name: &str) -> bool {
        self.client.borrow()["harness"].as_str().is_some_and(|h| h.starts_with(name))
    }
    /// The agent a message comes from. Only the harness's own name counts: one that was started from another has that one's variables too.
    fn agent(&self, meta: &Value) -> Rc<Adapter> {
        let id = if self.is("codex") { meta["threadId"].as_str().map(String::from) } else if self.is("claude") { var("CLAUDE_CODE_SESSION_ID") } else { None };
        let new = |session| Adapter::new(self.client.borrow().clone(), server_program(), session);
        let Some(id) = id.filter(|id| !id.is_empty()) else { return self.unnamed.borrow_mut().get_or_insert_with(|| new(None)).clone() };
        // The one that only started the server has nothing to keep
        let idle = self.unnamed.borrow().as_ref().is_some_and(|a| !a.used.get());
        if idle && let Some(idle) = self.unnamed.take() {
            idle.leave();
        }
        self.named.borrow_mut().entry(id).or_insert_with_key(|id| new(Some(call::session_of(id)))).clone()
    }

    async fn handle(self: Rc<Self>, message: Value) {
        let id = &message["id"];
        let params = &message["params"];
        let reply = |result: Value| print_json(&json!({ "jsonrpc": "2.0", "id": id, "result": result }));
        match message["method"].as_str().unwrap_or("") {
            "initialize" => {
                *self.client.borrow_mut() = json!({ "harness": params["clientInfo"]["name"].as_str().unwrap_or("unknown"), "harnessVersion": params["clientInfo"]["version"] });
                let asked = params["protocolVersion"].as_str().filter(|v| PROTOCOLS.contains(v));
                reply(json!({
                    "protocolVersion": asked.unwrap_or(PROTOCOLS[0]),
                    "capabilities": { "tools": { "listChanged": false } },
                    "serverInfo": { "name": NAME, "title": "Easy Browser Use", "version": *VERSION },
                    "instructions": text::instructions(),
                }));
                let _ = self.agent(&Value::Null).connect().await; // starts the server early, without making initialize wait for it
            }
            "tools/list" => reply(json!({ "tools": text::tools() })),
            "tools/call" => {
                let args = if params["arguments"].is_object() { params["arguments"].clone() } else { json!({}) };
                reply(self.agent(&params["_meta"]).call(params["name"].as_str().unwrap_or(""), &args).await);
            }
            "ping" if !id.is_null() => reply(json!({})),
            method if !id.is_null() => print_json(&json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32601, "message": format!("Method not found: {method}") } })),
            _ => {}
        }
    }
}

/// Serves one harness session until it closes this process's input
pub async fn run() {
    let harness = Rc::new(Harness { client: RefCell::new(json!({ "harness": "unknown" })), unnamed: RefCell::default(), named: RefCell::default() });
    let mut input = stdin_lines();
    while let Some(line) = input.recv().await {
        if line.trim_ascii().is_empty() {
            continue;
        }
        match serde_json::from_slice::<Value>(&line) {
            Ok(Value::Array(batch)) => batch.into_iter().for_each(|m| drop(spawn_local(harness.clone().handle(m)))),
            Ok(message) => drop(spawn_local(harness.clone().handle(message))),
            Err(_) => log_to(LOG, &format!("a line of {} bytes on standard input was not JSON", line.len())),
        }
    }
    // The server notices the pipe closing and leaves this session's tabs for a grace period: an agent whose harness
    // restarted gets a new adapter and session, and takes a tab back by acting on it. Tabs nobody takes back are
    // closed when the grace period ends.
    harness.unnamed.borrow().iter().chain(harness.named.borrow().values()).for_each(|adapter| adapter.ended.set(true));
}
