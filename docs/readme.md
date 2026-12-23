# AUTO-ACL

> 状态：当前版本 `0.1.1`，未安装或启用到任何 DSH profile。本仓库提供独立插件源码、说明与测试；“文件存在”不等于已经安装或生效。`.tgz` 构建产物是本地未跟踪文件，不随仓库跟踪。

AUTO-ACL 是一个仅面向 Windows 的 DSH Host-only bundle。在 `workspace-write` 会话准备执行受限本地工具前，它为权威工作区根目录补齐一条目录级、非继承的 `WRITE_OWNER`（`TakeOwnership`）ACE。v0.1.1 通过 DSH 的 Agent 与会话事件按 Session、按当前根目标一次性触发准备；写后验证与失败回滚仍通过同一个目录句柄和原始安全描述符字节完成。它只做这一项前置准备，不是第二套沙箱。

## 功能边界

- 只处理 `win32` 上权威 `sandboxPolicy.resolve({ session })` 给出的 `workspace-write` 根目录。其他模式、远端执行宿主和非 Windows 平台不准备。
- 只尝试补 `WRITE_OWNER`，不改 DSH 权限模式，不改所有者、组或 SACL，也不写 Low 完整性标签、capability SID、`Everyone` deny 或额外临时目录授权。**Low 完整性标签仍由 DSH 在首次真实沙箱执行时物化**；AUTO-ACL 只在首次判定 `workspace-write` 或切换到新的 ws 根目标时做一次 `WRITE_OWNER` 前置准备。隔离、授权范围、受限 token 与目录策略仍由 DSH 宿主负责。
- 不自动撤销以后由宿主或用户修改的 ACE，不自动清理备份，不主动“修复”宿主权限。
- Windows PowerShell 5.1（`powershell.exe`）是 ACL 实际执行解释器；脚本要求 `FullLanguage`。启动时清除继承的 `PSModulePath`，使 5.1 会话不从外部继承的模块搜索路径加载模块、保持执行环境可预测；该清理独立于生产脚本具体调用哪些 API。随后加载纯 ASCII、C# 5 兼容的 `bin/workspace-acl-dacl.cs`。执行策略、ConstrainedLanguage、域策略或管理员安全软件仍可能阻止运行。
- `index.js` 仍导出 `name = 'auto-acl'`、`inject = ['sandboxPolicy', 'tools']` 与 `apply(ctx)`；可选 `workingDirectory` 服务只通过 `ctx.get('workingDirectory')` 读取，不加入必需 inject。
- 没有 `Config`、依赖、peerDependencies、构建脚本或安装脚本。`package.json` 版本为 `0.1.1`，`files` 不包含本地维护文档 `AGENTS.md` 与 `改良方案.md`。
- 低完整性旧文件/旧 Medium 目录的遗留问题只记录在本地维护文档 `改良方案.md`（不随仓库发布），不是 AUTO-ACL 的功能，本仓库也不声称修复它。

## 触发与 Session/根目标状态机（v0.1.1）

插件在 `mountWorkspacePreparation(ctx, options)` 的单个 `ctx.effect` 内创建低层 `preparation`、每 Session `WeakMap`、`activeTriggers` Set、`closing` 状态和幂等 disposer。所有可变状态都在该实例闭包内，没有模块级可变状态。仅 `win32` 注册监听；同一 effect 依次注册 `agent/created`、`agent/disposed`、`session/event`、`tools/execute`。

### 轻量模式与远端判断

- 当前模式只读 `sandboxPolicy.overrideOf(session) ?? sandboxPolicy.defaultMode`；仅用于判断，不解析根。
- 只有确定当前为 `workspace-write` 才调用权威 `sandboxPolicy.resolve({ session })`；根始终来自该 resolve，不来自模型/工具参数或事件 cwd。
- 远端判定为 `ctx.get('workingDirectory')?.host(session) !== undefined`；没有该服务按本地处理。`exec.host !== undefined` 始终视为远端执行调用。

### 每 Session 的目标

- Session 状态包含仅存权威根的 `targets` Map、仅存“首试 resolve 失败且尚无权威 key”目标链的 `provisional` Map、当前 `active` target、当前提示与递增的激活代次 `version`。任何改变或失效 `active`/`cwdHint` 的操作（root change 失效、事件/ensure 激活、切换既有目标、更新提示）都推进代次。每个 Target 记录权威 key（provisional 尚无则 `null`）、`preparing`/`ready`/`failed` 相位、已尝试次数（最多 2）、共享 Promise、最后错误和捕获的 policy。`state.targets` 的 key 只来自权威 resolve 的 `workspaceRoot`；事件 cwd、`workingDirectory.get` 或会话根提示绝不写入 `targets` 成为别名，也绝不替代 `sandboxPolicy.resolve({session})` 或作为 ACL 路径。同一 hint 若同时有权威 `targets[hint]` 与旧 provisional，查找先命中权威 target；清理 provisional 只删除仍指向该目标且 key 匹配的项。
- **`agent/created`**：`source` 为 `startup`、`resume`、`fork`、`subagent` 均同样处理，不按来源过滤。closing 或远端直接返回；本地创建/获取状态并读轻量模式；非 ws 立即返回，不 resolve、不运行、不阻塞 Agent 创建。ws 时启动并等待当前根目标，等待循环每次醒来都重新读取 `state.active`：preparing 继续等待、ready/failed 正常返回、active 变为新根 C 则跟随 C；active 为 `null` 时重新判断 remote/轻量模式，只有仍为本地 ws 才触发/等待。closing 后正常返回；内部错误全部吞掉，Agent 创建始终成功。
- **`sandbox/mode`**：只处理已有 tracked 状态；`data.mode` 非 ws 忽略。ws 时仅当 `active === null`、非远端才触发当前根；权限切走/切回、active 已 preparing/ready/failed 均不重触发。
- **`workspace-root/change`**：先递增代次并令 `active = null`，使旧当前根失效。若 `event.data.host !== undefined` 或当前会话为远端，清空当前提示且不本地触发。否则更新当前提示；仅当当前轻量模式为 ws 时立即解析/启动当前根目标，非 ws 时只失效，等后续 `sandbox/mode → workspace-write` 才按当时根触发。该失效即使最终让 `active` 保持 `null` 也会推进代次，因此同步重入期间旧 `resolve` 外层返回后不能误认自己仍拥有激活权。
- **`agent/disposed`**：从 WeakMap 删除该 Session 状态。已启动 trigger 仍由 `activeTriggers` 排水，但不再回写可见 Session 状态。
- 未跟踪 Session 的会话事件（初始权限 pin、seed、旧事件）忽略。HMR/重挂载后，已有 live Session 没有新的 `agent/created`，由第一次本地 ws 工具调用走 unknown fallback 触发。

### 两次尝试与根复用

- 每个新根目标最多两次尝试，初始失败立即开始第二次，无延迟。每次调用低层 `preparation.prepareWorkspace(policy)`，默认每次尝试超时 **30 秒**，最坏约 60 秒。
- 首次 resolve 成功即保存 policy；若 prepare 失败，第二次重试复用该捕获 policy，即使期间权限切到非 ws 也不会把它变成 no-op 成功。
- 首次 resolve 抛错也算一次尝试失败，此时尚无权威 key，目标只记录在 `provisional`（以实际 hint keyed，绝不放入 `targets`）。第二次重新读轻量模式并重新 resolve；若第二次时模式已非 ws，不调用 `prepareWorkspace`、不标 ready，按失败终态处理。provisional 同 hint 重复事件/工具复用，不重试。
- 第二次 resolve 成功得到权威 key 后、任何 `prepareWorkspace` 之前先查 `targets`。若命中既有权威 target：不调用 prepare、不新增其尝试、不改其状态；清理该 provisional 映射。若 provisional 仍是 `active`，才把 `active` 切到既有 target 并更新当前提示为该权威 key；若新根 C 已使 `active` 指向别处，则绝不改动 C 的 `active`/提示。等待 provisional Promise 的工具得到既有 target 的 ready/failed 结果（既有仍 preparing 时等待其结果再同步）；failed 保留既有 target 的原始最后错误，不拿 provisional 的首试 resolve 错误替代。
- 若第二次 resolve 成功且 `targets` 无既有 key：清理 provisional 映射，把该目标权威化（`key = policy.workspaceRoot`、`targets.set(key, target)`），再以该 policy 执行第二次尝试；仅当它仍是 `active` 时更新当前提示。若期间新根 C 已激活，旧链只完成自身与旧权威 key 缓存，完成时不覆盖 C 的 `active`/提示。若第二次 resolve 仍无可用权威 key 字符串，则保持 provisional、不进入 `targets`。
- 首次 resolve 是同步调用，可能在返回前同步触发 `workspace-root/change(C)` 等事件。调用前捕获 `startVersion` 与 `startActive`；返回后只有 `state.version === startVersion && state.active === startActive` 才获得本次激活权。即使重入后 `active` 仍为 `null`（例如根变化落在非 ws 或远端），代次变化也足以让外层放弃激活/提示写入，不能只判断 `active !== null`。
- 首次 resolve 的三个出口都受代次保护且不泄漏后台工作：① 成功且无既有 key：仍把目标存入 `targets[权威A]` 并后台启动（最多其正常两次尝试），但仅版本未变时设为 `active`/更新提示；重入 C 时 A 继续在后台结算且可缓存复用，不抢占 C。② 成功命中既有权威 A：仅版本未变时 attach 既有 target；否则不改 A 或其他当前状态，返回当前 `active`。③ 首次 resolve 失败：仅在版本未变时建立并激活 provisional；若已重入 C，则可保存 provisional 并按原规则后台执行最多两次尝试，但绝不覆盖 C 的 `active`/提示，也不把它作为外层调用者的等待目标。所有后台 A/C 链都由 `activeTriggers` 跟踪，Promise 始终结算，无 unhandled rejection。
- 工具与 `agent/created` 启动/等待目标后不能继续信任旧目标引用：每次从 `await target.promise` 醒来都重新读取 `state.active`。若当前已是新根 C，则跟随 C：preparing 继续等待，ready 后工具才 next，failed 按 C 的原始错误与当前模式门禁（不会因旧 A ready 放行）；`agent/created` 对 C 的 ready/failed 都正常返回。若 active 为 `null`，重新判断 remote/轻量模式：非 ws/remote 放行，仍本地 ws 则重新触发/等待当前根。只有稳定 ready 每次直接走 O(1) 快路径；循环仅出现在非 ready、等待重入或失效路径。
- 成功：`phase = ready`、`error = null`（attempts 为 1 或 2）。两次失败：`phase = failed`、`error = 最后错误`。target Promise 始终 resolve，不向事件或 Agent 创建传播拒绝。
- 缓存复用只允许：hint 恰等于已有权威 key 时可直接复用该 target；或命中尚未权威化的 `provisional` 目标（同 hint 不重试）。其他 hint 必须重新 resolve 权威 key，再按该 key 查/建；resolve 得到 key 与 hint 不同时，不把 hint 写入 `targets`。因此先 resolve(A) 但实际 hint=H 时，随后根变化 H 并 resolve(H) 会独立解析/准备，不会误用 A（A ready/failed/preparing 均如此）；非 ws 根变化只失效，之后切 ws 同样重新按权威 resolve。
- 同一 Session 同根重复事件或工具复用已有 preparing/ready/failed target，绝不新增尝试；失败的同一根不因权限切换或工具调用重试。`workspace-root/change` 到真正的新根会创建独立新目标（旧根 ready 或 failed 都不阻挡），切回旧根命中旧 target：旧根 ready 直接可用，旧根 failed 保持门禁，不重试。新根 resolve 失败两次后，后续真正更新根仍可重建新目标，不会被旧失败阻挡。

### 工具调用守卫

`tools/execute` 按以下严格顺序处理：

1. 无 Session、`exec.host !== undefined`、或工具名不是 `run_code`、`pwsh`、`bash`、`pwsh_persistent`、`bash_persistent` → 立即 `next()`；此规则优先于 closing 等任何状态。
2. `closing` → 拒绝 `AUTO-ACL workspace preparation is closing`，不 next。
3. 取 Session 状态；untracked 且远端直接 next 不建状态；否则建 deferred 状态。
4. **ready 快路径**：若当前 `active.phase === 'ready'` → 立即 `next()`。该路径不调用 `sandboxPolicy.resolve`、`overrideOf`、`defaultMode`，不访问 `workingDirectory`，不触碰 fs/lstat/readdir、ACL helper 或 runner；只做 skip 字段检查、WeakMap get、phase 比较与 next。
5. `preparing` → 等待当前 target Promise 后重新读取 `state.active`，不直接沿用旧引用。若期间 active 已切到新根 C，则跟随 C：C preparing 继续等待，C ready 才 next，C failed 按 C 的错误与当前模式门禁；closing 则报关闭错误，不 next。
6. `failed` → 仅读当前轻量模式：当前 ws 抛该 target 的人工门禁错误、不 next、不重试；当前 read-only/`danger-full-access` 等非 ws 则 next 放行。
7. deferred/unknown 或 `active === null`：远端 next；非 ws next（不 resolve、不准备）；ws 启动并等待当前根目标后回到循环顶部重新判断。若首次 resolve 同步重入新根 C，则按 C 的状态处理；若同步重入仅使 active 为 null 且模式变成非 ws/remote，则放行；若仍本地 ws 则按当前根继续等待/触发，不重复旧 resolve。若当前目标失败时权限已切走非 ws 则 next 放行，仍 ws 则门禁、不重试。
8. 工具调用不因 ready 根重读/重解析策略或文件系统，也不自行监听工具期根变化；新根只由 `workspace-root/change` 改变当前目标。

两次失败后的门禁错误包含完整文本（`<最后错误文本>` 为低层原始最后错误）：

```text
AUTO-ACL workspace preparation failed after 2 attempts; manual intervention is required before using local workspace-write tools in this session. Last error: <最后错误文本>
```

实现不注册工具、不注入提示、不调用模型、不输出 console 日志；只有失败门禁会让原工具调用失败（可能引起模型重试的间接 token 成本，这是错误路径既有影响）。

### 关闭与 HMR

- disposer 幂等：先置 `closing` 并停止四个监听，再 `await preparation.close()` 排空低层已启动 Promise，再等待 `activeTriggers` 结算整条重试链。closing 后不启动新 trigger 或第二次尝试；已经启动的第二次尝试继续等待结算；失败也被吸收，不会让 disposer reject。
- closing 后进入工具钩子的非 skip 本地调用按顺序第 2 步拒绝关闭错误；先前已经在等待 preparing 的调用在醒来后也因 closing 拒绝，不错误 next。skip 调用仍直接 next。
- ready 后不重新做 realpath/reparse/ACL 检查；没有 `workspace-root/change` 证据时，工具不静默检查根变化。

## ACL 决策与写入（v0.1.0 已验证底层，v0.1.1 保持）

### 1. 根目录与重解析点

要求权威 `workspaceRoot` 是非空绝对路径；用注入的 `fileSystem.realpathSync.native` 解析真实路径，再对调用给出的原始路径及祖先检查 junction/symlink。根路径本身经过重解析点会拒绝。为兼容当前 Node 上 `lstatSync` 把 junction 报成目录的行为，真实路径与原拼写不一致时会核对父目录项是否为符号链接/junction，不按 8.3 短名或大小写变体误判；若无法枚举父目录，按 fail-closed 拒绝。

`createWorkspacePreparation` 及其全部旧导出/低层语义保留。`prepareWorkspace` 不是 `async`，同一实例同一真实根的并发调用共享 pending Promise，成功后缓存；不存在根、注入 `realpathSync.native`/`lstatSync` 抛错等同步失败都变成 `Promise.reject(error)`，错误对象原样传递。

### 2. 原始读取与 DACL 状态

先通过只读句柄 `OpenRead`（`READ_CONTROL`）调用 `GetKernelObjectSecurity(OWNER|DACL)` 取原始自相对字节，`finally` 释放。buffer 仅在错误码 122 且所需长度增长时扩容；上限 1 MiB，长度异常、重试不稳定或结构异常均 fail closed，报 `Invalid DACL descriptor ...`。

`Inspect` 得到 `State`、原始控制位、Owner SID、原始 Access SDDL、插入索引与逐 ACE 原始字节快照：

- **`null`（NULL DACL）**：`SE_DACL_PRESENT` 置位但 DACL 指针为 NULL。语义是 Everyone 全权 Allow，工作区直接 `ready`；不写 ACE、不写收据，不要求所有者是当前用户。
- **`missing`**：缺少 `SE_DACL_PRESENT`。不是 NULL DACL；决策 fail closed：`Unsupported DACL state: SE_DACL_PRESENT is not set...`。
- **`empty`**：present 且 0 个 ACE。当前用户拥有时允许准备并在 index 0 插入；非当前用户所有时仍 `foreign-owner` 拒绝。
- **`nonempty`**：present 且至少一个 ACE；只在满足下列限制时继续决策。

### 3. 控制位、ACE 类型与 canonical 顺序

- 必须置位 `SE_SELF_RELATIVE`。只读检查允许 `OWNER_DEFAULTED`（仅原生实际返回时）、`SE_DACL_PRESENT`、`AR`、`AI`、`P`；其他位（组/DACL 默认位、`UNTRUSTED`、`SERVER_SECURITY`、任何 SACL 位、`RM_CONTROL_VALID`、未知位）报 `Unsupported DACL control flags ...`。
- ACE 仅支持普通 `ACCESS_ALLOWED(0)` 与 `ACCESS_DENIED(1)`；其他类型或已知掩码（`OI|CI|NP|INHERITED|IO` = 0x1F）之外的 AceFlags 报 `Unsupported DACL ACE type ...`。
- 非空 DACL 必须 canonical：显式 Deny → 显式 Allow → 继承 Deny → 继承 Allow；逆序报 `Non-canonical DACL ACE order ...`。AUTO-ACL 绝不排序、合并或改旧 ACE。
- 有效权限只从 Inspection ACE 快照计算：跳过 `InheritOnly`，当前 SID 或 `WindowsPrincipal.IsInRole` 命中才生效，Deny 优先，掩码必须含 `WRITE_OWNER`。已有有效 Allow 直接 `ready`；显式有效 Deny 拒绝并保持 `Explicit effective denial of WRITE_OWNER...`；需要新增且所有者不是当前用户时保持 `Workspace is not owned by the current user...`。

### 4. 可写状态与 AI/P/PAI

只读预决策 `needs-preparation` 后才打开写句柄 `OpenWrite`（`READ_CONTROL|WRITE_DAC`）。同一句柄重新读基线并重新完整决策；若此时 ready 则只输出 ready，不写收据/ACL；denied/foreign-owner 抛对应原因。

- 普通 `SELF_RELATIVE|PRESENT`、`AI`、`P`、`P|AI`（PAI）可进入写事务。
- 含 `AI` 时发送给 `SetKernelObjectSecurity` 的请求副本临时置 `AR`；内核读回保留原 AI/P，AR 不持久。回滚写回使用同一规则。
- 基线含 `AR` 或 `OWNER_DEFAULTED` 只读可检查，但在生成收据前拒绝（`Unsupported DACL control flags ...`），因不能证明精确可逆；不写收据、不进入 ACL 写入。

### 5. 严格新增、写后验证、回滚

- `AddExplicitWriteOwner` 构造 `CommonAce(AceFlags.None, AccessAllowed, 0x80000, sid, false, null)`，严格 mask `0x80000`、无 `SYNCHRONIZE`/继承 flags/回调/opaque；插到首个 inherited ACE 前，否则末尾（空 DACL index 0）。updated 由 `RawSecurityDescriptor`/`RawAcl.InsertAce`/`GetBinaryForm` 构造，但精确解析/验证/回滚由 helper 自写原始结构检查与逐字节比较完成，不把托管合并规则或 SDDL 文本当精确 oracle。
- 生成 updated 后先同句柄 `EnsureBaseline`（不一致报 `DACL baseline changed before write; refusing ACL preparation.`），才创建收据，再 `ApplyVerified`；写前再次 `EnsureBaseline`。`ApplyVerified` 只在同一个传入句柄上完成写前检查、`SetKernelObjectSecurity(DACL_SECURITY_INFORMATION)`、写后原始读回验证、回滚写回与回滚读回验证，从不按路径重开。
- `VerifyWrite` 要求写后 ACE 数 = baseline+1；旧 ACE 逐项原始完整字节与顺序一致；新 ACE 在预期索引的完整 raw 精确等于预期 CommonAce；控制位符合可写预期。索引错、mask 如 `0x180000`、继承/inherited/IO/OI/CI/NP、类型/SID 错、旧字节/顺序变、控制位变均失败。
- 写失败 `WRITE_OWNER write failed: ...`；验证失败 `WRITE_OWNER verification failed: ...`；两者都会尝试同句柄写回 baseline 并同句柄读回 `VerifyRollback`（控制位、状态、数量、逐 ACE 原始字节顺序完全一致）。仅确认恢复后注明 rollback restored and verified。
- 回滚写失败报 `WRITE_OWNER rollback failed: ...`，回滚读回/比较失败报 `WRITE_OWNER rollback verification failed: ...`；均包含原始错误并明确 `workspace ACL state is uncertain`。成功才输出 `prepared`。

## 备份目录、收据与超时

- 目录 `<DSH_HOME>/AUTO-ACL/acl-backups`。`workspaceBackupDirectory(source)`：`DSH_HOME` 为 `undefined`/`null`/`''` 回退 `<os.homedir()>/.dsh`；非空非字符串或非绝对路径（`relative-home`、`C:relative`、空白）抛 `Invalid DSH_HOME: expected an absolute path`；绝对路径照旧。
- `preparationSpawnSpec` 可同步抛；`runPreparation` 在 Promise 内校验并返回 rejected Promise 且不 spawn。spawn 参数与超时诊断使用同一 helper；`PREPARATION_TIMEOUT_MS = 30_000` 是每次尝试的超时，v0.1.1 mount 每目标最多两次尝试，最坏约 60 秒。
- 文件名 `<GUID>.json`，PS5.1 `Set-Content -Encoding UTF8` 写 UTF-8 BOM。只有 `needs-preparation`、updated 生成且写前 `EnsureBaseline` 通过后、实际写入前才生成收据；ready/拒绝/不可逆写前失败不生成。
- 字段：`workspace`、`userSid`、`dacl`、`added = 'WRITE_OWNER (directory only)'`、`schemaVersion: 1`、`plugin: 'AUTO-ACL'`、`createdAtUtc`。`dacl` 是实际原生基线 `Inspection.DaclSddl` 的 Access SDDL（不含 SACL）。
- 收据仍非原子写入，没有校验和、写后 DACL 或回滚结果字段；收据后进程崩溃或被 kill 需人工对照。旧 `dsh-ops` 路径与旧收据不接触、不迁移。

## WSL 路径边界

`Get-AutoAclWorkspaceNtfsState` 的正则未改动；按路径拼写分类，不是文件系统能力探测。命中只输出 `ready`（没有 NTFS ACL 可准备，不代表授予 NTFS WRITE_OWNER）：

- 接受 `\\wsl.localhost\...`、`\\wsl$\...`；可带可选 `\\?\UNC\` 前缀；大小写不敏感。
- host-only 的 `\\wsl.localhost\` 与 `\\wsl$\` 也返回 `wsl-redirector`。
- 不接受 `\\wsl.localhost.evil\...`、普通 UNC 或本地盘。

## 已知限制与未验证项

- v0.1.1 **未安装到任何 DSH profile，未完成真实 DSH 宿主事件集成验证**；挂载状态机由纯 Node 假 ctx 多事件测试覆盖，不宣称已在实际 Agent 生命周期或 UI 验证。
- 只支持 Windows、`workspace-write` 与当前权威根；不处理 `additionalWritableRoots` 的批量准备，也不为不同 Session 共享新的显式 ACL 状态。
- 单次尝试 30 秒，最多两次，最坏约 60 秒；超时会 kill 该次 PowerShell 子进程但 ACL 状态可能未知，收据后崩溃需人工核对，成功返回也不自动撤销 ACE。低层 `close()`/disposer 不 kill 已启动子进程、不加按调用取消。
- ready 后 mount 为 O(1) 快路径，有意不再 realpath/reparse/ACL 复检、不读策略或轻量模式；外部工具/管理员修改 ACL 或无 `workspace-root/change` 事件的根变化不会被该 Session 同一 target 察觉。同一失败根不重试，直到真正新根或新插件实例；HMR 后由首次本地 ws 工具 fallback 重新准备。没有跨进程锁。
- 支持的 DACL 只是标准 Allow/Deny canonical 子集；其他合法系统 ACL 控件会 fail closed。回滚读回/比较失败 `WRITE_OWNER rollback verification failed:` 没有原生测试单独注入触发；`VerifyRollback` 负例由纯内存覆盖，`WRITE_OWNER rollback failed:` 由只读句柄覆盖。
- 低完整性标签/旧 Medium 搬移与能力 ACE 缺口未实现，背景见本地维护文档 `改良方案.md`（不随仓库发布）。

## 测试

测试仅用 Node 内置模块，无依赖、无安装或构建。仓库根目录执行：

```powershell
node --check lib/workspace-preparation.js
node --test --test-isolation=none tests/workspace-preparation.test.mjs
node --test --test-isolation=none tests/workspace-acl-decisions.test.mjs
node --test --test-isolation=none tests/workspace-acl-native.test.mjs
node --test --test-isolation=none tests/workspace-acl-smoke.test.mjs
node --test --test-isolation=none
```

- `tests/workspace-preparation.test.mjs`：低层纯单测与 mount 状态机。低层保留超时 30000ms、环境清理、spawn 参数、DSH_HOME、Promise 错误语义、路径/reparse/缓存/close 等。mount 覆盖 A–M：初始 ws 等待 run 与五工具原值、ready 快路径零 resolve/override/defaultMode/fs/run；初始非 ws 不 resolve；权限切换不重触发；两次不同失败门禁与 Last error；首败次成；捕获 policy 在模式切 read-only 后仍复用；无效根两次不重 resolve；resolve 失败重试遇非 ws 不 prepare/mark ready；同根 hint 失败复用；并发共享 target/低层 pending/cache；跳过边界在 ready/preparing/failed/deferred 均立即 next；远端初始不建状态与切本地 fallback；untracked 事件、重复同根、agent/disposed、HMR；rootA↔rootB 新目标、旧失败不阻挡新根、切回旧根不重试、非 ws 只失效；disposer 幂等/停监听/排水/关闭错误/失败吸收；非 win32 不注册；package version 0.1.1。评审补强覆盖 B1a–B1e（非权威 hint 不成为 targets 别名、A ready/failed/preparing、权威 hint 直复用、非 ws 后重解析、provisional 提升到不同权威 key 后清理且 H 独立）与 B2a–B2d（provisional 二试命中既有 A ready/failed/preparing 时合并去重、既有 preparing 等待传播、二试期间或重入时新根 C 不被覆盖、提升准备完成后 C 保持当前），另含四个 `agent/created` source、fake timeout 两次尝试传播。B4 补强 B1f-1–B1f-7：首次 resolve 同步重入新根 C 后，外层分别成功新建权威 A、命中既有 A ready/failed/preparing、首次 resolve 抛错的全部出口；验证 C 保持 active/cwdHint、C preparing 时工具不前移、C ready 才放行、C failed 按 C 原错误门禁、后台 A 缓存且切回复用、hint 别名隔离、非 ws 重入 active 为 null 仍保护提示、已有等待者从 A 跟随到 C（工具与 `agent/created`，含 C ready/failed）。全部为假 ctx/run/文件系统 `os.tmpdir` 夹具的无副作用测试。
- `tests/workspace-acl-decisions.test.mjs`（仅 Windows）：PS5.1 加载同一 C# helper/纯决策，内存覆盖 NULL/missing/empty、原始结构/控制位/ACE flags/canonical、AI/AR/P/PAI 分类、Add/VerifyWrite/VerifyRollback 正负例、WSL 矩阵（54 项 Node 计数）。
- `tests/workspace-acl-native.test.mjs`（仅 Windows）：隔离临时目录真实 `OpenWrite`/`ApplyVerified`，AI/P/PAI 真实写入、故意错误 updated 回滚并由独立 oracle raw 验证；成功路径独立解析旧 ACE/新 ACE/控制位；只读句柄触发 `rollback failed` 保持 ACL。
- `tests/workspace-acl-smoke.test.mjs`（仅 Windows）：隔离临时根受限 DACL + 独立测试专用原生 P/Invoke raw oracle（不经生产 helper/Get-Acl binary）验证真实写入、恰 3 ACE、旧字节保持、新 ACE 精确、子对象不变、收据基线 SDDL、ready 不变、dsh-ops 不产生；清理 `/reset /C` 后删除。

### 验证状态

#### 最终验证记录（B4 修复后的普通 Medium 令牌）

Lead 已在普通 Medium 令牌对 B4 修复后的当前 v0.1.1 版本实际复跑，两条命令均 `EXIT_CODE=0`：

- 四个项目文件显式运行 `node --test --test-isolation=none tests/workspace-preparation.test.mjs tests/workspace-acl-decisions.test.mjs tests/workspace-acl-native.test.mjs tests/workspace-acl-smoke.test.mjs`：**tests 119, pass 119, fail 0, skipped 0, cancelled 0**，耗时约 11.7 秒。分项：workspace-preparation 60、decisions 54、native 4、smoke 1。
- 自动发现 `node --test --test-isolation=none`：**tests 119, pass 119, fail 0, skipped 0, cancelled 0**，耗时约 11.7 秒。当前没有无关旧副本，自动发现与项目自有四文件计数一致。

#### 前一修订的普通 Medium 历史记录（B1/B2 修复后、B4 修复前）

- Lead 当时在普通 Medium 令牌实际复跑并 `EXIT_CODE=0`：四项目文件显式命令得 tests 112、pass 112、fail 0、skipped 0、cancelled 0，约 13.3 秒（workspace-preparation 53、decisions 54、native 4、smoke 1）；自动发现得 tests 112/pass 112（约 12.1 秒）。该记录属于前一修订历史，不是当前 B4 版本的最终计数。

#### 实现者早先受限环境历史诊断（非最终验证）

- v0.1.1 首版评审前，本实现者 DSH 工具令牌受限：Node 测试进程内 `spawnSync powershell.exe` 返回 `EPERM`，无法完成 decisions/native/smoke 的真实 ACL 验证。
- 该早先环境下 workspace-preparation 为 **42/42 PASS**（当时的首版测试数，不是修复后的最终计数），自动发现为 tests 48、pass 42、fail 6，6 项失败均来自 decisions 1、native 4、smoke 1 的 `spawnSync powershell.exe EPERM`。这些仅是早先受限环境诊断记录，不是本版本最终验证。

#### v0.1.0 历史基线

- v0.1.0 冻结基线曾在普通 Medium 令牌通过项目四文件 **79/79**（workspace-preparation 20、decisions 54、native 4、smoke 1）；这是旧版本历史，不适用于 v0.1.1，也不作为本轮计数。

#### NOT VERIFIED

- 真实 DSH 宿主事件集成、安装/启用到任何 profile、UI 行为均 **NOT VERIFIED**。
- 本地构建的 `auto-acl-0.1.1.tgz` 已做压缩包内容、JavaScript 语法、Windows PowerShell 5.1 解析与 C# helper 加载检查；尚未在真实 DSH 宿主安装运行，真实安装/集成仍 **NOT VERIFIED**。
