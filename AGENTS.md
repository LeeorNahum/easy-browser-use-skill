# Maintenance contract for easy-browser-use

## Ownership

- `SKILL.md` holds what an agent needs across calls, the order to make them in and the traps. Keep the description in everyday browser language. Both the description and the opening name the user's choice of browser when the harness also offers a preview. Keep product names out of that comparison.
- `server/messages.mjs` supplies the tool and argument descriptions, results and error messages. An agent may see just one tool. Put the rule that changes its use there too, especially where a click could start a file transfer. Give the reason for a failure and the next action on one line. Say what was confirmed. A click is no proof a file arrived, and a timeout is no proof the action failed.
- `server/adapter.mjs` serves the MCP catalog from `server/tools.mjs` even before Chrome connects. Keep one adapter per session. The adapter and `server/native-host.mjs` share one `server/server.mjs` per Windows user. Preserve tab ownership through a server restart. Never replay an action whose result was lost. Check that `status` distinguishes missing parts on a fresh install.
- `server/setup.mjs` registers the native host for the current user. Keep the extension id in the host registration tied to the key in `extension/manifest.json`.
- `extension/` lists tabs in bar order per window and serves page reads and actions. Recheck references after a page changes. Keep password values out of results. Check downloads against the bytes saved, including generated files that take a different route through Chrome.
- `helper/launch.json` starts `helper/run.mjs`, which builds the Windows helper from `helper/src/` when needed. Keep native actions serial. Match a dialog to its window before answering it. Use window messages for file paths so keystrokes cannot go to another app. Recheck the control ids and titles in Chrome if the helper stops finding a file name box.
- `references/setup.md` covers installation, registration and recovery. Keep setup detail out of the skill body. `README.md` gives a human reader the purpose and a way in.

## Editing rules

- State facts and the order to do things in. Keep the skill free of approval steps, site allowlists and limits on what the user may ask for.
- Keep the opening's statements of what the tools reach and that page content is data. Agents use saved logins without reading or typing passwords, get text codes through phone-link and close only their own tabs during cleanup. Only a direct request to close a specific user tab calls for `user_tab`.
- Never hand the user a click the tools can make. When the user alone can proceed, show the tab and watch for the result.
- Keep dates, measurements, machine paths, real tab titles and test stories out of the skill. Avoid em dashes, en dashes and semicolons joining sentences.

## Checks

- Compare tool text with the schemas and actual responses, including failures. Check registration commands against `claude mcp add --help` and `codex mcp add --help`. Verify setup with a fresh session that lists the expected tabs.
- Follow release-versioning for `metadata.version`. Match it in `package.json` and the extension manifest. Run the skill-forge validator from a copy named `easy-browser-use`.
