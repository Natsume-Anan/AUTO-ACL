# Isolated native rollback tests for the production OpenWrite + ApplyVerified path.
# Creates and cleans only a unique fixture under the OS temp directory.
param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('AI', 'P', 'PAI', 'ReadOnly')]
    [string]$Mode
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$repo = $env:AUTO_ACL_REPO
if ([string]::IsNullOrEmpty($repo)) { throw 'AUTO_ACL_REPO is required' }

Add-Type -TypeDefinition ([IO.File]::ReadAllText((Join-Path $repo 'bin\workspace-acl-dacl.cs')))

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.Principal;
using Microsoft.Win32.SafeHandles;

public sealed class AutoAclNativeRawInfo
{
    public int Flags;
    public byte[][] Aces;
    public byte[] Types;
    public byte[] AceFlags;
    public uint[] Masks;
    public byte[][] Sids;
}

public static class AutoAclNativeOracle
{
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool GetKernelObjectSecurity(SafeFileHandle handle, uint information, byte[] buffer, uint length, out uint needed);
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool SetKernelObjectSecurity(SafeFileHandle handle, uint information, byte[] descriptor);

    private static ushort ReadU16(byte[] data, int offset)
    {
        return (ushort)(data[offset] | (data[offset + 1] << 8));
    }

    private static void WriteU16(byte[] data, int offset, int value)
    {
        data[offset] = (byte)(value & 0xff);
        data[offset + 1] = (byte)((value >> 8) & 0xff);
    }

    private static uint ReadU32(byte[] data, int offset)
    {
        return (uint)data[offset] | ((uint)data[offset + 1] << 8) | ((uint)data[offset + 2] << 16) | ((uint)data[offset + 3] << 24);
    }

    private static void WriteU32(byte[] data, int offset, uint value)
    {
        data[offset] = (byte)(value & 0xff);
        data[offset + 1] = (byte)((value >> 8) & 0xff);
        data[offset + 2] = (byte)((value >> 16) & 0xff);
        data[offset + 3] = (byte)((value >> 24) & 0xff);
    }

    public static bool BytesEqual(byte[] left, byte[] right)
    {
        if (left == null || right == null || left.Length != right.Length)
            return false;
        for (int i = 0; i < left.Length; i++)
        {
            if (left[i] != right[i])
                return false;
        }
        return true;
    }

    private static int SidLength(byte[] data, int offset, int limit)
    {
        if (offset < 0 || offset + 8 > limit)
            throw new InvalidOperationException("oracle SID header is truncated at " + offset);
        if (data[offset] != 1)
            throw new InvalidOperationException("oracle SID revision is not 1 at " + offset);
        int subAuthorities = data[offset + 1];
        if (subAuthorities > 15)
            throw new InvalidOperationException("oracle SID has too many sub-authorities at " + offset);
        int length = 8 + 4 * subAuthorities;
        if (offset + length > limit)
            throw new InvalidOperationException("oracle SID extends past its container at " + offset);
        return length;
    }

    public static AutoAclNativeRawInfo ParseRaw(byte[] raw)
    {
        if (raw == null)
            throw new InvalidOperationException("oracle raw descriptor is null");
        if (raw.Length < 20 || raw.Length > 1048576)
            throw new InvalidOperationException("oracle raw descriptor length is invalid: " + (raw == null ? -1 : raw.Length));
        if (raw[0] != 1)
            throw new InvalidOperationException("oracle raw descriptor revision is not self-relative");
        int flags = ReadU16(raw, 2);
        if ((flags & 0x8000) == 0 || (flags & 0x0004) == 0)
            throw new InvalidOperationException("oracle raw descriptor lacks SE_SELF_RELATIVE or SE_DACL_PRESENT");
        if ((flags & ~(0x8000 | 0x0001 | 0x0004 | 0x0100 | 0x0400 | 0x1000)) != 0)
            throw new InvalidOperationException("oracle raw descriptor has unsupported control flags: 0x" + flags.ToString("X4"));
        uint ownerOffset = ReadU32(raw, 4);
        if (ownerOffset != 0u)
        {
            if (ownerOffset < 20u || ownerOffset >= (uint)raw.Length || (ownerOffset & 3u) != 0u)
                throw new InvalidOperationException("oracle owner offset is outside the descriptor");
            SidLength(raw, (int)ownerOffset, raw.Length);
        }
        uint daclOffsetValue = ReadU32(raw, 16);
        if (daclOffsetValue < 20u || daclOffsetValue >= (uint)raw.Length || (daclOffsetValue & 3u) != 0u)
            throw new InvalidOperationException("oracle DACL offset is outside the descriptor");
        int dacl = (int)daclOffsetValue;
        if (dacl + 8 > raw.Length)
            throw new InvalidOperationException("oracle DACL header is truncated");
        int revision = raw[dacl];
        if (revision != 2 && revision != 4)
            throw new InvalidOperationException("oracle DACL revision is unsupported: " + revision);
        if (raw[dacl + 1] != 0 || raw[dacl + 6] != 0 || raw[dacl + 7] != 0)
            throw new InvalidOperationException("oracle DACL header reserved bytes are non-zero");
        int aclSize = ReadU16(raw, dacl + 2);
        int count = ReadU16(raw, dacl + 4);
        if (aclSize < 8 || dacl + aclSize > raw.Length)
            throw new InvalidOperationException("oracle DACL size is invalid");
        int cursor = dacl + 8;
        int end = dacl + aclSize;
        List<byte[]> aces = new List<byte[]>();
        List<byte> types = new List<byte>();
        List<byte> flagsList = new List<byte>();
        List<uint> masks = new List<uint>();
        List<byte[]> sids = new List<byte[]>();
        for (int index = 0; index < count; index++)
        {
            if (cursor + 4 > end)
                throw new InvalidOperationException("oracle ACE header is truncated at index " + index);
            byte type = raw[cursor];
            byte aceFlags = raw[cursor + 1];
            int aceSize = ReadU16(raw, cursor + 2);
            if (type != 0 && type != 1)
                throw new InvalidOperationException("oracle ACE type is unsupported at index " + index + ": " + type);
            if ((aceFlags & ~0x1f) != 0)
                throw new InvalidOperationException("oracle ACE flags are unsupported at index " + index);
            if (aceSize < 8 || cursor + aceSize > end)
                throw new InvalidOperationException("oracle ACE size is invalid at index " + index);
            uint mask = ReadU32(raw, cursor + 4);
            int sidLength = SidLength(raw, cursor + 8, cursor + aceSize);
            if (cursor + 8 + sidLength != cursor + aceSize)
                throw new InvalidOperationException("oracle ACE SID length does not fill the standard ACE at index " + index);
            byte[] ace = new byte[aceSize];
            Buffer.BlockCopy(raw, cursor, ace, 0, aceSize);
            byte[] sid = new byte[sidLength];
            Buffer.BlockCopy(raw, cursor + 8, sid, 0, sidLength);
            aces.Add(ace);
            types.Add(type);
            flagsList.Add(aceFlags);
            masks.Add(mask);
            sids.Add(sid);
            cursor += aceSize;
        }
        if (cursor != end)
            throw new InvalidOperationException("oracle DACL has trailing bytes after its ACEs");
        AutoAclNativeRawInfo info = new AutoAclNativeRawInfo();
        info.Flags = flags;
        info.Aces = aces.ToArray();
        info.Types = types.ToArray();
        info.AceFlags = flagsList.ToArray();
        info.Masks = masks.ToArray();
        info.Sids = sids.ToArray();
        return info;
    }

    public static byte[] ExpectedWriteOwnerAce(string sid)
    {
        SecurityIdentifier identifier = new SecurityIdentifier(sid);
        byte[] sidBytes = new byte[identifier.BinaryLength];
        identifier.GetBinaryForm(sidBytes, 0);
        byte[] ace = new byte[8 + sidBytes.Length];
        ace[0] = 0;
        ace[1] = 0;
        WriteU16(ace, 2, ace.Length);
        WriteU32(ace, 4, 0x00080000u);
        Buffer.BlockCopy(sidBytes, 0, ace, 8, sidBytes.Length);
        return ace;
    }

    public static byte[] ReadRaw(string path)
    {
        using (SafeFileHandle handle = CreateFileW(path, 0x00020000u, 7u, IntPtr.Zero, 3u, 0x02000000u, IntPtr.Zero))
        {
            if (handle.IsInvalid)
                throw new Win32Exception(Marshal.GetLastWin32Error());
            uint needed = 0;
            GetKernelObjectSecurity(handle, 5u, null, 0u, out needed);
            int error = Marshal.GetLastWin32Error();
            if (error != 122 || needed == 0u || needed > 1048576u)
                throw new Win32Exception(error, "oracle read size query failed");
            byte[] buffer = new byte[(int)needed];
            uint copied = 0;
            if (!GetKernelObjectSecurity(handle, 5u, buffer, needed, out copied) || copied == 0u || copied > needed)
                throw new Win32Exception(Marshal.GetLastWin32Error(), "oracle read failed");
            byte[] result = new byte[(int)copied];
            Buffer.BlockCopy(buffer, 0, result, 0, (int)copied);
            return result;
        }
    }

    public static void WriteRaw(string path, byte[] descriptor)
    {
        byte[] request = (byte[])descriptor.Clone();
        int flags = ReadU16(request, 2);
        if ((flags & 0x0400) != 0)
            WriteU16(request, 2, flags | 0x0100);
        using (SafeFileHandle handle = CreateFileW(path, 0x00060000u, 7u, IntPtr.Zero, 3u, 0x02000000u, IntPtr.Zero))
        {
            if (handle.IsInvalid)
                throw new Win32Exception(Marshal.GetLastWin32Error(), "oracle open failed");
            if (!SetKernelObjectSecurity(handle, 4u, request))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "oracle write failed");
        }
    }

    public static byte[] WithFlags(byte[] descriptor, int flags)
    {
        byte[] copy = (byte[])descriptor.Clone();
        WriteU16(copy, 2, flags);
        return copy;
    }

    public static byte[] SetAceMask(byte[] descriptor, int index, uint mask)
    {
        byte[] copy = (byte[])descriptor.Clone();
        int dacl = (int)ReadU32(copy, 16);
        int count = ReadU16(copy, dacl + 4);
        if (index < 0 || index >= count)
            throw new ArgumentOutOfRangeException("index");
        int cursor = dacl + 8;
        for (int current = 0; current < index; current++)
            cursor += ReadU16(copy, cursor + 2);
        WriteU32(copy, cursor + 4, mask);
        return copy;
    }
}
'@

$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$script:cleanupErrors = New-Object System.Collections.ArrayList

function Assert-True([bool]$Condition, [string]$Message) {
    if (!$Condition) { throw $Message }
}

function Assert-Equal([object]$Actual, [object]$Expected, [string]$Message) {
    if ($Actual -ne $Expected) { throw "$Message (expected <$Expected>, got <$Actual>)" }
}

function Assert-BytesEqual([byte[]]$Left, [byte[]]$Right, [string]$Message) {
    if (![AutoAclNativeOracle]::BytesEqual($Left, $Right)) {
        throw "$Message (raw descriptors differ: left $([Convert]::ToBase64String($Left)) right $([Convert]::ToBase64String($Right)))"
    }
}

$base = Join-Path ([IO.Path]::GetTempPath()) ('auto-acl-native-' + [guid]::NewGuid().ToString('N'))
$root = Join-Path $base 'workspace'
$bodyError = $null
$result = $null
try {
    [IO.Directory]::CreateDirectory($root) | Out-Null

    if ($Mode -eq 'ReadOnly') {
        $oracleBaseline = [AutoAclNativeOracle]::ReadRaw($root)
        $oracleBaselineInfo = [AutoAclNativeOracle]::ParseRaw($oracleBaseline)
        Assert-Equal $oracleBaselineInfo.Flags ([int][BitConverter]::ToUInt16($oracleBaseline, 2)) 'independent oracle parses the native baseline flags'
        Assert-True ($oracleBaselineInfo.Aces.Length -ge 1) 'independent oracle parses at least one native baseline ACE'
        $handle = [AutoAclDirectoryDaclHandle]::OpenRead($root)
        try {
            $baseline = $handle.ReadDescriptor()
            Assert-BytesEqual $oracleBaseline $baseline 'OpenRead baseline must match independent oracle bytes'
            $inspection = [AutoAclDirectoryDacl]::Inspect($baseline)
            Assert-True ($inspection.State -eq 'nonempty' -or $inspection.State -eq 'empty') 'fixture baseline must be a present DACL'
            $updated = [AutoAclDirectoryDacl]::AddExplicitWriteOwner($baseline, $sid)
            $caught = $null
            try {
                [AutoAclDirectoryDacl]::ApplyVerified($handle, $baseline, $updated, $sid, $inspection.InsertIndex) | Out-Null
            } catch {
                $caught = $_.Exception.Message
            }
            Assert-True ($null -ne $caught) 'ApplyVerified on a read-only handle must fail'
            Assert-True ($caught -match 'WRITE_OWNER rollback failed:') "rollback failure prefix missing: $caught"
            Assert-True ($caught -match 'WRITE_OWNER write failed:') "original write error missing: $caught"
            Assert-True ($caught -match 'workspace ACL state is uncertain') "uncertainty missing: $caught"
            $after = [AutoAclNativeOracle]::ReadRaw($root)
            Assert-BytesEqual $oracleBaseline $after 'read-only rollback failure must leave the ACL byte-identical'
            $result = [pscustomobject]@{ mode = $Mode; ok = $true; message = 'rollback failed and verification reported uncertainty; ACL unchanged' }
        } finally {
            $handle.Dispose()
        }
    } else {
        $targetFlags = switch ($Mode) {
            'AI' { 0x8404 }
            'P' { 0x9004 }
            'PAI' { 0x9404 }
        }
        $initial = [AutoAclNativeOracle]::ReadRaw($root)
        $initialFlags = [BitConverter]::ToUInt16($initial, 2)
        if ($initialFlags -ne $targetFlags) {
            $patched = [AutoAclNativeOracle]::WithFlags($initial, $targetFlags)
            [AutoAclNativeOracle]::WriteRaw($root, $patched)
        }
        $oracleBaseline = [AutoAclNativeOracle]::ReadRaw($root)
        $baselineFlags = [BitConverter]::ToUInt16($oracleBaseline, 2)
        Assert-Equal $baselineFlags $targetFlags "native baseline flags for $Mode"

        $handle = [AutoAclDirectoryDaclHandle]::OpenWrite($root)
        try {
            $baseline = $handle.ReadDescriptor()
            Assert-BytesEqual $oracleBaseline $baseline 'OpenWrite baseline must match independent oracle bytes'
            $inspection = [AutoAclDirectoryDacl]::Inspect($baseline)
            Assert-Equal $inspection.ControlFlags $targetFlags 'production Inspect flags'
            Assert-True ($inspection.State -eq 'nonempty' -or $inspection.State -eq 'empty') 'fixture baseline must be a present DACL'
            $updated = [AutoAclDirectoryDacl]::AddExplicitWriteOwner($baseline, $sid)
            $wrong = [AutoAclNativeOracle]::SetAceMask($updated, $inspection.InsertIndex, [uint32]0x00180000)

            $caught = $null
            try {
                [AutoAclDirectoryDacl]::ApplyVerified($handle, $baseline, $wrong, $sid, $inspection.InsertIndex) | Out-Null
            } catch {
                $caught = $_.Exception.Message
            }
            Assert-True ($null -ne $caught) 'deliberately wrong updated descriptor must fail verification'
            Assert-True ($caught -match 'WRITE_OWNER verification failed:') "verification prefix missing: $caught"
            Assert-True ($caught -match 'rollback restored and verified the original DACL') "confirmed rollback message missing: $caught"

            $afterRollback = $handle.ReadDescriptor()
            Assert-BytesEqual $baseline $afterRollback 'same-handle readback after rollback must equal baseline bytes'
            $rollbackReason = [AutoAclDirectoryDacl]::VerifyRollback($baseline, $afterRollback)
            Assert-True ($null -eq $rollbackReason) "VerifyRollback failed after native rollback: $rollbackReason"
            $oracleAfterRollback = [AutoAclNativeOracle]::ReadRaw($root)
            Assert-BytesEqual $oracleBaseline $oracleAfterRollback 'independent oracle must confirm full baseline restoration'

            [AutoAclDirectoryDacl]::ApplyVerified($handle, $baseline, $updated, $sid, $inspection.InsertIndex) | Out-Null
            $afterSuccess = [AutoAclNativeOracle]::ReadRaw($root)
            $afterInspection = [AutoAclDirectoryDacl]::Inspect($afterSuccess)
            Assert-Equal $afterInspection.ControlFlags $targetFlags "readback flags after $Mode write"
            Assert-Equal $afterInspection.AceCount ($inspection.AceCount + 1) "readback ACE count after $Mode write"
            $writeReason = [AutoAclDirectoryDacl]::VerifyWrite($baseline, $afterSuccess, $sid, $inspection.InsertIndex)
            Assert-True ($null -eq $writeReason) "native VerifyWrite failed after $Mode write: $writeReason"

            # Independent oracle verification: do not let the production VerifyWrite be the only judge
            # of a successful write. Parse the raw bytes here with test-only code.
            $oracleBefore = [AutoAclNativeOracle]::ParseRaw($oracleBaseline)
            $oracleAfter = [AutoAclNativeOracle]::ParseRaw($afterSuccess)
            Assert-Equal $oracleBefore.Flags $targetFlags "oracle baseline flags for $Mode"
            Assert-Equal $oracleAfter.Flags $targetFlags "oracle readback flags after $Mode write"
            Assert-Equal $oracleBefore.Aces.Length $inspection.AceCount "oracle baseline ACE count for $Mode"
            for ($i = 0; $i -lt $oracleBefore.Aces.Length; $i++) {
                Assert-BytesEqual $oracleBefore.Aces[$i] $inspection.Aces[$i].Raw "oracle baseline ACE $i agrees with production raw snapshot for $Mode"
            }
            Assert-Equal $oracleAfter.Aces.Length ($oracleBefore.Aces.Length + 1) "oracle readback ACE count after $Mode write"
            $oracleInsert = $inspection.InsertIndex
            $oracleNewAce = [AutoAclNativeOracle]::ExpectedWriteOwnerAce($sid)
            for ($i = 0; $i -lt $oracleAfter.Aces.Length; $i++) {
                if ($i -eq $oracleInsert) {
                    Assert-BytesEqual $oracleAfter.Aces[$i] $oracleNewAce "oracle new WRITE_OWNER ACE exact bytes at index $i for $Mode"
                    Assert-Equal $oracleAfter.Types[$i] 0 "oracle new ACE type at index $i for $Mode"
                    Assert-Equal $oracleAfter.AceFlags[$i] 0 "oracle new ACE flags at index $i for $Mode"
                    Assert-Equal $oracleAfter.Masks[$i] ([uint32]0x00080000) "oracle new ACE mask at index $i for $Mode"
                } else {
                    $oldIndex = $i
                    if ($i -gt $oracleInsert) { $oldIndex = $i - 1 }
                    Assert-BytesEqual $oracleAfter.Aces[$i] $oracleBefore.Aces[$oldIndex] "oracle baseline ACE $oldIndex preserved in order at index $i for $Mode"
                    Assert-Equal $oracleAfter.Types[$i] $oracleBefore.Types[$oldIndex] "oracle preserved ACE type at index $i for $Mode"
                    Assert-Equal $oracleAfter.AceFlags[$i] $oracleBefore.AceFlags[$oldIndex] "oracle preserved ACE flags at index $i for $Mode"
                    Assert-Equal $oracleAfter.Masks[$i] $oracleBefore.Masks[$oldIndex] "oracle preserved ACE mask at index $i for $Mode"
                    Assert-BytesEqual $oracleAfter.Sids[$i] $oracleBefore.Sids[$oldIndex] "oracle preserved ACE SID at index $i for $Mode"
                }
            }
            $result = [pscustomobject]@{
                mode = $Mode
                ok = $true
                baselineFlags = ('0x{0:X4}' -f $targetFlags)
                beforeAces = $inspection.AceCount
                afterAces = $afterInspection.AceCount
                oracleVerified = $true
                rollbackRestored = $true
            }
        } finally {
            $handle.Dispose()
        }
    }
} catch {
    $bodyError = $_
} finally {
    if (Test-Path -LiteralPath $root) {
        try {
            & (Join-Path $env:SystemRoot 'System32\icacls.exe') $root /reset /C | Out-Null
            if ($LASTEXITCODE -ne 0) {
                [void]$script:cleanupErrors.Add("icacls /reset failed with exit code $LASTEXITCODE for $root")
            }
        } catch {
            [void]$script:cleanupErrors.Add("icacls /reset threw: $($_.Exception.Message)")
        }
    }
    if (Test-Path -LiteralPath $base) {
        try {
            Remove-Item -LiteralPath $base -Recurse -Force -ErrorAction Stop
        } catch {
            [void]$script:cleanupErrors.Add("fixture removal threw: $($_.Exception.Message)")
        }
    }
}

if ($null -ne $bodyError -and $script:cleanupErrors.Count -gt 0) {
    throw "Native $Mode test failed: $($bodyError.Exception.Message); cleanup also failed: $($script:cleanupErrors -join '; ')"
}
if ($null -ne $bodyError) { throw $bodyError }
if ($script:cleanupErrors.Count -gt 0) { throw "Native $Mode fixture cleanup failed: $($script:cleanupErrors -join '; ')" }
Write-Output ($result | ConvertTo-Json -Compress)
