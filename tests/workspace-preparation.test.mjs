import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    PREPARATION_TIMEOUT_MS,
    classifyPreparationFailure,
    createWorkspacePreparation,
    mountWorkspacePreparation,
    preparationEnvironment,
    preparationSpawnSpec,
    runPreparation,
    workspaceBackupDirectory,
} from '../lib/workspace-preparation.js';

function makeTempRoot(t, prefix = 'auto-acl-unit-') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    return dir;
}

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

function flush() {
    return new Promise(resolve => setImmediate(resolve));
}

function policyFor(root, mode = 'workspace-write') {
    return { mode, workspaceRoot: root };
}

function mutateEnv(changes) {
    const saved = new Map();
    for (const [key, value] of Object.entries(changes)) {
        saved.set(key, Object.hasOwn(process.env, key) ? process.env[key] : undefined);
        if (value === undefined)
            delete process.env[key];
        else
            process.env[key] = value;
    }
    return () => {
        for (const [key, value] of saved) {
            if (value === undefined)
                delete process.env[key];
            else
                process.env[key] = value;
        }
    };
}

test('preparation timeout constant and environment scrub match the contract', () => {
    assert.equal(PREPARATION_TIMEOUT_MS, 120_000);
    const source = { PSModulePath: 'C:\\inherited-modules', PATH: 'p', DSH_HOME: 'h' };
    const env = preparationEnvironment(source);
    assert.notEqual(env, source);
    assert.equal(Object.hasOwn(env, 'PSModulePath'), false);
    assert.deepEqual(env, { PATH: 'p', DSH_HOME: 'h' });
    assert.equal(source.PSModulePath, 'C:\\inherited-modules');
});

test('spawn spec uses Windows PowerShell 5.1 and the AUTO-ACL backup directory', (t) => {
    const home = path.join(os.tmpdir(), 'auto-acl-spawn-home');
    const root = path.resolve(os.tmpdir(), 'auto-acl-spawn-root');
    const restore = mutateEnv({ DSH_HOME: home, PSModulePath: 'C:\\inherited-modules' });
    t.after(restore);
    const spec = preparationSpawnSpec(root);
    const expectedExecutable = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
    const expectedScript = fileURLToPath(new URL('../bin/prepare-workspace.ps1', import.meta.url));
    const expectedBackups = path.join(home, 'AUTO-ACL', 'acl-backups');
    assert.equal(spec.executable, expectedExecutable);
    assert.deepEqual(spec.args, [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', expectedScript,
        '-Workspace', root, '-BackupDir', expectedBackups,
    ]);
    assert.equal(spec.args.includes('dsh-ops'), false);
    assert.equal(spec.options.windowsHide, true);
    assert.deepEqual(spec.options.stdio, ['ignore', 'pipe', 'pipe']);
    assert.equal(spec.options.env.PSModulePath, undefined);
    assert.equal(spec.options.env.DSH_HOME, home);

    const restoreFallback = mutateEnv({ DSH_HOME: undefined });
    t.after(restoreFallback);
    const fallback = preparationSpawnSpec(root);
    assert.equal(fallback.args.at(-1), path.join(os.homedir(), '.dsh', 'AUTO-ACL', 'acl-backups'));
});

test('workspaceBackupDirectory validates DSH_HOME and falls back only for undefined, null, or empty', (t) => {
    const expectedFallback = path.join(os.homedir(), '.dsh', 'AUTO-ACL', 'acl-backups');
    for (const source of [{}, { DSH_HOME: undefined }, { DSH_HOME: null }, { DSH_HOME: '' }]) {
        assert.equal(workspaceBackupDirectory(source), expectedFallback);
    }
    const absolute = path.join(os.tmpdir(), 'auto-acl-custom-home');
    assert.equal(
        workspaceBackupDirectory({ DSH_HOME: absolute }),
        path.join(absolute, 'AUTO-ACL', 'acl-backups'),
    );

    const invalidValues = ['relative-home', 'C:relative', '   ', '\t', 42];
    for (const value of invalidValues) {
        assert.throws(
            () => workspaceBackupDirectory({ DSH_HOME: value }),
            { message: 'Invalid DSH_HOME: expected an absolute path' },
            `DSH_HOME=${JSON.stringify(value)} must be rejected`,
        );
    }

    const root = path.resolve(os.tmpdir(), 'auto-acl-invalid-home-root');
    for (const value of ['relative-home', 'C:relative', '   ']) {
        const restore = mutateEnv({ DSH_HOME: value });
        try {
            assert.throws(
                () => preparationSpawnSpec(root),
                { message: 'Invalid DSH_HOME: expected an absolute path' },
            );
        } finally {
            restore();
        }
    }
});

test('runPreparation turns invalid DSH_HOME into a rejected Promise without spawning', async (t) => {
    const dir = makeTempRoot(t);
    const restore = mutateEnv({ DSH_HOME: 'relative-home' });
    t.after(restore);
    let pending;
    assert.doesNotThrow(() => {
        pending = runPreparation(dir, {
            executable: path.join(dir, 'must-not-be-spawned.exe'),
            timeoutMs: 5_000,
        });
    });
    assert.equal(typeof pending?.then, 'function');
    await assert.rejects(pending, error => {
        assert.equal(error.message, 'Invalid DSH_HOME: expected an absolute path');
        return true;
    });
});

test('failure classification recognizes new AUTO-ACL identity and legacy categories', () => {
    const constrained = classifyPreparationFailure(
        'AUTO_ACL_CONSTRAINED_LANGUAGE: workspace ACL preparation requires PowerShell FullLanguage',
        { root: 'C:\\work' },
    );
    assert.ok(constrained);
    assert.match(constrained, /ConstrainedLanguage prevents/);
    assert.match(constrained, /AUTO-ACL has not changed the session permission mode/);
    assert.match(constrained, /AUTO_ACL_CONSTRAINED_LANGUAGE/);
    assert.doesNotMatch(constrained, /dsh-ops/i);

    const blocked = classifyPreparationFailure(
        'about_Execution_Policies: running scripts is disabled on this system',
        { root: 'C:\\work', script: 'C:\\pkg\\bin\\prepare-workspace.ps1' },
    );
    assert.ok(blocked);
    assert.match(blocked, /AUTO-ACL's own preparation script C:\\pkg\\bin\\prepare-workspace\.ps1/);
    assert.match(blocked, /Group Policy/);
    assert.doesNotMatch(blocked, /dsh-ops/i);

    const owner = classifyPreparationFailure(
        'Workspace is not owned by the current user (owner S-1-5-18, caller S-1-5-21-1)',
        { root: 'C:\\work' },
    );
    assert.ok(owner);
    assert.match(owner, /the workspace root C:\\work is not owned by the current user/);
    assert.match(owner, /not a DSH authorization denial/);

    const prerequisite = classifyPreparationFailure('Workspace is not a directory', { root: 'C:\\work' });
    assert.ok(prerequisite);
    assert.match(prerequisite, /does not meet the sandbox prerequisite/);
    assert.match(prerequisite, /Workspace is not a directory/);

    assert.equal(classifyPreparationFailure('unrecognized output', { root: 'C:\\work' }), undefined);
});

test('failure classification recognizes raw DACL transaction refusals and rollback errors', () => {
    const markers = [
        'Invalid DACL descriptor',
        'Unsupported DACL state',
        'Unsupported DACL control flags',
        'Non-canonical DACL ACE order',
        'Unsupported DACL ACE type',
        'DACL baseline changed before write',
        'WRITE_OWNER write failed',
        'WRITE_OWNER verification failed',
        'WRITE_OWNER rollback failed',
        'WRITE_OWNER rollback verification failed',
        'Access is denied',
    ];
    for (const marker of markers) {
        const line = `${marker}: fixture detail`;
        const classified = classifyPreparationFailure(`noise\n${line}\nmore noise`, { root: 'C:\\work' });
        assert.ok(classified, `${marker} must be classified`);
        assert.match(classified, /does not meet the sandbox prerequisite/, marker);
        assert.ok(classified.includes(`${line}.`), `${marker} detail must survive: ${classified}`);
    }
});

test('entry module exports the Host plugin identity and required services', async () => {
    const mod = await import('../index.js');
    assert.equal(mod.name, 'auto-acl');
    assert.deepEqual(mod.inject, ['sandboxPolicy', 'tools']);
    assert.equal(typeof mod.apply, 'function');
});

test('non-Windows and non-workspace-write calls are no-ops', async (t) => {
    const dir = makeTempRoot(t);
    let calls = 0;
    const preparation = createWorkspacePreparation({
        run: async () => { calls++; },
    });
    await preparation.prepareWorkspace(policyFor(dir), { platform: 'linux' });
    await preparation.prepareWorkspace(policyFor(dir, 'read-only'), { platform: 'win32' });
    await preparation.prepareWorkspace(policyFor(dir, 'danger-full-access'), { platform: 'win32' });
    await preparation.prepareWorkspace(undefined, { platform: 'win32' });
    assert.equal(calls, 0);
    await preparation.close();
});

test('invalid or relative authoritative workspace roots are rejected before running', async (t) => {
    const dir = makeTempRoot(t);
    let calls = 0;
    const preparation = createWorkspacePreparation({
        run: async () => { calls++; },
    });
    for (const workspaceRoot of [undefined, '', 'relative-workspace', 42]) {
        await assert.rejects(
            preparation.prepareWorkspace({ mode: 'workspace-write', workspaceRoot }, { platform: 'win32' }),
            /Invalid authoritative workspace root/,
        );
    }
    await preparation.prepareWorkspace(policyFor(dir), { platform: 'linux' });
    assert.equal(calls, 0);
    await preparation.close();
    assert.equal(dir.length > 0, true);
});

test('prepareWorkspace returns a rejected Promise for a missing root instead of throwing', async (t) => {
    const base = makeTempRoot(t);
    const missing = path.join(base, 'does-not-exist');
    let calls = 0;
    const preparation = createWorkspacePreparation({ run: async () => { calls++; } });
    let pending;
    assert.doesNotThrow(() => {
        pending = preparation.prepareWorkspace(policyFor(missing), { platform: 'win32' });
    });
    assert.equal(typeof pending?.then, 'function');
    await assert.rejects(pending, error => {
        assert.equal(error.code, 'ENOENT');
        return true;
    });
    assert.equal(calls, 0);
    await preparation.close();
});

test('prepareWorkspace uses injected realpathSync.native and returns injected sync errors as rejections', async (t) => {
    const dir = makeTempRoot(t);
    const realpathFailure = new Error('injected realpath failure');
    let calls = 0;
    let realpathCalls = 0;
    const realpathFileSystem = {
        realpathSync: {
            native(target) {
                realpathCalls++;
                assert.equal(target, dir);
                throw realpathFailure;
            },
        },
        lstatSync() {
            throw new Error('lstat must not run after realpath failed');
        },
    };
    const realpathPrep = createWorkspacePreparation({
        run: async () => { calls++; },
        fileSystem: realpathFileSystem,
    });
    let realpathPending;
    assert.doesNotThrow(() => {
        realpathPending = realpathPrep.prepareWorkspace(policyFor(dir), { platform: 'win32' });
    });
    assert.equal(typeof realpathPending?.then, 'function');
    await assert.rejects(realpathPending, error => {
        assert.strictEqual(error, realpathFailure);
        return true;
    });
    assert.equal(realpathCalls, 1);
    assert.equal(calls, 0);
    await realpathPrep.close();

    const lstatFailure = new Error('injected lstat failure');
    let lstatCalls = 0;
    const lstatFileSystem = {
        realpathSync: {
            native(target) {
                return path.resolve(target);
            },
        },
        lstatSync() {
            lstatCalls++;
            throw lstatFailure;
        },
    };
    const lstatPrep = createWorkspacePreparation({
        run: async () => { calls++; },
        fileSystem: lstatFileSystem,
    });
    let lstatPending;
    assert.doesNotThrow(() => {
        lstatPending = lstatPrep.prepareWorkspace(policyFor(dir), { platform: 'win32' });
    });
    assert.equal(typeof lstatPending?.then, 'function');
    await assert.rejects(lstatPending, error => {
        assert.strictEqual(error, lstatFailure);
        return true;
    });
    assert.ok(lstatCalls > 0);
    assert.equal(calls, 0);
    await lstatPrep.close();
});

test('workspace root through a junction or symlink is rejected, including an ancestored junction', async (t) => {
    const base = makeTempRoot(t);
    const real = path.join(base, 'real');
    fs.mkdirSync(real);
    fs.mkdirSync(path.join(real, 'child'));
    const junction = path.join(base, 'junction');
    fs.symlinkSync(real, junction, 'junction');

    let calls = 0;
    const preparation = createWorkspacePreparation({
        run: async () => { calls++; },
    });
    for (const workspaceRoot of [junction, path.join(junction, 'child')]) {
        await assert.rejects(
            preparation.prepareWorkspace(policyFor(workspaceRoot), { platform: 'win32' }),
            /Workspace root must not resolve through a junction or symlink/,
        );
    }
    assert.equal(calls, 0);

    const symlink = path.join(base, 'symlink');
    let symlinkCreated = false;
    try {
        fs.symlinkSync(real, symlink, 'dir');
        symlinkCreated = true;
    } catch (error) {
        if (error?.code === 'EPERM' || error?.code === 'EACCES' || error?.code === 'UNKNOWN')
            t.diagnostic(`directory symlink creation unavailable in this environment (${error.code}); junction coverage ran`);
        else
            throw error;
    }
    if (symlinkCreated) {
        await assert.rejects(
            preparation.prepareWorkspace(policyFor(symlink), { platform: 'win32' }),
            /Workspace root must not resolve through a junction or symlink/,
        );
        assert.equal(calls, 0);
    }
    await preparation.close();
});

test('parent-directory enumeration failure fails closed for a junction and case-variant path', { skip: process.platform !== 'win32' }, async (t) => {
    const base = makeTempRoot(t);
    const real = path.join(base, 'real');
    fs.mkdirSync(real);
    const junction = path.join(base, 'junction');
    fs.symlinkSync(real, junction, 'junction');

    let calls = 0;
    let enumerationAttempts = 0;
    const unreadableFileSystem = Object.create(fs);
    Object.defineProperty(unreadableFileSystem, 'readdirSync', {
        value() {
            enumerationAttempts++;
            const error = new Error('simulated EACCES while enumerating parent');
            error.code = 'EACCES';
            throw error;
        },
    });
    const preparation = createWorkspacePreparation({
        run: async () => { calls++; },
        fileSystem: unreadableFileSystem,
    });
    try {
        await assert.rejects(
            preparation.prepareWorkspace(policyFor(junction), { platform: 'win32' }),
            /Workspace root must not resolve through a junction or symlink/,
        );
        assert.equal(calls, 0);
        if (enumerationAttempts === 0)
            t.diagnostic('junction was recognized before parent enumeration on this Node runtime');

        const mixedCase = path.join(base, 'MixedCaseDir');
        fs.mkdirSync(mixedCase);
        const lowerCase = path.join(base, 'mixedcasedir');
        await assert.rejects(
            preparation.prepareWorkspace(policyFor(lowerCase), { platform: 'win32' }),
            /Workspace root must not resolve through a junction or symlink/,
        );
        assert.equal(calls, 0);
        assert.ok(enumerationAttempts > 0, 'expected parent enumeration to be attempted for the case-variant directory');
    } finally {
        await preparation.close();
    }
});

test('readable case-variant directory is accepted and runs the runner', { skip: process.platform !== 'win32' }, async (t) => {
    const base = makeTempRoot(t);
    const mixedCase = path.join(base, 'MixedCaseDir');
    fs.mkdirSync(mixedCase);
    const lowerCase = path.join(base, 'mixedcasedir');
    const canonical = fs.realpathSync.native(mixedCase);
    assert.notEqual(canonical, lowerCase);

    let calls = 0;
    let seenRoot;
    const preparation = createWorkspacePreparation({
        run: async root => {
            calls++;
            seenRoot = root;
        },
    });
    try {
        await preparation.prepareWorkspace(policyFor(lowerCase), { platform: 'win32' });
        assert.equal(calls, 1);
        assert.equal(seenRoot, canonical);
    } finally {
        await preparation.close();
    }
});

test('same-root concurrent calls share one runner and success is cached per instance', async (t) => {
    const dir = makeTempRoot(t);
    const gate = deferred();
    let calls = 0;
    const preparation = createWorkspacePreparation({
        run: async root => {
            calls++;
            assert.equal(root, fs.realpathSync.native(dir));
            return gate.promise;
        },
    });
    const policy = policyFor(dir);
    const first = preparation.prepareWorkspace(policy, { platform: 'win32' });
    const second = preparation.prepareWorkspace(policy, { platform: 'win32' });
    assert.strictEqual(first, second);
    await flush();
    assert.equal(calls, 1);
    const third = preparation.prepareWorkspace(policy, { platform: 'win32' });
    assert.strictEqual(third, first);
    gate.resolve();
    await Promise.all([first, second, third]);
    await preparation.prepareWorkspace(policy, { platform: 'win32' });
    assert.equal(calls, 1);
    await preparation.close();
});

test('failure is not cached and a new instance runs its own runner after an old success', async (t) => {
    const dir = makeTempRoot(t);
    const policy = policyFor(dir);
    let attempts = 0;
    const preparation = createWorkspacePreparation({
        run: async () => {
            attempts++;
            if (attempts === 1)
                throw new Error('first preparation failed');
        },
    });
    await assert.rejects(preparation.prepareWorkspace(policy, { platform: 'win32' }), /first preparation failed/);
    await preparation.prepareWorkspace(policy, { platform: 'win32' });
    await preparation.prepareWorkspace(policy, { platform: 'win32' });
    assert.equal(attempts, 2);

    let secondCalls = 0;
    const second = createWorkspacePreparation({
        run: async () => { secondCalls++; },
    });
    await second.prepareWorkspace(policy, { platform: 'win32' });
    assert.equal(secondCalls, 1);
    await preparation.close();
    await second.close();
});

test('close rejects new work, waits for every pending attempt, and absorbs a rejection', async (t) => {
    const base = makeTempRoot(t);
    const rootA = path.join(base, 'a');
    const rootB = path.join(base, 'b');
    fs.mkdirSync(rootA);
    fs.mkdirSync(rootB);
    const realA = fs.realpathSync.native(rootA);
    const gateA = deferred();
    const gateB = deferred();
    const started = [];
    const preparation = createWorkspacePreparation({
        run: async root => {
            started.push(root);
            return root === realA ? gateA.promise : gateB.promise;
        },
    });
    const pendingA = preparation.prepareWorkspace(policyFor(rootA), { platform: 'win32' });
    const pendingB = preparation.prepareWorkspace(policyFor(rootB), { platform: 'win32' });
    await flush();
    assert.equal(started.length, 2);

    let closeSettled = false;
    const closing = preparation.close();
    const closingAgain = preparation.close();
    assert.strictEqual(closing, closingAgain);
    closing.then(() => { closeSettled = true; });
    await flush();
    assert.equal(closeSettled, false);

    await assert.rejects(
        preparation.prepareWorkspace(policyFor(rootA), { platform: 'win32' }),
        /AUTO-ACL workspace preparation is closing/,
    );
    await assert.rejects(
        preparation.prepareWorkspace(policyFor(rootA), { platform: 'linux' }),
        /AUTO-ACL workspace preparation is closing/,
    );
    assert.equal(started.length, 2);

    const callerFailure = assert.rejects(pendingB, /old preparation failure/);
    gateA.resolve();
    await pendingA;
    await flush();
    assert.equal(closeSettled, false);

    gateB.reject(new Error('old preparation failure'));
    await callerFailure;
    await closing;
    assert.equal(closeSettled, true);
    assert.equal(started.length, 2);
});

test('closing a successful instance rejects even calls for its previously cached root', async (t) => {
    const dir = makeTempRoot(t);
    let calls = 0;
    const preparation = createWorkspacePreparation({
        run: async () => { calls++; },
    });
    await preparation.prepareWorkspace(policyFor(dir), { platform: 'win32' });
    await preparation.close();
    await assert.rejects(
        preparation.prepareWorkspace(policyFor(dir), { platform: 'win32' }),
        /AUTO-ACL workspace preparation is closing/,
    );
    assert.equal(calls, 1);
});

function mountHarness(run) {
    const state = {
        handler: undefined,
        cleanup: undefined,
        label: undefined,
        resolutions: 0,
    };
    const ctx = {
        effect(fn, label) {
            state.label = label;
            state.cleanup = fn();
            return state.cleanup;
        },
        on(event, listener) {
            assert.equal(event, 'tools/execute');
            state.handler = listener;
            return () => {
                if (state.handler === listener)
                    state.handler = undefined;
            };
        },
        get(service) {
            assert.equal(service, 'sandboxPolicy');
            return {
                resolve(request) {
                    state.resolutions++;
                    return { mode: 'workspace-write', workspaceRoot: request.session.workspaceRoot };
                },
            };
        },
    };
    const cleanup = mountWorkspacePreparation(ctx, { run });
    assert.equal(typeof cleanup, 'function');
    assert.equal(state.label, 'AUTO-ACL: workspace preparation');
    assert.equal(state.cleanup, cleanup);
    return { state, cleanup };
}

function localExec(name, root) {
    return { name, host: undefined, agent: { session: { workspaceRoot: root } } };
}

test('mount hooks exactly the five local tools and skips remote or sessionless calls', { skip: process.platform !== 'win32' }, async (t) => {
    const dir = makeTempRoot(t);
    const real = fs.realpathSync.native(dir);
    const allowed = ['run_code', 'pwsh', 'bash', 'pwsh_persistent', 'bash_persistent'];
    for (const tool of allowed) {
        let calls = 0;
        let seenRoot;
        const harness = mountHarness(async root => {
            calls++;
            seenRoot = root;
        });
        let nextCalls = 0;
        const result = await harness.state.handler(localExec(tool, dir), async () => {
            nextCalls++;
            return 'next-value';
        });
        assert.equal(result, 'next-value');
        assert.equal(nextCalls, 1);
        assert.equal(calls, 1);
        assert.equal(seenRoot, real);
        assert.equal(harness.state.resolutions, 1);
        await harness.cleanup();
        assert.equal(harness.state.handler, undefined);
    }

    let calls = 0;
    const harness = mountHarness(async () => { calls++; });
    const skipped = [
        { name: 'pwsh', host: undefined, agent: undefined },
        { name: 'pwsh', host: { id: 'remote-host' }, agent: { session: { workspaceRoot: dir } } },
        localExec('read_file', dir),
        localExec('ops_bash', dir),
        localExec('pwsh2', dir),
    ];
    for (const exec of skipped) {
        let nextCalls = 0;
        const result = await harness.state.handler(exec, async () => {
            nextCalls++;
            return 'skipped';
        });
        assert.equal(result, 'skipped');
        assert.equal(nextCalls, 1);
    }
    assert.equal(calls, 0);
    assert.equal(harness.state.resolutions, 0);
    await harness.cleanup();
    assert.equal(harness.state.handler, undefined);
});

test('async mount disposer waits for pending work, preserves caller error, and remount reruns', { skip: process.platform !== 'win32' }, async (t) => {
    const dir = makeTempRoot(t);
    const gate = deferred();
    let calls = 0;
    const harness = mountHarness(async () => {
        calls++;
        return gate.promise;
    });
    let nextCalls = 0;
    const toolCall = harness.state.handler(localExec('run_code', dir), async () => {
        nextCalls++;
        return 'prepared-result';
    });
    await flush();
    assert.equal(calls, 1);
    assert.equal(nextCalls, 0);

    let disposed = false;
    const disposal = harness.cleanup().then(() => { disposed = true; });
    await flush();
    assert.equal(disposed, false);
    assert.equal(harness.state.handler, undefined);
    gate.resolve();
    assert.equal(await toolCall, 'prepared-result');
    assert.equal(nextCalls, 1);
    await disposal;
    assert.equal(disposed, true);

    let remountCalls = 0;
    const remounted = mountHarness(async () => { remountCalls++; });
    assert.equal(
        await remounted.state.handler(localExec('bash', dir), async () => 'remounted-result'),
        'remounted-result',
    );
    assert.equal(remountCalls, 1);
    await remounted.cleanup();

    const failureGate = deferred();
    let failureCalls = 0;
    const failing = mountHarness(async () => {
        failureCalls++;
        return failureGate.promise;
    });
    let failedNextCalls = 0;
    const failedCall = failing.state.handler(localExec('pwsh', dir), async () => {
        failedNextCalls++;
        return 'must-not-run';
    });
    const callerFailure = assert.rejects(failedCall, /preparation exploded/);
    await flush();
    assert.equal(failureCalls, 1);
    let failureDisposed = false;
    const failureDisposal = failing.cleanup().then(() => { failureDisposed = true; });
    await flush();
    assert.equal(failureDisposed, false);
    assert.equal(failing.state.handler, undefined);
    failureGate.reject(new Error('preparation exploded'));
    await callerFailure;
    await failureDisposal;
    assert.equal(failureDisposed, true);
    assert.equal(failedNextCalls, 0);
});
