namespace MediaHubApp;

/// <summary>
/// The daemon's local session secret (SEC-10). The daemon keeps it in <c>&lt;data dir&gt;\session.key</c> under
/// %LOCALAPPDATA% (or MEDIAHUB_DATA_DIR), which only this Windows user can read, and refuses state-changing
/// local requests that do not carry it in <c>X-MediaHub-Session</c>. The shell attaches it to the hub page's
/// own fetch requests and to its progress posts; it is never handed to page script.
/// </summary>
internal static class LocalSession
{
    public const string HeaderName = "X-MediaHub-Session";

    private static readonly object Gate = new();
    private static string? _cached;
    private static DateTime _cachedStampUtc;

    public static string FilePath { get; } = ResolveFilePath();

    private static string ResolveFilePath()
    {
        string? dataDir = Environment.GetEnvironmentVariable("MEDIAHUB_DATA_DIR");
        if (string.IsNullOrWhiteSpace(dataDir))
        {
            dataDir = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "MediaHub");
        }
        return Path.Combine(Path.GetFullPath(dataDir), "session.key");
    }

    /// <summary>The current secret, or null while the daemon has not created it yet. Re-read when the file changes.</summary>
    public static string? Read()
    {
        try
        {
            var info = new FileInfo(FilePath);
            if (!info.Exists) return null;
            lock (Gate)
            {
                if (_cached != null && info.LastWriteTimeUtc == _cachedStampUtc) return _cached;
                string raw = File.ReadAllText(FilePath).Trim().TrimStart('﻿');
                if (!IsValid(raw)) return null;
                _cached = raw;
                _cachedStampUtc = info.LastWriteTimeUtc;
                return raw;
            }
        }
        catch
        {
            return null;
        }
    }

    private static bool IsValid(string value)
    {
        if (value.Length < 32 || value.Length > 256) return false;
        foreach (char c in value)
        {
            if (!(char.IsAsciiLetterOrDigit(c) || c == '-' || c == '_')) return false;
        }
        return true;
    }
}
