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

        using var daemon = new DaemonManager();
        daemon.EnsureDaemonReady();

        Application.Run(new MainForm(daemon));
        return 0;
    }
}
