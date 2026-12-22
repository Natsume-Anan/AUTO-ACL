# Pure in-memory contract tests for bin/workspace-acl-dacl.cs and bin/workspace-acl.ps1.
# Runs under Windows PowerShell 5.1. No real ACL is opened or changed here.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$repo = $env:AUTO_ACL_REPO
if ([string]::IsNullOrEmpty($repo)) { throw 'AUTO_ACL_REPO is required' }

Add-Type -TypeDefinition ([IO.File]::ReadAllText((Join-Path $repo 'bin\workspace-acl-dacl.cs')))
. (Join-Path $repo 'bin\workspace-acl.ps1')

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Security.Principal;

public static class AutoAclDecisionFixture
{
    private static void WriteU16(byte[] data, int offset, int value)
    {
        data[offset] = (byte)(value & 0xff);
        data[offset + 1] = (byte)((value >> 8) & 0xff);
    }

    private static void WriteU32(byte[] data, int offset, uint value)
    {
        data[offset] = (byte)(value & 0xff);
        data[offset + 1] = (byte)((value >> 8) & 0xff);
        data[offset + 2] = (byte)((value >> 16) & 0xff);
        data[offset + 3] = (byte)((value >> 24) & 0xff);
    }

    private static ushort ReadU16(byte[] data, int offset)
    {
        return (ushort)(data[offset] | (data[offset + 1] << 8));
    }

    private static uint ReadU32(byte[] data, int offset)
    {
        return (uint)data[offset] | ((uint)data[offset + 1] << 8) | ((uint)data[offset + 2] << 16) | ((uint)data[offset + 3] << 24);
    }

    private static uint ParseUInt(string text)
    {
        text = text.Trim();
        if (text.StartsWith("0x", StringComparison.OrdinalIgnoreCase))
            return Convert.ToUInt32(text.Substring(2), 16);
        return Convert.ToUInt32(text, 10);
    }

    private static byte[] SidBytes(string sid)
    {
        SecurityIdentifier identifier = new SecurityIdentifier(sid);
        byte[] bytes = new byte[identifier.BinaryLength];
        identifier.GetBinaryForm(bytes, 0);
        return bytes;
    }

    public static byte[] AceFromSpec(string spec)
    {
        string[] parts = spec.Split(',');
        if (parts.Length != 4)
            throw new ArgumentException("ACE spec must be type,flags,mask,sid: " + spec);
        byte type = (byte)ParseUInt(parts[0]);
        byte flags = (byte)ParseUInt(parts[1]);
        uint mask = ParseUInt(parts[2]);
        byte[] sid = SidBytes(parts[3].Trim());
        int size = 8 + sid.Length;
        byte[] ace = new byte[size];
        ace[0] = type;
        ace[1] = flags;
        WriteU16(ace, 2, size);
        WriteU32(ace, 4, mask);
        Buffer.BlockCopy(sid, 0, ace, 8, sid.Length);
        return ace;
    }

    public static byte[] BuildAcl(byte revision, string[] specs)
    {
        List<byte> body = new List<byte>();
        foreach (string spec in specs)
        {
            byte[] ace = AceFromSpec(spec);
            body.AddRange(ace);
        }
        int size = 8 + body.Count;
        byte[] acl = new byte[size];
        acl[0] = revision;
        acl[1] = 0;
        WriteU16(acl, 2, size);
        WriteU16(acl, 4, specs.Length);
        WriteU16(acl, 6, 0);
        body.CopyTo(acl, 8);
        return acl;
    }

    public static byte[] Build(string ownerSid, int flags, string[] specs)
    {
        byte[] owner = String.IsNullOrEmpty(ownerSid) ? null : SidBytes(ownerSid);
        bool present = (flags & 0x0004) != 0;
        byte[] acl = null;
        if (present && specs != null)
            acl = BuildAcl(2, specs);
        int total = 20 + (owner == null ? 0 : owner.Length) + (acl == null ? 0 : acl.Length);
        byte[] sd = new byte[total];
        sd[0] = 1;
        sd[1] = 0;
        WriteU16(sd, 2, flags);
        int offset = 20;
        if (owner != null)
        {
            WriteU32(sd, 4, (uint)offset);
            Buffer.BlockCopy(owner, 0, sd, offset, owner.Length);
            offset += owner.Length;
        }
        if (acl != null)
        {
            WriteU32(sd, 16, (uint)offset);
            Buffer.BlockCopy(acl, 0, sd, offset, acl.Length);
        }
        return sd;
    }

    public static int DaclOffsetOf(byte[] descriptor)
    {
        return (int)ReadU32(descriptor, 16);
    }

    public static int AceOffsetOf(byte[] descriptor, int index)
    {
        int dacl = (int)ReadU32(descriptor, 16);
        int count = ReadU16(descriptor, dacl + 4);
        if (index < 0 || index >= count)
            throw new ArgumentOutOfRangeException("index");
        int cursor = dacl + 8;
        for (int current = 0; current < index; current++)
            cursor += ReadU16(descriptor, cursor + 2);
        return cursor;
    }

    private static byte[] AceBytes(byte[] descriptor, int index)
    {
        int offset = AceOffsetOf(descriptor, index);
        int size = ReadU16(descriptor, offset + 2);
        byte[] raw = new byte[size];
        Buffer.BlockCopy(descriptor, offset, raw, 0, size);
        return raw;
    }

    public static byte[] WithFlags(byte[] descriptor, int flags)
    {
        byte[] copy = (byte[])descriptor.Clone();
        WriteU16(copy, 2, flags);
        return copy;
    }

    public static byte[] WithByte(byte[] descriptor, int offset, byte value)
    {
        byte[] copy = (byte[])descriptor.Clone();
        copy[offset] = value;
        return copy;
    }

    public static byte[] WithU16(byte[] descriptor, int offset, int value)
    {
        byte[] copy = (byte[])descriptor.Clone();
        WriteU16(copy, offset, value);
        return copy;
    }

    public static byte[] WithU32(byte[] descriptor, int offset, uint value)
    {
        byte[] copy = (byte[])descriptor.Clone();
        WriteU32(copy, offset, value);
        return copy;
    }

    public static byte[] Truncate(byte[] descriptor, int length)
    {
        byte[] copy = new byte[length];
        Buffer.BlockCopy(descriptor, 0, copy, 0, length);
        return copy;
    }

    public static byte[] SetAceByte(byte[] descriptor, int index, int offsetInAce, byte value)
    {
        int offset = AceOffsetOf(descriptor, index);
        int size = ReadU16(descriptor, offset + 2);
        if (offsetInAce < 0 || offsetInAce >= size)
            throw new ArgumentOutOfRangeException("offsetInAce");
        byte[] copy = (byte[])descriptor.Clone();
        copy[offset + offsetInAce] = value;
        return copy;
    }

    public static byte[] SetAceType(byte[] descriptor, int index, byte type)
    {
        return SetAceByte(descriptor, index, 0, type);
    }

    public static byte[] SetAceFlags(byte[] descriptor, int index, byte flags)
    {
        return SetAceByte(descriptor, index, 1, flags);
    }

    public static byte[] SetAceMask(byte[] descriptor, int index, uint mask)
    {
        byte[] copy = (byte[])descriptor.Clone();
        int offset = AceOffsetOf(copy, index);
        WriteU32(copy, offset + 4, mask);
        return copy;
    }

    public static byte[] SwapAces(byte[] descriptor, int first, int second)
    {
        int dacl = (int)ReadU32(descriptor, 16);
        int aclSize = ReadU16(descriptor, dacl + 2);
        int count = ReadU16(descriptor, dacl + 4);
        List<byte[]> list = new List<byte[]>();
        for (int i = 0; i < count; i++)
            list.Add(AceBytes(descriptor, i));
        byte[] temp = list[first];
        list[first] = list[second];
        list[second] = temp;
        byte[] newAcl = new byte[aclSize];
        Buffer.BlockCopy(descriptor, dacl, newAcl, 0, 8);
        int cursor = 8;
        foreach (byte[] ace in list)
        {
            Buffer.BlockCopy(ace, 0, newAcl, cursor, ace.Length);
            cursor += ace.Length;
        }
        if (cursor != aclSize)
            throw new InvalidOperationException("Swap changed ACL size");
        byte[] copy = (byte[])descriptor.Clone();
        Buffer.BlockCopy(newAcl, 0, copy, dacl, aclSize);
        return copy;
    }

    public static byte[] RemoveAce(byte[] descriptor, int index)
    {
        int dacl = (int)ReadU32(descriptor, 16);
        int aclSize = ReadU16(descriptor, dacl + 2);
        int count = ReadU16(descriptor, dacl + 4);
        List<byte[]> list = new List<byte[]>();
        int removedLength = 0;
        for (int i = 0; i < count; i++)
        {
            byte[] ace = AceBytes(descriptor, i);
            if (i == index)
                removedLength = ace.Length;
            else
                list.Add(ace);
        }
        int newSize = aclSize - removedLength;
        byte[] newAcl = new byte[newSize];
        Buffer.BlockCopy(descriptor, dacl, newAcl, 0, 8);
        WriteU16(newAcl, 2, newSize);
        WriteU16(newAcl, 4, count - 1);
        int cursor = 8;
        foreach (byte[] ace in list)
        {
            Buffer.BlockCopy(ace, 0, newAcl, cursor, ace.Length);
            cursor += ace.Length;
        }
        if (cursor != newSize)
            throw new InvalidOperationException("Remove changed ACL size unexpectedly");
        byte[] copy = new byte[descriptor.Length - removedLength];
        Buffer.BlockCopy(descriptor, 0, copy, 0, dacl);
        Buffer.BlockCopy(newAcl, 0, copy, dacl, newSize);
        int tail = dacl + aclSize;
        if (tail < descriptor.Length)
            Buffer.BlockCopy(descriptor, tail, copy, dacl + newSize, descriptor.Length - tail);
        return copy;
    }
}
'@

$script:sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = [Security.Principal.WindowsPrincipal]::new($identity)
$script:results = New-Object System.Collections.ArrayList

function Add-Result([string]$Name, [bool]$Ok, [string]$Detail) {
    [void]$script:results.Add([pscustomobject]@{ name = $Name; ok = $Ok; detail = $Detail })
}

function Run-Case([string]$Name, [scriptblock]$Body) {
    try {
        & $Body
        Add-Result $Name $true ''
    } catch {
        Add-Result $Name $false $_.Exception.Message
    }
}

function Fail([string]$Message) { throw $Message }

function Assert-True([bool]$Condition, [string]$Message) {
    if (!$Condition) { Fail $Message }
}

function Assert-Equal([object]$Actual, [object]$Expected, [string]$Message) {
    if ($Actual -ne $Expected) { Fail "$Message (expected <$Expected>, got <$Actual>)" }
}

function Assert-Null([object]$Actual, [string]$Message) {
    if ($null -ne $Actual) { Fail "$Message (expected null, got <$Actual>)" }
}

function Assert-NotNull([object]$Actual, [string]$Message) {
    if ($null -eq $Actual) { Fail "$Message (expected a value, got null)" }
}

function Assert-BytesEqual([byte[]]$Actual, [byte[]]$Expected, [string]$Message) {
    if ($null -eq $Actual -or $null -eq $Expected) { Fail "$Message (null byte array)" }
    $a = [Convert]::ToBase64String($Actual)
    $e = [Convert]::ToBase64String($Expected)
    if ($a -cne $e) { Fail "$Message (bytes differ: actual $a expected $e)" }
}

function Assert-Throws([scriptblock]$Action, [string]$Pattern, [string]$Label) {
    $caught = $null
    try { & $Action | Out-Null } catch { $caught = $_ }
    if ($null -eq $caught) { Fail "$Label (expected error matching /$Pattern/, nothing thrown)" }
    $message = $caught.Exception.Message
    if ($message -notmatch $Pattern) { Fail "$Label (expected /$Pattern/, got: $message)" }
}

function New-Sd {
    param(
        [Parameter(Mandatory = $true)][int]$Flags,
        [AllowNull()][AllowEmptyCollection()][string[]]$Aces = $null,
        [string]$OwnerSid = $script:sid
    )
    return ,([AutoAclDecisionFixture]::Build($OwnerSid, $Flags, $Aces))
}

function Inspect-Sd([byte[]]$Descriptor) {
    return [AutoAclDirectoryDacl]::Inspect($Descriptor)
}

function Decide([byte[]]$Descriptor) {
    $inspection = [AutoAclDirectoryDacl]::Inspect($Descriptor)
    return Get-AutoAclWorkspaceDecision -Inspection $inspection -Identity $identity -Principal $principal
}

$plain = 0x8004
$ai = 0x8404
$pOnly = 0x9004
$pai = 0x9404
$arOnly = 0x8104
$arAi = 0x8504
$ownerDefaulted = 0x8005
$writeOwner = '0x00080000'
$writeOwnerAceSpec = "0,0,$writeOwner,$($script:sid)"
$foreignSid = 'S-1-5-18'
$everyoneSid = 'S-1-1-0'

# ---------------------------------------------------------------------------
# State classification and raw inspection shape
# ---------------------------------------------------------------------------

Run-Case 'state: present DACL with zero ACEs is empty at insert index 0' {
    $sd = New-Sd -Flags $ai -Aces @()
    $i = Inspect-Sd $sd
    Assert-Equal $i.State 'empty' 'empty state'
    Assert-Equal $i.AceCount 0 'empty count'
    Assert-Equal $i.InsertIndex 0 'empty insertion index'
    Assert-Equal $i.ControlFlags $ai 'raw control flags preserved'
    Assert-Equal $i.OwnerSid $script:sid 'owner SID'
    Assert-NotNull $i.DaclSddl 'SDDL text'
}

Run-Case 'state: nonempty inspection preserves canonical ACE fields and raw bytes' {
    $specs = @(
        "1,0,0x00000002,$($script:sid)",
        "0,0,0x001200A9,$($script:sid)",
        "1,0x10,0x00010000,$($script:sid)",
        "0,0x13,0x001301BF,$($script:sid)"
    )
    $sd = New-Sd -Flags $ai -Aces $specs
    $i = Inspect-Sd $sd
    Assert-Equal $i.State 'nonempty' 'nonempty state'
    Assert-Equal $i.AceCount 4 'ACE count'
    Assert-Equal $i.InsertIndex 2 'first inherited ACE index'
    Assert-Equal $i.Aces[0].Type 'deny' 'explicit deny type'
    Assert-Equal $i.Aces[0].AceType 1 'deny numeric type'
    Assert-Equal $i.Aces[0].Flags 0 'explicit deny flags'
    Assert-Equal $i.Aces[0].Mask ([uint32]2) 'explicit deny mask'
    Assert-Equal $i.Aces[1].Type 'allow' 'explicit allow type'
    Assert-True (!$i.Aces[1].Inherited) 'explicit allow not inherited'
    Assert-True (!$i.Aces[1].InheritOnly) 'explicit allow not inherit-only'
    Assert-True $i.Aces[2].Inherited 'inherited deny flag'
    Assert-True $i.Aces[3].Inherited 'inherited allow flag'
    Assert-Equal $i.Aces[3].Flags 0x13 'inherited allow flags'
    Assert-Equal $i.Aces[3].Mask ([uint32]0x001301BF) 'inherited allow mask'
    for ($n = 0; $n -lt $specs.Length; $n++) {
        $expectedRaw = [AutoAclDecisionFixture]::AceFromSpec($specs[$n])
        Assert-BytesEqual $i.Aces[$n].Raw $expectedRaw "ACE $n raw snapshot"
    }
    $mutated = $i.Aces[0].Raw
    $mutated[0] = 99
    Assert-Equal $i.Aces[0].Raw[0] 1 'Raw returns a defensive copy'
}

Run-Case 'state: missing SE_DACL_PRESENT is missing and fails closed' {
    $sd = New-Sd -Flags 0x8000 -Aces $null
    $i = Inspect-Sd $sd
    Assert-Equal $i.State 'missing' 'missing state'
    Assert-Equal $i.InsertIndex -1 'missing insert index'
    Assert-Throws { Decide $sd } 'Unsupported DACL state: SE_DACL_PRESENT is not set' 'decision refuses missing'
    Assert-Throws { [AutoAclDirectoryDacl]::AddExplicitWriteOwner($sd, $script:sid) } 'Unsupported DACL state' 'add refuses missing'
    Assert-NotNull ([AutoAclDirectoryDacl]::VerifyWrite($sd, $sd, $script:sid, 0)) 'VerifyWrite refuses missing baseline'
}

Run-Case 'state: present NULL DACL is null, ready, and never modified' {
    $sd = New-Sd -Flags $ai -Aces $null -OwnerSid $foreignSid
    $i = Inspect-Sd $sd
    Assert-Equal $i.State 'null' 'null state'
    Assert-Equal $i.AceCount 0 'null count'
    Assert-Equal $i.InsertIndex -1 'null insert index'
    $decision = Decide $sd
    Assert-Equal $decision.State 'ready' 'NULL DACL grants Everyone full access'
    Assert-Throws { [AutoAclDirectoryDacl]::AddExplicitWriteOwner($sd, $script:sid) } 'Unsupported DACL state' 'add refuses null DACL'
    Assert-NotNull ([AutoAclDirectoryDacl]::VerifyWrite($sd, $sd, $script:sid, 0)) 'VerifyWrite refuses null baseline'
}

Run-Case 'state: empty DACL decision depends on ownership' {
    $current = New-Sd -Flags $ai -Aces @()
    Assert-Equal (Decide $current).State 'needs-preparation' 'empty current-owner needs preparation'
    $foreign = New-Sd -Flags $ai -Aces @() -OwnerSid $foreignSid
    $decision = Decide $foreign
    Assert-Equal $decision.State 'foreign-owner' 'empty foreign owner'
    Assert-True ($decision.Reason.StartsWith('Workspace is not owned by the current user')) 'foreign-owner reason prefix'
}

# ---------------------------------------------------------------------------
# Malformed descriptors
# ---------------------------------------------------------------------------

Run-Case 'malformed: null, empty, short, oversized, and wrong revision fail closed' {
    Assert-Throws { Inspect-Sd $null } 'Invalid DACL descriptor' 'null descriptor'
    Assert-Throws { Inspect-Sd ([byte[]]@()) } 'Invalid DACL descriptor' 'empty descriptor'
    Assert-Throws { Inspect-Sd ([byte[]](1..19)) } 'Invalid DACL descriptor' 'short descriptor'
    $big = New-Object byte[] 1048577
    $big[0] = 1
    Assert-Throws { Inspect-Sd $big } 'Invalid DACL descriptor' 'oversized descriptor'
    $sd = New-Sd -Flags $ai -Aces @($writeOwnerAceSpec)
    Assert-Throws { Inspect-Sd ([AutoAclDecisionFixture]::WithByte($sd, 0, [byte]2)) } 'Invalid DACL descriptor' 'unsupported SD revision'
    Assert-Throws { Inspect-Sd ([AutoAclDecisionFixture]::Truncate($sd, $sd.Length - 1)) } 'Invalid DACL descriptor' 'truncated descriptor tail'
}

Run-Case 'malformed: DACL offsets and header fields fail closed' {
    $sd = New-Sd -Flags $ai -Aces @($writeOwnerAceSpec)
    $dacl = [AutoAclDecisionFixture]::DaclOffsetOf($sd)
    Assert-Throws { Inspect-Sd ([AutoAclDecisionFixture]::WithU32($sd, 16, [uint32]0xFFFF)) } 'Invalid DACL descriptor' 'DACL offset out of range'
    Assert-Throws { Inspect-Sd ([AutoAclDecisionFixture]::WithU32($sd, 16, [uint32]0x10003)) } 'Invalid DACL descriptor' 'unaligned DACL offset'
    $noPresent = [AutoAclDecisionFixture]::WithFlags($sd, ($ai -band (-bnot 0x0004)))
    Assert-Throws { Inspect-Sd $noPresent } 'Invalid DACL descriptor' 'DACL offset without present bit'
    Assert-Throws { Inspect-Sd ([AutoAclDecisionFixture]::WithByte($sd, $dacl, [byte]7)) } 'Invalid DACL descriptor' 'unsupported ACL revision'
    Assert-Throws { Inspect-Sd ([AutoAclDecisionFixture]::WithByte($sd, $dacl + 1, [byte]1)) } 'Invalid DACL descriptor' 'ACL reserved byte'
    Assert-Throws { Inspect-Sd ([AutoAclDecisionFixture]::WithU16($sd, $dacl + 2, 7)) } 'Invalid DACL descriptor' 'ACL size smaller than header'
    Assert-Throws { Inspect-Sd ([AutoAclDecisionFixture]::WithU16($sd, $dacl + 2, ($sd.Length - $dacl + 4))) } 'Invalid DACL descriptor' 'ACL size beyond descriptor'
    Assert-Throws { Inspect-Sd ([AutoAclDecisionFixture]::WithU16($sd, $dacl + 2, ($sd.Length - $dacl + 4 + 4))) } 'Invalid DACL descriptor' 'ACL size overflow'
    Assert-Throws { Inspect-Sd ([AutoAclDecisionFixture]::WithU16($sd, $dacl + 2, 12)) } 'Invalid DACL descriptor' 'ACL trailing bytes within descriptor'
}

Run-Case 'malformed: ACE headers, sizes, counts, and SID lengths fail closed' {
    $sd = New-Sd -Flags $ai -Aces @($writeOwnerAceSpec)
    $dacl = [AutoAclDecisionFixture]::DaclOffsetOf($sd)
    $ace = [AutoAclDecisionFixture]::AceOffsetOf($sd, 0)
    Assert-Throws { Inspect-Sd ([AutoAclDecisionFixture]::WithU16($sd, $ace + 2, 2)) } 'Invalid DACL descriptor' 'ACE size below header'
    Assert-Throws { Inspect-Sd ([AutoAclDecisionFixture]::WithU16($sd, $ace + 2, 6)) } 'Invalid DACL descriptor' 'ACE size below standard prefix'
    Assert-Throws { Inspect-Sd ([AutoAclDecisionFixture]::WithU16($sd, $ace + 2, ($sd.Length - $ace + 4))) } 'Invalid DACL descriptor' 'ACE extends past DACL'
    Assert-Throws { Inspect-Sd ([AutoAclDecisionFixture]::WithU16($sd, $ace + 2, ($sd.Length - $ace - 4))) } 'Invalid DACL descriptor' 'ACE trailing bytes inside ACL'
    Assert-Throws { Inspect-Sd ([AutoAclDecisionFixture]::WithU16($sd, $dacl + 4, 2)) } 'Invalid DACL descriptor' 'ACE count larger than present ACEs'
    Assert-Throws { Inspect-Sd ([AutoAclDecisionFixture]::WithU16($sd, $dacl + 4, 0)) } 'Invalid DACL descriptor' 'ACE count zero with trailing bytes'
    $badSid = [AutoAclDecisionFixture]::WithByte($sd, $ace + 8, [byte]2)
    Assert-Throws { Inspect-Sd $badSid } 'Invalid DACL descriptor' 'bad SID revision'
    $tooMany = [AutoAclDecisionFixture]::WithByte($sd, $ace + 9, [byte]16)
    Assert-Throws { Inspect-Sd $tooMany } 'Invalid DACL descriptor' 'too many SID sub-authorities'
    $sidLen = [AutoAclDecisionFixture]::WithByte($sd, $ace + 9, [byte]0)
    Assert-Throws { Inspect-Sd $sidLen } 'Invalid DACL descriptor' 'SID length mismatch with ACE size'
}

# ---------------------------------------------------------------------------
# Control flags and ACE forms
# ---------------------------------------------------------------------------

Run-Case 'control flags: every documented readable combination is accepted' {
    $accepted = @($plain, $ai, $arOnly, $arAi, $pOnly, $pai, $ownerDefaulted, 0x8405, 0x9005, 0x9405, 0x9505)
    foreach ($flags in $accepted) {
        $sd = New-Sd -Flags $flags -Aces @($writeOwnerAceSpec)
        $i = Inspect-Sd $sd
        Assert-Equal $i.State 'nonempty' "flags 0x$($flags.ToString('X4')) inspect state"
        Assert-Equal $i.ControlFlags $flags "flags 0x$($flags.ToString('X4')) preserved"
    }
}

Run-Case 'control flags: missing SELF_RELATIVE and every unsupported bit fail closed' {
    $badFlags = @(
        0x0004, 0x8006, 0x800C, 0x8014, 0x8024, 0x8044, 0x8084,
        0x8204, 0x8804, 0xA004, 0xC004, 0x8406, 0x8408, 0x840C, 0x8414,
        0x8424, 0x8444, 0x8484, 0x8604, 0x8C04, 0xA404, 0xF404
    )
    foreach ($flags in $badFlags) {
        $sd = New-Sd -Flags $flags -Aces @($writeOwnerAceSpec)
        Assert-Throws { Inspect-Sd $sd } 'Unsupported DACL control flags' "flags 0x$($flags.ToString('X4')) must fail closed"
    }
}

Run-Case 'control flags: AR and OWNER_DEFAULTED are inspectable but never writable here' {
    $nonReversible = @($arOnly, $arAi, $ownerDefaulted, 0x8405, 0x9005, 0x9405, 0x9505)
    foreach ($flags in $nonReversible) {
        $sd = New-Sd -Flags $flags -Aces @()
        Assert-Throws { [AutoAclDirectoryDacl]::AddExplicitWriteOwner($sd, $script:sid) } 'Unsupported DACL control flags' "flags 0x$($flags.ToString('X4')) add"
        $i = Inspect-Sd $sd
        $reason = [AutoAclDirectoryDacl]::VerifyWrite($sd, $sd, $script:sid, $i.InsertIndex)
        Assert-True ($reason -is [string] -and $reason.Length -gt 0) "flags 0x$($flags.ToString('X4')) VerifyWrite reason"
    }
}

Run-Case 'ACE forms: only standard Allow/Deny with known flags are accepted' {
    foreach ($type in @(2, 3, 5, 9)) {
        $spec = "$type,0,0x00000002,$($script:sid)"
        $sd = New-Sd -Flags $ai -Aces @($spec)
        Assert-Throws { Inspect-Sd $sd } 'Unsupported DACL ACE type' "ACE type $type"
    }
    foreach ($flags in @(0x20, 0x40, 0x80, 0x30, 0x50, 0xC0, 0xFF)) {
        $spec = "0,$flags,0x00000002,$($script:sid)"
        $sd = New-Sd -Flags $ai -Aces @($spec)
        Assert-Throws { Inspect-Sd $sd } 'Unsupported DACL ACE type' "ACE flags 0x$($flags.ToString('X2'))"
    }
    $known = @(
        "0,0x01,0x00000002,$($script:sid)",
        "0,0x02,0x00000002,$($script:sid)",
        "0,0x04,0x00000002,$($script:sid)",
        "0,0x08,0x00000002,$($script:sid)",
        "0,0x0F,0x00000002,$($script:sid)",
        "0,0x13,0x00000002,$($script:sid)",
        "0,0x1F,0x00000002,$($script:sid)"
    )
    foreach ($spec in $known) {
        $sd = New-Sd -Flags $ai -Aces @($spec)
        $i = Inspect-Sd $sd
        Assert-Equal $i.AceCount 1 "known ACE flags accepted: $spec"
        Assert-BytesEqual $i.Aces[0].Raw ([AutoAclDecisionFixture]::AceFromSpec($spec)) "known ACE raw: $spec"
    }
}

Run-Case 'canonical order: valid order accepted without reordering or merging' {
    $specs = @(
        "1,0x03,0x00000002,$($script:sid)",
        "0,0x03,0x00000002,$($script:sid)",
        "1,0x10,0x00000002,$($script:sid)",
        "0,0x13,0x00000002,$($script:sid)"
    )
    $sd = New-Sd -Flags $ai -Aces $specs
    $i = Inspect-Sd $sd
    Assert-Equal $i.InsertIndex 2 'first inherited index'
    for ($n = 0; $n -lt $specs.Length; $n++) {
        Assert-BytesEqual $i.Aces[$n].Raw ([AutoAclDecisionFixture]::AceFromSpec($specs[$n])) "raw position $n unchanged"
    }
}

Run-Case 'canonical order: every ranking inversion fails closed' {
    $deny = "1,0,0x00000002,$($script:sid)"
    $allow = "0,0,0x00000002,$($script:sid)"
    $inhDeny = "1,0x10,0x00000002,$($script:sid)"
    $inhAllow = "0,0x10,0x00000002,$($script:sid)"
    $badOrders = @(
        @($allow, $deny),
        @($inhDeny, $allow),
        @($inhAllow, $inhDeny),
        @($inhAllow, $deny),
        @($inhDeny, $allow, $inhAllow),
        @($deny, $inhAllow, $allow)
    )
    foreach ($order in $badOrders) {
        $sd = New-Sd -Flags $ai -Aces ([string[]]$order)
        Assert-Throws { Inspect-Sd $sd } 'Non-canonical DACL ACE order' 'ranking inversion'
    }
}

# ---------------------------------------------------------------------------
# AddExplicitWriteOwner and VerifyWrite
# ---------------------------------------------------------------------------

Run-Case 'add: empty baseline receives the exact explicit WRITE_OWNER ACE at index 0' {
    foreach ($flags in @($plain, $ai, $pOnly, $pai)) {
        $baseline = New-Sd -Flags $flags -Aces @()
        $before = Inspect-Sd $baseline
        $updated = [AutoAclDirectoryDacl]::AddExplicitWriteOwner($baseline, $script:sid)
        $after = Inspect-Sd $updated
        Assert-Equal $after.State 'nonempty' "flags 0x$($flags.ToString('X4')) updated state"
        Assert-Equal $after.AceCount 1 'updated ACE count'
        Assert-Equal $after.ControlFlags $flags 'control flags unchanged in updated bytes'
        $expectedAce = [AutoAclDecisionFixture]::AceFromSpec($writeOwnerAceSpec)
        Assert-BytesEqual $after.Aces[0].Raw $expectedAce 'new ACE exact bytes'
        Assert-Equal $after.Aces[0].AceType 0 'new ACE type allow'
        Assert-Equal $after.Aces[0].Flags 0 'new ACE flags none'
        Assert-Equal $after.Aces[0].Mask ([uint32]0x00080000) 'new ACE mask exactly WRITE_OWNER'
        Assert-Equal ([BitConverter]::ToUInt16($expectedAce, 2)) (8 + $expectedAce.Length - 8) 'expected ACE size self-consistent'
        Assert-Equal $before.InsertIndex 0 'baseline insertion index'
        Assert-Null ([AutoAclDirectoryDacl]::VerifyWrite($baseline, $updated, $script:sid, 0)) 'VerifyWrite accepts exact update'
    }
}

Run-Case 'add: inserts before first inherited ACE and keeps every old raw ACE in order' {
    $specs = @(
        "1,0,0x00000002,$($script:sid)",
        "0,0,0x001200A9,$($script:sid)",
        "1,0x10,0x00010000,$($script:sid)",
        "0,0x13,0x001301BF,$($script:sid)"
    )
    $baseline = New-Sd -Flags $ai -Aces $specs
    $before = Inspect-Sd $baseline
    Assert-Equal $before.InsertIndex 2 'insertion position'
    $updated = [AutoAclDirectoryDacl]::AddExplicitWriteOwner($baseline, $script:sid)
    $after = Inspect-Sd $updated
    Assert-Equal $after.AceCount 5 'updated count'
    Assert-Equal $after.ControlFlags $ai 'AI flag preserved in pure update'
    Assert-BytesEqual $after.Aces[0].Raw ([AutoAclDecisionFixture]::AceFromSpec($specs[0])) 'old 0'
    Assert-BytesEqual $after.Aces[1].Raw ([AutoAclDecisionFixture]::AceFromSpec($specs[1])) 'old 1'
    Assert-BytesEqual $after.Aces[2].Raw ([AutoAclDecisionFixture]::AceFromSpec($writeOwnerAceSpec)) 'inserted at 2'
    Assert-BytesEqual $after.Aces[3].Raw ([AutoAclDecisionFixture]::AceFromSpec($specs[2])) 'old 2 shifted'
    Assert-BytesEqual $after.Aces[4].Raw ([AutoAclDecisionFixture]::AceFromSpec($specs[3])) 'old 3 shifted'
    Assert-Null ([AutoAclDirectoryDacl]::VerifyWrite($baseline, $updated, $script:sid, $before.InsertIndex)) 'VerifyWrite accepts canonical insert'
}

Run-Case 'add: inherited-only baseline inserts at index 0; explicit-only baseline appends' {
    $inherited = "0,0x13,0x001200A9,$($script:sid)"
    $onlyInherited = New-Sd -Flags $ai -Aces @($inherited)
    $a = Inspect-Sd $onlyInherited
    Assert-Equal $a.InsertIndex 0 'inherited-only index'
    $u1 = [AutoAclDirectoryDacl]::AddExplicitWriteOwner($onlyInherited, $script:sid)
    $ui1 = Inspect-Sd $u1
    Assert-BytesEqual $ui1.Aces[0].Raw ([AutoAclDecisionFixture]::AceFromSpec($writeOwnerAceSpec)) 'new before inherited'
    Assert-BytesEqual $ui1.Aces[1].Raw ([AutoAclDecisionFixture]::AceFromSpec($inherited)) 'inherited shifted'

    $explicit = "0,0,0x001200A9,$($script:sid)"
    $onlyExplicit = New-Sd -Flags $plain -Aces @($explicit, $explicit)
    $b = Inspect-Sd $onlyExplicit
    Assert-Equal $b.InsertIndex 2 'explicit-only index is end'
    $u2 = [AutoAclDirectoryDacl]::AddExplicitWriteOwner($onlyExplicit, $script:sid)
    $ui2 = Inspect-Sd $u2
    Assert-BytesEqual $ui2.Aces[2].Raw ([AutoAclDecisionFixture]::AceFromSpec($writeOwnerAceSpec)) 'new appended after explicit'
    Assert-Equal $ui2.ControlFlags $plain 'plain flags preserved'
    Assert-Null ([AutoAclDirectoryDacl]::VerifyWrite($onlyExplicit, $u2, $script:sid, $b.InsertIndex)) 'explicit-only verify'
}

Run-Case 'add: missing, null, and non-reversible baselines are refused' {
    $nullSd = New-Sd -Flags $ai -Aces $null
    $missing = New-Sd -Flags 0x8000 -Aces $null
    Assert-Throws { [AutoAclDirectoryDacl]::AddExplicitWriteOwner($missing, $script:sid) } 'Unsupported DACL state' 'missing'
    Assert-Throws { [AutoAclDirectoryDacl]::AddExplicitWriteOwner($nullSd, $script:sid) } 'Unsupported DACL state' 'null'
    foreach ($flags in @($arOnly, $arAi, $ownerDefaulted, 0x9505)) {
        $sd = New-Sd -Flags $flags -Aces @()
        Assert-Throws { [AutoAclDirectoryDacl]::AddExplicitWriteOwner($sd, $script:sid) } 'Unsupported DACL control flags' "flags 0x$($flags.ToString('X4'))"
    }
}

Run-Case 'verify write: wrong index, mask, flags, type, SID, and wrong expected SID are rejected' {
    $specs = @("0,0,0x00000002,$($script:sid)", "0,0,0x00000004,$($script:sid)")
    $baseline = New-Sd -Flags $ai -Aces $specs
    $before = Inspect-Sd $baseline
    $index = $before.InsertIndex
    $updated = [AutoAclDirectoryDacl]::AddExplicitWriteOwner($baseline, $script:sid)
    $expectedAce = [AutoAclDecisionFixture]::AceFromSpec($writeOwnerAceSpec)
    Assert-Null ([AutoAclDirectoryDacl]::VerifyWrite($baseline, $updated, $script:sid, $index)) 'baseline positive'

    Assert-NotNull ([AutoAclDirectoryDacl]::VerifyWrite($baseline, $updated, $script:sid, ($index - 1))) 'index too low'
    Assert-NotNull ([AutoAclDirectoryDacl]::VerifyWrite($baseline, $updated, $script:sid, ($index + 1))) 'index too high'
    Assert-NotNull ([AutoAclDirectoryDacl]::VerifyWrite($baseline, $updated, $script:sid, -1)) 'negative index'

    foreach ($mask in @(0x00180000, 0x00040000, 0x00100000, 0x00000000, 0x00080001)) {
        $bad = [AutoAclDecisionFixture]::SetAceMask($updated, $index, [uint32]$mask)
        Assert-NotNull ([AutoAclDirectoryDacl]::VerifyWrite($baseline, $bad, $script:sid, $index)) "wrong mask 0x$($mask.ToString('X8'))"
    }
    foreach ($flags in @(0x01, 0x02, 0x04, 0x08, 0x10, 0x18, 0x1F)) {
        $bad = [AutoAclDecisionFixture]::SetAceFlags($updated, $index, [byte]$flags)
        Assert-NotNull ([AutoAclDirectoryDacl]::VerifyWrite($baseline, $bad, $script:sid, $index)) "wrong new ACE flags 0x$($flags.ToString('X2'))"
    }
    $flip = [byte]($expectedAce[$expectedAce.Length - 1] -bxor 1)
    $badSid = [AutoAclDecisionFixture]::SetAceByte($updated, $index, ($expectedAce.Length - 1), $flip)
    Assert-NotNull ([AutoAclDirectoryDacl]::VerifyWrite($baseline, $badSid, $script:sid, $index)) 'new ACE SID byte changed'
    Assert-NotNull ([AutoAclDirectoryDacl]::VerifyWrite($baseline, $updated, $foreignSid, $index)) 'wrong expected SID'

    $inheritedBaseline = New-Sd -Flags $ai -Aces @("0,0x13,0x001200A9,$($script:sid)")
    $inhUpdated = [AutoAclDirectoryDacl]::AddExplicitWriteOwner($inheritedBaseline, $script:sid)
    $badType = [AutoAclDecisionFixture]::SetAceType($inhUpdated, 0, [byte]1)
    Assert-NotNull ([AutoAclDirectoryDacl]::VerifyWrite($inheritedBaseline, $badType, $script:sid, 0)) 'new ACE changed to explicit deny'
}

Run-Case 'verify write: old ACE bytes, order, count, and control flags changes are rejected' {
    $specs = @("0,0,0x00000002,$($script:sid)", "0,0,0x00000004,$($script:sid)", "0,0x13,0x001200A9,$($script:sid)")
    $baseline = New-Sd -Flags $ai -Aces $specs
    $before = Inspect-Sd $baseline
    $index = $before.InsertIndex
    Assert-Equal $index 2 'insertion index before inherited'
    $updated = [AutoAclDirectoryDacl]::AddExplicitWriteOwner($baseline, $script:sid)
    Assert-Null ([AutoAclDirectoryDacl]::VerifyWrite($baseline, $updated, $script:sid, $index)) 'positive'

    $changedByte = [AutoAclDecisionFixture]::SetAceMask($updated, 0, [uint32]0x00000003)
    Assert-NotNull ([AutoAclDirectoryDacl]::VerifyWrite($baseline, $changedByte, $script:sid, $index)) 'old ACE mask changed'
    $changedFlags = [AutoAclDecisionFixture]::SetAceFlags($updated, 1, [byte]0x10)
    Assert-NotNull ([AutoAclDirectoryDacl]::VerifyWrite($baseline, $changedFlags, $script:sid, $index)) 'old ACE flags changed'
    $swapped = [AutoAclDecisionFixture]::SwapAces($updated, 0, 1)
    Assert-NotNull ([AutoAclDirectoryDacl]::VerifyWrite($baseline, $swapped, $script:sid, $index)) 'old ACE order changed'
    $removedNew = [AutoAclDecisionFixture]::RemoveAce($updated, $index)
    Assert-NotNull ([AutoAclDirectoryDacl]::VerifyWrite($baseline, $removedNew, $script:sid, $index)) 'new ACE absent'
    $removedOld = [AutoAclDecisionFixture]::RemoveAce($updated, 0)
    Assert-NotNull ([AutoAclDirectoryDacl]::VerifyWrite($baseline, $removedOld, $script:sid, $index)) 'old ACE absent'

    $noAi = [AutoAclDecisionFixture]::WithFlags($updated, ($ai -bxor 0x0400))
    Assert-NotNull ([AutoAclDirectoryDacl]::VerifyWrite($baseline, $noAi, $script:sid, $index)) 'AI flag cleared after write'
    $addedProtected = [AutoAclDecisionFixture]::WithFlags($updated, ($ai -bor 0x1000))
    Assert-NotNull ([AutoAclDirectoryDacl]::VerifyWrite($baseline, $addedProtected, $script:sid, $index)) 'P flag added after write'
    $addedRequest = [AutoAclDecisionFixture]::WithFlags($updated, ($ai -bor 0x0100))
    Assert-NotNull ([AutoAclDirectoryDacl]::VerifyWrite($baseline, $addedRequest, $script:sid, $index)) 'request flag leaked into readback'
}

Run-Case 'verify write: malformed or non-present after-state returns a reason instead of throwing' {
    $baseline = New-Sd -Flags $ai -Aces @()
    $updated = [AutoAclDirectoryDacl]::AddExplicitWriteOwner($baseline, $script:sid)
    Assert-Null ([AutoAclDirectoryDacl]::VerifyWrite($baseline, $updated, $script:sid, 0)) 'empty baseline positive'
    $checks = @{
        'null baseline' = { [AutoAclDirectoryDacl]::VerifyWrite($null, $updated, $script:sid, 0) }
        'null after' = { [AutoAclDirectoryDacl]::VerifyWrite($baseline, $null, $script:sid, 0) }
        'missing after' = { [AutoAclDirectoryDacl]::VerifyWrite($baseline, (New-Sd -Flags 0x8000 -Aces $null), $script:sid, 0) }
        'null DACL after' = { [AutoAclDirectoryDacl]::VerifyWrite($baseline, (New-Sd -Flags $ai -Aces $null), $script:sid, 0) }
        'empty after' = { [AutoAclDirectoryDacl]::VerifyWrite($baseline, $baseline, $script:sid, 0) }
        'truncated after' = { [AutoAclDirectoryDacl]::VerifyWrite($baseline, [AutoAclDecisionFixture]::Truncate($updated, $updated.Length - 1), $script:sid, 0) }
    }
    foreach ($entry in $checks.GetEnumerator()) {
        $reason = & $entry.Value
        Assert-True ($reason -is [string] -and $reason.Length -gt 0) "$($entry.Key) must return a reason"
    }
}

# ---------------------------------------------------------------------------
# VerifyRollback
# ---------------------------------------------------------------------------

Run-Case 'verify rollback: exact descriptors (including empty, AI, P, PAI) return null' {
    foreach ($flags in @($plain, $ai, $pOnly, $pai, $arOnly, $ownerDefaulted)) {
        $empty = New-Sd -Flags $flags -Aces @()
        Assert-Null ([AutoAclDirectoryDacl]::VerifyRollback($empty, $empty.Clone())) "empty flags 0x$($flags.ToString('X4'))"
        $nonempty = New-Sd -Flags $flags -Aces @($writeOwnerAceSpec, "0,0x13,0x001200A9,$($script:sid)")
        Assert-Null ([AutoAclDirectoryDacl]::VerifyRollback($nonempty, $nonempty.Clone())) "nonempty flags 0x$($flags.ToString('X4'))"
    }
}

Run-Case 'verify rollback: control flags, count, bytes, order, state, and malformed input are rejected' {
    $specs = @("0,0,0x00000002,$($script:sid)", "0,0,0x00000004,$($script:sid)", "0,0x13,0x001200A9,$($script:sid)")
    $baseline = New-Sd -Flags $ai -Aces $specs
    Assert-Null ([AutoAclDirectoryDacl]::VerifyRollback($baseline, $baseline.Clone())) 'positive'

    $changedFlags = [AutoAclDecisionFixture]::WithFlags($baseline, ($ai -bxor 0x0400))
    Assert-NotNull ([AutoAclDirectoryDacl]::VerifyRollback($baseline, $changedFlags)) 'flags changed'
    $protected = [AutoAclDecisionFixture]::WithFlags($baseline, ($ai -bor 0x1000))
    Assert-NotNull ([AutoAclDirectoryDacl]::VerifyRollback($baseline, $protected)) 'protected changed'
    $withExtra = [AutoAclDirectoryDacl]::AddExplicitWriteOwner($baseline, $script:sid)
    Assert-NotNull ([AutoAclDirectoryDacl]::VerifyRollback($baseline, $withExtra)) 'extra ACE left behind'
    $extraBeforeBaseline = New-Sd -Flags $ai -Aces (@($writeOwnerAceSpec) + $specs)
    Assert-NotNull ([AutoAclDirectoryDacl]::VerifyRollback($baseline, $extraBeforeBaseline)) 'ACE injected before baseline'
    $changedByte = [AutoAclDecisionFixture]::SetAceMask($baseline, 0, [uint32]0x00000003)
    Assert-NotNull ([AutoAclDirectoryDacl]::VerifyRollback($baseline, $changedByte)) 'old ACE byte changed'
    $swapped = [AutoAclDecisionFixture]::SwapAces($baseline, 0, 1)
    Assert-NotNull ([AutoAclDirectoryDacl]::VerifyRollback($baseline, $swapped)) 'ACE order changed'
    $empty = New-Sd -Flags $ai -Aces @()
    Assert-NotNull ([AutoAclDirectoryDacl]::VerifyRollback($baseline, $empty)) 'empty instead of nonempty'
    Assert-NotNull ([AutoAclDirectoryDacl]::VerifyRollback($empty, $baseline)) 'nonempty instead of empty'
    Assert-NotNull ([AutoAclDirectoryDacl]::VerifyRollback($baseline, $null)) 'null after'
    Assert-NotNull ([AutoAclDirectoryDacl]::VerifyRollback($null, $baseline)) 'null baseline'
    Assert-NotNull ([AutoAclDirectoryDacl]::VerifyRollback($baseline, [AutoAclDecisionFixture]::Truncate($baseline, $baseline.Length - 1))) 'truncated after returns reason'
}

# ---------------------------------------------------------------------------
# Pure workspace decisions from raw Inspection snapshots
# ---------------------------------------------------------------------------

Run-Case 'decision: current-user and role-based effective allow grants ready' {
    $currentAllow = New-Sd -Flags $ai -Aces @("0,0,$writeOwner,$($script:sid)")
    Assert-Equal (Decide $currentAllow).State 'ready' 'explicit current allow'
    $inherited = New-Sd -Flags $ai -Aces @("0,0x10,$writeOwner,$($script:sid)")
    Assert-Equal (Decide $inherited).State 'ready' 'inherited effective allow'
    $inheritedOici = New-Sd -Flags $ai -Aces @("0,0x13,$writeOwner,$($script:sid)")
    Assert-Equal (Decide $inheritedOici).State 'ready' 'inherited OICI allow'
    $extraBits = New-Sd -Flags $ai -Aces @("0,0,0x00180000,$($script:sid)")
    Assert-Equal (Decide $extraBits).State 'ready' 'mask containing WRITE_OWNER'
    Assert-True ($principal.IsInRole([Security.Principal.SecurityIdentifier]::new($everyoneSid))) 'fixture token must contain Everyone'
    $everyoneAllow = New-Sd -Flags $ai -Aces @("0,0,$writeOwner,$everyoneSid") -OwnerSid $foreignSid
    Assert-Equal (Decide $everyoneAllow).State 'ready' 'IsInRole(Everyone) allow'
    $foreignOwnerReady = New-Sd -Flags $ai -Aces @("0,0,$writeOwner,$($script:sid)") -OwnerSid $foreignSid
    Assert-Equal (Decide $foreignOwnerReady).State 'ready' 'ready ignores owner'
}

Run-Case 'decision: inherit-only and irrelevant masks do not grant WRITE_OWNER' {
    $inhOnly = New-Sd -Flags $ai -Aces @("0,0x18,$writeOwner,$($script:sid)")
    Assert-Equal (Decide $inhOnly).State 'needs-preparation' 'inherited inherit-only allow skipped'
    $explicitIo = New-Sd -Flags $ai -Aces @("0,0x08,$writeOwner,$($script:sid)")
    Assert-Equal (Decide $explicitIo).State 'needs-preparation' 'explicit inherit-only allow skipped'
    $noBit = New-Sd -Flags $ai -Aces @("0,0,0x00040000,$($script:sid)")
    Assert-Equal (Decide $noBit).State 'needs-preparation' 'mask without WRITE_OWNER'
    $readOnlyBits = New-Sd -Flags $ai -Aces @("0,0,0x00100000,$($script:sid)")
    Assert-Equal (Decide $readOnlyBits).State 'needs-preparation' 'SYNCHRONIZE alone does not grant'
    $otherUser = New-Sd -Flags $ai -Aces @("0,0,$writeOwner,$foreignSid")
    Assert-Equal (Decide $otherUser).State 'needs-preparation' 'foreign SID allow not effective'
    $foreignOwnerOther = New-Sd -Flags $ai -Aces @("0,0,$writeOwner,$foreignSid") -OwnerSid $foreignSid
    $decision = Decide $foreignOwnerOther
    Assert-Equal $decision.State 'foreign-owner' 'foreign owner with ineffective allow'
    Assert-True ($decision.Reason.StartsWith('Workspace is not owned by the current user')) 'foreign owner reason prefix'
}

Run-Case 'decision: effective deny wins over allow and reports the fixed prefix' {
    $denyOnly = New-Sd -Flags $ai -Aces @("1,0,$writeOwner,$($script:sid)")
    $d1 = Decide $denyOnly
    Assert-Equal $d1.State 'denied' 'deny alone'
    Assert-True ($d1.Reason.StartsWith('Explicit effective denial of WRITE_OWNER')) 'deny reason prefix'
    $denyThenAllow = New-Sd -Flags $ai -Aces @("1,0,$writeOwner,$($script:sid)", "0,0,$writeOwner,$($script:sid)")
    $d2 = Decide $denyThenAllow
    Assert-Equal $d2.State 'denied' 'deny plus allow'
    Assert-True ($d2.Reason.StartsWith('Explicit effective denial of WRITE_OWNER')) 'deny plus allow prefix'
    $everyoneDeny = New-Sd -Flags $ai -Aces @("1,0,$writeOwner,$everyoneSid", "0,0,$writeOwner,$($script:sid)")
    Assert-Equal (Decide $everyoneDeny).State 'denied' 'IsInRole(Everyone) deny overrides current allow'
    $foreignOwnerDenied = New-Sd -Flags $ai -Aces @("1,0,$writeOwner,$($script:sid)") -OwnerSid $foreignSid
    Assert-Equal (Decide $foreignOwnerDenied).State 'denied' 'deny wins even for foreign owner'
}

Run-Case 'decision: inherit-only and non-WRITE_OWNER denies do not deny' {
    $inhOnlyDeny = New-Sd -Flags $ai -Aces @("1,0x18,$writeOwner,$($script:sid)")
    Assert-Equal (Decide $inhOnlyDeny).State 'needs-preparation' 'inherited inherit-only deny skipped'
    $explicitIoDeny = New-Sd -Flags $ai -Aces @("1,0x08,$writeOwner,$($script:sid)")
    Assert-Equal (Decide $explicitIoDeny).State 'needs-preparation' 'explicit inherit-only deny skipped'
    $otherBitDeny = New-Sd -Flags $ai -Aces @("1,0,0x00040000,$($script:sid)")
    Assert-Equal (Decide $otherBitDeny).State 'needs-preparation' 'deny for other bit ignored'
    $foreignDeny = New-Sd -Flags $ai -Aces @("1,0,$writeOwner,$foreignSid")
    Assert-Equal (Decide $foreignDeny).State 'needs-preparation' 'foreign SID deny ignored'
    $skipThenAllow = New-Sd -Flags $ai -Aces @("1,0x08,$writeOwner,$($script:sid)", "0,0,$writeOwner,$($script:sid)")
    Assert-Equal (Decide $skipThenAllow).State 'ready' 'skipped deny does not override effective allow'
}

# ---------------------------------------------------------------------------
# WSL redirector path classification (runtime regex intentionally unchanged)
# ---------------------------------------------------------------------------

$wslCases = @(
    @{ path = '\\wsl.localhost\Ubuntu\home\user'; expected = 'wsl-redirector' },
    @{ path = '\\wsl$\Ubuntu\home\user'; expected = 'wsl-redirector' },
    @{ path = '\\?\UNC\wsl.localhost\Ubuntu\home'; expected = 'wsl-redirector' },
    @{ path = '\\?\UNC\wsl$\Ubuntu\home'; expected = 'wsl-redirector' },
    @{ path = '\\WSL.LOCALHOST\Ubuntu'; expected = 'wsl-redirector' },
    @{ path = '\\Wsl$\Ubuntu'; expected = 'wsl-redirector' },
    @{ path = '\\?\unc\WsL.LoCaLhOsT\x'; expected = 'wsl-redirector' },
    @{ path = '\\?\UNC\WSL$\x'; expected = 'wsl-redirector' },
    @{ path = '\\wsl.localhost\'; expected = 'wsl-redirector' },
    @{ path = '\\wsl$\'; expected = 'wsl-redirector' },
    @{ path = '\\WSL.LOCALHOST\'; expected = 'wsl-redirector' },
    @{ path = '\\?\UNC\wsl.localhost\'; expected = 'wsl-redirector' },
    @{ path = '\\?\UNC\wsl$\'; expected = 'wsl-redirector' },
    @{ path = '\\wsl.localhost.evil\share'; expected = 'ntfs' },
    @{ path = '\\wsl.localhost.evil\'; expected = 'ntfs' },
    @{ path = '\\wsl.localhost'; expected = 'ntfs' },
    @{ path = '\\wsl$\evil\share'; expected = 'wsl-redirector' },
    @{ path = '\\wsl.localhostX\share'; expected = 'ntfs' },
    @{ path = '\\server\share'; expected = 'ntfs' },
    @{ path = '\\?\UNC\server\share'; expected = 'ntfs' },
    @{ path = '\\wsl.localhost@evil\share'; expected = 'ntfs' },
    @{ path = 'C:\work'; expected = 'ntfs' },
    @{ path = 'C:\wsl.localhost\work'; expected = 'ntfs' },
    @{ path = '\\.\pipe\wsl'; expected = 'ntfs' },
    @{ path = '/wsl.localhost/Ubuntu'; expected = 'ntfs' },
    @{ path = '\\?\UNC\\wsl.localhost\share'; expected = 'ntfs' }
)
$wslResults = New-Object System.Collections.ArrayList
foreach ($case in $wslCases) {
    $state = Get-AutoAclWorkspaceNtfsState -Path $case.path
    [void]$wslResults.Add([pscustomobject]@{ path = $case.path; expected = $case.expected; actual = $state; ok = ($state -eq $case.expected) })
}

$payload = [pscustomobject]@{
    results = @($script:results)
    wsl = @($wslResults)
}
$json = $payload | ConvertTo-Json -Depth 6 -Compress
if ($env:AUTO_ACL_HARNESS_SUMMARY -eq '1') {
    $failed = @($script:results | Where-Object { -not $_.ok })
    $wslFailed = @($wslResults | Where-Object { -not $_.ok })
    Write-Output ("cases=$($script:results.Count) failed=$($failed.Count) wsl=$($wslResults.Count) wslFailed=$($wslFailed.Count)")
    $failed | ForEach-Object { Write-Output ("FAIL: $($_.name) :: $($_.detail)") }
    $wslFailed | ForEach-Object { Write-Output ("WSL FAIL: [$($_.path)] expected=$($_.expected) actual=$($_.actual)") }
} else {
    Write-Output $json
}
