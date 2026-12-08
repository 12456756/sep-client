using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Runtime.Serialization;
using System.Runtime.Serialization.Json;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Win32.SafeHandles;

// Host-only. The caller must control the control directory and authorize the bound target before publishing.
internal static class Publisher {
    const uint Read = 0x80000000, Write = 0x40000000, Delete = 0x10000, ReadDirectory = 0x81, ReadControl = 0x20000;
    const uint CreateNew = 1, OpenExisting = 3, OpenAlways = 4, NoFollow = 0x00200000, DirectoryFlag = 0x02000000;
    const int MaxPathChars = 4096, MaxControlSuffix = 54;
    const AccessControlSections Security = AccessControlSections.Access | AccessControlSections.Owner | AccessControlSections.Group;
    const string Candidate = "candidate", Previous = "previous", BaselineName = "baseline.json", IntentName = "intent.json";
    const string TerminalName = "terminal.json", RestoreName = "restore.json";
    static readonly Regex DigestShape = new Regex(@"\A[0-9a-f]{64}\z", RegexOptions.CultureInvariant);
    static readonly Regex Device = new Regex(@"\A(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[0-9\u00b9\u00b2\u00b3])\z",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

    [StructLayout(LayoutKind.Sequential)] struct FileInfoNative {
        internal uint Attributes, CreationLow, CreationHigh, AccessLow, AccessHigh, WriteLow, WriteHigh;
        internal uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
    }
    [DllImport("kernel32", CharSet = CharSet.Unicode, SetLastError = true)] static extern SafeFileHandle CreateFileW(
        string path, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32", SetLastError = true)] static extern bool GetFileInformationByHandle(SafeFileHandle handle, out FileInfoNative info);
    [DllImport("kernel32", SetLastError = true)] static extern bool GetFileInformationByHandleEx(SafeFileHandle handle, int kind, IntPtr data, uint size);
    [DllImport("kernel32", SetLastError = true)] static extern bool SetFileInformationByHandle(SafeFileHandle handle, int kind, IntPtr data, uint size);
    [DllImport("kernel32", CharSet = CharSet.Unicode, SetLastError = true)] static extern uint GetFinalPathNameByHandleW(
        SafeFileHandle handle, StringBuilder path, uint capacity, uint flags);
    [DllImport("advapi32")] static extern int GetSecurityInfo(SafeFileHandle handle, int objectType, uint securityInfo,
        IntPtr owner, IntPtr group, IntPtr dacl, IntPtr sacl, out IntPtr descriptor);
    [DllImport("advapi32")] static extern int GetSecurityDescriptorLength(IntPtr descriptor);
    [DllImport("kernel32")] static extern IntPtr LocalFree(IntPtr memory);

    [DataContract] internal sealed class Baseline {
        [DataMember(IsRequired = true)] public int version = 1;
        [DataMember(IsRequired = true)] public string binding;
        [DataMember(IsRequired = true)] public string original;
    }
    [DataContract] internal sealed class Intent {
        [DataMember(IsRequired = true)] public int version = 1;
        [DataMember(IsRequired = true)] public string binding;
        [DataMember(IsRequired = true)] public string original;
        [DataMember(IsRequired = true)] public string candidate;
    }
    [DataContract] internal sealed class Terminal {
        [DataMember(IsRequired = true)] public int version = 1;
        [DataMember(IsRequired = true)] public string binding;
        [DataMember(IsRequired = true)] public string outcome;
    }

    static SafeFileHandle Open(string path, uint access, uint share, uint flags = 0, uint disposition = OpenExisting) {
        // Paths come only from validated drive paths and fixed leaf names. Never accept caller-supplied namespace prefixes.
        var handle = CreateFileW(@"\\?\" + path, access, share, IntPtr.Zero, disposition, flags | NoFollow, IntPtr.Zero);
        if (!handle.IsInvalid) return handle;
        int error = Marshal.GetLastWin32Error();
        handle.Dispose();
        throw new Win32Exception(error);
    }
    static FileInfoNative Info(SafeFileHandle handle) {
        FileInfoNative info;
        if (!GetFileInformationByHandle(handle, out info)) throw new Win32Exception(Marshal.GetLastWin32Error());
        return info;
    }
    static string Id(FileInfoNative info) {
        return string.Format(CultureInfo.InvariantCulture, "{0:x8}{1:x8}{2:x8}", info.Volume, info.IndexHigh, info.IndexLow);
    }
    static string Hash(Stream stream) {
        using (var sha = SHA256.Create()) return BitConverter.ToString(sha.ComputeHash(stream)).Replace("-", "").ToLowerInvariant();
    }
    static string Hash(string text) {
        using (var stream = new MemoryStream(Encoding.UTF8.GetBytes(text))) return Hash(stream);
    }
    static string Fingerprint(FileStream stream) {
        var info = Info(stream.SafeFileHandle);
        // Ordinary single-stream files only. Preserve owner, group, DACL, creation time and supported DOS attributes.
        if ((info.Attributes & ~0xa2u) != 0 || info.Links != 1 || (info.IndexHigh == 0 && info.IndexLow == 0) ||
            !SingleDataStream(stream.SafeFileHandle))
            throw new InvalidDataException("unsupported-file");
        string metadata = stream.GetAccessControl().GetSecurityDescriptorSddlForm(Security) + "\n" +
            string.Format(CultureInfo.InvariantCulture, "{0:x8}{1:x8}:{2:x8}", info.CreationHigh, info.CreationLow, info.Attributes);
        stream.Position = 0;
        return Id(info) + "|" + Hash(stream) + "|" + Hash(metadata);
    }
    static bool SingleDataStream(SafeFileHandle handle) {
        var buffer = Marshal.AllocHGlobal(4096);
        try {
            return GetFileInformationByHandleEx(handle, 7, buffer, 4096) && Marshal.ReadInt32(buffer) == 0 &&
                Marshal.ReadInt32(buffer, 4) == 14 && Marshal.PtrToStringUni(IntPtr.Add(buffer, 24), 7) == "::$DATA";
        } finally { Marshal.FreeHGlobal(buffer); }
    }
    static bool IsFingerprint(string value) {
        return value != null && Regex.IsMatch(value, @"\A[0-9a-f]{24}\|[0-9a-f]{64}\|[0-9a-f]{64}\z", RegexOptions.CultureInvariant);
    }
    static string FinalPath(SafeFileHandle directory) {
        var path = new StringBuilder(MaxPathChars + 64);
        uint length = GetFinalPathNameByHandleW(directory, path, (uint)path.Capacity, 1);
        if (length == 0) throw new Win32Exception(Marshal.GetLastWin32Error());
        if (length >= path.Capacity) throw new InvalidDataException("unsupported-final-path");
        return path.ToString();
    }
    static void Rename(SafeFileHandle file, SafeFileHandle directory, string leaf) {
        var text = Encoding.Unicode.GetBytes(FinalPath(directory).TrimEnd('\\') + "\\" + leaf);
        int lengthOffset = 2 * IntPtr.Size;
        var bytes = new byte[lengthOffset + 4 + text.Length + 2];
        // ReplaceIfExists and RootDirectory are zero. The pinned parent supplies the absolute volume path.
        BitConverter.GetBytes(text.Length).CopyTo(bytes, lengthOffset);
        text.CopyTo(bytes, lengthOffset + 4);
        var buffer = Marshal.AllocHGlobal(bytes.Length);
        try {
            Marshal.Copy(bytes, 0, buffer, bytes.Length);
            if (!SetFileInformationByHandle(file, 3, buffer, (uint)bytes.Length)) throw new Win32Exception(Marshal.GetLastWin32Error());
        } finally { Marshal.FreeHGlobal(buffer); GC.KeepAlive(directory); }
    }
    static bool ValidPart(string part) {
        return part.Length > 0 && part.Length <= 255 && part != "." && part != ".." && !part.EndsWith(".", StringComparison.Ordinal) &&
            !part.EndsWith(" ", StringComparison.Ordinal) && part.IndexOfAny(Path.GetInvalidFileNameChars()) < 0 &&
            !Device.IsMatch(part.Split('.')[0].TrimEnd(' '));
    }
    static bool LocalPath(string path) {
        if (path.Length < 4 || path.Length > MaxPathChars || !Regex.IsMatch(path.Substring(0, 3), @"\A[A-Za-z]:\\\z")) return false;
        foreach (var component in path.Substring(3).Split('\\')) if (!ValidPart(component)) return false;
        return true;
    }

    sealed class Chain : IDisposable {
        readonly List<SafeFileHandle> handles = new List<SafeFileHandle>();
        internal readonly List<string> Ids = new List<string>();
        internal readonly uint Volume;
        internal SafeFileHandle Leaf { get { return handles[handles.Count - 1]; } }
        internal Chain(string path, bool readLeafPolicy = false) {
            if (!LocalPath(path)) throw new InvalidDataException("invalid-directory");
            string current = path.Substring(0, 3);
            var drive = new DriveInfo(current);
            if (drive.DriveType != DriveType.Fixed || !string.Equals(drive.DriveFormat, "NTFS", StringComparison.OrdinalIgnoreCase))
                throw new InvalidDataException("unsupported-volume");
            try {
                var root = Pin(current);
                string canonical = FinalPath(Leaf);
                if (!Regex.IsMatch(canonical, @"\A\\\\\?\\Volume\{[0-9a-fA-F-]{36}\}\\\z"))
                    throw new InvalidDataException("drive-alias");
                Volume = root.Volume;
                foreach (var part in path.Substring(3).Split('\\')) {
                    current = current.TrimEnd('\\') + "\\" + part;
                    canonical = canonical.TrimEnd('\\') + "\\" + part;
                    if (Pin(current, readLeafPolicy && current.Length == path.Length).Volume != Volume ||
                        !string.Equals(FinalPath(Leaf), canonical, StringComparison.OrdinalIgnoreCase))
                        throw new InvalidDataException("directory-alias");
                }
            } catch { Dispose(); throw; }
        }
        FileInfoNative Pin(string path, bool readPolicy = false) {
            var handle = Open(path, ReadDirectory | (readPolicy ? ReadControl : 0), 3, DirectoryFlag);
            handles.Add(handle);
            var info = Info(handle);
            if ((info.Attributes & 0x410) != 0x10 || (info.IndexHigh == 0 && info.IndexLow == 0))
                throw new InvalidDataException("unsupported-directory");
            Ids.Add(Id(info));
            return info;
        }
        public void Dispose() { for (int i = handles.Count - 1; i >= 0; --i) handles[i].Dispose(); }
    }

    static FileStream MaybeFile(string path, uint access = Read) {
        SafeFileHandle handle;
        try { handle = Open(path, access, 1); }
        catch (Win32Exception error) { if (error.NativeErrorCode == 2) return null; throw; }
        try {
            var info = Info(handle);
            if ((info.Attributes & 0x410) != 0 || info.Links != 1) throw new InvalidDataException("unsafe-file");
            return new FileStream(handle, FileAccess.Read);
        } catch { handle.Dispose(); throw; }
    }
    static T Load<T>(string path) where T : class {
        using (var file = MaybeFile(path)) {
            if (file == null) return null;
            if (file.Length == 0 || file.Length > 64 * 1024 || !SingleDataStream(file.SafeFileHandle))
                throw new InvalidDataException("invalid-control-record");
            var result = new DataContractJsonSerializer(typeof(T)).ReadObject(file) as T;
            if (result == null) throw new InvalidDataException("invalid-control-record");
            return result;
        }
    }
    static void Save<T>(string control, SafeFileHandle directory, string leaf, T value) {
        var part = control + "\\" + leaf + "." + Guid.NewGuid().ToString("N") + ".tmp";
        using (var handle = Open(part, Write | Delete, 0, 0, CreateNew))
        using (var file = new FileStream(handle, FileAccess.Write)) {
            new DataContractJsonSerializer(typeof(T)).WriteObject(file, value);
            file.Flush(true);
            Checkpoint("record-flushed");
            Rename(handle, directory, leaf);
        }
    }
    static bool Exists(string path) { using (var file = MaybeFile(path)) return file != null; }
    static string Policy(SafeFileHandle directory) {
        // SE_FILE_OBJECT; OWNER_SECURITY_INFORMATION | GROUP_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION.
        IntPtr native;
        int result = GetSecurityInfo(directory, 1, 7, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, out native);
        if (result != 0) throw new Win32Exception(result);
        try {
            var bytes = new byte[GetSecurityDescriptorLength(native)];
            Marshal.Copy(native, bytes, 0, bytes.Length);
            var descriptor = new DirectorySecurity();
            descriptor.SetSecurityDescriptorBinaryForm(bytes, Security);
            return descriptor.GetSecurityDescriptorSddlForm(Security);
        } finally { LocalFree(native); }
    }

    static int Execute(string verb, string control, string workspace, string relative, string digest) {
        if (!LocalPath(control) || control.Length > MaxPathChars - MaxControlSuffix || !LocalPath(workspace) ||
            relative.Length > MaxPathChars - workspace.Length - 1 || !DigestShape.IsMatch(digest)) return 64;
        foreach (var part in relative.Split('/')) if (!ValidPart(part)) return 64;
        var target = workspace + "\\" + relative.Replace('/', '\\');
        var parent = target.Substring(0, target.LastIndexOf('\\'));
        using (var controlChain = new Chain(control))
        using (var workspaceChain = new Chain(workspace))
        using (var parentChain = new Chain(parent, true)) {
            var workspaceId = workspaceChain.Ids[workspaceChain.Ids.Count - 1];
            var controlId = controlChain.Ids[controlChain.Ids.Count - 1];
            if (controlChain.Volume != parentChain.Volume || controlChain.Ids.Contains(workspaceId) ||
                parentChain.Ids.Contains(controlId) || !parentChain.Ids.Contains(workspaceId)) return 65;
            using (var guard = Open(Path.Combine(control, "batch.lock"), Read, 0, 0, OpenAlways)) {
                var guardInfo = Info(guard);
                if ((guardInfo.Attributes & 0x410) != 0 || guardInfo.Links != 1) return 65;
                string policy = Policy(parentChain.Leaf);
                string binding = Hash("windows-publisher-v1\n" + digest + "\n" + target + "\n" + control + "\n" +
                    string.Join("/", controlChain.Ids) + "\n" + string.Join("/", parentChain.Ids) + "\n" + policy);
                return ExecuteLocked(verb, control, target, binding, policy, controlChain.Leaf, parentChain.Leaf);
            }
        }
    }

    static int ExecuteLocked(string verb, string control, string target, string binding, string policy, SafeFileHandle controlHandle, SafeFileHandle parentHandle) {
        string baselinePath = control + "\\" + BaselineName, intentPath = control + "\\" + IntentName;
        string terminalPath = control + "\\" + TerminalName, restorePath = control + "\\" + RestoreName;
        string candidatePath = control + "\\" + Candidate, previousPath = control + "\\" + Previous;
        string leaf = target.Substring(target.LastIndexOf('\\') + 1);
        var baseline = Load<Baseline>(baselinePath);
        var intent = Load<Intent>(intentPath);
        var terminal = Load<Terminal>(terminalPath);
        var restore = Load<Intent>(restorePath);
        if (verb == "capture") {
            if (baseline != null || intent != null || terminal != null || restore != null || Exists(previousPath) || Exists(candidatePath)) return 68;
            using (var original = MaybeFile(target)) {
                if (original == null) return 68;
                Save(control, controlHandle, BaselineName, new Baseline { binding = binding, original = Fingerprint(original) });
            }
            return 0;
        }
        if (baseline == null || baseline.version != 1 || baseline.binding != binding || !IsFingerprint(baseline.original)) return 68;
        if (verb == "publish") {
            if (intent != null || terminal != null || restore != null || Exists(previousPath)) return 68;
            using (var original = MaybeFile(target, Read | Delete))
            using (var next = MaybeFile(candidatePath, Read | Delete)) {
                if (original == null || next == null || Fingerprint(original) != baseline.original) return 68;
                var fingerprint = Fingerprint(next);
                if (fingerprint.Substring(0, 24) == baseline.original.Substring(0, 24) ||
                    fingerprint.Substring(90) != baseline.original.Substring(90)) return 65;
                Save(control, controlHandle, IntentName, new Intent { binding = binding, original = baseline.original, candidate = fingerprint });
                Checkpoint("intent");
                if (Policy(parentHandle) != policy) return 68;
                Rename(original.SafeFileHandle, controlHandle, Previous);
                Checkpoint("parked");
                if (Policy(parentHandle) != policy) return 68;
                Rename(next.SafeFileHandle, parentHandle, leaf);
                Checkpoint("installed");
                return Finish(control, controlHandle, binding, "installed");
            }
        }
        if (intent == null) {
            // Dispatch can be durable before the publisher installs its intent. Prove the original is still in place;
            // an uncommitted temporary record is not evidence and must never be promoted by recovery.
            if (restore != null || Exists(previousPath)) return 68;
            using (var original = MaybeFile(target))
            using (var next = MaybeFile(candidatePath)) {
                if (original == null || next == null || Fingerprint(original) != baseline.original) return 68;
                string staged = Fingerprint(next);
                if (staged.Substring(0, 24) == baseline.original.Substring(0, 24) ||
                    staged.Substring(90) != baseline.original.Substring(90)) return 68;
                if (terminal != null) return terminal.version == 1 && terminal.binding == binding && terminal.outcome == "original" ? 0 : 68;
                return Finish(control, controlHandle, binding, "original");
            }
        }
        if (!Matches(intent, binding, baseline.original)) return 68;
        if (restore != null && (!Matches(restore, binding, baseline.original) || restore.candidate != intent.candidate)) return 68;
        if (terminal != null) return terminal.version == 1 && terminal.binding == binding && IsOutcome(terminal.outcome) ? 0 : 68;
        using (var current = MaybeFile(target))
        using (var previous = MaybeFile(previousPath, Read | Delete))
        using (var next = MaybeFile(candidatePath)) {
            string a = current == null ? null : Fingerprint(current);
            string b = previous == null ? null : Fingerprint(previous);
            string c = next == null ? null : Fingerprint(next);
            if (a == intent.candidate && b == intent.original && c == null && restore == null)
                return Finish(control, controlHandle, binding, "installed");
            if (c != intent.candidate) return 68;
            if (a == intent.original && b == null) return Finish(control, controlHandle, binding, restore == null ? "original" : "restored");
            if (b != intent.original) return 68;
            if (current != null) return Finish(control, controlHandle, binding, "conflict");
            if (restore == null) Save(control, controlHandle, RestoreName, intent);
            if (Policy(parentHandle) != policy) return 68;
            try { Rename(previous.SafeFileHandle, parentHandle, leaf); }
            catch (Win32Exception error) { if (error.NativeErrorCode == 80 || error.NativeErrorCode == 183) return 68; throw; }
            Checkpoint("restored");
            return Finish(control, controlHandle, binding, "restored");
        }
    }
    static bool Matches(Intent intent, string binding, string original) {
        return intent != null && intent.version == 1 && intent.binding == binding && intent.original == original && IsFingerprint(intent.candidate) &&
            intent.candidate.Substring(0, 24) != original.Substring(0, 24) && intent.candidate.Substring(90) == original.Substring(90);
    }
    static bool IsOutcome(string value) { return value == "installed" || value == "original" || value == "restored" || value == "conflict"; }
    static int Finish(string control, SafeFileHandle directory, string binding, string outcome) {
        Save(control, directory, TerminalName, new Terminal { binding = binding, outcome = outcome });
        return 0;
    }

    static void Checkpoint(string point) {
#if TEST_CHECKPOINTS
        if (Environment.GetEnvironmentVariable("CSEP_PUBLISH_TEST_STOP") == point) {
            Console.WriteLine(point);
            Console.Out.Flush();
            System.Threading.Thread.Sleep(15000);
            throw new InvalidOperationException("test-observer-timeout");
        }
#endif
    }
    static int Main(string[] args) {
        if (args.Length == 1 && args[0] == "--probe") { Console.WriteLine("csep-windows-publisher-v1"); return 0; }
        if (args.Length != 5 || (args[0] != "capture" && args[0] != "publish" && args[0] != "recover")) return 64;
        try { return Execute(args[0], args[1], args[2], args[3], args[4]); }
        catch (InvalidDataException) { Console.Error.WriteLine("unsupported-or-invalid-evidence"); return 65; }
        catch (SerializationException) { Console.Error.WriteLine("invalid-control-record"); return 65; }
        catch (Win32Exception error) { Console.Error.WriteLine("win32-error:" + error.NativeErrorCode); return 65; }
        catch (Exception) { Console.Error.WriteLine("publication-unavailable"); return 65; }
    }
}
