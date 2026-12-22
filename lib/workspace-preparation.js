/** Prepare the host's Windows ACL prerequisite before native or PTC execution.
 * No monkey-patching host services; only the selected, owned workspace gains
 * directory-only WRITE_OWNER. DSH still owns confinement and grants.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const script = fileURLToPath(new URL('../bin/prepare-workspace.ps1', import.meta.url));
const TOOL_NAMES = ['run_code', 'pwsh', 'bash', 'pwsh_persistent', 'bash_persistent'];

/** Resolve the backup directory shared by the spawn spec and timeout diagnostics. */
export function workspaceBackupDirectory(source = process.env) {
    const configured = source.DSH_HOME;
    let home;
    if (configured === undefined || configured === null || configured === '') {
        home = path.join(os.homedir(), '.dsh');
    } else {
        if (typeof configured !== 'string' || !path.isAbsolute(configured))
            throw new Error('Invalid DSH_HOME: expected an absolute path');
        home = configured;
    }
    return path.join(home, 'AUTO-ACL', 'acl-backups');
}

/** Whether one path component is a reparse point (junction or symlink).
 * Judged on the path as given, never on its resolved form: resolving first hides a link above the
 * root, and an 8.3 short name resolves to its long form without any link being involved.
 */
function isReparsePoint(current, fileSystem) {
    if (fileSystem.lstatSync(current).isSymbolicLink())
        return true;
    // On current Node releases lstatSync can report a Windows junction as a directory.
    // When the real path differs from the spelling, check the parent's directory entry.
    if (fileSystem.realpathSync.native(current) === path.resolve(current))
        return false;
    const parent = path.dirname(current);
    if (parent === current)
        return false;
    let entries;
    try {
        entries = fileSystem.readdirSync(parent, { withFileTypes: true });
    } catch {
        // Cannot prove this component is not a junction; reject rather than fail open.
        return true;
    }
    const base = path.basename(current);
    const entry = entries.find(e => e.name === base) ?? entries.find(e => e.name.toLowerCase() === base.toLowerCase());
    return entry?.isSymbolicLink() === true;
}

function traversesReparsePoint(target, fileSystem) {
    for (let current = path.resolve(target); ; current = path.dirname(current)) {
        if (isReparsePoint(current, fileSystem))
            return true;
        const parent = path.dirname(current);
        if (parent === current)
            return false;
    }
}

/** Safety net only: the root DACL write no longer scales with workspace size. */
export const PREPARATION_TIMEOUT_MS = 120_000;
const FAILED = 'AUTO-ACL workspace preparation failed';
// Locale-independent markers PowerShell prints when execution policy refuses a script file.
const EXECUTION_POLICY = /about_Execution_Policies|UnauthorizedAccess|PSSecurityException/i;
// A folder owned by another account is usable when it already grants WRITE_OWNER; preparation
// refuses only when the ACE still has to be added, and that reason is reported separately.
const OWNER_MISMATCH = /Workspace is not owned by the current user/i;
// bin/prepare-workspace.ps1's other refusals, plus a denied DACL write: the folder lacks the prerequisite.
const PREREQUISITE = /reparse point|Explicit effective denial of WRITE_OWNER|is not a directory|Invalid DACL descriptor|Unsupported DACL state|Unsupported DACL control flags|Non-canonical DACL ACE order|Unsupported DACL ACE type|DACL baseline changed before write|WRITE_OWNER write failed|WRITE_OWNER verification failed|WRITE_OWNER rollback failed|WRITE_OWNER rollback verification failed|Access is denied|0x80070005/i;

/** Name the cause of a failed preparation run, so a policy, a folder and an executor problem read differently. */
export function classifyPreparationFailure(output, { root, script: file = script } = {}) {
    const tail = output.trim() || '(no output)';
    if (/AUTO_ACL_CONSTRAINED_LANGUAGE|ConstrainedLanguage|CannotDefineNewType/i.test(output)) {
        return `PowerShell ConstrainedLanguage prevents the trusted workspace ACL preparation script from using required identity and DACL APIs; no ACL preparation was completed. Keep the host security policy enabled and ask its administrator for a supported preparation path. AUTO-ACL has not changed the session permission mode. Output: ${tail}`;
    }
    if (EXECUTION_POLICY.test(output)) {
        return `PowerShell execution policy blocked AUTO-ACL's own preparation script ${file} even with -ExecutionPolicy Bypass, so the policy comes from Group Policy (MachinePolicy/UserPolicy). Ask an administrator, check \`powershell.exe -NoProfile -Command Get-ExecutionPolicy -List\`, or use danger-full-access for this session (it skips preparation). Output: ${tail}`;
    }
    if (OWNER_MISMATCH.test(output)) {
        const reason = output.split(/\r?\n/).map(line => line.trim()).find(line => OWNER_MISMATCH.test(line)) ?? tail;
        return `the workspace root ${root} is not owned by the current user and does not already grant the host's WRITE_OWNER prerequisite, so automatic ACL preparation left it unchanged: ${reason.replace(/\.?$/, '.')} This is a folder permission problem, not a DSH authorization denial.`;
    }
    if (PREREQUISITE.test(output)) {
        const reason = output.split(/\r?\n/).map(line => line.trim()).find(line => PREREQUISITE.test(line)) ?? tail;
        return `the workspace root ${root} does not meet the sandbox prerequisite (the host needs WRITE_OWNER on it): ${reason.replace(/\.?$/, '.')} Fix the folder's owner or permissions, open a workspace you own, or use danger-full-access. This is a folder permission problem, not a DSH authorization denial.`;
    }
    return undefined;
}

/** The environment the preparation interpreter is allowed to inherit: a copy without PSModulePath.
 * Windows PowerShell 5.1 must not resolve PowerShell 7 modules through an inherited module path.
 */
export function preparationEnvironment(source = process.env) {
    const env = { ...source };
    delete env.PSModulePath;
    return env;
}

/** The exact spawn specification for the preparation interpreter. */
export function preparationSpawnSpec(root) {
    const windows = process.env.SystemRoot ?? 'C:\\Windows';
    const backups = workspaceBackupDirectory();
    return {
        executable: path.join(windows, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
        // Our trusted bootstrap needs -ExecutionPolicy Bypass; Group Policy still wins.
        args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Workspace', root, '-BackupDir', backups],
        options: { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: preparationEnvironment() },
    };
}

export function runPreparation(root, { executable, args, timeoutMs = PREPARATION_TIMEOUT_MS } = {}) {
    return new Promise((resolve, reject) => {
        // Resolve and validate inside the executor so a bad DSH_HOME becomes a rejected Promise
        // and never spawns the interpreter.
        const backups = workspaceBackupDirectory();
        const spec = preparationSpawnSpec(root);
        executable ??= spec.executable;
        args ??= spec.args;
        const started = Date.now();
        const child = spawn(executable, args, spec.options);
        let stdout = '', stderr = '', timedOut = false;
        child.stdout.on('data', b => { stdout = (stdout + b.toString()).slice(-2048); });
        child.stderr.on('data', b => { stderr = (stderr + b.toString()).slice(-2048); });
        const timer = setTimeout(() => { timedOut = true; child.kill(); }, timeoutMs);
        child.once('error', error => { clearTimeout(timer); reject(new Error(`${FAILED}: the preparation executor could not start ${executable}: ${error.message}`)); });
        child.once('close', (code, signal) => {
            clearTimeout(timer);
            if (code === 0 && !timedOut)
                return resolve();
            const detail = timedOut
                ? `the preparation executor timed out after ${timeoutMs} ms preparing ${root}; the workspace ACL state is unknown and the backup receipt is under ${backups}.`
                : classifyPreparationFailure(`${stderr}\n${stdout}`, { root })
                    ?? `exited with ${code === null ? `signal ${signal}` : `code ${code}`} after ${Date.now() - started} ms preparing ${root}: ${stderr.trim() || stdout.trim() || '(no output)'}`;
            reject(new Error(`${FAILED}: ${detail}`));
        });
    });
}

/** One plugin instance owns its prepared cache and pending deduplication table.
 * close() stops accepting work, drains all already-started preparations, then clears the cache.
 */
export function createWorkspacePreparation({ run = runPreparation, fileSystem = fs } = {}) {
    const prepared = new Set();
    const pending = new Map();
    let closing = false;
    let closingTask;

    function prepareWorkspace(policy, { platform = process.platform, run: selectedRun = run } = {}) {
        if (closing)
            return Promise.reject(new Error('AUTO-ACL workspace preparation is closing'));
        if (platform !== 'win32' || policy?.mode !== 'workspace-write')
            return Promise.resolve();
        if (typeof policy.workspaceRoot !== 'string' || !path.isAbsolute(policy.workspaceRoot))
            return Promise.reject(new Error('Invalid authoritative workspace root'));
        let root;
        try {
            root = fileSystem.realpathSync.native(policy.workspaceRoot);
            // Do not silently resolve a link selected as the authority root.
            if (traversesReparsePoint(policy.workspaceRoot, fileSystem))
                return Promise.reject(new Error('Workspace root must not resolve through a junction or symlink'));
        } catch (error) {
            return Promise.reject(error);
        }
        if (prepared.has(root))
            return Promise.resolve();
        if (!pending.has(root)) {
            const work = Promise.resolve().then(() => selectedRun(root)).then(() => {
                prepared.add(root);
            }).finally(() => {
                pending.delete(root);
            });
            pending.set(root, work);
        }
        return pending.get(root);
    }

    function close() {
        if (closingTask)
            return closingTask;
        closing = true;
        closingTask = (async () => {
            while (pending.size)
                await Promise.allSettled([...pending.values()]);
            prepared.clear();
        })();
        return closingTask;
    }

    return { prepareWorkspace, close };
}

/** Register the preparation hook on the owning plugin context and drain it on disposal. */
export function mountWorkspacePreparation(ctx, options) {
    if (process.platform !== 'win32')
        return;
    const preparation = createWorkspacePreparation(options);
    return ctx.effect(() => {
        // Execute-stage hook: user approval/guards have already accepted the call.
        const stopListening = ctx.on('tools/execute', async (exec, next) => {
            const session = exec?.agent?.session;
            if (!session || exec.host !== undefined || !TOOL_NAMES.includes(exec.name))
                return next();
            await preparation.prepareWorkspace(ctx.get('sandboxPolicy').resolve({ session }));
            return next();
        });
        return async () => {
            stopListening();
            await preparation.close();
        };
    }, 'AUTO-ACL: workspace preparation');
}
