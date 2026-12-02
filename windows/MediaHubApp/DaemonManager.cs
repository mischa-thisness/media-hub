using System.Diagnostics;
using System.Net.Http;
using System.Text;

namespace MediaHubApp;

internal sealed class DaemonManager : IDisposable
{
    private const long MaxLogBytes = 5L * 1024L * 1024L;
    private const string SupervisorMutexName = @"Local\MediaHubDaemonHost";
    // How long to keep waiting for /api/hub/health when a daemon is evidently already there (port open or
    // supervisor running) but busy, e.g. during the synchronous initial scan, before ever spawning a second node.
    private const int BusyDaemonWaitMs = 20000;
    private readonly string _healthUrl;
    private readonly string _host;
    private readonly int _port;
    private readonly HttpClient _http;
    private Process? _ownedServerProcess;
    private NativeMethods.ChildProcessJob? _ownedJob;

    public DaemonManager(string apiBase = "http://127.0.0.1:3100")
    {
        _healthUrl = $"{apiBase.TrimEnd('/')}/api/hub/health";
        var baseUri = new Uri(apiBase);
        _host = baseUri.Host;
        _port = baseUri.Port;
        _http = new HttpClient { Timeout = TimeSpan.FromMilliseconds(950) };
    }

    public bool IsHealthySync()
    {
        try
        {
            using var resp = _http.GetAsync(_healthUrl).GetAwaiter().GetResult();
            return resp.IsSuccessStatusCode;
        }
        catch
        {
            return false;
        }
    }

    /// <summary>True when something accepts TCP connections on the daemon port (a busy daemon still does).</summary>
    private bool IsPortAcceptingSync()
    {
        try
        {
            using var client = new System.Net.Sockets.TcpClient();
            return client.ConnectAsync(_host, _port).Wait(500) && client.Connected;
        }
        catch
        {
            return false;
        }
    }

    /// <summary>True while the headless supervisor started by the MediaHubDaemon task is running.</summary>
    private static bool IsSupervisorRunning()
    {
        try
        {
            if (Mutex.TryOpenExisting(SupervisorMutexName, out Mutex? existing))
            {
                existing.Dispose();
                return true;
            }
        }
        catch
        {
            // Access denied means it exists but belongs to another security context.
            return true;
        }
        return false;
    }

    /// <summary>
    /// A daemon that is starting or busy (port open, or supervisor alive) gets a longer grace period
    /// instead of a duplicate node process. The server also refuses to run twice on one data directory.
    /// </summary>
    private bool WaitForBusyDaemon()
    {
        if (!IsPortAcceptingSync() && !IsSupervisorRunning()) return false;
        return WaitForHealthy(BusyDaemonWaitMs);
    }

    /// <summary>
    /// Headless Windows daemon supervisor invoked by the MediaHubDaemon Scheduled Task
    /// (<c>MediaHub.exe --daemon</c>). Runs as a GUI-subsystem WinExe so Windows never creates
    /// or flashes a console window, attaches <c>node.exe</c> to a KILL_ON_JOB_CLOSE Job Object so
    /// stopping the task never leaves orphaned Node processes, and captures logs to
    /// <c>%LOCALAPPDATA%\MediaHub\logs\daemon.log</c>.
    /// </summary>
    public static int RunHeadlessDaemon(string? serverDirOverride = null)
    {
        using var instanceMutex = new Mutex(initiallyOwned: true, name: SupervisorMutexName, out bool createdNew);
        if (!createdNew)
        {
            return 0;
        }

        string logDir = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "MediaHub",
            "logs");
        string logPath = Path.Combine(logDir, "daemon.log");

        using var logWriter = OpenDaemonLog(logDir, logPath);
        object logLock = new();

        void WriteLog(string line)
        {
            if (logWriter == null) return;
            lock (logLock)
            {
                try
                {
                    logWriter.WriteLine($"[{DateTimeOffset.Now:yyyy-MM-dd HH:mm:ss}] {line}");
                }
                catch { }
            }
        }

        using (var probe = new DaemonManager())
        {
            if (probe.IsHealthySync())
            {
                WriteLog("MediaHub daemon is already reachable on http://127.0.0.1:3100; exiting duplicate supervisor.");
                return 0;
            }
            // Port open but health slow: a running daemon busy with a scan, not a dead one.
            if (probe.IsPortAcceptingSync() && probe.WaitForHealthy(BusyDaemonWaitMs))
            {
                WriteLog("MediaHub daemon on http://127.0.0.1:3100 answered after a busy wait; exiting duplicate supervisor.");
                return 0;
            }
        }

        string? serverEntry = LocateServerEntry(serverDirOverride);
        string? nodeExe = LocateNodeExe();
        if (serverEntry == null)
        {
            WriteLog("ERROR: Could not locate MediaHub server/dist/index.js.");
            return 1;
        }
        if (nodeExe == null)
        {
            WriteLog("ERROR: Could not locate node.exe.");
            return 1;
        }

        string serverDir = Directory.GetParent(Path.GetDirectoryName(serverEntry)!)?.FullName
            ?? Path.GetDirectoryName(serverEntry)!;

        try
        {
            using var job = NativeMethods.ChildProcessJob.CreateKillOnClose();
            var psi = new ProcessStartInfo
            {
                FileName = nodeExe,
                WorkingDirectory = serverDir,
                UseShellExecute = false,
                CreateNoWindow = true,
                WindowStyle = ProcessWindowStyle.Hidden,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                StandardOutputEncoding = Encoding.UTF8,
                StandardErrorEncoding = Encoding.UTF8
            };
            psi.ArgumentList.Add(serverEntry);

            using var proc = new Process { StartInfo = psi };
            proc.OutputDataReceived += (_, e) =>
            {
                if (e.Data != null) WriteLog(e.Data);
            };
            proc.ErrorDataReceived += (_, e) =>
            {
                if (e.Data != null) WriteLog($"[stderr] {e.Data}");
            };

            if (!proc.Start())
            {
                WriteLog("ERROR: Failed to start node.exe process.");
                return 1;
            }

            job?.AssignProcess(proc);
            WriteLog($"Started hidden MediaHub daemon (pid={proc.Id}): {nodeExe} \"{serverEntry}\"");
            proc.BeginOutputReadLine();
            proc.BeginErrorReadLine();
            proc.WaitForExit();
            WriteLog($"MediaHub daemon exited with code {proc.ExitCode}.");
            return proc.ExitCode;
        }
        catch (Exception ex)
        {
            WriteLog($"ERROR: Failed running hidden MediaHub daemon: {ex.Message}");
            return 1;
        }
    }

    private static StreamWriter? OpenDaemonLog(string logDir, string logPath)
    {
        try
        {
            Directory.CreateDirectory(logDir);
            if (File.Exists(logPath))
            {
                var info = new FileInfo(logPath);
                if (info.Length > MaxLogBytes)
                {
                    string rotated = logPath + ".1";
                    try
                    {
                        File.Move(logPath, rotated, overwrite: true);
                    }
                    catch { }
                }
            }

            var fs = new FileStream(logPath, FileMode.Append, FileAccess.Write, FileShare.ReadWrite);
            return new StreamWriter(fs, new UTF8Encoding(encoderShouldEmitUTF8Identifier: false))
            {
                AutoFlush = true
            };
        }
        catch
        {
            return null;
        }
    }

    /// <summary>
    /// Ensures the local MediaHub Node.js daemon (127.0.0.1:3100) is reachable.
    /// First checks health; if down, attempts to start Scheduled Task "MediaHubDaemon",
    /// and if still down spawns bundled/repo server/dist/index.js via node.exe cleanly in the background.
    /// </summary>
    public void EnsureDaemonReady()
    {
        if (IsHealthySync()) return;
        if (WaitForBusyDaemon()) return;

        // 1. Try Windows Scheduled Task if the user ran setup-windows.ps1
        try
        {
            using var sch = Process.Start(new ProcessStartInfo
            {
                FileName = "schtasks.exe",
                Arguments = "/Run /TN \"MediaHubDaemon\"",
                UseShellExecute = false,
                CreateNoWindow = true,
                WindowStyle = ProcessWindowStyle.Hidden,
                RedirectStandardOutput = true,
                RedirectStandardError = true
            });
            sch?.WaitForExit(1500);
            if (WaitForHealthy(2500)) return;
        }
        catch
        {
            // No scheduled task registered — fall through to embedded node launch
        }
        // The task's supervisor may still be booting node (or node may be busy): wait rather than race it.
        if (WaitForBusyDaemon()) return;

        // 2. Spawn server/dist/index.js directly using node.exe (hidden)
        string? serverEntry = LocateServerEntry();
        string? nodeExe = LocateNodeExe();
        if (serverEntry == null || nodeExe == null) return;

        try
        {
            string? serverDir = Directory.GetParent(Path.GetDirectoryName(serverEntry)!)?.FullName;
            var psi = new ProcessStartInfo
            {
                FileName = nodeExe,
                WorkingDirectory = serverDir ?? Path.GetDirectoryName(serverEntry)!,
                UseShellExecute = false,
                CreateNoWindow = true,
                WindowStyle = ProcessWindowStyle.Hidden,
                RedirectStandardOutput = false,
                RedirectStandardError = false
            };
            psi.ArgumentList.Add(serverEntry);
            _ownedJob = NativeMethods.ChildProcessJob.CreateKillOnClose();
            _ownedServerProcess = Process.Start(psi);
            if (_ownedServerProcess != null)
            {
                _ownedJob?.AssignProcess(_ownedServerProcess);
            }
            WaitForHealthy(8000);
        }
        catch
        {
            // UI will show reconnect instructions if server cannot start
        }
    }

    private bool WaitForHealthy(int maxMs)
    {
        var sw = Stopwatch.StartNew();
        while (sw.ElapsedMilliseconds < maxMs)
        {
            if (IsHealthySync()) return true;
            Thread.Sleep(250);
        }
        return IsHealthySync();
    }

    private static string? LocateServerEntry(string? serverDirOverride = null)
    {
        if (!string.IsNullOrWhiteSpace(serverDirOverride))
        {
            string direct = Path.Combine(serverDirOverride, "dist", "index.js");
            if (File.Exists(direct)) return direct;
            if (File.Exists(serverDirOverride) && serverDirOverride.EndsWith(".js", StringComparison.OrdinalIgnoreCase))
            {
                return serverDirOverride;
            }
        }

        string? envDir = Environment.GetEnvironmentVariable("MEDIAHUB_SERVER_DIR");
        if (!string.IsNullOrWhiteSpace(envDir))
        {
            string p = Path.Combine(envDir, "dist", "index.js");
            if (File.Exists(p)) return p;
        }

        // Walk upward from AppContext.BaseDirectory checking both packaged (server/dist/index.js)
        // and repo checkout layouts
        string? cur = AppContext.BaseDirectory;
        for (int depth = 0; depth < 7 && !string.IsNullOrEmpty(cur); depth++)
        {
            string candidate = Path.Combine(cur, "server", "dist", "index.js");
            if (File.Exists(candidate)) return candidate;
            cur = Directory.GetParent(cur)?.FullName;
        }
        return null;
    }

    private static string? LocateNodeExe()
    {
        string? pathEnv = Environment.GetEnvironmentVariable("PATH");
        if (!string.IsNullOrWhiteSpace(pathEnv))
        {
            foreach (string dir in pathEnv.Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries))
            {
                try
                {
                    string candidate = Path.Combine(dir.Trim(), "node.exe");
                    if (File.Exists(candidate)) return candidate;
                }
                catch { }
            }
        }

        string[] fallbacks =
        {
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs", "node.exe"),
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", "nodejs", "node.exe"),
        };
        foreach (string f in fallbacks)
        {
            if (File.Exists(f)) return f;
        }
        return null;
    }

    public void Dispose()
    {
        try
        {
            if (_ownedServerProcess != null && !_ownedServerProcess.HasExited)
            {
                _ownedServerProcess.Kill(entireProcessTree: true);
                _ownedServerProcess.WaitForExit(1500);
            }
        }
        catch { }
        finally
        {
            _ownedServerProcess?.Dispose();
            _ownedServerProcess = null;
            _ownedJob?.Dispose();
            _ownedJob = null;
            _http.Dispose();
        }
    }
}
