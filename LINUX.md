# Install MultiHarnessHub on Linux

MultiHarnessHub runs Codex and Google Antigravity (`agy`) workers on Linux. Codex, Antigravity and Claude Code can all host the MCP server and delegate to those workers. The `claude` caller identifies Claude Code as the host. Targets available to that host are `codex` and `agy`.

## 1. Build the Hub

Use a Linux desktop or login session with a running systemd user manager, delegated cgroup v2 with `cgroup.kill`, and Node `>=26.13.1 <27`. The port was exercised on Ubuntu 22.04 x86-64 with kernel 5.15 and systemd 249. Keep the checkout and Node executable in stable locations accessible to the desktop apps.

```sh
node --version
systemctl --user is-system-running
stat -fc %T /sys/fs/cgroup
npm ci
npm run build
```

The filesystem check should print `cgroup2fs`. Run these commands as the same Linux user who runs the MCP hosts. Install and sign in to any native worker you want to use. Codex needs a `0.171.x` binary with `app-server`. Antigravity needs `agy acp` with `--sandbox` and `--process-per-session`. `codex --version` and `agy acp --help` can verify the prerequisites. [Codex app-server](https://github.com/openai/codex/blob/main/codex-rs/app-server/README.md) · [Antigravity ACP](https://antigravity.google/docs/cli/acp/)

## 2. Set the allowed workspaces

Create `~/.multi-harness-hub/config.json` with absolute Linux paths. Start with the workspaces the agents need. The example grants a `manual-approval` ceiling and leaves new sessions read-only by default.

```json
{
  "allowed_roots": ["/home/you/Documents/writing-project"],
  "max_permission": "manual-approval",
  "idle_timeout_ms": 1200000
}
```

Use `chmod 700 ~/.multi-harness-hub` and `chmod 600 ~/.multi-harness-hub/config.json` after creating the directory and file. By default, the Hub looks for Linux executables on `PATH`, with fallbacks to `/usr/lib/chatgpt/resources/codex` and `~/.local/bin/agy`. Use absolute `codex_exe` and `agy_exe` entries when the GUI environment needs explicit paths. `MHH_CODEX_EXE` and `MHH_AGY_EXE` take precedence when supplied by the first host that starts the daemon. A custom `--runtime` is useful for staging. Give every host for a shared Hub instance the same absolute runtime path.

## 3. Register the MCP server

Replace `/absolute/path/to/node` and `/absolute/path/to/HarnessHub` in the examples. Use the same compiled shim path for every host.

### Codex

Run the registration from the same Codex environment used by your desktop app or CLI.

```sh
codex mcp add multi-harness-hub -- /absolute/path/to/node \
  /absolute/path/to/HarnessHub/dist/src/mcp-shim/main.js --caller codex
codex mcp get multi-harness-hub
```

You can also add this entry in the Codex user `config.toml`. The timeout allows the Hub’s longest synchronous wait. Use an async send and poll when the host has a lower timeout.

```toml
[mcp_servers.multi-harness-hub]
command = "/absolute/path/to/node"
args = ["/absolute/path/to/HarnessHub/dist/src/mcp-shim/main.js", "--caller", "codex"]
tool_timeout_sec = 310
```

Open a fresh Codex session and check the MCP server and tools. [Codex MCP configuration](https://developers.openai.com/codex/mcp)

### Antigravity

The Antigravity CLI and IDE can read `~/.gemini/config/mcp_config.json`. In the desktop app or IDE you can also use **MCP Servers → Manage MCP Servers → View raw config** where available. Add this entry to the existing `mcpServers` object.

```json
{
  "mcpServers": {
    "multi-harness-hub": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/HarnessHub/dist/src/mcp-shim/main.js", "--caller", "agy"],
      "timeoutSeconds": 310
    }
  }
}
```

In the CLI, check `agy mcp list`. Reload MCP in your host or open a fresh session. The Hub’s ACP worker starts its sessions with an empty client MCP list and uses the local recursion guard. [Antigravity MCP configuration](https://antigravity.google/docs/mcp?app=antigravity)

### Claude Code

Install the server for your user account from the Claude Code CLI. Use `--scope local` instead to limit the configuration to the current project.

```sh
claude mcp add --transport stdio --scope user multi-harness-hub -- \
  /absolute/path/to/node /absolute/path/to/HarnessHub/dist/src/mcp-shim/main.js --caller claude
claude mcp get multi-harness-hub
```

In a new Claude Code session, use `/mcp` to check the server connection. [Claude Code MCP configuration](https://code.claude.com/docs/en/mcp)

## 4. Verify the installation

1. Call `hub_list_harnesses`. Linux should list `agy` and `codex`. The first call starts any available signed-in workers on demand.
2. Call `hub_open_session` with `permission: "read-only"`, an absolute allowlisted `working_dir`, and a different harness from the current host. Use the returned `hub_session_id` in `hub_send` with a short writing prompt. Use `hub_wait` if the turn is still running, then `hub_control` with `action: "close"` to release the session.
3. With a host connected, run `npm run web:token` from the checkout or call `/absolute/path/to/HarnessHub/web-token.sh` from elsewhere, using Node 26 on `PATH`. Open the printed loopback URL and enter the five-minute, single-use code. The panel shows status, Hub conversations, native resume commands and log exports.

If Mode 1 startup fails, check the user bus and the unit journal from a regular login terminal. If a harness appears offline, verify the binary path, version and sign-in before retrying. The Hub stores Linux conversations and state locally. Resume uses native sessions accessible to the installed Linux harnesses.

On AGY builds that omit native occupancy, the Hub reports unknown occupancy. Confirm the conversation is idle in Antigravity before passing `force_resume: true`. Linux AGY workers are reused per workspace so the native history records the same folder the Hub authorized.

The per-worker cgroups supervise the Hub’s descendants and support cleanup after cancellation or daemon exit. Workspace permissions come from the harness sandbox and Hub policy. Processes with unrestricted access as the same Linux user share that user’s access to the systemd session.

```sh
systemctl --user is-system-running
journalctl --user -u 'multi-harness-hub-*.service' -n 40
```

For details on approvals, leases and retries, see the [Agent Usage Guide](agent.md).
