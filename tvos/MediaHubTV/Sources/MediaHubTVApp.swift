import SwiftUI

@main
struct MediaHubTVApp: App {
    @StateObject private var hub = HubClient()

    var body: some Scene {
        WindowGroup {
            Group {
                if hub.isPaired {
                    MainTabView()
                } else {
                    PairingView()
                }
            }
            .environmentObject(hub)
            .preferredColorScheme(.dark)
            .onOpenURL { url in
                hub.handleDeepLink(url)
            }
        }
    }
}
