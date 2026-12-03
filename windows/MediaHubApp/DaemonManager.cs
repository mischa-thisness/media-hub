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
    // Written next to MediaHub.exe by build-windows.ps1 / setup-windows.ps1: the absolute node.exe chosen at install time.
    internal const string NodePathFileName = "node-path.txt";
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
    /// Runs at every logon, so it only trusts absolute paths it was given (<c>--server-dir</c>, <c>--node</c>), the
    /// node.exe recorded at install time and the install directory itself: never PATH, MEDIAHUB_SERVER_DIR or a
    /// walk through parent directories, any of which a planted file could hijack (SEC-18).
    /// </summary>
    public static int RunHeadlessDaemon(string? serverDirOverride = null, string? nodeOverride = null)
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

        string? serverEntry = LocateServerEntry(serverDirOverride, daemonMode: true);
        string? nodeExe = LocateNodeExe(nodeOverride, daemonMode: true);
        if (serverEntry == null)
        {
            WriteLog("ERROR: Could not locate MediaHub server/dist/index.js. --server-dir must be an absolute path to the " +
                "server folder (or MediaHub.exe must sit next to server/dist/index.js); re-run scripts/setup-windows.ps1 -RegisterDaemon.");
            return 1;
        }
        if (nodeExe == null)
        {
            WriteLog($"ERROR: Could not locate node.exe. The daemon does not search PATH: pass --node with an absolute path, or " +
                $"re-run scripts/build-windows.ps1 or scripts/setup-windows.ps1 -RegisterDaemon to record it in {NodePathFileName}.");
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
        string? serverEntry = LocateServerEntry(null, daemonMode: false);
        string? nodeExe = LocateNodeExe(null, daemonMode: false);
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

    private static string? LocateServerEntry(string? serverDirOverride, bool daemonMode)
    {
        if (!string.IsNullOrWhiteSpace(serverDirOverride))
        {
            // Only an absolute path: a relative one would resolve against whatever the working directory is.
            if (!Path.IsPathFullyQualified(serverDirOverride)) return null;
            string direct = Path.Combine(serverDirOverride, "dist", "index.js");
            if (File.Exists(direct)) return direct;
            if (File.Exists(serverDirOverride) && serverDirOverride.EndsWith(".js", StringComparison.OrdinalIgnoreCase))
            {
                return serverDirOverride;
            }
            return null;
        }

        // The packaged layout that build-windows.ps1 installs: <install dir>\server\dist\index.js.
        string packaged = Path.Combine(AppContext.BaseDirectory, "server", "dist", "index.js");
        if (File.Exists(packaged)) return packaged;

#if DEBUG
        // Developer conveniences for running the shell from a repo checkout. Release builds skip them because an
        // environment variable or a server\dist\index.js planted in any parent folder would pick the code that runs.
        if (!daemonMode)
        {
            string? envDir = Environment.GetEnvironmentVariable("MEDIAHUB_SERVER_DIR");
            if (!string.IsNullOrWhiteSpace(envDir) && Path.IsPathFullyQualified(envDir))
            {
                string p = Path.Combine(envDir, "dist", "index.js");
                if (File.Exists(p)) return p;
            }

            string? cur = Directory.GetParent(AppContext.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar))?.FullName;
            for (int depth = 0; depth < 7 && !string.IsNullOrEmpty(cur); depth++)
            {
                string candidate = Path.Combine(cur, "server", "dist", "index.js");
                if (File.Exists(candidate)) return candidate;
                cur = Directory.GetParent(cur)?.FullName;
            }
        }
#endif
        return null;
    }

    /// <summary>An absolute path to an existing file named node.exe, or null.</summary>
    private static string? ValidNodePath(string? candidate)
    {
        if (string.IsNullOrWhiteSpace(candidate)) return null;
        string path = candidate.Trim().Trim('"');
        try
        {
            if (!Path.IsPathFullyQualified(path)) return null;
            if (!string.Equals(Path.GetFileName(path), "node.exe", StringComparison.OrdinalIgnoreCase)) return null;
            return File.Exists(path) ? Path.GetFullPath(path) : null;
        }
        catch
        {
            return null;
        }
    }

    /// <summary>The node.exe recorded next to MediaHub.exe at install time (first line of node-path.txt).</summary>
    private static string? RecordedNodePath()
    {
        try
        {
            string file = Path.Combine(AppContext.BaseDirectory, NodePathFileName);
            if (!File.Exists(file)) return null;
            using var reader = new StreamReader(file);
            return ValidNodePath(reader.ReadLine());
        }
        catch
        {
            return null;
        }
    }

    private static string? LocateNodeExe(string? nodeOverride, bool daemonMode)
    {
        // 1. An explicit --node path (the MediaHubDaemon task passes the node.exe chosen at registration).
        if (!string.IsNullOrWhiteSpace(nodeOverride)) return ValidNodePath(nodeOverride);

        // 2. The node.exe recorded by build-windows.ps1 / setup-windows.ps1.
        string? recorded = RecordedNodePath();
        if (recorded != null) return recorded;

        // 3. The standard installer locations (Program Files needs admin rights to write).
        string[] fallbacks =
        {
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs", "node.exe"),
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", "nodejs", "node.exe"),
        };
        foreach (string f in fallbacks)
        {
            if (File.Exists(f)) return f;
        }

        // 4. PATH, only when the user opened the app themselves. The logon supervisor never searches PATH, so a
        // node.exe dropped into a user-writable PATH entry cannot get itself started at every logon (SEC-18).
        if (daemonMode) return null;
        string? pathEnv = Environment.GetEnvironmentVariable("PATH");
        if (!string.IsNullOrWhiteSpace(pathEnv))
        {
            foreach (string dir in pathEnv.Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries))
            {
                try
                {
                    string trimmed = dir.Trim();
                    if (!Path.IsPathFullyQualified(trimmed)) continue;
                    string candidate = Path.Combine(trimmed, "node.exe");
                    if (File.Exists(candidate)) return candidate;
                }
                catch { }
            }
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
