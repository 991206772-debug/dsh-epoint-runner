# One hidden console and one kill-on-close Job per command. No executable is installed.
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Threading;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class RunnerJob {
    const string K = "kernel32.dll";
    [StructLayout(LayoutKind.Sequential)]
    struct Startup {
        public int size;
        public IntPtr reserved, desktop, title;
        public int x,y,width,height,cols,rows,fill,flags;
        public short show, padding;
        public IntPtr data, input, output, error;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct Child { public IntPtr process, thread; public uint pid, tid; }
    [DllImport(K, SetLastError=true)] static extern IntPtr CreateJobObjectW(IntPtr attr, IntPtr name);
    [DllImport(K, SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int kind, byte[] data, int size);
    [DllImport(K, SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr job, int kind, [Out] byte[] data, int size, IntPtr len);
    [DllImport(K, SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport(K, SetLastError=true, CharSet=CharSet.Unicode)] static extern bool CreateProcessW(string exe, StringBuilder command, IntPtr pa, IntPtr ta, bool inherit, int flags, IntPtr env, string cwd, ref Startup si, out Child pi);
    [DllImport(K)] static extern IntPtr GetStdHandle(int handle);
    [DllImport(K, SetLastError=true)] static extern bool SetHandleInformation(IntPtr handle, int mask, int flags);
    [DllImport(K, SetLastError=true)] static extern uint ResumeThread(IntPtr thread);
    [DllImport(K)] static extern bool TerminateProcess(IntPtr process, uint code);
    [DllImport(K)] static extern bool CloseHandle(IntPtr handle);
    [DllImport(K)] static extern bool GetExitCodeProcess(IntPtr process, out int code);
    [DllImport(K)] static extern uint WaitForSingleObject(IntPtr handle, uint millis);
    [DllImport(K)] static extern bool FreeConsole();
    [DllImport(K)] static extern bool AttachConsole(uint pid);
    [DllImport(K)] static extern bool SetConsoleCtrlHandler(IntPtr handler, bool ignore);
    [DllImport(K)] static extern bool GenerateConsoleCtrlEvent(uint signal, uint group);
    [DllImport(K)] static extern uint GetConsoleProcessList([Out] uint[] pids, uint length);
    [DllImport(K)] static extern IntPtr OpenProcess(int access, bool inherit, uint pid);
    [DllImport(K)] static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool member);

    static void Check(bool ok) { if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error()); }

    static bool Interrupt(uint pid, IntPtr job, System.Collections.Generic.HashSet<uint> sent) {
        FreeConsole();
        if (!AttachConsole(pid)) return false;
        try {
            if (!SetConsoleCtrlHandler(IntPtr.Zero, true)) return false;
            uint[] members = new uint[256];
            uint n = GetConsoleProcessList(members, (uint)members.Length);
            if (n < 2 || n > members.Length) return false;
            for (int i = 0; i < n; i++) {
                if (members[i] == Environment.ProcessId) continue;
                IntPtr h = OpenProcess(0x1000, false, members[i]);
                if (h == IntPtr.Zero) return false;
                try {
                    bool owned;
                    if (!IsProcessInJob(h, job, out owned) || !owned) return false;
                } finally { CloseHandle(h); }
            }
            if (!GenerateConsoleCtrlEvent(0, 0)) return false;
            for(int i=0; i<n; i++) sent.Add(members[i]);
            return true;
        } finally { FreeConsole(); }
    }

    static uint[] Members(IntPtr job) {
        byte[] data = new byte[65536];
        Check(QueryInformationJobObject(job, 3, data, data.Length, IntPtr.Zero));
        uint[] ids = new uint[BitConverter.ToUInt32(data, 4)];
        for (int i=0; i<ids.Length; i++) ids[i] = BitConverter.ToUInt32(data, 8+i*IntPtr.Size);
        Array.Reverse(ids);
        return ids;
    }

    static bool HasWorkers(uint root, IntPtr job) {
        foreach(uint id in Members(job)) {
            if(id == root) continue;
            try {
                using(var p = System.Diagnostics.Process.GetProcessById((int)id))
                    if(p.ProcessName != "conhost") return true;
            } catch(ArgumentException) {}
        }
        return false;
    }

    public static int Run(string command) {
        IntPtr job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero);
        Check(job != IntPtr.Zero);
        try {
            // JOBOBJECT_EXTENDED_LIMIT_INFORMATION.BasicLimitInformation.LimitFlags
            byte[] limits = new byte[IntPtr.Size == 8 ? 144 : 112];
            limits[17] = 0x20; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            Check(SetInformationJobObject(job, 9, limits, limits.Length));
            Startup si = new Startup { size = Marshal.SizeOf<Startup>(), flags = 0x101,
                output = GetStdHandle(-11), error = GetStdHandle(-12) };
            Check(SetHandleInformation(GetStdHandle(-10), 1, 0));
            Check(SetHandleInformation(si.output, 1, 1));
            Check(SetHandleInformation(si.error, 1, 1));
            SetConsoleCtrlHandler(IntPtr.Zero, false);
            Child child;
            string shell = System.IO.Path.Combine(Environment.SystemDirectory, "cmd.exe");
            // CREATE_SUSPENDED | CREATE_NEW_CONSOLE. Assign before the first instruction.
            Check(CreateProcessW(shell, new StringBuilder("cmd.exe /d /v:off /c \"" + command + "\""),
                IntPtr.Zero, IntPtr.Zero, true, 0x14, IntPtr.Zero, null, ref si, out child));
            if (!AssignProcessToJobObject(job, child.process)) {
                var error = new Win32Exception(Marshal.GetLastWin32Error());
                TerminateProcess(child.process, 1);
                CloseHandle(child.thread);
                CloseHandle(child.process);
                throw error;
            }
            Check(ResumeThread(child.thread) != uint.MaxValue);
            CloseHandle(child.thread);
            var control = System.Threading.Tasks.Task.Run(() => Console.ReadLine());
            bool stopping = false;
            while (WaitForSingleObject(child.process, stopping ? 50u : 150u) == 258) {
                if (stopping && !HasWorkers(child.pid, job)) return 130;
                if (!control.IsCompleted) continue;
                if (control.Result != "interrupt" || stopping) return 1;
                stopping = true;
                // Gradle may give the application JVM a separate console. Signal descendants first.
                var sent = new System.Collections.Generic.HashSet<uint>();
                foreach (uint id in Members(job)) {
                    if (sent.Contains(id)) continue;
                    if(Interrupt(id, job, sent) && !sent.Contains(child.pid)) Thread.Sleep(900);
                }
                if (sent.Count == 0) Console.Error.WriteLine("无法确认独立控制台，将在超时后终止本次进程组。");
                control = System.Threading.Tasks.Task.Run(() => Console.ReadLine());
            }
            int code;
            Check(GetExitCodeProcess(child.process, out code));
            CloseHandle(child.process);
            if (stopping) {
                while (!control.IsCompleted && HasWorkers(child.pid, job)) Thread.Sleep(50);
            }
            return code;
        } finally { CloseHandle(job); }
    }
}
'@
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
exit [RunnerJob]::Run([Console]::ReadLine())
