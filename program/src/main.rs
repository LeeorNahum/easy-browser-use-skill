//! easy-browser-use: one program that is the MCP server each harness registers, the native host Chrome starts, the server
//! they share, the desktop helper, and the command line that installs, checks, updates and removes it all.
mod adapter;
mod call;
mod chrome;
mod common;
mod files;
mod harness;
mod helper;
mod helper_client;
mod host;
mod install;
mod ipc;
mod render;
mod server;
mod sys;
mod text;
mod update;

use common::*;
use install::Report;

const HELP: &str = "Usage: easy-browser-use <command>

  install         Install or update easy-browser-use for this user from this file. Puts the program, the extension and
                  their data in one folder, connects Chrome to it, and registers the tools in Claude Code and Codex
                  when they are on PATH.
  check           Change nothing, and name what is missing, one line each.
  profile [name]  Name the Chrome profile agents work in, or change it to an open one.
  uninstall       Remove the extension when it is connected, the program, every registration and the folder.
  call            Make one tool call and print its result, for a session that cannot load the tools yet, such as one that
                  began before the install. With no tool, it lists the tools and their arguments. Give each argument as
                  name=value, for example
                  easy-browser-use call open_tab url=https://example.com/
                  Switches take true or false, and a list repeats its name, as in paths=C:\\a.txt paths=C:\\b.txt.
                  For fill's fields, put all the arguments in one JSON object in a file and pass --json and its path.
                  In Claude Code and Codex the calls of one session belong together. Elsewhere each is a session of its
                  own. Exit code 0 means the tool succeeded, 1 that it reported a problem, and 2 that the arguments
                  were wrong.
  mcp             Serve one agent session over standard input and output. This is what a harness registers.

Install and uninstall first let running browser calls finish. When they keep running, nothing changes and the command
says to run it again. An installed copy updates itself from new releases on GitHub.

Exit codes: 0 done, 1 failed (the report says what to do), 2 a wrong argument, 3 uninstalled with Easy Browser Use
possibly still listed in chrome://extensions, and 75 nothing changed because browser calls or another install or
uninstall were still running, so run it again shortly.";

fn main() {
    // The main thread's stack is small on Windows, and one call's steps nest deep
    let run = std::thread::Builder::new().stack_size(16 * 1024 * 1024).spawn(run).expect("a thread");
    std::process::exit(run.join().unwrap_or(1));
}

fn run() -> i32 {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let rest = args.get(1..).unwrap_or(&[]);
    sys::keep_own_handles();
    match args.first().map_or("--help", String::as_str) {
        // Chrome starts a native host with the address of the extension that asked
        origin if origin.starts_with("chrome-extension://") => serve(host::run()),
        "mcp" => serve(adapter::run()),
        "server" => serve(server::run()),
        "helper" => helper::run(rest),
        "-h" | "--help" | "help" => print(HELP, 0),
        "-V" | "--version" | "version" => print(&format!("{NAME} {}", *VERSION), 0),
        "write-extension" => match install::write_extension() {
            Ok(_) => 0,
            Err(error) => print(&error.to_string(), 1),
        },
        "call" => run_call(rest),
        "install" if rest.is_empty() || rest == ["--update"] || rest.iter().take(2).any(|a| a == "--ready") => {
            let update = rest.first().is_some_and(|a| a == "--update");
            let ready = rest.iter().position(|a| a == "--ready").map_or(&[][..], |at| &rest[at + 1..]);
            report(block_on(install::install(update, ready)), update)
        }
        "check" if rest.is_empty() => report(block_on(install::check()), false),
        "uninstall" if rest.is_empty() => report(block_on(install::uninstall()), false),
        "profile" if rest.len() <= 1 => report(block_on(install::profile(rest.first().map(String::as_str))), false),
        command => {
            let known = ["install", "check", "uninstall", "profile"].contains(&command);
            let unknown = if known { rest } else { &args[..] };
            print(&format!("Unknown {}: {}. Run easy-browser-use --help for the commands.", if unknown.len() == 1 { "argument" } else { "arguments" }, unknown.join(" ")), 2)
        }
    }
}

/// Everything asynchronous runs on this one thread
fn block_on<T>(run: impl Future<Output = T>) -> T {
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().expect("a runtime");
    tokio::task::LocalSet::new().block_on(&runtime, run)
}
/// A part that runs until what it serves goes away. Whichever part starts first after a crash puts back a window the
/// helper had out of sight.
fn serve(run: impl Future<Output = ()>) -> i32 {
    // A fault goes to the log, where the next look at it starts
    std::panic::set_hook(Box::new(|fault| log!("fault: {fault}")));
    // Chrome and a harness each start it in a folder of their choice, such as the program's own, which could then not be
    // replaced or removed for as long as it runs
    let _ = std::env::set_current_dir(home());
    helper::put_back_windows();
    block_on(run);
    0
}

fn print(text: &str, code: i32) -> i32 {
    use std::io::Write;
    let _ = writeln!(std::io::stdout(), "{text}");
    code
}

fn report(report: Report, update: bool) -> i32 {
    // An automatic update writes to update.log, where each run is dated
    let stamp = if update { format!("{} ", iso(now_ms())) } else { String::new() };
    let lines: Vec<String> = report.lines.iter().map(|line| format!("{stamp}{line}")).collect();
    let code = if report.ok {
        0
    } else if report.deferred {
        update::DEFERRED
    } else if report.extension_left {
        3
    } else {
        1
    };
    print(&lines.join("\n"), code)
}

fn run_call(args: &[String]) -> i32 {
    let Some((tool, pairs)) = args.split_first() else { return print(&call::catalog(), 0) };
    match call::arguments(tool, pairs) {
        Err(problem) => print(&format!("{problem} Run easy-browser-use --help for how call takes arguments."), 2),
        Ok(args) => {
            let (ok, text) = block_on(call::call(tool, &args));
            print(&text, i32::from(!ok))
        }
    }
}
