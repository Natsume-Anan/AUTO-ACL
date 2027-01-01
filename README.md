# AUTO-ACL

> 为 DeepSeek Harness 的 Windows `workspace-write` 会话准备一次性 ACL 前置条件；版本更新完全交由 DSH 原生 Plugin Manager。

AUTO-ACL 是仅面向 Windows 的 DeepSeek Harness（DSH）**Host-only** 插件 bundle，包名固定为 `auto-acl`。Host 只在权威工作区根缺少前置条件时补齐一条目录级、非继承的 `WRITE_OWNER` ACE。插件只包含 Host ACL runtime 与发布文档，**无插件自有更新代码、无后台自动检查、无自有更新 UI、无插件网络或存储代码**。**AUTO-ACL 不是第二套沙箱，不是自动更新器，也不代管 DSH profile。**

> 状态：`0.2.0` 公开 npm 分发目标；**Host-only 实现已完成，本地验证全部通过（Lead 129/129）；tester 独立验证通过；reviewer 审查通过，无剩余缺陷；Gate A 待用户验收/授权；尚未发布。** HEAD 仍为 `eeeb09f`，未 commit、未创建完成书、未安装或迁移任何真实 profile。
> 平台：Windows（`win32`）；DSH 引擎：`^0.3.0-rc.4`；唯一插件运行入口：Host `./index.js`
> **NOT VERIFIED**：真实 npm 发布、DSH Desktop 原生 Plugin Manager“版本”区块的真实 registry 查询/预发布展开/更新按钮与 HMR/回滚、`0.2.1` 实际更新、registry 安装迁移及 GitHub Actions/OIDC/provenance。GitHub Actions/OIDC 不属于本包交付。

## ACL 前置准备（冻结的 v0.1.1 Host runtime）

当工作区会话首次进入 `workspace-write`，或进入一个新的权威工作区根目录时，AUTO-ACL 为缺少前置条件的根目录补上一条目录级、非继承的 `WRITE_OWNER` ACE，使 DSH 沙箱后端随后能够完成自己的完整性与权限配置。

- 只处理权威 `sandboxPolicy.resolve({ session })` 给出的 `workspace-write` 根目录；不接管 `additionalWritableRoots` 或任意模型参数路径。
- 只添加一条精确的目录级 `WRITE_OWNER`（`0x80000`）ACE，不继承到子对象；不改所有者、组、SACL、已有 ACE 或子对象 ACL。
- 不写 Low 完整性标签、capability SID、`Everyone` deny 或受限令牌；这些仍由 DSH 沙箱后端负责。
- 事件驱动、每 Session/根目标最多两次尝试，每次 30 秒；ready 后工具快路径只做 O(1) 内存检查。
- 原始 DACL 经同一目录句柄读取、写入、逐字节验证并尝试回滚；保守 fail-closed，收据写入 `DSH_HOME` 下的 `AUTO-ACL/acl-backups`。

本包不修改 `index.js`、`lib/**`、`bin/**`、`locale/**`、`cordis.patch.yml`、`icon.svg` 或 `LICENSE` 的冻结 Host 内容。完整 ACL/状态机语义见 [完整技术文档](docs/readme.md)。

## 更新方式：纯 DSH 原生 Plugin Manager

**AUTO-ACL 不包含任何版本检查、下载、安装、更新 UI、定时器或存储实现。** 联网更新只使用 DSH 原生功能：

- **唯一更新路径**：DSH Desktop 内置 Plugin Manager。打开插件详情页时由 DSH 原生触发版本检查；用户点击原生“重新检查”或刷新插件页时，由 DSH 原生再次检查。点击原生“更新”按钮时，由 DSH 调用其原生 `updateBundle` 并处理确认、进度、HMR/回滚、重启提示、列表刷新与状态同步。AUTO-ACL 不调用这些接口，不提供替代按钮，也不覆盖内置 UI。
- **预发布版本**：默认摘要只提示稳定、未弃用且兼容的原生候选，默认隐藏预发布版本；当列表存在预发布版本时，DSH 原生显示“显示预发布版本”复选框。用户可主动勾选展开，兼容且未弃用的预发布版本也提供原生“更新”按钮，允许用户手动选择并手动更新预发布版本。插件不提供稳定版强限制，也不实现版本过滤逻辑。
- **安装渠道**：原生“版本”区块只对通过 registry 安装且 `pkg.update === 'registry'` 的第三方 bundle 显示。本地 `file:`/tgz 安装没有该版本区块或原生更新按钮，不能自动更新；必须先通过受权发布并迁移为 registry 安装。迁移、实际 registry 查询及真实更新执行均 **NOT VERIFIED**。
- **插件侧边界**：AUTO-ACL 不下载、不安装、不自动更新，不调用 `pluginManager`、`updateBundle` 或其他更新/网络 API，不读写浏览器存储或 Cookie，不注册插件自有消息、状态或控件。registry、代理/镜像、兼容性/弃用判断、确认/进度/HMR/回滚与后续刷新全部由 DSH 原生 Plugin Manager 掌握。

## 安装与迁移（发布后，尚未验证）

1. 由用户本机完成受权手动 npm 发布后，在 DSH Desktop 使用 **Plugins → Add plugin** 安装 `auto-acl@0.2.0`，或在对应 profile 使用 DSH CLI（如 `dsh plugin --profile <name> add auto-acl@0.2.0`）。Desktop 通过内置 UI/命令管理，不指导手改 profile。
2. 此前以 `file:...auto-acl-0.1.1.tgz` 安装的 profile 需由用户通过插件管理器**一次性移除旧本地依赖并替换为 registry 安装**。本地安装没有原生版本区块，不能使用更新流程。
3. 迁移为 registry 安装后，版本检查、可选的预发布手动更新、更新按钮与后续刷新全部由 DSH 原生 Plugin Manager 完成。

## 打包与手动发布

- `package.json.files` 精确白名单为 **9 项**：`index.js`、`lib`、`bin`、`cordis.patch.yml`、`locale`、`icon.svg`、`README.md`、`SECURITY.md`、`docs/readme.md`；`LICENSE` 由 npm 自动包含。`release-tools/` 仅是本地发布预检工具，不随包；`tests/`、`.github/`、`.agents-work/`、本地 `AGENTS.md`/`改良方案.md`、`Build_artifacts/` 与 tgz 均不打包。
- 没有运行时或开发依赖、没有安装/构建生命周期脚本。`package.json` 为纯 Host bundle：公开入口与 `dsh.bundle.patch` 保留，没有前端运行时入口或前端接线；`version` 保持 `0.2.0`，`description` 说明 Windows ACL preparation 与经 npm 分发给 DSH 原生 Plugin Manager 更新。其余公开元数据、`publishConfig`、exports、scripts、files 保持 Host-only 白名单。
- 发布前在最终提交的仓库根运行：

  ```powershell
  node --check release-tools/release-preflight.mjs
  node release-tools/release-preflight.mjs --tag v0.2.0
  node --test --test-isolation=none
  npm pack --dry-run --json --ignore-scripts
  ```

- `release-tools/release-preflight.mjs` 是只读、零依赖、不随包的本地预检：校验公开元数据、纯 Host 接线、无依赖/生命周期、9 项包白名单、必需普通文件、`publishConfig` 严格仅精确 `registry`/`access` 两键、License 与文档版本标记。它还保留负向防回归护栏：重新加入旧前端入口、前端接线或旧运行时目录/文件清单会失败。它不联网、不调用 npm、不写文件、不启动子进程、不读凭据环境、不检查 Git 或任何 GitHub Actions workflow。
- `0.2.0` 发布采用**用户本机 npm 登录 + 2FA 的受控手动发布**。先核实 npm 官方 registry 上 `auto-acl` 名称仍可用；被占用时停下由用户决定，不静默改名。实际发布需另行授权，凭据/OTP/token 不入仓库、日志或聊天。
- `.github` 在此工作区属于现代化工具钩子，不是本项目的 Actions 交付；本版不创建或依赖 GitHub workflow、OIDC、自动 CI provenance。它们保持 **NOT VERIFIED**/不在范围内。

## 本地验证状态（Host-only 0.2.0）

最终验证结果（当前有效）：

- **Lead 放宽权限最终全量**：`node --test --test-isolation=none`（含真实 Windows PowerShell ACL/native/smoke）输出 **tests 129 / pass 129 / fail 0 / cancelled 0 / skipped 0 / todo 0**，`duration_ms 11649.2584`（约 11.65 秒），exit 0；分项 release-preflight **10**、workspace-preparation **60**、decisions **54**、native **4**、smoke **1**。当前包只有这五项测试分项，旧运行时专用测试已随旧运行时删除，不是当前测试集合的一部分。
- **Tester 独立验证**：已完成，可执行项全部 PASS。受限环境自动发现 **76 tests / 70 pass / 6 fail** 仅属历史/受限记录，不是当前最终计数；6 项均为既有 Windows PowerShell ACL 启动限制 `EPERM`（decisions 1、native 4、smoke 1），不是本轮逻辑失败，已由 Lead 放宽权限的 **129/129** 复跑。
- **Reviewer 独立审查**：通过，**无任何 Blocker/High/Medium/Low/Nit 缺陷；负向护栏有效、全部安全测试未弱化、无新回归**。Gate A 待用户验收/授权，尚未发布。
- **Lead 最终预检、打包与工作树核对**：`v0.2.0` exit 0、`v0.2.1` exit 1；`npm pack --dry-run --json --ignore-scripts` 为 `auto-acl@0.2.0`、**entryCount 14**：`LICENSE`、`README.md`、`SECURITY.md`、`bin/prepare-workspace.ps1`、`bin/workspace-acl-dacl.cs`、`bin/workspace-acl.ps1`、`cordis.patch.yml`、`docs/readme.md`、`icon.svg`、`index.js`、`lib/workspace-preparation.js`、`locale/en.json`、`locale/zh.json`、`package.json`；不含旧前端运行时、release-tools、tests、`.github`、`.agents-work`、本地文档、构建产物或 tgz。`git diff --check` exit 0；受保护路径零 diff；无 staged；无 root tgz/cache；旧前端运行时目录与专用测试不存在；HEAD 仍 `eeeb09f` 未提交。
- **开发自测记录**：实现者此前 `node --check`、release-preflight 10/10、workspace-preparation 60/60 及受限 76/70/6 为开发阶段记录，已被 Lead/Tester/Reviewer 的独立最终验证覆盖；不能把受限记录或旧前端结构的旧计数当本轮最终。

真实 npm 发布、DSH 原生版本区块渲染/预发布展开/手动更新、registry 查询、`0.2.1` 实际更新/回滚与 OIDC 等仍 **NOT VERIFIED**。本包已完成 Host-only 功能的最终本地验证与独立审查，但 Gate A 仍待用户验收/授权；任何旧前端方案及其历史计数不适用于当前包。

## 文档

- [完整技术文档](docs/readme.md)：冻结 Host ACL/状态机技术说明、纯 DSH 原生更新边界、分发与手动发布、测试矩阵与未验证项。
- [安全策略](SECURITY.md)
- [许可证](LICENSE)

---

**AUTO-ACL Host 只负责让工作区根目录满足 DSH 所需的 `WRITE_OWNER` 前置条件；完整性隔离、授权边界、版本查询以及更新确认/执行/回滚全部由 DSH 宿主掌握。**
