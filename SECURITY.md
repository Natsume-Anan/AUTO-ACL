# 安全策略（Security Policy）

AUTO-ACL 是一个仅面向 Windows、以公开 npm 包 `auto-acl` 为分发方向的 DeepSeek Harness（DSH）**Host-only** ACL 插件。Host 只在权威 `workspace-write` 根目录缺少前置条件时添加一条目录级、非继承的 `WRITE_OWNER` ACE。当前包不包含插件前端运行时、更新网络/存储/UI、定时器或自动更新代码；版本检查与更新完全由 DSH 原生 Plugin Manager 负责。`package.json.version` 为 `0.2.0`，自该尚未发布的版本起许可证切换为 MITNC-1.1（source-available，非 OSI 开源）；尚未实际发布、未迁移 profile，真实宿主界面及更新行为未验证。本策略适用于本仓库 Host 源码、发布预检、测试以及由本仓库构建的 npm 包或 `.tgz` 产物。

> 当前状态：**`0.2.0` Host-only 实现与 MITNC-1.1 许可证切换已完成；本地验证通过（Lead 130/130，含新增许可证校验用例）；发布预检与 pack 核验通过；Gate A 待用户验收/授权；尚未发布。** Lead 放宽权限运行 `node --test --test-isolation=none` 得 tests 130 / pass 130 / fail 0 / cancelled 0 / skipped 0 / todo 0，`duration_ms 11124.1854`（约 11.12 秒），exit 0；分项 release-preflight 11、workspace-preparation 60、decisions 54、native 4、smoke 1。预检 `--tag v0.2.0` exit 0、`--tag v0.2.1` exit 1；pack dry-run 为 `auto-acl@0.2.0`、entryCount 14，包含 7923 字节 MITNC-1.1 `LICENSE`，不含旧前端运行时、release-tools、tests、本地文档、产物或 tgz；`git diff --check` exit 0，受保护 Host/ACL 代码与测试零 diff，无 staged/tgz/cache，许可证切换已提交为 `844ee86`，工作树干净。此前 Host-only 收敛提交 `021ab63` 的 Tester/Reviewer 独立验证在许可证切换前完成（Tester 受限环境 76/70/6 的 6 项为既有 PowerShell ACL 启动 `EPERM`；Reviewer 通过无剩余缺陷），不覆盖本轮许可证变更；本轮由 Lead 运行许可证单测与完整测试。真实 npm 发布、DSH 原生版本区块/预发布展开/手动更新、registry 查询、`0.2.1` 更新回滚与 OIDC 等仍 **NOT VERIFIED**；Gate A 待用户验收/授权。

## 支持的版本

| 版本 | 安全更新 |
| --- | --- |
| `0.2.0`（当前版本） | 支持 |
| `<= 0.1.1`（历史版本/基线） | 不支持安全更新，仅保留作历史记录 |

安全修复只针对当前 `0.2.0` 版本线；冻结的 v0.1.1 Host ACL/挂载实现继续作为 Host 基线。建议旧版本用户评估升级到受支持版本。

## 许可证与再分发

自尚未发布的 `0.2.0` 起，本项目采用 **MIT + No Capture License (MITNC-1.1)**，完整条款见 [LICENSE](LICENSE)。`package.json.license` 使用 npm 自定义许可证写法 `"SEE LICENSE IN LICENSE"`。该许可证是 **source-available**，不是 OSI 批准的开源许可证；`NC` 表示 No Capture，并非 NonCommercial；非 Excluded Party 的商业使用、修改、分发、再许可与销售权利仍被允许。被排除主体、安全港、终止与恢复等条件以 LICENSE 原文为准。历史已发布的 `v0.1.0`、`v0.1.1` 按 Apache-2.0 分发，既有授权不因本次切换而撤销。报告安全问题时不得移除或篡改许可证、版权、SPDX 标识或其他权利管理信息。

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
- 构建产物包含未声明的文件、被篡改的脚本，或绕过 `package.json` 的 `files` 白名单。当前包应仅为纯 Host bundle，`files` 白名单为 9 项；若旧前端运行时、旧前端入口/接线、release-tools、tests、本地维护文档、构建产物、历史 workflow 或 tgz 重新进入包，属于应报告问题。发布预检保留对这些旧字段与路径的负向拒绝。
- 发布供应链完整性：非预期仓库/标签触发发布、绕过手动预检或包清单审查、发布包与经审查源码不一致。`0.2.0` 采用用户本机 npm 登录 + 2FA 的受控手动发布；运行时不需要也不读取 `NPM_TOKEN`，发布凭据、OTP、token 不得写入仓库、日志或对话。GitHub Actions、OIDC、自动 CI provenance 不属于本版交付，仍为 **NOT VERIFIED**；若未来引入，须先更新威胁模型与发布策略。预检的 `publishConfig` 严格只接受精确的 `registry`/`access` 两键，额外 `tag`/`provenance`/`ledger` 等一律拒绝；所有必需文件必须为普通文件，目录冒充会被拒绝；维护预检的测试包含注释/字符串感知的静态只读扫描与运行时 fs 白名单钩子。
- 更新边界被越权实现或错误归属：AUTO-ACL 声称调用 `updateBundle`、执行插件自有版本检查、下载或安装，向包中重新引入前端运行时/更新网络/存储/UI，或把 DSH 原生功能说成插件实现。原生行为默认隐藏预发布，但用户可勾选原生“显示预发布版本”并有意识地手动更新兼容且未弃用的预发布版本；本插件不承诺稳定版强限制，不实现或覆盖 DSH UI、registry/镜像选择、兼容性判断、确认/进度/HMR/回滚/刷新。

发布完整性设计包括公开 GitHub 仓库与 npm 公共元数据、独立的 `release-tools/release-preflight.mjs` 只读预检、精确 Host-only 包白名单/标签/文档检查、可运行离线测试及实际 `npm pack --dry-run` 清单核对。该预检只读、零依赖、不随包；本地检查不能替代真实 registry、真实 DSH 原生 UI 或发布后 tarball 核验。当前测试仅验证 Host-only 包/预检合同与冻结 Host 行为，不证明真实 DSH 原生版本区块、预发布展开或更新流程；这些属于 DSH 宿主边界并仍 **NOT VERIFIED**。历史阶段的插件自检/前端方案已经移除，其旧行为、旧计数和旧验收结论不适用于当前版本。

以下内容是已知职责边界或记录的限制，不属于 AUTO-ACL 的独立实现范围，但欢迎报告任何使实际行为超出这些声明的证据：

- Low 完整性标签、capability SID、`Everyone` deny、受限令牌、会话隔离和权限策略由 DSH 沙箱后端负责；AUTO-ACL 不写入这些内容。Low 标签仍由 DSH 在首次真实沙箱执行时物化。
- 为缺失前置条件的根目录添加 `WRITE_OWNER` 本身不构成漏洞；这是插件在权威 `workspace-write` 根上的明确功能。
- 版本候选、registry/代理/镜像配置、兼容性判断、更新下载/安装、确认、进度、HMR/回滚与后续刷新由 DSH 原生 Plugin Manager 负责；AUTO-ACL 不独立实现、不覆盖其 UI 或安全决策。
- 既有 Medium 标签文件、搬移目录、旧 `dsh-ops` 收据不自动迁移或修复；成功后不自动撤销 ACE 或清理收据。
- 完整的功能边界、WSL 路径判定、超时、挂载状态机和已知限制见 [完整技术文档](docs/readme.md)。

请不要在安全报告中附带真实的 `DSH_HOME` 收据或未脱敏的 ACL 导出；如确有必要，请先移除路径、用户名、SID 和无关 ACE 信息。
