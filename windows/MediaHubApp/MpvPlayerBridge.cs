using System.Diagnostics;
using System.IO.Pipes;
using System.Net.Http;
using System.Text;
using System.Text.Json;

namespace MediaHubApp;

internal sealed class MpvPlayerBridge
{
    private readonly HttpClient _http;
    private readonly string _apiBase;
    private readonly string _allowedHost;

    public MpvPlayerBridge(string apiBase = "http://127.0.0.1:3100", string allowedHost = "localhost")
    {
        _apiBase = apiBase.TrimEnd('/');
        _allowedHost = string.IsNullOrWhiteSpace(allowedHost) ? "localhost" : allowedHost.Trim().ToLowerInvariant();
        _http = new HttpClient { Timeout = TimeSpan.FromSeconds(4) };
    }

    public sealed record PlayerCandidate(string Name, string ExecutablePath, bool IsMpv, bool IsMpvNet);

    public sealed record PlayRequest(
        string ItemId,
        List<string> Files,
        List<string> Subtitles,
        string Title,
        int ResumeSec);

    private bool IsAllowedHubHost(string host)
    {
        string h = host.ToLowerInvariant();
        return h == "127.0.0.1" || h == "localhost" || h == _allowedHost;
    }

    private bool IsAllowedLocalStreamUrl(string target)
    {
        if (!Uri.TryCreate(target, UriKind.Absolute, out var uri)) return false;
        if (uri.Scheme != Uri.UriSchemeHttp && uri.Scheme != Uri.UriSchemeHttps) return false;
        if (!IsAllowedHubHost(uri.Host)) return false;
        return uri.AbsolutePath.StartsWith("/api/hub/peer/stream/", StringComparison.OrdinalIgnoreCase)
            || uri.AbsolutePath.StartsWith("/api/hub/file/", StringComparison.OrdinalIgnoreCase);
    }

    private bool IsValidTarget(string target)
    {
        if (string.IsNullOrWhiteSpace(target)) return false;
        return IsAllowedLocalStreamUrl(target) || File.Exists(target);
    }

    public static PlayerCandidate? DiscoverPlayer()
    {
        string? envPath = Environment.GetEnvironmentVariable("MEDIAHUB_PLAYER_PATH");
        if (!string.IsNullOrWhiteSpace(envPath) && File.Exists(envPath))
        {
            string lower = Path.GetFileName(envPath).ToLowerInvariant();
            bool isMpvNet = lower.Contains("mpvnet");
            bool isMpv = isMpvNet || lower == "mpv.exe" || lower.StartsWith("mpv");
            return new PlayerCandidate(Path.GetFileNameWithoutExtension(envPath), envPath, isMpv, isMpvNet);
        }

        string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        string programFiles = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
        string programFilesX86 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);
        string userProfile = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);

        var candidates = new (string Name, string[] Paths, bool IsMpv, bool IsMpvNet)[]
        {
            ("mpv.net", new[]
            {
                Path.Combine(localAppData, "Programs", "mpv.net", "mpvnet.exe"),
                Path.Combine(programFiles, "mpv.net", "mpvnet.exe"),
                Path.Combine(userProfile, "scoop", "shims", "mpvnet.exe"),
                FindInPath("mpvnet.exe") ?? ""
            }, true, true),
            ("mpv", new[]
            {
                Path.Combine(localAppData, "Programs", "mpv", "mpv.exe"),
                Path.Combine(programFiles, "mpv", "mpv.exe"),
                Path.Combine(userProfile, "scoop", "shims", "mpv.exe"),
                @"C:\ProgramData\chocolatey\bin\mpv.exe",
                FindInPath("mpv.exe") ?? ""
            }, true, false),
            ("VLC", new[]
            {
                Path.Combine(programFiles, "VideoLAN", "VLC", "vlc.exe"),
                Path.Combine(programFilesX86, "VideoLAN", "VLC", "vlc.exe"),
                FindInPath("vlc.exe") ?? ""
            }, false, false),
            ("MPC-HC", new[]
            {
                Path.Combine(programFiles, "MPC-HC", "mpc-hc64.exe"),
                Path.Combine(programFiles, "MPC-BE x64", "mpc-be64.exe"),
                Path.Combine(programFilesX86, "MPC-HC", "mpc-hc.exe"),
            }, false, false),
        };

        foreach (var cand in candidates)
        {
            foreach (string p in cand.Paths)
            {
                if (!string.IsNullOrWhiteSpace(p) && File.Exists(p))
                {
                    return new PlayerCandidate(cand.Name, p, cand.IsMpv, cand.IsMpvNet);
                }
            }
        }
        return null;
    }

    private static string? FindInPath(string exeName)
    {
        string? pathEnv = Environment.GetEnvironmentVariable("PATH");
        if (string.IsNullOrWhiteSpace(pathEnv)) return null;
        foreach (string dir in pathEnv.Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries))
        {
            try
            {
                string full = Path.Combine(dir.Trim(), exeName);
                if (File.Exists(full)) return full;
            }
            catch
            {
                // Ignore invalid PATH entries
            }
        }
        return null;
    }

    /// <summary>
    /// Launches the requested media file(s) in mpv.net / mpv (with Windows Named Pipe two-way progress sync),
    /// or VLC / MPC-HC / Windows default shell association as fallback.
    /// </summary>
    public void Play(PlayRequest req, Action<string> notifyToast, Action notifyProgressUpdated)
    {
        if (req.Files.Count == 0 || !IsValidTarget(req.Files[0]))
        {
            notifyToast("Media file not found on disk or stream unreachable — try rescanning Library.");
            return;
        }

        var player = DiscoverPlayer();
        if (player == null)
        {
            // Fallback to default Windows media player association
            try
            {
                Process.Start(new ProcessStartInfo(req.Files[0]) { UseShellExecute = true });
            }
            catch (Exception ex)
            {
                notifyToast($"Could not open media file: {ex.Message}");
            }
            return;
        }

        if (!player.IsMpv)
        {
            // Launch VLC / MPC-HC directly without mpv IPC
            try
            {
                var psi = new ProcessStartInfo
                {
                    FileName = player.ExecutablePath,
                    UseShellExecute = false
                };
                if (player.Name == "VLC" && req.ResumeSec > 5)
                {
                    psi.ArgumentList.Add($"--start-time={req.ResumeSec}");
                }
                foreach (string f in req.Files) psi.ArgumentList.Add(f);
                Process.Start(psi);
            }
            catch (Exception ex)
            {
                notifyToast($"Failed to launch {player.Name}: {ex.Message}");
            }
            return;
        }

        // Launch mpv / mpv.net with a dedicated Windows Named Pipe for live two-way playback progress sync!
        string safeId = new string((string.IsNullOrEmpty(req.ItemId) ? "media" : req.ItemId)
            .Where(c => char.IsLetterOrDigit(c) || c == '_' || c == '-')
            .ToArray());
        if (string.IsNullOrEmpty(safeId)) safeId = "media";
        string pipeName = $"mediahub-mpv-{safeId}-{DateTimeOffset.UtcNow.ToUnixTimeSeconds()}-{Environment.ProcessId}";
        string fullPipePath = $@"\\.\pipe\{pipeName}";

        var mpvPsi = new ProcessStartInfo
        {
            FileName = player.ExecutablePath,
            UseShellExecute = false,
            CreateNoWindow = !player.IsMpvNet
        };

        if (!player.IsMpvNet)
        {
            mpvPsi.ArgumentList.Add("--no-terminal");
        }
        mpvPsi.ArgumentList.Add($"--input-ipc-server={fullPipePath}");
        mpvPsi.ArgumentList.Add($"--force-media-title={req.Title}");
        if (req.ResumeSec > 5)
        {
            mpvPsi.ArgumentList.Add($"--start={req.ResumeSec}");
        }
        foreach (string sub in req.Subtitles)
        {
            if (string.IsNullOrWhiteSpace(sub)) continue;
            if (File.Exists(sub) || (Uri.TryCreate(sub, UriKind.Absolute, out var su) && (su.Scheme == Uri.UriSchemeHttp || su.Scheme == Uri.UriSchemeHttps) && IsAllowedHubHost(su.Host)))
            {
                mpvPsi.ArgumentList.Add($"--sub-file={sub}");
            }
        }
        mpvPsi.ArgumentList.Add("--");
        foreach (string f in req.Files)
        {
            mpvPsi.ArgumentList.Add(f);
        }

        Process? proc;
        try
        {
            proc = Process.Start(mpvPsi);
        }
        catch (Exception ex)
        {
            notifyToast($"Failed to launch {player.Name}: {ex.Message}");
            return;
        }

        if (proc == null || string.IsNullOrEmpty(req.ItemId)) return;

        _ = Task.Run(async () =>
        {
            using (proc)
            {
                double lastPos = req.ResumeSec;
                double lastDur = 0;
                bool reachedEof = false;
                bool connectedOnce = false;
                int consecutiveMisses = 0;

                // Wait up to ~9s for mpv to spin up the named pipe
                for (int i = 0; i < 25; i++)
                {
                    if (proc.HasExited) break;
                    double? probe = await QueryMpvNumberAsync(pipeName, "time-pos");
                    if (probe.HasValue)
                    {
                        connectedOnce = true;
                        lastPos = probe.Value;
                        double? dur = await QueryMpvNumberAsync(pipeName, "duration");
                        if (dur.HasValue && dur.Value > 0) lastDur = dur.Value;
                        await PostProgressAsync(req.ItemId, lastPos, lastDur, null, fullPipePath);
                        break;
                    }
                    await Task.Delay(350);
                }

                // Poll every 3 seconds while player is open
                while (!proc.HasExited)
                {
                    await Task.Delay(3000);
                    if (proc.HasExited) break;

                    double? pos = await QueryMpvNumberAsync(pipeName, "time-pos");
                    if (pos.HasValue)
                    {
                        connectedOnce = true;
                        consecutiveMisses = 0;
                        lastPos = pos.Value;
                        double? dur = await QueryMpvNumberAsync(pipeName, "duration");
                        if (dur.HasValue && dur.Value > 0) lastDur = dur.Value;
                        bool? eof = await QueryMpvBoolAsync(pipeName, "eof-reached");
                        if (eof == true) reachedEof = true;
                        bool doneNow = reachedEof || IsNearCompletion(lastPos, lastDur);
                        await PostProgressAsync(req.ItemId, lastPos, lastDur, doneNow ? true : null, fullPipePath);
                    }
                    else
                    {
                        bool? eof = await QueryMpvBoolAsync(pipeName, "eof-reached");
                        if (eof == true) reachedEof = true;
                        consecutiveMisses++;
                        // Tolerate transient seek/buffer/event hiccups while the player process is still running.
                        if (connectedOnce && consecutiveMisses >= 10) break;
                        if (!connectedOnce && consecutiveMisses >= 8) break;
                    }
                }

                if (connectedOnce && (lastPos > 2 || reachedEof))
                {
                    bool finalCompleted = reachedEof || IsNearCompletion(lastPos, lastDur);
                    double finalPos = finalCompleted && lastDur > 0 ? Math.Max(lastPos, lastDur) : lastPos;
                    await PostProgressAsync(req.ItemId, finalPos, lastDur, finalCompleted ? true : null, fullPipePath);
                    notifyProgressUpdated();
                }
            }
        });
    }

    private static bool IsNearCompletion(double pos, double dur)
    {
        if (dur <= 60) return false;
        if (pos / dur >= 0.88) return true;
        if (dur >= 1200 && (dur - pos) <= 180) return true;
        return false;
    }

    private static async Task<double?> QueryMpvNumberAsync(string pipeName, string property)
    {
        try
        {
            using var cts = new CancellationTokenSource(TimeSpan.FromMilliseconds(1200));
            using var pipe = new NamedPipeClientStream(".", pipeName, PipeDirection.InOut, PipeOptions.Asynchronous);
            await pipe.ConnectAsync(800, cts.Token);

            int reqId = Random.Shared.Next(1000, 999999);
            string cmd = $"{{\"command\":[\"get_property\",\"{property}\"],\"request_id\":{reqId}}}\n";
            byte[] cmdBytes = Encoding.UTF8.GetBytes(cmd);
            await pipe.WriteAsync(cmdBytes, cts.Token);
            await pipe.FlushAsync(cts.Token);

            using var reader = new StreamReader(pipe, Encoding.UTF8, detectEncodingFromByteOrderMarks: false, bufferSize: 1024, leaveOpen: true);
            for (int i = 0; i < 16; i++)
            {
                string? line = await reader.ReadLineAsync(cts.Token);
                if (line == null) break;
                if (string.IsNullOrWhiteSpace(line)) continue;
                try
                {
                    using var doc = JsonDocument.Parse(line);
                    if (doc.RootElement.TryGetProperty("event", out _) &&
                        !doc.RootElement.TryGetProperty("request_id", out _))
                    {
                        continue;
                    }
                    if (doc.RootElement.TryGetProperty("request_id", out var ridProp) &&
                        ridProp.ValueKind == JsonValueKind.Number &&
                        ridProp.TryGetInt32(out int rid) &&
                        rid != reqId)
                    {
                        continue;
                    }
                    if (doc.RootElement.TryGetProperty("data", out var dataProp) &&
                        dataProp.ValueKind == JsonValueKind.Number &&
                        dataProp.TryGetDouble(out double val))
                    {
                        return val;
                    }
                    // If mpv replied with error for this command (not an async event), stop waiting
                    if (doc.RootElement.TryGetProperty("error", out var errProp) &&
                        errProp.GetString() != "success")
                    {
                        return null;
                    }
                }
                catch
                {
                    // Skip malformed or unrelated event lines
                }
            }
        }
        catch
        {
            // Pipe closed, busy, or timed out
        }
        return null;
    }

    private static async Task<bool?> QueryMpvBoolAsync(string pipeName, string property)
    {
        try
        {
            using var cts = new CancellationTokenSource(TimeSpan.FromMilliseconds(900));
            using var pipe = new NamedPipeClientStream(".", pipeName, PipeDirection.InOut, PipeOptions.Asynchronous);
            await pipe.ConnectAsync(650, cts.Token);

            int reqId = Random.Shared.Next(1000, 999999);
            string cmd = $"{{\"command\":[\"get_property\",\"{property}\"],\"request_id\":{reqId}}}\n";
            byte[] cmdBytes = Encoding.UTF8.GetBytes(cmd);
            await pipe.WriteAsync(cmdBytes, cts.Token);
            await pipe.FlushAsync(cts.Token);

            using var reader = new StreamReader(pipe, Encoding.UTF8, detectEncodingFromByteOrderMarks: false, bufferSize: 1024, leaveOpen: true);
            for (int i = 0; i < 12; i++)
            {
                string? line = await reader.ReadLineAsync(cts.Token);
                if (line == null) break;
                if (string.IsNullOrWhiteSpace(line)) continue;
                try
                {
                    using var doc = JsonDocument.Parse(line);
                    if (doc.RootElement.TryGetProperty("event", out _) &&
                        !doc.RootElement.TryGetProperty("request_id", out _))
                    {
                        continue;
                    }
                    if (doc.RootElement.TryGetProperty("request_id", out var ridProp) &&
                        ridProp.ValueKind == JsonValueKind.Number &&
                        ridProp.TryGetInt32(out int rid) &&
                        rid != reqId)
                    {
                        continue;
                    }
                    if (doc.RootElement.TryGetProperty("data", out var dataProp) &&
                        (dataProp.ValueKind == JsonValueKind.True || dataProp.ValueKind == JsonValueKind.False))
                    {
                        return dataProp.GetBoolean();
                    }
                    if (doc.RootElement.TryGetProperty("error", out var errProp) &&
                        errProp.GetString() != "success")
                    {
                        return null;
                    }
                }
                catch
                {
                    // Skip malformed or unrelated event lines
                }
            }
        }
        catch
        {
            // Pipe closed, busy, or timed out
        }
        return null;
    }

    private async Task PostProgressAsync(string itemId, double pos, double dur, bool? completed, string ipcPath)
    {
        try
        {
            var payload = new Dictionary<string, object>
            {
                ["itemId"] = itemId,
                ["positionSec"] = (int)pos,
                ["durationSec"] = (int)dur,
                ["source"] = "mpv",
                ["ipcPath"] = ipcPath
            };
            if (completed.HasValue) payload["completed"] = completed.Value;
            string body = JsonSerializer.Serialize(payload);
            using var req = new HttpRequestMessage(HttpMethod.Post, $"{_apiBase}/api/hub/library/progress")
            {
                Content = new StringContent(body, Encoding.UTF8, "application/json")
            };
            using var resp = await _http.SendAsync(req);
        }
        catch
        {
            // Ignore transient network errors during playback sync
        }
    }
}
