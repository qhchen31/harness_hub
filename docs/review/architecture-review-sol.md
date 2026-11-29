# MultiHarnessHub 架构交叉评审 · sol

评审依据为[架构定稿](./architecture-brainstorm-report.md)和 [Phase 0 证据](./phase0-evidence.md)。直接采用证据 §1–2 的版本、延迟、能力位和 OpenRouter `--patch` 结果。以下对端到端行为的判断以证据 §3 标注的验证边界为准。本文仅审阅设计，未运行探针。

## 1. P0 阻塞级问题

### P0-1 · 实例选主、端点发现和空闲退出缺少同一套互斥规则

- **问题现象与触发场景**　架构 §4.2 的「读 `daemon.json` → 探活失败 → detached spawn」是检查后执行。两个 shim 同时发现文件缺失或旧端点未响应，可各自启动 daemon。动态分配端口时，两实例都可能开始接受任务。若按 PID、时间戳或一次探活结果删除旧文件，还会遇到 PID 复用、慢启动或旧实例迟到清理新记录。最后连接断开后，空闲计时器和新连接也可能同时通过各自检查。
- **具体可落地的修改建议**　固定实例作用域为「当前用户 + 规范化运行目录」。由平台层提供随持有者退出而释放的 OS 级独占锁，例如 Windows 用户 ACL 限定的命名 Mutex，由专用线程贯穿 daemon 生命周期持有。每个候选在绑定端口、打开应用状态、启动 worker 前取得锁，败者只等待 ready 并重连。`daemon.json` 只承担发现，用同目录原子替换发布 `instance_id`、端点和进程标识，仅持锁者在核对 generation 后替换或清理。旧记录、启动超时、`WAIT_ABANDONED` 走同一恢复路径，鉴权握手同时确认目标 generation。无法确认时返回 `STARTUP_UNAVAILABLE`，禁止凭 PID 杀进程或解除别人的锁。空闲条件为零有效 shim 租约、零排队或运行任务、零待审及清理任务。认证注册、任务接纳、计时器重检与 `RUNNING → DRAINING` 由同一同步边界裁决。先接纳则取消计时，先进入 draining 则明确让 shim 等下一代。观察面板和 SSE 连接不计入主控引用。退出清理完成后才交还独占锁。 [Microsoft Mutex Objects](https://learn.microsoft.com/en-gb/windows/win32/sync/mutex-objects)

### P0-2 · Windows 的 detached daemon 不等于受监管的 worker 树

- **问题现象与触发场景**　架构 §5.3、§5.5、§7.1 同时承诺无孤儿、单次超时不连坐、按需拉起。`child.kill()`、依赖现有根 PID 的 `taskkill /T /F`、按进程名扫描都不能提供所有权保证。创建后再入 Job 会留下窗口。shim 由 GUI 启动时还可能已进入父级 Job，导致 daemon 随主控退出或 worker 无法加入预期 Job。
- **具体可落地的修改建议**　固定 Node/TS 为核心，由窄接口的 Node FFI 或发行时附带的独立 Windows 进程监管器调用 Win32，无需项目自制 C++ addon。用 `STARTUPINFOEX` 的 `PROC_THREAD_ATTRIBUTE_JOB_LIST` 创建即关联；每个 worker 故障域单独配置 `KILL_ON_JOB_CLOSE`、禁止 breakaway、禁止继承 Job 句柄，并限定 stdio 句柄继承。外置监管器以独占控制管道或进程句柄监测 daemon 死亡，及时关闭 Job。Mode 1 启动路径必须验证 daemon 能独立于首个 shim 的生命周期，父级 Job 限制导致无法实现时显式报错。生产关闭顺序为协议取消、限时 drain、终止所属 Job、确认成员退出，再解锁会话。`taskkill` 仅作人工应急。Job 只覆盖加入其成员树的进程，禁止依赖外部进程代理启动不可追踪子工具。若多个 turn 共用一个 worker 且取消未收敛，隔离该 worker，最终终止其 Job 并显式将同域任务标记 `WORKER_LOST`。需要硬性限损到一个会话时，选独立 worker 并接受相应并发容量上限。 [Microsoft Job Objects](https://learn.microsoft.com/en-US/windows/win32/procthread/job-objects) · [Microsoft 创建时进程属性](https://learn.microsoft.com/en-us/windows/win32/api/processthreadsapi/nf-processthreadsapi-updateprocthreadattribute)

### P0-3 · 原生历史可见、状态快照和写入独占是三个条件

- **问题现象与触发场景**　架构 §3.1、§3.2、§5.3、§7.2 使用 Codex `notLoaded`、AGY `IDLE` 或 Hub 内存占用判断恢复是否安全。证据 §2 证明能列历史，DSH 列表甚至只有 ID 和 cwd，Codex Desktop 是否持有或能在检查后打开同一历史仍未知。两主控用原生 ID 与 alias 同时打开，或 GUI 在 Hub 检查与 resume 之间接管，均可导致重复加载或双写。同样，SQLite 的写事务互斥无法保护原生历史文件、线程上下文或 GUI 接管。`worker-pool` 会增加共享原生存储的进程数。
- **具体可落地的修改建议**　以 `(harness, nativeStoreIdentity, canonicalNativeId)` 为唯一键，alias 先解析，统一在 Hub 内对新建、恢复、发 turn、关闭、故障恢复使用独占租约。把 `open` 返回句柄及其 worker generation 固定到真正的 native ID。`resume` 未确认或写入结果未知时隔离该 native ID，核实原生终态后才接管，禁止自动重发。对外部 GUI，要求可验证的原生独占机制，或采用**原生 GUI 退出且可维持独占的使用窗口**，待 Hub `close`、flush 并释放占用后再用 GUI 接管。只靠确认对话或一次进程检查无法消除重开竞态，缺少可靠执行窗口就返回 `OCCUPANCY_UNVERIFIED`。同构恢复还要有可信的主控原生 ID 或可证明的等价排除条件，`--caller` 只标类型。空白同构默认 `USE_NATIVE_SUBAGENT`，如保留显式例外只在 `open` 应用且继续执行其余守卫。Codex 优先单官方 app-server 复用，Hub 只通过原生 API 访问历史，禁止直写 SQLite、切换其 journal mode 或自行迁移。遇 `busy` 只对查询或原生明确尚未受理的操作做有界退避。不同历史共享桌面时能否安全写入，按微探针结果限定支持范围。 [Codex app-server](https://github.com/openai/codex/blob/main/codex-rs/app-server/README.md) · [SQLite WAL](https://www.sqlite.org/wal.html)

### P0-4 · 审批需要可信的人类授权和有终点的状态机

- **问题现象与触发场景**　架构 §4.3、§5.1、§6 中，`sync` 等最终答复而南向回调等待 `hub_approve`，主控可能手里只有一个未返回的工具调用。`async` 的 `wait(all)` 也会出现同样的环。跨 shim 用全局审批 ID、持久化 `allow-all`、靠主控 LLM 自述「用户已批准」，均无法证明人类授权或主控会话权限上限。换会话可能复用同一 shim。MCP 超时、用户中断、shim 掉线、worker 退出均可能留下回调和锁。
- **具体可落地的修改建议**　冻结统一契约。`sync` 到首个审批或等待预算耗尽就返回快照，`async` 立即返回同一格式，`wait(all|any)` 遇任一可操作审批立即返回各目标快照。每项含 `task_id`、状态、适用的 `approval_id` / `expires_at` 和下一步提示。已接纳任务的等待超时返回 `running` 等当前状态，禁止按提交失败自动重发。审批绑定主控授权主体、任务、原生 turn、worker generation、动作摘要及策略版本。人工确认须经支持并能回传人工决策的主控能力，例如已声明并经宿主确认具有人类交互的 MCP elicitation，或宿主签发的动作级授权。仅有普通工具调用时，`hub_approve` 不能自行证明人类许可，缺少可信能力则不启用提权。`allow-all` 仍受可信上限约束，重连和跨会话默认不继承升级授权。
- **具体可落地的修改建议**　以 `queued → running ↔ pending_approval → cancelling → terminal` 的等价状态机记录两个独立截止时间（审批 TTL、任务总期限），并允许正常完成直接进入终态。审批、拒绝、过期、取消使用一次性原子决议；先结算南向回调为拒绝或取消，再 interrupt 并有界等待终态。上游 `tools/call` 取消按请求归属处理，`wait` 取消只结束等待，显式 `hub_control(cancel)` 才取消已有任务。主控断连或身份无法连续验证时立即撤销待审与可写任务；只读任务如允许继续，须受总期限约束。没有确认停止就按 P0-2 隔离或终止 worker，保留不确定结果，避免晚到事件复活旧轮次。Phase 1 须先落地默认拒绝、终态和回收契约，人工提权界面可以随后交付。 [ACP Prompt Turn 与取消](https://agentclientprotocol.com/protocol/v1/prompt-turn) · [MCP Elicitation](https://modelcontextprotocol.io/specification/2025-06-18/client/elicitation)

### P0-5 · 权限回调覆盖率与 AGY 递归阻断均未形成强制边界

- **问题现象与触发场景**　架构 §5.1–5.2 把 DSH 拒绝 `session/request_permission` 当成强只读，把 AGY `mcpServers: []`、sandbox 旗标和环境深度当成物理禁用。证据 §2.2 没有 DSH 只读模式，§3.1 未验证所有修改行为是否经过回调。AGY 的默认定制项可能来自全局或工作区。任一同用户 worker 若能访问控制凭证或启动带顶层身份的 shim，环境标记不足以证明调用来源。Codex 启动实测只证明本次所屏蔽的配置有效，未证明每个恢复目录的有效配置都符合要求。
- **具体可落地的修改建议**　适配器公开 `effective_policy` 与强制来源，运行时取用户已授权上限、会话策略和实际隔离能力的交集。Codex 绑定原生 sandbox 并核对生效，AGY `plan` 仅作行为提示，DSH 回调只作附加拒绝。DSH/AGY 要接纳默认只读 turn，须有可验证的原生沙箱或 OS 边界，覆盖直接文件 I/O、命令、进程子代及可用插件，且区分允许写的原生历史/必要运行时状态与禁止写的用户文件和控制目录。保留狭窄状态写入面，隔离凭证和配置变更，审定 MCP、自定义工具及外部副作用能力。达不到返回 `POLICY_UNENFORCEABLE`，保留已可安全提供的发现能力，禁止自动降级。历史回写能力如果与隔离冲突，先明确适配器支持矩阵再开放发送。
- **具体可落地的修改建议**　AGY 使用明确限定的启动配置与受控定制目录，按二进制和配置版本核对默认定制关闭、全局/工作区 MCP 来源，以及新建和恢复的实际工具集合。隔离范围内须验证仍能发现和回写原生历史。DSH 保持 ACP profile 和已验证的 `llm-pi-ai` 最小补丁，Codex 对最终有效配置实行允许清单。子进程不得获得北向凭证或访问只准顶层主控使用的控制端点，通过独立 OS 权限边界或可信宿主绑定落实。派生深度由 Hub 根据可信接入途径判定，`DEPTH=1` 仅供诊断。生效配置或访问隔离无法核实的子进程禁止接单。 [Microsoft Job Objects 的覆盖边界](https://learn.microsoft.com/en-US/windows/win32/procthread/job-objects)

### P0-6 · 本机控制面、浏览器读面与文件系统需要各自的信任边界

- **问题现象与触发场景**　架构 §4.1、§4.2、§5.4、§5.5 只有 loopback、Bearer 和路径归一化的方向，未给出凭证可见范围、浏览器鉴权和文件访问授权的规则。回环地址允许其他本机进程连接。DNS Rebinding、跨站请求、日志内容渲染均可能暴露对话或影响浏览器会话。同一目录可有多种拼写，符号链接或 junction 的目标也可能在校验后改变。
- **具体可落地的修改建议**　shim → daemon 优先走具用户 ACL 且隔离 worker 的命名管道，Unix 对应私有目录的 Unix socket。若保留 loopback RPC，仅使用与浏览器隔开的控制路由、每代凭证及可信主控绑定，禁止 cookie 鉴权和 CORS，严格限制请求方法和类型。`daemon.json` 无需携带可供所有客户端复用的明文控制权，凭证通过受保护通道下发。Web 独立只读 origin，严格匹配字面 `Host` 含端口，拒绝非法 `Origin` 和跨站 Fetch Metadata，`Origin` 缺失仍须正常鉴权。使用一次性短期口令经同源、限类型 `POST` 建立 `HttpOnly`、`SameSite=Strict` 读会话，校验 Origin 并拒绝跨站提交。只读 cookie 不能访问控制面，SSE 和导出也要鉴权。种子口令不进请求 URL、日志、导出或 Referer。所有用户输出以纯文本渲染，使用 CSP、`frame-ancestors 'none'`、`no-store` 和下载附件响应。只读面不提供目录浏览或接收由客户端提供的文件名作为服务器路径。 [MCP SDK 本地 HTTP Host 与 Origin 规则](https://py.sdk.modelcontextprotocol.io/run/deploy/)
- **具体可落地的修改建议**　`working_dir` 以用户允许的实际根目录为基准。仅 AGY 历史元数据分支按受限语法转换 `/e%3A/...`，解码一次且保留原值供诊断；北向 Windows 接收明确的盘符绝对路径。拒绝相对/盘符相对、未授权 UNC、设备路径和不支持的 URI 形式。归一化后解析真实目标并按卷和路径组件检查包含关系，避免字符串前缀授权。恢复时比较原生 cwd，默认不允许换根，也对 `additionalDirectories` 和文件/终端代理应用同一授权。对 reparse point 或目录替换使用受控根和按句柄校验；无法在南向按句柄保持绑定时，实际 I/O 仍由沙箱兜底。`cwd` 只决定起始目录。 [Microsoft Reparse Point Operations](https://learn.microsoft.com/en-us/windows/win32/fileio/reparse-point-operations)

## 2. P1 重要改进项

### P1-1 · 固定七个入口，消除别名猜测和重复派单

- **问题现象与触发场景**　架构 §4.3 的第六项拆开即变成八个工具；`targets` 中的 ID、alias、临时对象与数组有多条创建路径。`open` 超时、广播部分接纳或 `send` 响应丢失后，LLM 容易原样提交并重复写入原生历史。
- **具体可落地的修改建议**　保留 `list_harnesses`、`list_sessions`、`open_session`、`send`、`wait`、`policy_and_approve`、`control` 七个 `hub_` 入口。第六项用 `action=set_policy|approve` 的互斥 schema，设策略与审批分别鉴权。`send` 接受扁平 `session_ids[]`，单播为一项；仅 `open` 可新建/恢复，list/open 回传可复制的 Hub ID 与分开的 native ID。`control` 用动作区分任务与会话 ID，最小支持 `cancel`、`close`；`wait(timeout_sec=0)` 就是状态查询。`open/send` 带调用侧可保留的 `request_id`，shim 传输重试复用它，同主体、同 ID、同参数返回原记录，参数不同返回冲突。广播逐项返回 `accepted` 或错误，并去重同一目标。响应固定提供 `code`、`retryable` 和简短的 `next_action`，例如 `SESSION_BUSY`、`USE_NATIVE_SUBAGENT`、`APPROVAL_EXPIRED`、`OUTCOME_UNKNOWN`。常规续聊只需 ID 与 prompt，模型、cwd、权限留在会话内。`hub_approve` 是审批动作的语义名称，实际调用为上述工具的 `approve` 分支。

### P1-2 · 调度容量和原生模型配置需要绑定到 worker

- **问题现象与触发场景**　架构 §5.3、§7.1 由会话锁直接推出完全并行。即使进程能接受两个请求，也可能内部串行、模型设置跨会话串扰，或迟到更新落入下一轮。透明池切换若迁移正在 prompt 或待审的会话，还会失去协议回调归属。并发写仅对相同 cwd 报警会漏掉重叠目录和共享 Git 元数据。
- **具体可落地的修改建议**　每个适配器声明实测的进程内并发、进程间共享存储条件和取消粒度。DSH 若单进程串行且共享存储行为通过验证，再给不同 native ID 分配不同 worker；未验证的共享场景返回容量受限。会话固定在 worker generation 上，迁移仅在无活跃 turn、审批且原生状态已安全关闭时允许。限额覆盖排队、轮次和待审，状态区分已排队与真正运行。需要写时对实际授权写根及祖先/后代重叠做保护，同仓库共享元数据要么禁止并发修改，要么验证隔离；独立 worktree 不能自动解决所有 Git 元数据并发。恢复后先核对有效模型、effort、cwd 与权限，再接纳首个 turn；变更在轮次边界生效，失败保留旧策略或返回 `CONFIG_NOT_APPLIED`。

### P1-3 · `HarnessAdapter` 应抽象意图与结果，协议与 OS 细节由边缘收口

- **问题现象与触发场景**　架构 §4.1、§5.5 容易把 ACP 的 resume/load、DSH 的 JSON 字符串模型名、Codex 的 thread/turn/item、Claude SDK 的回调方式压成一套 ACP 字段。恢复重放有机会混入新轮输出。Windows URI、可执行文件发现、Job 和 Unix 进程组语义也不宜进入适配器通用契约。
- **具体可落地的修改建议**　协议边界只暴露发现、打开、应用会话配置、开轮、事件流、取消及释放，辅以按运行时协商的能力表（原生恢复、历史可见性、占用是否可信、模型配置作用域、有效权限、取消粒度）。能力未知即明确标 `unknown`。区分历史回放与新轮事件，交给适配器关联原生请求 ID、turn ID 和 worker generation。Codex 的生成类型与版本检查放其私有模块，DSH/AGY 只共享 ACP 传输与解析。Claude 可走 ACP 或 SDK，保持同样意图层。平台接口管理 spawn、退出观测、监管树与路径授权，Unix 进程组的保证须按实际平台定义。恢复提示使用结构化 `native_id`、`cwd` 和可选已核验命令；对于未核验的示例 flag 先复制原生 ID 与 cwd。

## 3. P2 精简建议

### P2-1 · Phase 1 先给出有界的工具表和容量

- **问题现象与触发场景**　架构 §4.3、§7.1 把所有模型枚举、通用 worker-pool、运行时重载和 `steer` 一次铺开，会增加冷启动、MCP schema 体积与中途状态组合。
- **具体可落地的修改建议**　`list_harnesses` 默认返回摘要，调用方按 harness 请求模型详情，缓存静态能力。保留满足已验证并发所需的每适配器固定容量，暂缓通用弹性池、`restart_adapter` 和中途 `steer`。主控仍可通过正常 `send` 完成多目标并发。

### P2-2 · 历史与观察功能先做最小存储

- **问题现象与触发场景**　架构 §3.2、§4.1、§5.4 的 DSH 私有索引补标题、SSE 重放和多格式流处理，会让 Phase 1 耦合原生存储与复杂日志状态。同步长事务或积压的浏览器写缓冲还可能阻塞任务和审批。
- **具体可落地的修改建议**　DSH 先用原生 ID 与 cwd 展示，轻量别名按需添加。原生会话仍归各 harness，Hub 自有存储只保留会话映射、最小策略/任务结果与需展示的 Prompt/Reply，设置有限保留期和导出上限。审批连接与回调只活在当前 generation。Web 延至 Phase 2，四项功能保持原样，先用有界快照或有限缓冲 SSE，慢客户端可以重取，暂缓无限重放和历史索引。明确 `docs/` 为文档目录，修正架构 §5.5 的 `docx/`。

## 4. 进入 Phase 1 前最值得补做的三个定向微探针

以下只覆盖证据 §3，全部是待执行的验证设计。

| 微探针 | 最小观测 | 决策门槛 |
| --- | --- | --- |
| **DSH 单进程并发与回调覆盖**（§3.1） | 用两个测试 session 同时提交可辨识请求，记录开始、首个输出、结束及有效模型；在临时测试目录用无敏感内容的代表性文件和命令操作记录权限请求与最终文件状态。 | 存在重叠且配置不串扰才选 `multiplex`。若串行，池化须满足共享存储条件。若发现未经回调的写入，判定回调无法单独实现 `read-only`；样例全部经过回调也不能证明完全覆盖。 |
| **Codex Desktop 与官方 app-server 共享原生状态**（§3.3） | 在可丢弃的本机原生测试历史上，先让 Desktop 与一个 app-server 对不同测试 thread 产生相近时段的正常写入，观察 `busy`、丢失或重排以及重开可见性；对同一 thread 只比较 GUI 打开前后的独立状态可见性，避免主动向同一历史双写。 | 不同 thread 只有在无丢写且锁失败可判定时，才放行该已验证并存形态。若占用状态无法可信判定，维持 P0-3 的独占窗口。观测到状态可见仍不足以代替原生排他机制。 |
| **Windows Mode 1 选主与进程所有权**（§3.5） | 用最小夹具并发启动两个 shim，覆盖启动中途退出、旧发现记录、空闲边界重连；用受监管 worker 及测试子代验证首 shim 退出时 daemon 存活、daemon 或监管器退出时 worker 树回收，并观察宿主 Job 约束。 | 同一实例域只允许一个 generation 接活；空闲竞态中要么接入当前代要么等下一代；退出后无所属测试子代残留。父级 Job 或创建条件无法满足则阻断受影响入口。 |

证据 §3.2 的 AGY 定制剥离仍是其适配器开放 turn 的条件，未核实期间按 P0-5 关闭接单。§3.4 的恢复后切模型与 GUI 回写列为适配器验收条件。预开工优先级给了会改变整套生命周期、强只读实现和原生并发策略的三项。

## 5. 总体评审结论

**需先修订设计稿再开工。** 开工前应明确单实例选主和进程监管，冻结原生会话占用与审批状态机，并为默认只读和子进程隔离定义可执行的放行及拒绝条件，因为 Phase 0 的握手与历史列表结果尚未覆盖这些保证。
