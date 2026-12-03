using System.Globalization;

namespace MediaHubApp;

/// <summary>
/// Where the daemon listens (COR-39). The shell follows the same PORT variable as the server (default 3100), and
/// the daemon it starts or supervises inherits that environment, so both always agree. The data directory is
/// resolved the same way the server does it (MEDIAHUB_DATA_DIR, else %LOCALAPPDATA%\MediaHub) where it is used:
/// <see cref="LocalSession"/>, <see cref="GameLauncher"/> and <see cref="DaemonLog"/>.
/// </summary>
internal static class HubConfig
{
    public const int DefaultPort = 3100;

    /// <summary>The main listener port: PORT when it is a port number from 1 to 65535, else 3100.</summary>
    public static int Port { get; } = ResolvePort(Environment.GetEnvironmentVariable("PORT"));

    /// <summary>The origin the hub page is served from; the WebView only trusts this exact origin.</summary>
    public static string HubOrigin { get; } = $"http://localhost:{Port}";

    /// <summary>Base URL for the shell's own requests (health probes, progress posts).</summary>
    public static string ApiBase { get; } = $"http://127.0.0.1:{Port}";

    /// <summary>
    /// The server accepts PORT=0 (an ephemeral port), which the shell cannot discover, so 0, blanks and anything
    /// that is not a port number fall back to the default.
    /// </summary>
    internal static int ResolvePort(string? raw)
    {
        if (int.TryParse(raw?.Trim(), NumberStyles.None, CultureInfo.InvariantCulture, out int port) && port >= 1 && port <= 65535)
        {
            return port;
        }
        return DefaultPort;
    }
}
