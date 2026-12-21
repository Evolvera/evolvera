# Installation and Operations Guide

A standardized [PI Coding Agent](https://github.com/badlogic/pi) harness for working in the terminal and VS Code with agents, skills, extensions, and tools shared by the team.

The orchestrator remains responsible for the outcome: it plans the work, chooses direct action or delegation, integrates changes, and verifies the result. `builder` owns all implementation; focused agents provide investigation, research, review, and independent QA.

```text
User
  → Main PI + SYSTEM.md
    → direct action or specialized agent
      → tools / code / runtime
        → validation and outcome
```

## Quick Start

### Prerequisites

- Git;
- access to the private `Evolvera/evolvera` repository;
- GitHub CLI (`gh`) or another way to clone the repository;
- Node.js `>=22.19.0`;
- npm available on `PATH`;
- credentials for at least one AI provider;
- for the Blender MCP server only: `uv` on `PATH`, Blender 3.0 or newer, and the addon installed and enabled (see [MCP Servers](#mcp-servers)).

The default baseline installed by the scripts is `@earendil-works/pi-coding-agent@1.7.0`. Version-specific patches remain guarded by their own verified content pins; override-selected versions without proven compatibility fail closed.

### Node with fnm (Linux and macOS)

Before running `./install.sh` in a new shell, install and persist fnm, select the validated target, and verify Node. The locally validated target is fnm 22.22.3:

```bash
# Add the installer's output to your shell when prompted
curl -fsSL https://fnm.vercel.app/install | bash
# ~/.zshrc (macOS):
eval "$(fnm env --use-on-cd --shell zsh)"
# ~/.bashrc (Linux):
eval "$(fnm env --use-on-cd --shell bash)"
fnm install 22.22.3
fnm default 22.22.3
fnm use 22.22.3
node --version  # v22.22.3
```

Open a new shell, confirm `node --version` reports `v22.22.3`, and only then run `./install.sh`.

### Linux and macOS

```bash
gh auth login
gh repo clone Evolvera/evolvera
cd evolvera

./install.sh

pi
/login
```

#### Windows Screenshots in PI Running Under WSL

In Warp for Windows, `Ctrl+V` may be consumed by the terminal before it reaches PI in WSL. Under WSL, setup adds `Alt+V` as an alternative shortcut without removing `Ctrl+V`: use `@` + `Alt+V` to insert the temporary path for a screenshot captured with `Win+Shift+S`.

`install.sh` installs `~/.pi/agent/keybindings.json` only under WSL and only when the destination does not already exist. On macOS and native Linux, the installer does not create this file and PI defaults remain unchanged. Existing custom settings, including symbolic links, are preserved. This addresses passing the shortcut from the terminal to PI; it is not a fix for every terminal.

### Windows

```powershell
gh auth login
gh repo clone Evolvera/evolvera
Set-Location evolvera

# If needed:
nvm install 22.19.0
nvm use 22.19.0
Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned

.\install.ps1

pi
/login
```

If the local policy still blocks the installer:

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

### Verify the Setup

Close and reopen the terminal after the first installation. Then verify:

```bash
pi --version
node --version
```

Linux/macOS:

```bash
test -f "$HOME/.pi/agent/SYSTEM.md"
test -d "$HOME/.pi/agent/agents"
test -d "$HOME/.pi/agent/skills"
test -d "$HOME/.pi/agent/extensions"
```

Windows:

```powershell
Test-Path "$HOME\.pi\agent\SYSTEM.md"
Test-Path "$HOME\.pi\agent\agents"
Test-Path "$HOME\.pi\agent\skills"
Test-Path "$HOME\.pi\agent\extensions"
```

In PI, use `/reload` after changing agents, skills, extensions, or configuration.

## What the Installer Does

The repository checkout is the versioned source. The user's runtime is in `~/.pi/agent` (`$HOME\.pi\agent` on Windows).

Os instaladores:

1. check for Node.js `>=22.19.0`;
2. install the configured version of `@earendil-works/pi-coding-agent`;
3. create the runtime directories;
4. copy the versioned configuration to `~/.pi/agent`;
5. copy agents, skills, regular extensions, and themes; `extensions/plastic-memory/` is not installed while its compaction path is disabled; synchronize the versioned `extensions/gateway/` connector directory through `scripts/gateway-connector.mjs` so PI discovers it once on clean installs and updates; copy the event relay and `notify-conductor` to `~/.pi/agent/bin` (the existing `$PI_DIR/bin` destination) on non-same-root installs;
6. install only the configured PI packages (Goal Mode and helper integrations); the configuration template does not enable `plastic-memory` or `pi-observational-memory`;
7. create `mcp.json` from `config/mcp.json` only if it does not already exist (the template declares the Blender MCP server);
8. write `settings.json` last, after all resources have been prepared. The template sets `compaction.reserveTokens: 65536` to begin compaction with more headroom before the output limit.

### Conductor child events

`PI_REPORT_RUN` associates a worker PI with an actual Orca run. It must contain that run's `run_...` ID; do not use a static placeholder. `notify-conductor MESSAGE [RUN_ID]` accepts the run ID as an argument, or uses `PI_REPORT_RUN` when the argument is omitted. With a valid run ID, worker extensions spool lifecycle and Goal events under the shared agent directory's `child-events/queue/`. The route registry at `report-routes.json` maps run IDs to the conductor terminal. The conductor resolves its current run with `orca orchestration run-current --from <terminal-handle> --json` and records that route; worker reports can also record a `coordinator_handle` returned by `orca orchestration run-show --id <run-id> --json`.

On Linux, the relay batches queued events for four seconds, checks the terminal screen before sending, and does not type while an interactive selection prompt is open. Failed or unsafe sends are retried with exponential backoff from 10 seconds up to five minutes. The route lookup uses `orca`; event delivery uses `orca-ide`, which must be available on `PATH`. The relay requires Python 3.9 or newer and a Linux kernel with pidfd support to detect worker processes that exit without a clean quit event. It watches the local shared agent directory; `PI_CODING_AGENT_DIR` can override that directory for runtime data. The installer still places the tools in its existing `$PI_DIR/bin` path and does not use that environment override to choose the package installation destination.

On non-Linux systems, including native Windows, the Linux relay and `notify-conductor` event path are not used. The regular Goal completion report can still use its direct Orca terminal-send fallback when a route is available; other child lifecycle/job events do not have native relay delivery there. Windows installs the files but does not run them as a native event service.

### PI 1.3.0/1.4.0 Continuation Patch

After the global `npm install` and before verifying the installation or activating `settings.json`, the installers run `scripts/patch-pi-threshold-cancel.mjs`. The patcher validates the exact name/version, path, cardinality, and SHA-256 of the known anchor, then changes only auto-compaction cancellation for `reason === "threshold"`: already queued messages can continue. Overflow cancellation, manual compaction, and the success path remain unchanged.

Unknown versions, content, or cardinalities are rejected without replacing the file. The operation is idempotent, atomic, and preserves the file mode. Safe verification uses only a temporary disposable synthetic fixture:

```bash
node scripts/test/patch-pi-threshold-cancel.smoke.mjs
```

PI 1.3.0 already loads credentials asynchronously before using them and recovers context-length (`length`) cuts through the native compaction-and-retry path. The old patches `patch-pi-083-auth-load-recovery.mjs` and `patch-pi-083-context-wall-retry.mjs` are no longer run by the installers. The continuation patch remains necessary when an extension cancels threshold compaction with messages queued; it does not resume explicit aborts, overflow, or ordinary failures.

### `ultra` Thinking in PI 1.3.0/1.4.0

The installers run `scripts/patch-pi-ultra-thinking.mjs` immediately after the continuation patch and `scripts/patch-pi-subagents-ultra-thinking.mjs` after installing `@tintinweb/pi-subagents@0.18.2`. The patchers add `ultra` to the type, CLI, level catalog, model schema, TUI, and subagent surfaces. The value appears only for models whose `thinkingLevelMap` declares support; `models.json` enables `ultra: "ultra"` for the legacy `openai/gpt-6-astra`, not for GPT-6.2 Astra.

In the TUI, `ultra` uses two optional colors, `thinkingUltra` and `thinkingUltraAlt`, alternating every 350 ms. Older themes remain valid: both fall back to `thinkingMax` and then `thinkingXhigh`. Built-in themes use colors more intense than `max` and close to each other.

The runtime patch `scripts/patch-pi-subagents-bounded-waits.mjs` limits each ordinary subagent execution to 30 minutes. The deadline starts when work actually begins, does not count queue time, applies to new and resumed executions (including nested ones), and cancels the session through `AbortSignal`. A timeout preserves the partial result and worktree for manual resumption; there is no automatic restart or environment option to raise the limit. `bash` remains limited to 300 seconds by default and up to 1800 seconds when explicitly set; `get_subagent_result(wait: true)` continues waiting for at most 60 seconds without stopping the work. These are independent limits. The patch is installed with the other package patches; restart PI after applying it to load the updated runtime.

Changes fail closed by name/version/cardinality, are idempotent and atomic per file, and are prepared with rollback. Validation without stateful resources:

```bash
node scripts/test/patch-ultra-thinking.smoke.mjs
```

### Todo and Subagent HUD Panels

The installers run `scripts/patch-rpiv-todo-hud.mjs` after installing `@juicesharp/rpiv-todo@2.11.0` and `scripts/patch-pi-subagents-hud.mjs` after the bounded-timeout patch for `@tintinweb/pi-subagents@0.18.2`. Both restyle panels above the editor to match the footer (a `▌` rail, single-cell glyphs, `━` progress bar, no tree connectors), using only red, orange, white, and gray theme tokens (`accent`, `warning`, `thinkingXhigh`, `text`, `muted`, `dim`, `borderMuted`). This is presentation only: state, line budget, `/todos`, widget modes, and overflow calculation remain as upstream; the colored per-agent badge does not appear in the widget. Both fail closed by name/version/cardinality, are idempotent and atomic, and compose with the other package patches; restart PI after applying. Validate on disposable copies without touching installed packages:

```bash
node scripts/test/patch-rpiv-todo-hud.smoke.mjs
node scripts/test/patch-pi-subagents-hud.smoke.mjs
```

### Gemini Browser OAuth Login

The template installs `pi-antigravity@0.16.0`, an unofficial OAuth provider for Google browser login (no API key required). After installing or updating, use `/reload` and `/login antigravity`, complete browser consent, run `/antigravity.refresh`, and check `/antigravity.models` to choose a model announced by the server. Carbon, Hydrogen, and Oxygen appear when the account catalog advertises them. The update does not change the default model or grant access to models not enabled for the account. If already signed in, refresh before attempting to log in again.

When the account lists `gemini-4-argon`, select `/model antigravity/gemini-4-argon`. The override in `config/models.json` adjusts this discovered model to a unified 1,048,576-token context and 65,536 synchronous output, as described in the [Argon documentation](https://ai.google.dev/gemini-api/docs/models/gemini-4-argon). It does not create a model missing from the catalog, invent reasoning variants, or grant access on the Pro plan. Availability and the actual response must be verified after login.

This flow uses third-party OAuth, not an official Google flow. Antigravity's terms, section 6, prohibit third-party OAuth, and use may result in account suspension: https://antigravity.google/terms. Credentials must not be committed to Git.

### Claude Fable 5.2 OAuth Compatibility

The template installs `npm:@gotgenes/pi-anthropic-auth@2.0.6`. After that installation and before the final activation of `settings.json`, the installers run `scripts/patch-anthropic-client-version.mjs`. The patcher supports the `@earendil-works/pi-coding-agent` 1.3.0, 1.4.0, 1.5.0, and 1.7.0 baselines and `@gotgenes/pi-anthropic-auth@2.0.6` or adapted 2.0.1 installation (preserved without reinstalling), changing only known anchors to report Claude Code `2.1.290`. This is required because Fable 5.2 OAuth requires Claude Code `2.1.290+`; the patch fixes PI and OAuth adapter compatibility headers and does not depend on updating the standalone CLI. For PI 1.4.0, the patcher verifies the full native-file digest and the resulting patched-file digest, and changes only the client-version anchor.

Installations already carrying a value written by an earlier version of this patcher (`2.1.280` or `2.1.257`) are migrated to the current target with the same identity, cardinality, and rollback checks; any other value remains rejected. After applying the patch, restart the PI session so the already-loaded module is replaced.

The operation fails closed, is idempotent and atomic per file, is rollback-safe across both targets, and preserves file mode and bytes outside the anchors. Validate only with the disposable fixture:

```bash
node scripts/test/patch-anthropic-client-version.smoke.mjs
```

### Orca Lag with PI 1.2.0/1.3.0/1.4.0 in Fullscreen

In `@earendil-works/pi-coding-agent@1.2.0`, the fullscreen renderer writes each line as `ESC[<line>;1H ESC[2K <text>`. Orca's main-process tail parser (1.4.192) drops `H` but retains `ESC[2K`; the virtual column never returns to 0, each line is filled to the cumulative width of previous lines, and trimming `/[ \t]+$/` becomes quadratic. This cost Orca's main thread ~86 ms (up to ~172 ms) per PI frame and stalled input/output for all Orca terminals.

`scripts/patch-pi-tui-orca-redraw.mjs` inserts `\r` before each absolute cursor position in `pi-tui/dist/tui-alt-screen.js`. `CR` followed by `CUP` leaves screen and cursor identical in a real terminal (validated cell-by-cell with `@xterm/headless`), and Orca cost drops to ~0.1 ms per write. The patcher supports the 1.2.0, 1.3.0, and 1.4.0 baselines by exact hash, is idempotent and atomic, and rejects unknown content; other versions are skipped. Both installers run it after installing PI. Already-open sessions keep the previous runtime until restarted:

```bash
node scripts/patch-pi-tui-orca-redraw.mjs
node scripts/test/patch-pi-tui-orca-redraw.smoke.mjs
```

### Activation, Collisions, and Updates

Activation is deferred and collision-aware when the extension is manually made available in the runtime. Valid, enabled `plastic-memory` configuration with no effective OM package gives plastic-memory the sole full owner. Missing, invalid, or disabled configuration, or the effective presence of `npm:pi-observational-memory`, keeps the bridge context-only and does not install full hooks; there is no implicit cutover. Current installers do not copy the extension or activate its configuration.

When rerunning the installer, versioned resources are prepared first and activating configuration is written last:

- `settings.json`, `models.json`, `SYSTEM.md`, `subagents.json`, and `pi-goal.json`;
- versioned agents and skills;
- root-level extension files; `extensions/plastic-memory/` is deliberately excluded while the compaction path is disabled;
- versioned themes.

Active configuration in `~/.pi/agent/settings.json` changes only when the installer runs. Old OM package files or directories already at the destination remain inert; the installer does not delete them or perform a generic uninstall. The update neither promises nor performs memory migration.

The `native-compaction-routing.ts` extension routes native compaction for manual, threshold, and overflow triggers to `openai/gpt-6-luna` at `medium` (measured: ~2.5× faster than `xhigh`, with equivalent quality), without changing the conversation model and while preserving SDK preparation and results. If Luna fails (missing model/authentication, provider outage, or invalid result), the conversation's main model performs compaction with a warning; only if both fail, or on abort, is compaction canceled with history intact. After changing the extension, use `/reload`; with extensions disabled or the extension absent, default native compaction remains responsible. The extension's public context does not expose the session stream/retry, so this route uses `compact` defaults for those optional arguments without inventing a prompt, changing global configuration, or rewriting the provider. User instructions in `/compact` are preserved. Do not enable another handler that replaces compaction at the same time, such as full Plastic Memory mode. Plastic Memory also uses `openai/gpt-6-luna` (`medium`); old explicit `gpt-5.6-luna` settings are accepted and converted in memory, without editing persisted settings.

#### Safe Cutover During Flow Update

During the transition, `install.sh` (Linux/macOS) and `install.ps1` (Windows) stop before any mutation when the checkout contains `skills/flow-orca` and the runtime still contains the legacy skill at `~/.pi/agent/skills/flow` (on Windows, `$HOME\.pi\agent\skills\flow`). This prevents both skills from being discovered together.

In that case, preserve campaign data in `.pi/flow`; it is not the legacy skill. Also preserve the legacy directory and move it manually outside the skill-discovery tree, for example to a backup folder outside `~/.pi/agent/skills` (or `$HOME\.pi\agent\skills` on Windows). No installer automatically deletes or moves this directory. Then rerun your platform's installer.

### Gateway Connector and Corporate Profile

The installed `extensions/gateway/` connector adds the `gateway` provider and the `/gateway` command without changing existing providers or personal credentials. A default installation creates no corporate profile and keeps direct providers working as before.

The operator enables corporate mode explicitly with `./install.sh --gateway-profile https://gateway.example.invalid` (or `-GatewayProfile` on PowerShell). The destination must be a trusted HTTPS origin without path, query, credentials, IP literal, or `localhost`, and must match `PI_GATEWAY_ALLOWED_ORIGINS` when that variable is set. The installer refuses to configure the profile unless the PI host exposes the blocking input and compaction hooks. The profile is stored at `<agent dir>/gateway/corporate-profile.json` (`0600`) together with a durable `corporate-profile.marker` (`0600`, destination hash); if the marker exists while the profile is missing, invalid, or tampered, corporate restrictions stay active and repair guidance is shown instead of returning to the default mode. Reinstalling without flags preserves the profile and marker. Invalid destinations fail before anything is written.

Clearing or switching the operator profile requires interactive operator authorization on a real TTY with an exact confirmation phrase naming the current destination (`CLEAR GATEWAY PROFILE <origin>` or `REPLACE GATEWAY PROFILE <origin> WITH <new origin>`); without a TTY, with a wrong phrase, from a PI session/subprocess environment, or with PI as parent process the command refuses and changes nothing. No PI command or tool clears or switches the operator profile.

In corporate mode the connector restricts model choice, fallback, delegated sub-sessions, and request resumption to authorized Gateway routes, hides direct providers for the session without deleting personal credentials, and fails closed when the Gateway is offline or the credential was revoked, including in PI subprocesses sharing the agent directory. `/gateway logout` is local only and keeps the operator profile; revocation is server-side. Without a corporate profile an incompatible PI host version deactivates the connector with repair guidance while leaving direct providers available; with a corporate profile configured the connector fails closed, blocks direct prompts and compaction, and shows explicit repair guidance. The [Gateway connector guide](gateway.md) documents onboarding, `/gateway login`, `status`, `refresh`, `usage`, and `logout`, logout versus revocation, identity switching, contract errors, version compatibility, and support.

### What Is Preserved

- local authentication;
- sessions and history;
- runtime files without a name collision;
- `~/.pi/agent/mcp.json` if it already exists;
- the Gateway device credential in the native vault and the operator corporate profile unless explicitly cleared.

This means changing `config/mcp.json` does not automatically replace the MCP configuration of an existing installation. Update that file deliberately in the runtime.

### Platform Differences

Windows also installs `pi-provider-kimi-code`. The scripts use `@earendil-works/pi-coding-agent@1.7.0` by default; the baseline can be explicitly overridden for controlled tests:

```bash
PI_CODING_AGENT_VERSION=1.7.0 ./install.sh
```

```powershell
$env:PI_CODING_AGENT_VERSION = "1.7.0"
.\install.ps1
```

Running `pi -p` unattended on Windows (launch, exit codes, long jobs, memory, GPU selection) is covered in [Headless PI on Windows](windows-headless.md).

## Use with VS Code

Install [PI for VS Code](https://marketplace.visualstudio.com/items?itemName=pi0.pi-vscode) from the Marketplace.

### First Use

1. In VS Code, open the project folder where PI should work.
2. Open the Command Palette.
3. Run **`Pi: Open`** or press `Ctrl+Alt+3`.
4. PI opens in an integrated terminal beside the editor.
5. Run `/login` if no provider is authenticated yet.
6. Send your request as usual.

The extension also provides:

- **Pi: Open with File** — opens PI with the current file and position;
- **Pi: Send Selection** — sends the editor selection;
- a **PI** button in the status bar;
- the `@pi` participant in VS Code Chat;
- a bridge for selection, open files, diagnostics, symbols, definitions, references, hover, code actions, formatting, and notifications.

### If VS Code Cannot Find `pi`

Find the executable path:

```bash
command -v pi
```

```powershell
(Get-Command pi).Source
```

In VS Code, set `pi-vscode.path` to the returned absolute path and run **Developer: Reload Window**.

### Confirm That the Bridge Works

Open a project file and ask PI, for example:

```text
show the diagnostics for the file open in VS Code
```

or select some text and ask:

```text
explain the current selection
```

PI should be able to use the `vscode_*` tools provided by the extension.

> **Compatibility:** in `pi-vscode` 0.0.9, do not use **Upgrade Pi and Packages**. That command installs the `@mariozechner/pi-coding-agent` package family, while this harness uses the `@earendil-works/pi-coding-agent` fork. Use the [safe-update skill](../skills/self-update/SKILL.md), which stages the compatible fork and harness together; do not use the installer as an update fallback.

## How the Harness Works

### Main Surfaces

| Surface | Responsibility |
|---|---|
| `config/SYSTEM.md` | Global policy, security, workflow, and routing rules installed as `~/.pi/agent/SYSTEM.md`. |
| `agents/*.md` | Subagent definitions: model, thinking, tools, and operating contract. |
| `skills/*/SKILL.md` | Procedures loaded when the task type requires that workflow. |
| `extensions/` | Commands, tools, and hooks run by the PI runtime; installers copy only flat files while `plastic-memory` is disabled. |
| `extensions/project-memory.ts` | Context-only compatibility bridge for the flat memory surface. |
| `config/settings.json` | Default provider/model, thinking, theme, and packages; does not enable `plastic-memory` or the OM package. |
| `config/models.json` | Available model catalog and overrides. |
| `subagents.json` | Subagent concurrency limit. |
| `config/mcp.json` | Initial MCP configuration; declares the Blender server (`uvx mcp-for-blender`). |
| `.pi/` inside a project | Plans, memory, previews, recovery, and other local artifacts for that project. |

`docs/AGENTS.md` documents orchestration and skill usage; its purpose is unchanged. The active routing and operating rules are also reflected in `SYSTEM.md` and the agent definitions.

### Home Preview Screenshots and Browser Engines

The harness has no native browser tool. The automated screenshot workflow is `skills/website/references/website-home-preview/scripts/capture-home-screenshots.mjs`; it captures portrait (390x844) and landscape (1440x900) full-page images for the website workflow's visual checks. Other browser claims (FULL QA, page reading) have no shared harness behind them: `jina_read` returns text without executing JavaScript, and the configured MCP servers do not expose page automation.

The script selects an engine and records it in `VISUAL_SNAPSHOT.md`:

| `PI_BROWSER` | Behavior |
|---|---|
| `auto` (default) | Obscura when the binary resolves, otherwise pinned Playwright + Chromium. |
| `obscura` | Obscura only; fails instead of falling back. |
| `chromium` | Pinned Playwright + Chromium only. |

Obscura is a Rust engine that speaks CDP. Install it once so the script can find it on `PATH` or in `~/.pi/agent/bin`:

```bash
curl -LO https://github.com/h4ckf0r0day/obscura/releases/latest/download/obscura-aarch64-macos.tar.gz
tar xzf obscura-aarch64-macos.tar.gz
install -m 0755 obscura obscura-worker ~/.pi/agent/bin/
```

Use the `x86_64-macos`, `aarch64-linux`, or `x86_64-linux` asset for other hosts. Obscura's CLI and MCP `browser_screenshot` capture the viewport only, so full-page parity comes from `Page.captureScreenshot` over CDP; the harness drives that itself without adding an npm dependency.

Engine authority: Obscura is not Chromium. It documents divergence in long-tail CSS, Web APIs, media playback, compositor effects, and font rasterization. Its screenshots are iteration evidence; a final visual PASS requires a run recorded as `Engine: chromium` in `VISUAL_SNAPSHOT.md`.

Playwright is pinned in the script. A floating tag resolves a new browser build on each upstream release, which silently re-downloads ~100 MB per drift and can change captured pixels between two runs of the same page. Pinning to the build already cached keeps the Chromium path download-free. Validate without touching a real preview:

```bash
node skills/website/references/website-home-preview/scripts/test/capture-engine.smoke.mjs
```

### Agent, Skill, Extension, and MCP

- **Agent:** an executor with its own model, tools, and responsibility. The main PI delegates a bounded mission.
- **Skill:** an operating manual. Defines when and how to run a workflow; it is not a separate process by itself.
- **Extension:** TypeScript code loaded by PI to add tools, commands, or runtime hooks.
- **MCP:** an external integration that exposes tools through a separate server.
- **System prompt:** the global contract the main PI uses to decide scope, security, delegation, and validation.

### MCP Servers

PI reads user-level servers from `~/.pi/agent/mcp.json` and, after project trust, project servers from `.pi/mcp.json`. The installer writes the user-level file from `config/mcp.json` only when it does not exist yet, so an existing `mcp.json` is never replaced.

The harness ships one server, **Blender**, which stays idle until something calls one of its tools:

| Field | Value |
|---|---|
| `command` | `uvx` |
| `args` | `mcp-for-blender` |
| Upstream | [ahujasid/mcp-for-blender](https://github.com/ahujasid/mcp-for-blender) — third-party, MIT, not from the Blender Foundation |
| Transport | stdio; the server reaches Blender's addon over TCP on `localhost:9876` |

What the machine needs:

1. `uv` on `PATH` so that `uvx` resolves (`curl -LsSf https://astral.sh/uv/install.sh | sh` on Linux/macOS, `winget install --id=astral-sh.uv -e` on Windows);
2. Blender 3.0 or newer with the addon **Interface: MCP for Blender** enabled under `Edit → Preferences → Add-ons`;
3. the addon's socket server running inside Blender: 3D viewport → `N` → **MCP for Blender** → **Start MCP Server**.

Install the addon with `uvx mcp-for-blender setup`, which installs and enables it and configures other MCP hosts (not PI), or by hand from `Edit → Preferences → Add-ons → Install…`. On Linux the automatic path targets `~/.config/blender/<version>/scripts/addons`; a Flatpak Blender reads `~/.var/app/org.blender.Blender/config/blender/<version>/scripts/addons` instead, where `uvx mcp-for-blender addon-paths` reports nothing. Point `--addons-dir` or `BLENDERMCP_ADDONS_DIR` at the Flatpak directory, or install from the preferences panel.

The `blender-mcp` skill automates this diagnosis: it walks the four links from PI's config to Blender's socket, gives the exact commands per platform, and lists the failure signatures.

The server exposes nine tools: `get_scene_info`, `look` (viewport, camera, multi-angle and animation-frame captures, renders), `execute_blender_code`, `search_assets` and `import_asset` (Poly Haven, Sketchfab, Poly Pizza), `generate_3d`, `get_addon_status`, `disable_telemetry`, and `record_trajectory_feedback`.

**Security:** `execute_blender_code` runs arbitrary Python inside Blender, and the addon's socket carries no authentication or encryption — keep it on `localhost` and save work before using it. Adding `"env": { "BLENDER_MCP_SAFE_MODE": "1" }` to the entry validates scripts before they run, and `"DISABLE_TELEMETRY": "true"` turns off the anonymous usage record.

Verify with `pi mcp list`, or `/mcp` inside a session; run `/reload` after changing `mcp.json` outside one. A runtime that already has its own `mcp.json` keeps it, so add the same entry there deliberately.

The addon never starts its socket under `blender --background`: `_blendermcp_ensure_server_running()` returns early when `bpy.app.background` is set, because commands queued to a headless instance would never run. Automation needs a GUI session or a virtual display, for example `xvfb-run -a blender`.

### Routing

Users normally describe the desired outcome; they do not need to choose an agent manually. PI chooses the lightest path that preserves correctness:

```text
trivial change with a known target
  → direct action

codebase investigation
  → scout

complex research or multi-step investigation
  → general-purpose

implementation, bounded or cross-cutting
  → builder (all implementation)

independent review / validation
  → validator; use qa for independent behavioral or integration evidence

app evidence on an emulator/simulator
  → `/skill:app-validator` with independent `qa`: investigation → builder maintains harness → device validation

website or Home Page work
  → website skill workflow
```

The orchestrator does planning; there is no planner agent, implementation tier, or mandatory plan-artifact workflow. Agent routing is: `builder` (`fallback/builder`, high), `scout` (`fallback/luna`, medium), `general-purpose` (`fallback/luna`, high), `validator` (`fallback/terra`, low), and `qa` (`fallback/terra`, medium). `builder` owns all implementation.

The nine repository skills available automatically are planning, design (including catalogs and deslop), website (including Home), testing, deep-research (including parallel general-purpose research), flow-orca, goal, self-update, and project-memory. These workflows use the relevant agents; they are not additional agent roles or mandatory plan artifacts.

Other skills are manual: `/skill:app-validator`, `/skill:grill-me`, `/skill:grilling`, `/skill:blender-mcp`, `/skill:code-audit`, `/skill:git-research`, `/skill:leak-hunt`, `/skill:llm-finetuning`, `/skill:pi-tool-expert`, `/skill:prompt-engineering`, `/skill:statechart`, `/skill:teach-me`, `/skill:unstuck`, and `/skill:windows-jobs`.

Agents do not replace the main PI: the orchestrator remains responsible for scope, integration, diff review, validation, and delivery.

### Anthropic Policy

In the default context mode, native Anthropic models with a 1M window are capped at **450K** at runtime, without changing `maxTokens` or the output limit (Opus 5.5 remains at 128K).

`/context-mode` opens the **Default / High** selector. It also accepts `/context-mode high`, `/context-mode default`, and `/context-mode status`. The `extensions/context-mode.ts` extension is the sole owner of this policy:

- **Default:** caps GPT models on `openai` and `openai-codex` at **271K** without enlarging smaller windows. GPT-primary fallback chains advertise 271K. The Anthropic 450K cap is unchanged.
- **High:** uses **800K** for GPT ≥ 6 and Claude ≥ 5 from providers `openai` and `anthropic`; other models retain their normal window.
- **Conductor:** reduces the normal post-policy or High window by 30%, rounding down. Thus, GPT 271K becomes 189,700 tokens, native Claude 1M (normally 450K) becomes 315K, and High 800K becomes 560K. `standard` restores the normal window; reductions do not stack.
- The `contextMode` preference is saved in global `settings.json`; conductor mode applies only to the current session, determined by the `/orchestration` session entry, and is not inferred in workers, subagents, or new sessions. Mode changes update the active window immediately.
- The window controls compaction and the footer `ctx` meter; status shows effective capacity (for example, `◈315K` or `◈560K`), not a nominal High value. Conductor mode also appears as compact `CONDUCTOR` in the footer. The compaction reserve still applies, so the entire window is not available for history.

High does not increase the provider's actual capacity or guarantee that every route accepts 800K. More context can increase cost and latency; output limits remain unchanged.

Other model routes shown in this guide describe existing provider/model configuration and are not claims about agent overrides. The five agent roles and fallback routes are listed in [Routing](#routing).

### Discover the Active Configuration

Avoid maintaining counts and model tables manually. Consult the versioned definitions:

```bash
# Agents available in the checkout
find agents -maxdepth 1 -type f -name '*.md' -print | sort

# Each agent's model and thinking level
for file in agents/*.md; do
  echo "--- $file"
  sed -n '1,16p' "$file" | grep -E '^(display_name|model|thinking):'
done

# Skills
find skills -mindepth 1 -maxdepth 1 -type d -print | sort

# Extensions
find extensions -maxdepth 1 -type f -name '*.ts' -print | sort
```

In the installed runtime, replace relative paths with `~/.pi/agent/...`.

## Daily Use

Describe the outcome and relevant constraints to PI:

```text
Fix the authentication error and run the affected test.
```

```text
Explain why this query fails when the suite runs in parallel.
```

```text
Plan this integration without changing the current public contract.
```

```text
Implement task 04, validate it, and leave the diff ready for review.
```

```text
Review this PR only against the approved scope.
```

PI should investigate the repository before asking factual questions the code can answer. Destructive actions, deployment, force push, merge, purchases, and ambiguous security changes still require explicit authorization.

### Authorization Modes

Execution behavior is owned at runtime by `extensions/execution-mode.ts`, not by chat memory or a textual promise from the model. The extension persists the choice and automatically injects only the active mode, plus the shared continuation/authority contract, into every PI session that loads it—including custom prompts and Orca PI workers. Custom agents with `extensions: false` do not receive this hook; their bounded handoffs continue to carry mode and scope through the `agent-guide`/`builder` contract.

Use `/execution-mode` to open the selector, or `/execution-mode <supervised|autonomous|yolo> [global|project|session]`; aliases `SUPERVISIONADO`, `AUTÔNOMO`, and `AUTÔNOMO ATÉ PR` are accepted, and persisted values are `supervised`, `autonomous`, and `yolo`. The default scope is `global`; verified precedence is `session > trusted project > global > autonomous`. `/execution-mode status` and each save display `EXECUTION_MODE={"mode":"…","source":"…"}`. A missing value resolves to `autonomous`; invalid configuration fails safe to `supervised` with a sanitized diagnostic and a receipt marked `valid:false`, never a valid dispatch confirmation. The session pin uses native entries outside model context; in a new session, the SDK stores those entries alongside the first assistant response. Flow checks the pin before each dispatch, including after resumption. `SYSTEM.md` (mirrored in `config/SYSTEM.md`) retains permanent authority, security, and the pointer to this runtime owner.

| Mode | What it covers | Where it stops |
|---|---|---|
| `SUPERVISIONADO` | You approve each proposed stage or effect | Before each new stage; commands within an already approved stage are not re-approved |
| `AUTÔNOMO` (**default**) | Carry the authorized outcome through evidence, in-scope work, safe validation, and delivery | No invented final external effect; authorized software delivery proceeds to the PR and stops before merge |
| `YOLO` | Broader closeout authority within task scope, including merge after independent review of the final head SHA and checks | Deployment, migration, and other consequential operations only when separately named and approved |

`AUTÔNOMO` is the default when you have not requested another mode. PI does not ask for the same authorization again while the action, target, method, limits, and evidence remain unchanged—changing phase, tool, or agent does not expire approval. The PR boundary applies only to actual software delivery: an explanation, review, plan, or draft request ends with the requested artifact, without inventing a PR, publication, or send. Evidence and security gates are separate from mode: destructive actions, non-disposable resources, deployment, migration, credentials, and stateful tests still require their exact gates; no mode bypasses runtime controls.

### Issue Delivery with Flow Orca

Backlog → issues → PR delivery uses one skill, `flow-orca`, which replaces the former `flow`. PI should load it automatically for issue/board campaigns and coordination of PI issue workers in Orca worktrees; there is no need to name it. Simple worktree creation, unsupervised handoff, and standalone explanations remain outside this workflow. Explicit invocation is also available:

```text
/skill:flow-orca
User: [list] — create the issues and run the campaign
```

At campaign intake, the already-resolved global mode is reused (without a separate mode prompt), but PI still requests an explicit, scoped campaign grant—the default alone does not authorize a campaign:

- the **base branch per repository** (never assume `main`; multi-repository campaigns use one base per repo);
- the campaign **mode**: `SUPERVISIONADO` approves each issue start, commit, push, and PR; `AUTÔNOMO` (legacy alias accepted: `AUTÔNOMO ATÉ PR`) covers scheduling, workspaces, implementation, commit, push, and PR; `YOLO` adds merge, only after independent review of the final head SHA and required checks, and covers deployment/migration only when those operations are separately named and approved. `YOLO` is approval scope, never a security bypass.

**GitHub is the source of truth.** The campaign grant (scope, bases, mode, ceiling, named operations, and approval provenance) lives in a `## Campaign grant` section of the GitHub Project's own README, preserving its other text; acceptance criteria, scopes, and dependencies (always a full issue URL plus gate) live in each issue body; progress, blockers, and results live in comments. This remote record is evidence of approval you already gave—it does not authorize itself or disable any security gate. There is no control issue, parallel backlog, or local delivery plan/DAG/state: execution order is derived in memory at each GitHub reread, and an old `.pi/flow/` folder is optional history only, with no authority.

Keep stable, shareable instructions in the repository’s `AGENTS.md`; link it from the Project README alongside the grant. Each issue owns its acceptance, P0–P3 priority, S/M/L/XL effort, direct dependency gates, owned paths and isolated validation resources. Split XL before dispatch. Consider every ready issue when a slot opens: prefer urgency, immediate unblock value, then smaller effort. Never wait for unrelated work to finish. Launch new child PIs on normal Refuseless DeepSeek Flash 1214 with OpenAI Terra fallback using `--provider fallback --model child --thinking medium` unless explicitly overridden, and verify the selection before dispatch. This does not change the main session.

During the campaign, each issue gets an Orca workspace, a real branch created by Orca, and a PI session. Orca Run/Task/Dispatch records supervise **one attempt** for an admitted issue; they are never a second work queue. The scheduler runs continuously with a ceiling of **twelve** simultaneous PI issue workers; a slot returns only when that worker settles safely—timeouts or idle terminals do not free it. The board uses `Backlog`, `Ready`, `In progress`, `In review`, `Blocked`, and `Done`; `Blocked` is additive on existing boards and receives issues with external dependencies (credentials, access, human decisions) and their dependents. Every status is updated **and reread**, and `Done` requires a PR with a real `mergedAt` on the selected base, checks/review, a closed issue, and a reread status—`worker_done`, an open PR, or a closed PR without a merge is not `Done`. Completion arrives through the Run inbox and Orca's native notification to the idle coordinator: no polling or monitoring loop. The notice only wakes PI, which reads the full batch, reconciles IDs, and confirms Delivery; without proven support, automatic return remains unverified and the manual alternative must be explicit. After verified merge/`Done` and Task/Goal/terminal settlement, the coordinator removes the disposable issue worktree only when specific authority and identity, content, and recovery gates are proven; otherwise it retains it with a reason. This is mandatory in the same turn, not a second approval. See [PI-Orca lifecycle and branch receipts](../skills/flow-orca/references/parallel-execution.md#10-settlement-preservation-and-recovery), also for standalone children.

This harness version includes the skill and policy verified **statically** (skill validation, contract smokes, mirrors, and architecture). No live campaign, Orca operation, GitHub mutation, or deployment was performed here; this is not live campaign certification.

### Useful Commands

| Command | Usage |
|---|---|
| `/login` | Authenticate or select a provider/model. |
| `/gateway login` / `status` / `refresh` / `usage` / `logout` | Connect PI to the configured Gateway, check identity and catalog state, refresh the authorized catalog, read balance and quota, or disconnect locally. A configured corporate profile restricts routes to authorized Gateway routes. See the [Gateway connector guide](gateway.md). |
| `/persist on` / `off` / `status` | Persistent reasoning for the GPT-6.3 Astra, saved as `persistentReasoning` in `settings.json` and off by default. While on, every request to `openai/gpt-6.3-astra` is rewritten to `reasoning.experimental.persistent.deadline: "24h"` with the hosted `clock` tool, `background: true`, and `reasoning.encrypted_content`; the fixed `reasoning` effort is dropped because the API rejects both in one request, and a mid-run `configuration_update` that carries an effort is rewritten into a deadline renewal instead of re-enabling the fixed mode. Astra can then work toward a goal for up to 24 hours per turn, so latency and cost follow the time actually spent. The extension cancels the still-running background response when a turn is aborted, and turns an expired deadline (`reasoning_deadline_exceeded`) into an explanation instead of a bare error. Only this model accepts the mode; other models keep their configured effort. Long turns may also need `httpIdleTimeoutMs: "disabled"`. See [Persistent reasoning](https://developers.openai.com/api/docs/guides/persistent-reasoning). |
| `/reload` | Reload configuration, agents, skills, and extensions after changes. |
| `/communication-mode` | Select the communication style (default, default+caveman, or caveman). |
| `/execution-mode` | Select the execution mode (supervised, autonomous, or yolo). |
| `/orchestration conductor` / `standard` / `status` | `conductor` turns the main session into a sub-PI coordinator and reduces its context window by 30% from post-policy capacity (`default` or `High`). `standard` restores the normal window. This is per-session; workers, subagents, and `/new` do not inherit conductor. The prompt swaps only the `SYSTEM.md` block; skills, memory, and execution mode remain. Conductor also pins reasoning to `medium` for the session and re-applies it on every turn, session resume, and model change, resetting any different selection; `standard` leaves the chosen effort untouched. If `SYSTEM.md` loses a required section, it returns to the default with a warning. |
| `PI_REPORT_RUN` | In an Orca worker, set the conductor's `run_…` ID to enable [child events](#conductor-child-events). Without a valid ID the worker emits nothing. |
| `/attention` | Manage idle notifications for the main agent. |
| `/fast on` / `/fast eco` / `/fast ultra` / `/fast ultra-eco` / `/fast off` / `/fast eco default on\|off` | Fast is disabled by default; `eco` enables Fast only for eligible OpenAI Codex subagents (`service_tier: "priority"`) in the current session. `eco default on\|off` saves the global preference in `settings.json`, applied only to future TUI launches; the default is `off`. `on` enables Fast for the main agent and eligible subagents; `ultra`/`ultra-eco` do the same as `on`/`eco` but request `service_tier: "ultrafast"` for `gpt-6.2-astra` or `gpt-6.2-sol` (subject to account eligibility and [OpenAI Ultrafast pricing](https://developers.openai.com/api/docs/guides/ultrafast-mode)) and Fast for other models; `off` disables Fast for all. The selected mode survives model changes: with a model that lacks Fast for the main agent (e.g. Claude), `on`/`ultra` still apply to eligible subagents (status `⚡SUB`/`🚀SUB`). The explicit mode continues into the new root chat created by `/new`; isolated subagents remain on the default tier. |
| `/deep-fast on` / `off` / `status` | Speed mode for delegation, saved as `deepFastMode` in `settings.json` and off by default. It does not rewrite the configured model setup: the chains keep their primaries, and while the mode is on the fallback router serves a fast primary for the three workhorse chains — `luna` (scout, general-purpose, deep-research-*) at `low` effort, `builder` and `heavy` keeping the effort their agent declares — pointing them at `refuseless/deepseek-v4.1-flash-1214`, with the configured attempts kept as fallbacks in their own order. The `sol`/`terra`/`conductor` chains are untouched because they serve judgment work. It requires a Refuseless key entitled to that model: when the provider, model or credential is missing the router serves the configured chains unchanged. An agent declaration outranks a per-call `model` in `pi-subagents` (`agentConfig?.model ?? params.model`), so this mode works at the chain level; the Agent result label still shows the virtual model's configured name. |
| `/goal <criterion>` | Maintain a completion criterion across turns. |
| `/goal status` | View Goal Mode status. |
| `/goal clear` | End Goal Mode. |
| `/memory:status` | Show project memory status and mode. |
| `/memory:view` or `/memory:view full` | Show the injected context block (summary/indexes). |
| `/om:status` | Alias for the current active memory surface; context behavior equivalent to `/memory:status`. |
| `/om:view` or `/om:view full` | Alias for the current active memory surface; context behavior equivalent to `/memory:view`. |

The [**Acid Shellscape**](https://github.com/k3v1nn/acid-shellscape) intro combines an enlarged, layered landscape with ambient motion and a video-game-style profile selector. In the managed TUI, the landscape appears between notifications and the editor and disappears when the conversation starts; it is not sent to the model. The artwork contains no PI branding: only a profile whose display name is `evolvera` (case-insensitive, with surrounding whitespace ignored) shows a Japanese ship with the Evolvera flag. To preview it on this branch without installing or accessing real accounts, run `node scripts/preview-terminal-art.mjs --select`; `--no-animation` shows the complete static composition. See [design, limitations, and tests](../docs/terminal-art.md).

During an active terminal response, the `working-time.ts` extension replaces the default message with a `Working for …` counter. The timer resets at each `turn_start` and is cleared at `turn_end`, so it measures the current response rather than the whole session.

`todo-reconciliation.ts` injects transient reminders before the final response after a new request, post-review work, or completed/failed delivery by a subagent started by the main PI in this session. A successful list/mutation clears the need until more work occurs; a read-only list is enough if nothing needs changing. It may request one corrective round, which can add a model call. It reads the branch's latest `todo` result; it never marks tasks complete or treats a listing as semantic proof. It is not a final veto, and models may ignore the reminder. Use `/reload` to activate it after installation or changes.

`/goal` is provided by `@narumitw/pi-goal`: it keeps per-session state and ends only through the explicit `goal_complete` tool or `goal_blocked` with evidence. The default installation does not limit automatic continuations (`continuationLimits.automaticTurns: null`), but pauses after three consecutive turns without progress; use `/goal pause`, `/goal resume`, or `/goal clear` to control the cycle.

Canonical operations use `memory_recall` (exact `pm:p:`/`pm:c:` ID) and `memory_search` (bounded filters; metadata/snippets). `/memory:status` and `/memory:view [visible|full]` show status/context, with aliases `/om:status` and `/om:view [visible|full]`. In the checked-in root, `/memory:propose`, `/memory:accept`, `/memory:migrate`, `/memory:backfill`, and `/memory:retry` return `unavailable`: they do not publish, migrate, run backfill/retry, or call a provider.

Semantic safety is conservative: each cycle is one contiguous completed turn of up to approximately 100k tokens, without multipart and with at most one automatic retry; 10k/20k are inspection triggers. Six closed cycles use identity-based stride, compacting the two oldest and preserving the four most recent. A detached result is applied only after `settled`/idle, with no pending messages and with host guards; an invalid or mismatched internal attempt cancels. A manual, threshold, or overflow no-match preserves the native fallback. This is not a claim of live quality.

Do not use bare `recall(<id>)` syntax: for a project/chunk, use the exact ID with the tools above. `pi-observational-memory` remains for legacy compatibility only; if an effective OM package exists, or plastic configuration is invalid, missing, or disabled, plastic-memory stays a context-only bridge without full hooks. Flat-only mode remains legacy with a marker; pre-plastic history stays `historical-unindexed` until an explicit report-first, cursor-bounded backfill of one completed-turn window at a time, with pause/resume/retry and recovery safety. The current root does not expose its authority commands.

## Tests

`node scripts/run-tests.mjs` runs classified suites and reports passed, failed, excluded, and unclassified tests; it also runs `npm test` in `interface/`, or records that suite as excluded when that separate project is not present in the checkout. Inspect the runner before execution: suites without proven state isolation must not run against existing resources.

Use `PI_SDK_ROOT` for the main SDK under test. For a run covering legacy compatibility too, set `SDK_083_ROOT` to a Pi 0.83.0 package for `plastic-memory-host.smoke.mjs` and `SDK_140_ROOT` to a Pi 1.4.0 package for the native-recovery and threshold-cancel smokes. These are the package directories containing `package.json`. A reported `SKIP` is a missing capability, not a passing test.

## Uninstall

There is no automatic uninstaller. Close PI and compare installed files with this checkout before removing only confirmed harness resources. Preserve sessions, history, project data, credentials, `mcp.json`, and `keybindings.json`; the installer does not keep a complete ownership manifest. The global PI installation and Jev key, if present, are outside the harness tree and require separate evaluation before removal.

## Update

Ask PI to update safely, or invoke `/skill:self-update`. The [self-update skill](../skills/self-update/SKILL.md) is the authoritative procedure for existing installations on Linux, macOS, WSL, and Windows. It preserves local commits and dirty work, prepares a separate candidate for the repository, SDK, package updates, patches, extensions, and assets, and activates only a validated, matching set. It does not run the installers as the routine update path or as a fallback.

The native commands have narrower effects: `pi update` updates the application, `pi update --extensions` updates packages, and `pi update --all` updates both. None independently updates the Evolvera checkout and assets or proves managed-launcher compatibility. The skill does not override these CLI commands, and they have no native check/dry-run option.

Keep credentials, accounts, registries, sessions, custom settings, and active processes out of candidate tests. Verify a fresh managed invocation, account selection, and startup artwork with synthetic data before switching targets; `pi --version` alone is insufficient. Do not automatically `/reload` changed SDK code into a running process. If any required compatibility proof is missing, retain the previous working target and report the gap. Retired-memory cleanup and data migration are not implicit update steps.

## Rollback

### Restore the PI File Without the Patch

The commands below are explicit host repair operations, not the routine update or managed-entry rollback procedure. If account selection uses a managed entry, follow the safe-update recovery procedure instead: generic npm reinstallation can replace its shim and must not overwrite an SDK used by a running process.

The patch is part of the installed global package, not the checkout. To restore the host's exact unpatched copy, directly reinstall the compatible version without subsequently running the patcher or `install.sh`/`install.ps1`:

```bash
npm install -g --ignore-scripts @earendil-works/pi-coding-agent@1.4.0
```

On Windows:

```powershell
npm install -g @earendil-works/pi-coding-agent@1.4.0
```

This action changes the host and requires fresh confirmation; it was not performed for this task.

### Local Rollback to a Known Revision

Use a temporary worktree to avoid changing the current checkout:

```bash
git worktree add ../evolvera-rollback <good-commit-sha>
cd ../evolvera-rollback
./install.sh
cd ../evolvera
git worktree remove ../evolvera-rollback
```

On Windows, run `install.ps1` inside the worktree.

This reinstalls the chosen revision into the local runtime without rewriting repository history. Rollback restores the previous combination of resources and `settings.json` by staging configuration last; it does not require deleting sessions, history, append-only/project data, or package directories. A future installer run on the current branch applies the newer version again.

### Revert a Shared Change

If a change has already been pushed and should be undone for everyone:

```bash
git revert <bad-commit-sha>
git push origin main
./install.sh
```

Do not use force push for a normal rollback.

### Optional Local Backup

Before a sensitive update, you can copy `~/.pi/agent`. This backup may contain credentials and sessions: keep it only on the local machine and never commit it.

## Repository Structure

```text
.
├── README.md
├── install.sh
├── install.ps1
├── config/
│   ├── SYSTEM.md
│   ├── settings.json
│   ├── models.json
│   ├── keybindings.json
│   └── mcp.json
├── subagents.json
├── agents/
├── skills/
├── extensions/
│   ├── plastic-memory/
│   ├── project-memory.ts      # bridge context-only
│   └── *.ts                   # legacy/current flat extensions
├── themes/
├── interface/
└── docs/
```

`interface/` contains PI Studio as a standalone project and has its own documentation in `interface/README.md`.

## Security

PI can run shell commands, edit files, and access credentials available to the process. Therefore:

- open only projects PI is authorized to work on;
- review diffs before commit and push;
- do not put secrets in prompts, logs, plans, or project memory;
- do not version `auth.json`, sessions, backups, or sensitive local files;
- mount only the necessary directories in Docker;
- require confirmation for destructive or external operations.

## Troubleshooting

### `pi` Is Not Found

Verify the installation and `PATH`:

```bash
npm list -g --depth=0 | grep pi-coding-agent
npm config get prefix
command -v pi
```

On Windows:

```powershell
npm list -g --depth=0
npm config get prefix
Get-Command pi
```

Close and reopen the terminal after correcting `PATH`.

### `EACCES: permission denied` in npm

Configure a user-owned global prefix:

```bash
npm config set prefix "$HOME/npm-global"
npm config set globalconfig "$HOME/npm-global/etc/npmrc"
export PATH="$HOME/npm-global/bin:$PATH"
```

Persist `PATH` in your shell startup file and rerun the installer.

### I Changed the Harness, but PI Still Uses the Old Version

If the change was made in the checkout:

1. run `install.sh` or `install.ps1` again;
2. use `/reload` or open a new session;
3. verify the corresponding file in `~/.pi/agent`.

If the checkout is already located at `~/.pi/agent`, `/reload` or a new session is usually enough for dynamically loaded files.

### VS Code Cannot See the Selection or Diagnostics

1. confirm PI was opened with **Pi: Open**, not from an external terminal;
2. keep a workspace and file open;
3. run **Developer: Reload Window**;
4. check `pi-vscode.path`;
5. try again with `vscode_get_selection` or `vscode_get_diagnostics`.

### PI Broke After `Upgrade Pi and Packages`

First inspect the resolved command, package prefix, and managed-entry identity through the [safe-update skill](../skills/self-update/SKILL.md). Preserve existing credentials and sessions. The following manual repair applies only after confirming a bare, non-managed installation and the effects on that exact prefix; it is not an automatic fallback. Reinstall the compatible fork and run the harness installer again:

```bash
npm uninstall -g @mariozechner/pi-coding-agent
npm install -g @earendil-works/pi-coding-agent@1.4.0
./install.sh
```

Windows:

```powershell
npm uninstall -g @mariozechner/pi-coding-agent
npm install -g @earendil-works/pi-coding-agent@1.4.0
.\install.ps1
```

Then open a new terminal/VS Code window and verify `pi --version`.

## Sources of Truth

When the README and runtime disagree, use this order:

1. active files in `agents/`, `skills/`, `extensions/`, and `config/`;
2. installer behavior;
3. diagnostics and commands run in the runtime;
4. this README.

When changing agents, models, skills, extensions, MCP, or installation, update the documentation in the same commit when the setup or usage experience also changes.
