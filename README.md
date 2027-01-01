# AUTO-ACL

> 为 DeepSeek Harness 的 Windows `workspace-write` 会话准备一次性 ACL 前置条件；插件更新完全交由 DSH 原生 Plugin Manager。

AUTO-ACL 是仅面向 Windows 的 DeepSeek Harness（DSH）Host + Client bundle，包名固定为 `auto-acl`。Host 半侧为权威工作区根补齐目录级、非继承的 `WRITE_OWNER` ACE；随包的 `online-update/client.js` 只是惰性兼容占位，**无后台自动检查、无自有更新 UI/设置/持久化/网络/更新 API**；**AUTO-ACL 不是第二套沙箱，也不是自动更新器，插件自身不下载、不安装、不自动更新。**

> 状态：`0.2.0` 公开 npm 分发目标；**v0.2.0.1 纯原生修订已实施；本地验证通过（Lead 132/132）；tester 独立验证通过；reviewer 审查通过，无剩余缺陷；Gate A 待用户验收/授权；尚未发布。** HEAD 仍为 `b053bb1`，未 commit、未创建完成书、未安装或迁移任何真实 profile。
> 平台：Windows（`win32`）；DSH 引擎：`^0.3.0-rc.4`
> 包入口：Host `./index.js`；Client `./online-update/client.js`（惰性兼容模块）
> **NOT VERIFIED**：真实 npm 发布、DSH Desktop 原生 Plugin Manager“版本”区块的真实 registry 查询/预发布展开/更新按钮与 HMR/回滚、`0.2.1` 实际更新、registry 安装迁移以及 OIDC/provenance。GitHub Actions/OIDC 不属于本版交付。

## ACL 前置准备（冻结的 v0.1.1 runtime）

当工作区会话首次进入 `workspace-write`，或进入一个新的权威工作区根目录时，AUTO-ACL 为缺少前置条件的根目录补上一条目录级、非继承的 `WRITE_OWNER` ACE，使 DSH 沙箱后端随后能够完成自己的完整性与权限配置。

- 只处理权威 `sandboxPolicy.resolve({ session })` 给出的 `workspace-write` 根目录；不接管 `additionalWritableRoots` 或任意模型参数路径。
- 只添加一条精确的目录级 `WRITE_OWNER`（`0x80000`）ACE，不继承到子对象；不改所有者、组、SACL、已有 ACE 或子对象 ACL。
- 不写 Low 完整性标签、capability SID、`Everyone` deny 或受限令牌；这些仍由 DSH 沙箱后端负责。
- 事件驱动、每 Session/根目标最多两次尝试，每次 30 秒；ready 后工具快路径只做 O(1) 内存检查。
- 原始 DACL 经同一目录句柄读取、写入、逐字节验证并尝试回滚；保守 fail-closed，收据写入 `DSH_HOME` 下的 `AUTO-ACL/acl-backups`。

v0.2.0.1 修订不改变 `index.js`、`lib/**`、`bin/**`、`locale/**`、`cordis.patch.yml`、`icon.svg` 或 `LICENSE`。完整 ACL/状态机语义见 [完整技术文档](docs/readme.md)。

## 更新方式：纯 DSH 原生 Plugin Manager

**`v0.2.0.1` 是计划修订标识，不是 npm/SemVer 版本号、包版本或 Git 发布 tag。** `package.json.version` 保持 `0.2.0`；本修订与阶段 A 的未发布改动共同作为 `auto-acl@0.2.0` 交付。

- **唯一更新路径**：在 DSH Desktop 内置 Plugin Manager 中完成。打开插件详情页时由 DSH 原生触发一次版本检查；用户点击原生“重新检查”或刷新插件页时，由 DSH 原生再次检查。点击原生“更新”按钮时，由 DSH 调用其原生 `updateBundle` 并处理确认、进度、HMR/回滚、重启提示、列表刷新与状态同步。AUTO-ACL 插件自身不发起这些操作，也不提供替代按钮或覆盖内置 UI。
- **预发布版本**：默认隐藏预发布版本，默认摘要只提示稳定、未弃用且兼容的原生候选；当列表存在预发布版本时，DSH 原生显示“显示预发布版本”复选框。用户可主动勾选展开，兼容且未弃用的预发布版本也提供原生“更新”按钮，允许用户手动选择并手动更新预发布版本。本插件不实现稳定版强限制，也不会自行过滤、阻止或替代该原生流程。
- **安装渠道前提**：内置原生“版本”区块只对通过 registry 安装且 `pkg.update === 'registry'` 的第三方 bundle 显示。本地 `file:`/tgz 安装没有该版本区块或原生更新按钮，不能被插件自动更新；须先通过受权发布并迁移为 registry 安装。迁移、实际 registry 查询及真实更新执行均 **NOT VERIFIED**。
- **`online-update/` 的真实作用**：保留目录、文件和 `package.json` 的 Client 接线，仅作为随 npm 分发的无副作用惰性兼容占位，为未来扩展保留运行时边界；**它不是自动检查实现**。`online-update/client.js` 通过 `window.__ModuleLoader__.load` 仅注册 id `auto-acl`，`factory()` 不接收也不调用 `require('react')`，返回 `{ inject: [], apply() {} }`；`apply` 不读取或修改上下文、不注册 slot/locale/事件、不启动 timer/interval、不读写 Cookie 或 storage、不调用 Remote/网络/更新 API、不渲染任何按钮、面板、状态行、徽标或 toast。插件不提供自有配置或更新 UI。
- **DSH 更新边界**：registry、代理/镜像、版本查询、兼容性/弃用判断、预发布显隐、更新下载与安装回滚均由 DSH 原生 Plugin Manager 掌握。本仓库不实现或承诺替代这些边界，真实桌面行为仍须阶段 B/C 单独授权实测。
- **已移除的旧方案（历史）**：此前基于插件后台定时器、自有配置/面板/徽标、浏览器 Cookie 与插件侧只读 Remote 查询的自动检查方案已由 v0.2.0.1 修订取代，不再是当前功能或安全承诺；“稳定版强限制”也不存在。

## 安装与迁移（发布后，尚未验证）

1. 由用户本机完成受权手动 npm 发布后，在 DSH Desktop 使用 **Plugins → Add plugin** 安装 `auto-acl@0.2.0`，或在对应 profile 使用 DSH CLI（如 `dsh plugin --profile <name> add auto-acl@0.2.0`）。Desktop 通过内置 UI/命令管理，不指导手改 profile。
2. 此前以 `file:...auto-acl-0.1.1.tgz` 安装的 profile 需由用户通过插件管理器**一次性移除旧本地依赖并替换为 registry 安装**。本地安装没有原生版本区块，不能使用 AUTO-ACL 的更新功能。
3. 迁移为 registry 安装后，版本检查、可选的预发布手动更新、更新按钮与后续刷新全部由 DSH 原生 Plugin Manager 完成。

## 打包与手动发布

- `package.json.files` 精确白名单为：`index.js`、`lib`、`bin`、`cordis.patch.yml`、`locale`、`icon.svg`、`online-update`、`README.md`、`SECURITY.md`、`docs/readme.md`；`LICENSE` 由 npm 自动包含。**整个 `online-update/` 只有惰性的 `client.js`，仍随包分发**。`release-tools/` 仅是本地发布预检工具，不随包；`tests/`、`.github/`、`.agents-work/`、本地 `AGENTS.md`/`改良方案.md`、`Build_artifacts/` 与 tgz 均不打包。
- 没有运行时或开发依赖、没有安装/构建生命周期脚本；Client 工厂不调用 `require('react')` 或其他模块。
- `description` 准确描述 Windows `workspace-write` ACL preparation，以及经 npm 分发供 DSH 原生 Plugin Manager 更新；不再宣称插件自检或只读稳定版检查。`name`、`version`、`license`、`author`、repository/homepage/bugs、keywords、`publishConfig`、exports、`dsh.client`、scripts、files 其余值保持不变。
- 发布前在最终提交的仓库根运行：

  ```powershell
  node --check online-update/client.js
  node release-tools/release-preflight.mjs --tag v0.2.0
  node --test --test-isolation=none
  npm pack --dry-run --json --ignore-scripts
  ```

- `release-tools/release-preflight.mjs` 仍是只读、零依赖、不随包的本地 Node 内置模块预检：校验公开元数据、Host/Client 接线、包白名单、必需普通文件、`publishConfig` 严格仅精确 `registry`/`access` 两键、License 与文档版本标记。它不联网、不调用 npm、不写文件、不检查 Git 或 GitHub Actions workflow。
- `0.2.0` 发布采用**用户本机 npm 登录 + 2FA 的受控手动发布**。先核实 npm 官方 registry 上 `auto-acl` 名称仍可用；被占用时停下由用户决定，不静默改名。实际发布需另行授权，凭据/OTP/token 不入仓库、日志或聊天。
- `.github` 在此工作区属于现代化工具钩子，不是本项目的 Actions 交付；本版不创建或依赖 GitHub workflow、OIDC、自动 CI provenance。它们保持 **NOT VERIFIED**/不在范围内。

## 本地验证状态（v0.2.0.1 纯原生修订）

最终验证结论（v0.2.0.1 修订后，当前有效）：

- **Lead 最终全量**：在放宽权限环境运行 `node --test --test-isolation=none`（含真实 Windows PowerShell ACL/native/smoke）：**tests 132 / pass 132 / fail 0 / cancelled 0 / skipped 0 / todo 0**，`duration_ms 11360.5562`（约 11.36 秒），exit 0；分项 online-update **4**、release-preflight **9**、workspace-preparation **60**、decisions **54**、native **4**、smoke **1**。
- **Tester 独立验证**：完成，可执行项全部 PASS。其受限环境的自动发现 79 tests/73 pass/6 fail 是受限历史记录，不是当前最终计数；6 项均为既有 Windows PowerShell ACL 启动限制 `EPERM`（decisions 1、native 4、smoke 1），明确不是当前惰性模块或文档/预检逻辑失败。Lead 放宽权限的 132/132 为当前最终结果。
- **Reviewer 独立审查**：通过，**无任何 Blocker/High/Medium/Low/Nit 缺陷，A1–A4 全部正确**；无新回归。Gate A 仍待用户验收/授权。
- **预检、打包与工作树**：Lead 实跑 `v0.2.0` exit 0、`v0.2.1` exit 1；pack dry-run 为 `auto-acl@0.2.0`、**entryCount 15**，仍含 `online-update/client.js`、不含 `release-tools`、tests、`.github`、`.agents-work`、本地文档、构建产物或 tgz；`git diff --check` exit 0；受保护路径零 diff；无 staged；HEAD 仍 `b053bb1`；无新增 tgz/cache。实现者此前 `node --check` 与可运行单测（online 4/4、release-preflight 9/9、workspace 60/60）为开发自测，已被以上独立最终验证覆盖。
- **普通权限受限计数说明**：本修订实现者/Tester 受限环境运行的 **79/73/6** 只作环境限制记录，不是全量失败结论或当前最终计数；最终以 Lead 132/132 为准。

**修订前历史（已被 v0.2.0.1 修订取代，不是当前行为或计数）**：旧阶段 A 自检实现曾有 online-update 16 项、release-preflight 9 项、workspace-preparation 60 项；旧 Lead 放宽权限全量为 144/144（`duration_ms 11202.0458`），旧实现者受限环境为 91 个测试/85 通过/6 失败，更早补测前首版为 141/141，reviewer 旧复审针对的是已移除的自动检查实现。这些仅保留作历史证据，不能用于声称当前惰性修订结果；旧自检的浏览器 Cookie 持久性不再属于当前功能，也从未实测验证。当前最终验证为 v0.2.0.1 的 Lead **132/132**、Tester 独立通过及 Reviewer 通过；真实 npm 发布、DSH 原生版本区块、预发布展开/手动更新、registry 查询与 `0.2.1` 更新/回滚仍 **NOT VERIFIED**，Gate A 待用户验收/授权。

## 文档

- [完整技术文档](docs/readme.md)：冻结 ACL/状态机技术说明、纯 DSH 原生更新边界、分发与手动发布、测试矩阵与未验证项。
- [安全策略](SECURITY.md)
- [许可证](LICENSE)

---

**AUTO-ACL Host 只负责让工作区根目录满足 DSH 所需的 `WRITE_OWNER` 前置条件；完整性隔离、授权边界、版本查询以及更新确认/执行/回滚全部由 DSH 宿主掌握。**
