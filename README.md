# AUTO-ACL

> 为 DeepSeek Harness 的 Windows `workspace-write` 会话准备一次性 ACL 前置条件。

AUTO-ACL 是一个仅面向 Windows 的私有 DeepSeek Harness（DSH）Host-only bundle。当工作区会话首次进入 `workspace-write`，或进入一个新的权威工作区根目录时，它为缺少前置条件的根目录补上一条目录级、非继承的 `WRITE_OWNER` ACE，使 DSH 沙箱后端随后能够完成自己的完整性与权限配置。

**AUTO-ACL 不是第二套沙箱。** 它只做 `WRITE_OWNER` 前置准备；Low 完整性标签、capability SID、`Everyone` deny、受限令牌、隔离与权限模式仍由 DSH 负责。

> **版本**：`0.1.1`  
> **平台**：Windows（`win32`）  
> **DSH 引擎**：`^0.3.0-rc.4`  
> **状态**：源码与测试已完成并通过审查；尚未安装或启用到任何 DSH profile，真实 DSH 宿主事件集成、UI 与真实安装运行仍 **NOT VERIFIED**。

## 它解决什么问题

DSH 在 Windows 上准备受限工具会话时，需要先修改工作区目录的完整性标签与 ACL。部分由用户创建的目录缺少 `WRITE_OWNER` 权限，导致这一步无法完成。AUTO-ACL 仅补齐这一项前置条件：

- 只处理权威 `sandboxPolicy.resolve({ session })` 给出的 `workspace-write` 根目录。
- 只添加一条精确的目录级 `WRITE_OWNER`（`0x80000`）ACE，不继承到子对象。
- 不修改所有者、组、SACL、已有 ACE 或子对象 ACL。
- 不写入 Low 完整性标签，不添加 capability SID / `Everyone` deny，不创建受限令牌。

DSH 沙箱后端仍按自己的策略，在首次真实受限进程执行时物化 Low 标签和受限令牌。

## 核心特性

- **事件驱动、一次性准备**：在 `agent/created`（首轮提示词/上下文组装前）判定当前模式；初始只读/完全权限不阻塞，后续切到 `workspace-write` 再触发。权限切走/切回不重触发；`workspace-root/change` 到权威新根时建立独立目标。
- **失败语义明确**：每个根目标最多尝试两次，每次 30 秒，最坏约 60 秒。两次失败后仍允许 Agent 创建；当前为 `workspace-write` 时，本地白名单工具调用失败并提示人工处理，不自动重试；切到非 `workspace-write` 后不因旧失败状态拦截工具。
- **就绪后极低开销**：准备成功后，`tools/execute` 的 ready 快路径只做 O(1) 本地内存状态检查，不重复调用 `sandboxPolicy.resolve`，不访问文件系统、不做重解析点/ACL 检查，也不重新运行准备脚本。
- **精确原始 DACL 事务**：通过同一个目录句柄读取原始自相对安全描述符、写入、写后逐字节验证，并在失败时尝试同句柄回滚与回读验证。写入前生成 JSON 收据，格式见技术文档。
- **保守 fail-closed**：只接受受支持的 canonical 标准 Allow/Deny ACE 子集；NULL DACL 视为已就绪且不写入；缺失 `SE_DACL_PRESENT`、非 canonical 顺序、AR/OWNER_DEFAULTED 等不可证明可逆的状态会拒绝写入。
- **无依赖、无构建步骤**：纯 Node ESM 入口，ACL 事务由 Windows PowerShell 5.1 加载 C# 5 兼容 helper 执行；`package.json` 无 dependencies、安装脚本或构建脚本。

## 工作流程

```text
DSH session enters workspace-write
            │
            ▼
AUTO-ACL: one-time per Agent/Session + authoritative workspace root
  agent/created · sandbox/mode · workspace-root/change
            │
            ▼
Exact WRITE_OWNER prerequisite preparation
  raw DACL read → verify baseline → same-handle write → verify / rollback
            │
            ▼
DSH sandbox backend
  Low integrity label · capability SID / ACL policy · restricted token
            │
            ▼
Confined local tools
```

## 职责边界

| 项目 | 责任方 |
|---|---|
| 为缺少前置条件的权威工作区根添加目录级 `WRITE_OWNER` ACE | AUTO-ACL |
| Low 完整性标签、capability SID、`Everyone` deny、受限令牌 | DSH 沙箱后端 |
| `workspace-write` 策略、执行宿主选择与进程隔离 | DSH |
| 已存在 Medium 文件、搬移目录、Low 标签传播缺口 | 不属于 AUTO-ACL；见完整文档“已知限制” |
| 成功后自动清理 ACE、跨进程锁、自动还原 | 未实现 |

## 快速验证与构建

要求 Windows，并具有 Node.js 与 Windows PowerShell 5.1。项目不需要安装依赖或执行构建脚本：

```powershell
# 使用内置 node:test 运行全部项目测试
node --test --test-isolation=none

# 生成 auto-acl-0.1.1.tgz（不安装或启用插件）
npm pack
```

`*.tgz` 构建产物不纳入 Git 跟踪。`npm pack` 会在仓库根目录生成 `auto-acl-0.1.1.tgz`；当前本地产物已做包清单、JavaScript 语法、PowerShell 5.1 解析与 C# helper 加载检查，但未作为 GitHub Release 资产发布，也未在真实 DSH 宿主安装运行。

## 当前验证结果

普通 Medium 令牌、Windows PowerShell 5.1 环境下的最终结果：**119/119 PASS**，`fail/skip/cancel = 0`。

| 测试套件 | 覆盖重点 | 结果 |
|---|---|---:|
| `tests/workspace-preparation.test.mjs` | 低层缓存/排水/超时与挂载状态机、重入与并发保护、ready 快路径 | 60/60 |
| `tests/workspace-acl-decisions.test.mjs` | 原始 DACL 解析、控制位/ACE 规则、canonical、AI/P/PAI、WSL 边界 | 54/54 |
| `tests/workspace-acl-native.test.mjs` | 隔离目录真实写入、独立 raw 验证、失败回滚 | 4/4 |
| `tests/workspace-acl-smoke.test.mjs` | 受限基线真实 smoke、原始字节保持、收据与幂等 | 1/1 |

真实 ACL 测试只在隔离临时目录执行；P0 原始 DACL 单句柄事务语义沿用 v0.1.0 并在 v0.1.1 重新验证通过。

## 文档

- [完整技术文档](docs/readme.md)：触发与会话/根目标状态机、工具调用守卫、原始 DACL 决策与单句柄事务、备份收据、WSL 路径边界、已知限制、测试矩阵与验证记录。
- [安全策略](SECURITY.md)
- [许可证](LICENSE)

---

**AUTO-ACL 只负责让工作区根目录满足 DSH 所需的 `WRITE_OWNER` 前置条件；完整性隔离与授权边界仍由 DSH 宿主掌握。**
