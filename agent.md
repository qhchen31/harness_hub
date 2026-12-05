# MultiHarnessHub — Agent Usage Guide (`agent.md`)

`MultiHarnessHub` connects native harnesses through one local MCP server, `multi-harness-hub`. On Linux, use Codex, Antigravity or Claude Code as the primary host and delegate to `agy` or `codex`. On Windows, `agy`, `codex` and `dsh` can each host the server or accept delegated work.

- **Build**. Use Node `>=26.13.1 <27`. Host setup is in the [Linux README section](README.md#local-setup-on-linux) and the [Windows 11 README section](README.md#local-setup-on-windows-11).
- **Runtime directory**. The default is `~/.multi-harness-hub/` on Linux and `%USERPROFILE%\.multi-harness-hub\` on Windows. It contains `config.json`, `daemon.json`, `hub.db` and `exports/`.
- **Lifecycle (Mode 1)**: The shim starts or reuses a shared daemon via a same-user Unix socket on Linux or a user-ACL named pipe on Windows. Managed workers receive an empty tool list if they attempt to connect back to the Hub.

---

## 1. The 7 MCP Tools

Settings (`working_dir`, `model`, `effort`, `permission`) are **sticky on the Hub session** — set them once in `hub_open_session` or `hub_policy_and_approve`, and send only `session_ids` + `prompt` on follow-up turns.

1. **`hub_list_harnesses(include_models_for?)`**
   - Default returns compact online status + capabilities (`readOnlyStrength`, `resumeMode`, `occupancyTrust`).
   - Availability depends on a successful runtime handshake (`app-server initialize` for Codex and ACP `initialize` for Antigravity and DSH). The host setup sections record the validated versions.
   - Pass `include_models_for` only when you need a live model list. Use `agy` or `codex` on Linux. On Windows, `dsh` also includes OpenRouter models from Desktop `llm-pi-ai`.
2. **`hub_list_sessions(harness, working_dir?, limit?)`**
   - Lists native GUI/CLI historical sessions (`native_session_id`, `hub_session_id`, `working_dir`, `title`, `model`, `occupied`).
3. **`hub_open_session(harness, working_dir, session_id?, alias?, model?, effort?, permission?, allow_same_harness_new?, force_resume?, request_id?)`**
   - **Only entry point** to create a new session or resume an existing native session (pass `session_id` from `hub_list_sessions` or a saved `alias`).
   - `working_dir` must be an absolute path inside `allowed_roots` in `~/.multi-harness-hub/config.json`.
   - Default `permission` is `"read-only"`. Returns `hub_session_id` (use this in `hub_send`).
4. **`hub_send(session_ids[], prompt, mode?, timeout_sec?, max_chars?, request_id?)`**
   - Pass 1 `hub_session_id` for unicast, or multiple for **parallel broadcast**.
   - `mode`: `"sync"` (default, waits up to `timeout_sec`) or `"async"` (returns `task_id` snapshots immediately).
   - Always pass a stable `request_id` if you might retry on transport errors.
5. **`hub_wait(task_ids[], timeout_sec?, max_chars?)`**
   - Waits for all tasks, or returns immediately if **any** task hits `pending_approval`.
   - `timeout_sec: 0` acts as a non-blocking status poll. Also used to re-fetch completed or `truncated: true` results with a larger `max_chars`.
6. **`hub_policy_and_approve(action, ...)`** (mutually exclusive branches)
   - `action: "set_policy"` + `session_id` + (`permission` and/or `model`): escalate or switch model once on an idle session (within `config.json` `max_permission`).
   - `action: "approve"` + `approval_id` + `decision: "allow_once" | "allow_session" | "deny"`: resolve a pending approval after confirming with the human user.
7. **`hub_control(target_id, action)`**
   - `action: "cancel"` (cancel a running `task_id`) or `action: "close"` (gracefully close a `hub_session_id` and release the native session lock).

---

## 2. Mandatory Operating Rules for Agents

- **Recommended flow**: `hub_list_harnesses` (optional) → `hub_list_sessions` (if resuming GUI history) → `hub_open_session` → `hub_send` → (`hub_wait` / `hub_policy_and_approve`) → `hub_control(close)` when finished.
- **Handling `pending_approval` (NEVER resend prompt)**:
  - Both `sync` and `hub_wait` return immediately with `{ status: "pending_approval", task_id, approval_id, action_summary, expires_at }`.
  - Ask the human user for confirmation, call `hub_policy_and_approve(action="approve", approval_id=..., decision=...)`, then call `hub_wait(task_ids=[task_id])`. **Never re-send the prompt.**
  - Pending approvals auto-deny after 10 minutes (TTL) or if your MCP connection drops.
- **Same-harness delegation**:
  - For a **brand-new blank subtask** on your own harness, use your **native subagent** (Hub returns `USE_NATIVE_SUBAGENT` unless `allow_same_harness_new: true` is explicitly justified, e.g., cross-model broadcast).
  - Resuming an **existing idle historical session** on the same harness requires its `session_id` and a shim configured with the caller's own `--caller-native-id`, so the Hub can rule out self-delegation.
- **Handling `SESSION_BUSY` / `OUTCOME_UNKNOWN`**:
  - `SESSION_BUSY` on external GUI history: confirm the user is not actively typing in that Desktop tab before passing `force_resume: true`.
  - `OUTCOME_UNKNOWN`: inspect `hub_list_sessions` / native history before retrying — do not blindly re-submit mutating prompts.
- **Permissions**: Start in `read-only` for research/review. Escalate (`manual-approval` or `allow-all`) only when edits/writes are authorized by the user; elevated permissions reset to `read-only` across reconnects.
  - For tasks requiring enforced read-only access, select a worker with `readOnlyStrength: "enforced"`. Codex reports it on both platforms and DSH reports it on Windows. Antigravity reports `best-effort`.

---

## 3. Configuration & Read-Only Web Panel

Example `~/.multi-harness-hub/config.json` for Linux. On Windows use absolute drive paths in `allowed_roots`.
```json
{
  "allowed_roots": ["/home/you/Documents/writing-project"],
  "max_permission": "allow-all",
  "idle_timeout_ms": 1200000
}
```
- `max_permission`: `"allow-all"` (default) or `"manual-approval"` (hard ceiling).
- `codex_exe` and `agy_exe` (optional): absolute native executable paths when auto-discovery needs an override.
- Windows Codex auto-discovery uses the OpenAI Store package in WindowsApps. Set `codex_exe` to an absolute path to a trusted `.exe` to select a separate installation.
- `web_port` (optional): fixed `127.0.0.1` port for the read-only observer panel (0 = auto).
- **View conversations / export logs**: While a harness is connected, run `npm run web:token` on Linux or `npm.cmd run web:token` on Windows. From outside the checkout, invoke `web-token.sh` or `web-token.cmd` via its full path. The command prints the loopback panel URL and a five-minute one-time login code.
