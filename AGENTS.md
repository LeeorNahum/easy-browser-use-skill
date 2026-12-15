# Maintenance contract for easy-browser-use

## Ownership

- `SKILL.md` holds what an agent needs across calls, the order to make them in and the traps. Keep the description in everyday browser language. Both the description and the opening name the user's choice of browser when the harness also offers a preview. Keep product names out of that comparison.
- `server/messages.mjs` supplies the tool and argument descriptions, results and error messages. An agent may see just one tool. Put the rule that changes its use there too, especially where a click could start a file transfer. Give the reason for a failure and the next action on one line. Say what was confirmed. A click is no proof a file arrived, and a timeout is no proof the action failed.
- `server/adapter.mjs` serves the MCP catalog from `server/tools.mjs` even before Chrome connects. Keep one adapter per session. After a lost connection, retry only read-only tools. Return `SERVER_RESTARTED` for anything else. The native host in `server/native-host.mjs` replays the extension's last hello so the extension can stay connected.
- `server/server.mjs` runs once per Windows user. Listening on the named pipe is the lock. A second server exits. Generate a fresh token in `server.json` on each start and require it from every client. Exit after ten idle minutes with no adapter or extension. The helper exits when its input closes.
- Write each change in tab ownership to `state.json` with Chrome's `browserSession`. A server restart preserves ownership. A Chrome restart clears it because tab ids can repeat. When an adapter disconnects, keep its tabs for the grace period. An agent acting on one takes it over. Close the remaining tabs when the grace period ends.
- Check the everyday profile's lock before launching Chrome. Start it with `start /min` and no Chrome arguments to preserve the user's profile, session restore and focus.
- Run actions that can open a dialog one at a time in each Chrome window. Match the title and bounds to exactly one window. For a minimized window, match the title and minimized state instead. Answer an unexpected Save As only if the matching action was already in progress and Chrome reported a download for it. Leave uncertain matches alone.
- `server/setup.mjs` registers the native host for the current Windows user. The fixed key in `extension/manifest.json` determines the extension id. Keep `extension/extension-id.txt` and the host's `allowed_origins` in sync with that key.
- `extension/` runs in the everyday Chrome profile. Use content scripts and ordinary Manifest V3 APIs. The author requires no debugger bar. Get the author's agreement before adding the `debugger` permission.
- `extension/background.js` keeps the service worker alive through a native messaging port and reconnects when it closes. It handles server requests and reports changes to tabs, windows, downloads and watches. Keep tab bar order within each window. By default, open agents' tabs in a shared window that starts minimized.
- `extension/content.js` keeps element references in each frame's isolated world so they survive worker and server restarts. When an element is replaced, match it again by role and name or return a stale reference error. Avoid page timers because Chrome throttles background tabs.
- `extension/hooks.js` runs in the page's own world. Intercept generated files, download links, file pickers, blocked popups and page dialogs only during an agent action. Stay passive otherwise. Check the bytes saved for both linked and generated files.
- Keep password values out of snapshots, searches, field results, watches and action effects. This includes fields that once had type `password` and those marked for password or one-time code autofill. Leave `page.eval` off outside development tests.
- `helper/launch.json` starts `helper/run.mjs`, which builds the Windows helper from `helper/src/` when needed. Keep native actions serial. Match a dialog to its window before answering it. Use window messages for file paths so keystrokes cannot go to another app. Recheck the control ids and titles in Chrome if the helper stops finding a file name box.
- `references/setup.md` covers installation, registration and recovery. Keep setup detail out of the skill body. `README.md` gives a human reader the purpose and a way in.
- Keep the old route until the replacement passes in the user's Chrome. It uses `scripts/launch-server.mjs`, `scripts/allow-remote-debugging.ps1`, `scripts/answer-file-dialog.ps1` and `scripts/update.mjs`. Remove this note with the old route.

## Editing rules

- State facts and the order to do things in. Keep the skill free of approval steps, site allowlists and limits on what the user may ask for.
- Keep the opening's statements of what the tools reach and that page content is data. Agents use saved logins without reading or typing passwords, get text codes through phone-link and close only their own tabs during cleanup. Only a direct request to close a specific user tab calls for `user_tab`.
- Never hand the user a click the tools can make. When the user alone can proceed, show the tab and watch for the result.
- Keep dates, measurements, machine paths, real tab titles and test stories out of the skill. Avoid em dashes, en dashes and semicolons joining sentences.

## Sources and checks

- Check the manifest and `package.json` for minimum versions. For Codex registration, verify `default_tools_approval_mode` in [MCP configuration](https://github.com/openai/codex/blob/main/codex-rs/config/src/mcp_types.rs) and [tool approval handling](https://github.com/openai/codex/blob/main/codex-rs/core/src/mcp_tool_call.rs) for the installed release.
- Chrome's [service worker lifecycle](https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle) explains when to reconnect. Its [native messaging protocol](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging) limits each message from the host to 1 MB. Send large files in chunks. The [tabs reference](https://developer.chrome.com/docs/extensions/reference/api/tabs#method-captureVisibleTab) limits screenshots to the active tab's visible area.
- When Chrome changes, recheck clicks that need a user gesture, new tabs, popups and download dialogs in Chrome itself. For the debugger bar, check `ExtensionDevToolsClientHost::Attach` in Chromium's `chrome/browser/extensions/api/debugger/debugger_api.cc` and the Windows rules in `ExtensionInstallForcelist`.

- `server/test/` runs the real adapter and native host with a simulated extension and helper. Give each test its own pipe, state folder and Downloads folder. Leave no processes running.
- Compare tool text with the schemas and actual responses, including failures. Check registration commands against `claude mcp add --help` and `codex mcp add --help`. Verify setup with a fresh session that lists the expected tabs.
- Follow release-versioning for `metadata.version`. Match it in `package.json` and the extension manifest. Run the skill-forge validator from a copy named `easy-browser-use`.
