# AUTO-ACL

> 为 DeepSeek Harness 的 Windows `workspace-write` 会话准备一次性 ACL 前置条件，并提供只读的稳定版更新检查。

AUTO-ACL 是仅面向 Windows 的 DeepSeek Harness（DSH）Host + Client bundle，包名 `auto-acl`。Host 半侧为权威工作区根补齐目录级、非继承的 `WRITE_OWNER` ACE；Client 半侧 `online-update/client.js` 随包分发，在 DSH Web 客户端运行期间定期只读查询 npm registry 是否有可用的稳定新版本。**AUTO-ACL 不是第二套沙箱，也不是自动更新器。**

> 状态：`0.2.0` 公开 npm 分发与联网更新功能实现；阶段 A 已实施，本地验证通过（Lead 144/144）；reviewer 复审通过（M1/L1–L6 全部关闭，无剩余缺陷），Gate A 待用户验收/授权；尚未发布、未安装或迁移任何真实 profile。
> 平台：Windows（`win32`）；DSH 引擎：`^0.3.0-rc.4`
> 包入口：Host `./index.js`；Client `./online-update/client.js`
> **NOT VERIFIED**：真实 npm 发布、真实 DSH Client 加载/UI 交互、Cookie 跨完全重启保留、真实 registry 查询与 `0.2.1` 手动更新、GitHub Actions/OIDC/provenance（不属于本版交付）。

## ACL 前置准备（冻结的 v0.1.1 runtime）

当工作区会话首次进入 `workspace-write`，或进入一个新的权威工作区根目录时，AUTO-ACL 为缺少前置条件的根目录补上一条目录级、非继承的 `WRITE_OWNER` ACE，使 DSH 沙箱后端随后能够完成自己的完整性与权限配置。

- 只处理权威 `sandboxPolicy.resolve({ session })` 给出的 `workspace-write` 根目录；不接管 `additionalWritableRoots` 或任意模型参数路径。
- 只添加一条精确的目录级 `WRITE_OWNER`（`0x80000`）ACE，不继承到子对象；不改所有者、组、SACL、已有 ACE 或子对象 ACL。
- 不写 Low 完整性标签、capability SID、`Everyone` deny 或受限令牌；这些仍由 DSH 沙箱后端负责。
- 事件驱动、每 Session/根目标最多两次尝试，每次 30 秒；ready 后工具快路径只做 O(1) 内存检查。
- 原始 DACL 经同一目录句柄读取、写入、逐字节验证并尝试回滚；保守 fail-closed，收据写入 `DSH_HOME` 下的 `AUTO-ACL/acl-backups`。

v0.2.0 不改变 `index.js`、`lib/**`、`bin/**`、`locale/**`、`cordis.patch.yml`、`icon.svg` 或 `LICENSE` 的既有内容。完整 ACL/状态机语义见 [完整技术文档](docs/readme.md)。

## 联网更新功能（v0.2.0）

- **运行位置**：`online-update/client.js` 是随 npm 包分发的 DSH Client 浏览器模块（`window.__ModuleLoader__.load`，id `auto-acl`，只 `require('react')`）。`dsh.client.inject` 声明对内置插件管理器的加载依赖边；`immediately: true` 仅是模块激活清单字段，不是定时器启动的因果原因。定时器、订阅与清理由 `apply(ctx)` 内的 `ctx.effect` 管理。
- **只读检查**：只调用 `ctx.remote.pluginManager.listBundles({ names: ['auto-acl'] })` 与 `listVersions('auto-acl', {}, signal)`。不传 `options.registry`，沿用 DSH 配置的 registry/镜像。只有已安装且 `update === 'registry'` 才继续查询版本；本地 `file:`/路径/Git 安装直接显示不可按 registry 检查且不调用 `listVersions`。`listBundles` 没有取消参数，过期结果只按实例/generation 丢弃；`listVersions` 使用 `AbortSignal`。
- **稳定版筛选**：`status === 'listed'` 时按服务的新到旧顺序取第一个 `bundle === true && prerelease === false && deprecated === undefined && incompatible === undefined` 的版本；空结果才是已是最新。`refused`、传输异常、无权限或格式异常显示失败/不可用，绝不伪造“已是最新”。
- **权限**：同时通过 `remoteAccess.whenAccess` 获得 `pluginManager/listBundles` 与 `pluginManager/listVersions` 才武装自动调度；撤回或缺少任一权限时取消 timer、中止可中止请求、清除结果且不调用 Remote；恢复后重新等待 30 秒首检。`plugin-manager/changed` 只清理过期内存结果并让在途结果失效，不触发检查、不写配置。
- **调度**：默认 `{ enabled: true, intervalHours: 8 }`；允许间隔恰为 `4/6/8/12/24` 小时。注册后固定 30,000ms 首检（不因改间隔而重排）；每次检查完成（成功或失败）后按当前间隔等待下一次，失败不立即重试；检查在途不重入。关闭会取消 timer、abort、清结果并隐藏自动结果徽标；重新开启重新等待 30,000ms 首检。完全重启后的新 Client 实例不保留任何结果或时间戳。
- **配置持久化**：仅用 host-only Cookie `auto_acl_update_config` 保存 `enabled` 与 `intervalHours` 两个字段，值为 `encodeURIComponent(JSON.stringify({ enabled, intervalHours }))`，属性 `Path=/; Max-Age=31536000; SameSite=Strict`（本地 HTTP 不加 `Secure`）。严格校验，坏值/缺字段/未知字段回落默认。每次写入后回读确认；`document` 不可用、写入被拒或回读不一致时保留原配置，并在状态区显示配置保存失败。**检查结果、版本、时间、错误绝不写入 Cookie。**
- **UI（方案 B）**：只注册 `plugins.bundle.config`（keyed `key: 'auto-acl'`）与 `plugins.detail.badge`（list id `auto-acl.update-badge`，仅 `subject.kind === 'bundle' && subject.pkg.name === 'auto-acl'` 渲染只读 `span`）。不注册 `plugins.detail.actions`/`plugins.detail.section`，不写内置管理器 DOM/样式，不使用 `@deepseek-ai/*` 客户端运行时导入。自有 locale 命名空间 `autoAclUpdate`（中英字典键一致）；样式引用经人工核对的 DSH 主题 token，真实主题视觉/对比度仍 NOT VERIFIED。徽标保留 `role="status"`/`aria-live="polite"`，不设固定 `aria-label`，accessible name 随动态状态文本变化（等待/检查中/可更新/已最新/失败/关闭/不可用）。
- **手动检查与更新**：全部使用 DSH 内置插件管理器详情页的“版本”区块（“重新检查”“更新到 x.y.z”）。本插件不提供检查/更新按钮，不调用 `updateBundle`/`installBundle`/`removeBundle`/`cancelInstall`，不下载、不安装、不自动更新。内置版本区块仅对 registry 安装且 `pkg.update === 'registry'` 的目标显示；当前本地 `file:` tgz 没有该内置版本按钮，需先受权迁移为 registry 安装。

## 安装与迁移（发布后，尚未验证）

1. 由用户本机完成受权手动 npm 发布后，在 DSH Desktop 使用 **Plugins → Add plugin** 安装 `auto-acl@0.2.0`，或在对应 profile 使用 DSH CLI（如 `dsh plugin --profile <name> add auto-acl@0.2.0`）。Desktop 通过内置 UI/命令管理，不指导手改 profile。
2. 此前以 `file:...auto-acl-0.1.1.tgz` 安装的 profile 需由用户通过插件管理器**一次性移除旧本地依赖并替换为 registry 安装**。迁移前既没有内置版本区块按钮，自动检查也会明确返回不可按 registry 检查。
3. 迁移后由 DSH 插件管理器负责 registry 版本查询、确认、更新、回滚/重启提示与 `plugin-manager/changed` 刷新。AUTO-ACL 的自动检查只提供只读状态，手动更新动作属于 DSH。

## 打包与手动发布

- `package.json.files` 精确白名单为：`index.js`、`lib`、`bin`、`cordis.patch.yml`、`locale`、`icon.svg`、`online-update`、`README.md`、`SECURITY.md`、`docs/readme.md`；`LICENSE` 由 npm 自动包含。**整个 `online-update/` 是插件 runtime 并随包分发**。`release-tools/` 仅是本地发布预检工具，不随包；`tests/`、`.github/`、`.agents-work/`、本地 `AGENTS.md`/`改良方案.md`、`Build_artifacts/` 与 tgz 均不打包。
- 没有运行时或开发依赖、没有安装/构建生命周期脚本。Client 的 React 由 DSH 浏览器模块表提供。
- 发布前在最终提交的仓库根运行：

  ```powershell
  node --check online-update/client.js
  node release-tools/release-preflight.mjs --tag v0.2.0
  node --test --test-isolation=none
  npm pack --dry-run --json --ignore-scripts
  ```

- 预检为 Node 内置模块实现的只读本地校验：公开元数据、Host/Client 接线、无依赖/生命周期、包白名单、必需文件、License 与三份文档版本，以及可选 tag 精确匹配 `v0.2.0`。它不联网、不调用 npm、不写文件、不检查 Git 或任何 GitHub workflow。
- `0.2.0` 发布采用**用户本机 npm 登录 + 2FA 的受控手动发布**。先核实 npm 官方 registry 上 `auto-acl` 名称仍可用；被占用时停下由用户决定，不静默改名。实际发布需另行授权，凭据/OTP/token 不入仓库、日志或聊天。
- `.github` 在此工作区属于现代化工具钩子，不是本项目的 Actions 交付；本版不创建或依赖 GitHub workflow、OIDC、自动 CI provenance。它们保持 **NOT VERIFIED**/不在范围内。

## 本地验证状态

阶段 A 已实施，本地验证通过（Lead 144/144）；reviewer 复审通过（M1/L1–L6 全部关闭，无剩余缺陷），Gate A 待用户验收/授权；尚未发布。Lead 已在修复后的工作树用放宽权限实际运行最终全量 `node --test --test-isolation=none`（含真实 PowerShell ACL/native/smoke）：**tests 144, pass 144, fail 0, cancelled 0, skipped 0, todo 0**，`duration_ms 11202.0458`（约 11.2 秒），exit 0；分项为 online-update 16、release-preflight 9、workspace-preparation 60、decisions 54、native 4、smoke 1。预检匹配 `v0.2.0` exit 0、错误 tag `v0.2.1` exit 1；严格拒绝 `publishConfig` 额外键，并要求必需文件为普通文件。`npm pack --dry-run --json --ignore-scripts` exit 0，实际预览 `auto-acl@0.2.0`、entryCount 15，清单保持：`LICENSE`、`README.md`、`SECURITY.md`、`bin/prepare-workspace.ps1`、`bin/workspace-acl-dacl.cs`、`bin/workspace-acl.ps1`、`cordis.patch.yml`、`docs/readme.md`、`icon.svg`、`index.js`、`lib/workspace-preparation.js`、`locale/en.json`、`locale/zh.json`、`online-update/client.js`、`package.json`；不含 release-tools、tests、`.github`、`.agents-work`、本地文档、构建产物或 tgz，仓库根无新 tgz，临时 npm cache 已清理。历史证据：实现者受限令牌环境修复后自动发现为 91 个测试/85 通过/6 失败（皆为既有 ACL 套件 `spawnSync powershell.exe EPERM`）；补测前首版 Lead 141/141。两者均非当前最终结果。详见 [完整技术文档的验证章节](docs/readme.md#验证状态)。VM/假环境行为测试不等同真实 DSH UI/视觉或无头浏览器可访问性、Cookie 跨重启或 registry 更新验证；真实 npm 发布、DSH UI、Cookie 跨重启、registry 查询及 0.2.1 更新仍 NOT VERIFIED。

## 文档

- [完整技术文档](docs/readme.md)：冻结 ACL/状态机技术说明、联网更新功能、分发与手动发布、测试矩阵与未验证项。
- [安全策略](SECURITY.md)
- [许可证](LICENSE)

---

**AUTO-ACL Host 只负责让工作区根目录满足 DSH 所需的 `WRITE_OWNER` 前置条件；完整性隔离、授权边界、registry 查询以及手动更新/回滚仍由 DSH 宿主掌握。**
