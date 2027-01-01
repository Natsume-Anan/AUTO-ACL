# AUTO-ACL 技术文档

> 状态：`0.2.0` 公开 npm 分发目标；**v0.2.0.1 纯原生修订已实施；本地验证通过（Lead 132/132）；tester 独立验证通过；reviewer 审查通过，无剩余缺陷；Gate A 待用户验收/授权；尚未发布。** HEAD 仍为 `b053bb1`，未 commit、未创建完成书、未发布到 npm，未安装或迁移任何 DSH profile。
>
> `v0.2.0.1` 只是计划修订标识，不是 npm/SemVer 版本、包版本或 Git 发布 tag；`package.json.version` 保持 `0.2.0`。`package.json` 的 `description` 已改为 Windows `workspace-write` ACL preparation 与经 npm 分发给 DSH 原生 Plugin Manager 更新，其余元数据、exports、`dsh.client`、scripts、files 保持原值。

## 功能边界

- **Host**：冻结的 v0.1.1 Windows ACL/事件挂载实现。只在权威 `sandboxPolicy.resolve({ session })` 给出本地 `workspace-write` 根时，为缺少前置条件的根目录添加目录级、非继承 `WRITE_OWNER` ACE；后台仍由 DSH 沙箱负责 Low 标签、capability SID、令牌和完整隔离。AUTO-ACL 不是第二套沙箱。
- **Client**：`online-update/client.js` 仅为随包的惰性兼容占位，无副作用，不承担检查、下载、安装、配置或 UI。唯一更新入口是 DSH 原生 Plugin Manager。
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

## 纯 DSH 原生更新（v0.2.0.1 纯原生修订）

### 唯一更新流程

AUTO-ACL 不实现后台自动检查、版本筛选、更新执行或自有更新 UI。联网更新完全由 DSH 原生 Plugin Manager 提供：

1. 用户打开插件详情页时，DSH 原生触发一次版本检查；用户点击原生“重新检查”或刷新插件页时，由原生流程再次查询。
2. DSH 原生“版本”区块显示候选；用户点击原生“更新”按钮后，由 DSH 调用其 `updateBundle` 并负责确认、进度、HMR/回滚、重启提示、列表与状态刷新。
3. registry、代理/镜像、兼容性、弃用、下载校验及安装安全边界均归 DSH 原生实现；本仓库不调用或替代这些接口。

### 预发布版本的原生显隐（A2）

DSH 原生默认摘要只考虑稳定且未弃用、兼容的候选，默认隐藏预发布版本。当发布列表存在预发布版本时，原生界面显示“显示预发布版本”复选框；用户勾选后，兼容且未弃用的预发布版本行也提供原生“更新”按钮，允许用户主动选择并手动更新预发布版本。因此本插件不提供“只允许稳定版”的强限制；若将来需要强制禁止预发布，须另立方案，不属于本次纯原生修订。

### 安装渠道：registry-only

原生版本区块只对通过 registry 安装且 `pkg.update === 'registry'` 的第三方 bundle 显示。本地 `file:`/tgz 安装不显示原生版本区块或更新按钮，不能被 AUTO-ACL 自动更新；须先取得受权手动发布并一次性迁移到 registry 安装。当前真实 profile 未迁移，不引导手改 profile。

### 惰性兼容运行时 `online-update/client.js`

保留 `online-update/` 目录、唯一文件 `client.js`、`package.json` 的 `./client` export、`dsh.client` 接线与 files 的 `online-update`。模块通过 `window.__ModuleLoader__.load` 仅注册 id `auto-acl`；`factory()` 为无参函数，不接收也不调用 `require('react')`，返回 `{ inject: [], apply() {} }`：

```js
(function () {
    'use strict';

    window.__ModuleLoader__.load({
        id: 'auto-acl',
        factory() {
            return {
                inject: [],
                apply() {},
            };
        },
    });
})();
```

- `apply` 不访问 `ctx`、不注册 slot/locale/事件、不启动 timer/interval、不读写 Cookie/storage、不调用 Remote/网络/更新 API、不构建 DOM 或组件、不展示任何按钮、配置面板、状态、徽标或 toast。
- 该目录是随包的无副作用**惰性兼容占位**，为未来扩展保留运行时边界，不是自动检查实现，也不参与 DSH 原生区块的渲染或执行；不得将其重新宣传为自检功能或擅自移出 npm 包。
- 旧的阶段 A 自动检查、定时器、配置存储和自有 UI 实现已移除，仅保存在 Git 历史/未跟踪旧计划中作为已被取代的历史记录。真实 npm 发布、原生版本区块交互、registry 查询、更新/回滚与 `0.2.1` 实际更新仍未验证。

## 分发与手动发布

### 包边界与脚本位置

- `online-update/` 整个目录仍属于 runtime 并随包，但当前只有惰性的 `client.js`。`release-tools/release-preflight.mjs` 仅本地维护，不随包；tests、CI、本地 ignored 文档、构建产物、缓存与 tgz 不进入包。
- `package.json.files` 保持：`index.js`、`lib`、`bin`、`cordis.patch.yml`、`locale`、`icon.svg`、`online-update`、`README.md`、`SECURITY.md`、`docs/readme.md`；`LICENSE` 由 npm 自动包含。最终列表以实际 pack dry-run 为准，不写死旧历史文件数。
- `package.json` 保持 `name: auto-acl`、`version: 0.2.0`、无 `private`、无依赖/生命周期脚本；`publishConfig` 仅精确 `registry: https://registry.npmjs.org/` 与 `access: public` 两键。`exports`、`dsh.client`、`scripts` 与元数据保持；仅 `description` 更新为 ACL preparation 与经 npm 交付 DSH 原生更新，不再宣称插件自检。
- `release-tools/release-preflight.mjs` 只导入 Node 内置只读能力，默认根由自身目录父级取得，不依赖 cwd；不联网、不调 npm、不写文件、不启动子进程、不读凭据环境、不导入 runtime，也不依赖 GitHub Actions workflow。测试继续以静态词法扫描+运行时 fs 钩子保护只读/零依赖边界，并验证严格 `publishConfig`、普通文件与目录冒充拒绝。

### 预检与本地验证命令

```powershell
git status --short --branch --untracked-files=all
node --check online-update/client.js
node --check release-tools/release-preflight.mjs
node --check tests/online-update.test.mjs
node --check tests/release-preflight.test.mjs
node --check tests/workspace-preparation.test.mjs
node release-tools/release-preflight.mjs --tag v0.2.0
node release-tools/release-preflight.mjs --tag v0.2.1
node --test --test-isolation=none tests/online-update.test.mjs
node --test --test-isolation=none tests/release-preflight.test.mjs
node --test --test-isolation=none tests/workspace-preparation.test.mjs
node --test --test-isolation=none
npm pack --dry-run --json --ignore-scripts
git diff --check
```

- 匹配 tag `v0.2.0` exit 0；`v0.2.1` 预期 exit 1（包版本保持 0.2.0，不创建 v0.2.0.1 tag）。pack 清单应仍为 15 项且包含 `online-update/client.js`，不包含 release-tools、tests、`.agents-work`、`.github`、本地文档、tgz 或缓存；发布使用用户本机 npm 登录+2FA 手动流程，凭据不进入仓库/日志。
- GitHub Actions、OIDC、自动 CI provenance 不属于本版交付且未验证；不新增或依赖任何 GitHub Actions 发布工作流。

### 手动发布与迁移流程（尚未验证）

1. 用户另行授权并确认官方 registry 的 `auto-acl` 名称可用后，本机 npm 登录+2FA 手动发布 `auto-acl@0.2.0`；不是 v0.2.0.1。
2. 发布后由用户在 DSH Plugin Manager 一次性移除旧 `file:...auto-acl-0.1.1.tgz` 安装并改为 registry 安装；不手改 profile、不安装或迁移未授权环境。
3. registry 安装后才可能显示 DSH 原生版本区块。打开详情页/重新检查/刷新/更新按钮、预发布展开与手动更新均由 DSH 原生负责；实际行为、版本查询与更新回滚仍待阶段 B/C 实测。

## 测试与当前验证状态

### 测试矩阵

- `tests/online-update.test.mjs`：**4 项**惰性运行时合同测试。使用 `node:vm` 与 fake `window.__ModuleLoader__.load`，断言只注册一次 id `auto-acl`、零参 `factory` 返回仅含 `inject: []`/`apply` 的对象；trap Proxy 作为 this/context/参数时工厂、空 apply 重复调用均零访问零副作用无抛错；沙箱禁止 timer/abort/network/storage/document/require 等全局被触及；源码静态不含旧更新、网络、存储、UI、React、上下文注册或旧实现标识；`online-update/` 只有普通文件 `client.js`。已验证 `online-update/` 仍存在且未删除该测试文件。
- `tests/release-preflight.test.mjs`：**9 项**。保留严格 publishConfig 两键、所有必需普通文件及目录冒充失败、静态词法扫描与运行时 fs 只读护栏、files 白名单/wiring/metadata 测试；更新 description、文档和旧实现口径断言为纯原生/惰性边界，不弱化安全护栏。预检生产脚本未改。
- `tests/workspace-preparation.test.mjs`：**60 项**，冻结 Host 单测与状态机未改；package 仍断言 version 0.2.0/无 private。
- 既有 Windows ACL 套件：decisions **54** 项纯内存、native **4** 项真实原生写入/回滚、smoke **1** 项真实 ACL；本轮未改逻辑。总项数 4+9+60+54+4+1 = **132**。

### 最终验证结果（v0.2.0.1 修订后，当前有效）

- **Lead 放宽权限最终全量**：在修订后的工作树运行 `node --test --test-isolation=none`（含真实 Windows PowerShell ACL/native/smoke），**tests 132 / pass 132 / fail 0 / cancelled 0 / skipped 0 / todo 0**，`duration_ms 11360.5562`（约 11.36 秒），exit 0；分项 online-update **4**、release-preflight **9**、workspace-preparation **60**、decisions **54**、native **4**、smoke **1**。这是当前最终计数。
- **Tester 独立验证**：已完成，可执行项全部 PASS；其受限环境自动发现 **79 tests / 73 pass / 6 fail**，6 项均为既有 Windows PowerShell ACL 启动限制 `EPERM`（decisions 1、native 4、smoke 1），明确不是当前惰性模块、文档或预检逻辑失败。该 79/73/6 只是受限环境历史/限制记录，不是当前最终结果；完整 ACL 套件可启动时合计 132 个用例，受限失败顶层未展开嵌套子用例。Lead 放宽权限的 132/132 已验证全量通过。
- **Reviewer 独立审查**：通过；**无任何 Blocker/High/Medium/Low/Nit 缺陷，A1–A4 全部正确**，无新回归。Gate A 仍待用户验收/授权，尚未发布。
- **最终预检、pack 与工作树核对（Lead）**：`--tag v0.2.0` exit 0、`--tag v0.2.1` exit 1；`npm pack --dry-run --json --ignore-scripts` exit 0，`auto-acl@0.2.0`、entryCount 15，仍含惰性 `online-update/client.js`，不含 release-tools、tests、`.github`、`.agents-work`、本地文档、产物或 tgz；`git diff --check` exit 0；受保护路径零 diff；无 staged；无 tgz/cache；HEAD 仍 `b053bb1`，未 commit。
- **开发自测记录**：实现者 `node --check` exit 0，online-update 4/4、release-preflight 9/9、workspace-preparation 60/60；实现者受限自动发现同样为历史/受限的 79/73/6，不是最终。以上开发自测均被 Lead/Tester/Reviewer 的最终独立验证覆盖。

### 修订前历史（v0.2.0.1 之前，已被取代）

- 阶段 A 旧自检实现曾通过旧 Lead 放宽权限 144/144（duration_ms 11202.0458），另有旧实现者受限 91/85/6 与补测前首版 141/141；其中 online-update 旧测试 16 项、release-preflight 9 项、workspace-preparation 60 项。旧 reviewer 复审亦针对那个已移除的自动检查版本。这些均不是当前 v0.2.0.1 纯原生修订的结果或验收结论。
- v0.2.0.1 修订下受限环境的 79/73/6（实现者与 Tester）仅归档为 Windows PowerShell ACL 启动限制，不是最终计数，也不作为缺陷保留；当前最终是 Lead **132/132**、Tester 独立通过、Reviewer **通过且无任何级别缺陷**。这些历史说明不表示惰性模块仍有自动检查、UI、存储或网络行为；真实外部能力仍未验证。

## NOT VERIFIED

- 真实 npm 发布、registry 上 `auto-acl` 元数据/tarball、手动凭据/2FA 流程；当前未 commit、未发布、未安装或迁移任何 profile。
- 真实 DSH Desktop 的 Plugin Manager 原生“版本”区块渲染、详情页自动触发/重新检查/刷新、预发布展开复选框与兼容性/弃用/非 bundle 判定、原生“更新”按钮及其 `updateBundle`、确认/进度/HMR/回滚/重启/刷新均 **NOT VERIFIED**。这些由 DSH 宿主实现，不是本插件代码；本仓库只有离线惰性合同与文档边界验证。
- 真实 registry 答案、网络/signing/代理镜像、`0.2.1` 实际更新或回滚、本地 `file:` 迁移到 registry 均 **NOT VERIFIED**。
- OIDC、GitHub Actions 自动发布和 CI provenance 不在本版交付/未验证。此前旧自检方案的浏览器持久化行为从未验证且已不适用于当前版本；本修订没有需要验证的插件自有 Cookie、UI、计时器或色板行为。
- Host 冻结侧历史说明：`WRITE_OWNER rollback verification failed:` 无原生单独注入触发，纯内存决策测试覆盖其负例；`WRITE_OWNER rollback failed:` 由只读句柄原生测试覆盖。本轮修订未改 Host 代码；修订后普通权限最终全量已由 Lead 的 **132/132** 实测通过（包含 decisions、native、smoke 的真实 PowerShell ACL 路径），该结果即当前最终结果。
