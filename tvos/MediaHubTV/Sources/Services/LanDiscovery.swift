import Darwin
import Foundation
import Network

@MainActor
final class LanDiscovery: ObservableObject {
    @Published var discoveredHubs: [DiscoveredLanHub] = []
    @Published var isScanning = false

    private var bonjourBrowser: NWBrowser?

    func scan() {
        isScanning = true
        discoveredHubs = []

        // 1. UDP Broadcast Discovery (:3102) — discovers both Windows (Legion) & macOS (MacBook) hubs immediately!
        Task.detached(priority: .userInitiated) { [weak self] in
            let udpResults = Self.probeUdpDiscovery(port: 3102, waitSeconds: 2.2)
            await MainActor.run {
                guard let self else { return }
                for hub in udpResults {
                    self.mergeHub(hub)
                }
                self.isScanning = false
            }
        }

        // 2. Native Apple Bonjour (_mediahub._tcp) browser for macOS hubs
        startBonjourBrowser()
    }

    func stop() {
        bonjourBrowser?.cancel()
        bonjourBrowser = nil
        isScanning = false
    }

    private func mergeHub(_ hub: DiscoveredLanHub) {
        if let idx = discoveredHubs.firstIndex(where: { $0.nodeName == hub.nodeName || ($0.lanUrl != nil && $0.lanUrl == hub.lanUrl) }) {
            discoveredHubs[idx] = hub
        } else {
            discoveredHubs.append(hub)
        }
    }

    private func startBonjourBrowser() {
        bonjourBrowser?.cancel()
        let params = NWParameters.tcp
        let browser = NWBrowser(for: .bonjour(type: "_mediahub._tcp", domain: "local."), using: params)
        browser.browseResultsChangedHandler = { [weak self] results, _ in
            for res in results {
                if case .service(let name, _, _, _) = res.endpoint {
                    let conn = NWConnection(to: res.endpoint, using: .tcp)
                    conn.stateUpdateHandler = { state in
                        if case .ready = state {
                            if let remote = conn.currentPath?.remoteEndpoint,
                               case .hostPort(let host, let port) = remote {
                                let hostStr = "\(host)".components(separatedBy: "%").first ?? ""
                                if !hostStr.isEmpty {
                                    let cleanLabel = name
                                        .replacingOccurrences(of: "MediaHub (", with: "")
                                        .replacingOccurrences(of: ")", with: "")
                                    let hub = DiscoveredLanHub(
                                        service: "mediahub-tv",
                                        nodeName: cleanLabel.lowercased().replacingOccurrences(of: " ", with: "-"),
                                        nodeLabel: cleanLabel,
                                        os: "darwin",
                                        tvPort: Int(port.rawValue),
                                        lanUrl: "http://\(hostStr):\(port.rawValue)",
                                        tailscaleUrl: nil,
                                        pairingActive: nil
                                    )
                                    Task { @MainActor in
                                        self?.mergeHub(hub)
                                    }
                                }
                            }
                            conn.cancel()
                        } else if case .failed(_) = state {
                            conn.cancel()
                        }
                    }
                    conn.start(queue: .global(qos: .utility))
                }
            }
        }
        browser.start(queue: .global(qos: .utility))
        bonjourBrowser = browser
    }

    nonisolated private static func probeUdpDiscovery(port: UInt16, waitSeconds: Double) -> [DiscoveredLanHub] {
        let fd = socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP)
        guard fd >= 0 else { return [] }
        defer { close(fd) }

        var broadcast: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_BROADCAST, &broadcast, socklen_t(MemoryLayout<Int32>.size))

        var tv = timeval(tv_sec: 0, tv_usec: 350_000)
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))

        var dest = sockaddr_in()
        dest.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        dest.sin_family = sa_family_t(AF_INET)
        dest.sin_port = port.bigEndian
        dest.sin_addr.s_addr = UInt32(0xFFFF_FFFF)

        let msg = Array("MEDIAHUB_DISCOVER_V1".utf8)
        for _ in 0..<2 {
            _ = withUnsafePointer(to: &dest) { ptr in
                ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                    sendto(fd, msg, msg.count, 0, sa, socklen_t(MemoryLayout<sockaddr_in>.size))
                }
            }
            usleep(120_000)
        }

        var found: [DiscoveredLanHub] = []
        var buf = [UInt8](repeating: 0, count: 4096)
        let deadline = Date().addingTimeInterval(waitSeconds)
        let decoder = JSONDecoder()

        while Date() < deadline {
            var src = sockaddr_in()
            var srcLen = socklen_t(MemoryLayout<sockaddr_in>.size)
            let n = withUnsafeMutablePointer(to: &src) { ptr in
                ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                    recvfrom(fd, &buf, buf.count, 0, sa, &srcLen)
                }
            }
            if n <= 0 { continue }
            let data = Data(buf.prefix(n))
            if let hub = try? decoder.decode(DiscoveredLanHub.self, from: data) {
                if !found.contains(where: { $0.nodeName == hub.nodeName }) {
                    found.append(hub)
                }
            }
        }
        return found
    }
}
