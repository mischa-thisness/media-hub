namespace MediaHubApp;

internal static class Program
{
    [STAThread]
    private static int Main(string[] args)
    {
        bool daemonMode = false;
        string? serverDir = null;
        string? nodePath = null;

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
            else if (string.Equals(args[i], "--node", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length)
            {
                nodePath = args[++i];
            }
            else if (args[i].StartsWith("--node=", StringComparison.OrdinalIgnoreCase))
            {
                nodePath = args[i]["--node=".Length..];
            }
        }

        if (daemonMode)
        {
            return DaemonManager.RunHeadlessDaemon(serverDir, nodePath);
        }

        Application.SetHighDpiMode(HighDpiMode.PerMonitorV2);
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);

        using var daemon = new DaemonManager();
        daemon.EnsureDaemonReady();

        Application.Run(new MainForm(daemon));
        return 0;
    }
}
