# Easy Browser Use

An Agent Skill and tool that lets any AI agent work in the Chrome you already use, signed in where you are signed in.

Ask your agent to find an email, fill in a form, download last month's invoices or post an update. It works in tabs of its own, which you never see on Windows, closes them when it is done, and puts a page in your window when you asked for it or are needed there.

- **Your real Chrome.** No second browser, no separate profile, and no "controlled by automated software" bar.
- **Out of your way.** On Windows, agents' tabs stay out of sight, even while they are clicked, scrolled and captured. Agents leave your mouse and clipboard alone, and your keyboard too, except for a moment when they use a saved login. Your own tabs stay where they are.
- **More than clicking.** Rich editors, saved logins, codes, file pickers, Save As, frames, long lists and video.
- **Any agent.** Claude Code and Codex are set up for you. Everything else that speaks MCP can use it too.

Know this before you install it: agents can type passwords into forms, and they can sign in with the logins Chrome has saved.

## Install

Give your agent the skill and ask it to set up Easy Browser Use, or run one line yourself.

Windows, in PowerShell:

```powershell
irm https://raw.githubusercontent.com/LeeorNahum/easy-browser-use-skill/main/install.ps1 | iex
```

macOS and Linux, both still untested. There agents' tabs open in your window, beside yours:

```bash
curl -fsSL https://raw.githubusercontent.com/LeeorNahum/easy-browser-use-skill/main/install.sh | sh
```

Then add the extension to Chrome, once in each profile agents may use. The first one is their default:

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and choose the folder the installer names.
3. Open the extension's **Details** and turn on **Allow User Scripts**, if your Chrome shows that switch. Agents need it only to run a script in a page.

Then ask your agent to open a page and tell you what it says.

It needs Google Chrome and nothing else, and no administrator rights.

## Good to know

- Agents can do in Chrome what you can do there, in every site you are signed in to. Install it for agents you trust.
- The install registers the tools in Codex so that Codex runs them without asking for approval each time. In Claude Code it changes nothing about approval.
- The program runs on your computer and makes one kind of request of its own: it checks this repository for a new release every few hours and installs it by itself. What an agent reads or captures in a page goes to that agent, and so to the company that runs its model.
- The extension notes in every page when a key or mouse button was last pressed, never which one. Only from a page an agent has read or worked in does that reach the rest of the extension, and it goes no further. It is how a tab you open there yourself stays yours.
- When an agent looks up or uses a saved login while you are in Chrome, your window loses the focus for a second or two, never more than five. This starts only once you have paused typing, and if you type again meanwhile, you get it back at once.
- A page an agent puts in your window stays there for you, unless the agent goes on working in it. Everything else it opened closes by itself, and your own tabs stay unless you ask for one to be closed.
- To stop it at once, turn the extension off in `chrome://extensions`.
- To remove it, ask your agent, or follow [Setup](references/setup.md#uninstall).

## What is in here

| Part | What it is |
| --- | --- |
| [SKILL.md](SKILL.md) | What an agent reads to work well in the browser |
| [references/setup.md](references/setup.md) | Install, updates, repair and uninstall, for agents and people |
| [extension/](extension) | The Chrome extension that works in the pages |
| [program/](program) | The program behind the tools, with the desktop helper for Chrome's own dialogs |
| [tests/](tests) | Tests against real editors, a real Chrome and a real desktop |
| [AGENTS.md](AGENTS.md) | Notes for whoever changes it |
