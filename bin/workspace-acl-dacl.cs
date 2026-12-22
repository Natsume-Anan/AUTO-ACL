// Raw single-handle DACL transaction helper for AUTO-ACL.
// Pure inspection and mutation live here; only the handle class performs I/O.
// Keep this file ASCII-only and C# 5 compatible for Windows PowerShell 5.1.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using Microsoft.Win32.SafeHandles;

public sealed class AutoAclDaclAce
{
    private readonly byte[] raw;

    public int Index { get; private set; }
    public byte AceType { get; private set; }
    public string Type { get; private set; }
    public byte Flags { get; private set; }
    public uint Mask { get; private set; }
    public string Sid { get; private set; }
    public bool Inherited { get; private set; }
    public bool InheritOnly { get; private set; }
    public byte[] Raw
    {
        get { return (byte[])raw.Clone(); }
    }

    internal byte[] RawBytes
    {
        get { return raw; }
    }

    internal AutoAclDaclAce(int index, byte type, byte flags, uint mask, string sid, byte[] raw)
    {
        Index = index;
        AceType = type;
        Type = type == 1 ? "deny" : "allow";
        Flags = flags;
        Mask = mask;
        Sid = sid;
        Inherited = (flags & 0x10) != 0;
        InheritOnly = (flags & 0x08) != 0;
        this.raw = raw;
    }
}

public sealed class AutoAclDaclInspection
{
    private readonly AutoAclDaclAce[] aces;

    public string State { get; private set; }
    public int ControlFlags { get; private set; }
    public string OwnerSid { get; private set; }
    public string DaclSddl { get; private set; }
    public int InsertIndex { get; private set; }
    public int AceCount
    {
        get { return aces.Length; }
    }
    public AutoAclDaclAce[] Aces
    {
        get { return (AutoAclDaclAce[])aces.Clone(); }
    }

    internal AutoAclDaclInspection(string state, int controlFlags, string ownerSid, string daclSddl, int insertIndex, AutoAclDaclAce[] aces)
    {
        State = state;
        ControlFlags = controlFlags;
        OwnerSid = ownerSid;
        DaclSddl = daclSddl;
        InsertIndex = insertIndex;
        this.aces = aces;
    }
}

public sealed class AutoAclDirectoryDaclHandle : IDisposable
{
    private const uint ReadControl = 0x00020000u;
    private const uint WriteDac = 0x00040000u;
    private const uint ShareReadWriteDelete = 7u;
    private const uint OpenExisting = 3u;
    private const uint FileFlagBackupSemantics = 0x02000000u;
    private const uint OwnerSecurityInformation = 1u;
    private const uint DaclSecurityInformation = 4u;
    private const uint ReadOwnerAndDacl = OwnerSecurityInformation | DaclSecurityInformation;
    private const int ErrorInsufficientMemory = 122;
    private const int MaximumDescriptorBytes = 1048576;
    private const int MaximumReadAttempts = 16;

    private SafeFileHandle handle;
    private readonly bool writable;

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool GetKernelObjectSecurity(SafeFileHandle handle, uint information, byte[] buffer, uint length, out uint needed);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool SetKernelObjectSecurity(SafeFileHandle handle, uint information, byte[] descriptor);

    private AutoAclDirectoryDaclHandle(SafeFileHandle handle, bool writable)
    {
        this.handle = handle;
        this.writable = writable;
    }

    private static AutoAclDirectoryDaclHandle Open(string path, uint access, bool writable)
    {
        if (path == null)
            throw new ArgumentNullException("path");
        SafeFileHandle opened = CreateFileW(path, access, ShareReadWriteDelete, IntPtr.Zero, OpenExisting, FileFlagBackupSemantics, IntPtr.Zero);
        if (opened.IsInvalid)
        {
            int error = Marshal.GetLastWin32Error();
            opened.Dispose();
            throw new Win32Exception(error, "CreateFileW failed for the directory DACL handle");
        }
        return new AutoAclDirectoryDaclHandle(opened, writable);
    }

    public static AutoAclDirectoryDaclHandle OpenRead(string path)
    {
        return Open(path, ReadControl, false);
    }

    public static AutoAclDirectoryDaclHandle OpenWrite(string path)
    {
        return Open(path, ReadControl | WriteDac, true);
    }

    private void EnsureOpen()
    {
        if (handle == null || handle.IsClosed || handle.IsInvalid)
            throw new ObjectDisposedException("AutoAclDirectoryDaclHandle", "The directory DACL handle is closed.");
    }

    private static InvalidOperationException InvalidDescriptor(string detail)
    {
        return new InvalidOperationException("Invalid DACL descriptor: " + detail);
    }

    public byte[] ReadDescriptor()
    {
        EnsureOpen();
        uint needed = 0;
        bool queried = GetKernelObjectSecurity(handle, ReadOwnerAndDacl, null, 0u, out needed);
        int error = Marshal.GetLastWin32Error();
        if (queried)
            throw InvalidDescriptor("GetKernelObjectSecurity returned success for a zero-length size query.");
        if (error != ErrorInsufficientMemory)
            throw new Win32Exception(error, "GetKernelObjectSecurity size query failed");
        if (needed == 0u || needed > (uint)MaximumDescriptorBytes)
            throw InvalidDescriptor("native descriptor length " + needed + " is outside the supported range 1.." + MaximumDescriptorBytes + ".");

        for (int attempt = 0; attempt < MaximumReadAttempts; attempt++)
        {
            byte[] buffer = new byte[(int)needed];
            uint capacity = needed;
            uint copied = 0;
            if (GetKernelObjectSecurity(handle, ReadOwnerAndDacl, buffer, capacity, out copied))
            {
                if (copied == 0u || copied > capacity)
                    throw InvalidDescriptor("native read reported length " + copied + " for a " + capacity + "-byte buffer.");
                byte[] result = new byte[(int)copied];
                Buffer.BlockCopy(buffer, 0, result, 0, (int)copied);
                return result;
            }
            error = Marshal.GetLastWin32Error();
            if (error != ErrorInsufficientMemory)
                throw new Win32Exception(error, "GetKernelObjectSecurity read failed");
            if (copied <= capacity || copied > (uint)MaximumDescriptorBytes)
                throw InvalidDescriptor("native read requested unexpected length " + copied + " after " + capacity + " bytes.");
            needed = copied;
        }
        throw InvalidDescriptor("native descriptor length did not stabilize after " + MaximumReadAttempts + " attempts.");
    }

    public void EnsureBaseline(byte[] baseline)
    {
        if (baseline == null)
            throw new ArgumentNullException("baseline");
        EnsureOpen();
        byte[] current = ReadDescriptor();
        if (!AutoAclDirectoryDacl.BytesEqual(current, baseline))
            throw new InvalidOperationException("DACL baseline changed before write; refusing ACL preparation.");
    }

    internal void WriteDacl(byte[] descriptor)
    {
        EnsureOpen();
        if (!writable)
            throw new InvalidOperationException("The directory DACL handle was opened read-only.");
        if (descriptor == null)
            throw new ArgumentNullException("descriptor");
        if (!SetKernelObjectSecurity(handle, DaclSecurityInformation, descriptor))
            throw new Win32Exception(Marshal.GetLastWin32Error(), "SetKernelObjectSecurity(DACL_SECURITY_INFORMATION) failed");
    }

    public void Dispose()
    {
        if (handle != null)
        {
            handle.Dispose();
            handle = null;
        }
    }
}

public static class AutoAclDirectoryDacl
{
    private const int MaximumDescriptorBytes = 1048576;
    private const int MinimalDescriptorLength = 20;
    private const int DaclHeaderLength = 8;
    private const int AceHeaderLength = 4;
    private const int StandardAcePrefixLength = 8;
    private const int SupportedAceFlags = 0x1f;

    private const int OwnerDefaulted = 0x0001;
    private const int DaclPresent = 0x0004;
    private const int DaclAutoInheritReq = 0x0100;
    private const int DaclAutoInherited = 0x0400;
    private const int DaclProtected = 0x1000;
    private const int SelfRelative = 0x8000;

    private const int InspectableControlFlags = SelfRelative | OwnerDefaulted | DaclPresent | DaclAutoInheritReq | DaclAutoInherited | DaclProtected;
    private const int ReversibleWriteControlFlags = SelfRelative | DaclPresent | DaclAutoInherited | DaclProtected;

    private const uint WriteOwnerMask = 0x00080000u;
    private const uint DaclSecurityInformation = 4u;

    private static ushort ReadUInt16(byte[] data, int offset)
    {
        return (ushort)(data[offset] | (data[offset + 1] << 8));
    }

    private static uint ReadUInt32(byte[] data, int offset)
    {
        return (uint)data[offset] | ((uint)data[offset + 1] << 8) | ((uint)data[offset + 2] << 16) | ((uint)data[offset + 3] << 24);
    }

    private static void WriteUInt16(byte[] data, int offset, int value)
    {
        data[offset] = (byte)(value & 0xff);
        data[offset + 1] = (byte)((value >> 8) & 0xff);
    }

    internal static bool BytesEqual(byte[] left, byte[] right)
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

    private static InvalidOperationException InvalidDescriptor(string detail)
    {
        return new InvalidOperationException("Invalid DACL descriptor: " + detail);
    }

    private static int SidLength(byte[] data, int offset, int limit)
    {
        if (offset < 0 || offset + 8 > limit)
            throw InvalidDescriptor("SID at offset " + offset + " is truncated.");
        if (data[offset] != 1)
            throw InvalidDescriptor("SID at offset " + offset + " has unsupported revision " + data[offset] + ".");
        int subAuthorities = data[offset + 1];
        if (subAuthorities > 15)
            throw InvalidDescriptor("SID at offset " + offset + " has too many sub-authorities.");
        int length = 8 + 4 * subAuthorities;
        if (offset + length > limit)
            throw InvalidDescriptor("SID at offset " + offset + " exceeds its container.");
        return length;
    }

    private static void ValidateOptionalOffset(uint offset, int length, string what)
    {
        if (offset == 0u)
            return;
        if (offset < (uint)MinimalDescriptorLength || offset >= (uint)length || (offset & 3u) != 0u)
            throw InvalidDescriptor(what + " offset " + offset + " is outside the self-relative descriptor.");
    }

    private static string FormatFlags(int flags)
    {
        return "0x" + flags.ToString("X4");
    }

    private static string ReadAccessSddl(RawSecurityDescriptor raw)
    {
        try
        {
            return raw.GetSddlForm(AccessControlSections.Access);
        }
        catch (Exception ex)
        {
            throw InvalidDescriptor("native access SDDL could not be rendered: " + ex.Message);
        }
    }

    private static AutoAclDaclAce[] ParseDaclAces(byte[] descriptor, int daclStart)
    {
        if (daclStart + DaclHeaderLength > descriptor.Length)
            throw InvalidDescriptor("DACL header at offset " + daclStart + " is truncated.");
        int daclRevision = descriptor[daclStart];
        if (daclRevision != 2 && daclRevision != 4)
            throw InvalidDescriptor("unsupported DACL revision " + daclRevision + ".");
        if (descriptor[daclStart + 1] != 0 || descriptor[daclStart + 6] != 0 || descriptor[daclStart + 7] != 0)
            throw InvalidDescriptor("DACL header reserved bytes are non-zero.");
        int aclSize = ReadUInt16(descriptor, daclStart + 2);
        int aceCount = ReadUInt16(descriptor, daclStart + 4);
        if (aclSize < DaclHeaderLength)
            throw InvalidDescriptor("DACL size " + aclSize + " is smaller than its header.");
        if (daclStart + aclSize > descriptor.Length)
            throw InvalidDescriptor("DACL extends past the end of the security descriptor.");
        int end = daclStart + aclSize;
        int cursor = daclStart + DaclHeaderLength;
        List<AutoAclDaclAce> parsed = new List<AutoAclDaclAce>(aceCount);
        int previousRank = -1;
        for (int index = 0; index < aceCount; index++)
        {
            if (cursor + AceHeaderLength > end)
                throw InvalidDescriptor("ACE header " + index + " is truncated.");
            byte aceType = descriptor[cursor];
            byte aceFlags = descriptor[cursor + 1];
            int aceSize = ReadUInt16(descriptor, cursor + 2);
            if (aceSize < AceHeaderLength)
                throw InvalidDescriptor("ACE " + index + " has invalid size " + aceSize + ".");
            if (cursor + aceSize > end)
                throw InvalidDescriptor("ACE " + index + " extends past the DACL.");
            if (aceType != 0 && aceType != 1)
            {
                throw new InvalidOperationException(
                    "Unsupported DACL ACE type " + aceType + " at index " + index
                    + "; only ACCESS_ALLOWED (0) and ACCESS_DENIED (1) are supported.");
            }
            if ((aceFlags & ~SupportedAceFlags) != 0)
            {
                throw new InvalidOperationException(
                    "Unsupported DACL ACE type or flags: ACE " + index + " type " + aceType
                    + " has unsupported AceFlags 0x" + aceFlags.ToString("X2") + ".");
            }
            if (aceSize < StandardAcePrefixLength)
                throw InvalidDescriptor("ACE " + index + " is smaller than type, flags, size and mask.");
            uint mask = ReadUInt32(descriptor, cursor + 4);
            int sidLength = SidLength(descriptor, cursor + StandardAcePrefixLength, cursor + aceSize);
            if (StandardAcePrefixLength + sidLength != aceSize)
                throw InvalidDescriptor("ACE " + index + " size " + aceSize + " does not match its standard allow/deny layout.");

            byte[] sidBytes = new byte[sidLength];
            Buffer.BlockCopy(descriptor, cursor + StandardAcePrefixLength, sidBytes, 0, sidLength);
            string sid;
            try
            {
                sid = new SecurityIdentifier(sidBytes, 0).Value;
            }
            catch (Exception ex)
            {
                throw InvalidDescriptor("ACE " + index + " contains an invalid SID: " + ex.Message);
            }

            bool inherited = (aceFlags & 0x10) != 0;
            int rank;
            if (!inherited)
                rank = aceType == 1 ? 0 : 1;
            else
                rank = aceType == 1 ? 2 : 3;
            if (rank < previousRank)
            {
                throw new InvalidOperationException(
                    "Non-canonical DACL ACE order at index " + index
                    + ": expected explicit Deny, explicit Allow, inherited Deny, inherited Allow.");
            }
            previousRank = rank;

            byte[] rawAce = new byte[aceSize];
            Buffer.BlockCopy(descriptor, cursor, rawAce, 0, aceSize);
            parsed.Add(new AutoAclDaclAce(index, aceType, aceFlags, mask, sid, rawAce));
            cursor += aceSize;
        }
        if (cursor != end)
            throw InvalidDescriptor("DACL size " + aclSize + " includes trailing bytes after its " + aceCount + " ACEs.");
        return parsed.ToArray();
    }

    public static AutoAclDaclInspection Inspect(byte[] descriptor)
    {
        if (descriptor == null)
            throw InvalidDescriptor("the native security descriptor is null.");
        if (descriptor.Length < MinimalDescriptorLength)
            throw InvalidDescriptor("length " + descriptor.Length + " is smaller than the self-relative header.");
        if (descriptor.Length > MaximumDescriptorBytes)
            throw InvalidDescriptor("length " + descriptor.Length + " exceeds the " + MaximumDescriptorBytes + "-byte limit.");
        if (descriptor[0] != 1)
            throw InvalidDescriptor("unsupported self-relative revision " + descriptor[0] + ".");

        int flags = ReadUInt16(descriptor, 2);
        if ((flags & ~InspectableControlFlags) != 0 || (flags & SelfRelative) == 0)
        {
            throw new InvalidOperationException(
                "Unsupported DACL control flags " + FormatFlags(flags)
                + ": only SE_SELF_RELATIVE with OWNER_DEFAULTED, SE_DACL_PRESENT, SE_DACL_AUTO_INHERIT_REQ, SE_DACL_AUTO_INHERITED and SE_DACL_PROTECTED is supported.");
        }

        uint ownerOffset = ReadUInt32(descriptor, 4);
        uint groupOffset = ReadUInt32(descriptor, 8);
        uint saclOffset = ReadUInt32(descriptor, 12);
        uint daclOffset = ReadUInt32(descriptor, 16);
        ValidateOptionalOffset(ownerOffset, descriptor.Length, "Owner");
        ValidateOptionalOffset(groupOffset, descriptor.Length, "Group");
        ValidateOptionalOffset(saclOffset, descriptor.Length, "SACL");
        ValidateOptionalOffset(daclOffset, descriptor.Length, "DACL");
        if (ownerOffset != 0u)
            SidLength(descriptor, (int)ownerOffset, descriptor.Length);
        if (groupOffset != 0u)
            SidLength(descriptor, (int)groupOffset, descriptor.Length);

        bool present = (flags & DaclPresent) != 0;
        if (!present && daclOffset != 0u)
            throw InvalidDescriptor("a DACL offset is present without SE_DACL_PRESENT.");

        // Parse and validate our supported ACE subset from raw bytes before handing the
        // descriptor to RawSecurityDescriptor, whose generic parser rejects or renders
        // unsupported object/callback ACEs with different errors and semantics.
        AutoAclDaclAce[] parsedAces = null;
        if (present && daclOffset != 0u)
            parsedAces = ParseDaclAces(descriptor, (int)daclOffset);

        RawSecurityDescriptor raw;
        try
        {
            raw = new RawSecurityDescriptor(descriptor, 0);
        }
        catch (Exception ex)
        {
            throw InvalidDescriptor("native descriptor parse failed: " + ex.Message);
        }

        string ownerSid;
        RawAcl rawDacl;
        try
        {
            ownerSid = raw.Owner == null ? null : raw.Owner.Value;
            rawDacl = raw.DiscretionaryAcl;
        }
        catch (Exception ex)
        {
            throw InvalidDescriptor("native descriptor fields could not be read: " + ex.Message);
        }

        AutoAclDaclAce[] noAces = new AutoAclDaclAce[0];
        if (!present)
        {
            if (rawDacl != null)
                throw InvalidDescriptor("native parser exposed a DACL while SE_DACL_PRESENT is not set.");
            return new AutoAclDaclInspection("missing", flags, ownerSid, ReadAccessSddl(raw), -1, noAces);
        }
        if (daclOffset == 0u)
        {
            if (rawDacl != null)
                throw InvalidDescriptor("native parser exposed a DACL for a null DACL pointer.");
            return new AutoAclDaclInspection("null", flags, ownerSid, ReadAccessSddl(raw), -1, noAces);
        }
        if (rawDacl == null)
            throw InvalidDescriptor("native parser returned no DACL for a non-null DACL offset.");

        AutoAclDaclAce[] aces = parsedAces;
        string sddl = ReadAccessSddl(raw);
        if (aces.Length == 0)
            return new AutoAclDaclInspection("empty", flags, ownerSid, sddl, 0, aces);
        int insertIndex = aces.Length;
        for (int index = 0; index < aces.Length; index++)
        {
            if (aces[index].Inherited)
            {
                insertIndex = index;
                break;
            }
        }
        return new AutoAclDaclInspection("nonempty", flags, ownerSid, sddl, insertIndex, aces);
    }

    private static void EnsureReversibleControlFlags(int flags)
    {
        int unsupported = flags & ~ReversibleWriteControlFlags;
        if (unsupported != 0)
        {
            throw new InvalidOperationException(
                "Unsupported DACL control flags " + FormatFlags(flags) + ": flags " + FormatFlags(unsupported)
                + " are not proven reversible by the single-handle write and rollback transaction.");
        }
    }

    private static byte[] BuildWriteOwnerAce(string sid)
    {
        SecurityIdentifier identifier = new SecurityIdentifier(sid);
        CommonAce ace = new CommonAce(AceFlags.None, AceQualifier.AccessAllowed, unchecked((int)WriteOwnerMask), identifier, false, null);
        byte[] bytes = new byte[ace.BinaryLength];
        ace.GetBinaryForm(bytes, 0);
        return bytes;
    }

    private static byte[] ToRequestBytes(byte[] descriptor)
    {
        if (descriptor == null)
            throw new ArgumentNullException("descriptor");
        byte[] request = (byte[])descriptor.Clone();
        if (request.Length < 4)
            return request;
        int flags = ReadUInt16(request, 2);
        if ((flags & DaclAutoInherited) != 0)
            WriteUInt16(request, 2, flags | DaclAutoInheritReq);
        return request;
    }

    public static byte[] AddExplicitWriteOwner(byte[] baseline, string sid)
    {
        if (baseline == null)
            throw new ArgumentNullException("baseline");
        if (sid == null)
            throw new ArgumentNullException("sid");
        AutoAclDaclInspection before = Inspect(baseline);
        if (before.State == "missing")
            throw new InvalidOperationException("Unsupported DACL state: SE_DACL_PRESENT is not set; refusing to add an ACE to a missing DACL.");
        if (before.State == "null")
            throw new InvalidOperationException("Unsupported DACL state: a NULL DACL already grants everyone access and must not be modified.");
        EnsureReversibleControlFlags(before.ControlFlags);

        SecurityIdentifier identifier;
        try
        {
            identifier = new SecurityIdentifier(sid);
        }
        catch (Exception ex)
        {
            throw new ArgumentException("The supplied SID is invalid: " + ex.Message, "sid", ex);
        }

        byte[] updated;
        try
        {
            RawSecurityDescriptor raw = new RawSecurityDescriptor(baseline, 0);
            CommonAce ace = new CommonAce(AceFlags.None, AceQualifier.AccessAllowed, unchecked((int)WriteOwnerMask), identifier, false, null);
            raw.DiscretionaryAcl.InsertAce(before.InsertIndex, ace);
            updated = new byte[raw.BinaryLength];
            raw.GetBinaryForm(updated, 0);
        }
        catch (Exception ex)
        {
            throw InvalidDescriptor("could not construct the updated descriptor: " + ex.Message);
        }

        string reason = VerifyWrite(baseline, updated, sid, before.InsertIndex);
        if (reason != null)
            throw InvalidDescriptor("generated descriptor failed in-memory verification: " + reason);
        return updated;
    }

    public static string VerifyWrite(byte[] baseline, byte[] after, string sid, int insertedIndex)
    {
        AutoAclDaclInspection before;
        AutoAclDaclInspection observed;
        try
        {
            before = Inspect(baseline);
            if (before.State != "empty" && before.State != "nonempty")
                return "baseline DACL state is " + before.State + ", not a writable present DACL.";
            if ((before.ControlFlags & ~ReversibleWriteControlFlags) != 0)
                return "baseline control flags " + FormatFlags(before.ControlFlags) + " are not proven reversible.";
            observed = Inspect(after);
        }
        catch (Exception ex)
        {
            return ex.Message;
        }
        if (observed.State != "empty" && observed.State != "nonempty")
            return "observed DACL state is " + observed.State + ", not a present DACL.";
        if (observed.ControlFlags != before.ControlFlags)
            return "control flags changed: baseline " + FormatFlags(before.ControlFlags) + ", observed " + FormatFlags(observed.ControlFlags) + ".";
        if (insertedIndex != before.InsertIndex)
            return "inserted index " + insertedIndex + " does not match the required insertion index " + before.InsertIndex + ".";
        if (observed.AceCount != before.AceCount + 1)
            return "ACE count changed from " + before.AceCount + " to " + observed.AceCount + ", expected " + (before.AceCount + 1) + ".";

        byte[] expectedAce;
        try
        {
            expectedAce = BuildWriteOwnerAce(sid);
        }
        catch (Exception ex)
        {
            return "expected ACE could not be constructed: " + ex.Message;
        }
        AutoAclDaclAce[] oldAces = before.Aces;
        AutoAclDaclAce[] newAces = observed.Aces;
        for (int index = 0; index < newAces.Length; index++)
        {
            byte[] expectedBytes;
            string expectedWhat;
            if (index == insertedIndex)
            {
                expectedBytes = expectedAce;
                expectedWhat = "the new explicit WRITE_OWNER allow ACE";
            }
            else
            {
                int oldIndex = index < insertedIndex ? index : index - 1;
                expectedBytes = oldAces[oldIndex].RawBytes;
                expectedWhat = "baseline ACE " + oldIndex + " preserved in order";
            }
            if (!BytesEqual(newAces[index].RawBytes, expectedBytes))
                return "ACE at index " + index + " does not exactly match " + expectedWhat + ".";
        }
        return null;
    }

    public static string VerifyRollback(byte[] baseline, byte[] after)
    {
        AutoAclDaclInspection before;
        AutoAclDaclInspection observed;
        try
        {
            before = Inspect(baseline);
            observed = Inspect(after);
        }
        catch (Exception ex)
        {
            return ex.Message;
        }
        if (observed.ControlFlags != before.ControlFlags)
            return "control flags differ: baseline " + FormatFlags(before.ControlFlags) + ", observed " + FormatFlags(observed.ControlFlags) + ".";
        if (observed.State != before.State)
            return "DACL state differs: baseline " + before.State + ", observed " + observed.State + ".";
        if (observed.AceCount != before.AceCount)
            return "ACE count differs: baseline " + before.AceCount + ", observed " + observed.AceCount + ".";
        AutoAclDaclAce[] oldAces = before.Aces;
        AutoAclDaclAce[] newAces = observed.Aces;
        for (int index = 0; index < oldAces.Length; index++)
        {
            if (!BytesEqual(newAces[index].RawBytes, oldAces[index].RawBytes))
                return "ACE at index " + index + " differs from the baseline bytes.";
        }
        return null;
    }

    public static void ApplyVerified(AutoAclDirectoryDaclHandle handle, byte[] baseline, byte[] updated, string sid, int insertedIndex)
    {
        if (handle == null)
            throw new ArgumentNullException("handle");
        if (baseline == null)
            throw new ArgumentNullException("baseline");
        if (updated == null)
            throw new ArgumentNullException("updated");
        if (sid == null)
            throw new ArgumentNullException("sid");

        AutoAclDaclInspection before = Inspect(baseline);
        if (before.State == "missing")
            throw new InvalidOperationException("Unsupported DACL state: SE_DACL_PRESENT is not set; refusing ACL preparation.");
        if (before.State == "null")
            throw new InvalidOperationException("Unsupported DACL state: a NULL DACL is ready and must not be rewritten.");
        EnsureReversibleControlFlags(before.ControlFlags);

        handle.EnsureBaseline(baseline);

        string failure = null;
        Exception original = null;
        try
        {
            handle.WriteDacl(ToRequestBytes(updated));
        }
        catch (Exception ex)
        {
            original = ex;
            failure = "WRITE_OWNER write failed: " + ex.Message;
        }

        if (original == null)
        {
            byte[] after;
            try
            {
                after = handle.ReadDescriptor();
            }
            catch (Exception ex)
            {
                original = ex;
                failure = "WRITE_OWNER verification failed: could not re-read the DACL through the same handle: " + ex.Message;
                after = null;
            }
            if (original == null)
            {
                string reason;
                try
                {
                    reason = VerifyWrite(baseline, after, sid, insertedIndex);
                }
                catch (Exception ex)
                {
                    reason = "verification threw: " + ex.Message;
                }
                if (reason == null)
                    return;
                original = new InvalidOperationException(reason);
                failure = "WRITE_OWNER verification failed: " + reason;
            }
        }

        try
        {
            handle.WriteDacl(ToRequestBytes(baseline));
        }
        catch (Exception rollbackError)
        {
            throw new InvalidOperationException(
                "WRITE_OWNER rollback failed: " + rollbackError.Message
                + " (original error: " + failure + "); workspace ACL state is uncertain.",
                original);
        }

        byte[] rolledBack;
        try
        {
            rolledBack = handle.ReadDescriptor();
        }
        catch (Exception readError)
        {
            throw new InvalidOperationException(
                "WRITE_OWNER rollback verification failed: could not re-read the DACL through the same handle: " + readError.Message
                + " (original error: " + failure + "); workspace ACL state is uncertain.",
                original);
        }

        string rollbackReason;
        try
        {
            rollbackReason = VerifyRollback(baseline, rolledBack);
        }
        catch (Exception ex)
        {
            rollbackReason = "verification threw: " + ex.Message;
        }
        if (rollbackReason != null)
        {
            throw new InvalidOperationException(
                "WRITE_OWNER rollback verification failed: " + rollbackReason
                + " (original error: " + failure + "); workspace ACL state is uncertain.",
                original);
        }
        throw new InvalidOperationException(failure + "; rollback restored and verified the original DACL.", original);
    }
}
