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
const SYNCHRONIZE = 0x100000;
const WRITE_DAC = 0x40000;
const SE_SELF_RELATIVE = 0x8000;
const SE_DACL_PRESENT = 0x0004;

// Test-only native raw reader. It deliberately shares no production helper,
// type, or managed Get-Acl/DirectorySecurity binary view.
const ORACLE_SOURCE = `
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

public static class AutoAclSmokeNativeOracle
{
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool GetKernelObjectSecurity(SafeFileHandle handle, uint information, byte[] buffer, uint length, out uint needed);

    public static byte[] ReadRaw(string path)
    {
        using (SafeFileHandle handle = CreateFileW(path, 0x00020000u, 7u, IntPtr.Zero, 3u, 0x02000000u, IntPtr.Zero))
        {
            if (handle.IsInvalid)
                throw new Win32Exception(Marshal.GetLastWin32Error(), "smoke oracle CreateFileW failed");
            uint needed = 0;
            bool queried = GetKernelObjectSecurity(handle, 5u, null, 0u, out needed);
            int error = Marshal.GetLastWin32Error();
            if (queried || error != 122 || needed == 0u || needed > 1048576u)
                throw new Win32Exception(error, "smoke oracle descriptor size query failed");
            byte[] buffer = new byte[(int)needed];
            uint copied = 0;
            if (!GetKernelObjectSecurity(handle, 5u, buffer, needed, out copied) || copied == 0u || copied > needed)
                throw new Win32Exception(Marshal.GetLastWin32Error(), "smoke oracle GetKernelObjectSecurity read failed");
            byte[] result = new byte[(int)copied];
            Buffer.BlockCopy(buffer, 0, result, 0, (int)copied);
            return result;
        }
    }
}
`;
const ORACLE_SOURCE_BASE64 = Buffer.from(ORACLE_SOURCE, 'utf8').toString('base64');
const LOAD_ORACLE = 'Add-Type -TypeDefinition ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:AUTO_ACL_SMOKE_ORACLE)))';

function runPowerShell(script, extraEnv = {}) {
    const env = { ...process.env, AUTO_ACL_SMOKE_ORACLE: ORACLE_SOURCE_BASE64, ...extraEnv };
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
    LOAD_ORACLE,
    "$ErrorActionPreference = 'Stop'",
    '$root = $env:AUTO_ACL_TEST_ROOT',
    // Get-Acl/Set-Acl are used here only to apply the restricted fixture baseline and check its owner.
    // They are never the raw oracle: the returned baseline comes from the native P/Invoke reader below.
    '$acl = Get-Acl -LiteralPath $root',
    '$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
    '$owner = $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value',
    "if ($owner -ne $sid) { throw ('Fixture root owner mismatch: ' + $owner) }",
    // Keep SYNCHRONIZE so Node/libuv can open the directory after applying the restricted DACL.
    // The inheritable ACE keeps WRITE_DAC (ChangePermissions) for setup and icacls cleanup.
    // The second explicit non-inheritable ACE is plain Modify + Synchronize without WRITE_DAC.
    '$modify = [int][Security.AccessControl.FileSystemRights]::Modify',
    '$sync = [int][Security.AccessControl.FileSystemRights]::Synchronize',
    '$change = [int][Security.AccessControl.FileSystemRights]::ChangePermissions',
    '$inheritMask = $modify -bor $change -bor $sync',
    '$plainMask = $modify -bor $sync',
    "$dacl = 'D:P(A;OICI;0x{0:X8};;;{1})(A;;0x{2:X8};;;{1})' -f $inheritMask, $sid, $plainMask",
    '$acl.SetSecurityDescriptorSddlForm($dacl, [Security.AccessControl.AccessControlSections]::Access)',
    'Set-Acl -LiteralPath $root -AclObject $acl',
    '$sidObj = [Security.Principal.SecurityIdentifier]::new($sid)',
    '$sidBytes = New-Object byte[] $sidObj.BinaryLength',
    '$sidObj.GetBinaryForm($sidBytes, 0)',
    '$raw = [AutoAclSmokeNativeOracle]::ReadRaw($root)',
    '$descriptor = [Security.AccessControl.RawSecurityDescriptor]::new($raw, 0)',
    '$fixtureDacl = $descriptor.GetSddlForm([Security.AccessControl.AccessControlSections]::Access)',
    '[pscustomobject]@{ fixtureDacl = $fixtureDacl; sid = $sid; sidBinary = [Convert]::ToBase64String($sidBytes); inheritMask = $inheritMask; plainMask = $plainMask; baselineRaw = [Convert]::ToBase64String($raw) } | ConvertTo-Json -Compress',
].join('\n');

// Every inspection in this test uses the independent native raw reader. In particular,
// no Get-Acl/DirectorySecurity binary or merged access-rule view is an oracle here.
const INSPECT_SCRIPT = [
    LOAD_ORACLE,
    "$ErrorActionPreference = 'Stop'",
    '$raw = [AutoAclSmokeNativeOracle]::ReadRaw($env:AUTO_ACL_TEST_TARGET)',
    '$descriptor = [Security.AccessControl.RawSecurityDescriptor]::new($raw, 0)',
    '$owner = $null',
    'if ($null -ne $descriptor.Owner) { $owner = $descriptor.Owner.Value }',
    '$sddl = $descriptor.GetSddlForm([Security.AccessControl.AccessControlSections]::Access)',
    '[pscustomobject]@{ owner = $owner; sddl = $sddl; raw = [Convert]::ToBase64String($raw) } | ConvertTo-Json -Compress',
].join('\n');

const RESTORE_SCRIPT = [
    "$ErrorActionPreference = 'Stop'",
    "& (Join-Path $env:SystemRoot 'System32\\icacls.exe') $env:AUTO_ACL_TEST_ROOT /reset /C | Out-Null",
    'if ($LASTEXITCODE -ne 0) { throw "icacls /reset failed with exit code $LASTEXITCODE" }',
].join('\n');

function inspectNativeRaw(target) {
    const stdout = runPowerShell(INSPECT_SCRIPT, { AUTO_ACL_TEST_TARGET: target });
    return JSON.parse(stdout);
}

/**
 * Strict independent raw self-relative descriptor parser for assertions.
 * It validates header flags, owner/DACL offsets, ACL/ACE boundaries, standard ACE layout,
 * SID lengths and exact fill without calling production AutoAclDirectoryDacl helpers.
 */
function parseRawDescriptor(base64, label = 'oracle descriptor') {
    const bytes = Buffer.from(base64, 'base64');
    assert.ok(bytes.length >= 20, `${label}: descriptor has a 20-byte self-relative header`);
    assert.equal(bytes[0], 1, `${label}: descriptor revision is self-relative`);
    const flags = bytes.readUInt16LE(2);
    assert.equal(flags & SE_SELF_RELATIVE, SE_SELF_RELATIVE, `${label}: SE_SELF_RELATIVE is set`);
    assert.equal(flags & SE_DACL_PRESENT, SE_DACL_PRESENT, `${label}: SE_DACL_PRESENT is set`);

    const sidLengthAt = (offset, limit, what) => {
        assert.ok(offset >= 0 && offset + 8 <= limit, `${label}: ${what} SID header fits`);
        assert.equal(bytes[offset], 1, `${label}: ${what} SID revision is 1`);
        const subAuthorities = bytes[offset + 1];
        assert.ok(subAuthorities <= 15, `${label}: ${what} SID sub-authority count is valid`);
        const length = 8 + 4 * subAuthorities;
        assert.ok(offset + length <= limit, `${label}: ${what} SID bytes fit their container`);
        return length;
    };

    const ownerOffset = bytes.readUInt32LE(4);
    assert.ok(ownerOffset >= 20 && ownerOffset < bytes.length && (ownerOffset & 3) === 0, `${label}: owner offset is valid`);
    sidLengthAt(ownerOffset, bytes.length, 'owner');

    const daclOffset = bytes.readUInt32LE(16);
    assert.ok(daclOffset >= 20 && daclOffset < bytes.length && (daclOffset & 3) === 0, `${label}: DACL offset is valid`);
    assert.ok(daclOffset + 8 <= bytes.length, `${label}: DACL header fits`);
    assert.ok([2, 4].includes(bytes[daclOffset]), `${label}: DACL revision is supported`);
    assert.equal(bytes[daclOffset + 1], 0, `${label}: DACL header reserved byte 1 is zero`);
    assert.equal(bytes[daclOffset + 6], 0, `${label}: DACL header reserved byte 6 is zero`);
    assert.equal(bytes[daclOffset + 7], 0, `${label}: DACL header reserved byte 7 is zero`);
    const aclSize = bytes.readUInt16LE(daclOffset + 2);
    const count = bytes.readUInt16LE(daclOffset + 4);
    assert.ok(aclSize >= 8, `${label}: DACL size covers its header`);
    assert.ok(daclOffset + aclSize <= bytes.length, `${label}: DACL stays inside the descriptor`);
    const end = daclOffset + aclSize;
    let cursor = daclOffset + 8;
    const aces = [];
    for (let index = 0; index < count; index++) {
        assert.ok(cursor + 4 <= end, `${label}: ACE ${index} header fits the DACL`);
        const type = bytes[cursor];
        const aceFlags = bytes[cursor + 1];
        const size = bytes.readUInt16LE(cursor + 2);
        assert.ok(type === 0 || type === 1, `${label}: ACE ${index} is standard Allow/Deny`);
        assert.ok((aceFlags & ~0x1f) === 0, `${label}: ACE ${index} only uses known AceFlags`);
        assert.ok(size >= 8, `${label}: ACE ${index} contains type, flags, size and mask`);
        assert.ok(cursor + size <= end, `${label}: ACE ${index} stays inside the DACL`);
        const mask = bytes.readUInt32LE(cursor + 4);
        const sidOffset = cursor + 8;
        const sidLength = sidLengthAt(sidOffset, cursor + size, `ACE ${index}`);
        assert.equal(sidOffset + sidLength, cursor + size, `${label}: ACE ${index} SID length exactly fills the standard ACE (no callback/opaque)`);
        const raw = Buffer.from(bytes.subarray(cursor, cursor + size));
        aces.push({
            type,
            flags: aceFlags,
            size,
            mask,
            sidBytes: Buffer.from(bytes.subarray(sidOffset, sidOffset + sidLength)),
            raw,
        });
        cursor += size;
    }
    assert.equal(cursor, end, `${label}: ACEs exactly fill ACL size with no trailing bytes`);
    return { bytes, flags, daclOffset, aclSize, aces };
}

/** Independent manual raw encoding of CommonAce(AceFlags.None, AccessAllowed, 0x80000, sid, false, null). */
function expectedWriteOwnerAce(sidBytes) {
    const size = 8 + sidBytes.length;
    const ace = Buffer.alloc(size);
    ace[0] = 0; // ACCESS_ALLOWED_ACE_TYPE
    ace[1] = 0; // AceFlags.None: no OI, CI, NP, IO or INHERITED
    ace.writeUInt16LE(size, 2);
    ace.writeUInt32LE(WRITE_OWNER, 4);
    sidBytes.copy(ace, 8);
    return ace;
}

function grantsWriteOwner(parsed, sidBytes) {
    return parsed.aces.some(ace =>
        ace.type === 0
        && ace.sidBytes.equals(sidBytes)
        && (ace.mask & WRITE_OWNER) === WRITE_OWNER);
}

test('real Windows ACL smoke: native raw oracle preserves two old ACEs, adds one exact ACE, leaves children untouched, then ready adds none', { skip: process.platform !== 'win32', timeout: 300_000 }, async () => {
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
        assert.equal(fixtureInfo.sid.length > 0, true);
        assert.notEqual(fixtureInfo.inheritMask & WRITE_OWNER, WRITE_OWNER, 'inheritable fixture ACE must not include WRITE_OWNER');
        assert.notEqual(fixtureInfo.plainMask & WRITE_OWNER, WRITE_OWNER, 'plain fixture ACE must not include WRITE_OWNER');
        assert.equal(fixtureInfo.inheritMask & SYNCHRONIZE, SYNCHRONIZE, 'inheritable fixture ACE keeps SYNCHRONIZE');
        assert.equal(fixtureInfo.inheritMask & WRITE_DAC, WRITE_DAC, 'inheritable fixture ACE keeps WRITE_DAC for cleanup');
        assert.equal(fixtureInfo.plainMask & SYNCHRONIZE, SYNCHRONIZE, 'plain fixture ACE includes SYNCHRONIZE');
        const expectedSid = Buffer.from(fixtureInfo.sidBinary, 'base64');
        assert.ok(expectedSid.length >= 8, 'fixture returns current user SID binary');

        const childFile = path.join(rootDir, 'child.txt');
        const childDir = path.join(rootDir, 'nested');
        fs.writeFileSync(childFile, 'isolated fixture\n', 'utf8');
        fs.mkdirSync(childDir);

        const beforeRoot = inspectNativeRaw(rootDir);
        assert.equal(beforeRoot.owner, fixtureInfo.sid);
        assert.equal(beforeRoot.raw, fixtureInfo.baselineRaw, 'native oracle baseline is stable between setup and baseline inspection');
        assert.equal(beforeRoot.sddl, fixtureInfo.fixtureDacl, 'test-side RawSecurityDescriptor SDDL agrees with native baseline inspection');
        const beforeRaw = parseRawDescriptor(beforeRoot.raw, 'root baseline');
        assert.equal(beforeRaw.aces.length, 2, 'native baseline has exactly the two explicitly written Allow ACEs');
        assert.equal(beforeRaw.aces.every(ace => ace.type === 0), true, 'baseline ACEs are both Allow');
        assert.equal(beforeRaw.aces.every(ace => ace.sidBytes.equals(expectedSid)), true, 'both baseline ACEs belong to the current user SID');
        assert.equal(beforeRaw.aces.every(ace => (ace.mask & WRITE_OWNER) === 0), true, 'neither baseline ACE grants WRITE_OWNER');
        assert.equal(grantsWriteOwner(beforeRaw, expectedSid), false, 'fixture root must start without WRITE_OWNER');
        const inheritable = beforeRaw.aces.filter(ace => ace.flags === 0x03 && ace.mask === fixtureInfo.inheritMask);
        const plain = beforeRaw.aces.filter(ace => ace.flags === 0x00 && ace.mask === fixtureInfo.plainMask);
        assert.equal(inheritable.length, 1, 'one current-user OICI explicit Allow ACE is present');
        assert.equal(plain.length, 1, 'one None/None Modify+Synchronize Allow ACE is present');
        assert.equal(plain[0].raw.equals(expectedWriteOwnerAce(expectedSid)), false, 'plain fixture ACE is not the WRITE_OWNER ACE');

        const childFileBefore = inspectNativeRaw(childFile);
        const childDirBefore = inspectNativeRaw(childDir);
        const childFileBeforeRaw = parseRawDescriptor(childFileBefore.raw, 'child file baseline');
        const childDirBeforeRaw = parseRawDescriptor(childDirBefore.raw, 'child directory baseline');
        assert.equal(grantsWriteOwner(childFileBeforeRaw, expectedSid), false, 'child file must start without WRITE_OWNER');
        assert.equal(grantsWriteOwner(childDirBeforeRaw, expectedSid), false, 'child directory must start without WRITE_OWNER');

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
        } finally {
            await first.close();
        }

        const rootAfter = inspectNativeRaw(rootDir);
        assert.equal(rootAfter.owner, fixtureInfo.sid);
        const afterRaw = parseRawDescriptor(rootAfter.raw, 'root after first preparation');
        assert.equal(afterRaw.flags, beforeRaw.flags, 'write must preserve every baseline raw control bit');
        assert.equal(afterRaw.aces.length, 3, 'native kernel DACL after write must contain exactly three ACEs');
        assert.equal(afterRaw.aces.length, beforeRaw.aces.length + 1, 'write adds exactly one ACE');
        assert.equal(grantsWriteOwner(afterRaw, expectedSid), true, 'native ACL now grants WRITE_OWNER');
        for (let index = 0; index < beforeRaw.aces.length; index++) {
            assert.equal(
                afterRaw.aces[index].raw.equals(beforeRaw.aces[index].raw),
                true,
                `baseline ACE ${index} must keep its exact raw bytes and position`,
            );
        }
        const addedAce = afterRaw.aces[2];
        const expectedAce = expectedWriteOwnerAce(expectedSid);
        assert.equal(addedAce.raw.equals(expectedAce), true, 'third ACE must exactly equal independent encoding of CommonAce(type0, flags0, mask 0x80000, current SID, no callback, no opaque)');
        assert.equal(addedAce.type, 0, 'new ACE is ACCESS_ALLOWED');
        assert.equal(addedAce.flags, 0, 'new ACE has no inheritance, propagation or inherited flags');
        assert.equal(addedAce.mask, WRITE_OWNER, 'new ACE mask is exactly 0x80000 without SYNCHRONIZE or other bits');
        assert.equal(addedAce.raw.length, 8 + expectedSid.length, 'new ACE has no callback or opaque data');
        assert.equal(addedAce.sidBytes.equals(expectedSid), true, 'new ACE SID is the current user');

        const childFileAfter = inspectNativeRaw(childFile);
        const childDirAfter = inspectNativeRaw(childDir);
        assert.equal(childFileAfter.raw, childFileBefore.raw, 'child file native raw DACL must be byte-identical after parent preparation');
        assert.equal(childDirAfter.raw, childDirBefore.raw, 'child directory native raw DACL must be byte-identical after parent preparation');
        assert.equal(childFileAfter.sddl, childFileBefore.sddl, 'child file SDDL is unchanged');
        assert.equal(childDirAfter.sddl, childDirBefore.sddl, 'child directory SDDL is unchanged');
        assert.equal(grantsWriteOwner(parseRawDescriptor(childFileAfter.raw, 'child file after'), expectedSid), false, 'child file must not inherit WRITE_OWNER');
        assert.equal(grantsWriteOwner(parseRawDescriptor(childDirAfter.raw, 'child directory after'), expectedSid), false, 'child directory must not inherit WRITE_OWNER');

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
        assert.equal(receipt.dacl, fixtureInfo.fixtureDacl, 'receipt dacl must equal test-side RawSecurityDescriptor(native baseline raw).GetSddlForm(Access)');
        assert.equal(receipt.dacl, beforeRoot.sddl, 'receipt dacl must equal native baseline inspection SDDL');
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
        const rootAfterSecond = inspectNativeRaw(rootDir);
        assert.equal(rootAfterSecond.raw, rootAfter.raw, 'ready recheck must leave every native raw DACL byte unchanged');
        assert.equal(rootAfterSecond.sddl, rootAfter.sddl, 'ready recheck must leave the root SDDL unchanged');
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
        if (fs.existsSync(base)) {
            try {
                fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
            } catch (error) {
                cleanupErrors.push(error);
            }
        }
    }

    if (bodyError && cleanupErrors.length) {
        throw new AggregateError(
            [bodyError, ...cleanupErrors],
            `ACL smoke failed (${bodyError.message}) and cleanup also reported: ${cleanupErrors.map(error => error.message).join('; ')}`,
        );
    }
    if (bodyError)
        throw bodyError;
    if (cleanupErrors.length)
        throw new AggregateError(cleanupErrors, `ACL smoke cleanup failed: ${cleanupErrors.map(error => error.message).join('; ')}`);
});
