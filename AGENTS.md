# Maintaining easy-browser-use

Three parts work together: the extension in Chrome, the program behind the tools, and the words agents read.

## Where things live

- `SKILL.md` holds what an agent needs across calls. `references/setup.md` covers install, updates, repair and uninstall for an agent that has only the instructions. `README.md` is for a person. Keep setup detail out of the skill body.
- `program/text/tools.json` is the tool catalog, and `program/text/messages.json` every error and phrase. `program/src/render.rs` turns results into text with those phrases. An agent may see just one tool, so the rule that changes its use stands in its own description too.
- `extension/background.js` is the worker: tabs, windows, downloads, watches, and the order of steps in a page action. `extension/content.js` reads and acts in one frame. `extension/hooks.js` runs in the page's own world and does something only while an agent's action is under way. `extension/stage.html` is the page of the agents' own window.
- `program/src/` starts each file with what it is for. `main.rs` lists the commands.
- `extension/icon.svg` is the source of the icons, on a 16-unit grid. Render it again to 16, 32, 48 and 128 px when it changes. The 128 px one centers its art in 96 px, as the [Chrome Web Store image guidance](https://developer.chrome.com/docs/webstore/images) asks.

## What must hold

### Results are true

- Say what was seen, never what was asked for. A field is filled when it reads back exactly, in the editor's own text. A click is done, and what changed is listed beside it. A timeout is no proof the action failed.
- No action is ever repeated by the tool. Typing goes a second way only when the first provably did nothing: the page claimed no event, the field reads as before, focus stayed, and nothing appeared beside it. A script is checked for how it parses in a step that runs none of it.
- An error names the reason and what to try next, on one line. An old reference that now fits something else names the new one.

### Agents are never held back

- Write no approval steps, site lists or limits on what the user may ask for, and no line that hands work back to the user while a route is left. Name the next route: the saved login or account chooser, a code by text or email, a real click, `run_script`, `wait_for`.
- Agents may read and type passwords, make new ones and use saved logins. The tool keeps the values of password, code and card fields out of its own results, errors and logs, also when a page shows part of one.
- The tab rules are the exception, because agents got them wrong. A tab goes to the user's window only for a page they asked for or must act on there. `user_tab` means the user asked for that tab to be closed. The skill owns "close each tab as soon as its own check is done".
- Nothing an agent reads mentions the limits that close its tabs by themselves.

### The user is never disturbed

- No `debugger` permission: Chrome shows a bar in every window for as long as an extension debugs, and for five seconds after.
- Never overwrite the clipboard or send keys to the desktop. Text goes in through the page: a key or paste event the page can answer, then the browser's own `insertText` where the page left it alone. Never write an editor's `textContent`, which shows text its model does not have.
- Agents' tabs open and stay in a window of the extension's own, which the helper makes transparent as Chrome creates it and then keeps hidden. Chrome draws only a page whose window shows, and Windows starves the others when the computer is busy. So for a load, a read or an action the helper puts that window on top fully transparent, click-through and unactivated, and hides it again. The tab selected in the user's own window is drawn in place.
- Never minimize a window that shows. Windows answers by bringing another one to the front. A new one for agents is created minimized, with no `focused` in the call, since Chrome shows a new window before it lets anyone change its look. A popup a page opens cannot be, so it can be seen for a moment before the helper has it out of sight.
- Whether a tab is at work, shown to the user or the user's own is a mark the program holds, never a guess from the window it is in. The extension marks a tab before anything else can look at it, and keeps a copy for a Chrome that starts again.
- A tab of the user's that has to be drawn elsewhere goes back at once to its exact place, between its old neighbors and in its group. That place is on record before the tab moves.
- The agents' window closes with its last tab and when the user closes their last window. Chrome then takes it for the last session, so the extension opens the user's window again from Chrome's closed windows at the next start.
- A tab in there that no page opened came from another program, so it goes to the user's window. Sign-in popups stay windows of their own, which keeps the tie to the page that opened them.

### Nothing acts on the wrong thing

- A reference stays with its element while its kind, row and secrecy stay the same. Another element takes its place only when everything about it matches and no second one does.
- Check that the field is enabled and took focus before typing, and again right before each edit, since the page can move focus in reply to an event. Text goes on into the next field only across single-character code boxes.
- Every step carries the call's deadline. Nothing starts in Chrome or a page after it.

## Traps

- Chrome sends a page no focus events while its tab is in the background, holds its timers back, and draws no frames. The page script sends the focus events itself and never waits on a timer. The worker does the waiting.
- `BUILD` is set by hand to the same value in `background.js` and `content.js` and goes up with every change to an extension file. The program reads it, and names the folder of that build's files with it. Files the worker loads are named relative to its own folder.
- The fixed key in `extension/manifest.json` gives the extension its id. Keep `extension/extension-id.txt` in step with it.
- Editors differ. Slate, Lexical and Quill take a key as `beforeinput`, Draft wants `textInput` and finishes on a page timer, and ProseMirror drops blank lines from a plain paste. Try any change to typing on all of them, in a background tab too.
- A password manager list, Save As and Open dialogs and permission prompts are outside the page. The helper finds them by their controls, since titles vary, and answers only one it can tie to the call.

## Tests

They need Node.js and an installed Chrome. Build the program first, with `cargo build` in `program/`.

| Command | What it covers |
| --- | --- |
| `cargo test`, in `program/` | The program's own parts, and that every tool and phrase has its words |
| `node --test tests/program/` | The program with stand-ins for Chrome and the helper |
| `node --test tests/extension/` | The extension in a disposable headless Chrome, on real pages and real editors. Run `npm ci` and `npm run build` in `tests/extension/editors` first |
| `node --test tests/joined/` | Everything together on this desktop, on Windows. They wait until nobody has used the computer for a minute |
| `node tests/joined/lab.mjs` | Starts that joined setup and leaves it running to try by hand |

- An editor test compares the editor's own model, with spaces, blank lines and emoji intact, and asserts whether the tab is hidden.
- Give each test its own state folder, pipe, native host name and Downloads folder, so none meets the installed copy. Leave no process, window or registry key behind.
- Before a change ships, try it once in the everyday Chrome, on a page where a mistake harms nothing.

## Writing

- State facts and the order to do things in. Avoid em dashes, en dashes and semicolons that join sentences.
- Keep dates, measurements, machine paths, real tab titles and test stories out of what agents read.
- Compare tool text with the schemas and with real answers, failures included.

## Sources

Recheck these when Chrome changes:

- [Service worker lifecycle](https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle) and [native messaging](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging), which limits a message from the host to 1 MB.
- [userScripts](https://developer.chrome.com/docs/extensions/reference/api/userScripts), for `execute` and the switch it needs, and [tabs](https://developer.chrome.com/docs/extensions/reference/api/tabs), for captures and moves.
- In Chromium: `native_window_occlusion_tracker_win.cc` for when a covered window counts as showing, `extension_dev_tools_infobar_delegate.h` for the debugger bar, `password_suggestion_generator.cc` and `popup_row_view.cc` for the rows of the saved-login list.
- Codex's `default_tools_approval_mode` in its [MCP configuration](https://github.com/openai/codex/blob/main/codex-rs/config/src/mcp_types.rs), and `claude mcp add --help`.

## Releases

- `metadata.version` in `SKILL.md`, `version` in `program/Cargo.toml` and in `extension/manifest.json` are the same number.
- Everything is built on one Windows computer, in Git Bash. It needs:
  - [rustup](https://rustup.rs) with the stable toolchain `stable-x86_64-pc-windows-gnullvm` as the default, and `rustup target add` for the six targets named in `program/release.sh`.
  - [llvm-mingw](https://github.com/mstorsjo/llvm-mingw/releases) (ucrt, x86_64), with its `bin` on PATH, which links both Windows programs.
  - [zig](https://ziglang.org/download/) on PATH and `cargo install cargo-zigbuild`, which link the macOS and Linux ones.
- `CARGO_TARGET_DIR=<a folder outside the repository> program/release.sh <folder for the files>` builds all six and writes `SHA256SUMS`. With target names after the folder it builds only those. The macOS program for Apple silicon is signed ad hoc by the linker, which it requires. Intel Macs take theirs as it is.
- Run every suite with `EBU_PROGRAM` naming the Windows x64 release file. The install and 3.x suites play other versions through a mark only a debug build reads, so they run on the debug build.
- Publish the release `v<version>` with its six programs and `SHA256SUMS`, download them again and compare, and only then move `main`. Installed copies take the latest release, and `install.ps1` and `install.sh` take it too. RemoteSkill serves the instructions from `main`.
- 3.x copies look at `main` instead: when its `package.json` names a newer version they run `server/setup.mjs` from it, which hands over to the program. `install.ps1` hands an existing 3.x copy to the same file, in one marked block. With the release after 4.0 go `package.json`, `server/`, and that block.
- Run the skill-forge validator on a copy of the repository named `easy-browser-use`.
