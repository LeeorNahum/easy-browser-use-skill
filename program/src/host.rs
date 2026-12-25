//! The native messaging host Chrome starts when the extension connects. It relays Chrome's frames (a 4-byte length, then
//! JSON) to and from the server's pipe as JSON lines, and starts the server when it is not running. When the server
//! restarts, it reconnects and replays the extension's last hello, so the extension never notices. It exits when
//! Chrome closes the port.
use crate::{common::*, ipc::*, sys};
use serde_json::{Value, json};
use std::io::Write;
use tokio::{sync::mpsc, time::sleep};

const LOG: &str = "host.log";
/// The most Chrome takes in one message from a native host
const MAX_TO_CHROME: usize = 1024 * 1024;

fn write_frame(message: &Value) -> bool {
    let body = message.to_string();
    if body.len() > MAX_TO_CHROME {
        return false;
    }
    let mut out = std::io::stdout().lock();
    let _ = out.write_all(&(body.len() as u32).to_le_bytes());
    let _ = out.write_all(body.as_bytes());
    let _ = out.flush();
    true
}

/// The Chrome this runs for, some of which start it through a shell. None when it cannot be told.
fn chrome_above(mut pid: u32) -> Option<u32> {
    for _ in 0..4 {
        pid = sys::started_by(pid, LOG)?;
        if sys::program_of(pid)?.file_name()?.eq_ignore_ascii_case("chrome.exe") {
            return Some(pid);
        }
    }
    None
}

pub async fn run() {
    log_to(LOG, "started by Chrome");
    let (send, mut from_chrome) = mpsc::unbounded_channel::<Value>();
    std::thread::spawn(move || {
        let mut input = std::io::stdin().lock();
        while let Ok(body) = read_frame(&mut input) {
            match serde_json::from_slice(&body) {
                Ok(message) => {
                    if send.send(message).is_err() {
                        return;
                    }
                }
                Err(_) => log_to(LOG, "a frame from Chrome was not JSON"),
            }
        }
    });
    let mut hello: Option<Value> = None;
    let mut queue: Vec<Value> = Vec::new(); // what Chrome sent while no server was connected
    let mut wait = 1000;
    let chrome = chrome_above(std::process::id());
    loop {
        let greeting = json!({ "type": "hello", "role": "host", "version": *VERSION, "chrome": chrome });
        let program = server_program();
        let connecting = connect_server(&greeting, ms(20_000), Some(&program), LOG);
        tokio::pin!(connecting);
        let connected = loop {
            tokio::select! {
                done = &mut connecting => break done,
                message = from_chrome.recv() => match message {
                    Some(message) => {
                        if message["type"] == "hello" { hello = Some(message); } else { queue.push(message); }
                    }
                    None => return log_to(LOG, "Chrome closed the port"),
                },
            }
        };
        let (conn, mut lines) = match connected {
            Ok((conn, lines, _)) => (conn, lines),
            Err(error) => {
                log_to(LOG, &format!("could not reach the server: {error}"));
                sleep(ms(wait)).await;
                wait = (wait * 2).min(10_000);
                continue;
            }
        };
        wait = 1000;
        log_to(LOG, "connected to the server");
        if let Some(hello) = &hello {
            conn.send(hello);
        }
        for message in queue.drain(..) {
            conn.send(&message);
        }
        loop {
            tokio::select! {
                message = from_chrome.recv() => match message {
                    Some(message) => {
                        conn.send(&message);
                        if message["type"] == "hello" { hello = Some(message); }
                    }
                    None => return log_to(LOG, "Chrome closed the port"),
                },
                message = lines.next() => match message {
                    Some(message) => to_chrome(&message, &conn),
                    None => break,
                },
            }
        }
        log_to(LOG, "the server closed the pipe, reconnecting");
        // Whoever waited for a step has heard by now that the server is gone, so nothing of it may go on in a page
        write_frame(&json!({ "type": "server-gone" }));
    }
}

fn to_chrome(message: &Value, conn: &Conn) {
    if write_frame(message) {
        return;
    }
    log_to(LOG, &format!("dropped a message over 1 MB for Chrome {} {}", message["type"], message["op"]));
    // A request from the server fails back to the server, which is waiting on it. A response the extension is waiting on
    // fails toward Chrome.
    let failure = json!({ "type": "response", "id": message["id"], "ok": false, "error": { "code": "INTERNAL", "message": "The message was over the 1 MB Chrome takes from a native host." } });
    if message["type"] == "request" {
        conn.send(&failure);
    } else if message["type"] == "response" {
        write_frame(&failure);
    }
}
