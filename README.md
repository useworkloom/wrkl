<div align="center">

# `wrkl`

**Run Claude Code, Codex, Cursor, and Antigravity in parallel without breaking main.**

Local MCP workspace, separate non-author code review, shared memory across `/compact`, zero-token `tmux` wakeups, and an auto-rollback merge queue.

[![Website](https://img.shields.io/badge/site-wrkl.dev-4450BE?style=flat-square)](https://wrkl.dev)
[![Docs](https://img.shields.io/badge/docs-wrkl.dev%2Fdocs-131829?style=flat-square)](https://wrkl.dev/docs)
[![CI](https://img.shields.io/github/actions/workflow/status/useworkloom/wrkl/ci.yml?style=flat-square&label=CI)](https://github.com/useworkloom/wrkl/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-5AD696?style=flat-square)](LICENSE)
[![Node 22+](https://img.shields.io/badge/node-22%2B-131829?style=flat-square)](package.json)
[![Zero Dependencies](https://img.shields.io/badge/runtime%20deps-0-5AD696?style=flat-square)](package.json)

<br />

<a href="https://wrkl.dev/assets/wrkl-demo.mp4">
  <img src="site/assets/og.png" alt="wrkl: Parallel Agents. One Green Main. Click to watch the 20-second demo." width="860" />
</a>

<sub>▶ <a href="https://wrkl.dev/assets/wrkl-demo.mp4"><strong>Watch the 20-second demo (MP4)</strong></a> · <a href="https://wrkl.dev"><strong>Interactive merge queue at wrkl.dev</strong></a> · Built by <a href="https://useworkloom.com"><strong>Workloom</strong></a></sub>

</div>

---

## Try It in 5 Seconds (Zero API Keys)

```bash
npx github:useworkloom/wrkl demo
```

Opens the local workspace at **`http://127.0.0.1:4310`** with seeded parallel agents, live logs, before/after visual diffs, shared To-Dos, and `/mcp`.

### Initialize in Any Git Repo & Connect Your Agent

```bash
npx github:useworkloom/wrkl init   # Auto-detects TS, Rust, Go, Python, Java, Swift, Ruby
npx github:useworkloom/wrkl up     # Starts local Studio + HTTP MCP (/mcp) + Merge Queue
```

**Claude Code** (HTTP or standalone stdio — both share the same local `.wrkl/data/mcp` store):
```bash
claude mcp add --transport http wrkl http://127.0.0.1:4310/mcp
# Or standalone stdio (no background server needed):
claude mcp add wrkl -- npx -y github:useworkloom/wrkl mcp --dir .
```

**Cursor / Antigravity / OpenCode** (`.cursor/mcp.json`):
```json
{
  "mcpServers": {
    "wrkl": { "url": "http://127.0.0.1:4310/mcp" }
  }
}
```

**Windsurf** (`~/.codeium/windsurf/mcp_config.json`):
```json
{
  "mcpServers": {
    "wrkl": { "serverUrl": "http://127.0.0.1:4310/mcp" }
  }
}
```
Stdio alternative: `{ "wrkl": { "command": "npx", "args": ["-y", "github:useworkloom/wrkl", "mcp", "--dir", "."] } }` inside `mcpServers`.

**Zed** (`settings.json`):
```json
{
  "context_servers": {
    "wrkl": { "url": "http://127.0.0.1:4310/mcp" }
  }
}
```
Stdio alternative: `{ "wrkl": { "command": { "path": "npx", "args": ["-y", "github:useworkloom/wrkl", "mcp", "--dir", "."] } } }` inside `context_servers`.

**Codex CLI** (`~/.codex/config.toml`):
```toml
[mcp_servers.wrkl]
url = "http://127.0.0.1:4310/mcp"
```

---

## Why `wrkl` Exists

Coding agents are great on one task and messy on five. Run them on a real codebase for a week and the same four problems show up every time:

| Problem you hit today | How `wrkl` fixes it |
| :--- | :--- |
| **Agents cut corners and grade their own work** | Scans every diff for `.skip`, `.only`, `@ts-ignore`, or out-of-scope edits, then requires a **separate non-author agent** to review before anything merges. |
| **Long chats get expensive and unfocused** | Gives each agent a small, scoped context pack (~250 tokens of locked decisions, known gotchas, and active priorities) instead of dumping whole histories. |
| **Auto-compact wipes out your decisions** | Saves decisions, pitfalls, and open To-Dos in `.wrkl/registry/` outside the chat so every fresh session starts informed — while private notes stay 100% invisible to AI. |
| **Parallel branches collide and break `main`** | Isolates each agent in its own git worktree, serializes `git merge --no-ff` one change at a time, runs your real test suite, and auto-rolls back to `preMergeSha` on red. |

---

## How `wrkl` Compares

| Capability | `wrkl` v1.0 | Single Agent / Sub-Agents | Python Agent Frameworks | Cloud Coding SaaS |
| :--- | :---: | :---: | :---: | :---: |
| Works with Claude Code, Codex, Cursor & Antigravity | **Yes** | Single vendor | Custom glue | Locked UI |
| Blocks `.skip` / `@ts-ignore` + enforces separate reviewer | **Yes** | Self-review | DIY | Partial |
| Serialized `--no-ff` merge queue + auto-rollback on red | **Yes** | No | No | Cloud only |
| Zero-token `tmux` wakeups (lead sleeps while workers run) | **Yes** | Polls & burns tokens | Polls | N/A |
| Runs 100% locally on loopback · Zero runtime deps · MIT | **Yes** | Partial | Heavy deps | No |

---

## The 3-Step Workflow + Zero-Token Wakeups

1. **Audit the repo before editing** — Run a read-only codebase audit (`wl_consult_start`) so your plan is grounded in real files before a single line changes.
2. **Preview UI before coding** — Generate clickable local mockups (`wl_artifact_upsert`), review across 2–3 passes, and lock the approved layout.
3. **Build in parallel, merge one by one** — Split work into non-overlapping tasks (`wl_story_create`). Workers code in isolated worktrees, another agent reviews every diff, and the merge queue integrates green commits onto `wrkl/integration`.

**Stop paying your lead agent to poll in a loop:**
```bash
export WL_CTO_TMUX_TARGET="wrkl-lead:0.0"
npx github:useworkloom/wrkl up
# Lead sleeps at 0 tokens; wakes up only on SPRINT_READY, WAVE_COMPLETE, or escalations
```

Read the complete handbook at **[wrkl.dev/docs](https://wrkl.dev/docs)** (full MCP tool reference, model routing, VM cgroup/cache pro tips, browser capture extension, and security model).

---

## Real Production Benchmark (An Unfiltered 11-Day Slice)

`wrkl` took **months of research, trial-and-error, and five internal iterations** to reach v1.0. Rather than cherry-picking a 24/7 sprint, here is an ordinary, unfiltered 11-day window measured directly from git history and virtual-key proxy logs (some heavy workdays, some quiet days away from the keyboard — lockfiles & generated files excluded):

- **332 merged PRs** (`374/374` tasks closed across 82 stories, peaking at **56 merged PRs/day**)
- **109 active agent coding hours** with only **~20–24 hours of human involvement** (`144.2` agent-hours · **3.0 merged PRs/active hour**)
- **225,285 pure-code lines added** (**+179,534 prod + 45,751 tests** across 644 test files)
- **16.0m P50 build**, **3.9m P50 non-author review**, **2.7m P50 merge queue**, **97.4% prompt cache hit rate** across 8,505 proxied requests
- **Model cost routing:** `$6.12 / PR` measured on a flagship-heavy mix (`GPT-6.3 Astra` / `Claude Opus 5.5` / `Gemini 4 Neon`), **`~$2.40 / PR`** routing builders to `GPT-6.2 Sol` / `Claude Sonnet 5.5` / `Gemini 4 Helium`, and **`~$0.65 / PR`** using `DeepSeek v4.1 Flash` / `Kimi K3.1 Pro` behind hard daily USD caps.

---

## Local Workspace Preview & Navigation (`http://127.0.0.1:4310`)

Once `wrkl up` (or `wrkl demo`) starts, Studio opens locally with zero accounts and instant 0ms switching across 1 to 100+ repos:

- **Overview** — Active delivery wave progress, P50 build/review latency, daily spend vs cap, and Project Health Pulses.
- **Agents & Queue** — Live running agents, inline streaming task logs, Before/After visual diffs (draggable slider + full-screen lightbox), Team Inbox, and Merge Queue controls.
- **Lead Terminal** — Embedded WebSocket PTY (`xterm.js`, zero CDN) attached to your persisted `tmux` session with tablet quick-keys (`Esc`, `Tab`, `Ctrl+C`, `/compact`).
- **To-Dos & Notes** — Inbox, Now, Later, and Private Notes (top 10 Now items auto-inject across `/compact`; linked tasks auto-close on merge; Private Notes stay invisible to AI).
- **Deep Audits & Artboards** — Read-only codebase audits in the Docs/PDF viewer + interactive multi-screen UI Artboards to review before coding.
- **Captures & QA / System & Budgets** — Browser bug pins and 90s replays from `wrkl Capture`, Watchdog recovery logs, hard daily USD caps, and live module toggles.

### Project Overview · Live Progress, Speed & Daily Spend
![wrkl Workspace Overview](docs/assets/studio-overview.png)

### Shared To-Dos & Zero-Trust Private Notes
![wrkl Shared To-Dos and Private Notes](docs/assets/studio-todos.png)

### Usage, Watchdog Recovery & Hard Daily Budget Caps
![wrkl System Telemetry and Budget Caps](docs/assets/studio-system.png)

*(Access privately from your tablet or phone with `npx github:useworkloom/wrkl share` over Tailscale Serve or Cloudflare Tunnel.)*

---

## Chrome & Firefox Capture Extension (`wrkl Capture`)

Pin broken UI elements (even inside hover states), capture 90-second rolling DOM replays + redacted console/HAR/GraphQL/WebSocket telemetry, and record AI-narrated multi-step walkthroughs — connected directly to your local `wrkl` Studio and MCP agents.

**Download ready-to-load `.zip` (until Chrome Web Store review completes):**
- **Chrome / Edge / Brave:** [`wrkl-capture-chrome-v1.0.0.zip`](https://github.com/useworkloom/wrkl/releases/download/v1.0.0/wrkl-capture-chrome-v1.0.0.zip)
- **Firefox:** [`wrkl-capture-firefox-v1.0.0.zip`](https://github.com/useworkloom/wrkl/releases/download/v1.0.0/wrkl-capture-firefox-v1.0.0.zip)
- *(Or download directly from running Studio → **System → Integrations**.)*

**Install unpacked in 30 seconds:** unzip → open `chrome://extensions` → enable **Developer mode** → **Load unpacked** → point the extension popup at `http://127.0.0.1:4310` → press **`Alt+Shift+B`** to pin any element or **`Alt+Shift+W`** for a narrated walkthrough. See [wrkl-extension/README.md](wrkl-extension/README.md) and [wrkl.dev/docs#extension](https://wrkl.dev/docs#extension).

---

## Contributing & Verification

We have beginner-friendly **[good first issues](https://github.com/useworkloom/wrkl/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22)** (Elixir auto-detect, Windsurf/Zed snippets, Slack/Discord webhooks, Ollama cost presets, Windows Watchdog) and **[GitHub Discussions](https://github.com/useworkloom/wrkl/discussions)** open.

```bash
npm run verify
```
Runs `scripts/public-audit.sh` + the full Node 22 integration test suite (`node --test`).

---

## Star History

<a href="https://www.star-history.com/#useworkloom/wrkl&Date">
  <img src="https://api.star-history.com/svg?repos=useworkloom/wrkl&type=Date" alt="Star History Chart for useworkloom/wrkl" width="760" />
</a>
