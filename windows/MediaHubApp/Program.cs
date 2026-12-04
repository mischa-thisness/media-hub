namespace MediaHubApp;

internal static class Program
{
    [STAThread]
    private static int Main(string[] args)
    {
        bool daemonMode = false;
        string? serverDir = null;

        for (int i = 0; i < args.Length; i++)
        {
            if (string.Equals(args[i], "--daemon", StringComparison.OrdinalIgnoreCase))
            {
                daemonMode = true;
            }
            else if (string.Equals(args[i], "--server-dir", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length)
            {
                serverDir = args[++i];
            }
            else if (args[i].StartsWith("--server-dir=", StringComparison.OrdinalIgnoreCase))
            {
                serverDir = args[i]["--server-dir=".Length..];
            }
        }

        if (daemonMode)
        {
            return DaemonManager.RunHeadlessDaemon(serverDir);
        }

        Application.SetHighDpiMode(HighDpiMode.PerMonitorV2);
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);

        var (hubOrigin, isRemote, remoteLabel) = ResolveHubTarget();
        using var daemon = new DaemonManager(hubOrigin);
        if (!isRemote)
        {
            daemon.EnsureDaemonReady();
        }

        Application.Run(new MainForm(daemon, hubOrigin, isRemote, remoteLabel));
        return 0;
    }

    private static bool IsLoopbackUrl(string raw)
    {
        if (!Uri.TryCreate(raw, UriKind.Absolute, out var u)) return true;
        string h = u.Host.ToLowerInvariant();
        return h is "localhost" or "127.0.0.1" or "::1";
    }

    private static bool ProbeHealth(string baseUrl, int timeoutMs)
    {
        try
        {
            using var http = new System.Net.Http.HttpClient { Timeout = TimeSpan.FromMilliseconds(timeoutMs) };
            using var resp = http.GetAsync($"{baseUrl.TrimEnd('/')}/api/hub/health").GetAwaiter().GetResult();
            return resp.IsSuccessStatusCode;
        }
        catch
        {
            return false;
        }
    }

    private static (string Origin, bool IsRemote, string Label) ResolveHubTarget()
    {
        string? envUrl = Environment.GetEnvironmentVariable("MEDIAHUB_URL");
        if (!string.IsNullOrWhiteSpace(envUrl))
        {
            string clean = envUrl.Trim().TrimEnd('/');
            return (clean, !IsLoopbackUrl(clean), "Remote Hub");
        }

        try
        {
            string cfgPath = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
                ".config", "media-hub", "mode.json");
            if (File.Exists(cfgPath))
            {
                using var doc = System.Text.Json.JsonDocument.Parse(File.ReadAllText(cfgPath));
                var root = doc.RootElement;
                string mode = root.TryGetProperty("mode", out var mEl) ? (mEl.GetString() ?? "local").Trim().ToLowerInvariant() : "local";
                if (mode is "zima" or "remote")
                {
                    string lanUrl = (root.TryGetProperty("remoteLanUrl", out var rlEl) ? rlEl.GetString() : null)
                        ?? (root.TryGetProperty("zimaLanUrl", out var lEl) ? lEl.GetString() : null)
                        ?? "";
                    string tsUrl = (root.TryGetProperty("remoteTailscaleUrl", out var rtEl) ? rtEl.GetString() : null)
                        ?? (root.TryGetProperty("zimaTailscaleUrl", out var tEl) ? tEl.GetString() : null)
                        ?? "";
                    string label = (root.TryGetProperty("label", out var lbEl) ? lbEl.GetString() : null) ?? "Remote Hub";
                    lanUrl = lanUrl.Trim().TrimEnd('/');
                    tsUrl = tsUrl.Trim().TrimEnd('/');
                    if (string.IsNullOrEmpty(lanUrl) && string.IsNullOrEmpty(tsUrl))
                    {
                        return ("http://localhost:3100", false, "");
                    }
                    if (!string.IsNullOrEmpty(lanUrl) && ProbeHealth(lanUrl, 1200)) return (lanUrl, true, label);
                    if (!string.IsNullOrEmpty(tsUrl) && ProbeHealth(tsUrl, 2500)) return (tsUrl, true, label);
                    return (!string.IsNullOrEmpty(lanUrl) ? lanUrl : tsUrl, true, label);
                }
            }
        }
        catch
        {
            // Fall back to local mode on malformed config
        }
        return ("http://localhost:3100", false, "");
    }
}
