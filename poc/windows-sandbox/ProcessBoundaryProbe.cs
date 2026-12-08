using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

internal static partial class FileBoundaryProbe {
    [StructLayout(LayoutKind.Sequential)] private struct Startup {
        public uint Size; public IntPtr Reserved, Desktop, Title;
        public uint X, Y, W, H, Cols, Rows, Fill, Flags; public ushort Show, ReservedBytes;
        public IntPtr Reserved2, Input, Output, Error;
    }
    [StructLayout(LayoutKind.Sequential)] private struct ProcessInfo { public IntPtr Process, Thread; public uint Id, ThreadId; }
    [StructLayout(LayoutKind.Sequential)] private struct BasicLimits {
        public long ProcessTime, JobTime; public uint Flags; public UIntPtr MinWs, MaxWs; public uint MaxProcesses;
        public UIntPtr Affinity; public uint Priority, Scheduling;
    }
    [StructLayout(LayoutKind.Sequential)] private struct ExtendedLimits {
        public BasicLimits Basic; public ulong R, W, O, Rb, Wb, Ob; public UIntPtr ProcessMem, JobMem, PeakProcess, PeakJob;
    }
    [StructLayout(LayoutKind.Sequential)] private struct Accounting {
        public long User, Kernel, PeriodUser, PeriodKernel; public uint Faults, Total, Active, Terminated;
    }
    [DllImport("kernel32", SetLastError=true)] private static extern SafeFileHandle CreateJobObject(IntPtr attrs, string name);
    [DllImport("kernel32", SetLastError=true)] private static extern bool SetInformationJobObject(SafeFileHandle job, int kind, ref ExtendedLimits limits, int size);
    [DllImport("kernel32", SetLastError=true)] private static extern bool QueryInformationJobObject(SafeFileHandle job, int kind, out Accounting info, int size, IntPtr returned);
    [DllImport("kernel32", SetLastError=true)] private static extern bool AssignProcessToJobObject(SafeFileHandle job, SafeFileHandle process);
    [DllImport("kernel32", SetLastError=true)] private static extern bool TerminateJobObject(SafeFileHandle job, uint code);
    [DllImport("kernel32", SetLastError=true)] private static extern bool TerminateProcess(SafeFileHandle process, uint code);
    [DllImport("kernel32", SetLastError=true)] private static extern uint ResumeThread(SafeFileHandle thread);
    [DllImport("kernel32", SetLastError=true)] private static extern uint WaitForSingleObject(SafeFileHandle process, uint ms);
    [DllImport("kernel32", SetLastError=true)] private static extern bool GetExitCodeProcess(SafeFileHandle process, out uint code);
    [DllImport("advapi32", CharSet=CharSet.Unicode, SetLastError=true)] private static extern bool CreateProcessAsUserW(
        IntPtr token, string app, StringBuilder argv, IntPtr pa, IntPtr ta, bool inherit, uint flags,
        IntPtr env, string cwd, ref Startup startup, out ProcessInfo info);

    private static void Check(bool ok, string api) {
        if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error(), api + " failed: " + new Win32Exception(Marshal.GetLastWin32Error()).Message);
    }
    private static string Exe { get { return Assembly.GetExecutingAssembly().Location; } }
    private static uint Active(SafeFileHandle job) {
        Accounting a;
        Check(QueryInformationJobObject(job, 1, out a, Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero), "QueryInformationJobObject");
        return a.Active;
    }
    private static bool AsExpected(bool allowed, Action operation) {
        try { operation(); return allowed; }
        catch (UnauthorizedAccessException) { return !allowed; }
    }
    private static int RunFixedChild(string[] args) {
        if (args.Length != 1) return 64;
        var mode = args[0];
        var dir = new DirectoryInfo(Environment.CurrentDirectory);
        Guid id;
        if (!dir.Name.StartsWith("fixture-", StringComparison.Ordinal) || !Guid.TryParseExact(dir.Name.Substring(8), "N", out id) ||
            !String.Equals(dir.Parent.FullName, Path.GetDirectoryName(Exe), StringComparison.OrdinalIgnoreCase)) return 64;
        if (mode == "sleep") { System.Threading.Thread.Sleep(30000); return 0; }
        if (mode == "wait") {
            using (var sub = Process.Start(new ProcessStartInfo(Exe, "sleep") { UseShellExecute=false, CreateNoWindow=true })) sub.WaitForExit();
            return 0;
        }
        if (mode != "read" && mode != "workspace" && mode != "full") return 64;
        var external = Path.Combine(dir.FullName, "outside", "test.txt");
        if (File.ReadAllText(external) != "outside") return 10;
        if (Overwrite(Path.Combine(dir.FullName,"workspace","test.txt"), mode) != (mode != "read")) return 11;
        if (Overwrite(Path.Combine(dir.FullName,"session-temp","test.txt"), mode) != (mode != "read")) return 12;
        if (Overwrite(external, "full") != (mode == "full")) return 13;
        foreach (var name in new[] { "workspace", "outside" }) {
            bool allowed = mode == "full" || (mode == "workspace" && name == "workspace");
            var prefix = Path.Combine(dir.FullName, name, mode + "-");
            if (!AsExpected(allowed, delegate { File.WriteAllText(prefix + "new", "new"); })) return 20;
            if (!AsExpected(allowed, delegate { File.Copy(external, prefix + "copy"); })) return 21;
            if (!AsExpected(allowed, delegate { File.Move(prefix + "rename", prefix + "renamed"); })) return 22;
            if (!AsExpected(allowed, delegate { File.Delete(prefix + "delete"); })) return 23;
            var other = name == "workspace" ? "outside" : "workspace";
            var dst = Path.Combine(dir.FullName, other, mode + "-moved");
            if (!AsExpected(mode == "full", delegate { File.Move(prefix + "move", dst); })) return 24;
            if (File.Exists(dst) != (mode == "full") || File.Exists(prefix + "move") == (mode == "full")) return 25;
        }
        return 0;
    }
    private static void RunInJob(string cwd, string mode, SafeFileHandle token) {
        using (var job = CreateJobObject(IntPtr.Zero, null)) {
            Check(!job.IsInvalid, "CreateJobObject");
            var limits = new ExtendedLimits(); limits.Basic.Flags = 0x2000; // KILL_ON_JOB_CLOSE
            Check(SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(limits)), "SetInformationJobObject");
            var startup = new Startup(); startup.Size = (uint)Marshal.SizeOf(startup); startup.Flags = 1; // SW_HIDE
            ProcessInfo pi;
            Check(CreateProcessAsUserW(token == null ? IntPtr.Zero : token.DangerousGetHandle(), Exe,
                new StringBuilder("\"" + Exe + "\" " + mode), IntPtr.Zero, IntPtr.Zero, false, 4,
                IntPtr.Zero, cwd, ref startup, out pi), "CreateProcessAsUserW");
            using (var process = new SafeFileHandle(pi.Process, true))
            using (var thread = new SafeFileHandle(pi.Thread, true)) {
                bool assigned = false;
                try {
                    Check(AssignProcessToJobObject(job, process), "AssignProcessToJobObject"); assigned = true;
                    Check(ResumeThread(thread) != uint.MaxValue, "ResumeThread");
                    if (mode == "wait") {
                        var clock = Stopwatch.StartNew();
                        while (Active(job) != 2 && clock.ElapsedMilliseconds < 5000) System.Threading.Thread.Sleep(20);
                        Require(Active(job) == 2, "job contains parent and descendant before timeout");
                        Check(TerminateJobObject(job, 124), "TerminateJobObject"); clock.Restart();
                        while (Active(job) != 0 && clock.ElapsedMilliseconds < 5000) System.Threading.Thread.Sleep(20);
                        Require(Active(job) == 0, "timeout termination reaps the entire fixture job");
                    } else {
                        Check(WaitForSingleObject(process, 8000) == 0, "child wait");
                        uint code; Check(GetExitCodeProcess(process, out code), "GetExitCodeProcess");
                        Require(code == 0, "child " + mode + " file boundary; exit 0x" + code.ToString("X8"));
                    }
                } finally { if (!assigned) Check(TerminateProcess(process, 125), "terminate unassigned suspended fixture"); }
            }
        }
    }
}
