# AUTO-ACL

> 状态：`0.1.0`，未发布、尚未安装或启用到任何 DSH profile。本仓库只提供独立插件源码、说明与测试；“文件存在”不等于已经安装或生效。

AUTO-ACL 是一个仅面向 Windows 的 DSH Host-only bundle。在受 DSH 沙箱约束的本地执行工具真正启动前，它为当前权威 `workspace-write` 工作区根目录补齐一条目录级、非继承的 `WRITE_OWNER`（`TakeOwnership`）ACE，使宿主沙箱的 ACL 前置条件成立。写入、写后验证与失败回滚都通过同一个目录句柄和原始安全描述符字节完成。它只做这一项前置准备，不是第二套沙箱。

## 功能边界

- 只处理 `win32` 上 `sandboxPolicy.resolve({ session }).mode === 'workspace-write'` 的根目录。`read-only`、`danger-full-access` 和非 Windows 平台均为 no-op。
- 根目录只来自宿主 `sandboxPolicy` 服务；不接受模型或工具参数指定待改 ACL 的根目录。
- 只尝试补 `WRITE_OWNER`，不改 DSH 权限模式，不改所有者、组或 SACL，也不写 Low 完整性标签、capability SID、`Everyone` deny 或额外临时目录授权。隔离、授权范围、受限 token 与目录策略仍由 DSH 宿主负责。
- 不自动撤销以后由宿主或用户修改的 ACE，不自动清理备份，不主动“修复”宿主权限。
- Windows PowerShell 5.1（`powershell.exe`）是实际执行解释器；脚本要求 `FullLanguage`。启动解释器时清除继承的 `PSModulePath`，使 5.1 会话不从外部继承的模块搜索路径加载模块、保持执行环境可预测；该清理是独立启动契约，不依赖生产脚本使用哪组具体 API。随后在同一进程内加载纯 ASCII、C# 5 兼容的 `bin/workspace-acl-dacl.cs`。执行策略、ConstrainedLanguage、域策略或管理员安全软件仍可能阻止运行。
- 没有 `Config`、依赖、peerDependencies、构建脚本或安装脚本。包只声明 `os: ["win32"]` 与 `engines.dsh: "^0.3.0-rc.4"`。`package.json.files` 不再包含内部开发文档 `AGENTS.md` 与 `改良方案.md`。
- 低完整性旧文件/旧 Medium 目录的遗留问题只记录在 [改良方案.md](./改良方案.md)，不是 AUTO-ACL 的功能，本仓库也不声称修复它。

## 触发覆盖

插件导出 `inject = ['sandboxPolicy', 'tools']`，监听 `tools/execute`。在审批与工具守卫已经接受调用后：

- 仅精确匹配这五个工具名：`run_code`、`pwsh`、`bash`、`pwsh_persistent`、`bash_persistent`。
- 没有 `session` 的调用直接 `next()`。
- `exec.host !== undefined`（远端执行宿主）直接 `next()`，不解析策略、不准备远端 ACL。
- 其他工具名直接 `next()`，不触发准备或策略解析。
- 匹配的本地调用会等待准备完成后再 `next()`；准备失败时错误向该调用传播，不执行原工具。

## ACL 决策与写入

### 1. 根目录与重解析点

要求权威 `workspaceRoot` 是非空绝对路径；用注入的 `fileSystem.realpathSync.native` 解析真实路径，再对调用给出的原始路径及祖先检查 junction/symlink。根路径本身经过重解析点（符号链接、junction）会拒绝。为兼容当前 Node 上 `lstatSync` 把 junction 报成目录的行为，真实路径与原拼写不一致时会核对父目录项是否为符号链接/junction，不按 8.3 短名或大小写变体误判；若无法枚举父目录，则无法排除 junction，按 fail-closed 拒绝。

`prepareWorkspace` 不是 `async`。同一实例对同一真实根的并发调用继续共享同一个 pending Promise，成功后缓存。不存在根、注入的 `realpathSync.native`/`lstatSync` 抛错等同步失败都变成 `Promise.reject(error)`，错误对象原样传递，不同步抛出。

### 2. 原始读取与 DACL 状态

先通过只读句柄 `OpenRead`（`READ_CONTROL`）调用 `GetKernelObjectSecurity(OWNER|DACL)` 取原始自相对字节，`finally` 中释放句柄。只读查询 buffer 仅在错误码 122 且所需长度增长时扩容；安全描述符上限为 1 MiB，长度异常、重试不稳定或结构异常均 fail closed，报 `Invalid DACL descriptor ...`。

`Inspect` 得到 `State`、原始控制位、Owner SID、原始 Access SDDL、插入索引与逐 ACE 原始字节快照：

- **`null`（NULL DACL）**：`SE_DACL_PRESENT` 置位但 DACL 指针为 NULL。语义是 Everyone 全权 Allow，工作区直接 `ready`；不写 ACE、不写收据，也不要求所有者是当前用户。
- **`missing`**：缺少 `SE_DACL_PRESENT`（DACL 缺失）。这不是 NULL DACL，决策 fail closed：`Unsupported DACL state: SE_DACL_PRESENT is not set...`。
- **`empty`**：present 且 0 个 ACE。当前用户拥有时允许准备，在 index 0 插入；非当前用户所有时仍按 `foreign-owner` 拒绝。
- **`nonempty`**：present 且至少一个 ACE；只在满足下面限制时继续决策。

### 3. 控制位、ACE 类型与 canonical 顺序

- 必须置位 `SE_SELF_RELATIVE`。只读检查允许的已知位：`OWNER_DEFAULTED`（仅原生实际返回时）、`SE_DACL_PRESENT`、`AR`（`SE_DACL_AUTO_INHERIT_REQ`）、`AI`（`SE_DACL_AUTO_INHERITED`）、`P`（`SE_DACL_PROTECTED`）。组默认位、DACL 默认位、`UNTRUSTED`、`SERVER_SECURITY`、任何 SACL 位、`RM_CONTROL_VALID` 或未知位报 `Unsupported DACL control flags ...`。
- ACE 仅支持普通 `ACCESS_ALLOWED(0)` 与 `ACCESS_DENIED(1)`；对象 ACE、回调/审核 ACE 等其他类型报 `Unsupported DACL ACE type ...`。已知 AceFlags 只有 `OI|CI|NP|INHERITED|IO`（0x01/0x02/0x04/0x10/0x08）的组合，未知位同样拒绝。
- 非空 DACL 必须按 canonical 顺序排列：显式 Deny → 显式 Allow → 继承 Deny → 继承 Allow。逆序报 `Non-canonical DACL ACE order ...`；AUTO-ACL 绝不排序、合并或改旧 ACE。
- 有效权限只从 Inspection 的 ACE 快照计算：跳过 `InheritOnly`，SID 等于当前用户或经 `WindowsPrincipal.IsInRole` 命中才生效，Deny 优先于 Allow，掩码必须含 `WRITE_OWNER`。有效使用现有 ACL 的显式或继承 Allow 都直接 `ready`；显式有效 Deny 拒绝并保持 `Explicit effective denial of WRITE_OWNER...` 前缀；需要新增且所有者不是当前用户时拒绝并保持 `Workspace is not owned by the current user...` 前缀。

### 4. 可写状态与 AI/P/PAI

在只读预决策返回 `needs-preparation` 后才打开写句柄 `OpenWrite`（`READ_CONTROL|WRITE_DAC`）。同一句柄重新读取基线、重新执行完整决策；如果此时已 `ready` 就只输出 `ready`，不写收据或 ACL；如果是 `denied`/`foreign-owner` 则抛出对应原因。

写事务只接受可证明可逆的控制位：

- 普通 `SELF_RELATIVE|PRESENT`、`AI`、`P`、`P|AI`（PAI）可进入写事务。
- 当描述符含 `AI` 时，发送给 `SetKernelObjectSecurity` 的请求副本临时加上 `AR` 请求位；内核读回保留原 `AI`，而 `AR` 不持久。`P`/`AI` 均按基线保留。回滚写回基线时使用同一 AI→AR 规则。
- 基线若含 `AR` 或 `OWNER_DEFAULTED`，只读 `Inspect`/决策仍可接受，但写事务会在生成收据前拒绝（`Unsupported DACL control flags ...`），因为当前没有证明这些状态能精确可逆。该拒绝不写收据、不进入 ACL 写入。

### 5. 严格新增、写后验证、回滚

- `AddExplicitWriteOwner` 做内存变换：`CommonAce(AceFlags.None, AceQualifier.AccessAllowed, 0x80000, sid, false, null)`。掩码严格 `0x80000`，不带 `SYNCHRONIZE`、`OI`、`CI`、`NP`、`IO`、`INHERITED`、回调或 opaque 数据；插入首个 inherited ACE 之前，否则末尾（空 DACL index 0）。构造 updated 时 helper 使用 `RawSecurityDescriptor`、`RawAcl.InsertAce` 与 `GetBinaryForm`；但精确的 ACE 类型/flags/顺序/边界解析、写后验证和回滚判断来自 helper 自写的原始结构解析与逐字节比较，不把 `RawSecurityDescriptor`、托管规则或 SDDL 文本当作精确 oracle。生成 updated 后立即用 `VerifyWrite` 自检，失败则尚未创建收据。
- 生成 updated 后先在同句柄上 `EnsureBaseline(baseline)` 逐字节确认基线未变（否则 `DACL baseline changed before write; refusing ACL preparation.`）；然后才创建 `<BackupDir>/<GUID>.json` 收据；再调用 `ApplyVerified`。`ApplyVerified` 写前再次 `EnsureBaseline`，写时只携带 `DACL_SECURITY_INFORMATION`，从不修改 Owner/Group/SACL，也不传播到子对象。
- `ApplyVerified` 绝不按路径重开句柄：写前基线检查、写入、写后原始读回、验证、回滚写入、回滚读回都在传入的同一个 `AutoAclDirectoryDaclHandle` 上完成。
- `VerifyWrite` 要求写后 ACE 数恰好为 baseline+1；旧 ACE 的完整原始字节与相对顺序完全一致；插入索引必须等于按基线算出的索引；预期索引的新 ACE 完整原始字节必须等于独立构造的预期 `CommonAce`（类型、flags、mask、SID、无回调、无 opaque 全部精确）；控制位符合基线可写预期。索引错、mask 如 `0x180000`、新 ACE 带继承/OI/CI/NP/IO/INHERITED/flags 或类型/SID 改错、旧 ACE 字节/顺序变化、控制位变化都会失败。
- 写入抛错报 `WRITE_OWNER write failed: ...`；写后读回或验证失败报 `WRITE_OWNER verification failed: ...`。两类失败都会尝试用同一句柄写回 baseline，再同句柄读回执行 `VerifyRollback`（控制位、状态、ACE 数量、每个 ACE 原始字节顺序完全一致）。只有回滚读回确认成功，才在原错误后注明回滚已恢复并验证。
- 回滚写本身失败报 `WRITE_OWNER rollback failed: ...`；回滚读回或比较失败报 `WRITE_OWNER rollback verification failed: ...`。两种消息都包含原始错误并明确 `workspace ACL state is uncertain`。成功时脚本才输出 `prepared`。

## 备份目录与收据

- 统一目录为 `<DSH_HOME>/AUTO-ACL/acl-backups`。`workspaceBackupDirectory(source)` 的规则：`DSH_HOME` 为 `undefined`、`null` 或空字符串时回退 `<os.homedir()>/.dsh`；非空但非字符串、相对路径（如 `relative-home`、`C:relative`）或纯空白抛 `Invalid DSH_HOME: expected an absolute path`；绝对路径照旧。spawn 参数和 120 秒超时诊断共用该 helper。
- `preparationSpawnSpec` 可以同步抛上述校验错误；`runPreparation` 在返回的 Promise 内校验，因此无效 `DSH_HOME` 返回 rejected Promise 且不 spawn 解释器。
- 文件名仍为 `<GUID>.json`，由 `Set-Content -Encoding UTF8` 写入（Windows PowerShell 5.1 会写 UTF-8 BOM）。
- 只有 `needs-preparation` 且 updated、写前 `EnsureBaseline` 都成功后，才在真正写入前生成收据；`ready`、拒绝、预写发现不可逆状态都不生成。
- 字段保持不变：`workspace`、`userSid`、`dacl`、`added = 'WRITE_OWNER (directory only)'`、`schemaVersion: 1`（整数）、`plugin: 'AUTO-ACL'`、`createdAtUtc: [DateTime]::UtcNow.ToString('o')`。`dacl` 不是用 SDDL 反写 ACL，而是实际原生基线 `Inspection.DaclSddl` 的 Access SDDL（不含 SACL）。
- 收据仍不是原子写入，也没有校验和、写后 DACL 或回滚结果字段；若进程/机器在收据写入后崩溃或被超时 kill，需要人工对照收据与根目录 ACL。

## WSL 路径边界

`Get-AutoAclWorkspaceNtfsState` 的运行时正则未改动。它按路径拼写分类，不是文件系统能力探测；命中只输出 `ready`（无 NTFS ACL 可准备，不代表已经授予 NTFS `WRITE_OWNER`）：

- 接受 `\\wsl.localhost\...`、`\\wsl$\...`；
- 可带可选前缀 `\\?\UNC\`，大小写不敏感；
- host-only 拼写 `\\wsl.localhost\` 与 `\\wsl$\` 也返回 `wsl-redirector`；
- 不接受 `\\wsl.localhost.evil\...`、普通 UNC（如 `\\server\share`、`\\?\UNC\server\share`）或本地盘（如 `C:\work`）。

## 已知限制

- 仅支持 Windows 与 `workspace-write`；不处理 `additionalWritableRoots` 或其他会话/其他根目录的批量准备。
- 支持的 DACL 只是标准文件/目录 Allow/Deny 的 canonical 子集；含对象/回调 ACE、未知控制位或非 canonical 顺序的合法系统 ACL 会被 fail closed 拒绝，不会尝试重写。
- 同一实例成功缓存后，后续调用仍执行绝对路径校验、`realpath` 规范化及祖先重解析点检查，只跳过 runner 调用与 DACL 重读；外部工具修改 DACL 后，该实例不会察觉，需要新实例才会复核。没有跨进程锁，多个 DSH 宿主/进程同时准备同一根目录或备份目录不受协调。
- 120 秒超时会 kill 当前 PowerShell 子进程，但 ACL 状态可能未知；此时诊断只指出备份目录位置，不会自动判断应保留还是回滚。成功返回后也不自动撤销 ACE。
- `ready` 路径信任主机既有授权；不校验 WSL Linux 侧权限，也不为 WSL 写 NTFS ACL。
- 异常中断、权限被外部收回、重解析点竞态或回滚失败时没有更强的恢复机制；回滚失败时如上述明确报告不确定，不会宣称已恢复。
- 没有自动备份轮转/清理、手动清理按钮、保留策略，也没有反向撤销插件新增 ACE 的功能。
- 工具名单是固定代码；宿主未来新增的 shell/PTC 工具名不会被自动覆盖。
- 低完整性标签、旧 Medium 文件/目录搬移与能力 ACE 缺口的分析仅见 [改良方案.md](./改良方案.md)，未实现、未在本机完成标签实验，也不是 AUTO-ACL 的职责。
- 本包未实现也不宣称实现第二套沙箱隔离、自动清理或后台守护。

## 测试

测试只使用 Node 内置模块，无外部依赖，无需安装或构建。以下命令需在仓库根目录执行：

```powershell
Set-Location 'F:\AUTO-ACL'
node --check lib/workspace-preparation.js
node --test --test-isolation=none tests/workspace-preparation.test.mjs
node --test --test-isolation=none tests/workspace-acl-decisions.test.mjs
node --test --test-isolation=none tests/workspace-acl-native.test.mjs
node --test --test-isolation=none tests/workspace-acl-smoke.test.mjs
node --test --test-isolation=none
```

PowerShell 改动后需用 Windows PowerShell 5.1 解析 `bin/*.ps1` 与 `tests/fixtures/*.ps1`。测试内容：

- `tests/workspace-preparation.test.mjs`：纯单测与生命周期。覆盖平台/模式 no-op、无效根、junction/symlink、父目录枚举失败 fail-closed、大小写变体放行、并发去重与缓存、关闭排水、工具白名单、错误分类（含全部新原始事务前缀）、`PSModulePath` 清理、`DSH_HOME` undefined/null/空回退与相对/空白拒绝、`preparationSpawnSpec` 同步抛、`runPreparation` 拒绝且不 spawn、注入 `realpathSync.native`、不存在根及注入 `realpath`/`lstat` 抛错的 rejected Promise。
- `tests/workspace-acl-decisions.test.mjs`（仅 Windows）：通过 PS 5.1 加载同一 `bin/workspace-acl-dacl.cs`、dot-source `workspace-acl.ps1`，纯内存覆盖状态、NULL/missing/empty、非法结构与截断、全部控制位/ACE 类型/flags、canonical、AI/AR/P/PAI 可读写分类、Add/VerifyWrite/VerifyRollback 正负例（含 `0x180000`、继承/IO/OI/CI/NP/INHERITED、索引错、旧字节/顺序改、控制位变）以及 26 条 WSL 路径矩阵。测试夹具中的 descriptor builder/mutator 与生产 helper 独立；不需要 ACL 写权限。
- `tests/workspace-acl-native.test.mjs`（仅 Windows）：在 `os.tmpdir()` 隔离目录加载生产 helper，对 `AI`、`P`、`PAI` 基线逐一用独立 oracle 原生读回；直接调用生产 `OpenWrite`+`ApplyVerified`，传故意错误（mask `0x180000`）的 updated 触发 `WRITE_OWNER verification failed` 与真实同句柄回滚；用同句柄读回、`VerifyRollback` 及独立 oracle 原始字节确认完整恢复。成功写入后除生产 `VerifyWrite` 外，独立 `AutoAclNativeOracle.ParseRaw` 还会自行解析原生 raw：核对控制位、ACE 数 +1、旧 ACE 原始字节与顺序、新 ACE 的独立完整预期字节（type 0/flags 0/mask `0x80000`/SID/无回调无 opaque），避免同源自证。另有只读句柄触发 `WRITE_OWNER rollback failed:`，断言原始错误、`workspace ACL state is uncertain` 与 ACL 不变。生产脚本没有测试开关。
- `tests/workspace-acl-smoke.test.mjs`（仅 Windows）：只在 `os.tmpdir()` 下创建隔离根与独立 `DSH_HOME`。受限基线同时包含当前用户 `OICI` Allow（`Modify+ChangePermissions+Synchronize`，保留 WRITE_DAC 供清理）和 `None/None` Allow（`Modify+Synchronize`），均不含 WRITE_OWNER。`Get-Acl`/`Set-Acl` 只在 SETUP 中用于写入初始夹具 DACL 和检查所有者，不作为 raw/SDDL oracle。测试内新增完全独立的测试专用 C# `AutoAclSmokeNativeOracle`（`CreateFileW(READ_CONTROL, FILE_FLAG_BACKUP_SEMANTICS)` + `GetKernelObjectSecurity(OWNER|DACL)` 读取自相对原始字节，不调用生产 `AutoAclDirectoryDaclHandle`/`Inspect` 或任何生产 helper）。SETUP 后基线、root 写入前后、两个子对象写入前后、第二次 ready 后的 root 全部由该原生 oracle 读取；收据期望 SDDL 由测试侧 `RawSecurityDescriptor(基线原始字节).GetSddlForm(Access)` 获取，不使用 `Get-Acl` 的 SDDL 或托管二进制。Node 严格解析原始字节：检查 self-relative/`SE_SELF_RELATIVE` 与 `SE_DACL_PRESENT`、owner/DACL/ACL/ACE 边界、标准 Allow/Deny、SID revision/长度恰好填满 ACE（无回调/opaque）、无尾随字节。写入后内核 raw 必须恰有 3 个 ACE：前两个与基线原始字节和位置逐字节相同；第三个完整 raw 等于独立手工编码的 `CommonAce(type 0, flags 0, mask 0x80000, current SID, no callback, no opaque)`；控制位逐位不变。已删除依赖 `Get-Acl`/DirectorySecurity 合并视图的 `addedRule exact rights === WRITE_OWNER` 断言。子文件/子目录 raw 字节完全相同且不继承 WRITE_OWNER；恰一份收据且 `dacl` 等于原生基线 SDDL；不写 `dsh-ops`；新实例 `ready` 不新增收据且 root raw 字节完全不变。结束时对隔离根执行 `icacls /reset /C` 后再删夹具；失败以测试失败/AggregateError 报告。

### 实际验证记录

最终复跑环境：**普通 Medium 令牌**（Lead 实际执行，本实现者同步记录）。

**项目自有四个测试文件（显式命令）**

```powershell
node --test --test-isolation=none tests/workspace-preparation.test.mjs tests/workspace-acl-decisions.test.mjs tests/workspace-acl-native.test.mjs tests/workspace-acl-smoke.test.mjs
```

结果：**tests 79, pass 79, fail 0, skipped 0, cancelled 0**。

- `tests/workspace-preparation.test.mjs`：**20/20 PASS**。
- `tests/workspace-acl-decisions.test.mjs`：**54/54 PASS**（27 个命名用例组、26 条 WSL 路径矩阵及 Node 子测试计数）。
- `tests/workspace-acl-native.test.mjs`：**4/4 PASS**。AI/P/PAI 均完成真实写入与故意错误 updated 的真实回滚，并由独立 oracle 确认基线原始字节恢复；首轮后加强的成功路径独立 raw 解析断言（控制位、ACE 数 +1、旧 ACE 原始字节/顺序、新 ACE 独立完整预期字节）同样通过，不只依赖生产 `VerifyWrite`。只读句柄用例触发 `WRITE_OWNER rollback failed:` 并保持 ACL 不变。
- `tests/workspace-acl-smoke.test.mjs`：**1/1 PASS**。已改用独立测试专用原生 P/Invoke 原始描述符 oracle，写入后内核 raw 恰 3 个 ACE、旧 ACE 逐字节保留、新 ACE 完整精确、子对象不变、收据 SDDL 等于原生基线 SDDL、第二实例 ready 不改 raw/不增收据等断言均通过。

**自动发现全量**

`node --test --test-isolation=none`（无显式文件参数）：**tests 95, pass 95, fail 0, skipped 0, cancelled 0**。其中 **79** 个来自上述项目自有四个测试文件，另 **16** 个来自工作区中无关、未跟踪的旧副本 `AUTO-ACL/` 的旧 tests。16 个旧副本用例不属于本项目本轮改动或基线；**本项目自有基线测试数量是 79/79**，95/95 只是包含旧副本的自动发现全量结果，不能把 95 写成项目自有基线测试数量。

**历史诊断（已修复且复跑通过）**

- smoke 首轮在 Medium 曾 FAIL：`tests/workspace-acl-smoke.test.mjs:205 write adds exactly one ACE`，实际 2 期望 3。根因是旧测试 oracle 的 `Get-Acl(...).GetSecurityDescriptorBinaryForm()` 属于 `DirectorySecurity` 托管合并视图，会把两个同 SID、`None/None` 的 Allow ACE 合并成一条 `0x1B01BF`，并非内核真实 DACL；当时生产 helper 未改，也没有把期望降为 2。改用独立测试专用原生 raw oracle 并删除托管合并视图精确断言后，已在普通 Medium 令牌复跑，smoke 与全部项目自有测试均通过。

**尚未单独原生触发的错误分支：**

- `WRITE_OWNER rollback verification failed:`（回滚写入成功，但同句柄读回或比较失败）尚未由原生测试单独注入触发。`VerifyRollback` 的负向比较由纯内存 decisions 测试覆盖；`WRITE_OWNER rollback failed:`（回滚写本身失败）由只读句柄原生用例覆盖。不得把这两类不同失败混写成均已原生实测。
