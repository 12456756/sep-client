// Diagnostic only. Fixed operations on files created by this invocation;
// no command, script or target path can be supplied to the token probe.
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using Microsoft.Win32.SafeHandles;

internal static partial class FileBoundaryProbe {
    [StructLayout(LayoutKind.Sequential)]
    private struct SidAndAttributes { public IntPtr Sid; public uint Attributes; }

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool CreateRestrictedToken(IntPtr token, uint flags, uint disabled, IntPtr disabledSids,
        uint privileges, IntPtr deleted, uint restricted, [In] SidAndAttributes[] sids, out SafeFileHandle result);

    [DllImport("advapi32.dll", SetLastError=true)]
    private static extern bool GetTokenInformation(IntPtr token, int kind, IntPtr buffer, int capacity, out int needed);
    [DllImport("advapi32.dll", SetLastError=true)]
    private static extern bool SetTokenInformation(SafeFileHandle token, int kind, ref SidAndAttributes value, int size);
    private static void SetLowIntegrity(SafeFileHandle token) {
        var low = new SecurityIdentifier("S-1-16-4096");
        var bytes = new byte[low.BinaryLength]; low.GetBinaryForm(bytes, 0);
        var pin = GCHandle.Alloc(bytes, GCHandleType.Pinned);
        try {
            var entry = new SidAndAttributes { Sid = pin.AddrOfPinnedObject(), Attributes = 0x20 };
            Check(SetTokenInformation(token, 25, ref entry, Marshal.SizeOf(entry) + bytes.Length), "SetTokenInformation(low integrity)");
        } finally { pin.Free(); }
    }
    private static SecurityIdentifier LogonSid(IntPtr token) {
        int needed;
        GetTokenInformation(token, 28, IntPtr.Zero, 0, out needed); // TokenLogonSid -> TOKEN_GROUPS
        if (needed <= 0) throw new Win32Exception(Marshal.GetLastWin32Error());
        var buffer = Marshal.AllocHGlobal(needed);
        try {
            Check(GetTokenInformation(token, 28, buffer, needed, out needed), "TokenLogonSid");
            if (Marshal.ReadInt32(buffer) != 1) throw new InvalidOperationException("Missing logon SID");
            return new SecurityIdentifier(Marshal.ReadIntPtr(buffer, IntPtr.Size));
        } finally { Marshal.FreeHGlobal(buffer); }
    }

    private static void Require(bool ok, string check) {
        if (!ok) throw new InvalidOperationException(check);
        Console.WriteLine("PASS " + check);
    }

    private static SecurityIdentifier NewSid() {
        var bytes = Guid.NewGuid().ToByteArray();
        return new SecurityIdentifier("S-1-5-21-" + BitConverter.ToUInt32(bytes, 0) + "-" +
            BitConverter.ToUInt32(bytes, 4) + "-" + BitConverter.ToUInt32(bytes, 8) + "-1001");
    }

    private static void WithRestrictedToken(SecurityIdentifier sid, Action<SafeFileHandle> action, bool process = false) {
        using (var self = WindowsIdentity.GetCurrent(TokenAccessLevels.AssignPrimary | TokenAccessLevels.Duplicate | TokenAccessLevels.Query | TokenAccessLevels.AdjustDefault)) {
            var ids = process ? new[] { sid, LogonSid(self.Token), new SecurityIdentifier(WellKnownSidType.WorldSid, null) } : new[] { sid };
            var pins = new GCHandle[ids.Length];
            var items = new SidAndAttributes[ids.Length];
            try {
                for (int i=0; i<ids.Length; i++) {
                    var raw = new byte[ids[i].BinaryLength]; ids[i].GetBinaryForm(raw, 0);
                    pins[i] = GCHandle.Alloc(raw, GCHandleType.Pinned);
                    items[i].Sid = pins[i].AddrOfPinnedObject();
                }
                SafeFileHandle restricted;
                // WRITE_RESTRICTED | DISABLE_MAX_PRIVILEGE; child also uses LUA_TOKEN.
                if (!CreateRestrictedToken(self.Token, process ? 0x0Du : 0x09u, 0, IntPtr.Zero, 0, IntPtr.Zero, (uint)items.Length, items, out restricted))
                    throw new Win32Exception(Marshal.GetLastWin32Error());
                using (restricted) {
                    if (process) SetLowIntegrity(restricted);
                    action(restricted);
                }
            } finally { foreach (var pin in pins) if (pin.IsAllocated) pin.Free(); }
        }
    }

    private static void WithWriteRestriction(SecurityIdentifier sid, Action action) {
        WithRestrictedToken(sid, delegate(SafeFileHandle handle) {
            using (WindowsIdentity.Impersonate(handle.DangerousGetHandle())) action();
        });
    }

    private static void GrantFixtureOnly(DirectoryInfo directory, SecurityIdentifier sid) {
        var acl = directory.GetAccessControl();
        acl.AddAccessRule(new FileSystemAccessRule(sid, FileSystemRights.Modify,
            InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
            PropagationFlags.None, AccessControlType.Allow));
        directory.SetAccessControl(acl);
        var command = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "icacls.exe"),
            "\"" + directory.FullName + "\" /setintegritylevel (OI)(CI)L") { UseShellExecute=false, CreateNoWindow=true };
        using (var label = Process.Start(command)) {
            label.WaitForExit();
            if (label.ExitCode != 0) throw new InvalidOperationException("Failed to label the new fixture");
        }
    }

    private static bool Overwrite(string path, string value) {
        try { File.WriteAllText(path, value); return true; }
        catch (UnauthorizedAccessException) { return false; }
    }

    public static int Main(string[] args) {
        try { return Probe(args); }
        catch (Exception e) { Console.Error.WriteLine(e.GetType().Name + ": " + e.Message); return 1; }
    }

    private static int Probe(string[] args) {
        if (args.Length != 0) return RunFixedChild(args);
        // Executed from the test build in the session's work directory.
        var root = Directory.CreateDirectory(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "fixture-" + Guid.NewGuid().ToString("N")));
        var ws = root.CreateSubdirectory("workspace");
        var outside = root.CreateSubdirectory("outside");
        var temp = root.CreateSubdirectory("session-temp");
        var workspaceSid = NewSid();
        GrantFixtureOnly(ws, workspaceSid);
        GrantFixtureOnly(temp, workspaceSid);
        var insideFile = Path.Combine(ws.FullName, "test.txt");
        var outsideFile = Path.Combine(outside.FullName, "test.txt");
        var tempFile = Path.Combine(temp.FullName, "test.txt");
        foreach (var file in new[] { insideFile, outsideFile, tempFile }) File.WriteAllText(file, "seed");
        foreach (var mode in new[] { "full", "read", "workspace" }) {
            foreach (var dir in new[] { ws, outside }) {
                foreach (var name in new[] { "rename", "delete", "move" })
                    File.WriteAllText(Path.Combine(dir.FullName, mode + "-" + name), "seed");
            }
        }
        WithWriteRestriction(NewSid(), delegate {
            Require(File.ReadAllText(outsideFile) == "seed", "read-only reads external fixture");
            Require(!Overwrite(insideFile, "unexpected"), "read-only denies workspace overwrite");
            Require(!Overwrite(outsideFile, "unexpected"), "read-only denies external overwrite");
            Require(!Overwrite(tempFile, "unexpected"), "read-only denies temp overwrite");
        });
        WithWriteRestriction(workspaceSid, delegate {
            Require(File.ReadAllText(outsideFile) == "seed", "workspace reads external fixture");
            Require(Overwrite(insideFile, "inside"), "workspace allows internal overwrite");
            Require(Overwrite(tempFile, "temp"), "workspace allows session temp overwrite");
            Require(!Overwrite(outsideFile, "unexpected"), "workspace denies external overwrite without promotion");
        });
        Require(File.ReadAllText(outsideFile) == "seed", "external bytes unchanged after denied writes");
        Require(Overwrite(outsideFile, "outside") && File.ReadAllText(outsideFile) == "outside", "normal account allows external overwrite");
        RunInJob(root.FullName, "wait", null);
        RunInJob(root.FullName, "full", null);
        File.WriteAllText(outsideFile, "outside");
        WithRestrictedToken(NewSid(), delegate(SafeFileHandle h) { RunInJob(root.FullName, "read", h); }, true);
        WithRestrictedToken(workspaceSid, delegate(SafeFileHandle h) { RunInJob(root.FullName, "workspace", h); }, true);
        return 0;
    }
}
