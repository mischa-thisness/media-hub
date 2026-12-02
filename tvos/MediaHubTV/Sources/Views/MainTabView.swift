import SwiftUI

struct MainTabView: View {
    @EnvironmentObject private var hub: HubClient
    @State private var selectedTab = 0

    var body: some View {
        ZStack(alignment: .bottom) {
            CinemaCanvas()

            TabView(selection: $selectedTab) {
                HomeView()
                    .tabItem { Label("Home", systemImage: "house.fill") }
                    .tag(0)

                DiscoverView()
                    .tabItem { Label("Discover", systemImage: "safari.fill") }
                    .tag(1)

                LibraryView()
                    .tabItem { Label("Library", systemImage: "film.stack.fill") }
                    .tag(2)

                SearchView()
                    .tabItem { Label("Search", systemImage: "magnifyingglass") }
                    .tag(3)

                DownloadsView()
                    .tabItem { Label("Downloads", systemImage: "arrow.down.circle.fill") }
                    .tag(4)

                SettingsView()
                    .tabItem { Label("Settings", systemImage: "gearshape.fill") }
                    .tag(5)
            }
            .tint(Color(red: 0.42, green: 0.48, blue: 1.0))

            if let toast = hub.toastMessage {
                Text(toast)
                    .font(.callout.bold())
                    .foregroundStyle(.white)
                    .padding(.horizontal, 28)
                    .padding(.vertical, 14)
                    .background(Capsule().fill(.ultraThinMaterial))
                    .overlay(Capsule().strokeBorder(Color(red: 0.42, green: 0.56, blue: 1.0).opacity(0.80), lineWidth: 1.5))
                    .shadow(color: .black.opacity(0.50), radius: 18, y: 8)
                    .padding(.bottom, 40)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        .sheet(item: $hub.deepLinkDetailTarget) { target in
            DetailView(target: target)
                .environmentObject(hub)
        }
        .fullScreenCover(item: $hub.activePlayback) { req in
            PlayerView(request: req)
                .id(req.id)
                .environmentObject(hub)
                .ignoresSafeArea()
        }
    }
}
