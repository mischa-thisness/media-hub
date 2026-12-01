using System.Diagnostics;
using System.Text.Json;

namespace MediaHubApp;

/// <summary>
/// Launches games from Media\Games on behalf of the web UI. The daemon has no HTTP route for this:
/// only this process, running in the signed-in user's desktop session, starts executables, and only after
/// (1) confining the path to Media\Games, (2) asking the user to approve each new or changed file once and
/// (3) handing the path to ShellExecute as a single file name (never through cmd.exe).
/// </summary>
internal sealed class GameLauncher
{
    private static readonly HashSet<string> LaunchableExtensions =
        new(StringComparer.OrdinalIgnoreCase) { ".exe", ".lnk", ".url", ".bat" };

    private const int MaxApprovals = 2000;

    private readonly string _gamesRoot;
    private readonly string _approvalsPath;
    private bool _promptOpen;

    public GameLauncher()
    {
        string? mediaDir = Environment.GetEnvironmentVariable("MEDIAHUB_MEDIA_DIR");
        if (string.IsNullOrWhiteSpace(mediaDir))
        {
            mediaDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "Media");
        }
        _gamesRoot = Path.GetFullPath(Path.Combine(mediaDir, "Games"));

        string? dataDir = Environment.GetEnvironmentVariable("MEDIAHUB_DATA_DIR");
        if (string.IsNullOrWhiteSpace(dataDir))
        {
            dataDir = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "MediaHub");
        }
        _approvalsPath = Path.Combine(dataDir, "game-launch-approvals.json");
    }

    /// <summary>Must be called on the UI thread. Returns a short message for the web UI toast.</summary>
    public string Launch(IWin32Window owner, string requestedPath)
    {
        if (string.IsNullOrWhiteSpace(requestedPath)) return "No game file was given.";
        if (_promptOpen) return "Answer the open launch confirmation first.";

        string full;
        try
        {
            full = Path.GetFullPath(requestedPath);
        }
        catch
        {
            return "That game path is not valid.";
        }

        if (!IsInsideGamesRoot(full))
        {
            return $"Only files inside {_gamesRoot} can be launched.";
        }
        if (!File.Exists(full))
        {
            return "That game file no longer exists.";
        }

        string ext = Path.GetExtension(full);
        if (!LaunchableExtensions.Contains(ext))
        {
            // Installers and anything else are only shown, never run.
            try
            {
                Process.Start(new ProcessStartInfo("explorer.exe", $"/select,\"{full}\"") { UseShellExecute = true });
            }
            catch { }
            return "Shown in Explorer.";
        }

        string approvalKey;
        try
        {
            var info = new FileInfo(full);
            approvalKey = $"{full.ToLowerInvariant()}|{info.Length}|{info.LastWriteTimeUtc.Ticks}";
        }
        catch
        {
            return "That game file could not be read.";
        }

        var approvals = LoadApprovals();
        if (!approvals.ContainsKey(approvalKey))
        {
            string detail = "";
            if (ext.Equals(".url", StringComparison.OrdinalIgnoreCase))
            {
                detail = $"\n\nThis shortcut opens:\n{ReadUrlShortcutTarget(full)}";
            }
            else if (ext.Equals(".lnk", StringComparison.OrdinalIgnoreCase))
            {
                detail = "\n\nThis is a shortcut. It runs whatever program it points to.";
            }
            else if (ext.Equals(".bat", StringComparison.OrdinalIgnoreCase))
            {
                detail = "\n\nThis is a script. It can run any command.";
            }

            DialogResult answer;
            _promptOpen = true;
            try
            {
                answer = MessageBox.Show(
                    owner,
                    "MediaHub is about to run this file with your Windows account:\n\n" + full + detail +
                    "\n\nOnly continue if you installed or copied this file yourself. " +
                    "MediaHub will not ask again for this file unless it changes.",
                    "Run this game?",
                    MessageBoxButtons.YesNo,
                    MessageBoxIcon.Warning,
                    MessageBoxDefaultButton.Button2);
            }
            finally
            {
                _promptOpen = false;
            }
            if (answer != DialogResult.Yes) return "Launch cancelled.";

            approvals[approvalKey] = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
            SaveApprovals(approvals);
        }

        try
        {
            // ShellExecute with the path as the file name: no command line is built, so characters such as
            // & | ^ % in a file name are never interpreted.
            Process.Start(new ProcessStartInfo
            {
                FileName = full,
                UseShellExecute = true,
                WorkingDirectory = Path.GetDirectoryName(full) ?? _gamesRoot,
            });
            return $"Launched {Path.GetFileNameWithoutExtension(full)}";
        }
        catch (Exception ex)
        {
            return $"Could not launch the game: {ex.Message}";
        }
    }

    private bool IsInsideGamesRoot(string fullPath)
    {
        string root = _gamesRoot.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar) + Path.DirectorySeparatorChar;
        return fullPath.StartsWith(root, StringComparison.OrdinalIgnoreCase);
    }

    private static string ReadUrlShortcutTarget(string path)
    {
        try
        {
            foreach (string line in File.ReadLines(path).Take(200))
            {
                string trimmed = line.Trim();
                if (trimmed.StartsWith("URL=", StringComparison.OrdinalIgnoreCase))
                {
                    string target = trimmed.Substring(4).Trim();
                    return target.Length > 300 ? target.Substring(0, 300) + "..." : target;
                }
            }
        }
        catch { }
        return "(unknown target)";
    }

    private Dictionary<string, long> LoadApprovals()
    {
        try
        {
            if (File.Exists(_approvalsPath))
            {
                var parsed = JsonSerializer.Deserialize<Dictionary<string, long>>(File.ReadAllText(_approvalsPath));
                if (parsed != null) return parsed;
            }
        }
        catch
        {
            // Unreadable or corrupt store: fall back to asking again.
        }
        return new Dictionary<string, long>();
    }

    private void SaveApprovals(Dictionary<string, long> approvals)
    {
        try
        {
            if (approvals.Count > MaxApprovals)
            {
                foreach (var stale in approvals.OrderBy(kv => kv.Value).Take(approvals.Count - MaxApprovals).ToList())
                {
                    approvals.Remove(stale.Key);
                }
            }
            string? dir = Path.GetDirectoryName(_approvalsPath);
            if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
            File.WriteAllText(_approvalsPath, JsonSerializer.Serialize(approvals));
        }
        catch
        {
            // Not being able to remember the approval only means the user is asked again next time.
        }
    }
}
