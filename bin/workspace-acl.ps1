# Pure workspace-prerequisite decisions for prepare-workspace.ps1.
# Dot-source only after the caller's language-mode guard: this file performs no
# I/O and never changes an ACL; it only reads the DACL it is handed.
function Get-AutoAclWorkspaceRights {
    param(
        [Parameter(Mandatory = $true)][Security.AccessControl.DirectorySecurity]$Acl,
        [Parameter(Mandatory = $true)][Security.Principal.WindowsIdentity]$Identity,
        [Parameter(Mandatory = $true)][Security.Principal.WindowsPrincipal]$Principal
    )
    $allow = 0L
    $deny = 0L
    foreach ($rule in $Acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
        if ($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) { continue }
        $active = $rule.IdentityReference.Value -eq $Identity.User.Value -or $Principal.IsInRole($rule.IdentityReference)
        if (!$active) { continue }
        if ($rule.AccessControlType -eq [Security.AccessControl.AccessControlType]::Deny) {
            $deny = $deny -bor [long]$rule.FileSystemRights
        } else {
            $allow = $allow -bor [long]$rule.FileSystemRights
        }
    }
    [pscustomobject]@{ Allow = $allow; Deny = $deny }
}

<#
Decide what preparation must do, without touching anything.
An explicit effective denial ends the decision; an already effective
WRITE_OWNER is accepted as-is; only a folder that still needs the ACE requires
the caller to own it.
#>
function Get-AutoAclWorkspaceDecision {
    param(
        [Parameter(Mandatory = $true)][Security.AccessControl.DirectorySecurity]$Acl,
        [Parameter(Mandatory = $true)][Security.Principal.WindowsIdentity]$Identity,
        [Parameter(Mandatory = $true)][Security.Principal.WindowsPrincipal]$Principal
    )
    $needed = [long][Security.AccessControl.FileSystemRights]::TakeOwnership
    $rights = Get-AutoAclWorkspaceRights -Acl $Acl -Identity $Identity -Principal $Principal
    if (($rights.Deny -band $needed) -ne 0) {
        return [pscustomobject]@{
            State = 'denied'
            Reason = 'Explicit effective denial of WRITE_OWNER; refusing to override user policy'
        }
    }
    if (($rights.Allow -band $needed) -ne 0) {
        return [pscustomobject]@{ State = 'ready' }
    }
    $owner = $Acl.GetOwner([Security.Principal.SecurityIdentifier]).Value
    if ($owner -ne $Identity.User.Value) {
        return [pscustomobject]@{
            State = 'foreign-owner'
            Owner = $owner
            Reason = "Workspace is not owned by the current user (owner $owner, caller $($Identity.User.Value)) and does not already grant WRITE_OWNER; automatic ACL preparation only adds that ACE to a directory the current user owns. Grant WRITE_OWNER on this directory, take ownership of it, or use danger-full-access."
        }
    }
    # A NULL DACL owned by the caller also lands here and receives an explicit ACE.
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
#>
function Get-AutoAclWorkspaceNtfsState {
    param(
        [Parameter(Mandatory = $true)][string]$Path
    )
    if ($Path -match '^(\\\\(\?\\UNC\\)?wsl(\.localhost|\$)\\)') { return 'wsl-redirector' }
    return 'ntfs'
}
