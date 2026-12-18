# Setup

Easy Browser Use needs Windows, Chrome 120 or later and Node.js 20 or later, and Git for the `npx` commands below. It installs once per Windows user, into `%LOCALAPPDATA%\easy-browser-use\app`. Its logs and other state sit beside that folder.

Each command below has two routes. The first runs from GitHub, needs Git and works with only these instructions. The second runs from a copy of the skill on disk, where `<skill-root>` is the folder holding `SKILL.md`.

## Install

```powershell
npx --yes github:LeeorNahum/easy-browser-use-skill install
node <skill-root>\server\setup.mjs install
```

This copies the extension, server and desktop helper into the installed folder and connects Chrome to the server. It also registers the tools in Claude Code and in Codex when their commands are on PATH. Codex runs them without asking for approval. Running it again is safe. It replaces registrations that point elsewhere and restarts what still runs the old files. The previous version stays beside the new one until the new server runs and the extension is back on the new files, and goes back in place when they do not.

Before it changes anything, it lets running browser calls finish, and tells new ones to try again shortly. When calls are still running after a few minutes, it changes nothing and says to run it again.

It ends with a short report. While the extension is not connected, the report names the one step that needs a person, or an agent that can use the desktop. In the everyday Chrome profile, open `chrome://extensions`, turn on Developer mode, choose **Load unpacked** and select `%LOCALAPPDATA%\easy-browser-use\app\extension`.

Then reload the tools in the harness or start a new session. Call `status`, then `list_tabs`, and look for a tab from the everyday profile. A tool list alone only shows that the tools can start.

Another MCP client runs `node` with the full path to `%LOCALAPPDATA%\easy-browser-use\app\server\adapter.mjs` as its argument, over stdio.

## Updates

The installed server checks the `main` branch of the GitHub repository for a newer version when it starts and every few hours. It installs one once no browser call is running, reloads the extension and restarts. Agents reconnect on their own. `status` gives the installed version, and when an update failed, the reason. A failed update leaves the installed version in place and is tried again at the next check, and `update.log` in `%LOCALAPPDATA%\easy-browser-use` has the details.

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

- **Tools missing in the harness.** Run the install, then reload the tools in that harness.
- **Extension not connected.** Check that Chrome runs the everyday profile and that Easy Browser Use is listed and turned on in `chrome://extensions`.
- **Desktop helper unavailable.** Page tools still run. Real mouse clicks, saved logins, file dialogs and Chrome prompts need it. `status` gives the reason, and `server.log` and `helper.log` in `%LOCALAPPDATA%\easy-browser-use` give the details.

## Uninstall

```powershell
npx --yes github:LeeorNahum/easy-browser-use-skill uninstall
node <skill-root>\server\setup.mjs uninstall
```

It lets running browser calls finish first, as the install does. When the extension is connected, it removes itself from Chrome. The uninstall then stops the server and helper, removes the registrations with Chrome, Claude Code and Codex, and deletes `%LOCALAPPDATA%\easy-browser-use`. Its report names anything left for a person. When the extension was not connected, for example, that means removing Easy Browser Use in `chrome://extensions`.
