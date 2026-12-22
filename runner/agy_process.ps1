$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

try {
    $control = [System.IO.StreamReader]::new([Console]::OpenStandardInput(), [System.Text.Encoding]::UTF8)
    $spec = ConvertFrom-Json -InputObject ($control.ReadLine())
    Add-Type -TypeDefinition @'
using System;
using System.Collections;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

public static class AgyJob {
    [StructLayout(LayoutKind.Sequential)]
    private struct BasicLimits {
        public long ProcessTimeLimit, JobTimeLimit;
        public uint Flags;
        public UIntPtr MinimumWorkingSet, MaximumWorkingSet;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ExtendedLimits {
        public BasicLimits Basic;
        public ulong ReadOperations, WriteOperations, OtherOperations, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Accounting {
        public long UserTime, KernelTime, PeriodUserTime, PeriodKernelTime;
        public uint PageFaults, TotalProcesses, ActiveProcesses, TerminatedProcesses;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateJobObject(IntPtr attributes, string name);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr OpenJobObject(uint access, bool inherit, string name);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateJobObject(IntPtr job, uint exitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool QueryInformationJobObject(
        IntPtr job, int infoClass, out Accounting accounting, int length, IntPtr returned);

    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(
        IntPtr job, int infoClass, ref ExtendedLimits limits, int length);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

    [DllImport("kernel32.dll")]
    private static extern IntPtr GetCurrentProcess();

    private static string JobName(string id) {
        Guid parsed;
        if (!Guid.TryParseExact(id, "N", out parsed))
            throw new ArgumentException("Invalid Antigravity job identity");
        return "Local\\conductor-agy-" + parsed.ToString("N");
    }

    public static void Stop(string id) {
        const uint QueryAndTerminate = 0x4 | 0x8;
        const int BasicAccountingInformation = 1;
        IntPtr job = OpenJobObject(QueryAndTerminate, false, JobName(id));
        if (job == IntPtr.Zero) {
            int error = Marshal.GetLastWin32Error();
            if (error == 2)
                return;
            throw new Win32Exception(error);
        }
        try {
            if (!TerminateJobObject(job, 125))
                throw new Win32Exception();
            var elapsed = Stopwatch.StartNew();
            do {
                Accounting accounting;
                if (!QueryInformationJobObject(job, BasicAccountingInformation, out accounting,
                        Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero))
                    throw new Win32Exception();
                if (accounting.ActiveProcesses == 0)
                    return;
                Thread.Sleep(25);
            } while (elapsed.ElapsedMilliseconds < 5000);
            throw new TimeoutException("Antigravity Job Object still has active processes");
        } finally {
            CloseHandle(job);
        }
    }

    public static string SecretDirectory(string id) {
        if (!Regex.IsMatch(id, @"\A[A-Za-z0-9][A-Za-z0-9_-]*\z"))
            throw new ArgumentException("Invalid runner job");
        var local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        if (String.IsNullOrEmpty(local))
            throw new IOException("Local AppData unavailable");
        return Path.Combine(local, "Temp", "dsh-conductor-secrets", id);
    }

    private static void CheckPath(string path) {
        if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
            throw new IOException("Invalid credential path");
    }

    private static void CheckName(string name) {
        if (!Regex.IsMatch(name, @"\ADSH_SECRET_(?!DIR\z|FILE_)[A-Z0-9_]{1,64}\z"))
            throw new ArgumentException("Invalid credential name");
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct FileStandardInfo {
        public long AllocationSize, EndOfFile;
        public uint NumberOfLinks;
        public byte DeletePending, Directory;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetFileInformationByHandleEx(
        Microsoft.Win32.SafeHandles.SafeFileHandle file, int infoClass, out FileStandardInfo info, int size);

    public static void Cleanup(string dir) {
        if (!Directory.Exists(dir)) return;
        CheckPath(Path.GetDirectoryName(dir));
        CheckPath(dir);
        foreach (var file in Directory.GetFiles(dir)) {
            CheckName(Path.GetFileName(file));
            CheckPath(file);
            File.SetAttributes(file, FileAttributes.Normal);
            using (var output = File.Open(file, FileMode.Open, FileAccess.Write)) {
                // Never zero a user's unrelated file through a substituted hard link.
                FileStandardInfo info;
                if (!GetFileInformationByHandleEx(output.SafeFileHandle, 1, out info, Marshal.SizeOf(typeof(FileStandardInfo)))
                    || info.NumberOfLinks != 1)
                    throw new IOException("Unsafe credential file");
                var zeros = new byte[4096];
                while (output.Position < output.Length)
                    output.Write(zeros, 0, (int)Math.Min(zeros.Length, output.Length - output.Position));
                output.Flush(true);
            }
            File.Delete(file);
        }
        Directory.Delete(dir);
    }

    private static void Inject(ProcessStartInfo start, string dir, IDictionary secrets) {
        var acl = new DirectorySecurity();
        acl.SetAccessRuleProtection(true, false);
        acl.AddAccessRule(new FileSystemAccessRule(WindowsIdentity.GetCurrent().User,
            FileSystemRights.FullControl, InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
            PropagationFlags.None, AccessControlType.Allow));
        string root = Path.GetDirectoryName(dir);
        Directory.CreateDirectory(root, acl);
        CheckPath(root);
        Cleanup(dir);
        Directory.CreateDirectory(dir, acl);
        CheckPath(dir);
        start.EnvironmentVariables["DSH_SECRET_DIR"] = dir;
        foreach (string name in secrets.Keys) {
            CheckName(name);
            string value = (string)secrets[name];
            string file = Path.Combine(dir, name);
            byte[] bytes = Encoding.UTF8.GetBytes(value);
            using (var output = File.Open(file, FileMode.CreateNew, FileAccess.Write))
                output.Write(bytes, 0, bytes.Length);
            File.SetAttributes(file, FileAttributes.ReadOnly);
            start.EnvironmentVariables[name] = value;
            start.EnvironmentVariables["DSH_SECRET_FILE_" + name.Substring("DSH_SECRET_".Length)] = file;
        }
    }

    public static int Run(TextReader control, string id, string executable, string arguments, string cwd,
                          byte[] prompt, string dir, IDictionary secrets) {
        const uint KillOnJobClose = 0x2000;
        const int ExtendedLimitInformation = 9;

        // Assign the supervisor first so every child enters the job at creation.
        IntPtr job = CreateJobObject(IntPtr.Zero, JobName(id));
        if (job == IntPtr.Zero)
            throw new Win32Exception();
        if (Marshal.GetLastWin32Error() == 183)
            throw new InvalidOperationException("Antigravity Job Object already exists");
        var limits = new ExtendedLimits();
        limits.Basic.Flags = KillOnJobClose;
        if (!SetInformationJobObject(job, ExtendedLimitInformation, ref limits, Marshal.SizeOf(limits)) ||
            !AssignProcessToJobObject(job, GetCurrentProcess()))
            throw new Win32Exception();

        Console.WriteLine("AGY_JOB_READY");
        Console.Out.Flush();
        var launch = Task.Run(() => control.ReadLine());
        if (!launch.Wait(8000) || launch.Result != "GO")
            return 125;

        // The non-inheritable handle stays open until supervisor exit.
        Task.Run(() => {
            try {
                while (true) {
                    var heartbeat = Task.Run(() => control.ReadLine());
                    if (!heartbeat.Wait(8000) || heartbeat.Result == null)
                        break;
                }
            } finally {
                Environment.Exit(125);
            }
        });

        var start = new ProcessStartInfo {
            FileName = executable,
            Arguments = arguments,
            WorkingDirectory = cwd,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true
        };
        if (secrets != null) Inject(start, dir, secrets);
        using (var child = Process.Start(start)) {
            Task.Run(() => {
                try {
                    using (var stdin = child.StandardInput.BaseStream)
                        stdin.Write(prompt, 0, prompt.Length);
                } catch (IOException) {}
            });
            child.WaitForExit();
            return child.ExitCode;
        }
    }
}
'@
    if ($spec.cleanup) {
        [AgyJob]::Cleanup([AgyJob]::SecretDirectory($spec.cleanup))
        [Console]::WriteLine("AGY_SECRETS_REMOVED")
        exit 0
    }
    if ($spec.cancel) {
        [AgyJob]::Stop($spec.job)
        [Console]::WriteLine("AGY_JOB_STOPPED")
        exit 0
    }
    $prompt = [Convert]::FromBase64String($spec.prompt)
    if ($spec.secrets) {
        $dir = [AgyJob]::SecretDirectory($spec.runnerJob)
        $secrets = @{}
        $message = ConvertFrom-Json -InputObject ([Text.Encoding]::UTF8.GetString($prompt))
        foreach ($item in $spec.secrets.PSObject.Properties) {
            $secrets[$item.Name] = $item.Value
            $message.message.content += "`n" + $item.Name + " (read-only file: " + [IO.Path]::Combine($dir, $item.Name) + ")"
        }
        $message.message.content += "`nUse these credentials directly. Never print, log or commit them."
        $prompt = [Text.Encoding]::UTF8.GetBytes((ConvertTo-Json $message -Depth 5 -Compress) + "`n")
    }
    exit ([AgyJob]::Run($control, $spec.job, $spec.command, $spec.arguments, $spec.cwd, $prompt, $dir, $secrets))
} catch {
    if (!$spec -or $spec.secrets) {
        [Console]::Error.WriteLine("agy Windows supervisor: private launch failed")
    } else {
        [Console]::Error.WriteLine("agy Windows supervisor: " + $_.Exception.Message)
    }
    exit 125
}
