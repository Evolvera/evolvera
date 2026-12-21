<p align="center">
  <img src="docs/assets/evolvera-hero.svg" alt="Evolvera Coding Agent — purple, lilac, and coral pixel-art landscape with the Evolvera ship and flag" width="100%">
</p>

<p align="center">
  <strong>A coding agent workspace. In your terminal.</strong><br>
  Models, specialized agents, skills, and tools working in the same workflow.
</p>

<p align="center">
  <a href="#get-started">Install</a> ·
  <a href="#from-request-to-delivery">How it works</a> ·
  <a href="docs/setup.md">Documentation</a> ·
  <a href="docs/terminal-art.md">Design</a>
</p>

---

## Your way to build

**Evolvera Coding Agent** brings together a development harness built on the [PI Coding Agent](https://github.com/badlogic/pi): working instructions, specialized agents, skills, and extensions versioned together.

You describe the outcome. The main agent chooses whether to act directly or delegate, follows the work, and assembles the delivery with evidence of what worked. Code, tools, and configuration stay in your environment.

| One foundation, multiple paths | What it offers |
| :--- | :--- |
| **Terminal first** | Work in the terminal or the VS Code integrated terminal. |
| **Specialized agents** | The orchestrator plans and integrates; `builder` handles all implementation, with `scout`, `general-purpose`, `validator`, and `qa` for focused support. |
| **Configurable models** | Five agent roles use explicit fallback routes; model overrides are not assumed. |
| **On-demand skills** | Nine repository skills load automatically for their workflows; additional skills are available with `/skill:name`. |
| **Extensions and MCP** | Commands, hooks, and tools to connect the agent to your workflow. |
| **Orchestration with Orca** | Optional issues, worktrees, and workers workflow, with a conductor coordinating delivery. |

## Get started

You need **Git**, **Node.js ≥22.19.0**, **npm**, and access to at least one AI provider. The default installed runtime is **`@earendil-works/pi-coding-agent@1.7.0`**. The Blender MCP server shipped in the default configuration additionally needs `uv`, Blender 3.0 or newer, and its addon installed and enabled ([MCP Servers](docs/setup.md#mcp-servers)).

> The public repository is [Evolvera/evolvera](https://github.com/Evolvera/evolvera), licensed under GPLv3.

### macOS / Linux

```bash
git clone https://github.com/Evolvera/evolvera.git
cd evolvera
./install.sh
pi
```

### Windows · PowerShell

```powershell
git clone https://github.com/Evolvera/evolvera.git
Set-Location evolvera
.\install.ps1
pi
```

In your first session, use **`/login`** to authenticate with your provider. **OpenGateway** uses the native secret API-key flow: log in with your own key on the intended account, without OAuth. [OpenGateway setup →](docs/opengateway.md)

The [installation guide](docs/setup.md#quick-start) covers Node/fnm, Windows, WSL, and setup verification. It also explains what the installers update and preserve.

### Update an existing installation

Ask PI to update safely, or invoke **`/skill:self-update`**. The [safe-update skill](skills/self-update/SKILL.md) reconciles the checkout, SDK, packages, extensions, and assets in an isolated candidate before activation. It preserves the working target when compatibility cannot be verified; routine updates do not run the installers.

Native `pi update` updates the application, `pi update --extensions` updates packages, and `pi update --all` updates both. These commands alone do **not** update or validate the Evolvera checkout and assets; they are not intercepted by the skill.

## From request to delivery

```text
Your request
    ↓
Main agent + project context
    ├── direct action for simple work
    └── specialized agents when useful
             ↓
        code + validation
             ↓
         integrated delivery
```

A request can be as simple as:

```text
Fix the authentication error and run the affected test.
```

For a larger change, the orchestrator handles planning and coordinates implementation and validation; no separate planner role or plan-artifact workflow is required.

The five agent routes are `builder` (`fallback/builder`, high), `scout` (`fallback/luna`, medium), `general-purpose` (`fallback/luna`, high), `validator` (`fallback/terra`, low), and `qa` (`fallback/terra`, medium). `builder` owns all implementation; the other roles provide investigation, research, review, or independent QA.

The nine automatically available skills are planning, design (including catalogs and deslop), website (including Home), testing, deep-research (including parallel general-purpose research), flow-orca, goal, self-update, and project-memory. Other skills are manual: `/skill:app-validator`, `/skill:grill-me`, `/skill:grilling`, `/skill:blender-mcp`, `/skill:code-audit`, `/skill:git-research`, `/skill:leak-hunt`, `/skill:llm-finetuning`, `/skill:pi-tool-expert`, `/skill:prompt-engineering`, `/skill:statechart`, `/skill:teach-me`, `/skill:unstuck`, and `/skill:windows-jobs`.

Configuration is explicit. Explore [the agents](agents/), [the skills](skills/), and [the extensions](extensions/) to adapt the harness to your project. The main agent's rules are in [`SYSTEM.md`](SYSTEM.md).

## Beyond the terminal

- **VS Code:** selection, open files, and diagnostics through the extension bridge. [Setup and compatibility →](docs/setup.md#use-with-vs-code)
- **Conductor:** coordinates workers in Orca worktrees. On Linux, child events wake the conductor without polling worker terminals. [Setup →](docs/setup.md#conductor-child-events) · [Flow Orca workflow →](skills/flow-orca/SKILL.md)

Optional Orca integrations remain part of the harness. **The publication scope is only the terminal Coding Agent harness—not PI Studio or the Orca application.**

## A distinctive identity

The opening landscape translates Kevin's [**Acid Shellscape**](https://github.com/k3v1nn/acid-shellscape) into native terminal pixel art: a purple and coral sky, layered mountains, reflections, and the Evolvera ship.

The banner above was rendered from this repository's implementation. Acid Shellscape is Kevin's separate public project under its own license; its code and screenshots are not redistributed here. [Composition, credits, and usage limits →](docs/terminal-art.md)

Want to see the artwork without accessing accounts or starting a work session?

```bash
node scripts/preview-terminal-art.mjs --select
```

Account selection in the actual launcher has a separate activation process from the installers. [Accounts and sessions →](docs/auth-only-accounts.md)

## Documentation

| Guide | Contents |
| :--- | :--- |
| [Installation and operation](docs/setup.md) | Full setup, updates, daily use, compatibility, and troubleshooting. |
| [Accounts and sessions](docs/auth-only-accounts.md) | Managed launcher, credentials, and per-session account binding. |
| [OpenGateway](docs/opengateway.md) | Native API-key login, model discovery, and protocol compatibility. |
| [Gateway connector](docs/gateway.md) | Default and corporate installation, `/gateway` commands, logout versus revocation, contract errors, compatibility, and support. |
| [Safe updates](skills/self-update/SKILL.md) | Isolated preparation, compatibility checks, activation, and recovery boundaries. |
| [Terminal artwork](docs/terminal-art.md) | Visual identity, rendering, and preview. |
| [Engineering principles](ENGINEERING.md) | Project technical conventions. |

## License

Copyright (C) 2026 Evolvera.

Evolvera Coding Agent is free software licensed under the [GNU General Public License version 3](LICENSE). You may use, modify, and redistribute it, including for a fee. If you distribute this program or a modified version, you must provide the corresponding source under GPLv3.

Third-party components keep their own licenses. See [extensions/plastic-memory/THIRD-PARTY-NOTICES.md](extensions/plastic-memory/THIRD-PARTY-NOTICES.md).

<p align="center"><sub>Built by Evolvera on the PI ecosystem.</sub></p>
