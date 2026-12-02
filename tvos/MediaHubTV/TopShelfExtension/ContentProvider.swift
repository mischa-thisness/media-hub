import Darwin
import Foundation
import TVServices

final class ContentProvider: TVTopShelfContentProvider {
    private struct BeaconPayload: Decodable {
        let lanUrl: String?
        let nodeLabel: String?
    }

    private struct TopShelfEntry: Decodable {
        let id: String
        let title: String
        let subtitle: String?
        let poster: String?
        let backdrop: String?
        let progressPct: Int?
        let sourceLabel: String?
        let isUpNext: Bool?
        let canDirectPlay: Bool?
    }

    private struct TopShelfFeed: Decodable {
        let ok: Bool?
        let upNext: [TopShelfEntry]?
        let library: [TopShelfEntry]?
    }

    override func loadTopShelfContent() async -> (any TVTopShelfContent)? {
        let hubUrls = await Task.detached(priority: .userInitiated) {
            Self.discoverLanHubUrls(port: 3102, waitSeconds: 1.4)
        }.value

        guard !hubUrls.isEmpty else { return nil }

        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = 3.0
        cfg.timeoutIntervalForResource = 5.0
        let session = URLSession(configuration: cfg)

        for base in hubUrls {
            guard let url = URL(string: "\(base)/api/hub/tv/topshelf") else { continue }
            do {
                let (data, resp) = try await session.data(from: url)
                guard (resp as? HTTPURLResponse)?.statusCode == 200 else { continue }
                let feed = try JSONDecoder().decode(TopShelfFeed.self, from: data)
                var sections: [TVTopShelfItemCollection<TVTopShelfSectionedItem>] = []

                if let upNext = feed.upNext, !upNext.isEmpty {
                    let items = upNext.prefix(8).map { makeItem(from: $0, preferBackdrop: true) }
                    let sec = TVTopShelfItemCollection(items: items)
                    sec.title = "Up Next · MediaHub"
                    sections.append(sec)
                }

                if let library = feed.library, !library.isEmpty {
                    let items = library.prefix(10).map { makeItem(from: $0, preferBackdrop: false) }
                    let sec = TVTopShelfItemCollection(items: items)
                    sec.title = "In Your Library"
                    sections.append(sec)
                }

                if !sections.isEmpty {
                    return TVTopShelfSectionedContent(sections: sections)
                }
            } catch {
                continue
            }
        }

        return nil
    }

    private func makeItem(from entry: TopShelfEntry, preferBackdrop: Bool) -> TVTopShelfSectionedItem {
        let item = TVTopShelfSectionedItem(identifier: entry.id)
        item.title = entry.title
        item.imageShape = preferBackdrop ? .hdtv : .poster

        let imgStr = preferBackdrop ? (entry.backdrop ?? entry.poster) : (entry.poster ?? entry.backdrop)
        if let imgStr, let imgURL = URL(string: imgStr) {
            item.setImageURL(imgURL, for: .screenScale1x)
            item.setImageURL(imgURL, for: .screenScale2x)
        }

        let encId = entry.id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? entry.id
        if let detailURL = URL(string: "mediahubtv://detail/\(encId)") {
            item.displayAction = TVTopShelfAction(url: detailURL)
        }
        if entry.canDirectPlay == true, let playURL = URL(string: "mediahubtv://play/\(encId)") {
            item.playAction = TVTopShelfAction(url: playURL)
            if entry.isUpNext == true {
                item.displayAction = TVTopShelfAction(url: playURL)
            }
        }
        return item
    }

    private static func discoverLanHubUrls(port: UInt16, waitSeconds: Double) -> [String] {
        let fd = socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP)
        guard fd >= 0 else { return [] }
        defer { close(fd) }

        var broadcast: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_BROADCAST, &broadcast, socklen_t(MemoryLayout<Int32>.size))

        var tv = timeval(tv_sec: 0, tv_usec: 250_000)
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
            usleep(80_000)
        }

        var urls: [String] = []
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
            if let beacon = try? decoder.decode(BeaconPayload.self, from: data),
               let lan = beacon.lanUrl, !lan.isEmpty, !urls.contains(lan) {
                urls.append(lan.trimmingCharacters(in: CharacterSet(charactersIn: "/")))
            }
        }
        return urls
    }
}
