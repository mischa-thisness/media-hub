namespace MediaHubApp;

/// <summary>
/// Path and origin checks for requests that arrive over the WebView2 bridge (SEC-9). Anything the page sends is
/// untrusted until it passes here.
/// </summary>
internal static class LocalPathPolicy
{
    /// <summary>The hub origin, http://localhost:&lt;PORT, default 3100&gt; (COR-39).</summary>
    public static string HubOrigin => HubConfig.HubOrigin;

    /// <summary>
    /// True only for a fully qualified path on a drive letter (C:\...). UNC (\\server\share), device (\\?\, \\.\),
    /// drive-relative and relative paths are refused before anything touches the file system, because even
    /// File.Exists on a UNC path makes Windows authenticate to that server and leaks the user's NTLM hash.
    /// A path that passes cannot be mistaken for a command-line option by a player either.
    /// </summary>
    public static bool IsLocalDrivePath(string? path)
    {
        if (string.IsNullOrWhiteSpace(path) || path.Length < 3 || path.Length > 32_000) return false;
        if (path.IndexOf('\0') >= 0) return false;
        if (!char.IsAsciiLetter(path[0]) || path[1] != ':' || (path[2] != '\\' && path[2] != '/')) return false;
        if (!Path.IsPathFullyQualified(path)) return false;
        try
        {
            string full = Path.GetFullPath(path);
            return full.Length >= 3 && char.IsAsciiLetter(full[0]) && full[1] == ':' && full[2] == '\\';
        }
        catch
        {
            return false;
        }
    }

    /// <summary>
    /// A local drive path, or a UNC path inside a library root the owner configured as a UNC path
    /// (MEDIAHUB_MEDIA_DIR / MEDIAHUB_DOWNLOADS_DIR, e.g. a NAS share). Any other network path is refused
    /// without touching it. The comparison is purely textual (Path.GetFullPath does not access the network).
    /// </summary>
    public static bool IsAllowedPath(string? path)
    {
        if (IsLocalDrivePath(path)) return true;
        if (string.IsNullOrWhiteSpace(path) || path.IndexOf('\0') >= 0 || !path.StartsWith(@"\\", StringComparison.Ordinal)) return false;
        if (path.StartsWith(@"\\?\", StringComparison.Ordinal) || path.StartsWith(@"\\.\", StringComparison.Ordinal)) return false;
        string full;
        try
        {
            full = Path.GetFullPath(path);
        }
        catch
        {
            return false;
        }
        foreach (string name in new[] { "MEDIAHUB_MEDIA_DIR", "MEDIAHUB_DOWNLOADS_DIR" })
        {
            string? root = Environment.GetEnvironmentVariable(name);
            if (string.IsNullOrWhiteSpace(root) || !root.StartsWith(@"\\", StringComparison.Ordinal)) continue;
            if (root.StartsWith(@"\\?\", StringComparison.Ordinal) || root.StartsWith(@"\\.\", StringComparison.Ordinal)) continue;
            try
            {
                string prefix = Path.GetFullPath(root).TrimEnd('\\', '/') + "\\";
                if (full.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) return true;
            }
            catch
            {
                // ignore an unusable root
            }
        }
        return false;
    }

    /// <summary>An existing file at an allowed path (see <see cref="IsAllowedPath"/>).</summary>
    public static bool IsExistingLocalFile(string? path) => IsAllowedPath(path) && File.Exists(path);

    /// <summary>
    /// True when <paramref name="url"/> is a document on the hub origin itself (scheme, host and port exactly
    /// http://localhost:&lt;hub port&gt;). Other localhost ports, 127.0.0.1 and every other site are refused.
    /// </summary>
    public static bool IsHubDocument(string? url)
    {
        if (string.IsNullOrEmpty(url) || !Uri.TryCreate(url, UriKind.Absolute, out var uri)) return false;
        return uri.Scheme == Uri.UriSchemeHttp
            && string.Equals(uri.Host, "localhost", StringComparison.OrdinalIgnoreCase)
            && uri.Port == HubConfig.Port
            && string.IsNullOrEmpty(uri.UserInfo);
    }
}
