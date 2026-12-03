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

    public MpvPlayerBridge(string? apiBase = null)
    {
        _apiBase = (apiBase ?? HubConfig.ApiBase).TrimEnd('/');
        _http = new HttpClient { Timeout = TimeSpan.FromSeconds(4) };
    }

    public sealed record PlayerCandidate(string Name, string ExecutablePath, bool IsMpv, bool IsMpvNet);

    public sealed record PlayRequest(
        string ItemId,
        List<string> Files,
        List<string> Subtitles,
        string Title,
        int ResumeSec,
        int ResumePart = 0);

    private static bool IsAllowedLocalStreamUrl(string target)
    {
        if (!Uri.TryCreate(target, UriKind.Absolute, out var uri)) return false;
        if (uri.Scheme != Uri.UriSchemeHttp) return false;
        string host = uri.Host.ToLowerInvariant();
        if (host != "127.0.0.1" && host != "localhost") return false;
        return uri.AbsolutePath.StartsWith("/api/hub/peer/stream/", StringComparison.OrdinalIgnoreCase)
            || uri.AbsolutePath.StartsWith("/api/hub/file/", StringComparison.OrdinalIgnoreCase);
    }

    /// <summary>
    /// A hub stream URL or an existing file on a local drive (SEC-9). Every entry is checked, not only the first,
    /// and the drive-path rule refuses UNC paths before File.Exists can reach the network, as well as anything a
    /// player could parse as an option (an entry starting with '-' or '/').
    /// </summary>
    private static bool IsValidTarget(string target)
    {
        if (string.IsNullOrWhiteSpace(target)) return false;
        return IsAllowedLocalStreamUrl(target) || LocalPathPolicy.IsExistingLocalFile(target);
    }

    // Only these local files are handed to the Windows shell association when no player is installed. Anything else
    // (.exe, .bat, .lnk, an installer in Game Downloads) would run as a program, bypassing GameLauncher's Media\Games
    // confinement and approval prompt (SEC-9).
    private static readonly HashSet<string> ShellOpenMediaExtensions = new(StringComparer.OrdinalIgnoreCase)
    {
        ".mkv", ".mp4", ".m4v", ".mov", ".avi", ".webm", ".wmv", ".mpg", ".mpeg", ".m2ts",
        ".mp3", ".flac", ".m4a", ".aac", ".opus", ".ogg", ".wav",
    };

    private static bool IsSafeForShellOpen(string target) =>
        IsAllowedLocalStreamUrl(target) || ShellOpenMediaExtensions.Contains(Path.GetExtension(target));

    private static bool IsValidSubtitle(string sub)
    {
        if (string.IsNullOrWhiteSpace(sub)) return false;
        if (LocalPathPolicy.IsExistingLocalFile(sub)) return true;
        return Uri.TryCreate(sub, UriKind.Absolute, out var su)
            && su.Scheme == Uri.UriSchemeHttp
            && (su.Host == "127.0.0.1" || su.Host == "localhost")
            && su.AbsolutePath.StartsWith("/api/hub/", StringComparison.OrdinalIgnoreCase);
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
        if (req.Files.Count == 0 || !req.Files.All(IsValidTarget))
        {
            notifyToast("Media file not found on disk or stream unreachable — try rescanning Library.");
            return;
        }

        var player = DiscoverPlayer();
        if (player == null)
        {
            // Fallback to default Windows media player association, for media files and hub streams only.
            if (!IsSafeForShellOpen(req.Files[0]))
            {
                notifyToast("No media player found, and only media files are opened with their default app.");
                return;
            }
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
                if (player.Name == "VLC" && req.ResumeSec > 5 && req.ResumePart == 0)
                {
                    psi.ArgumentList.Add($"--start-time={req.ResumeSec}");
                }
                // End of options for VLC; MPC-HC has no such marker, and validated entries never look like options.
                if (player.Name == "VLC") psi.ArgumentList.Add("--");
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
        // COR-12: several files are the parts of one audiobook. mpv applies --start to every playlist entry, so a
        // multi-file resume starts at the right part and seeks once over IPC when that part has loaded.
        bool multiPart = req.Files.Count > 1;
        int startPart = multiPart && req.ResumePart > 0 && req.ResumePart < req.Files.Count ? req.ResumePart : 0;
        if (multiPart)
        {
            if (startPart > 0) mpvPsi.ArgumentList.Add($"--playlist-start={startPart}");
        }
        else if (req.ResumeSec > 5)
        {
            mpvPsi.ArgumentList.Add($"--start={req.ResumeSec}");
        }
        foreach (string sub in req.Subtitles)
        {
            if (IsValidSubtitle(sub))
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
            using (var ipc = new MpvIpcConnection(pipeName))
            {
                double lastPos = req.ResumeSec;
                double lastDur = 0;
                int? lastPart = multiPart ? startPart : null;
                bool lastPartIsFinal = !multiPart || startPart == req.Files.Count - 1;
                bool pendingSeek = multiPart && req.ResumeSec > 5;
                bool reachedEof = false;
                bool connectedOnce = false;
                int consecutiveMisses = 0;
                bool wasPaused = false;
                bool completedPosted = false;
                double postedPos = -1;
                var sincePost = Stopwatch.StartNew();

                // Wait up to ~9s for mpv to spin up the named pipe
                for (int i = 0; i < 25; i++)
                {
                    if (proc.HasExited) break;
                    double? probe = await ipc.GetNumberAsync("time-pos");
                    if (probe.HasValue)
                    {
                        connectedOnce = true;
                        if (pendingSeek)
                        {
                            pendingSeek = false;
                            await ipc.CommandAsync("seek", req.ResumeSec, "absolute");
                            await Task.Delay(250);
                            probe = await ipc.GetNumberAsync("time-pos") ?? req.ResumeSec;
                        }
                        lastPos = probe.Value;
                        double? dur = await ipc.GetNumberAsync("duration");
                        if (dur.HasValue && dur.Value > 0) lastDur = dur.Value;
                        if (multiPart) (lastPart, lastPartIsFinal) = await ReadPartAsync(ipc, lastPart, lastPartIsFinal);
                        await PostProgressAsync(req.ItemId, lastPos, lastDur, null, fullPipePath, null, lastPart);
                        postedPos = lastPos;
                        sincePost.Restart();
                        break;
                    }
                    await Task.Delay(350);
                }

                // Read mpv every 3 seconds over one IPC connection, but only post to the hub on pause, seek,
                // completion, stop, or every ProgressPostInterval while the position moves (the hub fans posts
                // out to peers).
                while (!proc.HasExited)
                {
                    await Task.Delay(3000);
                    if (proc.HasExited) break;

                    double? pos = await ipc.GetNumberAsync("time-pos");
                    if (pos.HasValue)
                    {
                        connectedOnce = true;
                        consecutiveMisses = 0;
                        double prevPos = lastPos;
                        int? prevPart = lastPart;
                        lastPos = pos.Value;
                        double? dur = await ipc.GetNumberAsync("duration");
                        if (dur.HasValue && dur.Value > 0) lastDur = dur.Value;
                        if (multiPart) (lastPart, lastPartIsFinal) = await ReadPartAsync(ipc, lastPart, lastPartIsFinal);
                        bool? eof = await ipc.GetBoolAsync("eof-reached");
                        // The end of one part of an audiobook is not the end of the book: only the last part counts.
                        if (eof == true && lastPartIsFinal) reachedEof = true;
                        bool doneNow = lastPartIsFinal && (reachedEof || IsNearCompletion(lastPos, lastDur));
                        bool paused = await ipc.GetBoolAsync("pause") == true;

                        string? evt = null;
                        if (paused && !wasPaused) evt = "pause";
                        else if (lastPart != prevPart || lastPos < prevPos - 1 || lastPos > prevPos + SeekJumpSec) evt = "seek";
                        wasPaused = paused;

                        bool due = !paused && Math.Abs(lastPos - postedPos) >= 1 && sincePost.Elapsed >= ProgressPostInterval;
                        bool newlyCompleted = doneNow && !completedPosted;
                        if (evt != null || due || newlyCompleted)
                        {
                            await PostProgressAsync(req.ItemId, lastPos, lastDur, doneNow ? true : null, fullPipePath, evt, lastPart);
                            if (doneNow) completedPosted = true;
                            postedPos = lastPos;
                            sincePost.Restart();
                        }
                    }
                    else
                    {
                        bool? eof = await ipc.GetBoolAsync("eof-reached");
                        if (eof == true && lastPartIsFinal) reachedEof = true;
                        consecutiveMisses++;
                        // Tolerate transient seek/buffer/event hiccups while the player process is still running.
                        if (connectedOnce && consecutiveMisses >= 10) break;
                        if (!connectedOnce && consecutiveMisses >= 8) break;
                    }
                }

                if (connectedOnce && (lastPos > 2 || reachedEof))
                {
                    bool finalCompleted = lastPartIsFinal && (reachedEof || IsNearCompletion(lastPos, lastDur));
                    double finalPos = finalCompleted && lastDur > 0 ? Math.Max(lastPos, lastDur) : lastPos;
                    await PostProgressAsync(req.ItemId, finalPos, lastDur, finalCompleted ? true : null, fullPipePath, "stop", lastPart);
                    notifyProgressUpdated();
                }
            }
        });
    }

    /// <summary>Current playlist entry (audiobook part) and whether it is the last one; keeps the last known values on a miss.</summary>
    private static async Task<(int? Part, bool IsFinal)> ReadPartAsync(MpvIpcConnection ipc, int? lastPart, bool lastIsFinal)
    {
        double? pos = await ipc.GetNumberAsync("playlist-pos");
        double? count = await ipc.GetNumberAsync("playlist-count");
        if (!pos.HasValue || !count.HasValue || pos.Value < 0 || count.Value < 1) return (lastPart, lastIsFinal);
        int part = (int)pos.Value;
        return (part, part >= (int)count.Value - 1);
    }

    private static bool IsNearCompletion(double pos, double dur)
    {
        if (dur <= 60) return false;
        if (pos / dur >= 0.88) return true;
        if (dur >= 1200 && (dur - pos) <= 180) return true;
        return false;
    }

    private static readonly TimeSpan ProgressPostInterval = TimeSpan.FromSeconds(15);
    // Normal playback moves at most ~3 s per poll (6 s at 2x speed); a larger jump is a seek.
    private const double SeekJumpSec = 10;

    /// <summary>
    /// One persistent JSON IPC connection to mpv's named pipe. Replies are matched by request_id so
    /// unsolicited mpv events on the same pipe are skipped. Any failure drops the connection and the next
    /// call reconnects, which keeps mpv.net's single-instance pipe hand-off working.
    /// </summary>
    private sealed class MpvIpcConnection : IDisposable
    {
        private readonly string _pipeName;
        private NamedPipeClientStream? _pipe;
        private StreamReader? _reader;
        private int _nextRequestId = 1;

        public MpvIpcConnection(string pipeName) => _pipeName = pipeName;

        /// <summary>Sends an mpv command such as ["seek", 120, "absolute"]; true when mpv answered "success".</summary>
        public async Task<bool> CommandAsync(params object[] args)
        {
            string json = JsonSerializer.Serialize(args);
            return await SendAsync(json) is not null;
        }

        public async Task<double?> GetNumberAsync(string property)
        {
            JsonElement? data = await GetPropertyAsync(property);
            return data is { ValueKind: JsonValueKind.Number } el && el.TryGetDouble(out double val) ? val : null;
        }

        public async Task<bool?> GetBoolAsync(string property)
        {
            JsonElement? data = await GetPropertyAsync(property);
            if (data is not { } el) return null;
            return el.ValueKind switch
            {
                JsonValueKind.True => true,
                JsonValueKind.False => false,
                _ => null
            };
        }

        private async Task<JsonElement?> GetPropertyAsync(string property)
        {
            JsonElement? reply = await SendAsync(JsonSerializer.Serialize(new object[] { "get_property", property }));
            return reply is { } r && r.TryGetProperty("data", out var dataProp) ? dataProp.Clone() : null;
        }

        /// <summary>Sends one command (a JSON array) and returns mpv's whole reply on success, else null.</summary>
        private async Task<JsonElement?> SendAsync(string commandJson)
        {
            try
            {
                using var cts = new CancellationTokenSource(TimeSpan.FromMilliseconds(1200));
                if (_pipe == null || _reader == null || !_pipe.IsConnected)
                {
                    Reset();
                    var pipe = new NamedPipeClientStream(".", _pipeName, PipeDirection.InOut, PipeOptions.Asynchronous);
                    try
                    {
                        await pipe.ConnectAsync(800, cts.Token);
                    }
                    catch
                    {
                        pipe.Dispose();
                        throw;
                    }
                    _pipe = pipe;
                    _reader = new StreamReader(pipe, Encoding.UTF8, detectEncodingFromByteOrderMarks: false, bufferSize: 4096, leaveOpen: true);
                }

                int requestId = _nextRequestId++;
                string cmd = $"{{\"command\":{commandJson},\"request_id\":{requestId}}}\n";
                byte[] cmdBytes = Encoding.UTF8.GetBytes(cmd);
                await _pipe.WriteAsync(cmdBytes, cts.Token);
                await _pipe.FlushAsync(cts.Token);

                for (int i = 0; i < 64; i++)
                {
                    string? line = await _reader.ReadLineAsync(cts.Token);
                    if (line == null) break;
                    if (string.IsNullOrWhiteSpace(line)) continue;
                    try
                    {
                        using var doc = JsonDocument.Parse(line);
                        var root = doc.RootElement;
                        // Skip async events and replies to earlier requests that timed out
                        if (!root.TryGetProperty("request_id", out var rid) ||
                            rid.ValueKind != JsonValueKind.Number ||
                            !rid.TryGetInt32(out int gotId) || gotId != requestId)
                        {
                            continue;
                        }
                        if (root.TryGetProperty("error", out var errProp) && errProp.GetString() != "success")
                        {
                            return null; // e.g. property unavailable before the file has loaded
                        }
                        return root.Clone();
                    }
                    catch (JsonException)
                    {
                        // Skip malformed lines
                    }
                }
            }
            catch
            {
                // Pipe closed, busy, or timed out
            }
            Reset();
            return null;
        }

        private void Reset()
        {
            _reader?.Dispose();
            _reader = null;
            _pipe?.Dispose();
            _pipe = null;
        }

        public void Dispose() => Reset();
    }

    private async Task PostProgressAsync(string itemId, double pos, double dur, bool? completed, string ipcPath, string? evt, int? partIndex = null)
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
            // COR-12: parts of a multi-file audiobook share one itemId; the hub turns (part, offset) into a book position.
            if (partIndex.HasValue) payload["partIndex"] = partIndex.Value;
            // "pause" | "seek" | "stop": the hub pushes tagged posts to peers at once and coalesces plain ticks.
            if (evt != null) payload["event"] = evt;
            string body = JsonSerializer.Serialize(payload);
            using var req = new HttpRequestMessage(HttpMethod.Post, $"{_apiBase}/api/hub/library/progress")
            {
                Content = new StringContent(body, Encoding.UTF8, "application/json")
            };
            // The daemon refuses local POSTs without the session secret (SEC-10).
            string? session = LocalSession.Read();
            if (session != null) req.Headers.TryAddWithoutValidation(LocalSession.HeaderName, session);
            using var resp = await _http.SendAsync(req);
        }
        catch
        {
            // Ignore transient network errors during playback sync
        }
    }
}
