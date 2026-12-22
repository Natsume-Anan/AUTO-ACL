# Trusted bootstrap for DSH workspace-write. Never accepts model-selected roots.
param([Parameter(Mandatory=$true)][string]$Workspace, [Parameter(Mandatory=$true)][string]$BackupDir)
$ErrorActionPreference = 'Stop'
if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') {
    throw 'AUTO_ACL_CONSTRAINED_LANGUAGE: workspace ACL preparation requires PowerShell FullLanguage; no ACL preparation was completed. Keep the host security policy enabled and ask its administrator for a supported preparation path.'
}
Add-Type -TypeDefinition ([IO.File]::ReadAllText((Join-Path $PSScriptRoot 'workspace-acl-dacl.cs')))
. (Join-Path $PSScriptRoot 'workspace-acl.ps1')
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = [Security.Principal.WindowsPrincipal]::new($identity)
$item = Get-Item -LiteralPath $Workspace -Force
if (!$item.PSIsContainer) { throw 'Workspace is not a directory' }
if ((Get-AutoAclWorkspaceNtfsState -Path $item.FullName) -eq 'wsl-redirector') { Write-Output 'ready'; exit 0 }
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class AutoAclReparseTag {
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool DeviceIoControl(SafeFileHandle handle, uint control, IntPtr inBuffer, uint inSize, byte[] outBuffer, uint outSize, out uint returned, IntPtr overlapped);
    public static uint Get(string path) {
        // Zero access, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT:
        // the query opens the point itself, never its target.
        using (SafeFileHandle handle = CreateFileW(path, 0u, 7u, IntPtr.Zero, 3u, 0x02000000u | 0x00200000u, IntPtr.Zero)) {
            if (handle.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
            // FSCTL_GET_REPARSE_POINT needs a full REPARSE_DATA_BUFFER-sized output.
            byte[] buffer = new byte[16384];
            uint returned;
            if (!DeviceIoControl(handle, 0x900A8u, IntPtr.Zero, 0, buffer, (uint)buffer.Length, out returned, IntPtr.Zero) || returned < 4)
                throw new Win32Exception(Marshal.GetLastWin32Error() != 0 ? Marshal.GetLastWin32Error() : unchecked((int)0x80070057));
            return BitConverter.ToUInt32(buffer, 0);
        }
    }
}
'@
# Cloud placeholders (the proven 0x9000?01A family) pass through; every other
# reparse tag fails closed because it may redirect or transform the view.
$cursor = $item
while ($null -ne $cursor) {
    if ($cursor.Attributes -band [IO.FileAttributes]::ReparsePoint) {
        try { $tag = [AutoAclReparseTag]::Get($cursor.FullName) } catch {
            throw "Workspace ancestry contains a reparse point at $($cursor.FullName) whose tag cannot be read ($($_.Exception.Message)); refusing ACL preparation. Cloud placeholders are allowed through; an unreadable point is not."
        }
        $family = Get-AutoAclReparseTagDecision -Tag $tag
        if ($family.State -ne 'cloud') {
            throw "Workspace ancestry contains an unsupported reparse point (tag 0x$($tag.ToString('X8'))) at $($cursor.FullName); refusing ACL preparation. Cloud placeholders pass; every other reparse tag fails closed."
        }
    }
    $cursor = $cursor.Parent
}

# Preclassify through a read-only handle with the raw bytes. This avoids asking
# for WRITE_DAC on an already-ready root that does not grant it, and the handle
# is always closed before any later decision or write.
$readHandle = [AutoAclDirectoryDaclHandle]::OpenRead($item.FullName)
try {
    $probeDescriptor = $readHandle.ReadDescriptor()
    $inspection = [AutoAclDirectoryDacl]::Inspect($probeDescriptor)
    $decision = Get-AutoAclWorkspaceDecision -Inspection $inspection -Identity $identity -Principal $principal
} finally {
    $readHandle.Dispose()
}
if ($decision.State -eq 'denied') { throw $decision.Reason }
if ($decision.State -eq 'ready') { Write-Output 'ready'; exit 0 }
if ($decision.State -eq 'foreign-owner') { throw $decision.Reason }
if ($decision.State -ne 'needs-preparation') { throw "Unexpected workspace ACL decision state: $($decision.State)" }

# Only a folder that still needs the ACE opens a write handle. Every baseline
# read, pre-write check, write, read-back, rollback and rollback check in this
# transaction uses this one handle, never a path reopened per step.
$outcome = $null
$writeHandle = [AutoAclDirectoryDaclHandle]::OpenWrite($item.FullName)
try {
    $baseline = $writeHandle.ReadDescriptor()
    $inspection = [AutoAclDirectoryDacl]::Inspect($baseline)
    $decision = Get-AutoAclWorkspaceDecision -Inspection $inspection -Identity $identity -Principal $Principal
    if ($decision.State -eq 'denied' -or $decision.State -eq 'foreign-owner') { throw $decision.Reason }

    if ($decision.State -eq 'ready') {
        $outcome = 'ready'
    } elseif ($decision.State -eq 'needs-preparation') {
        # Pure add first: unsupported reversible states fail before any receipt.
        $updated = [AutoAclDirectoryDacl]::AddExplicitWriteOwner($baseline, $identity.User.Value)
        $insertIndex = $inspection.InsertIndex

        # Recheck the full raw baseline on the write handle before creating a
        # receipt. ApplyVerified performs the same check again immediately
        # before SetKernelObjectSecurity.
        $writeHandle.EnsureBaseline($baseline)

        [IO.Directory]::CreateDirectory($BackupDir) | Out-Null
        $receipt = Join-Path $BackupDir (([guid]::NewGuid().ToString()) + '.json')
        @{
            workspace = $item.FullName
            userSid = $identity.User.Value
            dacl = $inspection.DaclSddl
            added = 'WRITE_OWNER (directory only)'
            schemaVersion = 1
            plugin = 'AUTO-ACL'
            createdAtUtc = [DateTime]::UtcNow.ToString('o')
        } | ConvertTo-Json | Set-Content -LiteralPath $receipt -Encoding UTF8

        [AutoAclDirectoryDacl]::ApplyVerified($writeHandle, $baseline, $updated, $identity.User.Value, $insertIndex)
        $outcome = 'prepared'
    } else {
        throw "Unexpected workspace ACL decision state after reopening: $($decision.State)"
    }
} finally {
    $writeHandle.Dispose()
}
if ($outcome -eq 'ready') { Write-Output 'ready'; exit 0 }
if ($outcome -eq 'prepared') { Write-Output 'prepared'; exit 0 }
throw 'Unexpected workspace ACL write outcome.'
