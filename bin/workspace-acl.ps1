# Pure workspace-prerequisite decisions for prepare-workspace.ps1.
# Dot-source only after the caller's language-mode guard and after loading
# workspace-acl-dacl.cs: this file performs no I/O and never changes an ACL; it
# only reads the already-parsed raw DACL inspection it is handed.
function Get-AutoAclWorkspaceRights {
    param(
        [Parameter(Mandatory = $true)][AutoAclDaclInspection]$Inspection,
        [Parameter(Mandatory = $true)][Security.Principal.WindowsIdentity]$Identity,
        [Parameter(Mandatory = $true)][Security.Principal.WindowsPrincipal]$Principal
    )
    $allow = 0L
    $deny = 0L
    foreach ($ace in $Inspection.Aces) {
        if ($ace.InheritOnly) { continue }
        $active = $ace.Sid -eq $Identity.User.Value
        if (!$active) {
            $sid = [Security.Principal.SecurityIdentifier]::new($ace.Sid)
            $active = $Principal.IsInRole($sid)
        }
        if (!$active) { continue }
        if ($ace.AceType -eq 1) {
            $deny = $deny -bor [long]$ace.Mask
        } else {
            $allow = $allow -bor [long]$ace.Mask
        }
    }
    [pscustomobject]@{ Allow = $allow; Deny = $deny }
}

<#
Decide what preparation must do from the raw Inspection snapshot, without
touching anything.

State semantics:
- "null": SE_DACL_PRESENT is set but the DACL pointer is NULL. A NULL DACL
  grants Everyone full access (Allow), so the workspace is already ready and
  must not receive an ACE or receipt.
- "missing": SE_DACL_PRESENT is not set (or no DACL is present). This is not a
  NULL DACL; fail closed with an unsupported-state error.
- "empty": a present DACL with zero ACEs can receive the explicit ACE at
  index 0 when the caller owns the directory.
- "nonempty": effective rights come from the raw ACE snapshots below.

An explicit effective denial ends the decision; an already effective
WRITE_OWNER allow is accepted as-is; only a folder that still needs the ACE
requires the caller to own it.
#>
function Get-AutoAclWorkspaceDecision {
    param(
        [Parameter(Mandatory = $true)][AutoAclDaclInspection]$Inspection,
        [Parameter(Mandatory = $true)][Security.Principal.WindowsIdentity]$Identity,
        [Parameter(Mandatory = $true)][Security.Principal.WindowsPrincipal]$Principal
    )
    if ($Inspection.State -eq 'missing') {
        throw 'Unsupported DACL state: SE_DACL_PRESENT is not set; refusing ACL preparation because a missing DACL is not a NULL DACL.'
    }
    if ($Inspection.State -eq 'null') {
        return [pscustomobject]@{ State = 'ready' }
    }
    if ($Inspection.State -ne 'empty' -and $Inspection.State -ne 'nonempty') {
        throw "Unsupported DACL state: $($Inspection.State)"
    }

    $needed = [long][Security.AccessControl.FileSystemRights]::TakeOwnership
    $rights = Get-AutoAclWorkspaceRights -Inspection $Inspection -Identity $Identity -Principal $Principal
    if (($rights.Deny -band $needed) -ne 0) {
        return [pscustomobject]@{
            State = 'denied'
            Reason = 'Explicit effective denial of WRITE_OWNER; refusing to override user policy'
        }
    }
    if (($rights.Allow -band $needed) -ne 0) {
        return [pscustomobject]@{ State = 'ready' }
    }

    $owner = $Inspection.OwnerSid
    if ($null -eq $owner -or $owner -ne $Identity.User.Value) {
        $display = '<missing>'
        if ($null -ne $owner) { $display = $owner }
        return [pscustomobject]@{
            State = 'foreign-owner'
            Owner = $owner
            Reason = "Workspace is not owned by the current user (owner $display, caller $($Identity.User.Value)) and does not already grant WRITE_OWNER; automatic ACL preparation only adds that ACE to a directory the current user owns. Grant WRITE_OWNER on this directory, take ownership of it, or use danger-full-access."
        }
    }
    [pscustomobject]@{ State = 'needs-preparation' }
}

<#
Classify one reparse tag for the preparation branch. This is pure: it never
opens the point, it only judges the tag value the caller read.
Only the proven cloud-files family is allowed through; every other tag fails
closed. Decimal constants avoid Windows PowerShell 5.1 in-band hex folding.
#>
function Get-AutoAclReparseTagDecision {
    param(
        [Parameter(Mandatory = $true)][uint32]$Tag
    )
    # 4294905855 is 0xFFFF0FFF (family mask); 2415919130 is 0x9000001A.
    if (($Tag -band 4294905855) -eq 2415919130) { return [pscustomobject]@{ State = 'cloud' } }
    return [pscustomobject]@{ State = 'unsupported' }
}

<#
Classify one workspace spelling for NTFS ACL evaluation. Pure.
\\wsl.localhost\<distro> and \\wsl$\<distro> are the WSL 9P redirector and
have no NTFS security descriptor to prepare; everything else is evaluated as NTFS.

The unchanged -match is intentionally wide:
- accepts a leading \\wsl.localhost\ or \\wsl$\ host component;
- also accepts the optional \\?\UNC\ prefix before either host;
- is case-insensitive;
- accepts host-only spellings such as \\wsl.localhost\ and \\wsl$\;
- does not accept \\wsl.localhost.evil\, ordinary UNC paths, or local drives.
#>
function Get-AutoAclWorkspaceNtfsState {
    param(
        [Parameter(Mandatory = $true)][string]$Path
    )
    if ($Path -match '^(\\\\(\?\\UNC\\)?wsl(\.localhost|\$)\\)') { return 'wsl-redirector' }
    return 'ntfs'
}
