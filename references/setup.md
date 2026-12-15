# Setup

Use Chrome 120 or later on Windows with Node.js 20 or later. You need a complete copy of Easy Browser Use, including the `extension`, `server` and `helper` folders. Keep it where you register it. If you received only the instructions, get the matching release of [Easy Browser Use](https://github.com/LeeorNahum/easy-browser-use-skill) first.

## Connect Chrome

From the folder containing `SKILL.md`, run this in PowerShell to register the connection between Chrome and the server for the current Windows user.

```powershell
node .\server\setup.mjs
```

In the user's everyday Chrome profile, open `chrome://extensions`, turn on Developer mode and choose **Load unpacked**. Select the `extension` folder beside `SKILL.md`. Check that Easy Browser Use is enabled and has access to the site.

## Register the tools

Run the first line in PowerShell from the same folder, then the line for each harness you use.

```powershell
$adapter = (Resolve-Path .\server\adapter.mjs).Path
claude mcp add --scope user easy-browser-use -- node "$adapter"
codex mcp add easy-browser-use -- node "$adapter"
```

For Codex, open `config.toml` in the Codex home folder (normally `~\.codex`). Add this line inside the existing `[mcp_servers.easy-browser-use]` section. It lets Codex run this server's tools without a prompt, including in `codex exec`.

```toml
default_tools_approval_mode = "approve"
```

Other MCP clients use the same stdio command, `node` with the full path to `server\adapter.mjs` as its argument. The adapter starts the shared server on demand. A tab call opens Chrome if closed.

## Update in place

Wait for other agents to finish their browser work. Reload Easy Browser Use in `chrome://extensions`. Reloading the extension alone can leave the old shared server running.

If the server was running during the update, look up its `pid` in `%LOCALAPPDATA%\easy-browser-use\v3\server.json`. Verify that the process runs this installation's `server\server.mjs` before stopping it. The clients reconnect automatically. Reload the tools in your harness and call `status`. Check the server and extension builds against the installed files. The server may show a version instead of a commit.

## Check the connection

Run `node .\server\setup.mjs --check` to check registration without changing it. Reload MCP tools or start a new session. Call `status`, then `list_tabs` and check for a tab in the everyday profile. A tool list alone only shows that the adapter can start.

- **Tools missing.** Run `claude mcp get easy-browser-use` or `codex mcp get easy-browser-use` and check the adapter path. Reload the tools in the harness that lost them.
- **Extension disconnected or familiar tabs missing.** Check the profile and extension in Chrome. If you moved the files, rerun setup from the new location, update the adapter path and reload the extension.
- **Desktop helper unavailable.** Page tools can still run. For real mouse clicks, saved logins, file dialogs and Chrome prompts, check `status` and `server.log` for the startup error. Additional details may appear in `helper.log`. Both logs use the server's state folder, normally `%LOCALAPPDATA%\easy-browser-use\v3`.
