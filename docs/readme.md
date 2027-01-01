# AUTO-ACL

> 状态：`0.2.0` 公开 npm 分发与联网更新功能实现；阶段 A 已实施，本地验证通过（Lead 144/144）；reviewer 复审通过（M1/L1–L6 全部关闭，无剩余缺陷），Gate A 待用户验收/授权；尚未发布到 npm，未安装或迁移任何 DSH profile。v0.1.1 Host ACL/事件挂载 runtime 保持冻结；v0.2.0 新增随包的只读 Client 自动检查、分发接线、独立发布预检与测试。`.tgz` 构建产物是本地未跟踪文件，不随仓库跟踪。

AUTO-ACL 是一个仅面向 Windows 的 DSH Host + Client bundle。Host 半侧在 `workspace-write` 会话准备执行受限本地工具前，为权威工作区根目录补齐一条目录级、非继承的 `WRITE_OWNER`（`TakeOwnership`）ACE。v0.1.1 通过 DSH 的 Agent 与会话事件按 Session、按当前根目标一次性触发准备；写后验证与失败回滚仍通过同一个目录句柄和原始安全描述符字节完成。它不是第二套沙箱。v0.2.0 新增的 `online-update/client.js` 随 npm 包分发，只在 DSH Web 客户端运行期间只读查询 DSH 配置的 npm registry 是否有稳定新版；它不下载、不安装、不自动更新。

## 功能边界

- 只处理 `win32` 上权威 `sandboxPolicy.resolve({ session })` 给出的 `workspace-write` 根目录。其他模式、远端执行宿主和非 Windows 平台不准备。
- 只尝试补 `WRITE_OWNER`，不改 DSH 权限模式，不改所有者、组或 SACL，也不写 Low 完整性标签、capability SID、`Everyone` deny 或额外临时目录授权。**Low 完整性标签仍由 DSH 在首次真实沙箱执行时物化**；AUTO-ACL 只在首次判定 `workspace-write` 或切换到新的 ws 根目标时做一次 `WRITE_OWNER` 前置准备。隔离、授权范围、受限 token 与目录策略仍由 DSH 宿主负责。
- 不自动撤销以后由宿主或用户修改的 ACE，不自动清理备份，不主动“修复”宿主权限。
- Windows PowerShell 5.1（`powershell.exe`）是 ACL 实际执行解释器；脚本要求 `FullLanguage`。启动时清除继承的 `PSModulePath`，使 5.1 会话不从外部继承的模块搜索路径加载模块、保持执行环境可预测；该清理独立于生产脚本具体调用哪些 API。随后加载纯 ASCII、C# 5 兼容的 `bin/workspace-acl-dacl.cs`。执行策略、ConstrainedLanguage、域策略或管理员安全软件仍可能阻止运行。
- `index.js` 仍导出 `name = 'auto-acl'`、`inject = ['sandboxPolicy', 'tools']` 与 `apply(ctx)`；可选 `workingDirectory` 服务只通过 `ctx.get('workingDirectory')` 读取，不加入必需 inject。
- 没有 `Config`、运行时/开发依赖、peerDependencies、构建脚本或安装脚本。`package.json` 版本为 `0.2.0`，面向公开 npm registry；`exports["./client"]` 指向 `./online-update/client.js`，`dsh.client` 声明 Web Client 接线。`files` 精确白名单包含整个 `online-update` runtime 与对外文档 `README.md`、`SECURITY.md`、`docs/readme.md`；不包含本地维护文档 `AGENTS.md`、`改良方案.md`、`release-tools`、`tests`、`.github`、`.agents-work`、`Build_artifacts` 或 tgz。npm 自动包含 `LICENSE`。
- 低完整性旧文件/旧 Medium 目录的遗留问题只记录在本地维护文档 `改良方案.md`（ignored、不随仓库发布），不是 AUTO-ACL 的功能，本仓库也不声称修复它。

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

## 联网更新功能（v0.2.0）

v0.2.0 将联网更新实现为插件的 **Client 半侧 runtime**，代码只位于 `online-update/`，整个目录随 npm 包分发；Host ACL/事件挂载代码与 `LICENSE` 零改动。该功能只做只读稳定版检查，**不提供自动下载、安装、更新按钮或自动切换版本**。

### 模块形态与 DSH Client 接线

- `online-update/client.js` 是非 ESM 的 DSH 浏览器模块：`window.__ModuleLoader__.load({ id: 'auto-acl', factory(require) { ... } })`。工厂内唯一 `require('react')` 来自 DSH 浏览器模块表；无 JSX、构建步骤、第三方依赖或任何 `@deepseek-ai/*` 运行时导入。返回对象包含 `inject` 与 `apply(ctx)`，不是 ES module export。
- `package.json` 的 `exports["./client"]` 为 `./online-update/client.js`；`dsh.client` 为 `platform: "web"`、`immediately: true`、`inject: ["@deepseek-ai/dsh-client-ui-plugin-manager"]`。`dsh.client.inject` 是包名加载依赖边；factory 返回对象的 Cordis `inject` 才是服务注入。
- Cordis 注入为 `['slots', 'locale', 'remote', 'remote.pluginManager', 'remoteAccess']`。`remote` 与 `remoteAccess` 在 Client 源码中实际可注入（内置插件管理器 `apply` 同样使用），不能因 live Service 目录未列出而删除。不存在 `apply` 内的模块级可变状态；配置、快照、timer、generation、AbortController、订阅与 disposer 全在单次 `apply` 实例闭包中。
- `dsh.client.immediately: true` 只是包清单的模块激活字段，**不是自动启动定时器的因果原因**。真正的调度起点是 `apply(ctx)` 内的 `ctx.effect`：effect 注册界面/词典/订阅/权限观察并启动当前实例的调度，dispose 时统一清理。

### 配置模型与 Cookie 持久化

- 默认配置 `{ enabled: true, intervalHours: 8 }`；`intervalHours` 只允许离散值 **4、6、8、12、24** 小时。`enabled` 必须为布尔，间隔必须为整数档位。
- 仅用 host-only Cookie `auto_acl_update_config` 保存配置。值为 `encodeURIComponent(JSON.stringify({ enabled, intervalHours }))`，写入属性为 `Path=/; Max-Age=31536000; SameSite=Strict`；本地 HTTP 不加 `Secure`。原因：DSH Desktop GUI 的本地端口可能变化，`localStorage` 按 origin（含端口）隔离，不可靠。
- 读取严格解析：Cookie 缺失、URL 解码/JSON 失败、非 plain object、缺字段、多出未知字段、错误类型或不在档位的值都回落默认，不抛异常。Cookie 不包含 schema 版本、版本号、检查结果、最后检查时间、错误、timer 或 requestId。
- 每次 `enabled`/`intervalHours` 改动先校验、写 Cookie，再立即回读确认与候选配置完全相等。`document` 不存在/不可访问、写入抛错、写入被静默忽略、回读缺失/损坏/不一致都算失败：**保留内存旧配置与旧调度，令 `configError` 为保存失败并在配置区显示 `role="alert"` 提示，不假装保存成功**。后续成功写入才清除该错误。配置写入仅发生在用户修改配置动作中，检查结果绝不写入任何持久化介质。

### 只读 Remote、权限与稳定版筛选

- 自动检查只调用 `ctx.remote.pluginManager.listBundles({ names: ['auto-acl'] })` 和 `ctx.remote.pluginManager.listVersions('auto-acl', {}, signal)`。不传 `options.registry`，沿用 DSH 已配置的 registry/镜像与回退；不直连 registry、GitHub 或 npm CLI。运行时绝不调用 `updateBundle`、`installBundle`、`removeBundle`、`cancelInstall`，也不使用 `fetch`、XHR 或 WebSocket。
- `listBundles` 返回 `Promise<{ ok: true, value } | { ok: false, error }>`，**没有 AbortSignal 参数、不可中止**；关闭/权限撤回/事件失效后只丢弃其未结算结果的 generation，迟到 Promise 不产生 `listVersions` 调用、不回写状态、不安排 timer。`listVersions(name, options, signal)` 的第三参才是 `AbortSignal`；模块为每次在途检查创建 controller，关闭开关、权限撤回或 dispose 时 abort，并同时递增 generation 防止底层不守 signal 时仍回写。
- 业务拒绝可能是 `ok: true` 且 `value.status === 'refused'`，失败原因同时保留 `problem` 与 `reason`；`ok: false` 的 `error.message`、同步/异步异常也归一为失败态。无权限或无法识别的响应不显示“已是最新”。`lastCheckedAt` 是完成一次检查时的内存时间戳（`Date.now()` 毫秒数），不持久化。
- 读取 `listBundles` 后仅当找到 `name === 'auto-acl' && installed === true` 且 `update === 'registry'` 才继续调用 `listVersions`。`file:` tgz、本地路径或 Git 等非 registry 来源返回 `phase: 'unavailable'`、`failureReason: 'not-registry'`，不调用 `listVersions`；未找到已安装项为 `not-installed`。
- `listVersions` 的 `status: 'listed'` 中 `versions` 已按服务顺序新到旧。只取**第一个** `bundle === true && prerelease === false && deprecated === undefined && incompatible === undefined` 且版本为非空字符串的项，不自行重排、不把预发布当作更新；列为空或没有合格项才是 `up-to-date`（`latestVersion: null`）。`installed` 为当前版本。`latestVersion` 非空时为 `update-available`。预发布、弃用、不兼容、非 bundle 永不提示为可更新。
- 自动调度必须**同时**持有 `ctx.remoteAccess.whenAccess('pluginManager/listBundles', callback)` 与 `whenAccess('pluginManager/listVersions', callback)` 的授权；callback 同步安装，返回 disposer（或可迭代 disposer）由 Remote Access 撤销时清理。无任一权限、尚未允许或任一撤回：取消 timer、abort 可中止请求、清结果，`enabled` 时 `phase: 'unavailable'` / `failureReason: 'permission-denied'`，不调用任何 Remote；恢复两项授权后重新等待完整 30,000ms 首检，不立即检查。
- `ctx.remote.$on('plugin-manager/changed', handler)` 返回 disposer。payload 不带包名，handler 只清理过期内存结果并使在途结果失效（若在途可 abort；随后安排当前间隔的下一次常规等待），**不触发立即检查、不写 Cookie/配置文件、不调用更新 API**。若已有周期 timer 等待，只清结果、不重置该 timer；`dispose` 时取消事件订阅。

### 调度、开关、间隔与清理

- `apply` 读 Cookie（或默认）后，仅在 `enabled === true` 且两项权限均就绪时注册一个自动检查 timer。注册/重新开启后**固定延迟 30,000ms** 首检；首检延迟不受后续改间隔影响。到点后在 `checking` 状态发起只读链；同一时刻最多一个在途检查，在途期间 timer 已清除且不会重入。
- 每次检查完成（成功、业务拒绝、网络异常或不可用）后，若仍启用、有权且当前实例有效，则从完成时刻起按**当前** `intervalHours * 3,600,000` 排下一次周期等待。失败不立即重试、不指数重试；手动重新检查属于内置管理器。
- 修改间隔成功：若当前是周期 timer 等待，取消旧 timer 并按新间隔从当前时刻重排，**不立即检查**；若当前是首检等待，不改变原 30,000ms 到期时间；若检查在途，不中止该次请求，完成时按新间隔排下一次；若关闭/无权，仅保存配置。
- `enabled` 由开变关并保存成功：取消 timer、abort 在途 `listVersions`、递增 generation、清空 `currentVersion`/`latestVersion`/`lastCheckedAt`/`failureReason`，快照为 `phase: 'disabled'`，徽标只显示关闭状态而不显示旧的可更新/已最新结果。关闭期间权限变化不触发 Remote。重新开启并保存成功：丢弃旧结果，重新从当前时刻等待 30,000ms 首检，之后按当前间隔。
- 完整退出并重启 DSH 的新 Client 实例重新读 Cookie，只恢复 `enabled`/`intervalHours`，所有结果/时间/失败原因重新为空，重新等待 30,000ms 首检。`dispose` 标记结束、取消 timer、abort 在途、清除事件/权限/词典/槽位 disposer 与订阅者；迟到 Promise 不发布快照、不重排、不更新 store。HMR/卸载释放旧 Client 后，新版本实例从干净状态开始。

### 状态快照与方案 B UI

- 内存快照字段：`enabled`、`intervalHours`、`phase`（`idle` / `checking` / `up-to-date` / `update-available` / `error` / `disabled` / `unavailable`）、`currentVersion`、`latestVersion`（无可更新时为 `null`）、`lastCheckedAt`（内存时间或 `null`）、`failureReason`、`configError`。状态只存在当前 `apply` 实例闭包。
- 共享状态是一个 tiny store：`getSnapshot()` 返回稳定快照对象，`subscribe(listener)` 返回取消订阅函数，状态改变时通知；`publish` 吸收订阅者异常且 disposal 后不再通知。只注册两个公开槽位：
  - `plugins.bundle.config` keyed，`key: 'auto-acl'`，带 `locale: 'autoAclUpdate'`。详情页只传 `view: 'page'`/可选 `form`，没有 `subject`；配置组件在 `view !== 'page'` 返回 `null`。`inject` 返回 `hooks: { updateState: store }` 与 `setEnabled`/`setIntervalHours` 动作，组件通过 `props.useUpdateState(selector)` 订阅。
  - `plugins.detail.badge` list，唯一 id `auto-acl.update-badge`，owner props `{ subject }`；仅当 `subject.kind === 'bundle' && subject.pkg.name === 'auto-acl'` 返回只读 `span`，其他 bundle/row/item/缺失 subject 返回 `null`。只用 `role="status"`/`aria-live="polite"` 的文本徽标，不设固定 `aria-label`；accessible name 由随状态变化的文本提供（等待/检查中/可更新/已最新/失败/关闭/不可用），不是按钮。测试验证的是 React 元素属性/文本推导，真实浏览器的可访问性树仍 NOT VERIFIED。
- 不注册 `plugins.detail.actions` 或 `plugins.detail.section`，不创建任何“检查更新/重新检查/立即更新/更新到”按钮。配置面板只有原生可访问的 checkbox（`role="switch"`）与仅含 4/6/8/12/24 的 `<select>`，并显示状态、当前版本、最新可更新稳定版、最后检查时间、失败原因、配置未保存警报与说明。中英词典注册在自有 `ctx.locale.register('autoAclUpdate', { zh, en })`，两语言键一致；不修改 `locale/**`。
- 样式引用经人工对照 DSH 源码核对的命名主题 token：`--dsw-alias-bg-layer-1`、`--dsw-alias-border-l1`、`--dsw-alias-label-primary`、`--dsw-alias-label-secondary`、`--dsw-alias-brand-primary`、`--dsw-alias-state-error-primary`、`--dsw-alias-state-success-primary`、`--dsw-alias-state-warn-primary`。自动化只静态断言源码引用这些名称及默认配置渲染的内联样式含相应 token 字符串；不解析 CSS 主题、不计算对比度、不证明真实桌面 WebView 的最终色彩/视觉/焦点行为，真实主题视觉仍 **NOT VERIFIED**。不 require `@deepseek-ai/dsh-client-ui-primitives` 或其他内置包，不查询/改写内置管理器 DOM 或样式。
- **内置“版本”区块的手动操作前提**：DSH 内置 `VersionSection` 只对 registry 安装且 `pkg.update === 'registry'` 的第三方 bundle 显示“重新检查/更新到…”；当前本地 `file:...tgz` 安装没有该内置版本区块按钮，也不能被自动查询。迁移到 registry 安装后，手动检查与执行更新全部由 DSH 内置区块调用其自身接口完成，执行/进度/确认/兼容性校验/回滚/重启提示/列表刷新归 DSH。插件只并存显示自己的只读状态区与徽标，不隐藏、替换或伪造内置区块，不调用写接口。

## 分发与手动发布

### 包边界与脚本位置

- `online-update/` 是插件 runtime 的一部分，**整个目录**进入 `package.json.files` 并随 npm 包分发。当前仅 `online-update/client.js`；行为测试在 `tests/online-update.test.mjs`，不进入包。
- `release-tools/release-preflight.mjs` 是独立发布维护工具，**不属于 runtime、不随包**。模块默认根为自身目录的父目录（仓库根），不依赖 `process.cwd()`，测试可注入 `root`/文件系统钩子。只导入 Node 内置 `node:fs`（仅默认绑定）、`node:path`、`node:url` 的只读命名导出；不联网、不调用 npm、不写文件、不启动子进程、不读取凭据环境变量、不导入 `online-update/`，不检查任何 GitHub workflow 或 Git 状态。递归/别名/动态 `import()`、`require`、`process.env`/方括号索引、fs 写入/打开及网络全局由注释/字符串感知的词法扫描防回归；运行时 fs 钩子另证实际只调用 `readFileSync`/`statSync`，任何被调用的写方法会立即报错并记录。
- `package.json.files` 精确为 `index.js`、`lib`、`bin`、`cordis.patch.yml`、`locale`、`icon.svg`、`online-update`、`README.md`、`SECURITY.md`、`docs/readme.md`；`LICENSE` 由 npm 自动包含。明确排除 `release-tools`、`tests`、`scripts`、`.github`、`.agents-work`、`AGENTS.md`、`改良方案.md`、整个 `docs` 目录（只允许明确文件 `docs/readme.md`）、`Build_artifacts`、`BuildSrc`、`*.tgz`。最终文件数/列表以实际 `npm pack --dry-run` 输出为准，不设固定旧验收数字。
- 公开 npm 元数据：`name: auto-acl`、`version: 0.2.0`、移除 `private`、`license: Apache-2.0`、author `Natsume-Anan`、GitHub repository/homepage/bugs、关键词与 `publishConfig` npmjs/public。没有依赖字段、生命周期/构建脚本；`scripts` 仅 `test: node --test` 与 `release:preflight: node release-tools/release-preflight.mjs`。保持 `type/main/os/engines.dsh/dsh.bundle.patch` 等 Host 配置；新增 `./client` export 与 `dsh.client`。
- `publishConfig` 必须是普通对象且仅允许 `registry`、`access` 两键，值分别精确为 `https://registry.npmjs.org/` 与 `public`；任何额外键（包括 `tag`、`provenance`、`ledger` 等，即使值为 `undefined`）、缺键、数组或错误值均被预检拒绝。所需仓库/包文件必须是普通文件：默认 `fs.statSync(file).isFile()`，异常按不存在；用目录替换任一必需文件都会失败。

### 预检与本地验证命令

```powershell
node --check online-update/client.js
node --check release-tools/release-preflight.mjs
node --check tests/online-update.test.mjs
node --check tests/release-preflight.test.mjs
node release-tools/release-preflight.mjs --tag v0.2.0
node release-tools/release-preflight.mjs --tag v0.2.1   # 预期非零失败
node --test --test-isolation=none
npm pack --dry-run --json --ignore-scripts
git diff --check
```

- 预检校验公开元数据、版本合法 semver/无 `private`、Host+Client `exports`/`dsh` 接线、依赖/脚本禁令、精确包白名单及禁止路径、必需文件存在（含 `online-update/client.js`、`release-tools/release-preflight.mjs`、`LICENSE`、三份文档）、License 文本与当前版本标记；支持 `--tag <tag>`/`--tag=<tag>`，必须精确为 `v${version}`，缺 tag 跳过标签校验。错误打印明细并 exit 1；成功输出 `Release preflight passed: auto-acl@<version> ...`。CLI 只调用预检，不执行打包/测试。
- `npm pack --dry-run` 是独立打包清单验证，不代替真实 tarball 核验。dry-run 成功不表示已发布。

### 手动发布与迁移流程（尚未验证）

- 阶段 A 只实施、评审与本地验证；不 commit/push/tag/publish/install/迁移 profile。发布前需要用户明确授权并确认 npm 官方 registry 上 `auto-acl` 名称仍可用；若被占用停下请求决定，不静默改 scoped 名或包名。
- 阶段 B 由用户本机完成 `npm login` + 2FA，核对预检/全量测试/dry-run 清单后授权提交并打对应 tag；实际发布使用受控手动 `npm publish --access public --ignore-scripts`。凭据、OTP、token 不入仓库、Cookie、日志或聊天。发布后核验 registry 的版本/元数据/dist tarball，并确认包含 `online-update` runtime、排除 release-tools/tests/本地文档/CI/构建产物/tgz。
- `.github` 在此工作区是现代化扩展钩子而非本项目 Actions；本版不新增/修改 `.github` 发布配置，不交付 GitHub workflow、OIDC 或自动 CI provenance。相关能力保持 **NOT VERIFIED**/后续另行设计。`NPM_TOKEN` 不是运行时配置，插件从不读取发布凭据。
- 阶段 C 需另行授权把真实 profile 从本地 `file:` tgz 通过插件管理器一次性迁移为 registry `auto-acl@0.2.0`，再验证详情页 UI、30 秒首检、开关/档位、Cookie 跨完全重启、失败不立即重试及内置版本区块手动更新。要实际验证更新执行需另授权发布更高稳定版（如 `0.2.1`）并在内置区块确认；回滚/列表刷新由 DSH 管理。上述真实发布、UI、Cookie 持久化、在线更新执行与 0.2.1 更新全部 **NOT VERIFIED**。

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
node --check online-update/client.js
node --check release-tools/release-preflight.mjs
node --check tests/online-update.test.mjs
node --check tests/release-preflight.test.mjs
node --check tests/workspace-preparation.test.mjs
node release-tools/release-preflight.mjs --tag v0.2.0
node --test --test-isolation=none tests/online-update.test.mjs
node --test --test-isolation=none tests/release-preflight.test.mjs
node --test --test-isolation=none tests/workspace-preparation.test.mjs
node --test --test-isolation=none tests/workspace-acl-decisions.test.mjs
node --test --test-isolation=none tests/workspace-acl-native.test.mjs
node --test --test-isolation=none tests/workspace-acl-smoke.test.mjs
node --test --test-isolation=none
npm pack --dry-run --json --ignore-scripts
```

- `tests/workspace-preparation.test.mjs`：低层纯单测与 mount 状态机。低层保留超时 30000ms、环境清理、spawn 参数、DSH_HOME、Promise 错误语义、路径/reparse/缓存/close 等。mount 覆盖 A–M：初始 ws 等待 run 与五工具原值、ready 快路径零 resolve/override/defaultMode/fs/run；初始非 ws 不 resolve；权限切换不重触发；两次不同失败门禁与 Last error；首败次成；捕获 policy 在模式切 read-only 后仍复用；无效根两次不重 resolve；resolve 失败重试遇非 ws 不 prepare/mark ready；同根 hint 失败复用；并发共享 target/低层 pending/cache；跳过边界在 ready/preparing/failed/deferred 均立即 next；远端初始不建状态与切本地 fallback；untracked 事件、重复同根、agent/disposed、HMR；rootA↔rootB 新目标、旧失败不阻挡新根、切回旧根不重试、非 ws 只失效；disposer 幂等/停监听/排水/关闭错误/失败吸收；非 win32 不注册及 package 版本 0.2.0。评审补强覆盖 B1a–B1e（非权威 hint 不成为 targets 别名、A ready/failed/preparing、权威 hint 直复用、非 ws 后重解析、provisional 提升到不同权威 key 后清理且 H 独立）与 B2a–B2d（provisional 二试命中既有 A ready/failed/preparing 时合并去重、既有 preparing 等待传播、二试期间或重入时新根 C 不被覆盖、提升准备完成后 C 保持当前），另含四个 `agent/created` source、fake timeout 两次尝试传播。B4 补强 B1f-1–B1f-7：首次 resolve 同步重入新根 C 后，外层分别成功新建权威 A、命中既有 A ready/failed/preparing、首次 resolve 抛错的全部出口；验证 C 保持 active/cwdHint、C preparing 时工具不前移、C ready 才放行、C failed 按 C 原错误门禁、后台 A 缓存且切回复用、hint 别名隔离、非 ws 重入 active 为 null 仍保护提示、已有等待者从 A 跟随到 C（工具与 `agent/created`，含 C ready/failed）。全部为假 ctx/run/文件系统 `os.tmpdir` 夹具的无副作用测试。
- `tests/online-update.test.mjs`（v0.2.0，**16 项**离线行为测试）：用 Node 内置 `node:vm` 加载浏览器模块，提供 fake loader/React/Client ctx、受控时钟与 AbortController、假 Cookie `document`、假只读 Remote。覆盖模块 id/注入/仓库接线/唯一允许的 `require('react')`、locale 两语言键一致；**静态断言源码引用并实际渲染样式包含人工核对的 DSH 主题 token 名称**（只验证名称引用，不计算真实主题/对比度，真实视觉 NOT VERIFIED）；Cookie 默认/严格坏值回落/精确两字段与属性/写入抛错或静默失败/回读不符/`document` 不可用/初始化 getter 抛出回落默认并 30 秒调度/保存回读 getter 抛错保留旧配置旧 timer 并告警；4/6/8/12/24 各档 30,000ms 首检与周期、失败等待整周期、在途不重入；改档语义（首检不变、周期重排不立即、在途完成用新档）；关闭 abort/清结果/重开 30 秒；dispose 清理订阅、timer、slots、locale、权限 disposer，迟到结果不回写；两项权限同时允许/撤回/恢复；只读响应、file 安装不查询版本、refused/异常/格式错误的失败态；稳定版严格筛选；`plugin-manager/changed` 只使结果失效不检查不写 Cookie；配置/只读 badge 渲染、无按钮、非目标 subject 返回 null；badge 保留 `role="status"`/`aria-live="polite"`、无固定 `aria-label`，accessible name 跟随各动态状态。真实主题视觉、浏览器可访问性树、焦点及其他浏览器行为仍 NOT VERIFIED。
- `tests/release-preflight.test.mjs`（v0.2.0，**9 项**离线静态/行为测试）：公共元数据与 Host+Client `exports`/`dsh.client`/脚本接线（包名 `auto-acl`）；`publishConfig` 合法两键通过，分别额外注入 `tag`/`provenance`/`ledger`/`registryConfig` 或非对象/数组/缺键/错误值失败；files 精确白名单包含整个 `online-update`，排除 release-tools/tests/CI/本地文档/构建产物/tgz；预检成功、错误 tag、private/字段/接线/脚本/白名单/缺文件/过期文档失败分支、CLI 参数与仓库外 cwd 默认根；临时 fixture 将 `REQUIRED_REPOSITORY_FILES` 中每个必需文件逐一替换为同名目录，全部被普通文件检查拒绝；零依赖/只读由注释/字符串感知词法扫描（仅三个静态内置 import、禁止动态 import/require/别名/process.env/方括号索引/写 fs/子进程/网络）与运行时 fs 钩子（实际只记录 `readFileSync`/`statSync`，写方法抛错）共同证明。不调用 npm/网络，不硬编码 pack 总数。
- `tests/workspace-acl-decisions.test.mjs`（仅 Windows）：PS5.1 加载同一 C# helper/纯决策，内存覆盖 NULL/missing/empty、原始结构/控制位/ACE flags/canonical、AI/AR/P/PAI 分类、Add/VerifyWrite/VerifyRollback 正负例、WSL 矩阵（54 项 Node 计数）。
- `tests/workspace-acl-native.test.mjs`（仅 Windows）：隔离临时目录真实 `OpenWrite`/`ApplyVerified`，AI/P/PAI 真实写入、故意错误 updated 回滚并由独立 oracle raw 验证；成功路径独立解析旧 ACE/新 ACE/控制位；只读句柄触发 `rollback failed` 保持 ACL。
- `tests/workspace-acl-smoke.test.mjs`（仅 Windows）：隔离临时根受限 DACL + 独立测试专用原生 P/Invoke raw oracle（不经生产 helper/Get-Acl binary）验证真实写入、恰 3 ACE、旧字节保持、新 ACE 精确、子对象不变、收据基线 SDDL、ready 不变、dsh-ops 不产生；清理 `/reset /C` 后删除。

### 验证状态

#### v0.2.0 阶段 A Lead 最终本地验证（修复后工作树，放宽权限）

- **当前状态：阶段 A 已实施，本地验证通过（Lead 144/144）；reviewer 复审通过（M1/L1–L6 全部关闭，无剩余缺陷），Gate A 待用户验收/授权；尚未发布。** 这不表示 Gate A 已由用户验收、npm 已发布或真实宿主集成已验证。
- Lead 在修复后的工作树用放宽权限实际运行 `node --test --test-isolation=none`（含真实 Windows PowerShell ACL/native/smoke）：**tests 144, pass 144, fail 0, cancelled 0, skipped 0, todo 0**，`duration_ms 11202.0458`（约 11.2 秒），exit 0。分项：online-update **16**、release-preflight **9**、workspace-preparation **60**、decisions **54**、native **4**、smoke **1**。这是当前有效的最终本地全量结果。
- Lead 实跑 `node release-tools/release-preflight.mjs --tag v0.2.0` exit 0，`--tag v0.2.1` exit 1；`npm pack --dry-run --json --ignore-scripts` exit 0，预览 `auto-acl@0.2.0`、**entryCount 15**：`LICENSE`、`README.md`、`SECURITY.md`、`bin/prepare-workspace.ps1`、`bin/workspace-acl-dacl.cs`、`bin/workspace-acl.ps1`、`cordis.patch.yml`、`docs/readme.md`、`icon.svg`、`index.js`、`lib/workspace-preparation.js`、`locale/en.json`、`locale/zh.json`、`online-update/client.js`、`package.json`。整个 `online-update/` runtime 随包；无 `release-tools/`、`tests/`、`.github/`、`.agents-work/`、本地 ignored 文档、其他 docs、构建产物、tgz 或仓库根新 tgz；临时 npm cache 已清理。
- Lead 最终工作树核对：`git diff --check` exit 0；`index.js`、`lib/**`、`bin/**`、`locale/**`、`cordis.patch.yml`、`icon.svg`、`LICENSE`、`.github/**` 等冻结路径 diff 为空（none）；未交付 GitHub Actions 发布工作流，无新增 root tgz。

#### 实现者受限环境与补测前历史证据（明确不是当前最终计数）

- 修复后实现者受限令牌自测：`node --check`（Client、预检、两个新测试、workspace 测试、lib）均 exit 0；online-update **tests 16/pass 16/fail 0**、release-preflight **tests 9/pass 9/fail 0**、workspace-preparation **tests 60/pass 60/fail 0**。受限自动发现 dot reporter 为 **91 个测试，85 通过，6 失败**；6 个 `X` 全部是既有 decisions 1、native 4、smoke 1 的 Node `spawnSync powershell.exe EPERM`。这是受限环境历史诊断，不是当前最终结果；Lead 放宽权限的 144/144 已覆盖并解决该环境限制。
- Lead 对**补测前首版**（online-update 15、release-preflight 7）曾在放宽权限环境实跑得 **141/141**（含真实 ACL/native/smoke）；它是补测前历史基线，不是当前含新增 3 个顶层测试后的最终计数。当前最终以 Lead 修复后的 **144/144** 为准。

#### v0.1.1 Host 运行时历史基线

- 冻结运行时曾由 Lead 在普通 Medium 令牌四个 ACL/运行时文件复跑 **tests 119, pass 119, fail 0, skipped 0, cancelled 0**（约 11.7 秒；workspace-preparation 60、decisions 54、native 4、smoke 1）；更早 B1/B2 修订为 112/112，v0.1.0 基线为 79/79。它们只是 Host 历史记录，不是 v0.2.0 含 Client/发布契约测试后的全量计数。

#### NOT VERIFIED

- v0.2.0 **尚未实际 npm 发布**；registry 元数据、tarball 内容、手动发布凭据/2FA 流程与发布后核验未执行。GitHub Actions/workflow、OIDC、自动 CI provenance 不属于本版交付，均未验证。
- 真实 DSH Desktop 加载本 Client 模块、CSP/主题视觉、focus/可访问性、绑定 `ctx.locale` 的 `t`、槽位 hooks 实际渲染、`remoteAccess` 实时授予/撤回、`plugin-manager/changed` 实际事件形状与 WebView Cookie 行为仅由 VM/假环境测试建模，**NOT VERIFIED**。
- Cookie `auto_acl_update_config` 在本地端口变化、DSH Desktop 完全退出重启后的持久性，以及配置只保留两字段的真实浏览器证据，**NOT VERIFIED**（阶段 C 必须验证，失败则停下重新对齐持久化方案）。
- 真实 registry 的 `listBundles`/`listVersions` 回答、无权限/断网行为、内置“版本”区块仅 registry 安装显示、手动更新到更高版本（如 `0.2.1`）、回滚/重启提示/列表刷新均 **NOT VERIFIED**。本地 file tgz 安装未迁移、未安装、未产生任何 profile 改动。
