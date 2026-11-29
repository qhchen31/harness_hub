# MultiHarnessHub 架构交叉评审（对抗式 / deepseek）

> **评审对象**：`docs/architecture-brainstorm-report.md`（目标架构定稿）
> **证据基线**：`docs/phase0-evidence.md`（第 1–2 节全部视为既定事实，本轮**不重跑任何探针**）
> **立场**：以"这条设计在真实 Windows 本机跑起来会怎么挂"为唯一判据，不做功能复述与褒扬。
> **结论前置**：**需先修订设计稿再开工**。P0-1/2/4/5/6/7/8 属契约与安全缺陷，直接实现会产出死锁、静默双写、安全误报；P0-3/9/10 可在 Phase 1 第 1 天 spike 内闭环。核心方向不需要推翻。

| 级别 | 数量 | 分布 |
| :--- | :---: | :--- |
| P0 阻塞 | 10 | 生命周期 3、审批/契约 2、权限与安全 3、原生状态共写 1、协议隔离 1 |
| P1 重要 | 13 | MCP 契约 5、跨引擎映射 3、运维与面板 5 |
| P2 精简 | 10 | 可延后 3、技术选型收缩 4、文档一致性 3 |

---

## 1. P0 阻塞级问题

### P0-1 `connect-or-spawn` 缺单实例锁：双 Daemon 与"僵尸 daemon.json"

- **现象与触发场景**：两个主控（如 Codex 与 DSH）在毫秒级同时冷启，或宿主重启后并行拉起多个 shim。两个 shim 各自探活失败 → 各自 detached 拉起 `daemon.js`：若端口固定，先 listen 者赢、后者的**子进程池可能已经拉起 ACP 子进程**才在 listen 时 `EADDRINUSE`，残留一批无主子进程；若端口随缘，则**两个 Daemon 各自持有一套 adapter 进程驱动同一原生 session**，同时写 `~/.dsh/sessions` / `~/.codex` 历史，直接摧毁"第 2 层 Session 可回 GUI 查看"这一核心卖点。另一路径：Daemon 被 `taskkill`/断电后 `daemon.json` 残留，`process.kill(pid,0)` 在 Windows 上因 **PID 复用**把陌生进程判为"活着"，shim 持续对错误端口重试或直接连上一个非 Hub 服务。
- **具体可落地的修改建议**：
  1. 单例用**独占创建锁** `<state>/daemon.lock`：`fs.openSync(lock, 'wx')` 写入 `{pid, startTime, bootId, instanceId, port, phase}`，`phase ∈ starting|ready|draining`；只有持锁者允许 `listen`。锁内容在 `ready` 时原子更新（tmp + rename）。
  2. Daemon 先 `listen(0)` 取 OS 分配端口，**再**原子写 `daemon.json`（含 `instanceId`+`startTime`+`token`）；顺序不可颠倒，否则崩溃会留下"有记录无监听"。
  3. shim 探活判据 = `GET /health` 返回的 `instanceId` 与 `daemon.json` 一致 + token 校验通过。**永不只凭 pid**；判定僵尸需同时满足：端口拒连、`Get-CimInstance Win32_Process -Filter "ProcessId=<pid>"` 取到 `CreationDate` 与记录 `startTime` 不符（或该 pid 不存在）、锁文件 mtime 早于本次 spawn。
  4. 竞态收敛：spawn 必须带指数退避重试（50ms 起，总上限 5s）；读到 `phase=draining` 时**等待其退出**而非再 spawn；Daemon 退出顺序固定为 `phase=draining` → 关 listen → 清理子进程 → 删 lock 与 `daemon.json`。
  5. 验收判据：并发 10 个 shim 冷启，仅出现 1 个 Daemon 且 adapter 进程数符合预期；手工 `taskkill` Daemon 后下一次 shim 启动能在 5s 内恢复且旧子进程被清空。

### P0-2 引用计数式空闲回收语义错误：会杀掉正在写盘的子任务与等待人工的审批

- **现象与触发场景**：文档 4.2-4 的回收条件实质是"活跃 shim 连接数 = 0 且 空闲 > 20min"。四类反例：
  1. 主控下发 `hub_send(mode=async)` 后宿主崩溃/用户关窗 → shim 断开、计数归零，**但子 harness 仍在执行写文件**；20 分钟后 Daemon "优雅关闭子进程"，产出半截代码。
  2. 会话处于 `pending_approval` 等人决策，网络零流量 → 被判空闲，子进程在人类点"允许"之前被回收，`hub_approve` 打空。
  3. 主控上下文被压缩（Codex/DSH 都会），LLM 丢失 `task_id`，任务无人取但仍占资源；空闲判定标准不明。
  4. shim 长连接寿命 ≈ 宿主进程寿命（可能数小时不开新任务），所谓"空闲 20 分钟"在真实使用中几乎只在宿主退出时生效，等于**没有回收**，Daemon 与三个 ACP 子进程常驻到下次重启。
- **具体可落地的修改建议**：
  - 活性改为双维度：`attachedClients`（shim **15s 周期 `POST /lease`** 续约，带 TTL，不靠 TCP 连接存在与否）+ `liveWork`（in-flight turn / pending approval / **未被读取的 async 结果**）。
  - 回收条件必须是 `attachedClients=0 && pendingApprovals=0 && unreadResults=0 && 空闲 > idleTTL`；`pending_approval` 单独用更短 TTL（见 P0-4）。
  - 结果持久化：async 结果落盘并在 `resultTTL`（默认 24h）内可被**新 shim** 通过 `hub_list_tasks` 取回，实现"主控重启后续接"——这比任何回收阈值都更能防丢工作。
  - 把"宿主退出 → 立刻回收"与"空闲回收"分成两条策略可配，默认前者 `grace=5min`、后者 `20min`。

### P0-3 Windows 无原生 addon 的进程树清理：`taskkill /T` 的已知失效路径与误杀风险

- **现象与触发场景**：Node 在 Windows 上没有 POSIX 进程组可杀，`child.kill()` 只杀直接子进程。`agy acp --process-per-session` 的外层会再 fork worker，ACP 子代理还会 spawn shell / node。一旦**父进程先退出**（Daemon 崩溃、adapter 重启），父子链断裂，`taskkill /T /F /PID <root>` 只能杀掉已死的根，孙进程全部逃逸为孤儿（仍持有 `~/.codex`/`~/.dsh` 的写句柄）。反向风险同样致命：记录 pid 后进程已退出、pid 被复用，强杀会**误杀无关进程**。
- **具体可落地的修改建议**（纯 Node，无 C++ addon）：
  1. 引入 **Supervisor 包装进程**：每个南向引擎由 `node supervisor.js --inst <uuid> -- <真实命令>` 拉起；supervisor 把 `{inst, rootPid, childPid, startedAt, cmdline}` 写入 `<state>/procs/<inst>.json`，自身成为子树的根，并把子进程 stdio 全接管。
  2. 关闭顺序：`turn/interrupt` → `session/close` → 关闭子进程 stdin 等 EOF（ACP 引擎通常在 stdin EOF 后自退）→ 3s grace → `taskkill /T /F /PID <supervisorPid>`。
  3. supervisor 自身监听来自 Daemon 管道的 EOF：Daemon 崩溃时 supervisor 立即清理自己的子树——这是"Daemon 被杀"场景唯一可靠的兜底。
  4. Daemon 启动时做**孤儿扫描**：遍历 `<state>/procs/*.json`，对不属于当前 `instanceId` 的记录执行校验后 `taskkill /T /F` 并删文件；杀前比对记录 `startedAt` 与实际 `CreationDate`（±2s）避免 PID 复用误杀。
  5. 失败不得静默：`taskkill` 失败要记 `orphan_leaked` 并在状态栏/日志告警（否则同一目录出现两个 writer）。
  6. 明确降级边界：Job Object 是唯一 100% 方案，如未来允许 `optionalDependencies` 可加，缺失即走上述路径。

### P0-4 审批挂起的永久死锁：无 deadline、无 owner 失效、无幂等

- **现象与触发场景**：子 harness 的 `session/request_permission` / `requestApproval` 是**必须被应答的 JSON-RPC request**，Hub 把它挂起等 `hub_approve`。若主控侧超时/用户中断/切换会话/宿主崩溃，**没有任何一方会应答**：子端 turn 永久 pending（部分实现自带 5–10 分钟内部超时，触发后返回内部错误并把该 session 打成不可用）；同时该 `session_id` 的细粒度锁被占（文档 5.3），后续对该会话的 `hub_send` 全部排队 → 整会话死锁。此外 `hub_approve` 重复调用（LLM 重试）会得到错误，进一步诱发重试风暴。
- **具体可落地的修改建议**：
  - 审批建模为**持久对象**：`{approval_id, task_id, session_id, owner_client_id, created_at, deadline_at, tool_call_kind, options, state}`。
  - **强制绝对 deadline** = `min(hub_send 剩余超时, config.approval_ttl=600s)`；到期自动 `deny(reason=timeout)` 让子端正常收尾，**绝不留无主 request**。
  - **owner 断开即 deny**：审批归属发起它的 shim client；该 client stdio EOF 或 lease 过期，立即 `deny(reason=owner_disconnected)`，不等 TTL。
  - adapter 进程死亡 → 审批置 `orphaned`，`hub_wait` 返回明确失败而非无限等。
  - `hub_approve` 幂等：对已终结的 approval 返回其终态 + `already_resolved: true`（不抛错）；拒绝非 owner 调用。
  - **锁与审批解耦**：`hub_control(cancel)` 必须能绕过审批等待，直接向子端发 `session/cancel`/`turn/interrupt`，并同时 deny 该任务全部挂起审批；`close`/`status` 不得被 pending approval 阻塞。

### P0-5 `hub_send` 缺幂等与统一返回契约：sync/async 语义模糊会诱发重复执行

- **现象与触发场景**：
  1. MCP 客户端对单个 tool call 有自己的超时/中断策略。`hub_send(mode=sync, timeout_sec=300)` 尚未返回时主控已判超时 → LLM 按其训练惯性重发一次 → **同一 session 收到两次相同 prompt，代码被改两次、命令被执行两次**。所有写类操作都可能因此重复。
  2. 用户 Ctrl-C 或客户端发 `notifications/cancelled` 时，文档未定义 Hub 行为：是杀 turn、还是仅放弃等待？
  3. `sync` 过程中冒出 `pending_approval`，`hub_send` 到底返回还是继续阻塞，文档 4.3-4 与 4.3-6 未给出唯一答案 → LLM 极易误判为失败后重试。
- **具体可落地的修改建议**：
  - **单一契约**：`hub_send` 无论 sync/async 一律返回 `{task_id, session_id, state, result?|pending_approval?|error?}`；`sync` 只是"Hub 内部等到 deadline 的语法糖"，到期返回 `state=running` 并附 `next_action: hub_wait([task_id])`，**超时 ≠ 失败**。
  - 增加 `idempotency_key`（缺省时 Hub 用 `sha256(session_id + prompt + client_seq)`），10 分钟窗口内去重并返回同一 task。
  - `notifications/cancelled` 默认语义定为 **detach**（任务继续，可通过 `hub_wait` 取回），显式 `cancel=true` 才中断；写进工具描述。
  - 同 `session_id` 并发 send 采取 **FIFO 排队**并返回 `queued` 与位置，不静默串行、不报错。
  - 广播（`targets` 数组）**逐目标独立状态**，单目标失败不回滚其它目标。

### P0-6 三档权限不可同构映射，且 `manual-approval` 在 Codex 上语义是错的

- **现象与触发场景**：
  - **Codex**：`sandboxPolicy` 是 **turn 级参数**（evidence 已证 `turn/start` 支持），`approvalPolicy` 只对**逃逸沙箱**的动作生效。若把 `manual-approval` 映成 `{sandboxPolicy: workspace-write, approvalPolicy: on-request}`，则**cwd 内的写与命令根本不触发审批、直接成功**——与"人工审批每次写入"的用户预期相反；若为了"每次都审批"映成 `{read-only, on-request}`，人类点"允许"后该 op **仍被沙箱拒绝** → LLM 进入"批准 → 重试 → 再拒绝"的死循环。这是 5.1 的直接设计缺陷。
  - **AGY**：`plan` 模式本身不写；`default` + permission 拦截才有审批意义；`auto` / `--dangerously-skip-permissions` 才是 allow-all；`accept-edits` 会静默接受编辑，不应出现在任何默认路径。
  - **DSH**：无 `mode`，拦截 permission 无法阻止"不申请权限的工具"（见 P0-7）。
- **具体可落地的修改建议**：
  - 把"三档"降级为**能力矩阵 + 每引擎映射表**，并在文档明确写死：`read-only` 在 Codex 是强沙箱、在 AGY 是 mode+拦截、在 DSH 是**尽力而为**。禁止对用户宣称"统一安全等级"。
  - Codex 适配器按 turn 下发 `sandboxPolicy/approvalPolicy`（Hub 内部完成，不消耗 LLM token）；策略变更提示"下一 turn 生效"，并在能力表标注 `policy_change_effective: next_turn`。
  - `manual-approval` 必须二选一并写清：**(a)** `read-only + on-request`，批准后由 Hub 把该 turn 的 sandbox 提升为 `workspace-write` 再**重放该 turn**；**(b)** 明确不支持细粒度批准，`manual-approval` 仅等价于 `workspace-write`（"目录内自由、目录外审批"）。不选就等于把死循环交给 LLM。
  - AGY `mode` 属 `configOption`，切档需 `set_config_option` 并对不支持的引擎降级为重建会话；给出"策略变更 → 生效方式"一致性表。

### P0-7 递归防护建立在不可信的输入上；真正的越权入口是 `daemon.json` 可见性

- **现象与触发场景**：
  - `--caller <harness>` 来自用户可编辑的 MCP 配置，**完全不可信**；`MULTI_HARNESS_HUB_DEPTH=1` 同理可被绕过（子进程自己再执行 `node mcp-shim.js`）。
  - 更根本：**MCP 协议不向 Server 告知主控当前 session 身份**（文档 3.2-4 已在权限维度承认这一点，但 §7.2 规则 1 仍写 `target.session_id === caller_session_id`）。该判断**在实现上不可得**，只剩"目标 session 处于 loaded/active"这一条能真正执行。
  - 最致命的是：若子 harness 的 `working_dir` 或读取范围能覆盖 `~/.multi-harness-hub/`，子进程可直接读 `daemon.json` 的 bearer token，从而**以完整主控权限直连 Hub**——递归与越权的真正入口不是 MCP 配置，而是那个明文 token 文件。
- **具体可落地的修改建议**：
  - 明确写进文档的信任边界：**同机同用户 = 同一信任域**，Hub 的递归/深度防护是"防误触"，不是恶意隔离；删除任何"沙箱化/物理阻断"式措辞。
  - 真正可执行的三层：**(1)** 配置隔离（下条 P0-8 的 `--app-data-dir`）保证子引擎物理上没有 hub MCP；**(2)** **token 分级**：`daemon.json` 只放 root token（文件权限收紧），另发 `child token` 经 env 传给南向子进程，只能调用受限工具子集（禁 `hub_open_session`/`hub_approve`/`hub_policy`），即使回连也当不了主控；**(3)** 自指检测改为"拒绝目标 session 处于 loaded/active"+**进程祖先校验**（Hub 记录的 supervisor pid 链可识别 A→B→A 的真实链路）。
  - `hub_approve`、`hub_set_session_policy` 必须校验 `owner_client_id`，child token 一律拒绝。

### P0-8 `working_dir` 缺根目录白名单，且路径规范化缺失会同时击穿去重与写冲突检测

- **现象与触发场景**：`hub_open_session(working_dir)` 由主控 LLM 自由填写。若允许 `~/.ssh`、`~/.codex`、`~/.dsh`、`~/.multi-harness-hub`，一个"只读"子代理即可读走 `.credentials.yaml`/token 并回显进对话 → 再进入 `hub.db`、Web 面板与导出的 `.md/.jsonl`（凭据二次扩散）。同时 evidence 3.2-1 已确认 AGY Desktop 记录的 cwd 是 URI 编码（`/e%3A/Workspace`），与 `E:\Workspace`、`e:/workspace/`、8.3 短名 `PROGRA~1`、junction 指向的目标目录会被判成不同目录 → **同一原生 session 开出两条记录**，`session_id` 级锁与"同目录并发写"检测同时失效（后者恰恰是文档 5.3 的唯一保护）。
- **具体可落地的修改建议**：
  - **`allowed_roots` 白名单**（默认仅用户声明目录，如 `E:\Project`）+ **`deny_roots` 硬黑名单**：`<state>`、`~/.codex`、`~/.dsh`、`~/.gemini`、`~/.ssh`、`%APPDATA%`、`%LOCALAPPDATA%`。越界直接拒绝，并返回可操作 hint（"请改用 `hub_list_sessions` 选取已登记目录"）。
  - 唯一规范化入口 `canonicalizeWorkingDir()`：`decodeURIComponent`（处理 `%3A`）→ `path.win32.normalize` → `fs.realpathSync.native`（解析 8.3/软链/junction）→ **小写化作为目录身份键**；回传子端时保留原形式。非 Windows 走 `posix` 且不改大小写。realpath 后仍须**再次校验**是否落在 `allowed_roots` 内（防软链逃逸）。
  - 目录不存在时报错并给显式 `create: true` 参数，**绝不隐式创建**。
  - session 去重键 = `{harness, canonicalCwd, nativeSessionId}`。

### P0-9 Codex 与 Desktop 共写：`status.type` 检查是 TOCTOU，SQLite 争用无兜底

- **现象与触发场景**：Codex Desktop 打开时，`codex app-server` 与 Desktop 同时操作 `~/.codex`（SQLite 索引 + rollout 文件）。文档用 `status.type === "notLoaded"` 做占用判断，但**检查与 `thread/resume` 之间 Desktop 可以立刻加载同一 thread**（TOCTOU）→ 双方各起一个 turn，原生历史分叉或后者覆盖；Windows 文件锁语义更严，长事务下 `database is locked` 概率显著高于 Linux。多实例（`worker-pool`）下若两个 app-server 共用同一 thread，问题放大。
- **具体可落地的修改建议**：
  - 只走公开 RPC（`thread/list`/`thread/resume`/`model/list`），**绝不直接读写 sqlite/rollout 文件**；标题取 `thread/list` 字段或 Hub 自有 alias。
  - 启动时校验 `codex --version` 与 Desktop 一致（已定"新版优先"），不一致时**告警并禁用对该会话的恢复写**。
  - 把占用判断从"检查一次"改为**乐观执行 + 冲突识别**：捕获 `database is locked`/特定 RPC 错误 → 标 `session_contended` 返回主控并建议换会话；**重试至多 1 次**（重试会加剧争用）。
  - `worker-pool` 模式下每个 app-server 实例**独占 thread 子集**，禁止跨实例共享同一 thread；默认保持 `multiplex` 单实例。

### P0-10 stdio 协议通道污染：一条 `console.log` 就能让整条链路静默失效

- **现象与触发场景**：MCP 与 ACP 都是 **stdio 上逐行 JSON-RPC**。任何 `console.log`、依赖库启动横幅、被 `inherit` 的子进程 stdout 混入，都会让对端解析失败，表现为"某个 harness 突然不可用"且极难定位（旧桥接的日志噪音正是同类隐患）。detached Daemon 若继承 shim 的 stdout 管道，也会往 MCP 通道写字节；而 Agent 进程日志量大，这类"偶发"故障会被误判为模型问题。
- **具体可落地的修改建议**：
  - 全仓 ESLint `no-console`；统一 logger 只写 **stderr 或文件**；shim 的 stdout 仅允许协议帧，且用单写者队列 + 背压保护。
  - Daemon 以 `stdio: 'ignore'` detached 拉起，完全脱离 MCP 管道；子引擎 stdout/stderr 由 adapter 解析/落文件，**禁止 `inherit` 到 shim**。
  - shim 注册 `uncaughtException`/`unhandledRejection` 兜底写 stderr，并保证进程退出前 flush。

---

## 2. P1 重要改进项

### P1-1 工具面：先定稿数量（7 还是 8），并补 3 个缺失原语

- **现象**：4.3 标题说"7 个正交原语"，第 6 条却写 `hub_policy_and_approve(...)`（或拆成两个），实际实现必然变成 8 个；这种不确定会直接传染到工具描述与 LLM 行为。更实际的缺口是**上下文丢失后无法自愈**：主控被压缩/重启后丢失 `task_id`，现有工具里没有任何办法找回；也没有读取"某会话最近若干轮对话"的能力，导致恢复历史会话后无法让新主控快速对齐上下文。
- **建议**：定稿 **8 个显式工具**，取消复合命名。补：`hub_list_tasks(state?, session_id?)`（找回 in-flight/已完成任务，P0-2 的配套）、`hub_get_transcript(session_id, last_n)`（只读 Hub 自有 LogStore，不读原生文件，用于上下文重建）、`hub_status()`（Daemon 版本/uptime/各 adapter pid 与状态/挂起审批数/孤儿数，LLM 自检入口）。`hub_control(action:…)` 的联合字符串对 LLM 不友好，建议拆出 `hub_close_session`，仅保留 `cancel|steer|interrupt` 在 control 上。

### P1-2 错误契约缺失：应返回可被 LLM 消费的结构化错误

- **现象**：文档只描述正常路径。真实使用中 LLM 会把任何裸错误文本当作"重试一次"的信号，而 Hub 最需要的是"告诉它换一条路"。例如目标 session 被占用、路径不在白名单、该引擎不支持 steer——三者都应该引导到不同工具，但错误信息若都是字符串异常，必然演变成重试风暴。
- **建议**：统一 `{code, message, hint, retryable, next_actions[]}`；`code` 用受控枚举（`SESSION_BUSY`/`SESSION_CONTENDED`/`APPROVAL_EXPIRED`/`CAPABILITY_UNSUPPORTED`/`PATH_OUT_OF_ALLOWED_ROOTS`/`ADAPTER_CRASHED`/`DUPLICATE_IDEMPOTENCY_KEY`…）。`hint` 必须给出"下一步可调用的工具 + 参数示例"。禁止把异常栈回传给 LLM。

### P1-3 模型标识跨引擎不可统一，应改为 opaque token

- **现象**：AGY 有 27 个含思考档位的组合、DSH 的 `model` 是 JSON 字符串 `["<provider>","<model>"]`、Codex 是 `model id + supportedReasoningEfforts` 枚举。文档 `hub_open_session(model?, effort?)` 直接用裸字符串，LLM 必然猜格式（尤其 DSH 那个 JSON 串），错误率高且难以自己纠错。
- **建议**：`hub_list_harnesses` 返回 `{model_token, label, provider, efforts[], default_effort}`，其余工具**只接受 token**（同时允许原样字符串透传并标注 `unvalidated: true`）。`model_token` 用 `harness:provider/model@effort` 之类可读编码，Hub 内部持有映射表，未来换引擎不改北向契约。

### P1-4 缺 `CapabilityDescriptor` 与降级策略，协议细节已经开始泄漏

- **现象**：三个引擎的能力位差异是实质性的——AGY 有 `list/load/resume/close/additionalDirectories` 且 `cwd` 为 URI；DSH 只有 `close/list/resume`、无 `title/updatedAt`、模型组变更需重启 adapter；Codex 有 `turn/steer`、`turn/interrupt`、turn 级 `sandboxPolicy`，但完全没有 ACP 的 `configOptions`。文档用"GenericAcpAdapter 覆盖 agy/dsh/未来 claude"掩盖了这些差异，`hub_control(steer)` 在 AGY/DSH 上会直接失败。
- **建议**：定义三态能力 `supported|unsupported|unknown` 的 `CapabilityDescriptor`（`list/load/resume/close/additionalDirs/configOptions/steer/interrupt/approval/title/updatedAt/modelHotSwitch`）；`unknown` 在首次连接时探测并缓存到 `hub.db`。**把各 harness 的能力摘要动态注入工具描述**（LLM 读得到"codex 支持 steer、DSH 不支持"），比运行时再报错好一个数量级。路由器对 `unsupported` 一律降级为 `cancel + 重发`，并在返回里说明降级动作。

### P1-5 审批聚合：一个人类、一次询问，而不是 N 次往返

- **现象**：并行广播后可能有多个 session 同时挂起审批。若主控只能逐个 `hub_wait` → `hub_approve`，一次"让 3 个子代理各自改一个文件"的常见操作会变成 3 轮人机往返，用户很快会关掉审批改为 allow-all——审批机制反而被设计推向更不安全的一端。
- **建议**：`hub_wait` 返回审批**列表 + 合并摘要**（"3 个写操作，均位于 E:\Project\A，是否全部允许？"）；`hub_approve` 支持 `approval_ids[]` 批量与 `scope=task|session`（`allow_session` 即把该会话升到 `allow-all` 直到 turn 结束）。同时在 `hub_status` 暴露 `pendingApprovals` 计数。

### P1-6 子进程环境与临时 patch 的凭据卫生

- **现象**：两处泄漏面文档没提：**(1)** detached Daemon 继承 shim 的环境（可能含宿主注入的 API key、代理变量），再由 Daemon 传给南向子进程，造成跨 harness 凭据串味；**(2)** DSH 的 OpenRouter 能力依赖"从 `profiles/desktop/cordis.patch.yml` 提取 `llm-pi-ai` 生成临时 `--patch`"——这个临时文件**本身就是新的明文凭据载体**，若落在默认临时目录、文件权限宽松、且崩溃后不清理，等于把 `.credentials.yaml` 的保护绕开了。
- **建议**：子进程 env 走白名单（`PATH/HOME/USERPROFILE/SYSTEMROOT/TEMP` + 显式声明），剔除 `OPENAI_API_KEY`/`ANTHROPIC_API_KEY`/`MHH_*` 等；保留 DSH 必需的 `ELECTRON_RUN_AS_NODE`（它是启动方式的一部分，不可误删）。临时 patch 写入 `<state>/tmp/<uuid>.yml`，`0600`、进程退出/每次启动时清理，且**永不进日志、永不导出**。`daemon.json` 同样 `0600`。

### P1-7 持久层脱敏与容量上限

- **现象**：`hub.db` 与导出的 `.md/.jsonl` 会存 prompt/reply 全文，其中必然出现密钥、`.env` 内容、私有路径；Web 面板与导出功能把这份数据从"进程内存"变成"长期磁盘文件 + 可分享文件"，风险等级跃升。文档未提任何脱敏与保留策略。
- **建议**：入库前正则脱敏（`sk-[A-Za-z0-9]{16,}`、`Bearer\s+\S+`、`api[_-]?key\s*[:=]`、`ghp_`/`xox[bp]-`）；`hub.db` 与导出目录设容量上限 + 轮转（默认 500MB / 7 天），超限按最旧会话裁剪；导出时默认剔除审批命令全文（可配 `include_approval_commands`）。

### P1-8 只读 Web 面板的鉴权与"恢复命令"正确性

- **现象**：`127.0.0.1 + Bearer Token` 仍有三类问题：**(1)** DNS Rebinding——恶意页面把域名解析到 127.0.0.1 后可用浏览器携带 cookie 访问；**(2)** token 若放 query string 会进浏览器历史/Referer；**(3)** 文档 5.4-3 的恢复命令（`agy --conversation <id>`、`codex resume <id>`、`dsh tui --resume <id>`）在 Phase 0 **均未验证**，写错命令比不提供更伤——用户会照着敲。
- **建议**：校验 `Host ∈ {127.0.0.1:port, localhost:port}`（挡 rebinding）+ `Sec-Fetch-Site: same-origin|none`；**服务端只实现 GET/HEAD**，无任何写路由 → CSRF 影响面归零；token 首访后写 `HttpOnly; SameSite=Strict` cookie 并 302 去掉 URL 中的 token；CSP `default-src 'self'`、`X-Content-Type-Options: nosniff`；SSE 加 `Cache-Control: no-store` 与 `Last-Event-ID` 重连。恢复命令由 adapter 的 `capability.restoreCommand()` 生成，未验证的引擎标注"未验证"或直接隐藏该按钮。

### P1-9 优雅关闭顺序直接决定"原生历史可见"这一核心卖点

- **现象**：若退出/回收路径直接 `taskkill /T /F`，子 harness 的当前 turn 来不及 `session/close`，原生历史里会留下半截会话——用户事后在 Desktop 打开时看到的正是这个残骸，而这恰好是"第 2 层 Session"要保证的东西。
- **建议**：固定关闭序列 `turn/interrupt → session/close → 关 stdin 等 EOF → 3s grace → taskkill /T /F`；对"close 超时/失败"的会话在 Web 与日志标 `session_may_be_incomplete: true`，不要静默。Daemon 退出前对所有活跃会话跑一遍该序列，整体预算上限（如 10s）后强杀，避免退出挂住。

### P1-10 可执行文件解析与版本策略

- **现象**：MCP 配置里写 `node` 依赖宿主 PATH（GUI 应用继承的 PATH 常与非交互 shell 不同）；`codex` 存在双二进制（`0.171.0` WindowsApps vs `0.167.0` plugin-appserver）；`agy`/`dsh` 的 Desktop 安装路径含空格与 Electron 包装。文档只写了"优先新版"。
- **建议**：shim/daemon 用 `process.execPath`（或 `config.nodePath`）而非 `node`；三引擎探测顺序 + 版本结果缓存进 `hub.db`；启动时不匹配即返回带 "expected 0.171.x, found 0.167.x, hint: …" 的可操作错误。Codex 版本不一致时**只警告并关闭"恢复写"能力**（仍允许 `thread/list` 只读）。

### P1-11 崩溃恢复与 schema 契约

- **现象**：Daemon 崩溃时 `tasks` 里的 `running` 记录会永久悬挂；新主控 `hub_wait` 到一个永远不会完成的 id，只能靠超时猜。
- **建议**：`tasks` 表含 `state / attempt_generation / owner_client_id / heartbeat_at`；启动时把非终态且 `heartbeat_at` 超时的记录统一置 `interrupted`（结果可查、可提示"重发"）；`task_id` 用 ULID 且内含 session 前缀，便于人工排查与日志关联。

### P1-12 DSH `session/list` 元信息缺失的补全边界

- **现象**：DSH 只返回 `{sessionId, cwd}`。文档建议"结合本地 alias 或读取会话索引补全标题"——"读取会话索引"意味着去读 `~/.dsh/sessions` 的内部结构，这是**未公开格式**，随版本变化即碎。
- **建议**：只用两种来源：Hub 自有 alias（用户在 `hub_open_session` 传入）+ 该会话首条 prompt 的截断摘要（Hub 已存）。**不解析原生存储格式**；无标题时展示 `cwd 尾段 + 短 id`。同时 `hub_list_sessions` 加 `limit` 上限与缓存（65+ 会话时 `session/list` 的耗时未测）。

### P1-13 DSH 模型切换需要重启 adapter，与"粘性绑定/热切"表述冲突

- **现象**：4.3 与 5.1 把 `model` 写成会话级粘性且 `hub_set_session_policy(model)` 可热切；但 DSH 的 OpenRouter 能力来自**启动参数 `--patch`**，换模型组必须重启 adapter（AGY 走 `configOptions` 才是真热切，Codex 用 `turn/start` 的 `model` 覆盖是 per-turn 热切）。LLM 会以为设置立即生效，随后在同一 turn 里拿到旧模型输出而困惑。
- **建议**：能力表增加 `model_change_effective: immediate | next_turn | needs_restart`；`needs_restart` 时 `hub_set_session_policy` 返回 `restart_required: true` 并在该会话上标记"下一 turn 前重建"，重启期间 session_id 保持不变（这是 Hub 该承担的复杂度，不该外溢给 LLM）。

---

## 3. P2 精简建议（可延后 / 可砍）

1. **`worker-pool` 并发模式延后**：Phase 1 只实现 `multiplex`，并对"同引擎双 session 并发 prompt"做墙钟计时；若实测发现内部串行（§3-1 未验证项），再引入池化。同时注意 `agy --process-per-session` 是**引擎自身再 fork worker**，Hub 再叠加进程池会造成双重池化（4 个 session 变 8 个进程），必须二选一。
2. **`turn/steer`（中途插话）延后到 Phase 2**：仅 Codex 支持，属体验增强；Phase 1 用 `cancel + 重发` 就够，且 `steer` 与"审批挂起中修改指令"的交互语义复杂，早做易埋坑。
3. **写目录冲突检测降级为"告警日志"**：`git worktree` 建议属产品引导，不是架构能力；Phase 1 只保留"两个可写会话指向同一 canonicalCwd"的 warning（数据已在 P0-8 算好），不做自动隔离。
4. **不要自研会话注册表**：用 Node 26 内置 `node:sqlite`（零依赖）**单库单文件**，会话/任务/审批/消息四张表同库；不要 JSON 文件 + 内存 Map 的过渡方案（就是旧桥接丢状态的成因）。
5. **不引入 Web 框架与前端构建链**：`node:http` + 手写 8 条路由 + 单 HTML + 原生 `EventSource`；Express/fastify/Vite 都会带来 ESM 与打包的额外调试成本，与"纯只读 4 功能"不匹配。
6. **dev 期直接用 Node 26 原生 TS type stripping 跑源码**，仍保留 `tsc` 出 `dist/` 给 MCP 配置引用；装包统一 `npm.cmd`（证据已表明 `npm.ps1` 被禁）。
7. **删除或标注未经实测的数字**：如"约 300ms 内建连"（Daemon listen 是 300ms 级，但首次 `hub_open_session` 还要付 `agy 0.19s`/`dsh 1.67s`/`codex 0.42s` 的子进程冷启）。文档是后续实现的验收基准，模糊数字会被误当 SLA。
8. **砍掉 A2A/mcp-agent-mail 的借鉴面**：本机单用户场景只需 `task` 的 4 态（`queued/running/pending_approval/terminal`）与一份 append-only 消息表，不需要 Task 状态机完整建模，也不需要"文件租约"（P2-3 的告警已够）。
9. **`{harness, working_dir}` 临时目标应移除**：4.3-4 允许 `hub_send` 用 `{harness, working_dir}` 隐式建会话，与"粘性会话 + 显式 open"的语义冲突，且会绕过 P0-8 的白名单校验顺序。强制"先 `hub_open_session` 再 `hub_send`"，少一类隐式状态。
10. **状态栏与审批措辞对齐**：状态栏展示 `pending_approval` 是有用的，但必须明确"仅展示、不可操作"，避免与"Web 面板不做审批"的边界混淆；不要为面板加图表库/时间线组件，SSE 单端点分 topic 足够。

---

## 4. 进入 Phase 1 前最值得补做的 3 个定向微探针

> 仅覆盖 `phase0-evidence.md` 第 3 节中**会改变架构决策**的项；均为 30–60 分钟量级、只读、不写业务代码。

### 探针 A：DSH 单进程并发语义 + 权限触发面（决定并发模式与 `read-only` 真伪）

- **要回答**：① 一个 `dsh --profile acp` 进程内两个 `session/prompt` 并发是并行还是内部串行排队（决定 `multiplex` 够不够、要不要 `worker-pool`）；② 哪些操作会/不会触发 `session/request_permission`（决定 `read-only` 到底是安全边界还是纸糊护栏）。
- **做法**：`session/new` 建两个会话 → 并发下发两个 prompt，各自要求执行一个固定 8s 的空转命令，记录两次 `prompt` 的 wall time（≈8s = 并行，≈16s = 串行）。随后分别让子代理做：写文件、执行 shell、发起网络请求、调用一个 MCP 工具，记录每类是否出现 `session/request_permission`，以及**未出现时操作是否真的落地**（这是"漏网"的直接证据）。
- **产出**：并发矩阵（并行/串行）+ 权限触发表（4 类 × 触发/落地）。若"写文件不触发批准即落地"，则 P0-6 的 DSH 档位必须改为"由 `--patch` 工具白名单强约束"，并在文档里撤回"拦截 permission 即可只读"的表述。

### 探针 B：`agy acp` 子进程的 MCP 物理隔离（决定防递归主防线，替换不可信的 depth 变量）

- **要回答**：`--app-data-dir <临时目录>` + `--include-default-customizations=false` + `--sandbox` 启动的 `agy acp`，其 `initialize` 与 `tools/list` 中**是否还出现 `multi_harness_*` 工具**；在全隔离下 model/`configOptions`、`cwd` 读写是否仍正常（若不正常，防递归只能退回"备份-还原全局 config"这类脏方案）。
- **做法**：临时目录起 `agy acp` → `initialize` 抓 `agentCapabilities` → `tools/list` 全量比对工具名（搜 `hub_`/`multi_harness`）→ 再 `session/new` 看 `configOptions` 是否仍含 27 个模型组合 → 用 `session/prompt` 读一个工作区文件确认基本能力未损。
- **产出**：隔离配置的"可用/不可用"结论 + 需要保留的最小配置集。若 `--include-default-customizations=false` 破坏了模型或沙箱能力，则改用"每次子进程独立 `--app-data-dir` + 其中只放最小 mcp 配置"，并把该目录纳入 `<state>/tmp` 的清理流程。

### 探针 C：`codex app-server` 与打开中的 Desktop 共写 `~/.codex`（决定"第 2 层 Session"是否可用）

- **要回答**：Desktop 打开时，app-server 对 `notLoaded` thread 做 `thread/resume` + `turn/start`（含一次写文件），是否出现 `database is locked`、`thread/list` 状态是否异常、Desktop 事后能否看到该 turn。
- **做法**：Desktop 保持打开（且打开另一个无关会话）→ app-server `thread/list` 取一个 `status.type=notLoaded` 的 thread → `thread/resume` → `turn/start` 写一个小文件 → 再在 Desktop 里打开同一 thread 观察是否可见/是否冲突；重复一次"两边几乎同时 resume 同一 thread"的竞态场景（这是 P0-9 的 TOCTOU 是否发生的直接证据）。
- **产出**：共写冲突矩阵（Hub 写 + Desktop 只读 / Hub 写 + Desktop 写 / 同时 resume）。若同时 resume 会稳定损坏历史，则 §7.2 规则 3（放行对空闲历史 session 的恢复委派）必须加"Desktop 侧需显式未打开"的前置校验，并接受该校验不可完全消除 TOCTOU，用 P0-9 的冲突识别兜底。

> 附：进程树强杀（§3-5）**不作为架构探针**——它属实现验证，放到 Phase 1 第 1 天按 P0-3 的 Supervisor 方案做三个场景（父杀子 / 子自 spawn 孙进程 / Daemon 崩溃后 supervisor 自清）即可闭环，不影响设计定稿。

---

## 5. 总体评审结论

**结论：需先修订设计稿再开工（不建议带着当前稿直接进入 Phase 1）。**

核心方向（单 Daemon + 北向 MCP + 南向可插拔 Adapter、仅 Mode 1、第 2 层 Session 语义、审批单点收敛在主控对话）经 Phase 0 数据支持，**不需要推翻**；但 10 项 P0 中有 8 项是**契约与安全层的缺陷**（单实例竞态、回收语义、审批死锁、幂等缺失、三档权限错误映射、递归防护建立在不可信输入上、工作目录无白名单、stdio 污染），其中任意一项在实现后期暴露都会导致返工整个 `Hub` 核心状态机——尤其是 P0-6（`manual-approval` 在 Codex 上会让 LLM 进入"批准无效"死循环）与 P0-8（子代理可读 `daemon.json` 从而越权为主控），属于"设计层面必须先表态、否则实现者只能各凭理解"的类型。

建议的收敛动作：① 用 1–2 天把 P0-1/2/4/5/6/8 改写进设计稿（每项落成明确的契约表/状态机/映射表，而非文字描述）；② 并行跑探针 A/B/C，用结果确定 DSH 的 `read-only` 实现方式与 agy 的隔离方式；③ P0-3/7/9/10 作为 Phase 1 第 1 周的实现硬约束与 spike 验收项。完成 ①② 后即可开工，无需再做一轮完整评审。

