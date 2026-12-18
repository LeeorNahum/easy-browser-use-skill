# Setup

Easy Browser Use needs Windows, Chrome 120 or later and Node.js 20 or later, and Git for the `npx` commands below. It installs once per Windows user, into `%LOCALAPPDATA%\easy-browser-use\app`. Its logs and other state sit beside that folder.

Each command below has two routes. The first runs from GitHub and works with only these instructions. The second runs from a copy of the skill on disk, where `<skill-root>` is the folder holding `SKILL.md`.

## Install

```powershell
npx --yes github:LeeorNahum/easy-browser-use-skill install
node <skill-root>\server\setup.mjs install
```

This copies the extension, server and desktop helper into the installed folder and connects Chrome to the server. It also registers the tools in Claude Code and in Codex when their commands are on PATH. Codex runs them without asking for approval. Running it again is safe. It replaces registrations that point elsewhere and restarts what still runs the old files. The previous version stays beside the new one until every step has passed, the new server runs and the extension is back on the new files. When any of that fails, the previous version goes back in place and the report says whether it runs again. An install that was stopped partway is undone by the next one.

Before it changes anything, it lets running browser calls finish, and tells new ones to try again shortly. When calls are still running after a few minutes, it changes nothing, says to run it again and exits with code 75, which also means another install or uninstall was running. Code 1 means it failed, and the report says what to do.

It ends with a short report. While the extension is not connected, the report names the one step that needs a person, or an agent that can use the desktop. In the everyday Chrome profile, type `chrome://extensions` into the address bar (Chrome does not open `chrome://` addresses passed on its command line), turn on Developer mode, choose **Load unpacked** and select `%LOCALAPPDATA%\easy-browser-use\app\extension`.

Then reload the tools in the harness or start a new session. Call `status`, then `list_tabs`, and look for a tab from the everyday profile. A tool list alone only shows that the tools can start.

A session that cannot load the tools, such as one that began before the install, makes each call from the shell instead. `call` with no tool lists every tool and its arguments. A call prints what the tool returns, and exits with 0 when it succeeded, 1 when the tool reported a problem and 2 when the arguments were wrong:

```powershell
npx --yes github:LeeorNahum/easy-browser-use-skill call status
node "$env:LOCALAPPDATA\easy-browser-use\app\server\setup.mjs" call list_tabs
node "$env:LOCALAPPDATA\easy-browser-use\app\server\setup.mjs" call open_tab url=https://example.com/
node "$env:LOCALAPPDATA\easy-browser-use\app\server\setup.mjs" call upload tab=t812 ref=e14 paths=C:\Reports\a.pdf paths=C:\Reports\b.pdf
```

Each argument is `name=value`. Switches take `true` or `false`, and a list repeats its name. For arguments that need more, such as `fill`'s fields, write all the arguments as one JSON object in a file and pass `--json` and its path. Each call is a session of its own: the next call that acts on a tab takes it over, a tab is closed about five minutes after the call that last acted on it exits, unless `keep_tab` kept it, and a later call can continue a `wait_for` with its watch id for about five minutes after the call that started it.

Another MCP client runs `node` with the full path to `%LOCALAPPDATA%\easy-browser-use\app\server\adapter.mjs` as its argument, over stdio.

## Updates

The installed server checks the `main` branch of the GitHub repository for a newer version when it starts and every few hours. It installs one once no browser call is running, reloads the extension and restarts. Agents reconnect on their own. `status` gives the installed version, and when an update failed, the reason. When an update fails, the version that was installed stays or goes back in place, and the update is tried again at the next check. `status` keeps reporting the failure until an install passes, and `update.log` in `%LOCALAPPDATA%\easy-browser-use` has the details.

To update now, run the install again. From GitHub it installs the latest version, and from a copy on disk, that copy when it is newer.

```powershell
npx --yes github:LeeorNahum/easy-browser-use-skill install
node <skill-root>\server\setup.mjs install
```

## Check

```powershell
npx --yes github:LeeorNahum/easy-browser-use-skill check
node <skill-root>\server\setup.mjs check
```

This changes nothing. It names what is missing, one line each, including whether the extension is connected.

- **Tools missing in the harness.** Run the install, then reload the tools in that harness. Until then, use `call` as Install shows.
- **Extension not connected.** Check that Chrome runs the everyday profile and that Easy Browser Use is listed and turned on in `chrome://extensions`.
- **Desktop helper unavailable.** Page tools still run. Real mouse clicks, saved logins, file dialogs and Chrome prompts need it. `status` gives the reason, and `server.log` and `helper.log` in `%LOCALAPPDATA%\easy-browser-use` give the details.

## Uninstall

```powershell
npx --yes github:LeeorNahum/easy-browser-use-skill uninstall
node <skill-root>\server\setup.mjs uninstall
```

It lets running browser calls finish first, as the install does. When the extension is connected, it removes itself from Chrome. The uninstall then stops the server and helper, removes the registrations with Chrome, Claude Code and Codex, and deletes `%LOCALAPPDATA%\easy-browser-use`. Its report names anything left for a person. When the extension was not connected, for example, that means removing Easy Browser Use in `chrome://extensions`, and the uninstall exits with code 3 once everything else is removed. Code 75 means nothing was removed because browser calls or another install or uninstall were still running.
