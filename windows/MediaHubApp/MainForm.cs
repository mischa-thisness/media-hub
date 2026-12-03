using System.Diagnostics;
using System.Drawing;
using System.Reflection;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace MediaHubApp;

internal sealed class MainForm : Form
{
    private static readonly string HubOrigin = LocalPathPolicy.HubOrigin;

    private readonly WebView2 _webView;
    private readonly MpvPlayerBridge _player;
    private readonly DaemonManager _daemon;
    private readonly GameLauncher _gameLauncher = new();
    private readonly List<PopoutForm> _popouts = new();
    private readonly NotifyIcon _trayIcon;
    private readonly Icon? _appIcon;

    private CoreWebView2Environment? _webViewEnv;
    private bool _isFullscreen;
    private FormWindowState _preFullscreenState = FormWindowState.Normal;
    private FormBorderStyle _preFullscreenBorder = FormBorderStyle.Sizable;
    private bool _disposing;

    public MainForm(DaemonManager daemon)
    {
        _daemon = daemon;
        _player = new MpvPlayerBridge();
        _appIcon = LoadEmbeddedIcon();

        Text = "MediaHub";
        Size = new Size(1460, 940);
        MinimumSize = new Size(980, 640);
        StartPosition = FormStartPosition.CenterScreen;
        BackColor = Color.FromArgb(8, 10, 15);
        KeyPreview = true;
        if (_appIcon != null) Icon = _appIcon;

        _webView = new WebView2
        {
            Dock = DockStyle.Fill,
            DefaultBackgroundColor = Color.FromArgb(8, 10, 15)
        };
        Controls.Add(_webView);

        _trayIcon = CreateTrayIcon();

        HandleCreated += (_, _) => NativeMethods.ApplyDarkTitleBar(Handle);
        Shown += async (_, _) => await InitializeAsync();
        FormClosing += OnMainFormClosing;
        KeyDown += OnMainFormKeyDown;
    }

    private static Icon? LoadEmbeddedIcon()
    {
        try
        {
            using Stream? s = Assembly.GetExecutingAssembly().GetManifestResourceStream("MediaHubApp.MediaHub.ico");
            if (s != null) return new Icon(s);
        }
        catch { }

        try
        {
            return Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        }
        catch
        {
            return null;
        }
    }

    private NotifyIcon CreateTrayIcon()
    {
        var menu = new ContextMenuStrip();
        menu.Items.Add("Show MediaHub", null, (_, _) => BringToFrontWindow());
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add("Reload UI  Ctrl+R", null, (_, _) => ReloadWebView());
        menu.Items.Add("Quit MediaHub", null, (_, _) => Close());

        var tray = new NotifyIcon
        {
            Text = "MediaHub",
            Icon = _appIcon ?? SystemIcons.Application,
            ContextMenuStrip = menu,
            Visible = true
        };
        tray.DoubleClick += (_, _) => BringToFrontWindow();
        return tray;
    }

    private void BringToFrontWindow()
    {
        if (WindowState == FormWindowState.Minimized)
        {
            WindowState = FormWindowState.Normal;
        }
        Show();
        Activate();
    }

    private async Task InitializeAsync()
    {
        // The page-text dump hook (writes to any path named in ARR_VERIFY_DUMP_PATH, then exits) is a developer aid;
        // Release builds ignore the variable so the environment cannot steer a file write (SEC-18).
#if DEBUG
        string? verifyDumpPath = Environment.GetEnvironmentVariable("ARR_VERIFY_DUMP_PATH");
#else
        string? verifyDumpPath = null;
#endif
        if (!string.IsNullOrWhiteSpace(verifyDumpPath))
        {
            WindowState = FormWindowState.Minimized;
            ShowInTaskbar = false;
        }

        string userDataFolder = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "MediaHub",
            "WebView2");
        Directory.CreateDirectory(userDataFolder);

        try
        {
            var opts = new CoreWebView2EnvironmentOptions("--autoplay-policy=no-user-gesture-required");
            _webViewEnv = await CoreWebView2Environment.CreateAsync(null, userDataFolder, opts);
            await _webView.EnsureCoreWebView2Async(_webViewEnv);
        }
        catch (WebView2RuntimeNotFoundException)
        {
            var res = MessageBox.Show(
                "MediaHub requires the Microsoft Edge WebView2 Runtime (built into Windows 11 and free on Windows 10).\n\nOpen the official Microsoft download page now?",
                "WebView2 Runtime Required",
                MessageBoxButtons.YesNo,
                MessageBoxIcon.Information);
            if (res == DialogResult.Yes)
            {
                OpenExternal("https://developer.microsoft.com/en-us/microsoft-edge/webview2/");
            }
            Close();
            return;
        }
        catch (Exception ex)
        {
            MessageBox.Show($"Failed to initialize MediaHub WebView2 shell:\n{ex.Message}", "MediaHub Error", MessageBoxButtons.OK, MessageBoxIcon.Error);
            Close();
            return;
        }

        var core = _webView.CoreWebView2;
        core.Settings.AreDefaultContextMenusEnabled = true;
        // DevTools would let anyone at the keyboard read page memory and call the native bridges: Debug builds only.
#if DEBUG
        core.Settings.AreDevToolsEnabled = true;
#else
        core.Settings.AreDevToolsEnabled = false;
#endif
        core.Settings.IsStatusBarEnabled = false;
        core.Settings.IsWebMessageEnabled = true;
        core.Settings.AreBrowserAcceleratorKeysEnabled = true;

        core.WebMessageReceived += OnWebMessageReceived;
        core.NavigationStarting += OnNavigationStarting;
        core.NewWindowRequested += OnNewWindowRequested;
        core.ContainsFullScreenElementChanged += OnHtmlFullScreenChanged;
        _webView.KeyDown += OnMainFormKeyDown;

        // Local session secret (SEC-10): added to the hub page's own fetch/XHR calls to the hub, so page script
        // never sees it. Images, media and navigations do not need it (the daemon only checks state changes).
        core.AddWebResourceRequestedFilter($"{HubOrigin}/*", CoreWebView2WebResourceContext.Fetch);
        core.AddWebResourceRequestedFilter($"{HubOrigin}/*", CoreWebView2WebResourceContext.XmlHttpRequest);
        core.WebResourceRequested += OnHubResourceRequested;

        core.Navigate($"{HubOrigin}/");

        if (!string.IsNullOrWhiteSpace(verifyDumpPath))
        {
            _ = ScheduleVerifyDumpAsync(verifyDumpPath);
        }
    }

    // --- Native Keyboard Shortcuts (WinForms WebView2 bridges AcceleratorKeyPressed to KeyDown) ---

    private void OnMainFormKeyDown(object? sender, KeyEventArgs e)
    {
        if (HandleShortcut(e.KeyCode, e.Control, e.Shift))
        {
            e.Handled = true;
            e.SuppressKeyPress = true;
        }
    }

    private bool HandleShortcut(Keys key, bool ctrl, bool shift)
    {
        if ((ctrl && !shift && key == Keys.R) || key == Keys.F5)
        {
            ReloadWebView();
            return true;
        }
        if (key == Keys.F11)
        {
            SetFullScreen(!_isFullscreen);
            return true;
        }
        return false;
    }

    private void OnHtmlFullScreenChanged(object? sender, object e)
    {
        if (_webView.CoreWebView2 != null)
        {
            SetFullScreen(_webView.CoreWebView2.ContainsFullScreenElement);
        }
    }

    private void SetFullScreen(bool enable)
    {
        if (_isFullscreen == enable) return;
        _isFullscreen = enable;
        if (enable)
        {
            _preFullscreenState = WindowState;
            _preFullscreenBorder = FormBorderStyle;
            FormBorderStyle = FormBorderStyle.None;
            WindowState = FormWindowState.Maximized;
        }
        else
        {
            FormBorderStyle = _preFullscreenBorder;
            WindowState = _preFullscreenState;
        }
    }

    private void ReloadWebView()
    {
        try
        {
            _webView.CoreWebView2?.Reload();
        }
        catch { }
    }

    // --- WebView2 <-> Native C# Bridge ---

    private void OnWebMessageReceived(object? sender, CoreWebView2WebMessageReceivedEventArgs e)
    {
        // Only the hub page itself may drive the native side (SEC-9): not another localhost port, not 127.0.0.1,
        // not any other site. Frames do not reach this handler (they would need CoreWebView2Frame events), and the
        // retro player and peer-relayed files run in opaque-origin sandboxes besides.
        if (!LocalPathPolicy.IsHubDocument(e.Source)) return;
        try
        {
            using var doc = JsonDocument.Parse(e.WebMessageAsJson);
            var root = doc.RootElement;
            if (!root.TryGetProperty("action", out var actionEl)) return;
            string? action = actionEl.GetString();
            if (string.IsNullOrEmpty(action)) return;

            switch (action)
            {
                case "playInIINA":
                case "playInExternalPlayer":
                    HandlePlayMedia(root);
                    break;

                case "revealInFinder":
                case "revealInFileManager":
                    HandleRevealInExplorer(root);
                    break;

                case "openWindow":
                    HandleOpenPopout(root);
                    break;

                case "launchGame":
                    {
                        // Deferred: a modal confirmation must not run inside the WebView2 event handler.
                        string gamePath = GetString(root, "filePath");
                        BeginInvoke(() => NotifyToast(_gameLauncher.Launch(this, gamePath)));
                    }
                    break;
            }
        }
        catch
        {
            // Ignore malformed messages
        }
    }

    private void HandlePlayMedia(JsonElement body)
    {
        string itemId = GetString(body, "itemId");
        string filePath = GetString(body, "filePath");
        string title = GetString(body, "title");
        if (string.IsNullOrEmpty(title)) title = "MediaHub";
        int resumeSec = GetInt(body, "resumeSec");
        // COR-12: playlist entry to start at when resuming a multi-file audiobook (resumeSec is then the offset in it).
        int resumePart = Math.Max(0, GetInt(body, "resumePart"));

        var files = new List<string>();
        if (body.TryGetProperty("files", out var filesEl) && filesEl.ValueKind == JsonValueKind.Array)
        {
            foreach (var f in filesEl.EnumerateArray())
            {
                string? s = f.GetString();
                if (!string.IsNullOrWhiteSpace(s)) files.Add(s);
            }
        }
        if (files.Count == 0 && !string.IsNullOrWhiteSpace(filePath))
        {
            files.Add(filePath);
        }
        if (resumePart >= files.Count) resumePart = 0;

        var subtitles = new List<string>();
        if (body.TryGetProperty("subtitles", out var subsEl) && subsEl.ValueKind == JsonValueKind.Array)
        {
            foreach (var s in subsEl.EnumerateArray())
            {
                string? subStr = s.GetString();
                if (!string.IsNullOrWhiteSpace(subStr)) subtitles.Add(subStr);
            }
        }

        _player.Play(
            new MpvPlayerBridge.PlayRequest(itemId, files, subtitles, title, resumeSec, resumePart),
            NotifyToast,
            () => ExecuteJs("window.__mediahubProgressUpdated && window.__mediahubProgressUpdated();"));
    }

    private static void HandleRevealInExplorer(JsonElement body)
    {
        string fp = GetString(body, "filePath");
        // Local drive paths (or a configured UNC library root) only: any other UNC path would make Explorer (and
        // File.Exists) authenticate to that server.
        if (!LocalPathPolicy.IsAllowedPath(fp)) return;
        try
        {
            string full = Path.GetFullPath(fp);
            if (File.Exists(full))
            {
                Process.Start(new ProcessStartInfo("explorer.exe", $"/select,\"{full}\"") { UseShellExecute = true });
            }
            else if (Directory.Exists(full))
            {
                Process.Start(new ProcessStartInfo("explorer.exe", $"\"{full}\"") { UseShellExecute = true });
            }
        }
        catch { }
    }

    private void HandleOpenPopout(JsonElement body)
    {
        string urlStr = GetString(body, "url");
        if (!Uri.TryCreate(urlStr, UriKind.Absolute, out var uri)) return;
        string scheme = uri.Scheme.ToLowerInvariant();
        if (scheme != "http" && scheme != "https") return;

        string title = GetString(body, "title");
        if (string.IsNullOrEmpty(title)) title = "Window";

        var pop = new PopoutForm(uri, title, _webViewEnv, _appIcon);
        pop.FormClosed += (_, _) => _popouts.Remove(pop);
        _popouts.Add(pop);
        pop.Show();
    }

    private void OnHubResourceRequested(object? sender, CoreWebView2WebResourceRequestedEventArgs e)
    {
        try
        {
            // Only while the main frame shows the hub itself: another localhost page loaded in this view must not
            // get its requests to the hub signed with the owner's secret.
            string? source = _webView.CoreWebView2?.Source;
            if (source == null || !source.StartsWith($"{HubOrigin}/", StringComparison.OrdinalIgnoreCase)) return;
            string? secret = LocalSession.Read();
            if (secret != null)
            {
                e.Request.Headers.SetHeader(LocalSession.HeaderName, secret);
            }
        }
        catch
        {
            // Never break a request over the header; the daemon answers 401 and the UI shows it.
        }
    }

    // --- Navigation & External Protocol Policy ---

    private void OnNavigationStarting(object? sender, CoreWebView2NavigationStartingEventArgs e)
    {
        if (!Uri.TryCreate(e.Uri, UriKind.Absolute, out var uri)) return;
        string scheme = uri.Scheme.ToLowerInvariant();

        if (scheme is "magnet" or "mpv" or "iina")
        {
            e.Cancel = true;
            OpenExternal(uri.ToString());
            return;
        }

        if (scheme is "http" or "https")
        {
            // The bridge-enabled main frame stays on the hub origin exactly (SEC-9); every other page, other
            // localhost ports and 127.0.0.1 included, opens in the default browser instead.
            if (!LocalPathPolicy.IsHubDocument(uri.ToString()))
            {
                e.Cancel = true;
                OpenExternal(uri.ToString());
            }
            return;
        }

        if (scheme is not ("about" or "blob" or "data"))
        {
            e.Cancel = true;
        }
    }

    private void OnNewWindowRequested(object? sender, CoreWebView2NewWindowRequestedEventArgs e)
    {
        e.Handled = true;
        if (!Uri.TryCreate(e.Uri, UriKind.Absolute, out var uri)) return;
        string scheme = uri.Scheme.ToLowerInvariant();
        if (scheme is "http" or "https" or "magnet")
        {
            OpenExternal(uri.ToString());
        }
    }

    private static void OpenExternal(string url)
    {
        try
        {
            Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
        }
        catch { }
    }

    // --- JS Bridge Helpers ---

    private void NotifyToast(string msg)
    {
        string literal = JsonSerializer.Serialize(msg);
        ExecuteJs($"window.__mediahubToast && window.__mediahubToast({literal});");
    }

    private void ExecuteJs(string script)
    {
        if (_disposing || IsDisposed) return;
        if (InvokeRequired)
        {
            try
            {
                BeginInvoke(() => ExecuteJs(script));
            }
            catch { }
            return;
        }
        try
        {
            _ = _webView.CoreWebView2?.ExecuteScriptAsync(script);
        }
        catch { }
    }

    // --- Non-Interactive Verification Dump Hook (Parity with MediaHubApp.swift) ---

    private async Task ScheduleVerifyDumpAsync(string dumpPath)
    {
        await Task.Delay(4500);
        try
        {
            const string js = "JSON.stringify({title: document.title, href: location.href, text: (document.body.innerText || '').slice(0, 4500)})";
            string raw = await _webView.CoreWebView2.ExecuteScriptAsync(js);
            // ExecuteScriptAsync returns a JSON-encoded string literal; unwrap if string
            string output = raw;
            try
            {
                output = JsonSerializer.Deserialize<string>(raw) ?? raw;
            }
            catch { }
            await File.WriteAllTextAsync(dumpPath, output);
        }
        catch (Exception ex)
        {
            try
            {
                await File.WriteAllTextAsync(dumpPath, $"ERROR: {ex.Message}");
            }
            catch { }
        }
        Close();
    }

    private void OnMainFormClosing(object? sender, FormClosingEventArgs e)
    {
        _disposing = true;

        foreach (var pop in _popouts.ToList())
        {
            try { pop.Close(); } catch { }
        }
        _popouts.Clear();

        _trayIcon.Visible = false;
        _trayIcon.Dispose();
        _daemon.Dispose();
    }

    private static string GetString(JsonElement obj, string prop)
    {
        return obj.TryGetProperty(prop, out var el) && el.ValueKind == JsonValueKind.String
            ? el.GetString() ?? ""
            : "";
    }

    private static int GetInt(JsonElement obj, string prop)
    {
        if (!obj.TryGetProperty(prop, out var el)) return 0;
        if (el.ValueKind == JsonValueKind.Number)
        {
            if (el.TryGetInt32(out int i)) return i;
            if (el.TryGetDouble(out double d)) return (int)d;
        }
        return 0;
    }
}
