# AUTO-ACL

> 状态：`0.1.0`，未发布、尚未安装或启用到任何 DSH profile。本仓库只提供独立插件源码、说明与测试；“文件存在”不等于已经安装或生效。

AUTO-ACL 是一个仅面向 Windows 的 DSH Host-only bundle。在受 DSH 沙箱约束的本地执行工具真正启动前，它为当前权威 `workspace-write` 工作区根目录补齐一条目录级、非继承的 `WRITE_OWNER`（`TakeOwnership`）ACE，使宿主沙箱的 ACL 前置条件成立。它只做这一项前置准备，不是第二套沙箱。

## 功能边界

- 只处理 `win32` 上 `sandboxPolicy.resolve({ session }).mode === 'workspace-write'` 的根目录。`read-only`、`danger-full-access` 和非 Windows 平台均为 no-op。
- 根目录只来自宿主 `sandboxPolicy` 服务；不接受模型或工具参数指定待改 ACL 的根目录。
- 只尝试补 `WRITE_OWNER`，不改 DSH 权限模式，不改所有者、组或 SACL，也不写 Low 完整性标签、capability SID、`Everyone` deny 或额外临时目录授权。隔离、授权范围、受限 token 与目录策略仍由 DSH 宿主负责。
- 不自动撤销以后由宿主或用户修改的 ACE，不自动清理备份，不主动“修复”宿主权限。
- Windows PowerShell 5.1（`powershell.exe`）是实际执行解释器；脚本要求 `FullLanguage`。启动解释器时会清除继承的 `PSModulePath`，避免 PowerShell 7 模块干扰 5.1 的 `Get-Acl`/`Set-Acl`。执行策略、ConstrainedLanguage、域策略或管理员安全软件仍可能阻止运行。
- 没有 `Config`、依赖、peerDependencies、构建脚本或安装脚本。包只声明 `os: ["win32"]` 与 `engines.dsh: "^0.3.0-rc.4"`。

## 触发覆盖

插件导出 `inject = ['sandboxPolicy', 'tools']`，监听 `tools/execute`。在审批与工具守卫已经接受调用后：

- 仅精确匹配这五个工具名：`run_code`、`pwsh`、`bash`、`pwsh_persistent`、`bash_persistent`。
- 没有 `session` 的调用直接 `next()`。
- `exec.host !== undefined`（远端执行宿主）直接 `next()`，不解析策略、不准备远端 ACL。
- 其他工具名直接 `next()`，不触发准备或策略解析。
- 匹配的本地调用会等待准备完成后再 `next()`；准备失败时错误向该调用传播，不执行原工具。

## ACL 决策与写入

1. 要求权威 `workspaceRoot` 是非空绝对路径；先解析真实路径，再对调用给出的原始路径及祖先检查 junction/symlink。根路径本身经过重解析点（符号链接、junction）会拒绝。为兼容当前 Node 上 `lstatSync` 把 junction 报成目录的行为，真实路径与原拼写不一致时会核对父目录项是否为符号链接/junction，不按 8.3 短名误判；若无法枚举父目录，则无法排除 junction，按 fail-closed 拒绝。
2. 读取根目录 DACL 和当前用户/令牌组。存在显式有效的 `WRITE_OWNER` 拒绝 ACE 时拒绝；当前用户已有有效 `WRITE_OWNER` Allow 时直接输出 `ready`，不改 ACL。
3. 需要新增 ACE 时，根目录必须由当前用户所有；否则以“非当前用户所有且未已有授权”拒绝，不尝试夺取所有权。WSL 9P 重定向路径（`\\wsl.localhost\...` / `\\wsl$\...`）直接视为 `ready`；其他重解析点仅放行已知云占位标签族（`0x9000?01A`），其余在写入前 fail closed。
4. 真正写 ACE 前，先创建备份目录并写入一条收据。随后只通过根目录句柄调用 `SetKernelObjectSecurity`，在 DACL 中为当前用户添加 `Allow` 的 `TakeOwnership` ACE，继承标志与传播标志均为 `None`；不传播、不重建子对象 ACL，不改既有 ACE。
5. 写入后重新读取并验证该显式非继承 ACE 存在。失败时脚本会尝试用旧 DACL 回滚；如果回滚本身失败，会抛出回滚异常而不是原始错误。

## 备份目录与收据

- 目录统一为 `<DSH_HOME>/AUTO-ACL/acl-backups`；未设置 `DSH_HOME` 时回退到 `<os.homedir()>/.dsh`。spawn 参数和 120 秒超时诊断使用同一个计算函数。
- 文件名仍为 `<GUID>.json`，由 `Set-Content -Encoding UTF8` 写入（Windows PowerShell 5.1 会写 UTF-8 BOM）。
- 只有实际需要新增 ACE 的分支会在写入前生成收据；`ready`、拒绝或普通 no-op 不生成。
- `schemaVersion` 为整数 `1`；`plugin` 为 `AUTO-ACL`；`createdAtUtc` 为 `[DateTime]::UtcNow.ToString('o')` 字符串；`workspace`、`userSid`、`dacl`、`added` 为原有字段。`dacl` 是写入前根目录 DACL 的 SDDL 文本，不含 SACL。
- 收据不是原子写入，也没有校验和、写入后 DACL 或回滚结果记录；若进程或机器在写入窗口崩溃，需要人工对照收据与根目录 ACL。

## 实例缓存与关闭

- `createWorkspacePreparation()` 在实例闭包内维护 `prepared`/`pending`，没有模块级可变状态。同一实例对同一真实根目录的并发准备共享一个 Promise；成功后只跑一次 runner，失败不缓存、下一次可重试；新实例不会复用旧实例缓存。
- `close()` 立即停止接收新准备请求，之后即使对已缓存根目录或非 Windows 调用也返回 rejected `AUTO-ACL workspace preparation is closing`。它等待所有已启动准备 Promise 结算（成功或失败都等待，使用 `Promise.allSettled`），随后清空缓存；旧调用仍收到自己的成功或失败结果。它不 kill 解释器、不加按调用取消、不缩短 120 秒超时。
- `mountWorkspacePreparation(ctx)` 通过 `ctx.effect` 注册监听和异步 disposer：卸载时先停止监听，再等待实例 `close()` 排水。入口 `index.js` 导出 `name = 'auto-acl'`、`inject` 与 `apply(ctx)`；`apply` 调用挂载函数。

## 已知限制

- 仅支持 Windows 与 `workspace-write`；不处理 `additionalWritableRoots` 或其他会话/其他根目录的批量准备。
- 同一实例成功缓存后，后续调用仍执行绝对路径校验、`realpath` 规范化及祖先重解析点检查，只跳过 runner 调用与 DACL 重读；外部工具修改 DACL 后，该实例不会察觉，需要新实例才会复核。没有跨进程锁，多个 DSH 宿主/进程同时准备同一根目录或备份目录不受协调。
- 120 秒超时会 kill 当前 PowerShell 子进程，但 ACL 状态可能未知；此时诊断只指出备份目录位置，不会自动判断应保留还是回滚。
- `ready` 路径信任主机既有授权；不校验 WSL Linux 侧权限，也不为 WSL 写 NTFS ACL。
- 异常中断、权限被外部收回、重解析点竞态或回滚失败时没有更强的恢复机制；回滚异常可能覆盖原始写入错误。
- 没有自动备份轮转/清理、手动清理按钮、保留策略，也没有反向撤销插件新增 ACE 的功能。
- 工具名单是固定代码；宿主未来新增的 shell/PTC 工具名不会被自动覆盖。
- 本包未实现也不宣称实现第二套沙箱隔离、自动清理或后台守护。

后续候选方向仅记录在 [改良方案.md](./改良方案.md)，不属于 `0.1.0` 行为。

## 测试

测试只使用 Node 内置模块，无外部依赖，无需安装或构建。以下命令需在仓库根目录执行；若当前位于其他目录，先切换：

```powershell
Set-Location 'F:\AUTO-ACL'
node --test
```

当前受限 DSH 沙箱内，默认 `node --test` 可能因 Node 测试 runner 自身无法 spawn 子进程而 `EPERM`。纯单测可单独运行：

```powershell
Set-Location 'F:\AUTO-ACL'
node --test --test-isolation=none tests/workspace-preparation.test.mjs
```

真实 Windows ACL smoke 必须单独真实执行，不自动 skip、不伪造通过：

```powershell
Set-Location 'F:\AUTO-ACL'
node --test --test-isolation=none tests/workspace-acl-smoke.test.mjs
```

真实 smoke 仅在隔离的临时目录中运行，已在放宽本地权限的当前 Windows 环境通过（1/1）。受限 DSH 沙箱内仍可能因禁止 Node spawn 子进程而 `EPERM`；在普通本机 Windows 终端可直接复验。

- `tests/workspace-preparation.test.mjs`：纯单测与生命周期测试，覆盖平台/模式 no-op、无效根、junction/symlink、父目录枚举失败 fail-closed、大小写变体正常目录放行、并发去重、成功缓存、失败不缓存、实例隔离、关闭排水与拒绝新调用、远端/无会话/工具白名单、错误分类、`PSModulePath` 清理及 spawn 参数。
- `tests/workspace-acl-smoke.test.mjs`：仅 Windows 的真实 ACL smoke。只在 `os.tmpdir()` 下用 `fs.mkdtempSync(path.join(os.tmpdir(), 'auto-acl-test-'))` 创建隔离根目录与同级独立 `DSH_HOME`；临时把 fixture 根设为当前用户 `Modify + ChangePermissions + Synchronize`（含 `SYNCHRONIZE` 以便 Node/libuv 打开目录，保留 `WRITE_DAC` 供夹具清理，不含 `WRITE_OWNER`），并记录受限后的 `fixtureDacl` 与 SID 供收据和 ACL 断言。夹具 PowerShell 子进程也会移除继承的 `PSModulePath`。调用真实准备后断言显式非继承 ACE、子文件/子目录不继承、新目录下恰一份含新字段的收据、旧路径未创建、新实例 `ready` 不新增收据；最后仅对隔离临时根用 `icacls /reset /C` 恢复父目录继承的默认 DACL，再删除该 fixture（不声称精确恢复原 DACL）。测试不使用用户真实仓库或 profile；环境权限限制导致失败时会直接暴露错误，不静默改写。
