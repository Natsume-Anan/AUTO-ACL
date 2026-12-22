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
const HARNESS = fileURLToPath(new URL('./fixtures/workspace-acl-decisions.ps1', import.meta.url));

function runDecisionHarness() {
    const env = { ...process.env, AUTO_ACL_REPO: REPO };
    delete env.PSModulePath;
    const result = spawnSync(
        POWERSHELL,
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', HARNESS],
        { encoding: 'utf8', env, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
    );
    if (result.error)
        throw result.error;
    if (result.status !== 0) {
        throw new Error(`decision harness failed (exit ${result.status}): ${(result.stderr || result.stdout || '').trim()}`);
    }
    let parsed;
    try {
        parsed = JSON.parse(result.stdout.trim());
    } catch (error) {
        throw new Error(`decision harness returned invalid JSON: ${error.message}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
    }
    return parsed;
}

test('raw DACL decisions, mutations, and verification (in-memory PS 5.1)', { skip: process.platform !== 'win32', timeout: 120_000 }, async t => {
    const { results, wsl } = runDecisionHarness();
    assert.ok(Array.isArray(results) && results.length >= 27, `expected the full decision matrix (27 named cases), got ${results?.length}`);
    for (const result of results) {
        await t.test(result.name, () => {
            assert.equal(result.ok, true, `${result.name}: ${result.detail}`);
        });
    }
    assert.ok(Array.isArray(wsl) && wsl.length >= 20, `expected the WSL path matrix, got ${wsl?.length}`);
    for (const entry of wsl) {
        await t.test(`WSL boundary: ${entry.path}`, () => {
            assert.equal(entry.actual, entry.expected, `${entry.path} must classify as ${entry.expected}`);
            assert.equal(entry.ok, true);
        });
    }
});
