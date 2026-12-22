import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const POWERSHELL = path.join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
);
const FIXTURE = fileURLToPath(new URL('./fixtures/workspace-acl-native.ps1', import.meta.url));

function runNativeMode(mode) {
    const env = { ...process.env, AUTO_ACL_REPO: REPO };
    delete env.PSModulePath;
    const result = spawnSync(
        POWERSHELL,
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', FIXTURE, '-Mode', mode],
        { encoding: 'utf8', env, windowsHide: true, timeout: 300_000, maxBuffer: 8 * 1024 * 1024 },
    );
    if (result.error)
        throw result.error;
    if (result.status !== 0) {
        throw new Error(`native ${mode} fixture failed (exit ${result.status}): ${(result.stderr || result.stdout || '').trim()}`);
    }
    const parsed = JSON.parse(result.stdout.trim());
    assert.equal(parsed.mode, mode);
    assert.equal(parsed.ok, true);
    return parsed;
}

for (const mode of ['AI', 'P', 'PAI']) {
    test(`native ${mode} baseline: deliberate verification failure rolls back with exact raw readback, then valid write verifies`, { skip: process.platform !== 'win32', timeout: 300_000 }, () => {
        const parsed = runNativeMode(mode);
        assert.equal(parsed.rollbackRestored, true);
        assert.equal(parsed.afterAces, parsed.beforeAces + 1);
    });
}

test('native read-only handle: write and rollback refusal report rollback failed, original error, and uncertain state without changing the ACL', { skip: process.platform !== 'win32', timeout: 300_000 }, () => {
    const parsed = runNativeMode('ReadOnly');
    assert.match(parsed.message, /rollback failed/);
});
