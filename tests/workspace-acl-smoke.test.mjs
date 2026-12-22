import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createWorkspacePreparation } from '../lib/workspace-preparation.js';

const POWERSHELL = path.join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
);
const WRITE_OWNER = 0x80000;

function runPowerShell(script, extraEnv = {}) {
    const env = { ...process.env, ...extraEnv };
    delete env.PSModulePath;
    const result = spawnSync(
        POWERSHELL,
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
        {
            encoding: 'utf8',
            env,
            windowsHide: true,
        },
    );
    if (result.error)
        throw result.error;
    if (result.status !== 0) {
        throw new Error(`PowerShell fixture helper failed (exit ${result.status}): ${(result.stderr || result.stdout || '').trim()}`);
    }
    return result.stdout.trim();
}

const SETUP_SCRIPT = [
    "$ErrorActionPreference = 'Stop'",
    '$root = $env:AUTO_ACL_TEST_ROOT',
    '$acl = Get-Acl -LiteralPath $root',
    '$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
    '$owner = $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value',
    "if ($owner -ne $sid) { throw ('Fixture root owner mismatch: ' + $owner) }",
    // Keep SYNCHRONIZE so Node/libuv can open the directory after applying the restricted DACL;
    // keep WRITE_DAC (ChangePermissions) so fixture setup and icacls /reset cleanup stay authorized.
    '$mask = [int][Security.AccessControl.FileSystemRights]::Modify -bor [int][Security.AccessControl.FileSystemRights]::ChangePermissions -bor [int][Security.AccessControl.FileSystemRights]::Synchronize',
    "$dacl = 'D:P(A;OICI;0x{0:X8};;;{1})' -f $mask, $sid",
    '$acl.SetSecurityDescriptorSddlForm($dacl, [Security.AccessControl.AccessControlSections]::Access)',
    'Set-Acl -LiteralPath $root -AclObject $acl',
    '$fixtureDacl = (Get-Acl -LiteralPath $root).GetSecurityDescriptorSddlForm([Security.AccessControl.AccessControlSections]::Access)',
    '[pscustomobject]@{ fixtureDacl = $fixtureDacl; sid = $sid } | ConvertTo-Json -Compress',
].join('\n');

const INSPECT_SCRIPT = [
    "$ErrorActionPreference = 'Stop'",
    '$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
    '$acl = Get-Acl -LiteralPath $env:AUTO_ACL_TEST_TARGET',
    '$rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | ForEach-Object { [pscustomobject]@{ sid = $_.IdentityReference.Value; accessType = $_.AccessControlType.ToString(); rights = [int64]$_.FileSystemRights; inheritance = $_.InheritanceFlags.ToString(); propagation = $_.PropagationFlags.ToString(); inherited = [bool]$_.IsInherited } })',
    '[pscustomobject]@{ owner = $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value; sddl = $acl.GetSecurityDescriptorSddlForm([Security.AccessControl.AccessControlSections]::Access); currentSid = $sid; rules = $rules } | ConvertTo-Json -Depth 5 -Compress',
].join('\n');

const RESTORE_SCRIPT = [
    "$ErrorActionPreference = 'Stop'",
    "& (Join-Path $env:SystemRoot 'System32\\icacls.exe') $env:AUTO_ACL_TEST_ROOT /reset /C",
    'if ($LASTEXITCODE -ne 0) { throw "icacls /reset failed with exit code $LASTEXITCODE" }',
].join('\n');

function inspectAcl(target) {
    const stdout = runPowerShell(INSPECT_SCRIPT, { AUTO_ACL_TEST_TARGET: target });
    return JSON.parse(stdout);
}

function allowsWriteOwner(acl, sid) {
    return acl.rules.some(rule =>
        rule.sid === sid
        && rule.accessType === 'Allow'
        && (Number(rule.rights) & WRITE_OWNER) === WRITE_OWNER);
}

test('real Windows ACL smoke: writes one receipt, adds non-inherited WRITE_OWNER, then ready adds none', { skip: process.platform !== 'win32', timeout: 300_000 }, async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-acl-test-'));
    const rootDir = path.join(base, 'workspace');
    const homeDir = path.join(base, 'home');
    fs.mkdirSync(rootDir);

    let fixtureInfo;
    let restoreEnv;
    let fixtureSetupStarted = false;
    let bodyError;
    const cleanupErrors = [];

    try {
        fixtureSetupStarted = true;
        fixtureInfo = JSON.parse(runPowerShell(SETUP_SCRIPT, { AUTO_ACL_TEST_ROOT: rootDir }));

        const childFile = path.join(rootDir, 'child.txt');
        const childDir = path.join(rootDir, 'nested');
        fs.writeFileSync(childFile, 'isolated fixture\n', 'utf8');
        fs.mkdirSync(childDir);

        const beforeRoot = inspectAcl(rootDir);
        assert.equal(beforeRoot.owner, fixtureInfo.sid);
        assert.equal(allowsWriteOwner(beforeRoot, fixtureInfo.sid), false, 'fixture root must start without WRITE_OWNER');
        assert.equal(allowsWriteOwner(inspectAcl(childFile), fixtureInfo.sid), false);

        const previousHome = Object.hasOwn(process.env, 'DSH_HOME') ? process.env.DSH_HOME : undefined;
        process.env.DSH_HOME = homeDir;
        restoreEnv = () => {
            if (previousHome === undefined)
                delete process.env.DSH_HOME;
            else
                process.env.DSH_HOME = previousHome;
        };

        const policy = { mode: 'workspace-write', workspaceRoot: rootDir };
        const first = createWorkspacePreparation();
        try {
            await first.prepareWorkspace(policy);
            assert.equal(
                allowsWriteOwner(inspectAcl(rootDir), fixtureInfo.sid),
                true,
                'first preparation must add WRITE_OWNER',
            );
        } finally {
            await first.close();
        }

        const rootAfter = inspectAcl(rootDir);
        assert.equal(rootAfter.owner, fixtureInfo.sid);
        const addedRule = rootAfter.rules.find(rule =>
            rule.sid === fixtureInfo.sid
            && rule.accessType === 'Allow'
            && (Number(rule.rights) & WRITE_OWNER) === WRITE_OWNER
            && rule.inheritance === 'None'
            && rule.inherited === false);
        assert.ok(addedRule, `expected explicit non-inherited WRITE_OWNER; rules=${JSON.stringify(rootAfter.rules)}`);
        assert.equal(allowsWriteOwner(inspectAcl(childFile), fixtureInfo.sid), false, 'child file must not inherit WRITE_OWNER');
        assert.equal(allowsWriteOwner(inspectAcl(childDir), fixtureInfo.sid), false, 'child directory must not inherit WRITE_OWNER');

        const backupDir = path.join(homeDir, 'AUTO-ACL', 'acl-backups');
        assert.equal(fs.statSync(backupDir).isDirectory(), true);
        const receiptFiles = fs.readdirSync(backupDir);
        assert.equal(receiptFiles.length, 1, `expected exactly one receipt, got ${JSON.stringify(receiptFiles)}`);
        const receiptName = receiptFiles[0];
        assert.match(receiptName, /^[0-9a-f-]+\.json$/i);

        const rawReceipt = fs.readFileSync(path.join(backupDir, receiptName), 'utf8');
        const receipt = JSON.parse(rawReceipt.replace(/^\uFEFF/, ''));
        assert.deepEqual(
            Object.keys(receipt).sort(),
            ['added', 'createdAtUtc', 'dacl', 'plugin', 'schemaVersion', 'userSid', 'workspace'],
        );
        assert.equal(receipt.schemaVersion, 1);
        assert.equal(receipt.plugin, 'AUTO-ACL');
        assert.equal(receipt.userSid, fixtureInfo.sid);
        assert.equal(receipt.added, 'WRITE_OWNER (directory only)');
        assert.equal(receipt.dacl, fixtureInfo.fixtureDacl);
        assert.equal(path.resolve(receipt.workspace).toLowerCase(), path.resolve(rootDir).toLowerCase());
        assert.match(receipt.createdAtUtc, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/);
        assert.equal(Number.isFinite(Date.parse(receipt.createdAtUtc)), true);
        assert.equal(fs.existsSync(path.join(homeDir, 'dsh-ops')), false, 'old dsh-ops backup path must not be created');

        const second = createWorkspacePreparation();
        try {
            await second.prepareWorkspace(policy);
        } finally {
            await second.close();
        }
        assert.deepEqual(fs.readdirSync(backupDir), [receiptName], 'ready recheck must not write a receipt');
        const rootAfterSecond = inspectAcl(rootDir);
        assert.equal(rootAfterSecond.sddl, rootAfter.sddl, 'ready recheck must leave the root DACL unchanged');
    } catch (error) {
        bodyError = error;
    } finally {
        if (restoreEnv) {
            try { restoreEnv(); } catch (error) { cleanupErrors.push(error); }
        }
        if (fixtureSetupStarted && fs.existsSync(rootDir)) {
            try {
                runPowerShell(RESTORE_SCRIPT, { AUTO_ACL_TEST_ROOT: rootDir });
            } catch (error) {
                cleanupErrors.push(error);
            }
        }
        try {
            fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        } catch (error) {
            cleanupErrors.push(error);
        }
    }

    if (bodyError && cleanupErrors.length)
        throw new AggregateError([bodyError, ...cleanupErrors], 'ACL smoke failed and cleanup also reported errors');
    if (bodyError)
        throw bodyError;
    if (cleanupErrors.length)
        throw new AggregateError(cleanupErrors, 'ACL smoke cleanup failed');
});
