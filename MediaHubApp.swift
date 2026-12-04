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
    private var hubOrigin = "http://localhost:3100"
    private var apiBase = "http://127.0.0.1:3100"
    private var remoteMode = false
    private var remoteLabel = "Remote Hub"

    func applicationDidFinishLaunching(_ notification: Notification) {
        resolveHubTarget()
        if !remoteMode {
            ensureDaemonsReady()
        }
        setupMenuBar()
        setupMainWindow()

        let verifyDump = ProcessInfo.processInfo.environment["ARR_VERIFY_DUMP_PATH"]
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

    private func probeHealthSync(_ base: String, timeoutSec: TimeInterval) -> Bool {
        let clean = base.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard let url = URL(string: "\(clean)/api/hub/health") else { return false }
        let sem = DispatchSemaphore(value: 0)
        var healthy = false
        var req = URLRequest(url: url)
        req.timeoutInterval = timeoutSec
        URLSession.shared.dataTask(with: req) { _, resp, _ in
            if let http = resp as? HTTPURLResponse, http.statusCode == 200 {
                healthy = true
            }
            sem.signal()
        }.resume()
        _ = sem.wait(timeout: .now() + timeoutSec + 0.25)
        return healthy
    }

    private func resolveHubTarget() {
        if let envUrl = ProcessInfo.processInfo.environment["MEDIAHUB_URL"], !envUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            let clean = envUrl.trimmingCharacters(in: .whitespacesAndNewlines).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
            hubOrigin = clean
            apiBase = clean
            remoteMode = !isLoopbackUrl(clean)
            return
        }
        let cfgUrl = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".config/media-hub/mode.json")
        guard let data = try? Data(contentsOf: cfgUrl),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return
        }
        let mode = (obj["mode"] as? String ?? "local").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard mode == "zima" || mode == "remote" else { return }

        let lanUrl = ((obj["remoteLanUrl"] as? String) ?? (obj["zimaLanUrl"] as? String) ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let tsUrl = ((obj["remoteTailscaleUrl"] as? String) ?? (obj["zimaTailscaleUrl"] as? String) ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard !lanUrl.isEmpty || !tsUrl.isEmpty else { return }

        remoteMode = true
        if let lbl = obj["label"] as? String, !lbl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            remoteLabel = lbl.trimmingCharacters(in: .whitespacesAndNewlines)
        }

        if !lanUrl.isEmpty && probeHealthSync(lanUrl, timeoutSec: 1.2) {
            hubOrigin = lanUrl
            apiBase = lanUrl
        } else if !tsUrl.isEmpty && probeHealthSync(tsUrl, timeoutSec: 2.5) {
            hubOrigin = tsUrl
            apiBase = tsUrl
        } else {
            hubOrigin = !lanUrl.isEmpty ? lanUrl : tsUrl
            apiBase = hubOrigin
        }
    }

    private func isLoopbackUrl(_ raw: String) -> Bool {
        guard let host = URL(string: raw)?.host?.lowercased() else { return true }
        return host == "localhost" || host == "127.0.0.1" || host == "::1"
    }

    private func isAllowedHubHost(_ host: String) -> Bool {
        let low = host.lowercased()
        if low == "localhost" || low == "127.0.0.1" { return true }
        if let activeHost = URL(string: hubOrigin)?.host?.lowercased(), low == activeHost {
            return true
        }
        return false
    }

    private func ensureDaemonsReady() {
        if !probeHealthSync("http://127.0.0.1:3100", timeoutSec: 1.0) {
            let p = Process()
            p.executableURL = URL(fileURLWithPath: "/bin/launchctl")
            p.arguments = ["kickstart", "-k", "gui/\(getuid())/com.mediahub.daemon"]
            try? p.run()
            p.waitUntilExit()
            Thread.sleep(forTimeInterval: 1.0)
        }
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
        window.title = remoteMode ? "MediaHub — \(remoteLabel)" : "MediaHub"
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
        webView.reload()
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

    // MARK: - Universal Local-File IINA Playback + Real-Time Two-Way mpv IPC Sync

    private func isAllowedStreamURL(_ raw: String) -> Bool {
        guard let url = URL(string: raw),
              let scheme = url.scheme?.lowercased(),
              (scheme == "http" || scheme == "https"),
              let host = url.host?.lowercased(),
              isAllowedHubHost(host) else {
            return false
        }
        return url.path.hasPrefix("/api/hub/peer/stream/") || url.path.hasPrefix("/api/hub/file/")
    }

    private func isAllowedSubtitleURL(_ raw: String) -> Bool {
        if FileManager.default.fileExists(atPath: raw) { return true }
        guard let url = URL(string: raw),
              let scheme = url.scheme?.lowercased(),
              (scheme == "http" || scheme == "https"),
              let host = url.host?.lowercased(),
              isAllowedHubHost(host) else {
            return false
        }
        return url.path.hasPrefix("/api/hub/peer/sub/") || url.path.hasPrefix("/api/hub/sub/")
    }

    private func handlePlayInIINA(_ body: [String: Any]) {
        let itemId = body["itemId"] as? String ?? ""
        let filePath = body["filePath"] as? String ?? ""
        let files = (body["files"] as? [String])?.filter { !$0.isEmpty } ?? (filePath.isEmpty ? [] : [filePath])
        let subtitles = (body["subtitles"] as? [String])?.filter { !$0.isEmpty } ?? []
        let title = body["title"] as? String ?? "MediaHub"
        let resumeSec = (body["resumeSec"] as? NSNumber)?.intValue ?? 0

        guard let primaryFile = files.first,
              (isAllowedStreamURL(primaryFile) || FileManager.default.fileExists(atPath: primaryFile)) else {
            notifyToast("Media file not found on disk or peer stream unreachable — try rescanning Library.")
            return
        }

        let cliPath = "/Applications/IINA.app/Contents/MacOS/iina-cli"
        guard FileManager.default.isExecutableFile(atPath: cliPath) else {
            if let u = URL(string: primaryFile), isAllowedStreamURL(primaryFile) {
                NSWorkspace.shared.open(u)
            } else {
                NSWorkspace.shared.open(URL(fileURLWithPath: primaryFile))
            }
            return
        }

        let safeId = (itemId.isEmpty ? "media" : itemId).filter { $0.isLetter || $0.isNumber || $0 == "_" || $0 == "-" }
        let sockPath = "/tmp/mediahub-iina-\(safeId)-\(Int(Date().timeIntervalSince1970)).sock"
        unlink(sockPath)

        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: cliPath)
        proc.standardInput = FileHandle.nullDevice
        var args = [
            "--no-stdin",
            "--mpv-input-ipc-server=\(sockPath)",
            "--mpv-force-media-title=\(title)",
        ]
        if resumeSec > 5 {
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
        guard !itemId.isEmpty else { return }
        DispatchQueue.global(qos: .utility).async {
            var lastPos: Double = Double(resumeSec)
            var lastDur: Double = 0
            var reachedEof = false
            var connectedOnce = false
            var consecutiveMisses = 0
            var consecutiveDisconnects = 0

            for _ in 0..<25 {
                if FileManager.default.fileExists(atPath: sockPath) { break }
                Thread.sleep(forTimeInterval: 0.35)
            }

            while FileManager.default.fileExists(atPath: sockPath) {
                let probe = self.queryMpvNumber(socketPath: sockPath, prop: "time-pos")
                switch probe {
                case .value(let pos):
                    connectedOnce = true
                    consecutiveMisses = 0
                    consecutiveDisconnects = 0
                    lastPos = pos
                    if case .value(let d) = self.queryMpvNumber(socketPath: sockPath, prop: "duration"), d > 0 {
                        lastDur = d
                    }
                    if let eof = self.queryMpvBool(socketPath: sockPath, prop: "eof-reached"), eof {
                        reachedEof = true
                    }
                    let doneNow = reachedEof || self.isNearCompletion(pos: lastPos, dur: lastDur)
                    self.postLibraryProgress(itemId: itemId, pos: lastPos, dur: lastDur, completed: doneNow ? true : nil, ipcPath: sockPath)
                case .transientMiss:
                    // Seek / buffer / async event burst — do NOT abort progress tracking on a transient hiccup!
                    if let eof = self.queryMpvBool(socketPath: sockPath, prop: "eof-reached"), eof {
                        reachedEof = true
                    }
                    consecutiveMisses += 1
                    if (!connectedOnce && consecutiveMisses >= 8) || (connectedOnce && consecutiveMisses >= 12) {
                        break
                    }
                case .disconnected:
                    consecutiveDisconnects += 1
                    consecutiveMisses += 1
                    if (!connectedOnce && consecutiveMisses >= 8) || (connectedOnce && consecutiveDisconnects >= 3) {
                        break
                    }
                }
                Thread.sleep(forTimeInterval: 3.0)
            }

            if connectedOnce && (lastPos > 2 || reachedEof) {
                let finalCompleted = reachedEof || self.isNearCompletion(pos: lastPos, dur: lastDur)
                let finalPos = finalCompleted && lastDur > 0 ? max(lastPos, lastDur) : lastPos
                self.postLibraryProgress(itemId: itemId, pos: finalPos, dur: lastDur, completed: finalCompleted ? true : nil, ipcPath: sockPath)
                DispatchQueue.main.async { [weak self] in
                    self?.webView?.evaluateJavaScript("window.__mediahubProgressUpdated && window.__mediahubProgressUpdated();", completionHandler: nil)
                }
            }
            unlink(sockPath)
        }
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
        let cmd = "{\"command\":[\"get_property\",\"\(prop)\"],\"request_id\":\(reqId)}\n"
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

    private func postLibraryProgress(itemId: String, pos: Double, dur: Double, completed: Bool? = nil, ipcPath: String) {
        guard let url = URL(string: "\(apiBase)/api/hub/library/progress") else { return }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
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
        req.httpBody = try? JSONSerialization.data(withJSONObject: payload)
        URLSession.shared.dataTask(with: req).resume()
    }

    // MARK: - WKScriptMessageHandler

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any],
              let action = body["action"] as? String else { return }

        switch action {
        case "playInIINA":
            handlePlayInIINA(body)
        case "revealInFinder":
            if let fp = body["filePath"] as? String, !fp.isEmpty, FileManager.default.fileExists(atPath: fp) {
                NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: fp)])
            }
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
                let host = url.host?.lowercased() ?? ""
                if isAllowedHubHost(host) {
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
