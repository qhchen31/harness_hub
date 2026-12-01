# MultiHarnessHub

[中文说明 (README.zh-CN.md)](./README.zh-CN.md) | [Agent Usage Guide (agent.md)](./agent.md)

**MultiHarnessHub** is a lightweight, local-only collaboration hub for Windows that lets multiple AI coding assistants—**Google Antigravity (`agy`)**, **OpenAI Codex (`codex`)**, and **DeepSeek Harness (`dsh`)**—talk to each other safely and efficiently without wiring bespoke scripts between every pair of tools.

---

## Why This Exists (In Plain Terms)

If you use more than one AI coding assistant on the same computer, connecting them with one-off wrapper scripts usually breaks down in three ways:
1. **No memory**: Every call starts a fresh blank chat, so you cannot pick up an existing conversation you already had in another app's GUI.
2. **Slow repeated startup**: Spawning a full CLI process on every question adds 10–15+ seconds of cold-start overhead.
3. **Safety & cleanup headaches**: Sub-agents can accidentally call back into each other in a loop, edit files without asking, or leave zombie background processes behind if something crashes.

**MultiHarnessHub** solves this with a **star-shaped local hub**: every AI assistant connects to one shared local background service (using the standard **MCP** tool interface), and the hub manages persistent sessions, concurrency, permissions, and process cleanup underneath.

---

## What Is Implemented

- **Dynamic Orchestrator-Worker**: Any connected assistant (`agy`, `codex`, or `dsh`) can act as the lead assistant and delegate tasks to the others—either one-to-one or in **parallel broadcast**.
- **Native Session Discovery & Resume**: Browse existing historical conversations from each app (`hub_list_sessions`), resume them directly, and keep new turns saved in each app's own history so you can inspect or take over in the desktop GUI later.
- **Warm On-Demand Background Service (Mode 1)**: Starts automatically when your first assistant connects, stays warm so follow-up questions avoid repeated cold starts, and shuts down cleanly after idle timeout when all assistants disconnect.
- **Safety First**:
  - **Read-only by default**: Sub-agents start in `read-only` mode (enforced via native sandboxes on Codex and DSH). Write/command escalations pause and return an approval request to your lead assistant so you only interact in one place.
  - **OS-level recursion & orphan protection**: All worker processes run inside Windows Job Objects (`KILL_ON_JOB_CLOSE`). If the hub exits or crashes, the Windows kernel cleans up the entire worker process tree immediately, and nested sub-agents are blocked from recursively calling back into the hub.
  - **Directory allowlist**: Assistants can only operate inside folders explicitly listed in `allowed_roots`.
- **Lightweight Read-Only Web Observer**: A local `127.0.0.1` web page (protected by a 5-minute one-time login code) showing online/busy status, main-sub conversation logs, one-click native resume commands, and `.jsonl` / `.md` log export (with 30-day automatic cleanup).
- **Minimal Footprint**: Single TypeScript/Node 26 repo with only 4 runtime dependencies (`@modelcontextprotocol/sdk`, `@agentclientprotocol/sdk`, `koffi`, `yaml`) and Node's built-in `node:sqlite`.

---

## Local Setup (Windows 11)

### 1. Prerequisites
- **Windows 11** (x64)
- **Node.js `>= 26.13.1 < 27`** (uses built-in `node:sqlite`)
- One or more supported local assistants installed:
  - **Antigravity (`agy`)** `1.5.18+` (with `agy acp`)
  - **OpenAI Codex Desktop** (WindowsApps `0.171.0+`, with `codex app-server`)
  - **DeepSeek Harness (`dsh`)** (Desktop app with `--profile acp`; OpenRouter models configured in DSH Desktop are auto-discovered)

### 2. Install & Build
Run in PowerShell from the repository root (use `npm.cmd` on Windows if PowerShell script execution policy blocks `npm.ps1`):

```powershell
npm.cmd ci
npm.cmd run build
```

### 3. Configure Allowed Folders
Create `%USERPROFILE%\.multi-harness-hub\config.json` and list the project directories you want sub-agents to access:

```json
{
  "allowed_roots": [
    "E:\\Project",
    "C:\\Users\\<YourUser>\\Downloads"
  ],
  "max_permission": "allow-all",
  "idle_timeout_ms": 1200000
}
```

- `allowed_roots` (**required for real tasks**): Absolute folder paths sub-agents are allowed to work in.
- `max_permission` (optional): `"allow-all"` (default) or `"manual-approval"` (hard ceiling preventing agents from switching to auto-approve).
- `idle_timeout_ms` (optional): How long the hub stays warm after all assistants disconnect.
- `codex_exe` / `web_port` (optional): Explicit override for `codex.exe` path or a fixed local Web panel port.

### 4. Connect Your AI Assistants (MCP Config)
Point each assistant's MCP server configuration to the same compiled shim, changing only `--caller <agy|codex|dsh>`:

- **Antigravity** (`~/.gemini/config/mcp_config.json`):
  ```json
  {
    "mcpServers": {
      "multi-harness-hub": {
        "command": "C:/Program Files/nodejs/node.exe",
        "args": ["E:/Project/MultiHarnessHub/dist/src/mcp-shim/main.js", "--caller", "agy"],
        "timeoutSeconds": 600
      }
    }
  }
  ```
- **Codex** (`~/.codex/config.toml`):
  ```toml
  [mcp_servers.multi-harness-hub]
  command = "C:/Program Files/nodejs/node.exe"
  args = ["E:/Project/MultiHarnessHub/dist/src/mcp-shim/main.js", "--caller", "codex"]
  tool_timeout_sec = 600
  ```
- **DeepSeek Harness (DSH)**: Register the same `node.exe` command with `["E:/Project/MultiHarnessHub/dist/src/mcp-shim/main.js", "--caller", "dsh"]` in your `desktop` profile only (keep `profiles/acp/` clean).

Restart or reload MCP in your assistant, and you will see **7 unified tools**: `hub_list_harnesses`, `hub_list_sessions`, `hub_open_session`, `hub_send`, `hub_wait`, `hub_policy_and_approve`, and `hub_control`.

---

## Viewing Logs in the Read-Only Web Panel

While at least one assistant is connected to the hub, run:

```powershell
npm.cmd run web:token
```

It prints a local `http://127.0.0.1:<port>` URL and a **5-minute single-use login code**. Open the URL in your browser and paste the code to view live status, inspect prompts/replies, copy native resume commands, or export `.jsonl` / `.md` logs.

---

## Verification & Project Layout

```powershell
npm.cmd run test:phase1                          # Core deterministic tests (zero LLM cost)
npm.cmd run test:edge -- dist/test/web.test.js   # Web security & 30-day retention tests
npm.cmd run smoke:p2                             # Read-only Web panel HTTP smoke test
```

- `src/daemon/` — Local hub daemon, Mode 1 lifecycle, SQLite store, session leases, task & approval state machine
- `src/mcp-shim/` — Thin MCP stdio entrypoint and 7 frozen tool schemas
- `src/adapters/` — `CodexAdapter` (`codex app-server`), `AgyAcpAdapter` (`agy acp`), `DshAcpAdapter` (`dsh --profile acp`)
- `src/platform/` — Windows Named Pipe ACLs, Mutex election, and Win32 Job Object supervision
- `src/web/` — Authenticated read-only local observer panel
- `agent.md` — Concise operational instructions for AI agents using the hub
- `docs/` — Local, Git-ignored architecture report and Phase 1–2 SOP & acceptance records
