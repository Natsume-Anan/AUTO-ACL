import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const CLIENT_PATH = new URL('../online-update/client.js', import.meta.url);
const SOURCE = fs.readFileSync(CLIENT_PATH, 'utf8');
const RealDate = Date;
const RealAbortController = globalThis.AbortController;
const RealAbortSignal = globalThis.AbortSignal;
const HOUR = 3_600_000;
const ALLOWED_HOURS = [4, 6, 8, 12, 24];

function createTimers() {
    let now = 0;
    let nextId = 1;
    const tasks = new Map();
    return {
        now: () => now,
        setTimeout(fn, delay) {
            const id = nextId++;
            const wait = Math.max(0, Number(delay) || 0);
            tasks.set(id, { fn, due: now + wait, delay: wait });
            return id;
        },
        clearTimeout(id) {
            tasks.delete(id);
        },
        pending() {
            return Array.from(tasks.values()).map(task => ({ delay: task.delay, due: task.due, remaining: task.due - now })).sort((a, b) => a.due - b.due);
        },
        advance(milliseconds) {
            const target = now + milliseconds;
            let guard = 0;
            for (;;) {
                let selectedId = null;
                let selected = null;
                for (const [id, task] of tasks) {
                    if (task.due <= target && (selected === null || task.due < selected.due)) {
                        selectedId = id;
                        selected = task;
                    }
                }
                if (selected === null)
                    break;
                tasks.delete(selectedId);
                now = selected.due;
                selected.fn();
                if (++guard > 100)
                    throw new Error('fake timer runaway');
            }
            now = target;
        },
    };
}

function createCookieDocument(initialCookie, behavior) {
    let cookies = initialCookie || '';
    let reads = 0;
    const writes = [];
    const document = {
        get cookie() {
            reads += 1;
            if (behavior.failRead || (behavior.failReadAfterFirst && reads > 1))
                throw new Error('cookie read denied');
            return cookies;
        },
        set cookie(value) {
            writes.push(String(value));
            if (behavior.failWrite)
                throw new Error('cookie write denied');
            if (behavior.ignoreWrite)
                return;
            const first = String(value).split(';')[0];
            const at = first.indexOf('=');
            const name = first.slice(0, at).trim();
            const others = cookies ? cookies.split('; ').filter(part => part.slice(0, part.indexOf('=')).trim() !== name) : [];
            others.push(first.trim());
            cookies = others.join('; ');
        },
    };
    return { document, writes };
}

function decodeConfigCookie(cookies) {
    const prefix = 'auto_acl_update_config=';
    const entry = String(cookies).split('; ').find(part => part.startsWith(prefix));
    if (!entry)
        return null;
    return JSON.parse(decodeURIComponent(entry.slice(prefix.length)));
}

function makeReact() {
    const required = [];
    const react = {
        createElement(type, props, ...children) {
            const normalized = { ...(props || {}) };
            if (children.length === 1)
                normalized.children = children[0];
            else if (children.length > 1)
                normalized.children = children;
            return { type, props: normalized };
        },
    };
    return { react, required };
}

function allElements(tree, result = []) {
    if (Array.isArray(tree)) {
        for (const item of tree)
            allElements(item, result);
    } else if (tree && typeof tree === 'object' && typeof tree.type === 'string') {
        result.push(tree);
        allElements(tree.props.children, result);
    }
    return result;
}

function accessibleName(tree) {
    const label = tree && tree.props && tree.props['aria-label'];
    return typeof label === 'string' && label.length > 0 ? label : textContent(tree);
}

function textContent(tree) {
    if (tree === null || tree === undefined || typeof tree === 'boolean')
        return '';
    if (typeof tree === 'string' || typeof tree === 'number')
        return String(tree);
    if (Array.isArray(tree))
        return tree.map(textContent).join(' ');
    if (typeof tree === 'object')
        return textContent(tree.props.children);
    return '';
}

function createHarness(options = {}) {
    const timers = createTimers();
    const behavior = { failRead: false, failWrite: false, ignoreWrite: false, ...(options.cookieBehavior || {}) };
    const cookie = createCookieDocument(options.initialCookie, behavior);
    const calls = {
        bundles: [],
        versions: [],
        forbidden: [],
        slots: [],
        locale: [],
        effects: [],
        eventSubscriptions: [],
        watchers: [],
    };
    const listeners = new Set();
    const defaultBundles = () => ({
        ok: true,
        value: [{ name: 'auto-acl', installed: true, version: '0.2.0', update: 'registry' }],
    });
    const defaultVersions = () => ({
        ok: true,
        value: {
            status: 'listed',
            installed: '0.2.0',
            versions: [{ version: '0.3.0', bundle: true, prerelease: false }],
        },
    });
    const handlers = {
        listBundles: options.listBundles || defaultBundles,
        listVersions: options.listVersions || defaultVersions,
    };
    const asData = value => JSON.parse(JSON.stringify(value));
    const manager = {
        listBundles(...args) {
            calls.bundles.push(args.map(asData));
            return Promise.resolve().then(() => handlers.listBundles(...args));
        },
        listVersions(...args) {
            calls.versions.push([args[0], asData(args[1])]);
            calls.versions[calls.versions.length - 1][2] = args[2];
            return Promise.resolve().then(() => handlers.listVersions(...args));
        },
    };
    for (const name of ['updateBundle', 'installBundle', 'removeBundle', 'cancelInstall']) {
        manager[name] = (...args) => {
            calls.forbidden.push({ name, args });
            return Promise.reject(new Error(`forbidden read-only violation: ${name}`));
        };
    }
    const remote = {
        pluginManager: manager,
        $on(event, handler) {
            assert.equal(event, 'plugin-manager/changed');
            listeners.add(handler);
            calls.eventSubscriptions.push(event);
            return () => { listeners.delete(handler); };
        },
    };
    const registrations = [];
    const locals = new Map();
    const allowed = {
        bundles: options.access ? options.access.bundles !== false : true,
        versions: options.access ? options.access.versions !== false : true,
    };
    const actionKeys = {
        'pluginManager/listBundles': 'bundles',
        'pluginManager/listVersions': 'versions',
    };
    const watcherRecords = [];
    let disposed = false;

    function uninstallWatcher(record) {
        if (!record.active)
            return;
        record.active = false;
        const cleanup = record.cleanup;
        record.cleanup = null;
        if (cleanup)
            cleanup();
    }
    function installWatcher(record) {
        if (record.disposed || record.active || !allowed[record.key])
            return;
        record.active = true;
        const value = record.callback();
        record.cleanup = typeof value === 'function' ? value : null;
    }

    const ctx = {
        locale: {
            register(namespace, dictionaries) {
                const record = { namespace, dictionaries, active: true };
                calls.locale.push(record);
                return () => { record.active = false; };
            },
        },
        slots: {
            inject(name, callback) {
                calls.slots.push(name);
                return callback();
            },
            register(config, component) {
                const record = { config, component, active: true };
                registrations.push(record);
                return () => { record.active = false; };
            },
        },
        remote,
        remoteAccess: {
            whenAccess(action, callback) {
                const key = actionKeys[action];
                assert.ok(key, `unexpected access action ${action}`);
                const record = { action, key, callback, active: false, cleanup: null, disposed: false };
                watcherRecords.push(record);
                calls.watchers.push(action);
                installWatcher(record);
                return () => {
                    record.disposed = true;
                    uninstallWatcher(record);
                };
            },
        },
        effect(callback) {
            const cleanup = callback();
            calls.effects.push(cleanup);
            return () => {};
        },
    };

    let definition = null;
    const FakeDate = class extends RealDate {
        constructor(...args) {
            if (args.length === 0)
                super(timers.now());
            else
                super(...args);
        }
        static now() {
            return timers.now();
        }
    };
    const sandbox = {
        window: { __ModuleLoader__: { load(value) { definition = value; } } },
        setTimeout: timers.setTimeout,
        clearTimeout: timers.clearTimeout,
        AbortController: RealAbortController,
        Date: FakeDate,
        document: cookie.document,
    };
    for (const name of ['fetch', 'XMLHttpRequest', 'WebSocket']) {
        Object.defineProperty(sandbox, name, {
            get() {
                calls.forbidden.push({ name, args: [] });
                throw new Error(`forbidden browser API: ${name}`);
            },
        });
    }
    if (options.noDocument)
        delete sandbox.document;
    vm.createContext(sandbox);
    vm.runInContext(SOURCE, sandbox, { filename: 'online-update/client.js' });
    assert.ok(definition, 'client must register with the browser module loader');
    const fakeReact = makeReact();
    const plugin = definition.factory(name => {
        fakeReact.required.push(name);
        if (name === 'react')
            return fakeReact.react;
        throw new Error(`unexpected module require: ${name}`);
    });
    plugin.apply(ctx);

    function configRegistration() {
        return registrations.find(entry => entry.config.name === 'plugins.bundle.config');
    }
    function badgeRegistration() {
        return registrations.find(entry => entry.config.name === 'plugins.detail.badge');
    }
    function snapshot() {
        const face = configRegistration().config.inject();
        return { ...face.hooks.updateState.getSnapshot() };
    }
    function dictionary(language = 'zh') {
        const record = calls.locale[0];
        return record.dictionaries[language];
    }
    function translator(language = 'zh') {
        const dict = dictionary(language);
        return (key, params) => {
            const template = dict[key] ?? key;
            return params ? template.replace(/\{(\w+)\}/g, (match, name) => Object.hasOwn(params, name) ? String(params[name]) : match) : template;
        };
    }
    function render(registration, extra = {}) {
        const face = registration.config.inject();
        const view = {
            ...face,
            ...extra,
            t: extra.t || translator(),
            useUpdateState: selector => selector(face.hooks.updateState.getSnapshot()),
        };
        if (registration.config.name === 'plugins.bundle.config' && !('view' in extra))
            view.view = 'page';
        return registration.component(view);
    }
    function renderConfig(extra) {
        return render(configRegistration(), extra);
    }
    function renderBadge(subject, extra) {
        return render(badgeRegistration(), { subject, ...extra });
    }
    async function settle(rounds = 3) {
        for (let index = 0; index < rounds; index++)
            await new Promise(resolve => setImmediate(resolve));
    }
    async function advance(milliseconds) {
        timers.advance(milliseconds);
        await settle();
    }
    function emitChanged(payload = {}) {
        for (const listener of Array.from(listeners))
            listener(payload);
    }
    function dispose() {
        if (disposed)
            return;
        disposed = true;
        const cleanup = calls.effects[calls.effects.length - 1];
        if (typeof cleanup === 'function')
            cleanup();
    }
    return {
        definition,
        plugin,
        ctx,
        timers,
        cookie,
        behavior,
        calls,
        registrations,
        manager,
        remote,
        get state() { return snapshot(); },
        get registrationsActive() { return registrations.filter(entry => entry.active); },
        get watcherRecords() { return watcherRecords; },
        configRegistration,
        badgeRegistration,
        snapshot,
        dictionary,
        translator,
        render,
        renderConfig,
        renderBadge,
        advance,
        settle,
        emitChanged,
        setAccess(key, value) {
            allowed[key] = value;
            for (const record of watcherRecords) {
                if (record.key !== key)
                    continue;
                if (value)
                    installWatcher(record);
                else
                    uninstallWatcher(record);
            }
        },
        dispose,
    };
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

function contains(tree, predicate) {
    return allElements(tree).some(predicate);
}

test('browser module wiring, locale dictionaries, slots, and read-only source boundaries', () => {
    const harness = createHarness();
    assert.equal(harness.definition.id, 'auto-acl');
    assert.deepEqual([...harness.plugin.inject], ['slots', 'locale', 'remote', 'remote.pluginManager', 'remoteAccess']);
    assert.deepEqual(harness.calls.slots, ['plugins.bundle.config', 'plugins.detail.badge']);
    assert.deepEqual(harness.calls.watchers, ['pluginManager/listBundles', 'pluginManager/listVersions']);
    assert.deepEqual(harness.calls.eventSubscriptions, ['plugin-manager/changed']);
    assert.deepEqual(harness.registrations.map(entry => entry.config.name), ['plugins.bundle.config', 'plugins.detail.badge']);
    assert.deepEqual(harness.registrations[0].config.key, 'auto-acl');
    assert.equal(harness.registrations[0].config.locale, 'autoAclUpdate');
    assert.equal(harness.registrations[1].config.id, 'auto-acl.update-badge');
    assert.equal(harness.registrations[1].config.locale, 'autoAclUpdate');
    assert.equal(harness.calls.locale[0].namespace, 'autoAclUpdate');
    assert.deepEqual(Object.keys(harness.dictionary('zh')).sort(), Object.keys(harness.dictionary('en')).sort());
    assert.ok(Object.keys(harness.dictionary('zh')).length >= 20);
    assert.deepEqual(harness.calls.effects.length, 1);
    assert.deepEqual(harness.state, {
        enabled: true,
        intervalHours: 8,
        phase: 'idle',
        currentVersion: null,
        latestVersion: null,
        lastCheckedAt: null,
        failureReason: null,
        configError: null,
    });
    assert.equal(harness.timers.pending().length, 1);
    assert.equal(harness.timers.pending()[0].delay, 30_000);
    assert.equal(harness.calls.bundles.length, 0);
    assert.equal(harness.calls.versions.length, 0);
    assert.equal(harness.calls.forbidden.length, 0);
    assert.deepEqual(harness.calls.locale[0].dictionaries.zh.enabledLabel, '启用自动检查');
    assert.equal(harness.calls.locale[0].dictionaries.en.enabledLabel, 'Enable automatic checks');
    for (const token of [
        'bg-layer-1', 'border-l1', 'label-primary', 'label-secondary', 'brand-primary',
        'state-error-primary', 'state-success-primary', 'state-warn-primary',
    ]) {
        assert.ok(SOURCE.includes(`var(--dsw-alias-${token})`), `rendered styles reference reviewed theme token --dsw-alias-${token}`);
    }
    const configTree = harness.renderConfig();
    for (const color of [
        'var(--dsw-alias-label-primary)', 'var(--dsw-alias-label-secondary)', 'var(--dsw-alias-border-l1)',
        'var(--dsw-alias-bg-layer-1)', 'var(--dsw-alias-brand-primary)',
    ]) {
        assert.ok(contains(configTree, node => typeof node.props.style === 'object' && Object.values(node.props.style).some(value => typeof value === 'string' && value.includes(color))), `config uses ${color}`);
    }

    for (const forbidden of ['updateBundle', 'installBundle', 'removeBundle', 'cancelInstall', 'fetch', 'XMLHttpRequest', 'XHR', 'WebSocket'])
        assert.equal(SOURCE.includes(forbidden), false, `runtime source must not name ${forbidden}`);
    const requires = [...SOURCE.matchAll(/require\((['"])(.*?)\1\)/g)].map(match => match[2]);
    assert.deepEqual(requires, ['react']);
    assert.equal(SOURCE.includes('export '), false);
    assert.equal(SOURCE.includes('localStorage'), false);
});

test('config defaults and strict cookie validation fall back without scheduling or remote calls', () => {
    for (const initialCookie of [
        'other=value',
        'auto_acl_update_config=%ZZ',
        `auto_acl_update_config=${encodeURIComponent('[]')}`,
        `auto_acl_update_config=${encodeURIComponent('{"enabled":false}')}`,
        `auto_acl_update_config=${encodeURIComponent('{"enabled":"false","intervalHours":8}')}`,
        `auto_acl_update_config=${encodeURIComponent('{"enabled":true,"intervalHours":5}')}`,
        `auto_acl_update_config=${encodeURIComponent('{"enabled":true,"intervalHours":8,"extra":1}')}`,
        `auto_acl_update_config=${encodeURIComponent('{"enabled":true,"intervalHours":8,"latestVersion":"9.9.9"}')}`,
    ]) {
        const harness = createHarness({ initialCookie });
        assert.equal(harness.state.enabled, true);
        assert.equal(harness.state.intervalHours, 8);
        assert.equal(harness.state.phase, 'idle');
        assert.equal(harness.calls.bundles.length, 0);
        assert.equal(harness.timers.pending()[0].delay, 30_000);
    }

    const saved = createHarness({ initialCookie: `auto_acl_update_config=${encodeURIComponent('{"enabled":false,"intervalHours":12}')}` });
    assert.equal(saved.state.enabled, false);
    assert.equal(saved.state.intervalHours, 12);
    assert.equal(saved.state.phase, 'disabled');
    assert.equal(saved.timers.pending().length, 0);
    assert.equal(saved.calls.watchers.length, 2);
    assert.equal(saved.calls.bundles.length, 0);
});

test('configuration changes persist only the two fields and enforce 4/6/8/12/24', async () => {
    const harness = createHarness();
    await harness.advance(30_000);
    assert.equal(harness.state.phase, 'update-available');

    assert.equal(harness.ctx.remoteAccess && harness.configRegistration().config.inject().setIntervalHours(5), false);
    assert.equal(harness.state.intervalHours, 8);
    assert.equal(harness.cookie.writes.length, 0);
    assert.equal(harness.configRegistration().config.inject().setIntervalHours('6'), false);
    assert.equal(harness.configRegistration().config.inject().setEnabled('false'), false);
    assert.equal(harness.state.enabled, true);

    for (const hours of ALLOWED_HOURS) {
        assert.equal(harness.configRegistration().config.inject().setIntervalHours(hours), true);
        assert.equal(harness.state.intervalHours, hours);
        assert.deepEqual(decodeConfigCookie(harness.cookie.document.cookie), { enabled: true, intervalHours: hours });
        assert.deepEqual(Object.keys(decodeConfigCookie(harness.cookie.document.cookie)).sort(), ['enabled', 'intervalHours']);
        const lastWrite = harness.cookie.writes[harness.cookie.writes.length - 1];
        assert.equal(lastWrite, `auto_acl_update_config=${encodeURIComponent(JSON.stringify({ enabled: true, intervalHours: hours }))}; Path=/; Max-Age=31536000; SameSite=Strict`);
        assert.equal(/;\s*Secure(?:;|$)/i.test(lastWrite), false);
    }
    assert.equal(harness.cookie.writes.length, ALLOWED_HOURS.length);

    assert.equal(harness.configRegistration().config.inject().setEnabled(false), true);
    assert.equal(harness.state.enabled, false);
    assert.equal(harness.state.phase, 'disabled');
    assert.deepEqual(decodeConfigCookie(harness.cookie.document.cookie), { enabled: false, intervalHours: 24 });
    assert.equal(harness.timers.pending().length, 0);
    assert.equal(harness.state.currentVersion, null);
    assert.equal(harness.state.latestVersion, null);
    assert.equal(harness.state.lastCheckedAt, null);
    assert.equal(decodeConfigCookie(harness.cookie.document.cookie).latestVersion, undefined);
    assert.equal(harness.cookie.document.cookie.includes('0.3.0'), false);
});

test('cookie save failures retain the old configuration and report configError', async () => {
    const harness = createHarness();
    harness.behavior.failWrite = true;
    const actions = harness.configRegistration().config.inject();
    assert.equal(actions.setEnabled(false), false);
    assert.equal(harness.state.enabled, true);
    assert.equal(harness.state.intervalHours, 8);
    assert.equal(harness.state.phase, 'idle');
    assert.equal(harness.state.configError, 'save-failed');
    assert.equal(harness.timers.pending()[0].delay, 30_000);
    let tree = harness.renderConfig();
    assert.ok(textContent(tree).includes(harness.dictionary('zh').configSaveFailed));
    assert.ok(contains(tree, node => node.props.role === 'alert'));

    harness.behavior.failWrite = false;
    harness.behavior.ignoreWrite = true;
    assert.equal(actions.setIntervalHours(12), false);
    assert.equal(harness.state.intervalHours, 8);
    assert.equal(harness.state.configError, 'save-failed');
    harness.behavior.ignoreWrite = false;
    assert.equal(actions.setIntervalHours(12), true);
    assert.equal(harness.state.intervalHours, 12);
    assert.equal(harness.state.configError, null);
    assert.deepEqual(decodeConfigCookie(harness.cookie.document.cookie), { enabled: true, intervalHours: 12 });
    tree = harness.renderConfig();
    assert.equal(contains(tree, node => node.props.role === 'alert'), false);

    const noDocument = createHarness({ noDocument: true });
    assert.equal(noDocument.state.enabled, true);
    assert.equal(noDocument.state.intervalHours, 8);
    assert.equal(noDocument.configRegistration().config.inject().setIntervalHours(12), false);
    assert.equal(noDocument.state.intervalHours, 8);
    assert.equal(noDocument.state.configError, 'save-failed');
    assert.equal(noDocument.state.enabled, true);
});

test('cookie getter exceptions fall back to defaults on load and preserve the old config on save read-back', async () => {
    const unreadable = createHarness({
        initialCookie: `auto_acl_update_config=${encodeURIComponent('{"enabled":false,"intervalHours":24}')}`,
        cookieBehavior: { failRead: true },
    });
    assert.deepEqual(unreadable.state, {
        enabled: true,
        intervalHours: 8,
        phase: 'idle',
        currentVersion: null,
        latestVersion: null,
        lastCheckedAt: null,
        failureReason: null,
        configError: null,
    });
    assert.equal(unreadable.cookie.writes.length, 0);
    assert.equal(unreadable.timers.pending().length, 1);
    assert.equal(unreadable.timers.pending()[0].delay, 30_000);
    assert.equal(unreadable.calls.bundles.length, 0);
    await unreadable.advance(30_000);
    assert.equal(unreadable.calls.bundles.length, 1);
    assert.equal(unreadable.calls.versions.length, 1);
    assert.equal(unreadable.state.phase, 'update-available');
    assert.equal(unreadable.timers.pending()[0].delay, 8 * HOUR);
    assert.equal(unreadable.cookie.writes.length, 0);

    const unconfirmed = createHarness({ cookieBehavior: { failReadAfterFirst: true } });
    assert.equal(unconfirmed.state.enabled, true);
    assert.equal(unconfirmed.state.intervalHours, 8);
    assert.equal(unconfirmed.state.phase, 'idle');
    assert.equal(unconfirmed.timers.pending().length, 1);
    assert.equal(unconfirmed.timers.pending()[0].delay, 30_000);
    const actions = unconfirmed.configRegistration().config.inject();
    assert.equal(actions.setIntervalHours(12), false);
    assert.equal(unconfirmed.cookie.writes.length, 1, 'the write was attempted, but its getter read-back threw');
    assert.equal(unconfirmed.state.enabled, true);
    assert.equal(unconfirmed.state.intervalHours, 8);
    assert.equal(unconfirmed.state.phase, 'idle');
    assert.equal(unconfirmed.state.configError, 'save-failed');
    assert.equal(unconfirmed.state.currentVersion, null);
    assert.equal(unconfirmed.timers.pending().length, 1);
    assert.equal(unconfirmed.timers.pending()[0].delay, 30_000);
    assert.equal(unconfirmed.calls.bundles.length, 0);
    let tree = unconfirmed.renderConfig();
    assert.ok(textContent(tree).includes(unconfirmed.dictionary('zh').configSaveFailed));
    assert.ok(contains(tree, node => node.props.role === 'alert'));
    assert.equal(actions.setEnabled(false), false);
    assert.equal(unconfirmed.state.enabled, true);
    assert.equal(unconfirmed.timers.pending().length, 1);
    await unconfirmed.advance(30_000);
    assert.equal(unconfirmed.state.enabled, true);
    assert.equal(unconfirmed.state.intervalHours, 8);
    assert.equal(unconfirmed.state.phase, 'update-available');
    assert.equal(unconfirmed.state.configError, 'save-failed');
    assert.equal(unconfirmed.timers.pending()[0].delay, 8 * HOUR, 'the old eight-hour schedule remains in force, not the unconfirmed twelve hours');
    assert.equal(unconfirmed.cookie.writes.length, 2);
    assert.equal(unconfirmed.calls.bundles.length, 1);
});

test('30 second first check, stable filtering, and every allowed periodic interval', async () => {
    for (const hours of ALLOWED_HOURS) {
        const versions = deferred();
        const callsAt = [];
        let versionCall = 0;
        const harness = createHarness({
            listVersions: () => {
                versionCall += 1;
                callsAt.push(harness.timers.now());
                if (versionCall === 1)
                    return versions.promise;
                return { ok: true, value: { status: 'listed', installed: '0.3.0', versions: [] } };
            },
        });
        harness.configRegistration().config.inject().setIntervalHours(hours);
        assert.equal(harness.timers.pending()[0].remaining, 30_000, 'initial delay is independent of interval changes');
        await harness.advance(29_999);
        assert.equal(harness.calls.bundles.length, 0);
        assert.equal(harness.calls.versions.length, 0);
        await harness.advance(1);
        assert.deepEqual(harness.calls.bundles.map(call => call), [[{ names: ['auto-acl'] }]]);
        assert.equal(harness.calls.versions.length, 1);
        assert.equal(harness.calls.versions[0][0], 'auto-acl');
        assert.deepEqual(harness.calls.versions[0][1], {});
        assert.equal(harness.calls.versions[0][2] instanceof RealAbortSignal, true);
        assert.equal(harness.calls.versions[0][2].aborted, false);
        assert.equal(harness.state.phase, 'checking');
        assert.equal(harness.timers.pending().length, 0);
        assert.equal(callsAt.length, 1);
        versions.resolve({
            ok: true,
            value: {
                status: 'listed',
                installed: '0.2.0',
                versions: [{ version: '0.3.0', bundle: true, prerelease: false }],
            },
        });
        await harness.settle();
        assert.deepEqual(harness.state, {
            enabled: true,
            intervalHours: hours,
            phase: 'update-available',
            currentVersion: '0.2.0',
            latestVersion: '0.3.0',
            lastCheckedAt: 30_000,
            failureReason: null,
            configError: null,
        });
        assert.equal(harness.timers.pending().length, 1);
        assert.equal(harness.timers.pending()[0].delay, hours * HOUR);
        assert.equal(harness.timers.pending()[0].due, 30_000 + hours * HOUR);
        const beforeSecond = harness.calls.bundles.length;
        await harness.advance(hours * HOUR - 1);
        assert.equal(harness.calls.bundles.length, beforeSecond);
        await harness.advance(1);
        assert.equal(harness.calls.bundles.length, beforeSecond + 1);
        await harness.settle();
        assert.equal(harness.state.phase, 'up-to-date');
        assert.equal(harness.state.latestVersion, null);
        assert.equal(harness.state.lastCheckedAt, 30_000 + hours * HOUR);
        assert.equal(harness.timers.pending()[0].delay, hours * HOUR);
        assert.deepEqual(harness.calls.versions.map(call => call[0]), ['auto-acl', 'auto-acl']);
    }
});

test('a pending check is never re-entered and failures wait one full interval', async () => {
    const pending = deferred();
    let call = 0;
    const harness = createHarness({
        listBundles: () => {
            call += 1;
            return call === 1 ? pending.promise : { ok: true, value: [{ name: 'auto-acl', installed: true, version: '0.2.0', update: 'registry' }] };
        },
        listVersions: () => ({ ok: false, error: { message: 'network offline' } }),
    });
    await harness.advance(30_000);
    assert.equal(harness.state.phase, 'checking');
    assert.equal(harness.calls.bundles.length, 1);
    await harness.advance(24 * HOUR);
    assert.equal(harness.calls.bundles.length, 1, 'no overlapping check while listBundles is unsettled');
    pending.resolve({ ok: true, value: [{ name: 'auto-acl', installed: true, version: '0.2.0', update: 'registry' }] });
    await harness.settle();
    assert.equal(harness.state.phase, 'error');
    assert.equal(harness.state.currentVersion, '0.2.0');
    assert.equal(harness.state.latestVersion, null);
    assert.equal(harness.state.failureReason, 'remote-error: network offline');
    assert.equal(harness.state.lastCheckedAt, 30_000 + 24 * HOUR);
    const checkedAt = harness.state.lastCheckedAt;
    assert.equal(harness.timers.pending().length, 1);
    assert.equal(harness.timers.pending()[0].delay, 8 * HOUR);
    await harness.advance(8 * HOUR - 1);
    assert.equal(harness.calls.bundles.length, 1);
    assert.equal(harness.state.lastCheckedAt, checkedAt);
    await harness.advance(1);
    await harness.settle();
    assert.equal(harness.calls.bundles.length, 2);
    assert.equal(harness.calls.versions.length, 2);
    assert.equal(harness.state.phase, 'error');
    assert.equal(harness.state.failureReason, 'remote-error: network offline');
});

test('interval changes keep the initial delay, reschedule periodic waits, and apply to in-flight completion', async () => {
    const versions = deferred();
    const secondVersions = deferred();
    let versionCalls = 0;
    const harness = createHarness({
        listVersions: () => {
            versionCalls += 1;
            if (versionCalls === 1)
                return versions.promise;
            if (versionCalls === 2)
                return secondVersions.promise;
            return { ok: true, value: { status: 'listed', installed: '0.2.0', versions: [] } };
        },
    });
    const actions = harness.configRegistration().config.inject();
    assert.equal(actions.setIntervalHours(4), true);
    assert.equal(harness.timers.pending()[0].due, 30_000);
    await harness.advance(30_000);
    assert.equal(harness.state.phase, 'checking');
    assert.equal(harness.timers.pending().length, 0);
    await harness.advance(1_000);
    assert.equal(actions.setIntervalHours(12), true);
    assert.equal(harness.calls.versions[0][2].aborted, false);
    assert.equal(harness.timers.pending().length, 0);
    versions.resolve({ ok: true, value: { status: 'listed', installed: '0.2.0', versions: [{ version: '0.3.0', bundle: true, prerelease: false }] } });
    await harness.settle();
    assert.equal(harness.state.intervalHours, 12);
    assert.equal(harness.state.phase, 'update-available');
    assert.equal(harness.timers.pending()[0].delay, 12 * HOUR);
    assert.equal(harness.timers.pending()[0].due, harness.timers.now() + 12 * HOUR);

    await harness.advance(5_000);
    assert.equal(harness.calls.versions.length, 1, 'interval change never checks immediately');
    assert.equal(actions.setIntervalHours(6), true);
    assert.equal(harness.timers.pending().length, 1);
    assert.equal(harness.timers.pending()[0].delay, 6 * HOUR);
    assert.equal(harness.timers.pending()[0].due, harness.timers.now() + 6 * HOUR);
    assert.equal(harness.calls.versions.length, 1);
    await harness.advance(6 * HOUR - 1);
    assert.equal(harness.calls.versions.length, 1);
    await harness.advance(1);
    assert.equal(harness.calls.versions.length, 2);
    assert.equal(harness.state.phase, 'checking');
    secondVersions.resolve({ ok: true, value: { status: 'listed', installed: '0.2.0', versions: [{ version: '0.3.0', bundle: true, prerelease: false }] } });
    await harness.settle();
    assert.equal(harness.timers.pending()[0].delay, 6 * HOUR);
});

test('disabling aborts and clears results; re-enabling and a fresh Client start again with 30 seconds', async () => {
    const firstVersions = deferred();
    let calls = 0;
    const harness = createHarness({
        listVersions: () => {
            calls += 1;
            return calls === 1 ? firstVersions.promise : { ok: true, value: { status: 'listed', installed: '0.2.0', versions: [] } };
        },
    });
    const actions = harness.configRegistration().config.inject();
    await harness.advance(30_000);
    assert.equal(harness.state.phase, 'checking');
    const signal = harness.calls.versions[0][2];
    await harness.advance(1_000);
    assert.equal(actions.setEnabled(false), true);
    assert.equal(signal.aborted, true);
    assert.equal(harness.state.phase, 'disabled');
    assert.deepEqual(harness.state, {
        enabled: false,
        intervalHours: 8,
        phase: 'disabled',
        currentVersion: null,
        latestVersion: null,
        lastCheckedAt: null,
        failureReason: null,
        configError: null,
    });
    assert.equal(harness.timers.pending().length, 0);
    firstVersions.resolve({ ok: true, value: { status: 'listed', installed: '0.2.0', versions: [{ version: '0.3.0', bundle: true, prerelease: false }] } });
    await harness.settle();
    assert.equal(harness.state.phase, 'disabled');
    assert.equal(harness.timers.pending().length, 0);
    await harness.advance(24 * HOUR);
    assert.equal(harness.calls.bundles.length, 1);

    assert.equal(actions.setEnabled(true), true);
    assert.equal(harness.state.phase, 'idle');
    assert.equal(harness.timers.pending().length, 1);
    assert.equal(harness.timers.pending()[0].delay, 30_000);
    await harness.advance(30_000);
    await harness.settle();
    assert.equal(harness.calls.bundles.length, 2);
    assert.equal(harness.state.phase, 'up-to-date');

    const cookieBeforeRestart = harness.cookie.document.cookie;
    const restarted = createHarness({ initialCookie: cookieBeforeRestart });
    assert.equal(restarted.state.phase, 'idle');
    assert.equal(restarted.state.currentVersion, null);
    assert.equal(restarted.state.latestVersion, null);
    assert.equal(restarted.state.lastCheckedAt, null);
    assert.equal(restarted.state.failureReason, null);
    assert.equal(restarted.calls.bundles.length, 0);
    assert.equal(restarted.timers.pending()[0].delay, 30_000);
    await restarted.advance(30_000);
    assert.equal(restarted.calls.bundles.length, 1);
    assert.equal(restarted.state.phase, 'update-available');
    assert.equal(restarted.cookie.document.cookie, cookieBeforeRestart);
});

test('dispose releases timers, abortable requests, subscriptions, permissions, slots, and locale', async () => {
    const idle = createHarness();
    assert.equal(idle.timers.pending().length, 1);
    idle.dispose();
    assert.equal(idle.timers.pending().length, 0);
    assert.equal(idle.calls.bundles.length, 0);
    await idle.advance(48 * HOUR);
    assert.equal(idle.calls.bundles.length, 0);

    const pending = deferred();
    const harness = createHarness({ listVersions: () => pending.promise });
    const face = harness.configRegistration().config.inject();
    let notifications = 0;
    const unsubscribe = face.hooks.updateState.subscribe(() => { notifications += 1; });
    unsubscribe();
    let liveNotifications = 0;
    const stop = face.hooks.updateState.subscribe(() => { liveNotifications += 1; });
    await harness.advance(30_000);
    assert.equal(harness.state.phase, 'checking');
    const signal = harness.calls.versions[0][2];
    assert.ok(liveNotifications > 0);
    harness.dispose();
    assert.equal(signal.aborted, true);
    assert.equal(harness.timers.pending().length, 0);
    assert.equal(harness.registrationsActive.length, 0);
    assert.equal(harness.calls.locale[0].active, false);
    assert.equal(harness.watcherRecords.every(record => !record.active), true);
    assert.equal(harness.state.phase, 'disabled');
    assert.equal(harness.state.currentVersion, null);
    const notificationsAtDispose = liveNotifications;
    pending.resolve({ ok: true, value: { status: 'listed', installed: '0.2.0', versions: [{ version: '0.9.0', bundle: true, prerelease: false }] } });
    await harness.settle();
    assert.equal(harness.state.phase, 'disabled');
    assert.equal(harness.state.latestVersion, null);
    assert.equal(liveNotifications, notificationsAtDispose);
    assert.equal(harness.timers.pending().length, 0);
    harness.emitChanged({});
    assert.equal(liveNotifications, notificationsAtDispose);
    stop();
    harness.dispose();
});

test('both permission grants are required; revocation aborts and clearing results; restore uses a fresh 30 seconds', async () => {
    const denied = createHarness({ access: { bundles: false, versions: false } });
    assert.equal(denied.state.phase, 'unavailable');
    assert.equal(denied.state.failureReason, 'permission-denied');
    assert.equal(denied.timers.pending().length, 0);
    await denied.advance(48 * HOUR);
    assert.equal(denied.calls.bundles.length, 0);
    assert.equal(denied.calls.versions.length, 0);
    denied.setAccess('bundles', true);
    assert.equal(denied.timers.pending().length, 0);
    assert.equal(denied.state.phase, 'unavailable');
    await denied.advance(48 * HOUR);
    assert.equal(denied.calls.versions.length, 0);
    denied.setAccess('versions', true);
    assert.equal(denied.state.phase, 'idle');
    assert.equal(denied.timers.pending()[0].delay, 30_000);
    assert.equal(denied.calls.bundles.length, 0);
    await denied.advance(30_000);
    assert.equal(denied.calls.bundles.length, 1);
    assert.equal(denied.calls.versions.length, 1);

    const pending = deferred();
    let versionCalls = 0;
    const harness = createHarness({
        listVersions: () => {
            versionCalls += 1;
            return versionCalls === 1 ? pending.promise : { ok: true, value: { status: 'listed', installed: '0.2.0', versions: [] } };
        },
    });
    await harness.advance(30_000);
    const oldSignal = harness.calls.versions[0][2];
    assert.equal(harness.state.phase, 'checking');
    harness.setAccess('versions', false);
    assert.equal(oldSignal.aborted, true);
    assert.equal(harness.state.phase, 'unavailable');
    assert.equal(harness.state.failureReason, 'permission-denied');
    assert.equal(harness.state.currentVersion, null);
    assert.equal(harness.timers.pending().length, 0);
    pending.resolve({ ok: true, value: { status: 'listed', installed: '0.2.0', versions: [{ version: '0.9.0', bundle: true, prerelease: false }] } });
    await harness.settle();
    assert.equal(harness.state.phase, 'unavailable');
    assert.equal(harness.state.latestVersion, null);
    await harness.advance(24 * HOUR);
    assert.equal(harness.calls.bundles.length, 1);
    harness.setAccess('versions', true);
    assert.equal(harness.state.phase, 'idle');
    assert.equal(harness.timers.pending()[0].delay, 30_000);
    await harness.advance(30_000);
    await harness.settle();
    assert.equal(harness.calls.bundles.length, 2);
    assert.equal(harness.state.phase, 'up-to-date');

    const bundles = deferred();
    const duringBundles = createHarness({ listBundles: () => bundles.promise });
    await duringBundles.advance(30_000);
    assert.equal(duringBundles.calls.bundles.length, 1);
    duringBundles.setAccess('bundles', false);
    assert.equal(duringBundles.state.phase, 'unavailable');
    assert.equal(duringBundles.state.failureReason, 'permission-denied');
    bundles.resolve({ ok: true, value: [{ name: 'auto-acl', installed: true, version: '0.2.0', update: 'registry' }] });
    await duringBundles.settle();
    assert.equal(duringBundles.calls.versions.length, 0);
    assert.equal(duringBundles.state.phase, 'unavailable');
    assert.equal(duringBundles.timers.pending().length, 0);
});

test('stable version selection excludes every ineligible entry and an empty eligible set is up to date', async () => {
    const mixed = createHarness({
        listVersions: () => ({
            ok: true,
            value: {
                status: 'listed',
                installed: '0.2.0',
                versions: [
                    { version: '0.9.0-beta.1', bundle: true, prerelease: true },
                    { version: '0.8.0', bundle: true, prerelease: false, deprecated: 'superseded' },
                    { version: '0.7.0', bundle: true, prerelease: false, deprecated: null },
                    { version: '0.6.0', bundle: true, prerelease: false, incompatible: { name: 'dsh' } },
                    { version: '0.5.0', bundle: true, prerelease: false, incompatible: null },
                    { version: '0.4.0', bundle: false, prerelease: false },
                    { version: '0.3.4', bundle: true, prerelease: false, tags: [] },
                    { version: '0.3.2', bundle: true, prerelease: false },
                ],
            },
        }),
    });
    await mixed.advance(30_000);
    assert.equal(mixed.state.phase, 'update-available');
    assert.equal(mixed.state.latestVersion, '0.3.4', 'first eligible in newest-to-oldest service order');
    assert.equal(mixed.state.currentVersion, '0.2.0');
    assert.equal(mixed.state.lastCheckedAt, 30_000);
    assert.equal(mixed.state.failureReason, null);
    assert.equal(mixed.timers.pending()[0].delay, 8 * HOUR);

    const none = createHarness({
        listVersions: () => ({
            ok: true,
            value: {
                status: 'listed',
                installed: '0.2.0',
                versions: [
                    { version: '0.9.0-beta.1', bundle: true, prerelease: true },
                    { version: '0.8.0', bundle: true, prerelease: false, deprecated: 'yes' },
                    { version: '0.7.0', bundle: true, prerelease: false, incompatible: {} },
                    { version: '0.6.0', bundle: false, prerelease: false },
                ],
            },
        }),
    });
    await none.advance(30_000);
    assert.equal(none.state.phase, 'up-to-date');
    assert.equal(none.state.latestVersion, null);
    assert.equal(none.state.failureReason, null);
    assert.equal(none.state.lastCheckedAt, 30_000);

    const empty = createHarness({
        listVersions: () => ({ ok: true, value: { status: 'listed', installed: '0.2.0', versions: [] } }),
    });
    await empty.advance(30_000);
    assert.equal(empty.state.phase, 'up-to-date');
    assert.equal(empty.state.currentVersion, '0.2.0');
    assert.equal(empty.state.latestVersion, null);
});

test('file installations, missing bundles, refusals, and malformed or failed responses never look up to date', async () => {
    const file = createHarness({
        listBundles: () => ({ ok: true, value: [{ name: 'auto-acl', installed: true, version: '0.1.1', update: undefined, source: 'file:C:/tmp/auto-acl.tgz' }] }),
    });
    await file.advance(30_000);
    assert.equal(file.state.phase, 'unavailable');
    assert.equal(file.state.failureReason, 'not-registry');
    assert.equal(file.state.currentVersion, '0.1.1');
    assert.equal(file.state.latestVersion, null);
    assert.equal(file.state.lastCheckedAt, 30_000);
    assert.equal(file.calls.bundles.length, 1);
    assert.equal(file.calls.versions.length, 0, 'listVersions is skipped for non-registry installs');
    assert.equal(file.timers.pending()[0].delay, 8 * HOUR);

    const missing = createHarness({ listBundles: () => ({ ok: true, value: [{ name: 'someone-else', installed: true, update: 'registry' }] }) });
    await missing.advance(30_000);
    assert.equal(missing.state.phase, 'unavailable');
    assert.equal(missing.state.failureReason, 'not-installed');
    assert.equal(missing.calls.versions.length, 0);

    const cases = [
        {
            name: 'bundle ok:false',
            harness: createHarness({ listBundles: () => ({ ok: false, error: { message: 'host denied bundles' } }) }),
            expected: ['remote-error: host denied bundles'],
            versions: 0,
        },
        {
            name: 'bundle thrown',
            harness: createHarness({ listBundles: () => { throw new Error('socket closed'); } }),
            expected: ['request-failed: socket closed'],
            versions: 0,
        },
        {
            name: 'bundle malformed',
            harness: createHarness({ listBundles: () => ({ ok: true, value: null }) }),
            expected: ['invalid-response'],
            versions: 0,
        },
        {
            name: 'versions ok:false',
            harness: createHarness({ listVersions: () => ({ ok: false, error: { message: 'permission changed' } }) }),
            expected: ['remote-error: permission changed'],
            versions: 1,
        },
        {
            name: 'versions reject',
            harness: createHarness({ listVersions: () => Promise.reject(new Error('registry unreachable')) }),
            expected: ['request-failed: registry unreachable'],
            versions: 1,
        },
        {
            name: 'business refusal',
            harness: createHarness({
                listVersions: () => ({ ok: true, value: { status: 'refused', problem: 'network', reason: 'offline mirrors', attempts: [] } }),
            }),
            expected: ['refused: network: offline mirrors'],
            versions: 1,
        },
        {
            name: 'malformed listed data',
            harness: createHarness({ listVersions: () => ({ ok: true, value: { status: 'listed', installed: '0.2.0', versions: 'bad' } }) }),
            expected: ['invalid-response'],
            versions: 1,
        },
    ];
    for (const item of cases) {
        await item.harness.advance(30_000);
        assert.equal(item.harness.state.phase, 'error', item.name);
        assert.equal(item.harness.state.latestVersion, null, item.name);
        assert.equal(item.harness.state.failureReason, item.expected[0], item.name);
        assert.equal(item.harness.state.lastCheckedAt, 30_000, item.name);
        assert.equal(item.harness.calls.versions.length, item.versions, item.name);
        assert.equal(item.harness.timers.pending().length, 1, item.name);
        assert.equal(item.harness.timers.pending()[0].delay, 8 * HOUR, item.name);
        assert.ok(['error', 'unavailable'].includes(item.harness.state.phase), item.name);
        assert.equal(item.harness.calls.forbidden.length, 0, item.name);
    }
});

test('plugin-manager/changed only invalidates memory; it never triggers a check or writes the cookie', async () => {
    const pending = deferred();
    let versionCalls = 0;
    const harness = createHarness({
        listVersions: () => {
            versionCalls += 1;
            return versionCalls === 1 ? pending.promise : { ok: true, value: { status: 'listed', installed: '0.2.0', versions: [] } };
        },
    });
    await harness.advance(30_000);
    const signal = harness.calls.versions[0][2];
    const writesBefore = harness.cookie.writes.length;
    const cookieBefore = harness.cookie.document.cookie;
    const remoteBefore = harness.calls.bundles.length;
    harness.emitChanged({ arbitrary: 'payload without package name' });
    assert.equal(signal.aborted, true);
    assert.equal(harness.state.phase, 'idle');
    assert.equal(harness.state.currentVersion, null);
    assert.equal(harness.state.latestVersion, null);
    assert.equal(harness.state.lastCheckedAt, null);
    assert.equal(harness.state.failureReason, null);
    assert.equal(harness.calls.bundles.length, remoteBefore);
    assert.equal(harness.cookie.writes.length, writesBefore);
    assert.equal(harness.cookie.document.cookie, cookieBefore);
    assert.equal(harness.timers.pending().length, 1);
    assert.equal(harness.timers.pending()[0].delay, 8 * HOUR, 'invalidated run schedules the next normal period, not an immediate retry');
    pending.resolve({ ok: true, value: { status: 'listed', installed: '0.2.0', versions: [{ version: '0.9.0', bundle: true, prerelease: false }] } });
    await harness.settle();
    assert.equal(harness.state.phase, 'idle');
    assert.equal(harness.state.latestVersion, null);
    assert.equal(harness.timers.pending()[0].delay, 8 * HOUR);

    const waiting = createHarness();
    await waiting.advance(30_000);
    assert.equal(waiting.state.phase, 'update-available');
    const dueBefore = waiting.timers.pending()[0].due;
    const callsBefore = waiting.calls.bundles.length;
    waiting.emitChanged();
    assert.equal(waiting.state.phase, 'idle');
    assert.equal(waiting.state.latestVersion, null);
    assert.equal(waiting.state.currentVersion, null);
    assert.equal(waiting.state.lastCheckedAt, null);
    assert.equal(waiting.timers.pending()[0].due, dueBefore, 'an already queued periodic timer is not reset');
    assert.equal(waiting.calls.bundles.length, callsBefore);
    await waiting.advance(8 * HOUR);
    assert.equal(waiting.calls.bundles.length, callsBefore + 1);
    assert.equal(waiting.state.phase, 'update-available');
});

function optionValues(tree) {
    return allElements(tree).filter(node => node.type === 'option').map(node => String(node.props.value));
}

test('configuration UI has only accessible switch/select controls, status fields, and localized failures', async () => {
    const harness = createHarness();
    let tree = harness.renderConfig();
    assert.equal(tree.type, 'section');
    assert.equal(textContent(tree).includes(harness.dictionary('zh').title), true);
    assert.equal(textContent(tree).includes(harness.dictionary('zh').phaseIdle), true);
    assert.equal(contains(tree, node => node.type === 'button' || node.props.role === 'button' || node.props.type === 'submit'), false);
    assert.equal(contains(tree, node => /^(重新检查|立即更新|检查更新|更新到.*|更新|立即检查)$/.test(textContent(node).trim())), false);
    const toggle = allElements(tree).find(node => node.type === 'input');
    assert.equal(toggle.props.type, 'checkbox');
    assert.equal(toggle.props.role, 'switch');
    assert.equal(toggle.props.checked, true);
    const select = allElements(tree).find(node => node.type === 'select');
    assert.deepEqual(optionValues(tree), ['4', '6', '8', '12', '24']);
    assert.equal(select.props.value, '8');

    await harness.advance(30_000);
    tree = harness.renderConfig();
    const rendered = textContent(tree);
    assert.ok(rendered.includes('可更新到 0.3.0'));
    assert.ok(rendered.includes('0.2.0'));
    assert.ok(rendered.includes('0.3.0'));
    assert.ok(rendered.includes(String(new RealDate(30_000).toLocaleString())));
    assert.equal(allElements(tree).find(node => node.type === 'input').props.checked, true);
    assert.equal(allElements(tree).find(node => node.type === 'select').props.value, '8');

    const actions = harness.configRegistration().config.inject();
    allElements(tree).find(node => node.type === 'select').props.onChange({ target: { value: '12' } });
    assert.equal(harness.state.intervalHours, 12);
    allElements(tree).find(node => node.type === 'input').props.onChange({ target: { checked: false } });
    assert.equal(harness.state.enabled, false);
    tree = harness.renderConfig();
    const disabledText = textContent(tree);
    assert.ok(disabledText.includes('自动检查已关闭'));
    assert.equal(disabledText.includes('可更新到'), false);
    assert.equal(disabledText.includes('已是最新'), false);
    assert.equal(allElements(tree).find(node => node.type === 'input').props.checked, false);
    assert.equal(actions.setEnabled(true), true);
    harness.behavior.failWrite = true;
    tree = harness.renderConfig();
    assert.equal(textContent(tree).includes('配置未保存'), false);
    allElements(tree).find(node => node.type === 'select').props.onChange({ target: { value: '4' } });
    tree = harness.renderConfig();
    assert.ok(textContent(tree).includes('配置未保存'));
    assert.equal(harness.state.intervalHours, 12);
    harness.behavior.failWrite = false;
    tree = harness.renderConfig(harness.translator ? { t: harness.translator('en'), view: 'page' } : { view: 'page' });
    assert.ok(textContent(tree).includes('Automatic update checks'));
    assert.ok(textContent(tree).includes('Configuration not saved'));
    assert.equal(harness.renderConfig({ view: 'summary' }), null);

    const errorHarness = createHarness({ listVersions: () => ({ ok: true, value: { status: 'refused', problem: 'network', reason: 'offline mirrors', attempts: [] } }) });
    await errorHarness.advance(30_000);
    const errorTree = errorHarness.renderConfig();
    assert.ok(textContent(errorTree).includes('检查失败'));
    assert.ok(textContent(errorTree).includes('refused: network: offline mirrors'));
    const unavailableHarness = createHarness({ listBundles: () => ({ ok: true, value: [{ name: 'auto-acl', installed: true, version: '0.1.1' }] }) });
    await unavailableHarness.advance(30_000);
    const unavailableTree = unavailableHarness.renderConfig();
    assert.ok(textContent(unavailableTree).includes('无法自动检查'));
    assert.ok(textContent(unavailableTree).includes('当前安装不是 registry 安装'));
    assert.equal(unavailableTree.type, 'section');
});

test('detail badge is a read-only span only for the auto-acl bundle and reflects state without stale results', async () => {
    const pending = deferred();
    let call = 0;
    const harness = createHarness({
        listVersions: () => {
            call += 1;
            if (call === 1)
                return pending.promise;
            return { ok: true, value: { status: 'listed', installed: '0.2.0', versions: [{ version: '0.3.0', bundle: true, prerelease: false }] } };
        },
    });
    const subject = { kind: 'bundle', pkg: { name: 'auto-acl', version: '0.2.0' } };
    for (const other of [
        { kind: 'bundle', pkg: { name: 'another-plugin' } },
        { kind: 'row', pkg: { name: 'auto-acl' }, row: { rowId: 'x' } },
        { kind: 'item', id: 'auto-acl' },
        { kind: 'bundle' },
        null,
        undefined,
    ]) {
        assert.equal(harness.renderBadge(other), null);
    }
    const expectBadge = (tree, expected) => {
        assert.equal(tree.type, 'span');
        assert.equal(tree.props.role, 'status');
        assert.equal(tree.props['aria-live'], 'polite');
        assert.equal(tree.props['aria-label'], undefined, 'a fixed aria-label must not mask the dynamic status text');
        assert.equal(accessibleName(tree), expected);
        assert.equal(contains(tree, node => node.type === 'button' || node.props.role === 'button'), false);
    };
    let badge = harness.renderBadge(subject);
    expectBadge(badge, '等待首次检查');

    await harness.advance(30_000);
    badge = harness.renderBadge(subject);
    expectBadge(badge, '正在检查');
    pending.resolve({ ok: true, value: { status: 'listed', installed: '0.2.0', versions: [{ version: '0.3.0', bundle: true, prerelease: false }] } });
    await harness.settle();
    assert.equal(accessibleName(harness.renderBadge(subject)), '可更新到 0.3.0');
    expectBadge(harness.renderBadge(subject), '可更新到 0.3.0');

    harness.emitChanged();
    expectBadge(harness.renderBadge(subject), '等待首次检查');
    harness.configRegistration().config.inject().setEnabled(false);
    expectBadge(harness.renderBadge(subject, { t: harness.translator('en') }), 'Automatic checks are off');
    assert.equal(textContent(harness.renderBadge(subject, { t: harness.translator('en') })).includes('Update available'), false);
    assert.equal(textContent(harness.renderBadge(subject, { t: harness.translator('en') })).includes('Up to date'), false);
    harness.configRegistration().config.inject().setEnabled(true);
    assert.equal(harness.timers.pending()[0].delay, 30_000);
    await harness.advance(30_000);
    expectBadge(harness.renderBadge(subject), '可更新到 0.3.0');

    const upToDate = createHarness({ listVersions: () => ({ ok: true, value: { status: 'listed', installed: '0.2.0', versions: [] } }) });
    await upToDate.advance(30_000);
    expectBadge(upToDate.renderBadge(subject), '已是最新');
    const failed = createHarness({ listVersions: () => ({ ok: false, error: { message: 'offline' } }) });
    await failed.advance(30_000);
    expectBadge(failed.renderBadge(subject), '检查失败');
    const unavailable = createHarness({ access: { bundles: false, versions: false } });
    expectBadge(unavailable.renderBadge(subject), '无法自动检查');
    assert.equal(unavailable.calls.versions.length, 0);
    expectBadge(harness.renderBadge(subject, { t: harness.translator('en') }), 'Update available: 0.3.0');
});
