import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const CLIENT_PATH = path.join(ROOT, 'online-update', 'client.js');
const SOURCE = fs.readFileSync(CLIENT_PATH, 'utf8');

function loadClient() {
    const registrations = [];
    const forbiddenGlobals = [];
    const windowAccesses = [];
    const loaderAccesses = [];
    let loadCalls = 0;

    const loader = new Proxy(Object.create(null), {
        get(_target, property) {
            loaderAccesses.push(String(property));
            if (property !== 'load')
                throw new Error(`unexpected loader member: ${String(property)}`);
            return plugin => {
                loadCalls += 1;
                registrations.push(plugin);
            };
        },
    });
    const fakeWindow = new Proxy(Object.create(null), {
        get(_target, property) {
            windowAccesses.push(String(property));
            if (property !== '__ModuleLoader__')
                throw new Error(`unexpected window member: ${String(property)}`);
            return loader;
        },
    });

    const sandbox = { window: fakeWindow };
    for (const name of [
        'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'setImmediate', 'queueMicrotask',
        'requestAnimationFrame', 'cancelAnimationFrame', 'AbortController', 'AbortSignal', 'fetch',
        'XMLHttpRequest', 'WebSocket', 'document', 'localStorage', 'sessionStorage', 'require', 'process',
    ]) {
        Object.defineProperty(sandbox, name, {
            enumerable: false,
            get() {
                forbiddenGlobals.push(name);
                throw new Error(`unexpected global access: ${name}`);
            },
        });
    }

    vm.runInNewContext(SOURCE, vm.createContext(sandbox), { filename: CLIENT_PATH });
    return { registrations, loaderAccesses, windowAccesses, forbiddenGlobals, loadCalls: () => loadCalls };
}

test('module loader registers only id auto-acl with a zero-argument factory', () => {
    const harness = loadClient();
    assert.equal(harness.loadCalls(), 1);
    assert.equal(harness.registrations.length, 1);
    const plugin = harness.registrations[0];
    assert.deepEqual(Object.keys(plugin).sort(), ['factory', 'id']);
    assert.equal(plugin.id, 'auto-acl');
    assert.equal(typeof plugin.factory, 'function');
    assert.equal(plugin.factory.length, 0);
    assert.deepEqual(harness.windowAccesses, ['__ModuleLoader__']);
    assert.deepEqual(harness.loaderAccesses, ['load']);
    assert.deepEqual(harness.forbiddenGlobals, []);
});

test('factory and apply are inert against trapped contexts and repeated calls', () => {
    const harness = loadClient();
    const plugin = harness.registrations[0];
    const traps = [];
    const trapped = new Proxy(function trappedContext() {}, {
        get(_target, property) { traps.push(`get:${String(property)}`); return undefined; },
        set(_target, property) { traps.push(`set:${String(property)}`); return false; },
        has(_target, property) { traps.push(`has:${String(property)}`); return false; },
        ownKeys() { traps.push('ownKeys'); return []; },
        getOwnPropertyDescriptor(_target, property) { traps.push(`getOwnPropertyDescriptor:${String(property)}`); return undefined; },
        defineProperty(_target, property) { traps.push(`defineProperty:${String(property)}`); return false; },
        deleteProperty(_target, property) { traps.push(`deleteProperty:${String(property)}`); return false; },
        getPrototypeOf() { traps.push('getPrototypeOf'); return null; },
        setPrototypeOf() { traps.push('setPrototypeOf'); return false; },
        preventExtensions() { traps.push('preventExtensions'); return false; },
        isExtensible() { traps.push('isExtensible'); return false; },
        apply() { traps.push('apply'); throw new Error('fake context must not be invoked'); },
        construct() { traps.push('construct'); throw new Error('fake context must not be constructed'); },
    });

    for (let attempt = 0; attempt < 3; attempt += 1) {
        const instance = Reflect.apply(plugin.factory, trapped, [trapped]);
        assert.deepEqual(Object.keys(instance).sort(), ['apply', 'inject']);
        assert.equal(Array.isArray(instance.inject), true);
        assert.equal(instance.inject.length, 0);
        assert.equal(typeof instance.apply, 'function');
        assert.equal(instance.apply.length, 0);
        assert.equal(Reflect.apply(instance.apply, trapped, [trapped]), undefined);
        assert.equal(instance.apply.call(trapped), undefined);
    }
    assert.deepEqual(traps, []);
    assert.deepEqual(harness.windowAccesses, ['__ModuleLoader__']);
    assert.deepEqual(harness.loaderAccesses, ['load']);
    assert.deepEqual(harness.forbiddenGlobals, []);
    assert.equal(harness.loadCalls(), 1);
});

test('runtime source contains only the inert module and no former update, UI, storage, or side-effect code', () => {
    const forbidden = [
        'require', 'ctx.', 'slots', 'locale', 'remote', 'remoteAccess', 'timer', 'interval', 'cookie',
        'localStorage', 'sessionStorage', 'storage', 'fetch', 'XHR', 'XMLHttpRequest', 'WebSocket',
        'listBundles', 'listVersions', 'updateBundle', 'installBundle', 'removeBundle', 'cancelInstall',
        'pluginManager', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'AbortController',
        'document', 'React', 'createElement', 'useState', 'useUpdateState', 'autoAclUpdate', 'plugins.',
        'button', 'badge', 'toast', 'enabled', 'intervalHours', 'updateState',
    ];
    for (const token of forbidden)
        assert.equal(SOURCE.toLowerCase().includes(token.toLowerCase()), false, `runtime source must not contain ${token}`);
    assert.equal(/\bexport\b|\bimport\b/.test(SOURCE), false);
    assert.equal(/\bimport\s*\(/.test(SOURCE), false);
    assert.equal(/\bclass\b|\bnew\b|\basync\b|\bawait\b|\byield\b/.test(SOURCE), false);
    assert.equal(/=>/.test(SOURCE), false, 'module needs no callbacks or task registration');
    assert.equal(/\bif\b|\bfor\b|\bwhile\b|\bswitch\b|\btry\b|\bcatch\b/.test(SOURCE), false);
    assert.equal(/\bglobalThis\b|\bprocess\b|\bmodule\.exports\b/.test(SOURCE), false);
    assert.equal(/https?:\/\//i.test(SOURCE), false);
    assert.equal(SOURCE.includes('window.__ModuleLoader__.load'), true);
    assert.equal(SOURCE.includes('inject: []'), true);
    assert.equal(/apply\(\)\s*\{\s*\}/.test(SOURCE), true);
    assert.ok(SOURCE.length < 250, 'runtime remains a minimal compatibility module');
});

test('online-update contains only the single regular runtime file client.js', () => {
    const runtimeDirectory = path.join(ROOT, 'online-update');
    assert.deepEqual(fs.readdirSync(runtimeDirectory).sort(), ['client.js']);
    assert.equal(fs.statSync(CLIENT_PATH).isFile(), true);
    assert.equal(fs.statSync(runtimeDirectory).isDirectory(), true);
    assert.ok(SOURCE.trim().startsWith('(function () {'));
    assert.ok(SOURCE.trim().endsWith('})();'));
});
