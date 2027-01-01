# 安全策略（Security Policy）

AUTO-ACL 是一个仅面向 Windows、以公开 npm 包 `auto-acl` 为分发方向的 DeepSeek Harness（DSH）Host + Client 插件。Host 半侧只在权威 `workspace-write` 根目录缺少前置条件时添加一条目录级、非继承的 `WRITE_OWNER` ACE。`online-update/client.js` 是无副作用的惰性兼容模块：不后台检查、不查询 registry、不调用更新 API、不读写存储、不注册自有 UI。插件更新完全由 DSH 原生 Plugin Manager 负责。`0.2.0.1` 只是计划修订标识，`package.json.version` 仍为 `0.2.0`；v0.2.0 尚未实际发布、未迁移 profile，真实原生更新交互未验证。本策略适用于本仓库源码、惰性 Client、发布预检、测试以及由本仓库构建的 npm 包或 `.tgz` 产物。

> 当前状态：**v0.2.0.1 纯原生修订已实施；本地验证通过（Lead 132/132）；tester 独立验证通过；reviewer 审查通过，无剩余缺陷；Gate A 待用户验收/授权；尚未发布。** 最终验证包括 Lead 在放宽权限环境的 132/132（无失败/跳过/取消）、Tester 独立可执行项全部 PASS，以及 Reviewer 通过且无任何 Blocker/High/Medium/Low/Nit 缺陷、A1–A4 全部正确。旧阶段 A 自检的 online-update 16、旧 Lead 144/144 仅为被取代的历史；受限环境 79/73/6 仅为既有 Windows PowerShell ACL 启动限制记录，不是当前最终结果。真实 npm 发布、DSH 原生版本区块/预发布展开/手动更新、registry 查询、`0.2.1` 更新回滚与 OIDC 等仍 **NOT VERIFIED**。未创建完成书，未 commit、push、tag、publish、安装或迁移 profile。

## 支持的版本

| 版本 | 安全更新 |
| --- | --- |
| `0.2.0`（当前版本） | 支持 |
| `<= 0.1.1`（历史版本/基线） | 不支持安全更新，仅保留作历史记录 |

安全修复只针对当前 `0.2.0` 版本线；冻结的 v0.1.1 ACL/挂载实现继续作为 Host 基线。建议旧版本用户评估升级到受支持版本。

## 报告漏洞

请**私下**向维护者报告安全问题。不要在公开 Issue、Discussion、Pull Request、提交信息或公开日志中披露利用细节。

- **首选**：如果仓库托管在 GitHub，请使用仓库 **Security → Report a vulnerability** 的私密漏洞报告入口。
- 如果该入口不可用，请通过仓库或维护者公开资料中列出的私密联系方式联系，并先说明需要安全报告渠道；不要在公开渠道发送利用细节。

报告中请尽量包含：

- 受影响的版本号和/或提交标识；若使用 `.tgz` 产物，请附文件名和摘要。
- 运行环境：Windows 版本、Windows PowerShell 5.1 版本、DSH 版本及权限模式。
- 最小复现步骤、预期结果与实际结果。
- 问题类别：越界修改 ACL、错误目标、权限放大、错误成功/回滚报告、脚本或参数注入、收据或路径信息泄漏、构建产物内容异常等。
- 相关日志、收据或 ACL 观察结果（如有）。请先脱敏：不要在报告中粘贴真实凭据、个人路径、SID、私有工作区内容或其他敏感数据。

## 处理预期

本项目由维护者按可用时间处理，不承诺固定的响应时限或修复截止日期。处理时间取决于问题的严重性、可利用性和复现的完整程度。维护者会先确认问题、评估影响范围与受影响版本，再准备修复、回归测试和必要的安全说明；在修复可用前，请给维护者合理的私下处理时间，并协调公开披露时间。

## 安全相关范围

以下问题属于本项目重点处理范围，欢迎报告：

- AUTO-ACL 对非权威 `sandboxPolicy.resolve({ session })` 给出的工作区根，或对非 `workspace-write`、非本地宿主目标进行 ACL 准备。
- 写入错误的 ACE（类型、权限掩码、flags、SID 或继承性不符）；修改所有者、组、SACL、既有 ACE 或子对象 ACL；修改超出目标根目录的对象。
- ACL 写入、验证、失败回滚或回滚验证未按 fail-closed 语义执行，或在状态不确定时被报告为成功。
- PowerShell/C# 调用、路径或参数处理、收据路径/内容、备份目录处理中的注入或越权问题。
- 构建产物包含未声明的文件、被篡改的脚本，或绕过 `package.json` 的 `files` 白名单；尤其应核实 `online-update/` 仍仅含随包的惰性 `client.js`，而 `release-tools/`、`tests/`、本地维护文档、构建产物、历史 workflow 或 tgz 不进入包。
- 惰性 Client 越出兼容边界：引入副作用、后台检查、网络或 Remote 调用、浏览器存储、自有 UI/注册、更新或安装 API；或把该兼容占位重新描述成自动检查/自动更新功能。`online-update/client.js` 仅注册 id `auto-acl`、返回空 `inject` 与空 `apply`，不调用 `updateBundle` 等宿主能力——`updateBundle` 只能由 DSH 原生 Plugin Manager 在其自身流程中调用。
- 更新边界被错误归属：把原生 Plugin Manager 的版本检查、更新确认/进度/HMR/回滚/刷新描述为插件实现；把本地 `file:` 安装描述成有原生版本区块；或错误宣称插件强制禁止预发布版本。原生行为默认隐藏预发布，但用户可勾选原生“显示预发布版本”并有意识地手动更新兼容且未弃用的预发布版本，这是接受的原生行为。
- 发布供应链完整性：非预期仓库/标签触发发布、绕过手动预检或包清单审查、发布包与经审查源码不一致。v0.2.0 采用用户本机 npm 登录 + 2FA 的受控手动发布；运行时不需要也不读取 `NPM_TOKEN`，发布凭据、OTP、token 不得写入仓库、日志或对话。GitHub Actions、OIDC、自动 CI provenance 不属于本版交付，仍为 **NOT VERIFIED**；若未来引入，须先更新威胁模型与发布策略。预检的 `publishConfig` 严格只接受精确的 `registry`/`access` 两键，额外 `tag`/`provenance`/`ledger` 等一律拒绝；所有必需文件必须为普通文件，目录冒充会被拒绝；维护预检的测试包含注释/字符串感知的静态只读扫描与运行时 fs 白名单钩子。

发布完整性设计包括公开 GitHub 仓库与 npm 公共元数据、独立的 `release-tools/release-preflight.mjs` 只读预检、精确包白名单/标签/文档检查、全量离线测试及实际 `npm pack --dry-run` 清单核对。该预检仍只读、零依赖、不随包；本地检查不能替代真实 registry、真实 DSH 原生 UI 或发布后 tarball 核验。惰性 Client 的离线 VM 测试只验证模块注册、空接口和无副作用，不证明真实 DSH 原生版本区块、预发布展开或更新流程；后者属于 DSH 宿主边界并仍 **NOT VERIFIED**。此前阶段 A 的插件自检实现及其浏览器存储/UI 行为已被 v0.2.0.1 修订移除，相关历史声明不适用于当前版本。

以下内容是已知职责边界或记录的限制，不属于 AUTO-ACL 的独立实现范围，但欢迎报告任何使实际行为超出这些声明的证据：

- Low 完整性标签、capability SID、`Everyone` deny、受限令牌、会话隔离和权限策略由 DSH 沙箱后端负责；AUTO-ACL 不写入这些内容。Low 标签仍由 DSH 在首次真实沙箱执行时物化。
- 为缺失前置条件的根目录添加 `WRITE_OWNER` 本身不构成漏洞；这是插件在权威 `workspace-write` 根上的明确功能。
- 版本候选、registry/代理/镜像配置、兼容性判断、更新下载/安装、确认、进度、HMR/回滚与后刷新由 DSH 原生 Plugin Manager 负责；AUTO-ACL 不独立实现、不覆盖其 UI 或安全决策。
- 既有 Medium 标签文件、搬移目录、旧 `dsh-ops` 收据不自动迁移或修复；成功后不自动撤销 ACE 或清理收据。
- 完整的功能边界、WSL 路径判定、超时、挂载状态机和已知限制见 [完整技术文档](docs/readme.md)。

请不要在安全报告中附带真实的 `DSH_HOME` 收据或未脱敏的 ACL 导出；如确有必要，请先移除路径、用户名、SID 和无关 ACE 信息。
