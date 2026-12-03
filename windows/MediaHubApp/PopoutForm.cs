using System.Drawing;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace MediaHubApp;

internal sealed class PopoutForm : Form
{
    private readonly WebView2 _webView;
    private readonly Uri _initialUri;
    private readonly CoreWebView2Environment? _env;

    public PopoutForm(Uri uri, string title, CoreWebView2Environment? env, Icon? appIcon)
    {
        _initialUri = uri;
        _env = env;

        Text = $"MediaHub — {title}";
        Size = new Size(1240, 820);
        MinimumSize = new Size(720, 480);
        StartPosition = FormStartPosition.CenterScreen;
        BackColor = Color.FromArgb(8, 10, 15);
        if (appIcon != null) Icon = appIcon;

        _webView = new WebView2
        {
            Dock = DockStyle.Fill,
            DefaultBackgroundColor = Color.FromArgb(8, 10, 15)
        };
        Controls.Add(_webView);

        HandleCreated += (_, _) => NativeMethods.ApplyDarkTitleBar(Handle);
        Shown += async (_, _) => await InitializeAsync();
    }

    private async Task InitializeAsync()
    {
        try
        {
            if (_env != null)
            {
                await _webView.EnsureCoreWebView2Async(_env);
            }
            else
            {
                await _webView.EnsureCoreWebView2Async();
            }

            // Pop-outs share the main window's WebView2 profile (and so the hub origin's storage): DevTools are
            // Debug-only here too, as in MainForm (SEC-18).
#if DEBUG
            _webView.CoreWebView2.Settings.AreDevToolsEnabled = true;
#else
            _webView.CoreWebView2.Settings.AreDevToolsEnabled = false;
#endif

            _webView.CoreWebView2.NavigationStarting += (_, args) =>
            {
                if (!Uri.TryCreate(args.Uri, UriKind.Absolute, out var u))
                {
                    args.Cancel = true;
                    return;
                }
                string scheme = u.Scheme.ToLowerInvariant();
                if (scheme != "http" && scheme != "https" && scheme != "about")
                {
                    args.Cancel = true;
                }
            };

            _webView.CoreWebView2.Navigate(_initialUri.ToString());
        }
        catch
        {
            // Ignore initialization errors if form closes early
        }
    }
}
