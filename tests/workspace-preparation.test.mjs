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
    assert.equal(PREPARATION_TIMEOUT_MS, 30_000);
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
    const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    assert.equal(pkg.version, '0.2.0');
    assert.equal(Object.hasOwn(pkg, 'private'), false);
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

function createTrackedFileSystem() {
    const counts = { realpath: 0, lstat: 0, readdir: 0 };
    const realpath = (...args) => {
        counts.realpath++;
        return fs.realpathSync(...args);
    };
    realpath.native = (...args) => {
        counts.realpath++;
        return fs.realpathSync.native(...args);
    };
    const tracked = Object.create(fs);
    Object.defineProperties(tracked, {
        realpathSync: { value: realpath },
        lstatSync: {
            value(...args) {
                counts.lstat++;
                return fs.lstatSync(...args);
            },
        },
        readdirSync: {
            value(...args) {
                counts.readdir++;
                return fs.readdirSync(...args);
            },
        },
    });
    return { fileSystem: tracked, counts };
}

function createMountHarness({
    defaultMode = 'workspace-write',
    run = async () => {},
    withWorkingDirectory = true,
} = {}) {
    const counts = {
        resolve: 0,
        override: 0,
        defaultMode: 0,
        host: 0,
        getSandbox: 0,
        getWorkingDirectory: 0,
    };
    const trackedFileSystem = createTrackedFileSystem();
    const overrides = new Map();
    const hosts = new Map();
    const records = [];
    const registrationOrder = [];
    const runCalls = [];
    let defaultModeValue = defaultMode;

    const state = {
        label: undefined,
        cleanup: undefined,
        counts,
        fsCounts: trackedFileSystem.counts,
        registrationOrder,
        runCalls,
        resolveImpl: null,
    };

    function currentMode(session) {
        return overrides.has(session) ? overrides.get(session) : defaultModeValue;
    }

    state.resolveImpl = request => ({
        mode: currentMode(request?.session),
        workspaceRoot: request?.session?.workspaceRoot,
    });

    const sandboxPolicy = {
        get defaultMode() {
            counts.defaultMode++;
            return defaultModeValue;
        },
        overrideOf(session) {
            counts.override++;
            return overrides.get(session);
        },
        resolve(request) {
            counts.resolve++;
            return state.resolveImpl(request);
        },
    };
    const workingDirectory = {
        host(session) {
            counts.host++;
            return hosts.get(session);
        },
    };
    const ctx = {
        effect(fn, label) {
            state.label = label;
            const cleanup = fn();
            state.cleanup = cleanup;
            return cleanup;
        },
        on(event, listener) {
            const record = { event, listener, active: true };
            records.push(record);
            registrationOrder.push(event);
            return () => { record.active = false; };
        },
        get(service) {
            if (service === 'sandboxPolicy') {
                counts.getSandbox++;
                return sandboxPolicy;
            }
            if (service === 'workingDirectory') {
                counts.getWorkingDirectory++;
                return withWorkingDirectory ? workingDirectory : undefined;
            }
            return undefined;
        },
    };

    const wrappedRun = async root => {
        runCalls.push(root);
        return run(root);
    };

    state.setOverride = (session, mode) => {
        if (mode === undefined)
            overrides.delete(session);
        else
            overrides.set(session, mode);
    };
    state.setDefaultMode = mode => { defaultModeValue = mode; };
    state.setHost = (session, host) => {
        if (host === undefined)
            hosts.delete(session);
        else
            hosts.set(session, host);
    };
    state.listeners = event => records.filter(record => record.active && record.event === event).map(record => record.listener);
    state.handler = event => records.find(record => record.event === event)?.listener;
    state.agentCreated = (session, source = 'startup') => state.handler('agent/created')({ agent: { session }, source });
    state.agentDisposed = session => {
        for (const listener of state.listeners('agent/disposed'))
            listener({ agent: { session } });
    };
    state.emitSessionEvent = (session, event) => {
        for (const listener of state.listeners('session/event'))
            listener(session, event);
    };
    state.emitMode = (session, mode) => {
        state.setOverride(session, mode);
        state.emitSessionEvent(session, { type: 'sandbox/mode', data: { mode } });
    };
    state.emitRootChange = (session, cwd, options = {}) => {
        session.workspaceRoot = cwd;
        const data = { cwd };
        if (Object.hasOwn(options, 'host'))
            data.host = options.host;
        state.emitSessionEvent(session, { type: 'workspace-root/change', data });
    };
    state.invoke = (exec, next) => state.handler('tools/execute')(exec, next);
    state.invokeTool = (name, session, next) => state.invoke({ name, host: undefined, agent: { session } }, next);

    mountWorkspacePreparation(ctx, { run: wrappedRun, fileSystem: trackedFileSystem.fileSystem });
    return state;
}

function heavySnapshot(state) {
    return {
        resolve: state.counts.resolve,
        override: state.counts.override,
        defaultMode: state.counts.defaultMode,
        host: state.counts.host,
        getSandbox: state.counts.getSandbox,
        getWorkingDirectory: state.counts.getWorkingDirectory,
        realpath: state.fsCounts.realpath,
        lstat: state.fsCounts.lstat,
        readdir: state.fsCounts.readdir,
        runs: state.runCalls.length,
    };
}

function expensiveSnapshot(state) {
    return {
        resolve: state.counts.resolve,
        realpath: state.fsCounts.realpath,
        lstat: state.fsCounts.lstat,
        readdir: state.fsCounts.readdir,
        runs: state.runCalls.length,
    };
}

async function waitFor(predicate, label = 'condition') {
    for (let attempt = 0; attempt < 100; attempt++) {
        if (predicate())
            return;
        await flush();
    }
    assert.fail(`timed out waiting for ${label}`);
}

const GATE_PREFIX = 'AUTO-ACL workspace preparation failed after 2 attempts; manual intervention is required before using local workspace-write tools in this session. Last error: ';
const CLOSING_MESSAGE = 'AUTO-ACL workspace preparation is closing';

test('mount A: registers four hooks in one effect; initial workspace-write waits for one run; ready fast path is zero heavy checks', { skip: process.platform !== 'win32' }, async (t) => {
    const dir = makeTempRoot(t);
    const real = fs.realpathSync.native(dir);
    const gate = deferred();
    let runCalls = 0;
    const h = createMountHarness({
        run: async root => {
            runCalls++;
            assert.equal(root, real);
            return gate.promise;
        },
    });
    try {
        assert.equal(h.label, 'AUTO-ACL: workspace preparation');
        assert.equal(typeof h.cleanup, 'function');
        assert.deepEqual(h.registrationOrder, ['agent/created', 'agent/disposed', 'session/event', 'tools/execute']);
        for (const event of h.registrationOrder)
            assert.equal(h.listeners(event).length, 1, `${event} has one active listener`);

        const session = { workspaceRoot: dir };
        let createdDone = false;
        const created = h.agentCreated(session).then(() => { createdDone = true; });
        await waitFor(() => runCalls === 1, 'initial run');
        assert.equal(createdDone, false, 'agent/created waits while preparation is in flight');
        assert.equal(h.counts.resolve, 1);
        gate.resolve();
        await created;
        assert.equal(createdDone, true);
        assert.equal(runCalls, 1);

        const before = heavySnapshot(h);
        for (const tool of ['run_code', 'pwsh', 'bash', 'pwsh_persistent', 'bash_persistent']) {
            let nextCalls = 0;
            const result = await h.invokeTool(tool, session, async () => {
                nextCalls++;
                return `value-${tool}`;
            });
            assert.equal(result, `value-${tool}`);
            assert.equal(nextCalls, 1);
        }
        assert.deepEqual(heavySnapshot(h), before, 'ready fast path must not resolve, read override/default, touch fs, or run');
    } finally {
        gate.resolve();
        await h.cleanup();
    }
});

test('mount B: initial read-only or danger-full-access never resolves or runs; mode to workspace-write triggers once; switches away/back never retrigger', { skip: process.platform !== 'win32' }, async (t) => {
    const dir = makeTempRoot(t);
    for (const initialMode of ['read-only', 'danger-full-access']) {
        let runCalls = 0;
        const h = createMountHarness({
            defaultMode: initialMode,
            run: async () => { runCalls++; },
        });
        try {
            const session = { workspaceRoot: dir };
            h.resolveImpl = () => { throw new Error(`resolve must not run for ${initialMode}`); };
            await h.agentCreated(session);
            assert.equal(h.counts.resolve, 0, `${initialMode}: no resolve`);
            assert.equal(runCalls, 0, `${initialMode}: no run`);
            assert.equal(h.fsCounts.realpath + h.fsCounts.lstat + h.fsCounts.readdir, 0, `${initialMode}: no fs`);

            let nextCalls = 0;
            assert.equal(await h.invokeTool('pwsh', session, async () => { nextCalls++; return 'non-ws-next'; }), 'non-ws-next');
            assert.equal(nextCalls, 1);
            assert.equal(h.counts.resolve, 0);
            assert.equal(runCalls, 0);

            h.resolveImpl = request => ({ mode: 'workspace-write', workspaceRoot: request.session.workspaceRoot });
            h.emitMode(session, 'workspace-write');
            const afterTrigger = await h.invokeTool('bash', session, async () => { nextCalls++; return 'ws-next'; });
            assert.equal(afterTrigger, 'ws-next');
            assert.equal(nextCalls, 2);
            assert.equal(h.counts.resolve, 1, `${initialMode}: mode->ws resolves once`);
            assert.equal(runCalls, 1, `${initialMode}: mode->ws runs once`);

            h.emitMode(session, 'read-only');
            h.emitMode(session, 'danger-full-access');
            h.emitMode(session, 'workspace-write');
            await flush();
            assert.equal(runCalls, 1, `${initialMode}: mode flips after success never retrigger`);
            assert.equal(h.counts.resolve, 1);

            const before = heavySnapshot(h);
            assert.equal(await h.invokeTool('run_code', session, async () => 'ready-again'), 'ready-again');
            assert.deepEqual(heavySnapshot(h), before, `${initialMode}: ready path remains weightless`);
        } finally {
            await h.cleanup();
        }
    }
});

test('mount C: permission switches after a successful initial preparation do not re-trigger or re-read heavy policy/fs state', { skip: process.platform !== 'win32' }, async (t) => {
    const dir = makeTempRoot(t);
    let runs = 0;
    const h = createMountHarness({ run: async () => { runs++; } });
    try {
        const session = { workspaceRoot: dir };
        await h.agentCreated(session);
        assert.equal(runs, 1);
        const before = heavySnapshot(h);
        h.emitMode(session, 'read-only');
        h.emitMode(session, 'danger-full-access');
        h.emitMode(session, 'workspace-write');
        h.emitMode(session, 'read-only');
        h.emitMode(session, 'workspace-write');
        await flush();
        assert.deepEqual(heavySnapshot(h), before, 'mode events on ready target are ignored before any light read');
        assert.equal(await h.invokeTool('pwsh_persistent', session, async () => 'still-ready'), 'still-ready');
        assert.deepEqual(heavySnapshot(h), before);
    } finally {
        await h.cleanup();
    }
});

test('mount D: two distinct failures resolve agent/created, attempt exactly twice, gate local workspace-write tools, permit non-ws, and never retry', { skip: process.platform !== 'win32' }, async (t) => {
    const dir = makeTempRoot(t);
    const real = fs.realpathSync.native(dir);
    let calls = 0;
    const h = createMountHarness({
        run: async root => {
            calls++;
            assert.equal(root, real);
            throw new Error(calls === 1 ? 'first run failure' : 'second run failure');
        },
    });
    try {
        const session = { workspaceRoot: dir };
        await assert.doesNotReject(h.agentCreated(session));
        assert.equal(calls, 2, 'initial failure immediately retries once');
        assert.equal(h.runCalls.length, 2);
        assert.equal(h.counts.resolve, 1, 'retry reuses captured policy');

        const gate = `${GATE_PREFIX}second run failure`;
        const beforeHeavy = expensiveSnapshot(h);
        for (let i = 0; i < 3; i++) {
            let nextCalls = 0;
            await assert.rejects(
                h.invokeTool('pwsh', session, async () => { nextCalls++; return 'must-not-run'; }),
                error => {
                    assert.equal(error.message, gate);
                    return true;
                },
            );
            assert.equal(nextCalls, 0);
        }
        assert.deepEqual(expensiveSnapshot(h), beforeHeavy, 'gated calls never resolve/fs/run again');

        let allowedNext = 0;
        h.emitMode(session, 'read-only');
        assert.equal(await h.invokeTool('pwsh', session, async () => { allowedNext++; return 'read-only-ok'; }), 'read-only-ok');
        assert.equal(allowedNext, 1);
        assert.equal(calls, 2);
        assert.equal(h.counts.resolve, 1);
        h.emitMode(session, 'danger-full-access');
        assert.equal(await h.invokeTool('run_code', session, async () => { allowedNext++; return 'danger-ok'; }), 'danger-ok');
        assert.equal(allowedNext, 2);
        assert.equal(calls, 2);
        assert.equal(h.counts.resolve, 1);

        h.emitMode(session, 'workspace-write');
        await assert.rejects(
            h.invokeTool('bash', session, async () => 'must-not-run'),
            error => {
                assert.equal(error.message, gate);
                return true;
            },
        );
        assert.equal(calls, 2, 'failed target is terminal for the same root; no retry on mode or tool calls');
        assert.equal(h.runCalls.length, 2);
        assert.equal(h.counts.resolve, 1);
    } finally {
        await h.cleanup();
    }
});

test('mount E: first attempt fails, immediate second succeeds, target stays ready and permission flips never retry', { skip: process.platform !== 'win32' }, async (t) => {
    const dir = makeTempRoot(t);
    let calls = 0;
    const h = createMountHarness({
        run: async () => {
            calls++;
            if (calls === 1)
                throw new Error('transient first failure');
        },
    });
    try {
        const session = { workspaceRoot: dir };
        await h.agentCreated(session);
        assert.equal(calls, 2);
        assert.equal(h.counts.resolve, 1);
        const before = heavySnapshot(h);
        h.emitMode(session, 'read-only');
        h.emitMode(session, 'workspace-write');
        await flush();
        assert.deepEqual(heavySnapshot(h), before);
        assert.equal(await h.invokeTool('pwsh', session, async () => 'ready-after-retry'), 'ready-after-retry');
        assert.deepEqual(heavySnapshot(h), before);
        assert.equal(calls, 2);
    } finally {
        await h.cleanup();
    }
});

test('mount E2: a captured policy is reused for attempt 2 even when the session mode switches to read-only before retry', { skip: process.platform !== 'win32' }, async (t) => {
    const dir = makeTempRoot(t);
    const gate = deferred();
    let calls = 0;
    const h = createMountHarness({
        run: async () => {
            calls++;
            return calls === 1 ? gate.promise : undefined;
        },
    });
    try {
        const session = { workspaceRoot: dir };
        let createdDone = false;
        const created = h.agentCreated(session).then(() => { createdDone = true; });
        await waitFor(() => calls === 1, 'first attempt started');
        h.emitMode(session, 'read-only');
        gate.reject(new Error('first attempt failed after switching away'));
        await created;
        assert.equal(createdDone, true);
        assert.equal(calls, 2, 'captured workspace-write policy is still prepared on retry');
        assert.equal(h.runCalls.length, 2);
        assert.equal(h.counts.resolve, 1, 'retry did not re-resolve against read-only mode');

        const before = heavySnapshot(h);
        assert.equal(await h.invokeTool('pwsh', session, async () => 'worked-despite-mode-switch'), 'worked-despite-mode-switch');
        assert.deepEqual(heavySnapshot(h), before, 'ready target ignores current read-only override until root/mode trigger rules say otherwise');
    } finally {
        gate.resolve();
        await h.cleanup();
    }
});

test('mount E3: invalid or missing root after a successful resolve retries the captured policy and gates without resolving twice', { skip: process.platform !== 'win32' }, async (t) => {
    const h = createMountHarness();
    try {
        const session = { workspaceRoot: 'ignored-by-fixture' };
        h.resolveImpl = () => ({ mode: 'workspace-write', workspaceRoot: 'relative-invalid-root' });
        await assert.doesNotReject(h.agentCreated(session));
        assert.equal(h.counts.resolve, 1, 'invalid-root attempt 2 must reuse the captured policy');
        assert.equal(h.runCalls.length, 0);
        assert.equal(h.fsCounts.realpath + h.fsCounts.lstat + h.fsCounts.readdir, 0);

        let nextCalls = 0;
        await assert.rejects(
            h.invokeTool('pwsh', session, async () => { nextCalls++; return 'must-not-run'; }),
            error => {
                assert.equal(error.message, `${GATE_PREFIX}Invalid authoritative workspace root`);
                return true;
            },
        );
        assert.equal(nextCalls, 0);
        assert.equal(h.counts.resolve, 1);
        assert.equal(h.runCalls.length, 0);
    } finally {
        await h.cleanup();
    }
});

test('mount E4: resolve failure retry re-resolves; if mode became non-ws it must not call prepareWorkspace or mark ready', { skip: process.platform !== 'win32' }, async (t) => {
    let resolveCalls = 0;
    let runs = 0;
    const h = createMountHarness({ run: async () => { runs++; } });
    try {
        const session = { workspaceRoot: 'irrelevant-root' };
        h.resolveImpl = () => {
            resolveCalls++;
            h.setOverride(session, 'read-only');
            throw new Error('first resolve failed and mode moved');
        };
        await assert.doesNotReject(h.agentCreated(session));
        assert.equal(resolveCalls, 1, 'retry stops before second resolve when mode is no longer workspace-write');
        assert.equal(h.counts.resolve, 1);
        assert.equal(runs, 0);
        assert.equal(h.fsCounts.realpath + h.fsCounts.lstat + h.fsCounts.readdir, 0);

        let nextCalls = 0;
        assert.equal(await h.invokeTool('pwsh', session, async () => { nextCalls++; return 'read-only-next'; }), 'read-only-next');
        assert.equal(nextCalls, 1);

        h.emitMode(session, 'workspace-write');
        await assert.rejects(
            h.invokeTool('bash', session, async () => { nextCalls++; return 'must-not-run'; }),
            error => {
                assert.equal(error.message, `${GATE_PREFIX}AUTO-ACL retry cannot prepare because the current sandbox mode is read-only, not workspace-write.`);
                return true;
            },
        );
        assert.equal(nextCalls, 1);
        assert.equal(runs, 0);
        assert.equal(h.counts.resolve, 1);
    } finally {
        await h.cleanup();
    }
});

test('mount E5: failed initial resolve is keyed by session root hint; same-root event never retries, genuinely new rootB succeeds', { skip: process.platform !== 'win32' }, async (t) => {
    const base = makeTempRoot(t);
    const rootA = path.join(base, 'root-a');
    const rootB = path.join(base, 'root-b');
    fs.mkdirSync(rootA);
    fs.mkdirSync(rootB);
    const realB = fs.realpathSync.native(rootB);
    let failA = true;
    let aResolveCalls = 0;
    const h = createMountHarness({ run: async root => { assert.equal(root, realB); } });
    h.resolveImpl = request => {
        const session = request.session;
        if (session.workspaceRoot === rootA && failA) {
            aResolveCalls++;
            throw new Error(`rootA resolve failure ${aResolveCalls}`);
        }
        return { mode: 'workspace-write', workspaceRoot: session.workspaceRoot };
    };
    try {
        const session = { workspaceRoot: rootA };
        await assert.doesNotReject(h.agentCreated(session));
        assert.equal(aResolveCalls, 2);
        assert.equal(h.counts.resolve, 2);
        assert.deepEqual(h.runCalls, []);
        let nextCalls = 0;
        await assert.rejects(
            h.invokeTool('pwsh', session, async () => { nextCalls++; return 'no'; }),
            error => {
                assert.equal(error.message, `${GATE_PREFIX}rootA resolve failure 2`);
                return true;
            },
        );

        h.emitRootChange(session, rootA);
        await flush();
        assert.equal(aResolveCalls, 2, 'same-root event reuses cached failed target without resolve or retry');
        assert.equal(h.counts.resolve, 2);
        assert.equal(h.runCalls.length, 0);
        await assert.rejects(
            h.invokeTool('run_code', session, async () => { nextCalls++; return 'no'; }),
            error => {
                assert.equal(error.message, `${GATE_PREFIX}rootA resolve failure 2`);
                return true;
            },
        );

        failA = false;
        h.emitRootChange(session, rootB);
        assert.equal(await h.invokeTool('bash', session, async () => { nextCalls++; return 'rootB-new'; }), 'rootB-new');
        assert.equal(nextCalls, 1);
        assert.equal(h.counts.resolve, 3);
        assert.deepEqual(h.runCalls, [realB]);

        h.emitRootChange(session, rootA);
        await flush();
        assert.equal(aResolveCalls, 2, 'failed rootA stays cached even after resolve would succeed');
        assert.equal(h.counts.resolve, 3);
        assert.equal(h.runCalls.length, 1);
        await assert.rejects(h.invokeTool('pwsh', session, async () => { nextCalls++; return 'no'; }));
        assert.equal(nextCalls, 1);
    } finally {
        await h.cleanup();
    }
});

test('mount B1a: a hint different from resolved authority A is never cached as an alias; A ready then H independently resolves/prepares; hint equal to authoritative A reuses directly', { skip: process.platform !== 'win32' }, async (t) => {
    const base = makeTempRoot(t);
    const rootA = path.join(base, 'authority-a');
    const hintH = path.join(base, 'hint-h');
    fs.mkdirSync(rootA);
    fs.mkdirSync(hintH);
    const [realA, realH] = [rootA, hintH].map(root => fs.realpathSync.native(root));
    let initial = true;
    const h = createMountHarness({ run: async () => {} });
    h.resolveImpl = request => {
        const cwd = request.session.workspaceRoot;
        if (cwd === hintH && initial) {
            initial = false;
            return { mode: 'workspace-write', workspaceRoot: rootA };
        }
        return { mode: 'workspace-write', workspaceRoot: cwd };
    };
    try {
        const session = { workspaceRoot: hintH };
        await h.agentCreated(session);
        assert.deepEqual(h.runCalls, [realA]);
        assert.equal(h.counts.resolve, 1);

        // This is the allowed hint===authoritative-key branch, not an alias lookup.
        h.emitRootChange(session, rootA);
        await flush();
        assert.equal(h.counts.resolve, 1, 'hint equal to authoritative key reuses without resolve');
        assert.deepEqual(h.runCalls, [realA]);
        assert.equal(await h.invokeTool('pwsh', session, async () => 'A-authoritative-hint'), 'A-authoritative-hint');

        h.emitRootChange(session, hintH);
        assert.equal(await h.invokeTool('run_code', session, async () => 'H-independent'), 'H-independent');
        assert.equal(h.counts.resolve, 2, 'H must resolve independently instead of reusing A by old hint alias');
        assert.deepEqual(h.runCalls, [realA, realH], 'H must prepare independently instead of reusing A target');

        h.emitRootChange(session, hintH);
        await flush();
        assert.equal(h.counts.resolve, 2, 'once H itself is authoritative its exact hint may direct-reuse H');
        assert.deepEqual(h.runCalls, [realA, realH]);
        h.emitRootChange(session, rootA);
        await flush();
        assert.equal(h.counts.resolve, 2);
        assert.deepEqual(h.runCalls, [realA, realH]);
        assert.equal(await h.invokeTool('bash', session, async () => 'A-still-ready'), 'A-still-ready');
    } finally {
        await h.cleanup();
    }
});

test('mount B1b: resolved authority A failed under hint H never gates H; H resolves/prepares independently while returning to authoritative A keeps its original gate', { skip: process.platform !== 'win32' }, async (t) => {
    const base = makeTempRoot(t);
    const rootA = path.join(base, 'failed-authority-a');
    const hintH = path.join(base, 'fresh-h');
    fs.mkdirSync(rootA);
    fs.mkdirSync(hintH);
    const [realA, realH] = [rootA, hintH].map(root => fs.realpathSync.native(root));
    let initial = true;
    let aAttempts = 0;
    const h = createMountHarness({
        run: async root => {
            if (root === realA) {
                aAttempts++;
                throw new Error(`A original failure ${aAttempts}`);
            }
            assert.equal(root, realH);
        },
    });
    h.resolveImpl = request => {
        const cwd = request.session.workspaceRoot;
        if (cwd === hintH && initial) {
            initial = false;
            return { mode: 'workspace-write', workspaceRoot: rootA };
        }
        return { mode: 'workspace-write', workspaceRoot: cwd };
    };
    try {
        const session = { workspaceRoot: hintH };
        await assert.doesNotReject(h.agentCreated(session));
        assert.equal(aAttempts, 2);
        assert.deepEqual(h.runCalls, [realA, realA]);
        assert.equal(h.counts.resolve, 1);

        h.emitRootChange(session, hintH);
        assert.equal(await h.invokeTool('pwsh', session, async () => 'H-ready'), 'H-ready');
        assert.deepEqual(h.runCalls, [realA, realA, realH]);
        assert.equal(h.counts.resolve, 2);

        h.emitRootChange(session, rootA);
        await assert.rejects(
            h.invokeTool('run_code', session, async () => 'must-not-run'),
            error => {
                assert.equal(error.message, `${GATE_PREFIX}A original failure 2`);
                return true;
            },
        );
        assert.equal(h.counts.resolve, 2, 'returning to authoritative failed A direct-reuses A without resolve or retry');
        assert.deepEqual(h.runCalls, [realA, realA, realH]);
    } finally {
        await h.cleanup();
    }
});

test('mount B1c: while authority A is still preparing under hint H, root H independently resolves and prepares without waiting for A', { skip: process.platform !== 'win32' }, async (t) => {
    const base = makeTempRoot(t);
    const rootA = path.join(base, 'pending-authority-a');
    const hintH = path.join(base, 'pending-h');
    fs.mkdirSync(rootA);
    fs.mkdirSync(hintH);
    const [realA, realH] = [rootA, hintH].map(root => fs.realpathSync.native(root));
    const gateA = deferred();
    let initial = true;
    const h = createMountHarness({
        run: async root => {
            if (root === realA)
                return gateA.promise;
            assert.equal(root, realH);
        },
    });
    h.resolveImpl = request => {
        const cwd = request.session.workspaceRoot;
        if (cwd === hintH && initial) {
            initial = false;
            return { mode: 'workspace-write', workspaceRoot: rootA };
        }
        return { mode: 'workspace-write', workspaceRoot: cwd };
    };
    try {
        const session = { workspaceRoot: hintH };
        let createdDone = false;
        const created = h.agentCreated(session).then(() => { createdDone = true; });
        await waitFor(() => h.runCalls.length === 1, 'A preparing');
        assert.equal(createdDone, false);
        assert.equal(h.counts.resolve, 1);

        h.emitRootChange(session, hintH);
        await waitFor(() => h.runCalls.length === 2, 'H independent run while A still pending');
        assert.deepEqual(h.runCalls, [realA, realH]);
        assert.equal(createdDone, false, 'A creation is still waiting on its own attempt');
        assert.equal(await h.invokeTool('run_code', session, async () => 'H-ready-while-A-pending'), 'H-ready-while-A-pending');
        assert.equal(h.counts.resolve, 2);

        gateA.resolve();
        await created;
        assert.equal(createdDone, true);
        assert.deepEqual(h.runCalls, [realA, realH]);
        assert.equal(await h.invokeTool('pwsh', session, async () => 'H-still-current'), 'H-still-current');
    } finally {
        gateA.resolve();
        await h.cleanup();
    }
});

test('mount B1d: non-ws root change to hint H only invalidates; later mode->ws resolves H anew instead of reusing old authority A', { skip: process.platform !== 'win32' }, async (t) => {
    const base = makeTempRoot(t);
    const rootA = path.join(base, 'ready-authority-a');
    const hintH = path.join(base, 'nonws-hint-h');
    fs.mkdirSync(rootA);
    fs.mkdirSync(hintH);
    const [realA, realH] = [rootA, hintH].map(root => fs.realpathSync.native(root));
    let initial = true;
    const h = createMountHarness({ run: async () => {} });
    h.resolveImpl = request => {
        const cwd = request.session.workspaceRoot;
        if (cwd === hintH && initial) {
            initial = false;
            return { mode: 'workspace-write', workspaceRoot: rootA };
        }
        return { mode: 'workspace-write', workspaceRoot: cwd };
    };
    try {
        const session = { workspaceRoot: hintH };
        await h.agentCreated(session);
        assert.deepEqual(h.runCalls, [realA]);
        assert.equal(h.counts.resolve, 1);

        h.emitMode(session, 'read-only');
        h.emitRootChange(session, hintH);
        await flush();
        assert.deepEqual(h.runCalls, [realA], 'root change while non-ws must not prepare or reuse A as H');
        assert.equal(h.counts.resolve, 1);
        assert.equal(await h.invokeTool('pwsh', session, async () => 'nonws-next'), 'nonws-next');
        assert.equal(h.counts.resolve, 1);
        assert.deepEqual(h.runCalls, [realA]);

        h.emitMode(session, 'workspace-write');
        assert.equal(await h.invokeTool('bash', session, async () => 'H-after-mode-ws'), 'H-after-mode-ws');
        assert.equal(h.counts.resolve, 2, 'mode->ws re-resolved H authority instead of using stale old alias');
        assert.deepEqual(h.runCalls, [realA, realH]);
    } finally {
        await h.cleanup();
    }
});

test('mount B2a: provisional retry resolving to existing authoritative A merges into ready, failed, or preparing A without another prepare and propagates its exact result', { skip: process.platform !== 'win32' }, async (t) => {
    const base = makeTempRoot(t);
    for (const existingState of ['ready', 'failed', 'preparing']) {
        const rootA = path.join(base, `authority-${existingState}`);
        const hintB = path.join(base, `hint-${existingState}`);
        fs.mkdirSync(rootA);
        fs.mkdirSync(hintB);
        const realA = fs.realpathSync.native(rootA);
        const gateA = deferred();
        let aAttempts = 0;
        let bResolves = 0;
        const h = createMountHarness({
            run: async root => {
                assert.equal(root, realA, `${existingState}: existing A is the only prepare target`);
                if (existingState === 'ready')
                    return undefined;
                if (existingState === 'failed') {
                    aAttempts++;
                    throw new Error(`A original failure ${aAttempts}`);
                }
                return gateA.promise;
            },
        });
        h.resolveImpl = request => {
            const cwd = request.session.workspaceRoot;
            if (cwd === rootA)
                return { mode: 'workspace-write', workspaceRoot: rootA };
            if (cwd === hintB) {
                bResolves++;
                if (bResolves === 1)
                    throw new Error('B first resolve failed');
                return { mode: 'workspace-write', workspaceRoot: rootA };
            }
            throw new Error(`unexpected resolve cwd ${cwd}`);
        };
        try {
            const session = { workspaceRoot: rootA };
            let initialDone = false;
            const initial = h.agentCreated(session).then(() => { initialDone = true; });
            if (existingState === 'preparing') {
                await waitFor(() => h.runCalls.length === 1, `${existingState}: initial prepare started`);
                assert.equal(initialDone, false);
            } else {
                await initial;
                assert.equal(initialDone, true);
            }
            const runsBefore = h.runCalls.length;
            assert.equal(runsBefore, existingState === 'failed' ? 2 : 1);

            h.emitMode(session, 'read-only');
            h.emitRootChange(session, hintB);
            await flush();
            assert.equal(h.runCalls.length, runsBefore, `${existingState}: non-ws invalidation performs no work`);
            // Simulate a local ws tool reaching the deferred state without another mode event,
            // so this tool itself waits on the provisional retry Promise.
            h.setOverride(session, 'workspace-write');
            let nextCalls = 0;
            const next = async () => {
                nextCalls++;
                return `next-${existingState}`;
            };
            const outcomePromise = h.invokeTool('pwsh', session, next).then(
                value => ({ ok: true, value }),
                error => ({ ok: false, error }),
            );
            await flush();
            assert.equal(bResolves, 2, `${existingState}: provisional first failure retried resolve once`);
            assert.equal(h.counts.resolve, 3, `${existingState}: A resolve + two B resolve calls only`);
            assert.equal(h.runCalls.length, runsBefore, `${existingState}: hitting existing A must not call prepareWorkspace again`);
            assert.equal(initialDone, existingState !== 'preparing');

            if (existingState === 'ready') {
                const outcome = await outcomePromise;
                assert.deepEqual(outcome, { ok: true, value: 'next-ready' });
                assert.equal(nextCalls, 1);
                assert.equal(await h.invokeTool('bash', session, next), 'next-ready');
                assert.equal(nextCalls, 2, 'active now points at existing ready A');
            } else if (existingState === 'failed') {
                const outcome = await outcomePromise;
                assert.equal(outcome.ok, false);
                assert.equal(outcome.error.message, `${GATE_PREFIX}A original failure 2`, 'must propagate existing A last error, not provisional B resolve error');
                assert.equal(nextCalls, 0);
                await assert.rejects(h.invokeTool('run_code', session, next), error => {
                    assert.equal(error.message, `${GATE_PREFIX}A original failure 2`);
                    return true;
                });
                assert.equal(nextCalls, 0, 'active now points at existing failed A');
            } else {
                assert.equal(nextCalls, 0, 'waiter on provisional.promise must remain pending with preparing existing A');
                gateA.resolve();
                await initial;
                const outcome = await outcomePromise;
                assert.equal(initialDone, true);
                assert.equal(outcome.ok, true);
                assert.equal(outcome.value, 'next-preparing');
                assert.equal(nextCalls, 1);
                assert.equal(await h.invokeTool('bash', session, next), 'next-preparing');
                assert.equal(nextCalls, 2, 'active now points at existing A which became ready');
            }
            assert.equal(h.runCalls.length, runsBefore, `${existingState}: second tool call also performs no prepare`);
            assert.equal(h.counts.resolve, 3, `${existingState}: settled retry performs no further resolve`);
            assert.equal(aAttempts, existingState === 'failed' ? 2 : 0);
        } finally {
            gateA.resolve();
            await h.cleanup();
        }
    }
});

test('mount B2b: new root C arriving while provisional retry awaits existing preparing A keeps C active and all three targets settle without cross-overwrite', { skip: process.platform !== 'win32' }, async (t) => {
    const base = makeTempRoot(t);
    const rootA = path.join(base, 'authority-a');
    const hintB = path.join(base, 'hint-b');
    const rootC = path.join(base, 'root-c');
    fs.mkdirSync(rootA);
    fs.mkdirSync(hintB);
    fs.mkdirSync(rootC);
    const [realA, realC] = [rootA, rootC].map(root => fs.realpathSync.native(root));
    const gateA = deferred();
    const gateC = deferred();
    let bResolves = 0;
    const h = createMountHarness({
        run: async root => {
            if (root === realA)
                return gateA.promise;
            if (root === realC)
                return gateC.promise;
            throw new Error(`unexpected prepare root ${root}`);
        },
    });
    h.resolveImpl = request => {
        const cwd = request.session.workspaceRoot;
        if (cwd === rootA)
            return { mode: 'workspace-write', workspaceRoot: rootA };
        if (cwd === hintB) {
            bResolves++;
            if (bResolves === 1)
                throw new Error('B first resolve failed');
            return { mode: 'workspace-write', workspaceRoot: rootA };
        }
        if (cwd === rootC)
            return { mode: 'workspace-write', workspaceRoot: rootC };
        throw new Error(`unexpected resolve cwd ${cwd}`);
    };
    try {
        const session = { workspaceRoot: rootA };
        let initialDone = false;
        const initial = h.agentCreated(session).then(() => { initialDone = true; });
        await waitFor(() => h.runCalls.length === 1, 'A preparing');

        h.emitMode(session, 'read-only');
        h.emitRootChange(session, hintB);
        h.setOverride(session, 'workspace-write');
        let nextB = 0;
        let nextC = 0;
        const toolB = h.invokeTool('pwsh', session, async () => {
            nextB++;
            return 'B-merged';
        });
        await waitFor(() => bResolves === 2, 'provisional retry returned existing A');
        await flush();
        assert.equal(h.runCalls.length, 1, 'provisional merge awaits existing A without another prepare');
        assert.equal(nextB, 0);

        h.emitRootChange(session, rootC);
        await waitFor(() => h.runCalls.length === 2, 'new root C started its own prepare');
        assert.deepEqual(h.runCalls, [realA, realC]);
        assert.equal(h.counts.resolve, 4, 'A first resolve + B two retries + C first resolve');
        const toolC = h.invokeTool('bash', session, async () => {
            nextC++;
            return 'C-final';
        });
        await flush();
        assert.equal(nextC, 0);
        assert.equal(nextB, 0);

        gateA.resolve();
        await flush();
        assert.equal(initialDone, false, 'agent/created waiting through A must also follow active C');
        assert.equal(nextB, 0, 'waiter that observed A preparing must follow active C instead of settling with old A ready');
        assert.equal(nextC, 0, 'old chain finishing must not overwrite C active with ready A');
        assert.equal(h.runCalls.length, 2);

        gateC.resolve();
        await initial;
        assert.equal(initialDone, true, 'agent/created settles only after current active C is ready');
        assert.equal(await toolC, 'C-final');
        assert.equal(await toolB, 'B-merged');
        assert.equal(nextC, 1);
        assert.equal(nextB, 1, 'both tool waiters proceed only after current active C is ready');
        assert.deepEqual(h.runCalls, [realA, realC]);
        assert.equal(h.counts.resolve, 4);
    } finally {
        gateA.resolve();
        gateC.resolve();
        await h.cleanup();
    }
});

test('mount B1e: provisional resolve failure retried to authority A under a different hint H is promoted to targets[A] and H is cleared, so later H resolves independently', { skip: process.platform !== 'win32' }, async (t) => {
    const base = makeTempRoot(t);
    const rootA = path.join(base, 'promoted-authority-a');
    const hintH = path.join(base, 'promotion-hint-h');
    fs.mkdirSync(rootA);
    fs.mkdirSync(hintH);
    const [realA, realH] = [rootA, hintH].map(root => fs.realpathSync.native(root));
    let hintResolveAttempts = 0;
    const h = createMountHarness({ run: async () => {} });
    h.resolveImpl = request => {
        const cwd = request.session.workspaceRoot;
        if (cwd === hintH) {
            hintResolveAttempts++;
            if (hintResolveAttempts === 1)
                throw new Error('H first resolve failed');
            if (hintResolveAttempts === 2)
                return { mode: 'workspace-write', workspaceRoot: rootA };
            return { mode: 'workspace-write', workspaceRoot: hintH };
        }
        if (cwd === rootA)
            return { mode: 'workspace-write', workspaceRoot: rootA };
        throw new Error(`unexpected resolve cwd ${cwd}`);
    };
    try {
        const session = { workspaceRoot: hintH };
        await h.agentCreated(session);
        assert.equal(hintResolveAttempts, 2);
        assert.equal(h.counts.resolve, 2);
        assert.deepEqual(h.runCalls, [realA], 'second attempt after resolve failure prepares the authoritative A once');
        assert.equal(await h.invokeTool('pwsh', session, async () => 'A-promoted-ready'), 'A-promoted-ready');

        h.emitRootChange(session, hintH);
        assert.equal(await h.invokeTool('run_code', session, async () => 'H-fresh'), 'H-fresh');
        assert.equal(hintResolveAttempts, 3, 'cleared provisional hint must resolve H again rather than direct-hit promoted A');
        assert.equal(h.counts.resolve, 3);
        assert.deepEqual(h.runCalls, [realA, realH]);

        h.emitRootChange(session, rootA);
        await flush();
        assert.equal(h.counts.resolve, 3, 'promoted target is still cached under its authoritative key A');
        assert.deepEqual(h.runCalls, [realA, realH]);
        assert.equal(await h.invokeTool('bash', session, async () => 'A-cached-authority'), 'A-cached-authority');
    } finally {
        await h.cleanup();
    }
});

test('mount B2c: promoted provisional target finishing after new root C becomes active only completes itself/cache and never overwrites C', { skip: process.platform !== 'win32' }, async (t) => {
    const base = makeTempRoot(t);
    const rootA = path.join(base, 'promoted-a');
    const hintB = path.join(base, 'initial-hint-b');
    const rootC = path.join(base, 'new-root-c');
    fs.mkdirSync(rootA);
    fs.mkdirSync(hintB);
    fs.mkdirSync(rootC);
    const [realA, realC] = [rootA, rootC].map(root => fs.realpathSync.native(root));
    const gateA = deferred();
    const gateC = deferred();
    let bResolves = 0;
    const h = createMountHarness({
        run: async root => {
            if (root === realA)
                return gateA.promise;
            if (root === realC)
                return gateC.promise;
            throw new Error(`unexpected prepare root ${root}`);
        },
    });
    h.resolveImpl = request => {
        const cwd = request.session.workspaceRoot;
        if (cwd === hintB) {
            bResolves++;
            if (bResolves === 1)
                throw new Error('B first resolve failed');
            return { mode: 'workspace-write', workspaceRoot: rootA };
        }
        if (cwd === rootC)
            return { mode: 'workspace-write', workspaceRoot: rootC };
        if (cwd === rootA)
            return { mode: 'workspace-write', workspaceRoot: rootA };
        throw new Error(`unexpected resolve cwd ${cwd}`);
    };
    try {
        const session = { workspaceRoot: hintB };
        let initialDone = false;
        const initial = h.agentCreated(session).then(() => { initialDone = true; });
        await waitFor(() => h.runCalls.length === 1, 'promoted A preparing');
        assert.equal(bResolves, 2);
        assert.equal(h.counts.resolve, 2);
        assert.equal(initialDone, false);

        h.emitRootChange(session, rootC);
        await waitFor(() => h.runCalls.length === 2, 'root C independent prepare');
        assert.deepEqual(h.runCalls, [realA, realC]);
        assert.equal(h.counts.resolve, 3);
        let nextC = 0;
        const toolC = h.invokeTool('bash', session, async () => {
            nextC++;
            return 'C-final';
        });
        await flush();
        assert.equal(nextC, 0);

        gateA.resolve();
        await flush();
        assert.equal(initialDone, false, 'agent/created from old A follows active C');
        assert.equal(nextC, 0, 'old A completion must not replace pending active C');
        assert.equal(h.runCalls.length, 2);

        gateC.resolve();
        assert.equal(await toolC, 'C-final');
        await initial;
        assert.equal(initialDone, true, 'agent/created settles when active C is ready');
        assert.equal(nextC, 1);
        h.emitRootChange(session, rootA);
        await flush();
        assert.equal(h.counts.resolve, 3, 'old promoted target remains cached under authoritative A only');
        assert.deepEqual(h.runCalls, [realA, realC]);
        assert.equal(await h.invokeTool('pwsh', session, async () => 'A-cached-ready'), 'A-cached-ready');
    } finally {
        gateA.resolve();
        gateC.resolve();
        await h.cleanup();
    }
});

test('mount B2d: new root C activated reentrantly during provisional second resolve stays active; old retry merges existing ready A without touching C or cwd hint', { skip: process.platform !== 'win32' }, async (t) => {
    const base = makeTempRoot(t);
    const rootA = path.join(base, 'authority-a');
    const hintB = path.join(base, 'hint-b');
    const rootC = path.join(base, 'reentrant-c');
    fs.mkdirSync(rootA);
    fs.mkdirSync(hintB);
    fs.mkdirSync(rootC);
    const [realA, realC] = [rootA, rootC].map(root => fs.realpathSync.native(root));
    const gateC = deferred();
    let bResolves = 0;
    const h = createMountHarness({
        run: async root => {
            if (root === realA)
                return undefined;
            if (root === realC)
                return gateC.promise;
            throw new Error(`unexpected prepare root ${root}`);
        },
    });
    const session = { workspaceRoot: rootA };
    h.resolveImpl = request => {
        const cwd = request.session.workspaceRoot;
        if (cwd === rootA)
            return { mode: 'workspace-write', workspaceRoot: rootA };
        if (cwd === hintB) {
            bResolves++;
            if (bResolves === 1)
                throw new Error('B first resolve failed');
            h.emitRootChange(session, rootC);
            return { mode: 'workspace-write', workspaceRoot: rootA };
        }
        if (cwd === rootC)
            return { mode: 'workspace-write', workspaceRoot: rootC };
        throw new Error(`unexpected resolve cwd ${cwd}`);
    };
    try {
        await h.agentCreated(session);
        assert.deepEqual(h.runCalls, [realA]);
        assert.equal(h.counts.resolve, 1);

        h.emitMode(session, 'read-only');
        h.emitRootChange(session, hintB);
        h.setOverride(session, 'workspace-write');
        let nextB = 0;
        const toolB = h.invokeTool('pwsh', session, async () => {
            nextB++;
            return 'B-merged-while-C-active';
        });
        await waitFor(() => bResolves === 2, 'provisional retry reentered C and merged A');
        await flush();
        assert.equal(nextB, 0, 'provisional caller follows newly active pending C instead of settling from old A');
        assert.equal(h.counts.resolve, 4, 'A initial + B first failure + nested C + B second returning A');
        assert.equal(h.runCalls.length, 2, 'C started one prepare; merged A performs none');

        let nextC = 0;
        const toolC = h.invokeTool('bash', session, async () => {
            nextC++;
            return 'C-still-active';
        });
        await flush();
        assert.equal(nextC, 0, 'active remains pending C; old retry did not restore ready A or old cwd hint');
        gateC.resolve();
        assert.equal(await toolC, 'C-still-active');
        assert.equal(await toolB, 'B-merged-while-C-active');
        assert.equal(nextC, 1);
        assert.equal(nextB, 1);
        assert.deepEqual(h.runCalls, [realA, realC]);
        assert.equal(h.counts.resolve, 4);
    } finally {
        gateC.resolve();
        await h.cleanup();
    }
});

test('mount B1f-1: first resolve reenters C then returns new authority A; tool follows C while background A succeeds and is cached; old hint H remains independent', { skip: process.platform !== 'win32' }, async (t) => {
    const base = makeTempRoot(t);
    const rootH = path.join(base, 'outer-hint-h');
    const rootA = path.join(base, 'authority-a');
    const rootC = path.join(base, 'reentrant-c');
    for (const dir of [rootH, rootA, rootC])
        fs.mkdirSync(dir);
    const [realA, realH, realC] = [rootA, rootH, rootC].map(root => fs.realpathSync.native(root));
    const gateA = deferred();
    const gateC = deferred();
    let runsA = 0;
    let runsC = 0;
    let runsH = 0;
    let hResolves = 0;
    const h = createMountHarness({
        run: async root => {
            if (root === realA) {
                runsA++;
                return gateA.promise;
            }
            if (root === realC) {
                runsC++;
                return gateC.promise;
            }
            if (root === realH) {
                runsH++;
                return undefined;
            }
            throw new Error(`unexpected prepare root ${root}`);
        },
    });
    h.resolveImpl = request => {
        const cwd = request.session.workspaceRoot;
        if (cwd === rootH) {
            hResolves++;
            if (hResolves === 1) {
                h.emitRootChange(session, rootC);
                return { mode: 'workspace-write', workspaceRoot: rootA };
            }
            return { mode: 'workspace-write', workspaceRoot: rootH };
        }
        if (cwd === rootA || cwd === rootC)
            return { mode: 'workspace-write', workspaceRoot: cwd };
        throw new Error(`unexpected resolve cwd ${cwd}`);
    };
    const session = { workspaceRoot: rootH };
    try {
        let nextCalls = 0;
        let settled = false;
        const tool = h.invokeTool('pwsh', session, async () => {
            nextCalls++;
            return 'only-after-C';
        }).then(value => {
            settled = true;
            return value;
        });
        await waitFor(() => runsA === 1 && runsC === 1 && hResolves === 1, 'outer A and nested C started');
        await flush();
        assert.equal(settled, false, 'tool must wait for reentrant active C, not outer A');
        assert.equal(nextCalls, 0);
        assert.equal(h.counts.resolve, 2, 'outer first resolve + nested C resolve only');

        gateA.resolve();
        await flush();
        await flush();
        assert.equal(runsA, 1);
        assert.equal(settled, false, 'background A becoming ready must not release tool while C pending');
        assert.equal(nextCalls, 0);

        gateC.resolve();
        assert.equal(await tool, 'only-after-C');
        assert.equal(settled, true);
        assert.equal(nextCalls, 1);
        await flush();
        assert.equal(runsA, 1);
        assert.equal(runsC, 1);
        assert.equal(h.counts.resolve, 2);

        h.emitRootChange(session, rootA);
        let nextA = 0;
        assert.equal(await h.invokeTool('bash', session, async () => {
            nextA++;
            return 'A-cached';
        }), 'A-cached');
        assert.equal(nextA, 1);
        assert.equal(runsA, 1, 'background A is cached under authoritative A and reused without another prepare');
        assert.equal(h.counts.resolve, 2, 'hint equal to authoritative A reuses directly');

        h.emitRootChange(session, rootH);
        assert.equal(await h.invokeTool('run_code', session, async () => 'H-fresh'), 'H-fresh');
        assert.equal(hResolves, 2, 'outer non-authoritative hint H was never stored as an alias of A');
        assert.equal(runsH, 1);
        assert.equal(h.counts.resolve, 3);
        assert.equal(runsA, 1);
        assert.equal(runsC, 1);

        h.emitRootChange(session, rootC);
        assert.equal(await h.invokeTool('pwsh', session, async () => 'C-cached'), 'C-cached');
        assert.equal(runsC, 1);
        assert.equal(h.counts.resolve, 3);
    } finally {
        gateA.resolve();
        gateC.resolve();
        await h.cleanup();
    }
});

test('mount B1f-2: first resolve reenters C then hits existing ready A; C failure gates tool with C original error even though A is ready; A remains reusable afterwards', { skip: process.platform !== 'win32' }, async (t) => {
    const base = makeTempRoot(t);
    const rootA = path.join(base, 'existing-ready-a');
    const rootH = path.join(base, 'outer-hint-h');
    const rootC = path.join(base, 'reentrant-c');
    for (const dir of [rootA, rootH, rootC])
        fs.mkdirSync(dir);
    const [realA, realC] = [rootA, rootC].map(root => fs.realpathSync.native(root));
    let runsA = 0;
    let cAttempts = 0;
    let outerFired = false;
    const h = createMountHarness({
        run: async root => {
            if (root === realA) {
                runsA++;
                return undefined;
            }
            if (root === realC) {
                cAttempts++;
                throw new Error(`C original failure ${cAttempts}`);
            }
            throw new Error(`unexpected prepare root ${root}`);
        },
    });
    const session = { workspaceRoot: rootA };
    h.resolveImpl = request => {
        const cwd = request.session.workspaceRoot;
        if (cwd === rootH && !outerFired) {
            outerFired = true;
            h.emitRootChange(session, rootC);
            return { mode: 'workspace-write', workspaceRoot: rootA };
        }
        if (cwd === rootA || cwd === rootH || cwd === rootC)
            return { mode: 'workspace-write', workspaceRoot: cwd };
        throw new Error(`unexpected resolve cwd ${cwd}`);
    };
    try {
        await h.agentCreated(session);
        assert.equal(runsA, 1);
        assert.equal(h.counts.resolve, 1);

        h.emitMode(session, 'read-only');
        h.emitRootChange(session, rootH);
        h.setOverride(session, 'workspace-write');
        let nextCalls = 0;
        await assert.rejects(
            h.invokeTool('pwsh', session, async () => {
                nextCalls++;
                return 'must-not-run';
            }),
            error => {
                assert.equal(error.message, `${GATE_PREFIX}C original failure 2`);
                return true;
            },
        );
        assert.equal(nextCalls, 0);
        assert.equal(outerFired, true);
        assert.equal(runsA, 1, 'existing ready A must not be prepared again by the reentrant outer resolve');
        assert.equal(cAttempts, 2, 'reentrant C uses exactly its own two attempts');
        assert.equal(h.counts.resolve, 3, 'initial A + outer H resolve + nested C resolve');

        h.emitRootChange(session, rootA);
        let nextA = 0;
        assert.equal(await h.invokeTool('bash', session, async () => {
            nextA++;
            return 'A-still-ready';
        }), 'A-still-ready');
        assert.equal(nextA, 1);
        assert.equal(h.counts.resolve, 3);
        assert.equal(runsA, 1);

        h.emitRootChange(session, rootC);
        await assert.rejects(h.invokeTool('run_code', session, async () => 'must-not-run'), error => {
            assert.equal(error.message, `${GATE_PREFIX}C original failure 2`);
            return true;
        });
        assert.equal(cAttempts, 2);
        assert.equal(h.counts.resolve, 3);
    } finally {
        await h.cleanup();
    }
});

test('mount B1f-3: first resolve reenters C then hits existing failed A; tool waits C preparing and proceeds when C ready, then authoritative A still gates with A original error', { skip: process.platform !== 'win32' }, async (t) => {
    const base = makeTempRoot(t);
    const rootA = path.join(base, 'existing-failed-a');
    const rootH = path.join(base, 'outer-hint-h');
    const rootC = path.join(base, 'reentrant-c');
    for (const dir of [rootA, rootH, rootC])
        fs.mkdirSync(dir);
    const [realA, realC] = [rootA, rootC].map(root => fs.realpathSync.native(root));
    const gateC = deferred();
    let aAttempts = 0;
    let runsC = 0;
    let outerFired = false;
    const h = createMountHarness({
        run: async root => {
            if (root === realA) {
                aAttempts++;
                throw new Error(`A original failure ${aAttempts}`);
            }
            if (root === realC) {
                runsC++;
                return gateC.promise;
            }
            throw new Error(`unexpected prepare root ${root}`);
        },
    });
    const session = { workspaceRoot: rootA };
    h.resolveImpl = request => {
        const cwd = request.session.workspaceRoot;
        if (cwd === rootH && !outerFired) {
            outerFired = true;
            h.emitRootChange(session, rootC);
            return { mode: 'workspace-write', workspaceRoot: rootA };
        }
        if (cwd === rootA || cwd === rootH || cwd === rootC)
            return { mode: 'workspace-write', workspaceRoot: cwd };
        throw new Error(`unexpected resolve cwd ${cwd}`);
    };
    try {
        await h.agentCreated(session);
        assert.equal(aAttempts, 2);
        assert.equal(runsC, 0);
        assert.equal(h.counts.resolve, 1);

        h.emitMode(session, 'read-only');
        h.emitRootChange(session, rootH);
        h.setOverride(session, 'workspace-write');
        let nextCalls = 0;
        let toolSettled = false;
        const tool = h.invokeTool('pwsh', session, async () => {
            nextCalls++;
            return 'C-ready-while-A-failed';
        }).then(value => {
            toolSettled = true;
            return value;
        });
        await waitFor(() => runsC === 1 && outerFired, 'nested C preparing');
        await flush();
        assert.equal(toolSettled, false, 'existing failed A must not steal active or short-circuit nested C');
        assert.equal(nextCalls, 0);
        assert.equal(aAttempts, 2);
        assert.equal(h.counts.resolve, 3);

        gateC.resolve();
        assert.equal(await tool, 'C-ready-while-A-failed');
        assert.equal(toolSettled, true);
        assert.equal(nextCalls, 1);
        assert.equal(aAttempts, 2);
        assert.equal(runsC, 1);
        assert.equal(h.counts.resolve, 3);

        h.emitRootChange(session, rootA);
        await assert.rejects(h.invokeTool('run_code', session, async () => 'must-not-run'), error => {
            assert.equal(error.message, `${GATE_PREFIX}A original failure 2`);
            return true;
        });
        assert.equal(aAttempts, 2, 'existing failed A is reused without retry');
        assert.equal(h.counts.resolve, 3);

        h.emitRootChange(session, rootC);
        assert.equal(await h.invokeTool('bash', session, async () => 'C-still-ready'), 'C-still-ready');
        assert.equal(runsC, 1);
    } finally {
        gateC.resolve();
        await h.cleanup();
    }
});

test('mount B1f-4: first resolve reenters C then hits existing preparing A; C ready lets tool proceed without waiting A, and A later settles/reuses without extra prepare', { skip: process.platform !== 'win32' }, async (t) => {
    const base = makeTempRoot(t);
    const rootA = path.join(base, 'existing-preparing-a');
    const rootH = path.join(base, 'outer-hint-h');
    const rootC = path.join(base, 'reentrant-c');
    for (const dir of [rootA, rootH, rootC])
        fs.mkdirSync(dir);
    const [realA, realC] = [rootA, rootC].map(root => fs.realpathSync.native(root));
    const gateA = deferred();
    let aAttempts = 0;
    let runsC = 0;
    let outerFired = false;
    const h = createMountHarness({
        run: async root => {
            if (root === realA) {
                aAttempts++;
                return gateA.promise;
            }
            if (root === realC) {
                runsC++;
                return undefined;
            }
            throw new Error(`unexpected prepare root ${root}`);
        },
    });
    const session = { workspaceRoot: rootA };
    h.resolveImpl = request => {
        const cwd = request.session.workspaceRoot;
        if (cwd === rootH && !outerFired) {
            outerFired = true;
            h.emitRootChange(session, rootC);
            return { mode: 'workspace-write', workspaceRoot: rootA };
        }
        if (cwd === rootA || cwd === rootH || cwd === rootC)
            return { mode: 'workspace-write', workspaceRoot: cwd };
        throw new Error(`unexpected resolve cwd ${cwd}`);
    };
    try {
        let initialDone = false;
        const initial = h.agentCreated(session).then(() => { initialDone = true; });
        await waitFor(() => aAttempts === 1, 'existing A preparing');
        assert.equal(initialDone, false);

        h.emitMode(session, 'read-only');
        h.emitRootChange(session, rootH);
        h.setOverride(session, 'workspace-write');
        let nextCalls = 0;
        let toolDone = false;
        const tool = h.invokeTool('pwsh', session, async () => {
            nextCalls++;
            return 'C-ready-while-A-pending';
        }).then(value => {
            toolDone = true;
            return value;
        });
        await waitFor(() => nextCalls === 1, 'tool proceeds on ready C without waiting for A');
        assert.equal(await tool, 'C-ready-while-A-pending');
        assert.equal(toolDone, true);
        assert.equal(runsC, 1);
        assert.equal(aAttempts, 1);
        assert.equal(initialDone, false, 'original agent/created still awaits old A until it settles');
        assert.equal(h.counts.resolve, 3, 'initial A + outer H + nested C only');

        gateA.resolve();
        await initial;
        assert.equal(initialDone, true, 'old agent/created resumes and observes ready C before returning');
        assert.equal(aAttempts, 1);
        assert.equal(h.counts.resolve, 3);

        h.emitRootChange(session, rootA);
        let nextA = 0;
        assert.equal(await h.invokeTool('bash', session, async () => {
            nextA++;
            return 'A-later-ready';
        }), 'A-later-ready');
        assert.equal(nextA, 1);
        assert.equal(aAttempts, 1, 'A was retained under its authoritative key and reused without another prepare');
        assert.equal(h.counts.resolve, 3);
    } finally {
        gateA.resolve();
        await h.cleanup();
    }
});

test('mount B1f-5: first resolve reenters C then throws; provisional retry prepares authority A in background, C stays active, and provisional hint H is cleared', { skip: process.platform !== 'win32' }, async (t) => {
    const base = makeTempRoot(t);
    const rootH = path.join(base, 'outer-failing-h');
    const rootA = path.join(base, 'background-a');
    const rootC = path.join(base, 'reentrant-c');
    for (const dir of [rootH, rootA, rootC])
        fs.mkdirSync(dir);
    const [realA, realH, realC] = [rootA, rootH, rootC].map(root => fs.realpathSync.native(root));
    const gateA = deferred();
    const gateC = deferred();
    let runsA = 0;
    let runsC = 0;
    let runsH = 0;
    let outerThrown = false;
    let injecting = false;
    let retryToA = false;
    const h = createMountHarness({
        run: async root => {
            if (root === realA) {
                runsA++;
                return gateA.promise;
            }
            if (root === realC) {
                runsC++;
                return gateC.promise;
            }
            if (root === realH) {
                runsH++;
                return undefined;
            }
            throw new Error(`unexpected prepare root ${root}`);
        },
    });
    h.resolveImpl = request => {
        const cwd = request.session.workspaceRoot;
        if (cwd === rootH && !outerThrown) {
            outerThrown = true;
            injecting = true;
            try {
                h.emitRootChange(session, rootC);
            } finally {
                injecting = false;
            }
            retryToA = true;
            throw new Error('outer first resolve failed after reentry');
        }
        if (cwd === rootC && injecting)
            return { mode: 'workspace-write', workspaceRoot: rootC };
        if (cwd === rootC && retryToA) {
            retryToA = false;
            return { mode: 'workspace-write', workspaceRoot: rootA };
        }
        if (cwd === rootA || cwd === rootC || cwd === rootH)
            return { mode: 'workspace-write', workspaceRoot: cwd };
        throw new Error(`unexpected resolve cwd ${cwd}`);
    };
    const session = { workspaceRoot: rootH };
    try {
        let nextCalls = 0;
        let settled = false;
        const tool = h.invokeTool('pwsh', session, async () => {
            nextCalls++;
            return 'C-after-provisional-retry';
        }).then(value => {
            settled = true;
            return value;
        });
        await waitFor(() => runsA === 1 && runsC === 1 && outerThrown, 'background provisional retry A and nested C started');
        await flush();
        assert.equal(settled, false);
        assert.equal(nextCalls, 0);
        assert.equal(h.counts.resolve, 3, 'outer failed resolve + nested C resolve + provisional retry resolve A');

        gateA.resolve();
        await flush();
        await flush();
        assert.equal(settled, false, 'background A ready must not release tool while C pending');
        assert.equal(nextCalls, 0);
        assert.equal(runsA, 1, 'one prepare for provisional retry, resolve failure itself was attempt 1');

        gateC.resolve();
        assert.equal(await tool, 'C-after-provisional-retry');
        assert.equal(settled, true);
        assert.equal(nextCalls, 1);
        assert.equal(runsA, 1);
        assert.equal(runsC, 1);
        assert.equal(h.counts.resolve, 3);

        h.emitRootChange(session, rootA);
        let nextA = 0;
        assert.equal(await h.invokeTool('bash', session, async () => {
            nextA++;
            return 'background-A-cached';
        }), 'background-A-cached');
        assert.equal(nextA, 1);
        assert.equal(runsA, 1, 'background A cached under authoritative A, no third attempt');
        assert.equal(h.counts.resolve, 3);

        h.emitRootChange(session, rootH);
        assert.equal(await h.invokeTool('run_code', session, async () => 'H-fresh-after-provisional'), 'H-fresh-after-provisional');
        assert.equal(runsH, 1, 'provisional hint H was cleared when retry promoted A');
        assert.equal(h.counts.resolve, 4);
        assert.equal(runsA, 1);
        assert.equal(runsC, 1);
    } finally {
        gateA.resolve();
        gateC.resolve();
        await h.cleanup();
    }
});

test('mount B1f-6: reentrant non-ws root change leaves active null and preserves new C hint; outer A is background-cached but later mode->ws triggers C, not stale A hint', { skip: process.platform !== 'win32' }, async (t) => {
    const base = makeTempRoot(t);
    const rootH = path.join(base, 'outer-hint-h');
    const rootA = path.join(base, 'background-a');
    const rootC = path.join(base, 'new-root-c');
    for (const dir of [rootH, rootA, rootC])
        fs.mkdirSync(dir);
    const [realA, realC] = [rootA, rootC].map(root => fs.realpathSync.native(root));
    const gateC = deferred();
    let runsA = 0;
    let runsC = 0;
    let outerDone = false;
    const h = createMountHarness({
        run: async root => {
            if (root === realA) {
                runsA++;
                return undefined;
            }
            if (root === realC) {
                runsC++;
                return gateC.promise;
            }
            throw new Error(`unexpected prepare root ${root}`);
        },
    });
    h.resolveImpl = request => {
        const cwd = request.session.workspaceRoot;
        if (!outerDone) {
            outerDone = true;
            h.emitMode(session, 'read-only');
            h.emitRootChange(session, rootC);
            return { mode: 'workspace-write', workspaceRoot: rootA };
        }
        if (cwd === rootA || cwd === rootC || cwd === rootH)
            return { mode: 'workspace-write', workspaceRoot: cwd };
        throw new Error(`unexpected resolve cwd ${cwd}`);
    };
    const session = { workspaceRoot: rootH };
    try {
        let outerNext = 0;
        assert.equal(await h.invokeTool('pwsh', session, async () => {
            outerNext++;
            return 'nonws-allowed-without-A-claim';
        }), 'nonws-allowed-without-A-claim');
        assert.equal(outerNext, 1);
        await waitFor(() => runsA === 1, 'outer A still launches in background');
        assert.equal(h.counts.resolve, 1, 'only outer resolve; C root change was non-ws and did not trigger');
        assert.equal(runsC, 0);

        h.emitMode(session, 'workspace-write');
        await waitFor(() => runsC === 1, 'mode->ws uses preserved C hint');
        assert.equal(h.counts.resolve, 2, 'mode->ws resolved C, not cached background A');
        assert.equal(runsA, 1);

        let nextC = 0;
        let probeDone = false;
        const probe = h.invokeTool('bash', session, async () => {
            nextC++;
            return 'C-after-mode';
        }).then(value => {
            probeDone = true;
            return value;
        });
        await flush();
        assert.equal(probeDone, false, 'active C is observed and awaited after outer returned on non-ws path');
        assert.equal(nextC, 0);
        gateC.resolve();
        assert.equal(await probe, 'C-after-mode');
        assert.equal(nextC, 1);
        assert.equal(runsA, 1);
        assert.equal(runsC, 1);
        assert.equal(h.counts.resolve, 2);

        h.emitRootChange(session, rootA);
        let nextA = 0;
        assert.equal(await h.invokeTool('pwsh', session, async () => {
            nextA++;
            return 'A-cached-ready';
        }), 'A-cached-ready');
        assert.equal(nextA, 1);
        assert.equal(runsA, 1, 'background A is cached under authoritative A only');
        assert.equal(h.counts.resolve, 2);
    } finally {
        gateC.resolve();
        await h.cleanup();
    }
});

test('mount B1f-7: tools and agent/created already awaiting normal A follow later active C; C ready releases both, C failure gates tool with C error while agent creation still resolves', { skip: process.platform !== 'win32' }, async (t) => {
    const base = makeTempRoot(t);
    for (const cOutcome of ['ready', 'failed']) {
        const rootA = path.join(base, `a-${cOutcome}`);
        const rootC = path.join(base, `c-${cOutcome}`);
        fs.mkdirSync(rootA);
        fs.mkdirSync(rootC);
        const [realA, realC] = [rootA, rootC].map(root => fs.realpathSync.native(root));
        const gateA = deferred();
        const gateC = deferred();
        let runsA = 0;
        let cAttempts = 0;
        const h = createMountHarness({
            run: async root => {
                if (root === realA) {
                    runsA++;
                    return gateA.promise;
                }
                if (root === realC) {
                    cAttempts++;
                    if (cOutcome === 'ready' || cAttempts === 1)
                        return gateC.promise;
                    throw new Error(`C failure ${cAttempts}`);
                }
                throw new Error(`unexpected prepare root ${root}`);
            },
        });
        try {
            const session = { workspaceRoot: rootA };
            let nextCalls = 0;
            let toolSettled = false;
            let toolValue;
            let toolError;
            const tool = h.invokeTool('pwsh', session, async () => {
                nextCalls++;
                return `next-after-${cOutcome}`;
            }).then(value => {
                toolSettled = true;
                toolValue = value;
            }, error => {
                toolSettled = true;
                toolError = error;
            });
            await waitFor(() => runsA === 1, 'A preparing for tool');
            let createdDone = false;
            const created = h.agentCreated(session).then(() => { createdDone = true; });
            await flush();
            assert.equal(createdDone, false, 'agent/created also waits on A');

            h.emitRootChange(session, rootC);
            await waitFor(() => cAttempts >= 1, 'C preparing as new active');
            await flush();
            assert.equal(h.counts.resolve, 2, 'initial A + new C only');
            gateA.resolve();
            await flush();
            await flush();
            assert.equal(runsA, 1);
            assert.equal(toolSettled, false, 'old A ready does not release tool while active C pending');
            assert.equal(createdDone, false, 'old A ready does not release agent/created while active C pending');
            assert.equal(nextCalls, 0);

            if (cOutcome === 'ready') {
                gateC.resolve();
                await created;
                await tool;
                assert.equal(createdDone, true);
                assert.equal(toolSettled, true);
                assert.equal(toolError, undefined);
                assert.equal(toolValue, 'next-after-ready');
                assert.equal(nextCalls, 1);
                assert.equal(cAttempts, 1);
            } else {
                gateC.reject(new Error('C failure 1'));
                await created;
                await tool;
                assert.equal(createdDone, true, 'agent creation resolves normally even when current C fails');
                assert.equal(toolSettled, true);
                assert.equal(toolValue, undefined);
                assert.equal(toolError.message, `${GATE_PREFIX}C failure 2`, 'tool gates current C error, not ready old A');
                assert.equal(nextCalls, 0);
                assert.equal(cAttempts, 2);
            }
            assert.equal(runsA, 1);
            assert.equal(h.counts.resolve, 2);
        } finally {
            gateA.resolve();
            gateC.resolve();
            await h.cleanup();
        }
    }
});

test('mount timeout propagation: fake timed-out attempts reject without real waiting; first timeout retries once, second timeout fails and gates with last timeout error', { skip: process.platform !== 'win32' }, async (t) => {
    const dir = makeTempRoot(t);
    let attempts = 0;
    let timeoutMessage;
    const h = createMountHarness({
        run: async root => {
            attempts++;
            timeoutMessage = `AUTO-ACL workspace preparation failed: the preparation executor timed out after ${PREPARATION_TIMEOUT_MS} ms preparing ${root}; the workspace ACL state is unknown and the backup receipt is under <backupDir>.`;
            throw new Error(timeoutMessage);
        },
    });
    try {
        const session = { workspaceRoot: dir };
        await assert.doesNotReject(h.agentCreated(session));
        assert.equal(attempts, 2, 'each timeout consumes one of the two attempts');
        assert.equal(h.counts.resolve, 1);
        assert.match(timeoutMessage, /timed out after 30000 ms/);
        await assert.rejects(
            h.invokeTool('pwsh', session, async () => 'must-not-run'),
            error => {
                assert.equal(error.message, `${GATE_PREFIX}${timeoutMessage}`);
                return true;
            },
        );
        assert.equal(attempts, 2);
        assert.equal(h.counts.resolve, 1);
    } finally {
        await h.cleanup();
    }
});

test('mount N: agent/created source startup, resume, fork and subagent each trigger preparation once', { skip: process.platform !== 'win32' }, async (t) => {
    const base = makeTempRoot(t);
    for (const source of ['startup', 'resume', 'fork', 'subagent']) {
        const dir = path.join(base, source);
        fs.mkdirSync(dir);
        let runs = 0;
        const h = createMountHarness({ run: async () => { runs++; } });
        try {
            const session = { workspaceRoot: dir };
            await h.agentCreated(session, source);
            assert.equal(runs, 1, `${source}: prepares exactly once`);
            assert.equal(h.counts.resolve, 1, `${source}: resolves once`);
            assert.equal(await h.invokeTool('pwsh', session, async () => `ready-${source}`), `ready-${source}`);
            assert.equal(runs, 1, `${source}: ready tool adds no work`);
        } finally {
            await h.cleanup();
        }
    }
});

test('mount F: preparing tools, duplicate events and two sessions share pending work; low-level cache serves a third session without another run', { skip: process.platform !== 'win32' }, async (t) => {
    const dir = makeTempRoot(t);
    const real = fs.realpathSync.native(dir);
    const gate = deferred();
    let calls = 0;
    const h = createMountHarness({
        run: async root => {
            calls++;
            assert.equal(root, real);
            return gate.promise;
        },
    });
    try {
        const a = { workspaceRoot: dir };
        const b = { workspaceRoot: dir };
        let doneA = false;
        let doneB = false;
        const createdA = h.agentCreated(a).then(() => { doneA = true; });
        const createdB = h.agentCreated(b).then(() => { doneB = true; });
        await waitFor(() => calls === 1, 'shared pending run');
        assert.equal(h.counts.resolve, 2, 'each session resolves its current root once');
        assert.equal(doneA, false);
        assert.equal(doneB, false);

        let nextA = 0;
        let nextB = 0;
        const toolA1 = h.invokeTool('pwsh', a, async () => { nextA++; return 'A1'; });
        const toolA2 = h.invokeTool('run_code', a, async () => { nextA++; return 'A2'; });
        const toolB1 = h.invokeTool('bash', b, async () => { nextB++; return 'B1'; });
        await flush();
        assert.equal(nextA + nextB, 0, 'tools wait while target is preparing');
        h.emitMode(a, 'workspace-write');
        h.emitMode(a, 'read-only');
        h.emitMode(a, 'workspace-write');
        assert.equal(calls, 1, 'duplicate mode events during preparing do not start another target');
        assert.equal(h.counts.resolve, 2);

        gate.resolve();
        await Promise.all([createdA, createdB]);
        assert.deepEqual(await Promise.all([toolA1, toolA2, toolB1]), ['A1', 'A2', 'B1']);
        assert.equal(nextA, 2);
        assert.equal(nextB, 1);
        assert.equal(calls, 1, 'same-root pending work ran once across sessions');

        const c = { workspaceRoot: dir };
        await h.agentCreated(c);
        assert.equal(calls, 1, 'third session reuses the low-level prepared cache');
        assert.equal(h.counts.resolve, 3);
        assert.equal(await h.invokeTool('bash_persistent', c, async () => 'C-ready'), 'C-ready');
    } finally {
        gate.resolve();
        await h.cleanup();
    }
});

test('mount G: sessionless, remote exec and non-whitelisted tools bypass immediately in ready, preparing, failed, and deferred states with zero preparation work', { skip: process.platform !== 'win32' }, async (t) => {
    const base = makeTempRoot(t);
    const rootReady = path.join(base, 'ready');
    const rootFail = path.join(base, 'fail');
    const rootPending = path.join(base, 'pending');
    fs.mkdirSync(rootReady);
    fs.mkdirSync(rootFail);
    fs.mkdirSync(rootPending);
    const [realReady, realFail, realPending] = [rootReady, rootFail, rootPending].map(root => fs.realpathSync.native(root));
    const pendingGate = deferred();
    let readyRuns = 0;
    let failRuns = 0;
    let pendingRuns = 0;
    const h = createMountHarness({
        run: async root => {
            if (root === realPending) {
                pendingRuns++;
                return pendingGate.promise;
            }
            if (root === realFail) {
                failRuns++;
                throw new Error(`g failure ${failRuns}`);
            }
            assert.equal(root, realReady);
            readyRuns++;
        },
    });
    try {
        const ready = { workspaceRoot: rootReady };
        const failed = { workspaceRoot: rootFail };
        const pending = { workspaceRoot: rootPending };
        const deferredSession = { workspaceRoot: path.join(base, 'never-prepared') };
        h.setOverride(deferredSession, 'read-only');

        await h.agentCreated(ready);
        await h.agentCreated(failed);
        let pendingDone = false;
        const pendingCreated = h.agentCreated(pending).then(() => { pendingDone = true; });
        await waitFor(() => pendingRuns === 1, 'pending state run');
        await h.agentCreated(deferredSession);
        assert.equal(readyRuns, 1);
        assert.equal(failRuns, 2);
        assert.equal(pendingRuns, 1);
        assert.equal(pendingDone, false);

        async function assertSkips(session, label) {
            const before = heavySnapshot(h);
            const cases = [
                { exec: { name: 'pwsh', host: undefined, agent: {} }, why: 'no session' },
                { exec: { name: 'pwsh', host: { id: 'remote-exec' }, agent: { session } }, why: 'remote exec host' },
                { exec: { name: 'read_file', host: undefined, agent: { session } }, why: 'non-whitelisted tool' },
                { exec: { name: 'ops_bash', host: undefined, agent: { session } }, why: 'runtime-only tool' },
            ];
            for (const entry of cases) {
                let nextCalls = 0;
                let settled = false;
                const pendingNext = h.invoke(entry.exec, async () => {
                    nextCalls++;
                    return `skip:${label}:${entry.why}`;
                }).then(value => {
                    settled = true;
                    return value;
                });
                await flush();
                assert.equal(settled, true, `${label}/${entry.why} must not wait for preparation`);
                assert.equal(await pendingNext, `skip:${label}:${entry.why}`);
                assert.equal(nextCalls, 1);
            }
            assert.deepEqual(heavySnapshot(h), before, `${label} skips must be zero-work`);
        }

        await assertSkips(ready, 'ready');
        await assertSkips(pending, 'preparing');
        await assertSkips(failed, 'failed');
        await assertSkips(deferredSession, 'deferred');
        assert.equal(pendingDone, false, 'skipped calls while preparing do not advance the target');

        pendingGate.resolve();
        await pendingCreated;
        assert.equal(pendingRuns, 1);
        await assertSkips(ready, 'ready-after');
    } finally {
        pendingGate.resolve();
        await h.cleanup();
    }
});

test('mount H: remote sessions do not create initial state; local fallback works after switching local; tracked remote root change invalidates without local trigger', { skip: process.platform !== 'win32' }, async (t) => {
    const base = makeTempRoot(t);
    const rootA = path.join(base, 'local-a');
    const rootB = path.join(base, 'local-b');
    fs.mkdirSync(rootA);
    fs.mkdirSync(rootB);
    const realA = fs.realpathSync.native(rootA);
    const realB = fs.realpathSync.native(rootB);
    let runs = 0;
    const h = createMountHarness({ run: async () => { runs++; } });
    try {
        const session = { workspaceRoot: rootA };
        h.setHost(session, { id: 'remote-1', cwd: '/remote/work' });
        await h.agentCreated(session);
        h.emitMode(session, 'workspace-write');
        let nextCalls = 0;
        await flush();
        assert.equal(runs, 0);
        assert.equal(h.counts.resolve, 0);
        assert.equal(h.fsCounts.realpath + h.fsCounts.lstat + h.fsCounts.readdir, 0);

        let nextValue = 'remote-skip';
        const next = async () => {
            nextCalls++;
            return nextValue;
        };
        assert.equal(await h.invoke({ name: 'pwsh', host: { id: 'remote-1' }, agent: { session } }, next), 'remote-skip');
        assert.equal(nextCalls, 1);
        assert.equal(await h.invokeTool('pwsh', session, next), 'remote-skip');
        assert.equal(nextCalls, 2, 'no tracked state plus workingDirectory.host defined also skips');
        assert.equal(runs, 0);
        assert.equal(h.counts.resolve, 0);

        h.setHost(session, undefined);
        h.emitMode(session, 'workspace-write');
        await flush();
        assert.equal(runs, 0, 'events for the still-untracked former remote session are ignored');
        nextValue = 'local-fallback';
        assert.equal(await h.invokeTool('bash', session, next), 'local-fallback');
        assert.equal(nextCalls, 3);
        assert.equal(runs, 1, 'first local tool on unknown live session triggers fallback');
        assert.equal(h.counts.resolve, 1);
        assert.deepEqual(h.runCalls, [realA]);

        h.setHost(session, { id: 'remote-2', cwd: '/remote/other' });
        h.emitRootChange(session, '/remote/other', { host: { id: 'remote-2', cwd: '/remote/other' } });
        assert.equal(runs, 1);
        assert.equal(h.counts.resolve, 1);
        assert.equal(await h.invokeTool('pwsh', session, next), 'local-fallback');
        assert.equal(nextCalls, 4, 'active is invalidated; local-exec.host tools still skip while session host is remote');
        assert.equal(runs, 1);
        assert.equal(h.counts.resolve, 1);

        h.setHost(session, undefined);
        h.emitRootChange(session, rootB);
        nextValue = 'new-local-root';
        assert.equal(await h.invokeTool('run_code', session, next), 'new-local-root');
        assert.equal(nextCalls, 5);
        assert.equal(runs, 2);
        assert.equal(h.counts.resolve, 2);
        assert.deepEqual(h.runCalls, [realA, realB]);
    } finally {
        await h.cleanup();
    }
});

test('mount I1: untracked events are ignored; unrelated events are inert; duplicate same-root events reuse; agent/disposed clears session state', { skip: process.platform !== 'win32' }, async (t) => {
    const dir = makeTempRoot(t);
    let runs = 0;
    const h = createMountHarness({ run: async () => { runs++; } });
    try {
        const session = { workspaceRoot: dir };
        h.emitMode(session, 'workspace-write');
        h.emitRootChange(session, dir);
        h.emitSessionEvent(session, { type: 'turn/start', data: { turn: 1 } });
        await flush();
        assert.equal(runs, 0, 'unrelated events on untracked sessions do nothing');
        assert.equal(h.counts.resolve, 0);

        await h.agentCreated(session);
        assert.equal(runs, 1);
        assert.equal(h.counts.resolve, 1);
        const beforeNoise = heavySnapshot(h);
        h.emitSessionEvent(session, { type: 'turn/start', data: { turn: 2 } });
        h.emitSessionEvent(session, { type: 'assistant/message', data: {} });
        await flush();
        assert.deepEqual(heavySnapshot(h), beforeNoise, 'non mode/root session events are inert');

        const beforeDuplicates = expensiveSnapshot(h);
        h.emitRootChange(session, dir);
        h.emitRootChange(session, dir);
        await flush();
        assert.deepEqual(expensiveSnapshot(h), beforeDuplicates, 'duplicate same-root events reuse the ready target');
        assert.equal(await h.invokeTool('pwsh', session, async () => 'after-duplicates'), 'after-duplicates');

        const beforeDispose = { ...h.counts };
        h.agentDisposed(session);
        h.emitMode(session, 'workspace-write');
        h.emitRootChange(session, dir);
        h.emitSessionEvent(session, { type: 'turn/start', data: {} });
        await flush();
        assert.deepEqual(h.counts, beforeDispose, 'disposed session no longer has tracked state for events');
        assert.equal(runs, 1);
    } finally {
        await h.cleanup();
    }
});

test('mount I2: HMR remount has no agent/created for an existing live session and prepares on first local ws-write tool fallback', { skip: process.platform !== 'win32' }, async (t) => {
    const dir = makeTempRoot(t);
    let oldRuns = 0;
    let newRuns = 0;
    const oldMount = createMountHarness({ run: async () => { oldRuns++; } });
    const session = { workspaceRoot: dir };
    try {
        assert.equal(await oldMount.invokeTool('pwsh', session, async () => 'old-ready'), 'old-ready');
        assert.equal(oldRuns, 1);
    } finally {
        await oldMount.cleanup();
    }

    const newMount = createMountHarness({ run: async () => { newRuns++; } });
    try {
        newMount.emitMode(session, 'workspace-write');
        newMount.emitRootChange(session, dir);
        await flush();
        assert.equal(newRuns, 0, 'remounted plugin has no state until first local ws tool or agent/created');
        assert.equal(newMount.counts.resolve, 0);
        let nextCalls = 0;
        assert.equal(await newMount.invokeTool('run_code', session, async () => { nextCalls++; return 'new-ready'; }), 'new-ready');
        assert.equal(nextCalls, 1);
        assert.equal(newRuns, 1);
        assert.equal(newMount.counts.resolve, 1);
        assert.equal(oldRuns, 1);
    } finally {
        await newMount.cleanup();
    }
});

test('mount J1: ready rootA -> workspace-root/change to rootB starts one new target; duplicates and returning rootA reuse ready targets', { skip: process.platform !== 'win32' }, async (t) => {
    const base = makeTempRoot(t);
    const rootA = path.join(base, 'root-a');
    const rootB = path.join(base, 'root-b');
    fs.mkdirSync(rootA);
    fs.mkdirSync(rootB);
    const realA = fs.realpathSync.native(rootA);
    const realB = fs.realpathSync.native(rootB);
    const h = createMountHarness({ run: async () => {} });
    try {
        const session = { workspaceRoot: rootA };
        await h.agentCreated(session);
        assert.deepEqual(h.runCalls, [realA]);
        assert.equal(h.counts.resolve, 1);

        h.emitRootChange(session, rootB);
        assert.equal(await h.invokeTool('run_code', session, async () => 'B-ready'), 'B-ready');
        assert.deepEqual(h.runCalls, [realA, realB]);
        assert.equal(h.counts.resolve, 2);

        const before = expensiveSnapshot(h);
        h.emitRootChange(session, rootB);
        h.emitRootChange(session, rootB);
        await flush();
        assert.deepEqual(expensiveSnapshot(h), before, 'duplicate rootB events hit the cached ready target');
        const readyBefore = heavySnapshot(h);
        assert.equal(await h.invokeTool('pwsh', session, async () => 'B-fast'), 'B-fast');
        assert.deepEqual(heavySnapshot(h), readyBefore);

        h.emitRootChange(session, rootA);
        assert.deepEqual(expensiveSnapshot(h), before, 'returning to rootA reuses its ready target without a new attempt');
        assert.equal(await h.invokeTool('bash', session, async () => 'A-fast'), 'A-fast');
        assert.equal(h.runCalls.length, 2);
        assert.equal(h.counts.resolve, 2);
    } finally {
        await h.cleanup();
    }
});

test('mount J2: rootB failure is terminal and gates only while rootB is current; switching back to ready rootA immediately succeeds without retry', { skip: process.platform !== 'win32' }, async (t) => {
    const base = makeTempRoot(t);
    const rootA = path.join(base, 'root-a');
    const rootB = path.join(base, 'root-b');
    fs.mkdirSync(rootA);
    fs.mkdirSync(rootB);
    const realA = fs.realpathSync.native(rootA);
    const realB = fs.realpathSync.native(rootB);
    let rootBAttempts = 0;
    const h = createMountHarness({
        run: async root => {
            if (root === realB) {
                rootBAttempts++;
                throw new Error(`rootB failure ${rootBAttempts}`);
            }
            assert.equal(root, realA);
        },
    });
    try {
        const session = { workspaceRoot: rootA };
        await h.agentCreated(session);
        assert.deepEqual(h.runCalls, [realA]);
        h.emitRootChange(session, rootB);

        let nextCalls = 0;
        const rejected = assert.rejects(
            h.invokeTool('pwsh', session, async () => { nextCalls++; return 'must-not-run'; }),
            error => {
                assert.equal(error.message, `${GATE_PREFIX}rootB failure 2`);
                return true;
            },
        );
        await rejected;
        assert.equal(nextCalls, 0);
        assert.deepEqual(h.runCalls, [realA, realB, realB]);
        assert.equal(rootBAttempts, 2);
        assert.equal(h.counts.resolve, 2);

        h.emitRootChange(session, rootB);
        await flush();
        assert.equal(h.runCalls.length, 3, 'repeating failed rootB never adds attempts');
        await assert.rejects(h.invokeTool('run_code', session, async () => { nextCalls++; return 'no'; }), new RegExp(`Last error: rootB failure 2$`));
        assert.equal(nextCalls, 0);

        h.emitRootChange(session, rootA);
        assert.equal(h.runCalls.length, 3, 'switching to ready rootA does not retry rootB');
        assert.equal(await h.invokeTool('bash', session, async () => { nextCalls++; return 'rootA-ready'; }), 'rootA-ready');
        assert.equal(nextCalls, 1);
        assert.equal(h.counts.resolve, 2);
    } finally {
        await h.cleanup();
    }
});

test('mount J3: resolve failures consume two attempts, cache failed rootB, and a genuinely new rootC can be prepared afterwards', { skip: process.platform !== 'win32' }, async (t) => {
    const base = makeTempRoot(t);
    const rootA = path.join(base, 'root-a');
    const rootB = path.join(base, 'root-b');
    const rootC = path.join(base, 'root-c');
    fs.mkdirSync(rootA);
    fs.mkdirSync(rootB);
    fs.mkdirSync(rootC);
    const [realA, realC] = [rootA, rootC].map(root => fs.realpathSync.native(root));
    let failB = true;
    let bResolveCalls = 0;
    const h = createMountHarness({ run: async () => {} });
    h.resolveImpl = request => {
        const session = request.session;
        if (session.workspaceRoot === rootB && failB) {
            bResolveCalls++;
            throw new Error(`rootB resolve failure ${bResolveCalls}`);
        }
        return { mode: 'workspace-write', workspaceRoot: session.workspaceRoot };
    };
    try {
        const session = { workspaceRoot: rootA };
        await h.agentCreated(session);
        assert.deepEqual(h.runCalls, [realA]);
        assert.equal(h.counts.resolve, 1);

        h.emitRootChange(session, rootB);
        await flush();
        assert.equal(bResolveCalls, 2, 'first resolve failure retries resolve once');
        assert.equal(h.counts.resolve, 3, 'one successful rootA resolve + two failing rootB resolves');
        assert.deepEqual(h.runCalls, [realA], 'resolve failures never call prepareWorkspace');

        let nextCalls = 0;
        for (let i = 0; i < 2; i++) {
            await assert.rejects(
                h.invokeTool('pwsh', session, async () => { nextCalls++; return 'must-not-run'; }),
                error => {
                    assert.equal(error.message, `${GATE_PREFIX}rootB resolve failure 2`);
                    return true;
                },
            );
        }
        assert.equal(nextCalls, 0);
        assert.equal(h.counts.resolve, 3);

        h.emitRootChange(session, rootB);
        await flush();
        assert.equal(bResolveCalls, 2, 'same failed rootB reuses cached target without another resolve or attempt');
        assert.equal(h.counts.resolve, 3);
        assert.equal(h.runCalls.length, 1);

        failB = false;
        h.emitRootChange(session, rootC);
        assert.equal(await h.invokeTool('run_code', session, async () => { nextCalls++; return 'rootC-ready'; }), 'rootC-ready');
        assert.equal(nextCalls, 1);
        assert.deepEqual(h.runCalls, [realA, realC]);
        assert.equal(h.counts.resolve, 4, 'new rootC gets its own resolve and target even though rootB failed');

        h.emitRootChange(session, rootB);
        await flush();
        assert.equal(bResolveCalls, 2, 'returning to cached failed rootB still refuses to retry even though resolve would now succeed');
        assert.equal(h.counts.resolve, 4);
        assert.deepEqual(h.runCalls, [realA, realC]);
        await assert.rejects(h.invokeTool('pwsh', session, async () => { nextCalls++; return 'no'; }), new RegExp(`Last error: rootB resolve failure 2$`));
        assert.equal(nextCalls, 1);

        h.emitRootChange(session, rootC);
        assert.equal(await h.invokeTool('bash', session, async () => { nextCalls++; return 'rootC-again'; }), 'rootC-again');
        assert.equal(nextCalls, 2);
        assert.equal(h.runCalls.length, 2);
    } finally {
        await h.cleanup();
    }
});

test('mount J4: a failed rootA never blocks a genuinely new rootB target; returning to failed rootA stays gated', { skip: process.platform !== 'win32' }, async (t) => {
    const base = makeTempRoot(t);
    const rootA = path.join(base, 'failed-a');
    const rootB = path.join(base, 'ready-b');
    fs.mkdirSync(rootA);
    fs.mkdirSync(rootB);
    const realA = fs.realpathSync.native(rootA);
    const realB = fs.realpathSync.native(rootB);
    let aAttempts = 0;
    const h = createMountHarness({
        run: async root => {
            if (root === realA) {
                aAttempts++;
                throw new Error(`rootA failure ${aAttempts}`);
            }
            assert.equal(root, realB);
        },
    });
    try {
        const session = { workspaceRoot: rootA };
        await h.agentCreated(session);
        assert.deepEqual(h.runCalls, [realA, realA]);
        let nextCalls = 0;
        await assert.rejects(
            h.invokeTool('pwsh', session, async () => { nextCalls++; return 'no'; }),
            error => {
                assert.equal(error.message, `${GATE_PREFIX}rootA failure 2`);
                return true;
            },
        );
        assert.equal(nextCalls, 0);

        h.emitRootChange(session, rootB);
        assert.equal(await h.invokeTool('bash', session, async () => { nextCalls++; return 'rootB-independent'; }), 'rootB-independent');
        assert.equal(nextCalls, 1);
        assert.deepEqual(h.runCalls, [realA, realA, realB]);
        assert.equal(h.counts.resolve, 2);

        h.emitRootChange(session, rootA);
        await assert.rejects(
            h.invokeTool('run_code', session, async () => { nextCalls++; return 'no'; }),
            error => {
                assert.equal(error.message, `${GATE_PREFIX}rootA failure 2`);
                return true;
            },
        );
        assert.equal(nextCalls, 1);
        assert.equal(aAttempts, 2);
        assert.equal(h.runCalls.length, 3);

        h.emitRootChange(session, rootB);
        assert.equal(await h.invokeTool('pwsh', session, async () => { nextCalls++; return 'rootB-again'; }), 'rootB-again');
        assert.equal(nextCalls, 2);
        assert.equal(h.runCalls.length, 3);
    } finally {
        await h.cleanup();
    }
});

test('mount J5: workspace-root/change while non-ws only invalidates active; later sandbox/mode -> workspace-write triggers the new current root once', { skip: process.platform !== 'win32' }, async (t) => {
    const base = makeTempRoot(t);
    const rootA = path.join(base, 'root-a');
    const rootB = path.join(base, 'root-b');
    fs.mkdirSync(rootA);
    fs.mkdirSync(rootB);
    const realA = fs.realpathSync.native(rootA);
    const realB = fs.realpathSync.native(rootB);
    const h = createMountHarness({ run: async () => {} });
    try {
        const session = { workspaceRoot: rootA };
        await h.agentCreated(session);
        assert.deepEqual(h.runCalls, [realA]);
        h.emitMode(session, 'read-only');
        h.emitRootChange(session, rootB);
        await flush();
        assert.deepEqual(h.runCalls, [realA], 'root change in read-only is remembered but not triggered');
        assert.equal(h.counts.resolve, 1);

        let nextCalls = 0;
        assert.equal(await h.invokeTool('pwsh', session, async () => { nextCalls++; return 'read-only-null-active'; }), 'read-only-null-active');
        assert.equal(nextCalls, 1);
        assert.equal(h.counts.resolve, 1, 'non-ws tool on invalidated active does not resolve');

        h.emitMode(session, 'workspace-write');
        assert.equal(await h.invokeTool('run_code', session, async () => { nextCalls++; return 'rootB-now'; }), 'rootB-now');
        assert.equal(nextCalls, 2);
        assert.deepEqual(h.runCalls, [realA, realB]);
        assert.equal(h.counts.resolve, 2);
        assert.equal(h.runCalls.length, 2, 'rootB triggered exactly once');
    } finally {
        await h.cleanup();
    }
});

test('mount K1: cleanup is idempotent, stops listeners, waits pending work, rejects in-flight/new local tools with closing, while skip tools still bypass', { skip: process.platform !== 'win32' }, async (t) => {
    const dir = makeTempRoot(t);
    const gate = deferred();
    let runs = 0;
    const h = createMountHarness({ run: async () => { runs++; return gate.promise; } });
    try {
        const session = { workspaceRoot: dir };
        let createdDone = false;
        const created = h.agentCreated(session).then(() => { createdDone = true; });
        await waitFor(() => runs === 1, 'pending run');
        let nextCalls = 0;
        let toolOutcome;
        const tool = h.invokeTool('pwsh', session, async () => { nextCalls++; return 'late'; }).then(
            value => { toolOutcome = { ok: true, value }; },
            error => { toolOutcome = { ok: false, error }; },
        );
        await flush();
        assert.equal(toolOutcome, undefined);
        const savedTool = h.handler('tools/execute');

        const cleanup = h.cleanup();
        assert.strictEqual(h.cleanup(), cleanup, 'idempotent disposer returns same promise');
        let disposed = false;
        cleanup.then(() => { disposed = true; });
        await flush();
        assert.equal(disposed, false, 'cleanup waits for in-flight attempt');
        for (const event of ['agent/created', 'agent/disposed', 'session/event', 'tools/execute'])
            assert.equal(h.listeners(event).length, 0, `${event} listener stopped`);

        await assert.rejects(savedTool({ name: 'pwsh', host: undefined, agent: { session } }, async () => 'no'), new RegExp(CLOSING_MESSAGE));
        let skipped = 0;
        assert.equal(await savedTool({ name: 'read_file', host: undefined, agent: { session } }, async () => { skipped++; return 'skip-tool'; }), 'skip-tool');
        assert.equal(await savedTool({ name: 'pwsh', host: { id: 'remote' }, agent: { session } }, async () => { skipped++; return 'skip-remote'; }), 'skip-remote');
        assert.equal(await savedTool({ name: 'pwsh', host: undefined, agent: {} }, async () => { skipped++; return 'skip-session'; }), 'skip-session');
        assert.equal(skipped, 3);
        assert.equal(nextCalls, 0, 'in-flight tool must not next during closing');
        assert.equal(toolOutcome, undefined);

        gate.resolve();
        await created;
        assert.equal(createdDone, true, 'agent/created still settles after success while closing');
        await tool;
        assert.equal(toolOutcome.ok, false);
        assert.match(toolOutcome.error.message, new RegExp(CLOSING_MESSAGE));
        assert.equal(nextCalls, 0);
        await cleanup;
        assert.equal(disposed, true);
        assert.equal(runs, 1);
    } finally {
        gate.resolve();
        await h.cleanup();
    }
});

test('mount K2: cleanup during a failing first attempt prevents attempt 2, absorbs the old error, and still drains active triggers', { skip: process.platform !== 'win32' }, async (t) => {
    const dir = makeTempRoot(t);
    const gate = deferred();
    let runs = 0;
    const h = createMountHarness({ run: async () => { runs++; return gate.promise; } });
    try {
        const session = { workspaceRoot: dir };
        let createdDone = false;
        const created = h.agentCreated(session).then(() => { createdDone = true; });
        await waitFor(() => runs === 1, 'first attempt pending');
        let nextCalls = 0;
        const tool = h.invokeTool('bash', session, async () => { nextCalls++; return 'must-not-run'; });
        const toolRejected = assert.rejects(tool, new RegExp(CLOSING_MESSAGE));
        await flush();

        const cleanup = h.cleanup();
        let disposed = false;
        cleanup.then(() => { disposed = true; });
        await flush();
        assert.equal(disposed, false);
        gate.reject(new Error('first attempt exploded during disposal'));
        await created;
        assert.equal(createdDone, true, 'agent creation resolves even when preparation fails while closing');
        await toolRejected;
        await cleanup;
        assert.equal(disposed, true);
        assert.equal(nextCalls, 0);
        assert.equal(runs, 1, 'closing prevents the retry attempt');
    } finally {
        gate.resolve();
        await h.cleanup();
    }
});

test('mount K3: cleanup waits for a retry attempt that was already in flight; agent/disposed during pending still drains original trigger', { skip: process.platform !== 'win32' }, async (t) => {
    const dir = makeTempRoot(t);
    const secondGate = deferred();
    let retryRuns = 0;
    const h1 = createMountHarness({
        run: async () => {
            retryRuns++;
            if (retryRuns === 1)
                throw new Error('eager first failure');
            return secondGate.promise;
        },
    });
    try {
        const session = { workspaceRoot: dir };
        let createdDone = false;
        const created = h1.agentCreated(session).then(() => { createdDone = true; });
        await waitFor(() => retryRuns === 2, 'second attempt started');
        const cleanup = h1.cleanup();
        let disposed = false;
        cleanup.then(() => { disposed = true; });
        await flush();
        assert.equal(disposed, false, 'cleanup waits for the already-started retry');
        secondGate.resolve();
        await created;
        assert.equal(createdDone, true);
        await cleanup;
        assert.equal(disposed, true);
        assert.equal(retryRuns, 2);
    } finally {
        secondGate.resolve();
        await h1.cleanup();
    }

    const disposedGate = deferred();
    let disposedRuns = 0;
    const h2 = createMountHarness({ run: async () => { disposedRuns++; return disposedGate.promise; } });
    try {
        const session = { workspaceRoot: dir };
        let createdDone = false;
        const created = h2.agentCreated(session).then(() => { createdDone = true; });
        await waitFor(() => disposedRuns === 1, 'disposed-session run');
        h2.agentDisposed(session);
        const countsBefore = { ...h2.counts };
        h2.emitMode(session, 'workspace-write');
        h2.emitRootChange(session, dir);
        await flush();
        assert.deepEqual(h2.counts, countsBefore, 'disposed session state is not visible to later events');
        assert.equal(disposedRuns, 1);

        const cleanup = h2.cleanup();
        let disposed = false;
        cleanup.then(() => { disposed = true; });
        await flush();
        assert.equal(disposed, false, 'active trigger still drains after session state was removed');
        disposedGate.resolve();
        await created;
        assert.equal(createdDone, true);
        await cleanup;
        assert.equal(disposed, true);
        assert.equal(disposedRuns, 1);
    } finally {
        disposedGate.resolve();
        await h2.cleanup();
    }
});

test('mount M2: missing optional workingDirectory service is treated as local', { skip: process.platform !== 'win32' }, async (t) => {
    const dir = makeTempRoot(t);
    let runs = 0;
    const h = createMountHarness({
        withWorkingDirectory: false,
        run: async () => { runs++; },
    });
    try {
        const session = { workspaceRoot: dir };
        await h.agentCreated(session);
        assert.equal(runs, 1);
        assert.equal(h.counts.resolve, 1);
        assert.equal(await h.invokeTool('pwsh', session, async () => 'local-without-service'), 'local-without-service');
        assert.equal(runs, 1);
    } finally {
        await h.cleanup();
    }
});

test('mount M: non-win32 mount registers no listeners and creates no effect', () => {
    const original = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    try {
        let effects = 0;
        let listeners = 0;
        const ctx = {
            effect() {
                effects++;
                return () => {};
            },
            on() {
                listeners++;
                return () => {};
            },
        };
        assert.equal(mountWorkspacePreparation(ctx, {}), undefined);
        assert.equal(effects, 0);
        assert.equal(listeners, 0);
    } finally {
        Object.defineProperty(process, 'platform', original);
    }
});
