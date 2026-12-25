# Setup

Easy Browser Use is one program and a Chrome extension. It installs for the current user, without administrator rights, and needs only Google Chrome 120 or later. `run_script` needs Chrome 135.

| System | Processor | State |
| --- | --- | --- |
| Windows 10 and 11 | x64 | Tested |
| Windows 11 | arm64 | Untested |
| macOS | Apple silicon, Intel | Untested. No desktop helper |
| Linux | x64, arm64 | Untested. No desktop helper |

The desktop helper keeps agents' tabs out of sight, makes real clicks, picks saved logins, and answers Chrome's file dialogs and prompts. Without it, agents' tabs open unselected in the user's window, and those other things are not available. Everything that happens in the page itself still works.

## Install

Know this before you run it: the install registers the tools in Codex so that Codex runs them without asking for approval each time. In Claude Code it changes nothing about approval.

Windows, in PowerShell:

```powershell
irm https://raw.githubusercontent.com/LeeorNahum/easy-browser-use-skill/main/install.ps1 | iex
```

macOS and Linux:

```bash
curl -fsSL https://raw.githubusercontent.com/LeeorNahum/easy-browser-use-skill/main/install.sh | sh
```

This downloads the program from the latest release, checks it against the release's checksums, connects Chrome to it, and registers the tools in Claude Code and Codex when their commands are on PATH. Running it again is safe. It ends with a short report that names what is left.

### Add the extension to Chrome

This is the one step the program cannot do. With desktop tools, do it yourself. Otherwise give the person these clicks, with the folder written out in full:

1. In the Chrome profile you use every day, type `chrome://extensions` into the address bar and press Enter.
2. Turn on **Developer mode**, at the top right, and leave it on.
3. Click **Load unpacked**, at the top left.
4. Choose the folder the report names. On Windows it is `%LOCALAPPDATA%\easy-browser-use\app\extension`, which can be pasted into the folder box.
5. On the new **Easy Browser Use** card, click **Details** and turn on **Allow User Scripts**. `run_script` needs it, and the other tools work without it. Chrome 135 to 137 has no such switch and needs only Developer mode.

That profile becomes the default for agents, and running the install line again names it. To let them work in another profile too, add the extension there the same way. `status` lists the profiles, with and without the extension, and an agent names one with `profile` when a task is about it.

### Use it right away

Reload the tools in the harness or start a new session. The session that ran the install can make its calls from the shell until then:

```powershell
$ebu = "$env:LOCALAPPDATA\easy-browser-use\app\easy-browser-use.exe"
& $ebu call status
& $ebu call open_tab url=https://example.com/
& $ebu call read_page tab=t812
& $ebu call close_tab tab=t812
```

`call` alone lists every tool and its arguments. Each argument is `name=value`, switches take `true` or `false`, and a list repeats its name. For more, such as `fill`'s fields, write all the arguments as one JSON object in a file and pass `--json` and its path: `& $ebu call fill --json fill.json`, where the file holds `{"tab": "t812", "fields": [{"ref": "e3", "value": "Ada"}]}`. A call exits with 0 when the tool ran, 1 when it refused or failed and 2 when an argument was wrong. Read the answer after a 0 as well, since it says what really changed. In Claude Code and Codex, the calls of one session belong together. As nothing stays connected between them, a tab opened this way closes about five minutes after the session's last call, unless it was shown to the user. `& $ebu call show_tab tab=t812` leaves a page open for the person.

When `status` says the extension is connected and `list_tabs` shows a tab from the everyday profile, the setup works.

Any other MCP client runs the same program with the argument `mcp`, over standard input and output.

## Updates

The installed copy checks this repository's releases every few hours. It installs a new one once no browser call is running, reloads the extension and carries on. Open sessions reconnect by themselves, and new tools show up in sessions started after it. When an update fails, the version that worked stays, and `status` says why.

To update now, run the install line again.

## Check and repair

```powershell
& "$env:LOCALAPPDATA\easy-browser-use\app\easy-browser-use.exe" check
```

This changes nothing and names what is missing, one line each.

| What is wrong | What fixes it |
| --- | --- |
| The tools are missing in the harness | Run the install line, then reload the tools. Use `call` meanwhile |
| The extension is not connected | In `chrome://extensions`, see that Easy Browser Use is listed and turned on, and that **Developer mode** is on. Then reload it with its circular arrow |
| `run_script` is off | **Details** on Easy Browser Use, then **Allow User Scripts** |
| Agents work in the wrong Chrome profile by default | `easy-browser-use.exe profile` names the profiles that have the extension, and `profile "<name>"` makes one the default |
| The desktop helper is down | `status` gives the reason. `server.log` and `helper.log` in `%LOCALAPPDATA%\easy-browser-use` have the details |

## Uninstall

1. Run the program's own uninstall:

   ```powershell
   & "$env:LOCALAPPDATA\easy-browser-use\app\easy-browser-use.exe" uninstall
   ```

2. Turn **Developer mode** off again at `chrome://extensions`, if setup turned it on and no other extension there needs it.

The uninstall lets running browser calls finish, removes the extension from Chrome when it is connected, then the registrations, the program and its folder. The report names anything that is left, such as an extension that was not connected and has to be removed in `chrome://extensions`.

On macOS the program is `~/Library/Application Support/easy-browser-use/app/easy-browser-use`, and on Linux `~/.local/share/easy-browser-use/app/easy-browser-use`.
