import AppKit
import Darwin
import Foundation
import WebKit

final class PopoutWindowController: NSObject, NSWindowDelegate, WKNavigationDelegate {
    let window: NSWindow
    let webView: WKWebView
    var onClose: ((PopoutWindowController) -> Void)?

    init(url: URL, title: String) {
        let cfg = WKWebViewConfiguration()
        cfg.websiteDataStore = .default()
        self.webView = WKWebView(frame: .zero, configuration: cfg)
        let rect = NSRect(x: 0, y: 0, width: 1240, height: 820)
        self.window = NSWindow(
            contentRect: rect,
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        super.init()
        window.title = "MediaHub — \(title)"
        window.appearance = NSAppearance(named: .darkAqua)
        window.backgroundColor = NSColor(calibratedRed: 0.031, green: 0.039, blue: 0.059, alpha: 1.0)
        window.delegate = self
        window.contentView = webView
        window.center()
        webView.navigationDelegate = self
        webView.load(URLRequest(url: url))
        window.makeKeyAndOrderFront(nil)
    }

    func windowWillClose(_ notification: Notification) {
        onClose?(self)
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url,
              let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https" || scheme == "about" else {
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }
}

final class MediaHubAppDelegate: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
    private var window: NSWindow!
    private var webView: WKWebView!
    private var popouts: [PopoutWindowController] = []
    /// The daemon's main port (COR-39). Same variable as the server (PORT), then the MediaHubPort value
    /// scripts/build-app.sh records in Info.plist (apps opened from Finder do not see the LaunchAgent's
    /// environment), else 3100. Port 0 (an ephemeral port) cannot be known here and also means 3100.
    private let hubPort: Int = {
        func valid(_ raw: String?) -> Int? {
            guard let raw = raw?.trimmingCharacters(in: .whitespaces), let n = Int(raw), n >= 1, n <= 65535 else { return nil }
            return n
        }
        if let env = valid(ProcessInfo.processInfo.environment["PORT"]) { return env }
        if let recorded = valid(Bundle.main.object(forInfoDictionaryKey: "MediaHubPort") as? String) { return recorded }
        return 3100
    }()
    private var hubOrigin: String { "http://localhost:\(hubPort)" }
    private var apiBase: String { "http://127.0.0.1:\(hubPort)" }
    /// Same rule as the server (platform.ts): MEDIAHUB_DATA_DIR wins, then the MediaHubDataDir value build-app.sh
    /// records in Info.plist (COR-39), else ~/Library/Application Support/MediaHub.
    private let dataDir: String = {
        let env = ProcessInfo.processInfo.environment["MEDIAHUB_DATA_DIR"] ?? ""
        if !env.isEmpty {
            return URL(fileURLWithPath: env).standardizedFileURL.path
        }
        if let recorded = Bundle.main.object(forInfoDictionaryKey: "MediaHubDataDir") as? String, recorded.hasPrefix("/") {
            return URL(fileURLWithPath: recorded).standardizedFileURL.path
        }
        return (NSHomeDirectory() as NSString).appendingPathComponent("Library/Application Support/MediaHub")
    }()
    private var gameApprovalsPath: String { (dataDir as NSString).appendingPathComponent("game-launch-approvals.json") }
    private var gameLaunchPromptOpen = false
    /// node started by this app when no daemon answered (no LaunchAgent, or it failed); stopped on quit.
    private var ownedDaemon: Process?

    func applicationDidFinishLaunching(_ notification: Notification) {
        ensureDaemonsReady()
        setupMenuBar()
        setupMainWindow()

        // The page-text dump hook writes to any path named in ARR_VERIFY_DUMP_PATH: a developer aid that only
        // `swiftc -D DEBUG` builds keep, so the environment cannot steer a file write in the shipped app (SEC-19).
        #if DEBUG
        let verifyDump = ProcessInfo.processInfo.environment["ARR_VERIFY_DUMP_PATH"]
        #else
        let verifyDump: String? = nil
        #endif
        if let dumpPath = verifyDump, !dumpPath.isEmpty {
            window.orderBack(nil)
            scheduleVerifyDump(to: dumpPath)
        } else {
            NSApp.setActivationPolicy(.regular)
            window.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
        }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        return true
    }

    func applicationWillTerminate(_ notification: Notification) {
        if let proc = ownedDaemon, proc.isRunning {
            proc.terminate()
        }
    }

    private enum DaemonProbe {
        case healthy
        /// Something accepted the connection but did not answer in time: a daemon busy with synchronous work.
        case slow
        /// Refused or failed outright: nothing is serving the hub port.
        case down
    }

    private func probeDaemon(timeout: TimeInterval = 1.0) -> DaemonProbe {
        guard let url = URL(string: "\(apiBase)/api/hub/health") else { return .down }
        final class Box { var value: DaemonProbe = .slow }
        let result = Box()
        let sem = DispatchSemaphore(value: 0)
        var req = URLRequest(url: url)
        req.timeoutInterval = timeout
        URLSession.shared.dataTask(with: req) { _, resp, err in
            if let http = resp as? HTTPURLResponse {
                // A 5xx while starting up still means a daemon is there; only 200 counts as healthy.
                result.value = http.statusCode == 200 ? .healthy : .slow
            } else if let urlErr = err as? URLError, urlErr.code == .timedOut {
                result.value = .slow
            } else {
                result.value = .down
            }
            sem.signal()
        }.resume()
        // Read the result only after the handler signalled; a timed-out wait counts as "slow".
        guard sem.wait(timeout: .now() + timeout + 0.2) == .success else { return .slow }
        return result.value
    }

    private func isDaemonHealthy() -> Bool {
        return probeDaemon() == .healthy
    }

    private func waitForDaemon(seconds: TimeInterval) -> Bool {
        let deadline = Date().addingTimeInterval(seconds)
        while Date() < deadline {
            if isDaemonHealthy() { return true }
            Thread.sleep(forTimeInterval: 0.25)
        }
        return isDaemonHealthy()
    }

    private enum AgentState {
        case notLoaded
        case running
        case notRunning
    }

    /// State of the com.mediahub.daemon LaunchAgent from `launchctl print` (non-zero exit: not loaded).
    private func launchAgentState(_ target: String) -> AgentState {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/bin/launchctl")
        p.arguments = ["print", target]
        let pipe = Pipe()
        p.standardOutput = pipe
        p.standardError = FileHandle.nullDevice
        guard (try? p.run()) != nil else { return .notLoaded }
        let out = String(data: pipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
        p.waitUntilExit()
        guard p.terminationStatus == 0 else { return .notLoaded }
        return out.contains("state = running") ? .running : .notRunning
    }

    /// Makes sure something answers on the hub port before the window loads, like DaemonManager.EnsureDaemonReady on
    /// Windows: (1) a daemon is already up, (2) start the com.mediahub.daemon LaunchAgent if it is installed but
    /// not running, (3) otherwise start `node server/dist/index.js` from this checkout and stop it when the app quits.
    /// A daemon that is running but slow to answer (its event loop busy with a copy or a big query) is never
    /// restarted: `kickstart -k` used to kill it mid-copy or mid-transaction (COR-29).
    private func ensureDaemonsReady() {
        var probe = probeDaemon()
        if probe == .healthy { return }
        // Retry a slow daemon with longer timeouts (backoff) instead of treating it as dead.
        for timeout in [2.0, 3.0, 4.0] where probe == .slow {
            probe = probeDaemon(timeout: timeout)
        }
        if probe != .down { return }

        let agentPlist = (NSHomeDirectory() as NSString).appendingPathComponent("Library/LaunchAgents/com.mediahub.daemon.plist")
        if FileManager.default.fileExists(atPath: agentPlist) {
            let target = "gui/\(getuid())/com.mediahub.daemon"
            switch launchAgentState(target) {
            case .running:
                // launchd says the daemon runs; it may still be binding the port. Wait, never kill it, and do not
                // start a second node next to it.
                _ = waitForDaemon(seconds: 6.0)
                return
            case .notRunning:
                let p = Process()
                p.executableURL = URL(fileURLWithPath: "/bin/launchctl")
                // No -k: kickstart without it never kills a running instance.
                p.arguments = ["kickstart", target]
                if (try? p.run()) != nil {
                    p.waitUntilExit()
                    if p.terminationStatus == 0, waitForDaemon(seconds: 6.0) { return }
                }
            case .notLoaded:
                // Booted out or never bootstrapped: go straight to the fallback.
                break
            }
        }

        startOwnedDaemon()
    }

    private func locateServerEntry() -> String? {
        var dirs: [String] = []
        if let env = ProcessInfo.processInfo.environment["MEDIAHUB_SERVER_DIR"], !env.isEmpty {
            dirs.append(env)
        }
        if let recorded = Bundle.main.object(forInfoDictionaryKey: "MediaHubServerDir") as? String, !recorded.isEmpty {
            dirs.append(recorded)
        }
        if let resources = Bundle.main.resourcePath {
            dirs.append((resources as NSString).appendingPathComponent("server"))
        }
        for dir in dirs {
            let entry = ((dir as NSString).appendingPathComponent("dist") as NSString).appendingPathComponent("index.js")
            if FileManager.default.fileExists(atPath: entry) { return entry }
        }
        return nil
    }

    private func locateNode() -> String? {
        var candidates: [String] = []
        if let env = ProcessInfo.processInfo.environment["MEDIAHUB_NODE"], !env.isEmpty {
            candidates.append(env)
        }
        if let recorded = Bundle.main.object(forInfoDictionaryKey: "MediaHubNodePath") as? String, !recorded.isEmpty {
            candidates.append(recorded)
        }
        // Apps opened from Finder get launchd's bare PATH, so also try the usual install locations.
        candidates.append(contentsOf: ["/opt/homebrew/bin/node", "/usr/local/bin/node"])
        for dir in (ProcessInfo.processInfo.environment["PATH"] ?? "").split(separator: ":") {
            candidates.append((String(dir) as NSString).appendingPathComponent("node"))
        }
        return candidates.first { FileManager.default.isExecutableFile(atPath: $0) }
    }

    private func startOwnedDaemon() {
        guard let entry = locateServerEntry(), let node = locateNode() else {
            NSLog("MediaHub: no daemon on :\(hubPort) and no server/dist/index.js or node to start one. Run scripts/build-app.sh.")
            return
        }
        let serverDir = ((entry as NSString).deletingLastPathComponent as NSString).deletingLastPathComponent
        let logDir = (NSHomeDirectory() as NSString).appendingPathComponent("Library/Logs/MediaHub")
        let logPath = (logDir as NSString).appendingPathComponent("daemon.log")
        try? FileManager.default.createDirectory(atPath: logDir, withIntermediateDirectories: true)
        if !FileManager.default.fileExists(atPath: logPath) {
            FileManager.default.createFile(atPath: logPath, contents: nil)
        }

        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: node)
        proc.arguments = [entry]
        proc.currentDirectoryURL = URL(fileURLWithPath: serverDir)
        var env = ProcessInfo.processInfo.environment
        let nodeDir = (node as NSString).deletingLastPathComponent
        env["PATH"] = "\(nodeDir):/opt/homebrew/bin:/usr/local/bin:" + (env["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin")
        // The daemon this app starts must serve the port and data dir the app talks to (COR-39).
        env["PORT"] = String(hubPort)
        env["MEDIAHUB_DATA_DIR"] = dataDir
        proc.environment = env
        proc.standardInput = FileHandle.nullDevice
        if let log = FileHandle(forWritingAtPath: logPath) {
            log.seekToEndOfFile()
            proc.standardOutput = log
            proc.standardError = log
        }
        do {
            try proc.run()
            ownedDaemon = proc
        } catch {
            NSLog("MediaHub: could not start \(node) \(entry): \(error.localizedDescription)")
            return
        }
        _ = waitForDaemon(seconds: 10.0)
    }

    private func setupMenuBar() {
        let mainMenu = NSMenu()

        let appMenuItem = NSMenuItem()
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "About MediaHub", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Hide MediaHub", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        appMenu.addItem(withTitle: "Quit MediaHub", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appMenuItem.submenu = appMenu
        mainMenu.addItem(appMenuItem)

        let editItem = NSMenuItem()
        let editMenu = NSMenu(title: "Edit")
        editMenu.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        editMenu.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "Z")
        editMenu.addItem(.separator())
        editMenu.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = editMenu
        mainMenu.addItem(editItem)

        let viewItem = NSMenuItem()
        let viewMenu = NSMenu(title: "View")
        let reloadItem = NSMenuItem(title: "Reload", action: #selector(reloadPage), keyEquivalent: "r")
        reloadItem.target = self
        viewMenu.addItem(reloadItem)
        viewItem.submenu = viewMenu
        mainMenu.addItem(viewItem)

        NSApp.mainMenu = mainMenu
    }

    private func setupMainWindow() {
        let cfg = WKWebViewConfiguration()
        cfg.websiteDataStore = .default()
        cfg.preferences.setValue(true, forKey: "fullScreenEnabled")
        cfg.mediaTypesRequiringUserActionForPlayback = []
        cfg.userContentController.add(self, name: "mediahub")
        installLocalSessionScript(on: cfg.userContentController)

        webView = WKWebView(frame: .zero, configuration: cfg)
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.setValue(false, forKey: "drawsBackground")

        let rect = NSRect(x: 0, y: 0, width: 1460, height: 940)
        window = NSWindow(
            contentRect: rect,
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        window.title = "MediaHub"
        window.appearance = NSAppearance(named: .darkAqua)
        window.backgroundColor = NSColor(calibratedRed: 0.031, green: 0.039, blue: 0.059, alpha: 1.0)
        window.titlebarAppearsTransparent = true
        window.minSize = NSSize(width: 980, height: 640)
        window.contentView = webView
        window.center()

        if let url = URL(string: "\(hubOrigin)/") {
            webView.load(URLRequest(url: url))
        }
    }

    @objc private func reloadPage() {
        // Pick up a rotated session.key before the page loads again.
        installLocalSessionScript(on: webView.configuration.userContentController)
        webView.reload()
    }

    // MARK: - Local session secret (SEC-10)

    /// The daemon's local session secret from <data dir>/session.key (owner-only). The daemon refuses state-changing
    /// local requests without it in X-MediaHub-Session. nil until the daemon has created the file.
    private func readLocalSession() -> String? {
        let path = (dataDir as NSString).appendingPathComponent("session.key")
        guard let raw = try? String(contentsOfFile: path, encoding: .utf8) else { return nil }
        let value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let allowed = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_")
        guard value.count >= 32, value.count <= 256, value.unicodeScalars.allSatisfy({ allowed.contains($0) }) else {
            return nil
        }
        return value
    }

    /// Hands the secret to the hub page only (main frame, hub origin); the SPA's apiFetch sends it as a header.
    private func installLocalSessionScript(on controller: WKUserContentController) {
        controller.removeAllUserScripts()
        guard let secret = readLocalSession() else { return }
        let js = "if (window.location.origin === \(jsStringLiteral(hubOrigin))) { window.__mediahubLocalSession = \(jsStringLiteral(secret)); }"
        controller.addUserScript(WKUserScript(source: js, injectionTime: .atDocumentStart, forMainFrameOnly: true))
    }

    // MARK: - JavaScript dialogs

    /// window.confirm() (used before destructive actions such as the retired-folder cleanup). Without this
    /// delegate method WKWebView answers every confirm() with false.
    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let alert = NSAlert()
        alert.messageText = "MediaHub"
        alert.informativeText = message
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "Cancel")
        completionHandler(alert.runModal() == .alertFirstButtonReturn)
    }

    private func notifyToast(_ msg: String) {
        let js = "window.__mediahubToast && window.__mediahubToast(\(jsStringLiteral(msg)));"
        webView?.evaluateJavaScript(js, completionHandler: nil)
    }

    private func jsStringLiteral(_ s: String) -> String {
        if let data = try? JSONSerialization.data(withJSONObject: [s]),
           let arrStr = String(data: data, encoding: .utf8),
           arrStr.count >= 2 {
            return String(arrStr.dropFirst().dropLast())
        }
        return "\"\""
    }

    // MARK: - Native game launch (the daemon has no HTTP route for this)

    private func gamesRootPath() -> String {
        let envDir = ProcessInfo.processInfo.environment["MEDIAHUB_MEDIA_DIR"] ?? ""
        let mediaRoot = envDir.isEmpty ? (NSHomeDirectory() as NSString).appendingPathComponent("Media") : envDir
        return URL(fileURLWithPath: (mediaRoot as NSString).appendingPathComponent("Games")).standardizedFileURL.path
    }

    private func loadGameApprovals() -> [String: Double] {
        guard let data = try? Data(contentsOf: URL(fileURLWithPath: gameApprovalsPath)),
              let obj = try? JSONSerialization.jsonObject(with: data),
              let dict = obj as? [String: Double] else { return [:] }
        return dict
    }

    private func saveGameApprovals(_ approvals: [String: Double]) {
        // Failing to remember an approval only means the user is asked again next time.
        guard let data = try? JSONSerialization.data(withJSONObject: approvals) else { return }
        let url = URL(fileURLWithPath: gameApprovalsPath)
        try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try? data.write(to: url, options: .atomic)
    }

    /// Opens a game from ~/Media/Games. Only .app bundles are opened, each new or changed bundle needs one
    /// explicit approval from the user, and everything else is only revealed in Finder.
    private func handleLaunchGame(_ body: [String: Any]) {
        guard let fp = body["filePath"] as? String, !fp.isEmpty else { return }
        let target = URL(fileURLWithPath: fp).standardizedFileURL
        let root = gamesRootPath()
        guard target.path.hasPrefix(root + "/") else {
            notifyToast("Only files inside \(root) can be launched.")
            return
        }
        guard FileManager.default.fileExists(atPath: target.path) else {
            notifyToast("That game file no longer exists.")
            return
        }
        guard target.pathExtension.lowercased() == "app" else {
            NSWorkspace.shared.activateFileViewerSelecting([target])
            notifyToast("Shown in Finder.")
            return
        }

        let attrs = try? FileManager.default.attributesOfItem(atPath: target.path)
        let modified = (attrs?[.modificationDate] as? Date)?.timeIntervalSince1970 ?? 0
        let approvalKey = "\(target.path)|\(Int(modified))"
        var approvals = loadGameApprovals()
        if approvals[approvalKey] == nil {
            if gameLaunchPromptOpen {
                notifyToast("Answer the open launch confirmation first.")
                return
            }
            let alert = NSAlert()
            alert.alertStyle = .warning
            alert.messageText = "Run this game?"
            alert.informativeText = "MediaHub is about to open this app with your macOS account:\n\n\(target.path)\n\nOnly continue if you installed or copied this app yourself. MediaHub will not ask again for this app unless it changes."
            alert.addButton(withTitle: "Cancel")
            alert.addButton(withTitle: "Run")
            gameLaunchPromptOpen = true
            let response = alert.runModal()
            gameLaunchPromptOpen = false
            guard response == .alertSecondButtonReturn else {
                notifyToast("Launch cancelled.")
                return
            }
            approvals[approvalKey] = Date().timeIntervalSince1970
            saveGameApprovals(approvals)
        }

        if NSWorkspace.shared.open(target) {
            notifyToast("Launched \(target.deletingPathExtension().lastPathComponent)")
        } else {
            notifyToast("Could not launch the game.")
        }
    }

    // MARK: - Universal Local-File IINA Playback + Real-Time Two-Way mpv IPC Sync

    private func isAllowedStreamURL(_ raw: String) -> Bool {
        guard let url = URL(string: raw),
              url.scheme?.lowercased() == "http",
              let host = url.host?.lowercased(),
              (host == "127.0.0.1" || host == "localhost") else {
            return false
        }
        return url.path.hasPrefix("/api/hub/peer/stream/") || url.path.hasPrefix("/api/hub/file/")
    }

    /// Local files the IINA-less fallback may hand to their default app (see handlePlayInIINA).
    private static let defaultAppMediaExtensions: Set<String> = [
        "mkv", "mp4", "m4v", "mov", "avi", "webm", "wmv", "mpg", "mpeg", "ts", "m2ts",
        "mp3", "flac", "m4a", "aac", "opus", "ogg", "wav",
    ]

    /// An existing file named by an absolute path. Entries that pass start with "/" and so can never be read as
    /// an iina-cli or mpv option (SEC-9).
    private func isExistingAbsoluteFile(_ raw: String) -> Bool {
        guard raw.hasPrefix("/"), !raw.contains("\0") else { return false }
        return FileManager.default.fileExists(atPath: raw)
    }

    /// True for the hub page itself: the main frame, on exactly http://localhost:<hub port> (SEC-9). Sub-frames (the
    /// YouTube embed, the sandboxed retro player, a PDF) and pages on other localhost ports cannot use the bridge.
    private func isHubMainFrame(_ frame: WKFrameInfo) -> Bool {
        guard frame.isMainFrame else { return false }
        let origin = frame.securityOrigin
        return origin.protocol.lowercased() == "http" && origin.host.lowercased() == "localhost" && origin.port == hubPort
    }

    /// The main frame may only show the hub origin itself; anything else opens in the default browser.
    private func isHubURL(_ url: URL) -> Bool {
        return url.scheme?.lowercased() == "http" && url.host?.lowercased() == "localhost" && url.port == hubPort
            && url.user == nil && url.password == nil
    }

    private func isAllowedSubtitleURL(_ raw: String) -> Bool {
        if isExistingAbsoluteFile(raw) { return true }
        guard let url = URL(string: raw),
              url.scheme?.lowercased() == "http",
              let host = url.host?.lowercased(),
              (host == "127.0.0.1" || host == "localhost") else {
            return false
        }
        return url.path.hasPrefix("/api/hub/peer/sub/")
    }

    private func handlePlayInIINA(_ body: [String: Any]) {
        let itemId = body["itemId"] as? String ?? ""
        let filePath = body["filePath"] as? String ?? ""
        let files = (body["files"] as? [String])?.filter { !$0.isEmpty } ?? (filePath.isEmpty ? [] : [filePath])
        let subtitles = (body["subtitles"] as? [String])?.filter { !$0.isEmpty } ?? []
        let title = body["title"] as? String ?? "MediaHub"
        let resumeSec = (body["resumeSec"] as? NSNumber)?.intValue ?? 0
        // COR-12: playlist entry to start at when resuming a multi-file audiobook (resumeSec is then the offset in it).
        let resumePart = max(0, (body["resumePart"] as? NSNumber)?.intValue ?? 0)

        // Every entry is checked, not only the first: iina-cli has no end-of-options marker for files (its "--"
        // starts mpv options), so an unchecked second entry such as --mpv-script=... would become an option.
        guard let primaryFile = files.first,
              files.allSatisfy({ isAllowedStreamURL($0) || isExistingAbsoluteFile($0) }) else {
            notifyToast("Media file not found on disk or peer stream unreachable — try rescanning Library.")
            return
        }

        let cliPath = "/Applications/IINA.app/Contents/MacOS/iina-cli"
        guard FileManager.default.isExecutableFile(atPath: cliPath) else {
            if let u = URL(string: primaryFile), isAllowedStreamURL(primaryFile) {
                NSWorkspace.shared.open(u)
            } else {
                // Default-app fallback for media files only: an .app, .command or installer would be launched,
                // bypassing launchGame's Media/Games confinement and approval prompt (SEC-9).
                let fileURL = URL(fileURLWithPath: primaryFile)
                var isDir: ObjCBool = false
                guard FileManager.default.fileExists(atPath: primaryFile, isDirectory: &isDir), !isDir.boolValue,
                      Self.defaultAppMediaExtensions.contains(fileURL.pathExtension.lowercased()) else {
                    notifyToast("IINA is not installed, and only media files are opened with their default app.")
                    return
                }
                NSWorkspace.shared.open(fileURL)
            }
            return
        }

        let safeId = String((itemId.isEmpty ? "media" : itemId).filter { $0.isLetter || $0.isNumber || $0 == "_" || $0 == "-" }.prefix(40))
        // The socket lives in the per-user 0700 directory the daemon also uses (SEC-19); without it, no IPC.
        let sockPath = mpvSocketDir().map { "\($0)/mediahub-iina-\(safeId)-\(Int(Date().timeIntervalSince1970)).sock" } ?? ""
        if !sockPath.isEmpty { unlink(sockPath) }

        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: cliPath)
        proc.standardInput = FileHandle.nullDevice
        var args = ["--no-stdin"]
        if !sockPath.isEmpty {
            args.append("--mpv-input-ipc-server=\(sockPath)")
        }
        args.append("--mpv-force-media-title=\(title)")
        // Several files are the parts of one audiobook. mpv applies --start to every playlist entry, so a
        // multi-file resume starts at the right part and seeks once over IPC when that part has loaded.
        let multiPart = files.count > 1
        let startPart = multiPart && resumePart < files.count ? resumePart : 0
        if multiPart {
            if startPart > 0 {
                args.append("--mpv-playlist-start=\(startPart)")
            }
        } else if resumeSec > 5 {
            args.append("--mpv-start=\(resumeSec)")
        }
        for sub in subtitles where isAllowedSubtitleURL(sub) {
            args.append("--mpv-sub-file=\(sub)")
        }
        args.append(contentsOf: files)
        proc.arguments = args
        do {
            try proc.run()
        } catch {
            notifyToast("Failed to launch IINA: \(error.localizedDescription)")
            return
        }

        // If we have an itemId in MediaHub SQLite (or peer:<node>:<id>), watch mpv IPC socket every 3s for real-time two-way progress sync!
        guard !itemId.isEmpty, !sockPath.isEmpty else { return }
        DispatchQueue.global(qos: .utility).async {
            var lastPos: Double = Double(resumeSec)
            var lastDur: Double = 0
            var lastPart: Int? = multiPart ? startPart : nil
            var lastPartIsFinal = !multiPart || startPart == files.count - 1
            var pendingSeek = multiPart && resumeSec > 5
            var reachedEof = false
            var connectedOnce = false
            var consecutiveMisses = 0
            var consecutiveDisconnects = 0
            var wasPaused = false
            var completedPosted = false
            var postedPos: Double = -1
            var lastPostAt = Date.distantPast
            // Read mpv every 3s, but only post to the hub on pause, seek, completion, stop, or every 15s
            // while the position moves: each post is fanned out to the Peer Mesh by the hub.
            let postInterval: TimeInterval = 15
            let seekJumpSec: Double = 10

            for _ in 0..<25 {
                if FileManager.default.fileExists(atPath: sockPath) { break }
                Thread.sleep(forTimeInterval: 0.35)
            }

            // Labelled: a plain `break` inside the switch below would only leave the switch, so the miss limits
            // never ended the loop and a stale socket left by a crashed IINA was polled forever (COR-28).
            pollLoop: while FileManager.default.fileExists(atPath: sockPath) {
                let probe = self.queryMpvNumber(socketPath: sockPath, prop: "time-pos")
                switch probe {
                case .value(var pos):
                    let firstRead = !connectedOnce
                    connectedOnce = true
                    consecutiveMisses = 0
                    consecutiveDisconnects = 0
                    if pendingSeek {
                        pendingSeek = false
                        _ = self.mpvRequest(socketPath: sockPath, command: ["seek", resumeSec, "absolute"])
                        Thread.sleep(forTimeInterval: 0.25)
                        if case .value(let p) = self.queryMpvNumber(socketPath: sockPath, prop: "time-pos") {
                            pos = p
                        } else {
                            pos = Double(resumeSec)
                        }
                    }
                    let prevPos = lastPos
                    let prevPart = lastPart
                    lastPos = pos
                    if case .value(let d) = self.queryMpvNumber(socketPath: sockPath, prop: "duration"), d > 0 {
                        lastDur = d
                    }
                    if multiPart,
                       case .value(let pp) = self.queryMpvNumber(socketPath: sockPath, prop: "playlist-pos"),
                       case .value(let pc) = self.queryMpvNumber(socketPath: sockPath, prop: "playlist-count"),
                       pp >= 0, pc >= 1 {
                        lastPart = Int(pp)
                        lastPartIsFinal = Int(pp) >= Int(pc) - 1
                    }
                    // The end of one part of an audiobook is not the end of the book: only the last part counts.
                    if let eof = self.queryMpvBool(socketPath: sockPath, prop: "eof-reached"), eof, lastPartIsFinal {
                        reachedEof = true
                    }
                    let doneNow = lastPartIsFinal && (reachedEof || self.isNearCompletion(pos: lastPos, dur: lastDur))
                    let paused = self.queryMpvBool(socketPath: sockPath, prop: "pause") ?? false
                    var event: String? = nil
                    if paused && !wasPaused {
                        event = "pause"
                    } else if !firstRead && (lastPart != prevPart || pos < prevPos - 1 || pos > prevPos + seekJumpSec) {
                        event = "seek"
                    }
                    wasPaused = paused
                    let due = !paused && abs(pos - postedPos) >= 1 && Date().timeIntervalSince(lastPostAt) >= postInterval
                    let newlyCompleted = doneNow && !completedPosted
                    if firstRead || event != nil || due || newlyCompleted {
                        self.postLibraryProgress(itemId: itemId, pos: lastPos, dur: lastDur, completed: doneNow ? true : nil, ipcPath: sockPath, event: event, partIndex: lastPart)
                        if doneNow { completedPosted = true }
                        postedPos = pos
                        lastPostAt = Date()
                    }
                case .transientMiss:
                    // Seek / buffer / async event burst: mpv is still there, so tolerate a run of misses (about
                    // 36 s once connected) before giving up; the socket existing alone keeps nothing alive forever.
                    if let eof = self.queryMpvBool(socketPath: sockPath, prop: "eof-reached"), eof, lastPartIsFinal {
                        reachedEof = true
                    }
                    consecutiveMisses += 1
                    if (!connectedOnce && consecutiveMisses >= 8) || (connectedOnce && consecutiveMisses >= 12) {
                        break pollLoop
                    }
                case .disconnected:
                    // Connect refused: IINA has quit (or crashed and left the socket file behind).
                    consecutiveDisconnects += 1
                    consecutiveMisses += 1
                    if (!connectedOnce && consecutiveMisses >= 8) || (connectedOnce && consecutiveDisconnects >= 3) {
                        break pollLoop
                    }
                }
                Thread.sleep(forTimeInterval: 3.0)
            }

            if connectedOnce && (lastPos > 2 || reachedEof) {
                let finalCompleted = lastPartIsFinal && (reachedEof || self.isNearCompletion(pos: lastPos, dur: lastDur))
                let finalPos = finalCompleted && lastDur > 0 ? max(lastPos, lastDur) : lastPos
                self.postLibraryProgress(itemId: itemId, pos: finalPos, dur: lastDur, completed: finalCompleted ? true : nil, ipcPath: sockPath, event: "stop", partIndex: lastPart)
                DispatchQueue.main.async { [weak self] in
                    self?.webView?.evaluateJavaScript("window.__mediahubProgressUpdated && window.__mediahubProgressUpdated();", completionHandler: nil)
                }
            }
            unlink(sockPath)
        }
    }

    /// Per-user 0700 directory for mpv IPC sockets, /tmp/mediahub-<uid>, matching ipcSocketDir() in server/src/player.ts.
    /// Returns nil when that path is not a real directory owned by this user (for example another account made it).
    private func mpvSocketDir() -> String? {
        let uid = getuid()
        let dir = "/tmp/mediahub-\(uid)"
        if mkdir(dir, 0o700) != 0 && errno != EEXIST { return nil }
        var st = stat()
        guard lstat(dir, &st) == 0, (st.st_mode & S_IFMT) == S_IFDIR, st.st_uid == uid else { return nil }
        if (st.st_mode & 0o077) != 0 && chmod(dir, 0o700) != 0 { return nil }
        return dir
    }

    private enum MpvNumberProbe {
        case value(Double)
        case transientMiss
        case disconnected
    }

    private func isNearCompletion(pos: Double, dur: Double) -> Bool {
        guard dur > 60 else { return false }
        if pos / dur >= 0.88 { return true }
        if dur >= 1200 && (dur - pos) <= 180 { return true }
        return false
    }

    private func queryMpvPropertyRaw(socketPath: String, prop: String) -> (connected: Bool, data: Any?) {
        return mpvRequest(socketPath: socketPath, command: ["get_property", prop])
    }

    /// Sends one mpv IPC command (for example ["seek", 120, "absolute"]) and returns its data on success.
    private func mpvRequest(socketPath: String, command: [Any]) -> (connected: Bool, data: Any?) {
        guard JSONSerialization.isValidJSONObject(command),
              let cmdData = try? JSONSerialization.data(withJSONObject: command),
              let cmdJson = String(data: cmdData, encoding: .utf8) else { return (false, nil) }
        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { return (false, nil) }
        defer { close(fd) }

        var tv = timeval(tv_sec: 1, tv_usec: 200_000)
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
        setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))

        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        let pathBytes = Array(socketPath.utf8CString)
        guard pathBytes.count <= MemoryLayout.size(ofValue: addr.sun_path) else { return (false, nil) }
        withUnsafeMutablePointer(to: &addr.sun_path.0) { ptr in
            ptr.update(from: pathBytes, count: pathBytes.count)
        }

        let res = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        guard res == 0 else { return (false, nil) }

        let reqId = Int.random(in: 1000...999999)
        let cmd = "{\"command\":\(cmdJson),\"request_id\":\(reqId)}\n"
        let written = cmd.withCString { write(fd, $0, strlen($0)) }
        guard written > 0 else { return (false, nil) }

        var collected = Data()
        var buf = [UInt8](repeating: 0, count: 2048)
        for _ in 0..<12 {
            let n = read(fd, &buf, buf.count)
            if n <= 0 { break }
            collected.append(contentsOf: buf.prefix(n))
            if let raw = String(data: collected, encoding: .utf8) {
                for line in raw.split(separator: "\n") {
                    guard let data = line.data(using: .utf8),
                          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { continue }
                    if obj["event"] != nil && obj["request_id"] == nil { continue }
                    if let rid = (obj["request_id"] as? NSNumber)?.intValue, rid != reqId { continue }
                    if let errStr = obj["error"] as? String {
                        if errStr == "success" {
                            return (true, obj["data"])
                        }
                        return (true, nil)
                    }
                }
            }
        }
        return (true, nil)
    }

    private func queryMpvNumber(socketPath: String, prop: String) -> MpvNumberProbe {
        let res = queryMpvPropertyRaw(socketPath: socketPath, prop: prop)
        if !res.connected { return .disconnected }
        if let num = res.data as? NSNumber, !(res.data is Bool) {
            return .value(num.doubleValue)
        }
        return .transientMiss
    }

    private func queryMpvBool(socketPath: String, prop: String) -> Bool? {
        let res = queryMpvPropertyRaw(socketPath: socketPath, prop: prop)
        guard res.connected else { return nil }
        if let b = res.data as? Bool { return b }
        if let num = res.data as? NSNumber { return num.boolValue }
        return nil
    }

    private func postLibraryProgress(itemId: String, pos: Double, dur: Double, completed: Bool? = nil, ipcPath: String, event: String? = nil, partIndex: Int? = nil) {
        guard let url = URL(string: "\(apiBase)/api/hub/library/progress") else { return }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        // The daemon refuses local POSTs without the session secret (SEC-10).
        if let session = readLocalSession() {
            req.setValue(session, forHTTPHeaderField: "X-MediaHub-Session")
        }
        var payload: [String: Any] = [
            "itemId": itemId,
            "positionSec": Int(pos),
            "durationSec": Int(dur),
            "source": "iina",
            "ipcPath": ipcPath,
        ]
        if let c = completed {
            payload["completed"] = c
        }
        // COR-12: parts of a multi-file audiobook share one itemId; the hub turns (part, offset) into a book position.
        if let part = partIndex {
            payload["partIndex"] = part
        }
        // "pause" | "seek" | "stop": the hub pushes tagged posts to peers at once and coalesces plain ticks.
        if let event = event {
            payload["event"] = event
        }
        req.httpBody = try? JSONSerialization.data(withJSONObject: payload)
        URLSession.shared.dataTask(with: req).resume()
    }

    // MARK: - WKScriptMessageHandler

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard isHubMainFrame(message.frameInfo),
              let body = message.body as? [String: Any],
              let action = body["action"] as? String else { return }

        switch action {
        case "playInIINA":
            handlePlayInIINA(body)
        case "revealInFinder":
            if let fp = body["filePath"] as? String, isExistingAbsoluteFile(fp) {
                NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: fp)])
            }
        case "launchGame":
            handleLaunchGame(body)
        case "openWindow":
            if let uStr = body["url"] as? String,
               let url = URL(string: uStr),
               let scheme = url.scheme?.lowercased(),
               scheme == "http" || scheme == "https" {
                let title = body["title"] as? String ?? "Window"
                let ctrl = PopoutWindowController(url: url, title: title)
                ctrl.onClose = { [weak self] closed in
                    self?.popouts.removeAll { $0 === closed }
                }
                popouts.append(ctrl)
            }
        default:
            break
        }
    }

    // MARK: - WKNavigationDelegate

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.allow)
            return
        }
        let scheme = url.scheme?.lowercased() ?? ""
        if scheme == "iina" || scheme == "magnet" {
            NSWorkspace.shared.open(url)
            decisionHandler(.cancel)
            return
        }
        let isMain = navigationAction.targetFrame?.isMainFrame ?? true
        if isMain {
            if scheme == "http" || scheme == "https" {
                if isHubURL(url) {
                    decisionHandler(.allow)
                } else {
                    NSWorkspace.shared.open(url)
                    decisionHandler(.cancel)
                }
                return
            }
            if scheme == "about" {
                decisionHandler(.allow)
                return
            }
            decisionHandler(.cancel)
            return
        }
        if scheme == "http" || scheme == "https" || scheme == "about" || scheme == "blob" || scheme == "data" {
            decisionHandler(.allow)
        } else {
            decisionHandler(.cancel)
        }
    }

    // MARK: - Non-Interactive Verification Dump Hook

    private func scheduleVerifyDump(to dumpPath: String) {
        DispatchQueue.main.asyncAfter(deadline: .now() + 4.5) { [weak self] in
            guard let self = self else { return }
            let js = "JSON.stringify({title: document.title, href: location.href, text: (document.body.innerText || '').slice(0, 4500)})"
            self.webView.evaluateJavaScript(js) { res, err in
                let out = (res as? String) ?? "ERROR: \(String(describing: err))"
                try? out.write(toFile: dumpPath, atomically: true, encoding: .utf8)
                NSApp.terminate(nil)
            }
        }
    }
}

let app = NSApplication.shared
let delegate = MediaHubAppDelegate()
app.delegate = delegate
app.run()
