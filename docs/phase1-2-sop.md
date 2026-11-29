# MultiHarnessHub Phase 1 + Phase 2 建仓、编码与测试 SOP

依据 [《架构头脑风暴与 Phase 0 实测报告》v2.1 实证闭环定稿](architecture-brainstorm-report.md)。下文节号均指该版本。执行位置为 `E:\Project\MultiHarnessHub`，终端为 PowerShell。本文件是执行手册，账本初始状态均为 `TODO`。

## 1. 目录与依赖冻结

单仓、单 `package.json`。安装统一用 `npm.cmd`，项目入口直接用 `node`。下列文件随对应步骤建立，`src/web/` 及 Phase 2 测试和脚本须等 M4 Gate 解锁。架构未规定的文件名、脚本参数和 Web 限额是本 SOP 的实施取值。

| Phase | 路径 | 职责 |
| --- | --- | --- |
| 1 | `.gitignore`、`package.json`、`package-lock.json`、`tsconfig.json` | 单仓、锁版本、编译至 `dist/`。不提交运行态、临时目录和编译产物 |
| 1 | `src/platform/windows.ts`、`src/platform/windows-job.ts` | 前者持有 Windows 管道/句柄、用户 ACL 与 detached 启动原语，后者处理 Job 创建、进程绑定与归属判定 |
| 1 | `src/daemon/main.ts`、`src/daemon/lifecycle.ts`、`src/daemon/control.ts` | Daemon 入口和组装、Mode 1 生命周期、命名管道认证与控制请求 |
| 1 | `src/daemon/store.ts`、`src/daemon/sessions.ts`、`src/daemon/tasks.ts`、`src/daemon/errors.ts` | SQLite 状态和对话记录、规范路径与会话租约、并发任务与审批状态 |
| 1 | `src/mcp-shim/main.ts`、`src/mcp-shim/tools.ts` | stdio 入口、转发与空工具表、七个 schema |
| 1 | `src/adapters/harness-adapter.ts`、`src/adapters/generic-acp.ts`、`src/adapters/agy.ts`、`src/adapters/dsh.ts`、`src/adapters/dsh-patch.ts`、`src/adapters/codex.ts` | 意图接口、共用 ACP、三个真实 Adapter、DSH 定向补丁；Codex 生成类型置于 `src/adapters/codex-protocol/` |
| 1 | `test/mode1.test.ts`、`test/windows-job.test.ts`、`test/approval.test.ts`、`test/path-idempotency.test.ts`、`test/native-lease.test.ts`、`test/dsh-patch.test.ts`、`test/fixtures/process-tree.ts`、`test/fixtures/adapter.ts` | Tier 1 前六类；共用子孙进程树和小型协议夹具 |
| 1 | `scripts/smoke-phase1.ts`、`docs/phase1-2-sop.md` | Tier 2 Phase 1 按需冒烟、验收账本和 Checkpoint |
| 2 | `src/web/server.ts`、`src/web/panel.html`、`src/web/panel.js`、`src/web/panel.css` | 只读 HTTP、单 HTML、原生 JS/CSS 轮询 |
| 2 | `src/daemon/web-token.ts`、`src/daemon/control.ts`、`package.json` | 本机取码 CLI 及管道的单用途本地请求，MCP 工具表维持七项 |
| 2 | `src/daemon/main.ts`、`src/daemon/store.ts`、`src/adapters/{agy,dsh,codex}.ts` | 接通只读查询、增加日志清理与 Adapter 原生恢复信息 |
| 2 | `test/web.test.ts`、`scripts/smoke-phase2.ts`、`docs/phase1-2-sop.md` | Tier 1 第七类、Tier 2 HTTP 冒烟、最终验收 |

运行态放在 `~/.multi-harness-hub/`，仅当前用户的 ACL 可访问；包含 `config.json`、`daemon.json`、`hub.db` 和默认导出目录。测试使用临时运行目录、临时 `allowed_roots` 及临时 SQLite；真实历史通过原生接口发现，冒烟在新建测试会话中发消息。禁止直接写原生历史数据库。

| `package.json` 分区 | 直接依赖 | 唯一理由 |
| --- | --- | --- |
| `dependencies` | `@modelcontextprotocol/sdk` | 北向 MCP stdio |
| `dependencies` | `@agentclientprotocol/sdk` | AGY / DSH 的 ACP 客户端 |
| `dependencies` | `yaml` | 解析并提取 DSH Desktop 的指定 YAML 块 |
| `dependencies` | `koffi` | 调用 Windows 监管与控制管道所需的窄 Win32 API |
| `devDependencies` | `typescript` | 装配 TypeScript 编译工具链 |
| `devDependencies` | `@types/node` | 提供 Node 26 API 编译类型 |

M0 用 `npm.cmd install --save-exact` 冻结运行依赖，用 `npm.cmd install -D --save-exact` 冻结 TypeScript 与匹配 Node 26 API 的类型包，提交锁文件。复现用 `npm.cmd ci`。编译用 `tsc -p tsconfig.json`，项目采用 ESM / NodeNext，输出保留 `src/`、`test/`、`scripts/` 层级。运行复用 `node:net`、`node:http`、`node:sqlite`、`node:test` 等内置模块，Web 静态文件随源码直接提供给 HTTP 服务。Win32 若改用独立小辅助器，同时移除 `koffi`。

**范围红线**。禁止 `worker-pool`、`restart_adapter`、`wait(any)`、跨仓库或祖先目录精细写冲突仲裁、Linux/macOS 实测适配、Claude Code Adapter、分布式/跨机抽象。禁止 Monorepo、DI 容器、ORM、CI/CD、单实现的多层 Factory/Repository、外部 SQLite C++ 扩展。Web 只交付四项读功能，禁止审批、控制操作、广播并排对照及 React/Vue/Vite/Tailwind。固定交付范围跳过 `steer`；它仅可在 Phase 2 末尾另行评估，增加复杂度即跳过。

## 2. Phase 1 执行标准

### Mode 1、内核监管与首个垂直切片

- 实例按当前用户和规范化运行目录划分，使用用户 ACL 限定的命名管道 `\\.\pipe\mhh-<user>-<dirHash>`。以独占监听作为选主裁决（§6.1 探针 C）；按 §4.2 保持同范围命名 Mutex 的独占约束，赢家持有所有权直到清树完成。败选者退出，shim 等候赢家或下一代。仅赢家就绪后原子替换 `daemon.json`（`instance_id/generation/endpoint/pid`），握手核对 `generation`，禁止用发现文件抢锁或凭旧 PID 杀进程。
- 控制通道存活和 **10 秒心跳租约**共同决定 shim 是否活跃。只有活跃租约和排队、运行、待审批任务都归零才开始空闲计时。计时到期与接入共用一个裁决边界，一旦 `DRAINING`，新 shim 收到该状态并等待下一代。Web 查询不续命。
- 每个 worker 故障域通过 `STARTUPINFOEX` / `PROC_THREAD_ATTRIBUTE_JOB_LIST` 在创建时入 Job，启用 `KILL_ON_JOB_CLOSE`、禁止 breakaway 与监管句柄继承；进程间标准流如需继承，逐个列入允许名单。M1.1 即以 Win32 `CreateNamedPipeW` 或窄辅助器持有服务端句柄（客户端可用 `node:net`），M1.2 直接用该句柄执行 `GetNamedPipeClientProcessId` + `IsProcessInJob`。禁止依赖 Node 私有 `_handle.fd` 或客户端提交的 PID；判定失败即拒绝控制。子引擎无北向控制凭证，环境标记只作快速路径；命中任一子 Job 时嵌套 shim 返回 `tools: []`，`max_depth = 1`。优雅退出按协议取消、限时 drain、终止 Job、确认退出、释放会话锁的顺序执行；`taskkill /T /F` 仅应急。
- **M1.3 先走真实 Codex 全链路**。从宿主侧以 stdio 启动薄 shim，经 Mode 1 和受 Job 监管的真实 Adapter 完成只读 `open` + `send`。切片仅实现冻结接口中需要的部分，M2 补齐契约和守卫，M3 才接 AGY、DSH。

### 七个北向工具与权限、会话守卫

| 工具（§4.3） | 冻结的输入与行为 |
| --- | --- |
| `hub_list_harnesses(include_models_for?)` | 默认轻量摘要含在线状态与能力，指定时才拉模型清单，返回 `readOnlyStrength` |
| `hub_list_sessions(harness, working_dir?, limit?)` | 列原生历史，区分 `hub_session_id` / `native_session_id`，显示绑定模型、权限及占用 |
| `hub_open_session(harness, working_dir, session_id?, alias?, model?, effort?, permission?, allow_same_harness_new?, force_resume?, request_id?)` | 唯一新建/恢复入口，返回能力摘要；目录、模型和初始权限绑定会话，可幂等重试 |
| `hub_send(session_ids[], prompt, mode="sync"\|"async", timeout_sec?, max_chars?, request_id?)` | 数组单播/并行广播；重试不重复写原生历史；截断带 `truncated: true` 与 `task_id`；sync 遇审批或等待预算耗尽立即返回快照 |
| `hub_wait(task_ids[], timeout_sec?, max_chars?)` | 仅 `all`；任一待审批即返回全部目标快照；`timeout_sec=0` 查询；按同一 `task_id` 重取截断或已完成输出 |
| `hub_policy_and_approve(action, ...)` | `set_policy` / `approve` 用互斥 schema；前者在上限内调整权限/模型，后者以 `approval_id` 提交 `allow_once`、`allow_session` 或 `deny` |
| `hub_control(target_id, action)` | 仅 `cancel` 任务和 `close` 会话；close 按优雅退出契约释放占用 |

- 统一错误为 `{ error: { code, message, retryable, next_action } }`，使用 §4.3 的 `SESSION_BUSY`、`USE_NATIVE_SUBAGENT`、`APPROVAL_EXPIRED`、`POLICY_UNENFORCEABLE`、`WORKER_LOST`、`OUTCOME_UNKNOWN` 等语义。用 `node:sqlite` 原子登记 `request_id` 和对应操作，再做南向派发。重复请求取既有结果；已派发但结果不明时返回 `OUTCOME_UNKNOWN`，禁止自动重发。
- 任务按 `queued → running ↔ pending_approval → cancelling → terminal` 演进，可从运行直接成功终结。审批 TTL 默认 **10 分钟**，独立于任务总期限。挂起快照返回 `status/task_id/approval_id/expires_at/action_summary/next_action`，指示主控先审批再 wait。决议原子落定；TTL 到期或 shim 断连向南向结算 `deny`、取消 turn 并释放会话锁。重连复位为 `read-only`；新建默认只读，显式初始权限须单独校验。三档为 `read-only`、`manual-approval`、`allow-all`；`config.json` 默认上限 `allow-all`，改为 `manual-approval` 后硬封顶。审批始终回到主控对话，MCP Elicitation 留待后续接入。
- 路径校验拒绝相对、未授权 UNC、设备路径；执行 `path.win32.resolve → realpath`，以目录边界校验 `allowed_roots`，覆盖 junction/符号链接。AGY URI 只解码一次用于比较，原始 `cwd` 原样传回 native resume。对同目录或祖先/后代重叠的可写会话仅返回警告字段（§5.3），精细仲裁留到 Phase 3。
- alias 先归一到 `(harness, nativeStoreIdentity, canonicalNativeId)`，持独占租约检查并恢复。恢复前取原生占用快照，分别看 Codex `status.type === "notLoaded"`、AGY `runState === "RUN_STATE_IDLE"`、DSH 会话文件近期 `mtime`。同构三规则依次为 **① 自指和活跃拦截**，`force_resume` 只覆盖外部 GUI 活跃提示，当前调用方及 Hub 已持租约始终拒绝。调用方身份不足以排除自指时拒绝恢复。**② 同构新建默认 `USE_NATIVE_SUBAGENT`**，显式 `allow_same_harness_new: true` 且其余守卫通过才创建。**③ 指定空闲且非当前主控的历史 ID 即可恢复**。close、失败和取消路径按所有权释放租约。

### 南向接入

核心只消费 `discover / open / applyConfig / startTurn / streamEvents / cancel / close`，能力表为 `readOnlyStrength / resumeMode / occupancyTrust / cancelGuarantee`。协议类型和 DSH 模型 ID 细节留在 Adapter；历史回放与新轮输出分开，仅写入主从 Prompt、Reply 和显示所需元数据。

| Adapter | 实施与验收要点 |
| --- | --- |
| Codex | 直连 WindowsApps **0.171.x** 的 `codex app-server`，协议类型基线为 **0.171.0**。默认查询当前用户的 Store 包注册信息，再检查 `PATH` 和可枚举的 WindowsApps 安装目录。可用 `MHH_CODEX_EXE` 或 `config.json` 的 `codex_exe` 指定绝对路径，环境变量优先。切换协议次版本前重新生成类型并做真实冒烟。从 `~/.codex/config.toml` 的 `[mcp_servers.*]` 生成 `-c mcp_servers.<name>.enabled=false` 覆盖。单进程多 thread，`readOnlyStrength=enforced`。 |
| AGY | `agy acp --sandbox --process-per-session`，保留全局登录与历史。以 `mode: plan`、权限默认拒绝和 Job 内核拦截守边界；按实际能力给出 `best-effort` 或经验证的 `enforced`。 |
| DSH | `dsh --profile acp --patch <临时文件>`，仅提取 `~/.dsh/profiles/desktop/cordis.patch.yml` 的 `llm-pi-ai`，不可读写凭据文件。默认 `DSH_PERMISSION_MODE=read-only` 由原生沙箱硬阻断，标注 `enforced`；确认提权后才懒启动 `workspace-write` 槽，并配置已核验的 `@deepseek-ai/dsh-user-approval` 写审批。本机安装包的审批插件 ID 为 `approval`（`policy: ask`）。默认可写时内置 `write` 不申请审批，故临时补丁同时将可写槽的初始沙箱设为只读，仅允许经验证的逐次 `workspace-write` 批准。两槽各单进程多路复用，槽间迁移通过原生 `session/resume`，保留同一独占租约且旧槽先停止派单。 |

### M0–M4 追溯矩阵

以下每行在目标实现后运行一次验收命令。`test:edge` 编译后执行 `node --test` 并接收表中参数；`test:phase1` 同样编译，仅运行 Phase 1 六个文件；`smoke:p1` 编译后用 Node 启动 Phase 1 脚本并传入参数。脚本失败须返回非零退出码。

| Step | 架构条款 | 动作与目标文件 | 单条验收命令 | 通过标准 | 建议 Commit |
| --- | --- | --- | --- | --- | --- |
| M0.1 | §0 / §3.1 / §5.5 | 确认 Windows 11 后在项目根运行 `git init`，保留现有文档。目标 `.git/`、`.gitignore` | `node -e "const a=require('node:assert/strict');a.equal(process.platform,'win32');const [major,minor,patch]=process.versions.node.split('.').map(Number);a.equal(major,26);a.ok(minor*1000000+patch>=13000001);require('node:sqlite');const r=require('node:child_process').execFileSync('git',['rev-parse','--show-toplevel'],{encoding:'utf8'}).trim();a.equal(require('node:path').resolve(r).toLowerCase(),process.cwd().toLowerCase());console.log(process.version)"` | Windows 11 人工确认，命令退出 0，Node 26.x 至少为 26.13.1，内置 SQLite 可加载，Git 根目录等于当前目录 | `chore: initialize standalone repo` |
| M0.2 | §0 / §3.1 / §5.5 | 按依赖表建立 ESM 编译脚本与锁文件。目标 `package.json`、`package-lock.json`、`tsconfig.json` | `npm.cmd ci --no-audit --no-fund` | 退出 0；直接依赖与表一致，记录实际运行的 Node 26 小版本和补丁版本 | `chore: lock Node toolchain and dependencies` |
| M1.1 | §4.2 / §5.5 / §6.1 C | 建用户范围管道、原子发现、代际握手和空闲回收。目标 `src/platform/windows.ts`、`src/daemon/{main,lifecycle,control}.ts`、`test/mode1.test.ts` | `npm.cmd run test:edge -- dist/test/mode1.test.js` | 并发仅一主；首 shim 退出后 Daemon 仍可接入；旧代失效、DRAINING 拒新接入且下一代可重连；租约和任务归零后回收 | `feat: implement Mode 1 lifecycle` |
| M1.2 | §5.2 / §5.3 / §6.1 B–C | 接入原子入 Job、子进程凭证隔离及薄 shim。目标 `src/platform/{windows,windows-job}.ts`、`src/daemon/{main,control}.ts`、`src/mcp-shim/main.ts`、`test/windows-job.test.ts`、`test/fixtures/process-tree.ts` | `npm.cmd run test:edge -- dist/test/windows-job.test.js` | 强杀 Daemon 后真实子/孙进程退出；去掉环境标记仍通过内核归属被拦截，嵌套 shim `tools: []`；正常宿主可连接 | `feat: enforce Job supervision and recursion guard` |
| M1.3 | §4.1–§4.3 / §5.2–§5.5 / §6.2 | 用真实 Codex 跑首条垂直切片。目标 `src/daemon/{main,control}.ts`、`src/mcp-shim/{main,tools}.ts`、`src/adapters/{harness-adapter,codex}.ts`、`src/adapters/codex-protocol/`、`scripts/smoke-phase1.ts`、`package.json` | `npm.cmd run smoke:p1 -- --slice codex` | 一次低成本只读 `PONG` 走完整 stdio → 命名管道 → Daemon → Job 内 Codex → MCP 回复，无遗留测试进程；通过后才继续 | `feat: prove the Codex vertical slice` |
| M2.1 | §4.3 / §5.5 / §6.2 | 补齐七个 schema、SQLite 幂等和路径边界、单播/并行派发与快照。目标 `src/mcp-shim/tools.ts`、`src/daemon/{control,store,sessions,tasks}.ts`、`test/path-idempotency.test.ts` | `npm.cmd run test:edge -- dist/test/path-idempotency.test.js` | AGY 原始 URI 保留、越界 junction 拒绝；同 `request_id` 并发/重试只产生一次新建或派单，重取快照不重发 | `feat: freeze MCP routing and idempotency` |
| M2.2 | §4.3 / §5.1 / §5.3 | 补齐权限上限、审批 TTL、断连撤销与结束流程。目标 `src/daemon/{control,tasks,sessions,store}.ts`、`src/mcp-shim/tools.ts`、`test/approval.test.ts` | `npm.cmd run test:edge -- dist/test/approval.test.js` | sync/wait 遇审批即返回，wait 返回全部目标；TTL 与断连各只结算一次 deny、取消和解锁；重连回只读，封顶拒绝越权 | `feat: settle approval and permission lifecycle` |
| M2.3 | §5.3 / §7.1–§7.2 | 补齐原生租约和同构守卫。目标 `src/daemon/{control,sessions,store}.ts`、`src/adapters/harness-adapter.ts`、`test/native-lease.test.ts` | `npm.cmd run test:edge -- dist/test/native-lease.test.js` | 两个 alias 竞争同一键只有一个成功；拒自指和活跃目标，`force_resume` 仅覆盖外部活跃；默认 `USE_NATIVE_SUBAGENT`，显式新建与恢复空闲历史均按守卫放行 | `feat: protect native session ownership` |
| M3.1 | §3.1–§3.2 / §5.2–§5.5 / §7.1 | 完成 Codex 历史、占用、模型与线程接入。目标 `src/adapters/codex.ts`、`src/adapters/codex-protocol/`、`src/daemon/main.ts`、`scripts/smoke-phase1.ts` | `npm.cmd run smoke:p1 -- --discover codex` | 直连 0.171.0，真实握手和历史/模型发现成功，能识别桌面线程占用且嵌套 MCP 受启动覆盖约束 | `feat: complete the Codex adapter` |
| M3.2 | §3.1–§3.2 / §5.1–§5.5 / §6.1 B / §7.1 | 接共用 ACP 与 AGY。目标 `src/adapters/{generic-acp,agy}.ts`、`src/daemon/main.ts`、`scripts/smoke-phase1.ts` | `npm.cmd run smoke:p1 -- --discover agy` | 真实握手成功，桌面历史含已知样本，模型能力可查；原始 cwd 与规范路径分别保留 | `feat: connect AGY via ACP` |
| M3.3 | §3.1–§3.2 / §5.1–§5.3 / §6.1 A / §7.1 | 接 DSH 双槽与补丁，补全真实冒烟分支。目标 `src/adapters/{generic-acp,dsh,dsh-patch}.ts`、`src/daemon/main.ts`、`test/dsh-patch.test.ts`、`scripts/smoke-phase1.ts` | `npm.cmd run test:edge -- dist/test/dsh-patch.test.js` | 夹具只提取 `llm-pi-ai`，可写槽仅追加核验后的写审批配置，保留其他配置原状，凭据路径零访问；真实槽位验收归 M4.2 | `feat: connect DSH permission slots` |
| M4.1 | §4.2–§4.3 / §5.1–§5.3 / §5.5 / §7.2 | 同一待验提交运行完整 Phase 1 Tier 1。目标 `test/` 下六个 Phase 1 文件、`package.json`、`docs/phase1-2-sop.md` | `npm.cmd run test:phase1` | 六类全部通过，无失败、跳过或模型调用，记录待验提交与结果 | `docs: record Phase 1 deterministic verification` |
| M4.2 | §3.1 / §4.1–§4.3 / §5.1–§5.3 / §6.2 / §7.1 | 运行完整 Phase 1 冒烟，配置真实宿主入口并写 Checkpoint。目标 `scripts/smoke-phase1.ts`、`docs/phase1-2-sop.md` | `npm.cmd run smoke:p1 -- --full` | 下列真实冒烟与宿主检查全部通过，M0.1–M4.2 全部 `DONE`，Checkpoint 提交后解锁 Phase 2 | `docs: sign off Phase 1 checkpoint` |

**M4 Gate**。`--full` 通过真实 MCP stdio 验证七个工具的名称和 schema，`hub_list_harnesses` 发现三端，`hub_list_sessions` 在三端均查到预先选定的桌面历史样本。每端在临时工作目录新建会话并完成低成本回显，至少一次单播、一次并行广播；以多个 turn 开始早于首个完成确认并行。复用已有测试会话做关闭、列表回查和按原生 ID 恢复；若引擎仍缓存线程，则在优雅退代后的新 Daemon 中恢复。DSH 显式按需发现 OpenRouter 模型，验证同槽多会话及不同模型或 effort 不串扰，并在只读槽调用 DSH 内置文件 `write` 写入临时标记，确认沙箱拒绝且标记未生成。可写槽同样使用内置 `write`（两项均避开 §6.1 探针 A 的 `pwsh` / `0xC0000142`），以 `manual-approval` 做一次临时写审批检查并拒绝，须收到挂起快照且文件未落盘。分别走优雅退出和强杀，基于所创建进程的句柄确认子孙进程全部退出。使用任一真实主控宿主，把 MCP stdio 临时指向 `node <绝对 dist/src/mcp-shim/main.js 路径> --caller <harness>`（例如 `--caller agy`，供 §7.2 路由识别宿主）。重载后确认出现七个工具，成功调用 `hub_list_harnesses`，且该宿主的空白同构委派得到 `USE_NATIVE_SUBAGENT`。宿主检查无需额外付费回显。

在同一待验代码版本上通过 Tier 1、Tier 2 及宿主检查；记录结果与主控名称后提交下面的 Checkpoint。遇失败记 `BLOCKED`，只修当前阶段并重跑受影响的检查；最后在修复后的待验版本重跑 M4。**Checkpoint 已提交、M4 全过，方可动 Phase 2 文件。**

## 3. Phase 2 执行标准

- 只读服务使用 `node:http`，监听独立 `127.0.0.1:<port>`。默认从 49152–65535 选择可用端口，避开 Fetch 屏蔽端口。可在 `config.json` 设定 `web_port`；取码 CLI 同时返回本代的访问地址，查询只读数据接口，不复用命名管道控制路由或凭证。仅放行字面 `Host` 为 `127.0.0.1:<port>` 或 `localhost:<port>`；不采信代理转发头。先比较 Host，再按该 origin 校验 `Origin` 和 Fetch Metadata。浏览器普通首访 GET 可无 Origin；跨站/跨源上下文拒绝，所有响应均无 CORS 授权头。
- Mode 1 后台 Daemon 没有可见终端。运行中的 Daemon 通过 `npm.cmd run web:token` 按需签发 5 分钟一次性口令，由 CLI 在调用者终端显示。这是对 §5.4 启动打印方式的修订，保留既定认证边界。CLI 仅连当前用户 ACL 管道，核对启动代并通过内核 Job 守卫；取码请求独立于 MCP 工具，不创建 shim 租约，也不拉起 Daemon。无运行实例或处于 `DRAINING` 时直接报错。每次签发使上一未用口令失效，仅同源 `POST /login` 请求体接受口令。要求精确 Origin 和同源 Fetch Metadata，拒 URL 传参及重放；消费后发 `HttpOnly; SameSite=Strict; Path=/` 的 host-only 只读 Cookie。会话绑定启动代和登录 origin。全部 Web 响应含 `Cache-Control: no-store` 和 CSP（含 `frame-ancestors 'none'`）。口令与 MCP stdio、URL、日志和导出隔离。
- 四项读功能逐项实现。**① 状态栏**（`GET /api/status`）显示 AGY/Codex/DSH 在线、空闲/忙碌及活跃会话模型和权限。**② 主从对话流**（`GET /api/conversations`）按时间和会话轮询，只展示 Prompt/Reply、Harness、模型/Agent、会话 ID、耗时和状态，用 `textContent` 渲染。**③ 一键复制恢复信息**使用同一会话读响应的 `native_id`、`cwd` 与 Adapter 核验过的 CLI 命令，在浏览器仅复制文字。**④ 导出**（`GET /api/export?format=jsonl` / `format=md`）返回原始 JSONL 和可读 Markdown 附件，文件名仅含固定前缀与时间戳。单次最多 **1,000 条且 2 MiB UTF-8**，按完整记录截断并提示缩小范围，禁止半行 JSON。
- 以 **30 天**为默认保留期，Daemon 启动和日常定时清理本 Hub 对话日志及默认导出目录中过期的 Hub 导出；以记录时间和导出文件名中由 Daemon 写入的生成时间为基准。清理限定在日志和产物，不穿越链接，不遍历原生历史或浏览器已下载的位置。

### M5–M6 追溯矩阵

| Step | 架构条款 | 动作与目标文件 | 单条验收命令 | 通过标准 | 建议 Commit |
| --- | --- | --- | --- | --- | --- |
| M5.1 | §4.1 / §4.2 / §5.4 / §6.2 | 加独立监听、请求校验、本机按需取码、一次性登录及安全响应头。目标 `src/daemon/{main,control,web-token}.ts`、`src/web/server.ts`、`package.json`、`test/web.test.ts` | `npm.cmd run test:edge -- --test-name-pattern=web-auth dist/test/web.test.js` | 非法 Host、跨站 Origin/Fetch Metadata、未经认证读取、CORS 预检、URL/重放口令均被拒；真实本机管道取码，嵌套 Job 取码被拒，新码使旧码失效，过期码被拒；同源 POST 成功且 Cookie 标志正确；头部齐全；Web 凭证无法访问控制面 | `feat: isolate and authenticate the Web read surface` |
| M5.2 | §5.4 / §5.5 | 加四项读功能及导出限制。目标 `src/web/{server.ts,panel.html,panel.js,panel.css}`、`src/daemon/store.ts`、`src/adapters/{agy,dsh,codex}.ts`、`test/web.test.ts` | `npm.cmd run test:edge -- --test-name-pattern=export-limit dist/test/web.test.js` | 确定性夹具分别命中条数/UTF-8 体积边界，JSONL 逐行可解析、Markdown 完整记录且安全文件名；面板四功能以 M6.2 复核 | `feat: add the four read-only views and exports` |
| M6.1 | §5.4 / §6.2 | 加日志保留期，跑完整 Web 边界集。目标 `src/daemon/{main,store}.ts`、`src/web/server.ts`、`test/web.test.ts` | `npm.cmd run test:edge -- dist/test/web.test.js` | 注入时钟验证 30 天边界，仅删除过期的 Hub 日志和导出；新数据、会话及目录外内容保留；第七类全部通过 | `feat: enforce thirty-day log retention` |
| M6.2 | §5.4 / §6.2 | 用已种入的短样本跑 HTTP 冒烟与 1 分钟浏览器目视检查，记录结果。目标 `scripts/smoke-phase2.ts`、`package.json`、`docs/phase1-2-sop.md` | `npm.cmd run smoke:p2` | 后台 Daemon 通过 `web:token` 按需取码，同源换 Cookie 后，状态、对话流、恢复字段和两种导出均可用；浏览器确认登录、显示/轮询、纯文本、复制和导出，界面无控制入口 | `docs: record Phase 2 smoke and visual acceptance` |

`smoke:p2` 编译后由 Node 运行脚本，以 `fetch`/HTTP 访问真实本地监听，使用临时库中的主从短对话。目视用 `127.0.0.1` 全程访问，投放一条含 HTML 标签的文本样本确认逐字显示，并点一次复制与导出。可用 `npm.cmd run smoke:p2 -- --visual` 暂时保留合成示例面板，检查完回到冒烟终端按 Enter 清理。Phase 2 冒烟无需调用模型。

## 4. 验证预算

- **Tier 1，零模型费用**。只保留表中的七类边界。Mode 1/Job 用真实 Windows 管道和夹具进程；审批与保留期用可控时钟；其他用临时目录、SQLite 和最小协议夹具。两个阶段的边界用例随各自步骤运行，M4.1 和 M6.1 各跑本阶段全集。
- **Tier 2，按需真实冒烟**。只维护两个脚本。Phase 1 首切片一次低成本回显，`--discover` 只做协议发现，M4 完整冒烟使用预先挑选的低成本模型及临时目录。Phase 2 只用 HTTP 和一次人工目视。禁止覆盖率目标、getter/类型包装测试、深层 Mock 以及 Playwright/Puppeteer/Selenium。

## 5. 风险回退检查点

| 触发点 | 最小止损与重验 |
| --- | --- |
| M1.2 Win32 FFI 的结构体对齐、句柄所有权或管道客户端 PID 不可靠 | 先用无模型的子孙进程夹具核对目标 ABI、`STARTUPINFOEX` 和退出证据。若 Node 监听无法提供可靠原生连接句柄，将必要管道句柄操作收在 Windows 平台层；若 FFI 仍无法通过，换窄 Windows 辅助器并重验创建时入 Job、Daemon 退出时最后 Job 句柄关闭及无标记嵌套拦截。守卫失败保持拒绝，M1.2 保持 `BLOCKED`。 |
| M1.3/M3.1 Codex `generate-ts` 与实际二进制漂移 | 先记录 WindowsApps `codex.exe` 完整路径及版本，用同一二进制重生成并核验握手。§3.2 的 `.plugin-appserver` 只作兼容排查回退；恢复 0.171.0 后重跑切片或发现，旧版通过不计 M4。 |
| M3.3/M4.2 DSH `user-approval` 补丁键名或加载次序漂移 | 对照本机 ACP profile 和已安装插件确认键与加载顺序，用临时文件重验；保留已验只读槽，可写槽先禁用并返回 `POLICY_UNENFORCEABLE`。直到真实挂起/拒绝且无落盘，M4 保持 `BLOCKED`；全程不改 Desktop profile 或凭据。 |
| M5.1/M6.2 浏览器在 `localhost` 与 `127.0.0.1` 之间切换导致 Cookie 丢失 | 使用 `127.0.0.1` 从登录到访问固定同一 origin；确需改用 `localhost` 则在该 origin 重新获取短期口令并登录。口令已消费或过期时重新运行 `npm.cmd run web:token`。保留两种字面 Host 与严格校验，重跑 HTTP 和目视验收。 |

## 6. 状态追踪账本与 Checkpoint

开始时将对应行改为 `DOING`；通过后写 `DONE`、命令退出码/关键断言、对应实现提交哈希；失败写 `BLOCKED` 与阻塞原因。提交哈希指被验证的实现提交，纯验收行可复用该哈希。续做时先读 Checkpoint 和首个未完成行，复核其依赖即可。证据只保留摘要与脱敏本地路径，禁止记录口令、Cookie、控制凭证或桌面历史内容。每个里程碑或 Gate 通过后获取远端最新状态，保留远端已有历史，再向 origin/main 推送通过验收的提交并核对远端 SHA。

| Phase | Step ID | 对应架构条款 | 状态(TODO/DOING/DONE/BLOCKED) | 验证命令结果 | Commit Hash | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | M0.1 | §0 / §3.1 / §5.5 | DONE | 退出 0，v26.13.1、内置 SQLite、仓库根校验通过 | 725fb76 | Windows 11 build 26300，x64 |
| 1 | M0.2 | §0 / §3.1 / §5.5 | DONE | npm ci 退出 0，103 包；Koffi 原生模块加载通过 | 311a669 | npm 11.20.0 |
| 1 | M1.1 | §4.2 / §5.5 / §6.1 C | DONE | Mode 1 两项通过，真实管道选主和代际重连、确定性租约裁决 | cbd851b | 真实用户令牌 |
| 1 | M1.2 | §5.2 / §5.3 / §6.1 B–C | DONE | Job 夹具通过，去标记仍拦截，强杀后子孙全退 | e8d5703 | 真实用户令牌 |
| 1 | M1.3 | §4.1–§4.3 / §5.2–§5.5 / §6.2 | DONE | 真实 MCP 只读 PONG；Mode 1 与 Job 共三项复验通过 | 912c98c | WindowsApps 0.171.0-alpha.13.2 |
| 1 | M2.1 | §4.3 / §5.5 / §6.2 | DONE | SQLite 幂等与真实 junction 用例通过 | 8e6b9d7 | 普通桌面令牌 |
| 1 | M2.2 | §4.3 / §5.1 / §5.3 | DONE | 审批提前返回、TTL/断连清理与重连归零用例通过 | 8e6b9d7 | 普通桌面令牌 |
| 1 | M2.3 | §5.3 / §7.1–§7.2 | DONE | 原生租约、force_resume 和同构规则用例通过 | 8e6b9d7 | 普通桌面令牌 |
| 1 | M3.1 | §3.1–§3.2 / §5.2–§5.5 / §7.1 | DONE | Codex 真实发现，10 个模型、23 条原生历史 | af0092c | WindowsApps 原生 app-server |
| 1 | M3.2 | §3.1–§3.2 / §5.1–§5.5 / §6.1 B / §7.1 | DONE | AGY 真实发现，11 个模型选项组、25 条原生历史 | 079483c | AGY 1.5.18 |
| 1 | M3.3 | §3.1–§3.2 / §5.1–§5.3 / §6.1 A / §7.1 | DONE | DSH 补丁夹具通过；真实发现 5 个模型选项组、25 条历史 | 079483c | 真实写入门禁归 M4.2 |
| 1 | M4.1 | §4.2–§4.3 / §5.1–§5.3 / §5.5 / §7.2 | DONE | 退出 0，六类共 8 项全部通过 | eb268c7 | 普通桌面令牌，零模型费用 |
| 1 | M4.2 | §3.1 / §4.1–§4.3 / §5.1–§5.3 / §6.2 / §7.1 | DONE | 退出 0，三端并行、双 DSH 槽、宿主、跨代恢复及两种清树均通过 | eb268c7 | Phase 1 Gate 通过 |
| 2 | M5.1 | §4.1 / §4.2 / §5.4 / §6.2 | DONE | 真实管道取码、嵌套 Job 拒绝、两种 Host、Origin/Fetch Metadata、Cookie 与过期/重放均通过 | 2e10738 | 等待 M4 |
| 2 | M5.2 | §5.4 / §5.5 | DONE | 导出条数和 UTF-8 字节上限、两种格式及 HTTP 四项功能通过 | 2e10738 | — |
| 2 | M6.1 | §5.4 / §6.2 | DONE | Web 边界全集 3/3，30 天清理保留边界记录和目录外路径 | 2e10738 | Tier 1 |
| 2 | M6.2 | §5.4 / §6.2 | DONE | HTTP 冒烟及 Chrome 目视通过。确认纯文本、复制及实际 JSONL 下载 | 2e10738 | Tier 2 / 目视 |

### M4 Gate Checkpoint

- [x] M0.1–M3.3 全部完成，Codex 首切片先于 AGY 和 DSH。待验代码 `eb268c7`。
- [x] `npm.cmd run test:phase1` 通过六类、8 个用例，无失败或跳过。
- [x] `npm.cmd run smoke:p1 -- --full` 退出 0。三端旧历史、四会话并行、DSH OpenRouter 发现、内置写入阻断和审批拒绝、Codex 跨代原生恢复通过。优雅退出与强杀均确认本次子孙进程全部退出。
- [x] 真实 WindowsApps Codex app-server 以 `--caller codex` 接入，列出七项工具。列表调用成功，同构新建返回 `USE_NATIVE_SUBAGENT`。
- [x] M4.2 记为 `DONE`，本 Checkpoint 随 Gate 提交。执行验收由 Codex 于 2026-11-30 记录，Phase 2 状态 `UNLOCKED`。


### M6 Gate Checkpoint

- [x] M5.1–M6.2 全部完成。待验代码 `2e10738`。
- [x] `npm.cmd run test:phase1` 复验 8 项通过，`npm.cmd run test:edge -- dist/test/web.test.js` 通过 3 项。
- [x] `npm.cmd run smoke:p2` 退出 0。仅用合成记录验证本机按需取码、状态、对话、恢复字段和两种导出。
- [x] Chrome 目视验证一次性码表单、状态栏、逐字显示的合成对话、恢复信息复制和 JSONL 下载。浏览器检查修正了 Windows 自动分配端口落入 Fetch 屏蔽列表，以及 Chrome 提议保存一次性码的问题。
- [x] 只读面保持独立监听。在合成会话中看到的 Chrome 下载已清理。执行验收由 Codex 于 2026-11-30 记录。

### 日常接入

编译后将主控的 MCP stdio 入口指向 `node`，参数为 `dist/src/mcp-shim/main.js` 的绝对路径和 `--caller <agy|dsh|codex>`。可在 `~/.multi-harness-hub/config.json` 的 `allowed_roots` 填入已授权的绝对工作目录。主控已连入运行中的 Daemon 时，在仓库根执行 `npm.cmd run web:token`，或从任意工作目录调用仓库的 `web-token.cmd`。命令输出本代的 URL 和 5 分钟一次性码，在面板登录表单中使用。

### 交叉审阅复验

- P1-1 已复现宿主 `PATH` 依赖。在移除 WindowsApps Codex 目录与 `MHH_CODEX_EXE` 后，真实只读 Codex 切片返回 `PONG`。协议兼容范围限定在 `0.171.x`。
- P1-2 已验证同一个 MCP shim 在 Daemon 强杀后重新接入下一代。重连建立新控制会话，提权归零。在途写操作丢失确认时返回 `OUTCOME_UNKNOWN`，由调用方先核对历史或任务快照。
- P1-3 在协议取消后最多等待 5 秒。超时终止受影响的 Worker Job，确认退出后释放其租约。同 Job 的其他在途任务收到 `WORKER_LOST`。独立权限槽继续工作。
- Phase 1 与 Web 确定性用例分别通过 9 项和 3 项，Phase 2 HTTP 冒烟通过。`web-token.cmd` 已从仓库外目录实测取码并完成同源登录。

### P2 复验

- **P2-1**。v2.1 §4.2 规定空闲回收条件与竞态处理。当前默认空闲期为 30 秒，可用 `config.json` 的 `idle_timeout_ms` 调整。
- **P2-2**。本机 AGY 的 `session/list` 返回 `updatedAt`，未提供 `runState`，`session/status` 返回方法未实现。缺少可靠状态时，`hub_list_sessions` 保持 `occupied: true`，并返回 `occupancy_unknown: true`。恢复这类历史前需确认原生会话空闲，再显式使用 `force_resume`。Hub 内部租约仍由原守卫裁决。
- **P2-3**。任务快照和幂等重取按 shim 身份校验。同一运行中的 shim 重连后仍可读回旧任务结果。升级前的无归属快照继续保存在数据库中，MCP 查询只返回归属已确认的结果。审批与会话控制沿用连接级权限。
- **P2-4**。逐一校验 `allowed_roots` 的真实路径。失效目录可跳过，访问路径只在命中至少一个可用根目录时获准。
- **P2-5**。v2.1 §4.3 的 `set_policy` 调整权限和模型，`effort` 通过 `hub_open_session` 设置。关联修复确保 ACP 先完成模型选择再调整权限，配置期间暂停派发，关闭等待配置操作完成。
- **P2-6**。选主成功的 Daemon 在启动时清理运行目录中的 `dsh-acp-<UUID>.yml` 临时文件。普通文件以外的项目和无关文件不在清理范围内。`web-token.cmd` 自 `beeac37` 起已跟踪。
- 回归通过 Phase 1 的 10 项用例、Web 的 3 项用例、三端全量真实冒烟和 Phase 2 HTTP 冒烟。用临时旧版数据库及真实管道复验了归属迁移、跨 shim 拒绝与同 shim 重连取回。
