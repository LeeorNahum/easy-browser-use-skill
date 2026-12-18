# Easy Browser Use

An Agent Skill, MCP server and Chrome extension for working in your everyday Chrome on Windows. Agents can use tabs you already have open, save a file where you want it and wait for you to finish a sign-in.

It needs Windows, Chrome 120 or later and Node.js 20 or later, and Git for the `npx` command. Install it with `npx --yes github:LeeorNahum/easy-browser-use-skill install`, then load the extension it names in Chrome as an unpacked extension, once. Chrome may show its notice about extensions in developer mode. The install also registers the tools in Claude Code and Codex, and Codex runs them without asking for approval. Every few hours it checks this repository's `main` branch on GitHub and installs a newer version it finds there. [Setup](references/setup.md) covers updating, checking and removing it, and [SKILL.md](SKILL.md) shows how an agent uses it.
