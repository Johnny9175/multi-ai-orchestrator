# Multi-AI Orchestrator — AI Control Plane

A local-only daemon that runs coding tasks on your own projects through a multi-agent pipeline, using the **Claude Code CLI** and the **Google Antigravity CLI (`agy`)** you are already logged into. You control it from a web dashboard on `127.0.0.1` or from Telegram.

```
DECOMPOSE → PLAN → CODE → TEST → SMOKE ⇄ DEBUG → REVIEW ⇄ DECIDE → DONE
```

## Features

- **Hybrid routing.** Claude handles orchestrator, coder and debugger. AGY handles planner and reviewer. You can set the provider, model and effort per role in the **Models** tab, and add custom specialist roles that you can export and import as JSON.
- **Automatic fallback between Claude and AGY only.** When one provider hits its quota or fails, the role switches to the other. Gemini Direct is never used as an automatic fallback; it only runs for roles you assign to it yourself.
- **Quota sleep and resume.** When both providers are out of quota, the run parks as `sleeping_quota` and wakes at the real reset time read from the provider's message. On wake it resumes from the saved spec and plan instead of starting over.
- **Clear failure reasons.** A failed run lists every provider it tried, in order, with secrets redacted.
- **Isolation.** Each run happens in its own git worktree (`data/worktrees/<runId>`). Every run produces a `.patch`, and a failed or rejected run is rolled back automatically.
- **Smart Gate.** Commands are gated by an allowlist. There are three autopilot modes, `guarded`, `trusted` and `overnight`, and a per-workspace "always allow" list.
- **Guardrails.** Optional limits on tokens per run and runs per day, a Hybrid fallback alert, and a provider credential self-check.
- **Telegram remote control.** Includes `/task` with an inline mode picker, `/goal` (epic broken into sequential subtasks), diff, merge and rollback buttons, reply-to-iterate, a morning digest, and plain AI chat.
- **Schedules and inbox.** Background schedules, plus an `AI_TASKS.md` inbox per workspace.
- **Dashboard.** Light/dark theme and a VI | EN language switch.

## Requirements

- Windows 10/11 (the launcher scripts are PowerShell/VBS; the daemon itself is plain Node).
- Node.js **22 or newer** (uses the built-in `node:sqlite`).
- Git.
- [Claude Code CLI](https://docs.claude.com/en/docs/claude-code) logged in (`claude`).
- Google Antigravity CLI logged in (`agy`). Optional if you only use the `claude` preset.
- Optional: a Gemini API key from Google AI Studio (starts with `AIza`), only if you assign roles to Gemini Direct.
- Optional: a Telegram bot token from [@BotFather](https://t.me/BotFather).

## Installation

```powershell
git clone https://github.com/Johnny9175/multi-ai-orchestrator.git
cd multi-ai-orchestrator
npm install
copy .env.example .env
```

Edit `.env`. At minimum set:

| Variable | Meaning |
|---|---|
| `WORKSPACE_ROOT` | Folder that contains the projects the orchestrator may work on |
| `UI_TOKEN` | Dashboard password, at least 32 characters. Generate one with `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` |
| `DEFAULT_PRESET` | `hybrid` (default), `claude` or `agy` |
| `DEFAULT_AUTOPILOT_MODE` | `guarded`, `trusted` or `overnight` |

Every option is documented in `.env.example`. **Never commit `.env`.**

Build the dashboard:

```powershell
node node_modules/vite/bin/vite.js build
```

## Running

**Option 1 — manual**

```powershell
npm start
```

Then open `http://127.0.0.1:8787` and sign in with your `UI_TOKEN`.

**Option 2 — Windows launchers**

```powershell
# Desktop shortcut "AI Control Plane" (1-click silent start + dashboard)
powershell -ExecutionPolicy Bypass -File scripts\Install-Shortcuts.ps1
# Also start on boot and install a watchdog:
powershell -ExecutionPolicy Bypass -File scripts\Install-Shortcuts.ps1 -EnableStartupOnBoot -InstallWatchdog

# Restart the daemon after updating the code
powershell -ExecutionPolicy Bypass -File scripts\launch-daemon.ps1 -Restart

# Stop
scripts\Stop-Orchestrator.cmd
```

**Option 3 — one-off from the command line**

```powershell
node src/index.js --workspace C:\path\to\project --preset hybrid --branch "Add input validation to the signup form"
```

## Usage

### Dashboard

1. **Workspaces:** add the projects you want the orchestrator to work on. They must be inside `WORKSPACE_ROOT`.
2. **Giao Task Mới / New Task:** pick a workspace, describe the task, and choose a preset, autopilot mode and thinking level. Then watch each stage live.
3. **Approvals:** in `guarded` mode, commands outside the allowlist wait for your approval.
4. **Models:** set the provider, model and effort per role, and manage custom roles.
5. **Schedules:** recurring background tasks.
6. **Telegram:** paste the bot token, then pair your chat with `/pair <code>`.

### Telegram

| Command | What it does |
|---|---|
| `/task <project> \| <task>` | Queue a task. An inline picker lets you choose the autopilot mode and preset; typed flags skip the picker |
| `/goal <project> \| <objective>` | Split a big goal into 2–6 sequential subtasks on one branch |
| `/status`, `/quota`, `/digest` | System status, Claude/AGY quota, 24-hour summary |
| `/workspaces` | List workspaces |
| `/cancel [id]` | Cancel a run |
| `/chat`, `/new` | Plain AI chat (no tools, no file access); reset the chat context |
| `/menu`, `/help`, `/id` | Quick menu, help, show your chat ID |

When a run finishes, its result card has **Xem Diff**, **Merge vào main** and **Rollback nhánh** buttons. Replying to a result message queues a follow-up task on the same branch.

### Inbox file

Put an `AI_TASKS.md` file in a workspace with checkbox items. You can add inline modifiers such as `[--branch --overnight]`. The orchestrator picks up unchecked items and ticks them off when they are done.

## Security

- The server binds to `127.0.0.1` only, and every API call needs `UI_TOKEN`.
- `.env`, `data/` (the SQLite DB and worktrees) and `logs/` are git-ignored. Never share them.
- Provider errors and logs are redacted, so API keys, OAuth tokens and `Bearer` headers are masked.
- Telegram control works only from paired, allow-listed chat IDs.

## Development

```powershell
npm test                                  # node --test test/control-plane.test.js
node node_modules/vite/bin/vite.js build  # build the dashboard
npm run dev:web                           # Vite dev server for the UI
```

## Donate

If this project saves you time, you can support its development:

[![Donate with PayPal](https://img.shields.io/badge/Donate-PayPal-00457C?logo=paypal&logoColor=white)](https://paypal.me/johnnguyen75)

**PayPal:** https://paypal.me/johnnguyen75

Thank you!
