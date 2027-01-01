# AUTO-ACL 技术文档

> 状态：`0.2.0` 公开 npm 分发目标；**Host-only 实现与许可证切换（MITNC-1.1）已完成，本地验证通过（Lead 130/130），发布预检与 pack 核验通过；Gate A 待用户验收/授权；尚未发布。** 许可证切换已提交为 `844ee86`，未创建完成书，未发布到 npm，未安装或迁移任何 DSH profile。
>
> 当前包是 Windows Host-only ACL 插件：仅含 Host ACL 运行时代码、公开文档与 `dsh.bundle.patch`。不包含插件前端运行时、更新网络/存储/UI、定时器或自动更新代码；版本检查与更新由 DSH 原生 Plugin Manager 独立提供。`package.json.version` 保持 `0.2.0`，`description` 描述 Windows workspace-write ACL preparation 及经 npm 分发给 DSH 原生 Plugin Manager 更新。

## 功能边界

- **Host**：冻结的 v0.1.1 Windows ACL/事件挂载实现。只在权威 `sandboxPolicy.resolve({ session })` 给出本地 `workspace-write` 根时，为缺少前置条件的根目录添加目录级、非继承 `WRITE_OWNER` ACE；后台仍由 DSH 沙箱负责 Low 标签、capability SID、令牌和完整隔离。AUTO-ACL 不是第二套沙箱。
- **分发形态**：Host-only npm bundle，公开入口 `./index.js`，bundle patch `./cordis.patch.yml`，无依赖、无生命周期脚本、无前端入口或前端依赖接线。
- **原生更新**：唯一联网更新界面与操作来自 DSH 内置 Plugin Manager；插件不调用 `updateBundle` 或任何 `pluginManager` 更新/查询接口，不自行检查、下载、安装、渲染或持久化。
- **发布工具**：`release-tools/release-preflight.mjs` 是本地只读、零依赖、不随包的发布预检；手动 npm 发布不由插件 runtime 执行。

## ACL 前置准备：触发与状态机（v0.1.1，冻结）

- 仅 Windows；在单个 `ctx.effect` 中注册会话/工具事件。每 Session 维护权威根目标表、临时 provisional 与激活代次；所有可变状态位于实例闭包，无模块级可变状态。
- 根提示只用于复用已有权威目标或同 hint provisional，绝不替代 `sandboxPolicy.resolve({ session })` 作为 ACL 路径。只有确定 `workspace-write` 且非远端才解析；非 ws/远端直接放行 DSH 原工具链。
- `agent/created` 的 startup、resume、fork、subagent 都进入同一状态机；`agent/disposed` 删除 Session 可见状态，已启动 trigger 仍由实例排水。
- 每个 Session/权威根最多两次尝试，初始失败立即第二次；每次子进程尝试 30000ms。首次解析成功保存 policy 供重试复用；失败终态在 ws 下门禁相应本地工具，非 ws 放行原工具。
- ready 快路径只做内存状态检查，不重新 resolve、读文件或检查 ACL。切换根后旧链完成不得覆盖新当前根；每步 await 醒来重新读取 current，采用 follow-current 语义。closing 后拒绝新工具并等待已启动工作与重试链结算；disposer 幂等。

## 原始 DACL 决策、写入与回滚（v0.1.0 已验证底层）

- 所有 ACL I/O 由 `bin/workspace-acl-dacl.cs` 的单个目录句柄执行：先 `OpenRead` 读取原始自相对安全描述符与完整预决策，只有 `needs-preparation` 才 `OpenWrite`。写句柄打开后重新读取基线并重新决策，不复用只读快照。
- 原始结构解析校验控制位、ACE 类型/掩码/顺序/边界与 canonical 顺序；仅支持普通 Allow/Deny。NULL DACL、missing、空 DACL 与非空 DACL 分开处理；异常结构、未知控制位、未知 ACE、非 canonical 顺序均 fail closed。
- 写入仅添加一条 `CommonAce(None, AccessAllowed, 0x80000, currentUserSid, false, null)`，插在首个 inherited ACE 前（无则末尾；空 DACL index 0）。不改所有者、组、SACL、旧 ACE、子对象；不添加继承/IO/同步位或其他掩码。
- 写前后用同一句柄逐字节验证控制位、ACE 数、旧 ACE 顺序/原始字节与新 ACE 精确字节；写前基线变化、写失败或验证失败拒绝成功。失败时同句柄回滚并读回验证，区分 `WRITE_OWNER write failed:`、`verification failed:`、`rollback failed:` 与 `rollback verification failed:`；不得将不确定状态报告为成功。
- 收据仅在需要写入且写前基线复查通过后创建于 `DSH_HOME` 下的 `AUTO-ACL/acl-backups/<GUID>.json`，记录 workspace、userSid、实际基线 Access SDDL、schemaVersion 1、plugin、createdAtUtc 与 added 标记；不迁移旧收据、不触碰旧 `dsh-ops`。
- 路径处理拒绝 symlink/junction 与祖先重解析点，校验 `DSH_HOME` 或回退配置；WSL 路径按 `wsl-redirector` 放行，不声称写过 NTFS ACL。超时、关闭、错误分类与收据语义由 Host 测试覆盖。完整冻结约束以仓库维护文档和测试为准。

## 纯 DSH 原生 Plugin Manager 更新

### 唯一更新流程

AUTO-ACL 不实现后台自动检查、版本筛选、更新执行或自有更新 UI。联网更新完全由 DSH 原生 Plugin Manager 提供：

1. 用户打开插件详情页时，DSH 原生触发一次版本检查；用户点击原生“重新检查”或刷新插件页时，由原生流程再次查询。
2. DSH 原生“版本”区块显示候选；用户点击原生“更新”按钮后，由 DSH 调用其 `updateBundle` 并负责确认、进度、HMR/回滚、重启提示、列表与状态刷新。
3. registry、代理/镜像、兼容性、弃用、下载校验及安装安全边界均归 DSH 原生实现；本仓库不调用或替代这些接口。

### 预发布版本的原生显隐

DSH 原生默认摘要只考虑稳定且未弃用、兼容的候选，默认隐藏预发布版本。当发布列表存在预发布版本时，原生界面显示“显示预发布版本”复选框；用户勾选后，兼容且未弃用的预发布版本行也提供原生“更新”按钮，允许用户主动选择并手动更新预发布版本。因此本插件不提供“只允许稳定版”的强限制，也不实现版本筛选或禁止预发布更新的逻辑；若将来需要强制禁止预发布，须另立方案。

### 安装渠道：registry-only

原生版本区块只对通过 registry 安装且 `pkg.update === 'registry'` 的第三方 bundle 显示。本地 `file:`/tgz 安装不显示原生版本区块或更新按钮，不能由插件自动更新；须先取得受权手动发布并一次性迁移到 registry 安装。当前真实 profile 未迁移，不引导手改 profile。

### 插件运行时代码边界

- 包内只有 Host ACL runtime 与 bundle patch，不含任何更新实现、插件自有前端代码、消息注册、浏览器存储、定时器、Remote 调用或网络 API。
- `package.json` 的 `exports` 精确为 `.`、`./locale/*.json`、`./icon`、`./package.json`；`dsh` 仅含合法 `bundle.patch`，不含旧前端接线；`files` 为 9 项 Host-only 白名单。旧阶段存在过的无副作用前端兼容目录已从当前发行包移除，不属于当前运行时或构造。
- 历史阶段的自动自检与无副作用前端兼容方案均已被取代，仅留在未跟踪计划/实现归档与 Git 历史中，不是当前功能、验证命令或安全承诺。

## 分发与手动发布

### 包边界与脚本位置

- `package.json.files` 为 Host-only **9 项**白名单：`index.js`、`lib`、`bin`、`cordis.patch.yml`、`locale`、`icon.svg`、`README.md`、`SECURITY.md`、`docs/readme.md`；`LICENSE` 由 npm 自动包含。实际 npm 包预期为 14 个文件（含自动包含 LICENSE/package.json 等运行所需内容），以实际 pack dry-run 为准。`release-tools/` 仅维护预检，不随包；tests、CI、本地 ignored 文档、构建产物、缓存与 tgz 不进入包。
- `package.json` 保持 `name: auto-acl`、`version: 0.2.0`、无 `private`、无依赖/生命周期脚本；`license` 为官方 npm 自定义许可证写法 `"SEE LICENSE IN LICENSE"`，指向包内 MITNC-1.1 `LICENSE`。`publishConfig` 仅精确 `registry: https://registry.npmjs.org/` 与 `access: public` 两键。公开元数据保持；Host-only exports、`dsh.bundle.patch`、scripts 与白名单固定。
- `release-tools/release-preflight.mjs` 仅 Node 内置只读能力，默认根由自身目录父级取得，不依赖 cwd；不联网、不调 npm、不写文件、不启动子进程、不读凭据环境、不导入 runtime，也不依赖 GitHub Actions workflow。预检与测试保留对旧前端入口、旧前端接线、旧运行时目录/文件的负向拒绝；这些字面量只用于防回归，并不表示包仍包含它们。

### 预检与本地验证命令

```powershell
git status --short --branch --untracked-files=all
node --check release-tools/release-preflight.mjs
node --check tests/release-preflight.test.mjs
node --check tests/workspace-preparation.test.mjs
node release-tools/release-preflight.mjs --tag v0.2.0
node release-tools/release-preflight.mjs --tag v0.2.1
node --test --test-isolation=none tests/release-preflight.test.mjs
node --test --test-isolation=none tests/workspace-preparation.test.mjs
node --test --test-isolation=none
npm pack --dry-run --json --ignore-scripts
git diff --check
```

- 匹配 tag `v0.2.0` exit 0；`v0.2.1` 预期 exit 1（包版本保持 0.2.0）。预检会拒绝旧前端字段、旧运行时目录/文件与任何超出 Host-only 白名单的包路径，仍严格校验 `publishConfig` 两键、必需普通文件、只读词法/运行时 fs、`license` 字段、MITNC-1.1 文本关键标记/版权/上游占位拒绝与文档版本标记。
- 发布使用用户本机 npm 登录+2FA 手动流程，凭据不进入仓库/日志；GitHub Actions、OIDC、自动 CI provenance 不属于本版交付且未验证，不新增或依赖 GitHub Actions 发布工作流。

### 手动发布与迁移流程（尚未验证）

1. 用户另行授权并确认官方 registry 的 `auto-acl` 名称可用后，本机 npm 登录+2FA 手动发布 `auto-acl@0.2.0`。
2. 发布后由用户在 DSH Plugin Manager 一次性移除旧 `file:...auto-acl-0.1.1.tgz` 安装并改为 registry 安装；不手改 profile、不安装或迁移未授权环境。
3. registry 安装后才可能显示 DSH 原生版本区块。打开详情页/重新检查/刷新/更新按钮、预发布展开与手动更新均由 DSH 原生负责；实际行为、版本查询与更新回滚仍待阶段 B/C 实测。

## 测试与当前验证状态

### 测试矩阵（当前 Host-only 包）

- `tests/release-preflight.test.mjs`：**11 项**。覆盖严格 publishConfig 两键、Host-only 公开元数据与 bundle patch、`license`/MITNC-1.1 文本严格校验、9 项 files 精确白名单、所有必需普通文件及目录冒充失败、静态词法扫描与运行时 fs 只读护栏、CLI/tag/cwd、错误元数据/重复键/LICENSE/文档失败分支，以及旧前端入口、旧前端接线多形态、旧运行时文件清单和实际目录的负向拒绝。预检生产脚本仍无网络/写/子进程/依赖。
- `tests/workspace-preparation.test.mjs`：**60 项**，冻结 Host 单测与状态机未改；package 仍断言 version 0.2.0/无 private。
- Windows ACL 套件：decisions **54** 项纯内存、native **4** 项真实原生写入/回滚、smoke **1** 项真实 ACL；本轮未改逻辑。完整可运行套件合计 11+60+54+4+1 = **130**。旧专用前端运行时测试已随旧运行时移除，不删除其他测试逻辑、不建替代。

### 最终验证结果（许可证切换后 Lead 实跑，当前有效）

- **Lead 放宽权限全量**：在许可证切换后的工作树运行 `node --test --test-isolation=none`（含真实 Windows PowerShell ACL/native/smoke），**tests 130 / pass 130 / fail 0 / cancelled 0 / skipped 0 / todo 0**，`duration_ms 11124.1854`（约 11.12 秒），exit 0；分项 release-preflight **11**、workspace-preparation **60**、decisions **54**、native **4**、smoke **1**。当前包只有这五项测试分项，旧运行时专用测试已随旧运行时删除。
- **许可证测试覆盖**：新增 `license field and bundled MITNC-1.1 text are strictly validated`，验证字段只接受 `SEE LICENSE IN LICENSE`，拒绝 Apache-2.0/MIT/`LicenseRef-MITNC-1.1`/缺失等错值；对 LICENSE 注入上游 `The Shop` 占位版权、旧 Apache 文本、缺 SPDX、缺 No Capture 条款、缺免责声明与截断文本均失败；合法当前文本通过。
- **预检、pack 与工作树**：Lead 实跑 `--tag v0.2.0` exit 0、`--tag v0.2.1` exit 1；pack dry-run 为 `auto-acl@0.2.0`、**entryCount 14**，LICENSE 为 **7923 字节**的 MITNC-1.1 转换文本（官方原文版权行替换为 `Copyright (c) 2026 Natsume-Anan`；将版权行还原后 Git blob SHA-1 与官方 `93d2763e0ca6c22aae79821a3adb3cceaa22810d` 一致）。其余 13 项为 README.md、SECURITY.md、bin/prepare-workspace.ps1、bin/workspace-acl-dacl.cs、bin/workspace-acl.ps1、cordis.patch.yml、docs/readme.md、icon.svg、index.js、lib/workspace-preparation.js、locale/en.json、locale/zh.json、package.json。`git diff --check` exit 0；受保护 Host/ACL 代码与测试零 diff；无 staged、无 root tgz/cache；旧前端运行时目录与专用测试不存在；许可证切换已提交为 `844ee86`，工作树干净。
- **历史独立验证**：Host-only 收敛提交 `021ab63` 在许可证切换前通过 Tester 独立可执行验证（可执行项 PASS；受限环境 76/70/6 的 6 项为既有 PowerShell ACL 启动 `EPERM`，已由 Lead 129/129 复跑）与 Reviewer 审查（通过，无剩余缺陷）。该轮验证与计数仅对许可证切换前的 Host-only 状态有效，本轮许可证变更由 Lead 完成上述测试、预检与 pack 核验；Gate A 仍待用户验收/授权，尚未发布。

## 许可证

自尚未发布的 `0.2.0` 起，本项目采用 **MIT + No Capture License (MITNC-1.1)**：

- SPDX 自定义标识：`LicenseRef-MITNC-1.1`；`package.json.license` 为官方 npm 自定义许可证写法 `"SEE LICENSE IN LICENSE"`。
- 版权：`Copyright (c) 2026 Natsume-Anan`。`LICENSE` 为官方 `v1.1` 文本，仅替换版权行；完整条款以 [LICENSE](LICENSE) 为准。
- 性质：**source-available，不是 OSI 批准的开源许可证**。`NC` = **No Capture**，不是 NonCommercial；非 Excluded Party 仍获 MIT 式使用、复制、修改、发布、分发、再许可与销售权利，排除规则、安全港、终止和恢复由其全文规定。
- 历史授权：`v0.1.0`、`v0.1.1` 已按 Apache-2.0 发布，仍适用当时的 Apache-2.0 授权；本次切换不撤销既有授权。
- 预检与测试强制 `package.json.license`、MITNC-1.1 标识与关键条款、本项目版权，并拒绝上游占位版权与不完整文本。

## NOT VERIFIED

- 真实 npm 发布、registry 上 `auto-acl` 元数据/tarball、手动凭据/2FA 流程；许可证切换已提交为 `844ee86`，未发布、未安装或迁移任何 profile。
- 真实 DSH Desktop 的 Plugin Manager 原生“版本”区块渲染、详情页自动触发/重新检查/刷新、预发布展开复选框与兼容性/弃用/非 bundle 判定、原生“更新”按钮及其 `updateBundle`、确认/进度/HMR/回滚/重启/刷新均 **NOT VERIFIED**。这些由 DSH 宿主实现，不是本插件代码。
- 真实 registry 答案、网络/signing/代理镜像、`0.2.1` 实际更新或回滚、本地 `file:` 迁移到 registry 均 **NOT VERIFIED**。
- OIDC、GitHub Actions 自动发布和 CI provenance 不在本版交付/未验证。旧阶段前端运行时与自定义检查/存储行为已被移除，不属于当前需要验证的功能；其历史从未作为当前版本真实宿主验证证据。
- Host 冻结侧历史说明：`WRITE_OWNER rollback verification failed:` 无原生单独注入触发，纯内存决策测试覆盖其负例；`WRITE_OWNER rollback failed:` 由只读句柄原生测试覆盖。Host 代码未改；当前普通权限最终全量已由 Lead **130/130** 实测通过，包含 decisions、native、smoke 的真实 PowerShell ACL 路径。Gate A 仍待用户验收/授权。
