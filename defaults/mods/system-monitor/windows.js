import { createHash } from "crypto";

// A mod-owned .NET helper, compiled with the Windows inbox compiler once per
// source revision. Warm samples launch it directly: no PowerShell, CIM or WMI.
// Only documented Win32 APIs; no process names, command lines or credentials
// leave the helper. The app's existing exec API supplies timeout/hidden-window handling.
const SOURCE = String.raw`
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;

public static class KavexMonitor {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct ProcessEntry {
        public uint size, usage, pid;
        public UIntPtr heap;
        public uint module, threads, parent;
        public int priority;
        public uint flags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string name;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct MemoryStatus {
        public uint size, load;
        public ulong total, available, pageTotal, pageAvailable, virtualTotal, virtualAvailable, extended;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct ProcessMemory {
        public uint size, faults;
        public UIntPtr peakWorking, working, peakPaged, paged, peakNonPaged, nonPaged, page, peakPage;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct GroupAffinity {
        public UIntPtr mask;
        public ushort group, reserved1, reserved2, reserved3;
    }
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool Process32FirstW(IntPtr snapshot, ref ProcessEntry entry);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool Process32NextW(IntPtr snapshot, ref ProcessEntry entry);
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetProcessTimes(IntPtr process, out ulong created, out ulong exited, out ulong kernel, out ulong user);
    [DllImport("psapi.dll", SetLastError = true)] static extern bool GetProcessMemoryInfo(IntPtr process, ref ProcessMemory memory, uint size);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GlobalMemoryStatusEx(ref MemoryStatus memory);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetSystemTimes(out ulong idle, out ulong kernel, out ulong user);
    [DllImport("kernel32.dll")] static extern uint GetActiveProcessorCount(ushort group);
    [DllImport("kernel32.dll")] static extern ushort GetActiveProcessorGroupCount();
    [DllImport("kernel32.dll")] static extern IntPtr GetCurrentThread();
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetThreadGroupAffinity(IntPtr thread, ref GroupAffinity affinity, out GroupAffinity previous);

    static void Check(bool ok) { if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error()); }

    public static string Read(int childPid) {
        var mem = new MemoryStatus { size = (uint)Marshal.SizeOf(typeof(MemoryStatus)) };
        Check(GlobalMemoryStatusEx(ref mem));
        ulong idle = 0, total = 0;
        ushort groups = GetActiveProcessorGroupCount();
        for (ushort group = 0; group < groups; group++) {
            var affinity = new GroupAffinity { mask = new UIntPtr(1), group = group };
            var previous = new GroupAffinity();
            // GetSystemTimes covers only the calling thread's group on >64-core machines.
            if (groups > 1) Check(SetThreadGroupAffinity(GetCurrentThread(), ref affinity, out previous));
            try {
                ulong i, k, u;
                Check(GetSystemTimes(out i, out k, out u));
                idle += i; total += k + u; // kernel includes idle
            } finally {
                if (groups > 1) { GroupAffinity ignored; Check(SetThreadGroupAffinity(GetCurrentThread(), ref previous, out ignored)); }
            }
        }
        double clock = (double)Stopwatch.GetTimestamp() / Stopwatch.Frequency * 10000000;
        var rows = new StringBuilder();
        uint appPid = 0;
        IntPtr snapshot = CreateToolhelp32Snapshot(2, 0); // TH32CS_SNAPPROCESS
        Check(snapshot != new IntPtr(-1));
        try {
            var entry = new ProcessEntry { size = (uint)Marshal.SizeOf(typeof(ProcessEntry)) };
            Check(Process32FirstW(snapshot, ref entry));
            do {
                if (entry.pid == childPid) appPid = entry.parent;
                IntPtr process = OpenProcess(0x1000, false, entry.pid); // QUERY_LIMITED_INFORMATION
                if (process == IntPtr.Zero) continue; // exited or inaccessible, never a fabricated zero
                try {
                    ulong created, exited, kernel, user;
                    var pm = new ProcessMemory { size = (uint)Marshal.SizeOf(typeof(ProcessMemory)) };
                    if (!GetProcessTimes(process, out created, out exited, out kernel, out user)
                        || !GetProcessMemoryInfo(process, ref pm, pm.size)) continue;
                    if (rows.Length > 0) rows.Append(',');
                    // Unix microseconds fit exactly in a JS number and order reused parent PIDs.
                    rows.AppendFormat(CultureInfo.InvariantCulture,
                        "{{\"pid\":{0},\"parent\":{1},\"start\":{2},\"cpu\":{3},\"memory\":{4}}}",
                        entry.pid, entry.parent, (created - 116444736000000000UL) / 10, kernel + user, pm.working.ToUInt64());
                } finally { CloseHandle(process); }
            } while (Process32NextW(snapshot, ref entry));
            if (Marshal.GetLastWin32Error() != 18) throw new Win32Exception(Marshal.GetLastWin32Error());
        } finally { CloseHandle(snapshot); }
        if (appPid == 0) throw new InvalidOperationException("Collector parent not found");
        return string.Format(CultureInfo.InvariantCulture,
            "{{\"appPid\":{0},\"cores\":{1},\"total\":{2},\"available\":{3},\"clock\":{4},\"idle\":{5},\"processClock\":{6:R},\"processes\":[{7}]}}",
            appPid, GetActiveProcessorCount(0xffff), mem.total, mem.available, total, idle, clock, rows);
    }
    public static int Main() {
        try { Console.WriteLine(Read(Process.GetCurrentProcess().Id)); return 0; }
        catch (Exception error) { Console.Error.WriteLine(error.Message); return 1; }
    }
}
`;

const REVISION = createHash("sha256").update(SOURCE).digest("hex").slice(0, 20);
const quote = (value) => `'${value.replace(/['\u2018\u2019\u201a\u201b]/g, "$&$&")}'`;

export async function readWindows(exec, cacheDir) {
  if (!cacheDir) throw new Error("System monitor cache directory is required");
  const helper = `${cacheDir}/probe-${REVISION}.exe`;
  let result;
  try {
    result = await exec(helper, []);
  } catch {
    // Missing cache is normal on first use. Publish a completely compiled file
    // atomically so simultaneous windows never run a partially written helper.
    result = await exec("powershell", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", `
$ErrorActionPreference = 'Stop'
$destination = ${quote(helper)}
[IO.Directory]::CreateDirectory(${quote(cacheDir)}) | Out-Null
$stage = $destination + '.' + [guid]::NewGuid().ToString('N') + '.exe'
try {
  if (-not [IO.File]::Exists($destination)) {
    Add-Type -TypeDefinition ${quote(SOURCE)} -OutputAssembly $stage -OutputType ConsoleApplication
    try { [IO.File]::Move($stage, $destination) }
    catch { if (-not [IO.File]::Exists($destination)) { throw } }
  }
  [Reflection.Assembly]::LoadFrom($destination) | Out-Null
  [KavexMonitor]::Read($PID)
} finally {
  if ([IO.File]::Exists($stage)) { [IO.File]::Delete($stage) }
}
`]);
  }
  if (result.code !== 0) throw new Error("Could not sample this computer");
  return result.stdout;
}
