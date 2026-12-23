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

/** Each preparation attempt has its own bounded timeout; mount retries at most once. */
export const PREPARATION_TIMEOUT_MS = 30_000;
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

const CLOSING_ERROR = 'AUTO-ACL workspace preparation is closing';
const FAILED_GATE_PREFIX = 'AUTO-ACL workspace preparation failed after 2 attempts; manual intervention is required before using local workspace-write tools in this session. Last error: ';

function errorText(error) {
    if (error instanceof Error)
        return error.message;
    if (error && typeof error === 'object' && 'message' in error)
        return String(error.message);
    return String(error);
}

function targetKeyFromPolicy(policy) {
    return typeof policy?.workspaceRoot === 'string' ? policy.workspaceRoot : null;
}

function newSessionState() {
    return { targets: new Map(), provisional: new Map(), active: null, cwdHint: null, version: 0 };
}

/** Register session/root-aware preparation hooks on the owning plugin context and drain them on disposal. */
export function mountWorkspacePreparation(ctx, options) {
    if (process.platform !== 'win32')
        return;
    return ctx.effect(() => {
        const preparation = createWorkspacePreparation(options);
        const sessions = new WeakMap();
        const activeTriggers = new Set();
        let closing = false;
        let closingTask;

        function effectiveMode(session) {
            const service = ctx.get('sandboxPolicy');
            return service?.overrideOf?.(session) ?? service?.defaultMode;
        }

        function isRemoteSession(session) {
            const service = ctx.get('workingDirectory');
            return service?.host?.(session) !== undefined;
        }

        function rootHint(session) {
            try {
                const cwd = ctx.get('workingDirectory')?.get?.(session);
                if (typeof cwd === 'string')
                    return cwd;
            } catch {
                // A hint is best-effort and never replaces sandboxPolicy.resolve.
            }
            if (typeof session?.header?.cwd === 'string')
                return session.header.cwd;
            return typeof session?.workspaceRoot === 'string' ? session.workspaceRoot : null;
        }

        function gateError(target) {
            return new Error(`${FAILED_GATE_PREFIX}${errorText(target.error)}`);
        }

        function activate(state, target, hint) {
            state.version++;
            state.active = target;
            if (hint !== undefined)
                state.cwdHint = hint;
        }

        function setHint(state, hint) {
            state.version++;
            state.cwdHint = hint;
        }

        function invalidateActive(state) {
            state.version++;
            state.active = null;
        }

        function trackTarget(target, work) {
            target.promise = work;
            activeTriggers.add(work);
            const release = () => { activeTriggers.delete(work); };
            work.then(release, release);
            return target;
        }

        function launchResolvedTarget(target) {
            target.attempts = 1;
            const work = (async () => {
                try {
                    try {
                        await preparation.prepareWorkspace(target.policy);
                        target.phase = 'ready';
                        target.error = null;
                        return;
                    } catch (error) {
                        target.error = error;
                    }
                    if (closing) {
                        target.phase = 'failed';
                        return;
                    }
                    target.attempts = 2;
                    try {
                        // Reuse the captured policy even if the session mode changed while attempt 1 ran.
                        await preparation.prepareWorkspace(target.policy);
                        target.phase = 'ready';
                        target.error = null;
                    } catch (error) {
                        target.phase = 'failed';
                        target.error = error;
                    }
                } catch (error) {
                    target.phase = 'failed';
                    target.error = error;
                }
            })();
            return trackTarget(target, work);
        }

        function forgetProvisional(state, target) {
            const hint = target.provisionalHint;
            if (hint !== null && state.provisional.get(hint) === target)
                state.provisional.delete(hint);
            target.provisionalHint = null;
        }

        function launchAfterResolveFailure(session, state, target) {
            const work = (async () => {
                try {
                    if (closing) {
                        target.phase = 'failed';
                        return;
                    }
                    target.attempts = 2;
                    let mode;
                    try {
                        mode = effectiveMode(session);
                    } catch (error) {
                        target.phase = 'failed';
                        target.error = error;
                        return;
                    }
                    if (mode !== 'workspace-write') {
                        target.phase = 'failed';
                        target.error = new Error(`AUTO-ACL retry cannot prepare because the current sandbox mode is ${String(mode ?? 'undefined')}, not workspace-write.`);
                        return;
                    }
                    let policy;
                    try {
                        policy = ctx.get('sandboxPolicy').resolve({ session });
                    } catch (error) {
                        target.phase = 'failed';
                        target.error = error;
                        return;
                    }
                    const key = targetKeyFromPolicy(policy);
                    if (key !== null) {
                        const existing = state.targets.get(key);
                        if (existing) {
                            forgetProvisional(state, target);
                            target.key = key;
                            if (state.active === target)
                                activate(state, existing, key);
                            if (existing.phase === 'preparing')
                                await existing.promise;
                            target.attempts = existing.attempts;
                            target.phase = existing.phase;
                            target.error = existing.error;
                            target.policy = existing.policy;
                            return;
                        }
                        forgetProvisional(state, target);
                        target.key = key;
                        target.policy = policy;
                        state.targets.set(key, target);
                        if (state.active === target)
                            setHint(state, key);
                    } else {
                        // Still no authoritative key: remain provisional and never enter state.targets.
                        target.policy = policy;
                    }
                    try {
                        await preparation.prepareWorkspace(policy);
                        target.phase = 'ready';
                        target.error = null;
                    } catch (error) {
                        target.phase = 'failed';
                        target.error = error;
                    }
                } catch (error) {
                    target.phase = 'failed';
                    target.error = error;
                }
            })();
            return trackTarget(target, work);
        }

        function ensureCurrentTarget(session, state, explicitHint) {
            if (closing)
                return null;
            if (state.active)
                return state.active;
            let hint = explicitHint !== undefined ? explicitHint : (state.cwdHint ?? null);
            if (hint === null)
                hint = rootHint(session);
            if (hint !== null) {
                const authoritative = state.targets.get(hint);
                if (authoritative) {
                    activate(state, authoritative, hint);
                    return authoritative;
                }
                const provisional = state.provisional.get(hint);
                if (provisional) {
                    activate(state, provisional);
                    return provisional;
                }
            }

            const startVersion = state.version;
            const startActive = state.active;
            const stillOwnsActivation = () => state.version === startVersion && state.active === startActive;
            let policy;
            let failed = false;
            let firstError;
            try {
                policy = ctx.get('sandboxPolicy').resolve({ session });
            } catch (error) {
                failed = true;
                firstError = error;
            }
            if (!failed) {
                const key = targetKeyFromPolicy(policy);
                if (key !== null) {
                    const existing = state.targets.get(key);
                    if (existing) {
                        if (stillOwnsActivation())
                            activate(state, existing, key);
                        return state.active;
                    }
                }
                const target = { key, phase: 'preparing', attempts: 0, promise: null, error: null, policy, provisionalHint: null };
                if (key !== null)
                    state.targets.set(key, target);
                if (stillOwnsActivation())
                    activate(state, target, key ?? hint);
                launchResolvedTarget(target);
                return state.active;
            }

            // Attempt 1 was the synchronous resolve that just failed. Only its hint, never state.targets, identifies it.
            const target = { key: null, phase: 'preparing', attempts: 1, promise: null, error: firstError, policy: null, provisionalHint: hint };
            if (hint !== null && !state.targets.has(hint) && !state.provisional.has(hint))
                state.provisional.set(hint, target);
            if (stillOwnsActivation())
                activate(state, target);
            launchAfterResolveFailure(session, state, target);
            return state.active;
        }

        async function onAgentCreated(payload) {
            try {
                if (closing)
                    return;
                const session = payload?.agent?.session;
                if (!session || isRemoteSession(session))
                    return;
                let state = sessions.get(session);
                if (!state) {
                    state = newSessionState();
                    sessions.set(session, state);
                }
                while (!closing) {
                    const current = state.active;
                    if (current) {
                        if (current.phase === 'preparing') {
                            await current.promise;
                            continue;
                        }
                        return;
                    }
                    if (isRemoteSession(session) || effectiveMode(session) !== 'workspace-write')
                        return;
                    const before = state.version;
                    ensureCurrentTarget(session, state);
                    if (state.active === null && state.version === before)
                        return;
                }
            } catch {
                // agent/created is serial and must never block or fail Agent creation.
            }
        }

        function onAgentDisposed(payload) {
            try {
                const session = payload?.agent?.session;
                if (session)
                    sessions.delete(session);
            } catch {
                // Disposal of a malformed event must not throw to the emitter.
            }
        }

        function onSessionEvent(session, event) {
            try {
                if (closing || !session || !event)
                    return;
                const state = sessions.get(session);
                if (!state)
                    return;
                if (event.type === 'sandbox/mode') {
                    if (event.data?.mode !== 'workspace-write')
                        return;
                    if (state.active !== null)
                        return;
                    if (isRemoteSession(session))
                        return;
                    void ensureCurrentTarget(session, state);
                    return;
                }
                if (event.type === 'workspace-root/change') {
                    invalidateActive(state);
                    if (event.data?.host !== undefined) {
                        setHint(state, null);
                        return;
                    }
                    if (isRemoteSession(session)) {
                        setHint(state, null);
                        return;
                    }
                    const hint = typeof event.data?.cwd === 'string' ? event.data.cwd : null;
                    setHint(state, hint);
                    if (effectiveMode(session) !== 'workspace-write')
                        return;
                    void ensureCurrentTarget(session, state, hint);
                }
            } catch {
                // session/event reports must never throw back to the emitter.
            }
        }

        async function onToolExecute(exec, next) {
            const session = exec?.agent?.session;
            if (!session || exec.host !== undefined || !TOOL_NAMES.includes(exec.name))
                return next();
            if (closing)
                throw new Error(CLOSING_ERROR);
            let state = sessions.get(session);
            if (!state) {
                if (isRemoteSession(session))
                    return next();
                state = newSessionState();
                sessions.set(session, state);
            }

            while (true) {
                if (closing)
                    throw new Error(CLOSING_ERROR);
                const current = state.active;
                if (current?.phase === 'ready')
                    return next();
                if (current?.phase === 'preparing') {
                    await current.promise;
                    continue;
                }
                if (current?.phase === 'failed') {
                    const mode = effectiveMode(session);
                    if (state.active !== current)
                        continue;
                    if (mode === 'workspace-write')
                        throw gateError(current);
                    return next();
                }
                if (current)
                    throw new Error(`AUTO-ACL workspace preparation ended in an unexpected state: ${String(current.phase)}`);

                // Deferred/unknown state or an invalidated root: only a local, current workspace-write call prepares.
                if (isRemoteSession(session))
                    return next();
                const mode = effectiveMode(session);
                if (state.active !== null)
                    continue;
                if (mode !== 'workspace-write')
                    return next();
                const before = state.version;
                ensureCurrentTarget(session, state);
                if (closing)
                    throw new Error(CLOSING_ERROR);
                if (state.active === null && state.version === before)
                    throw new Error('AUTO-ACL workspace preparation did not make progress');
            }
        }

        const stops = [
            ctx.on('agent/created', onAgentCreated),
            ctx.on('agent/disposed', onAgentDisposed),
            ctx.on('session/event', onSessionEvent),
            ctx.on('tools/execute', onToolExecute),
        ];
        return function dispose() {
            if (closingTask)
                return closingTask;
            closing = true;
            for (const stop of stops) {
                try {
                    if (typeof stop === 'function')
                        stop();
                } catch {
                    // Continue removing other listeners before draining.
                }
            }
            closingTask = (async () => {
                await preparation.close();
                while (activeTriggers.size)
                    await Promise.allSettled([...activeTriggers]);
            })();
            return closingTask;
        };
    }, 'AUTO-ACL: workspace preparation');
}
