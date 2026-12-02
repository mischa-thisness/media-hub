import SwiftUI

struct PairingView: View {
    @EnvironmentObject private var hub: HubClient
    @StateObject private var discovery = LanDiscovery()

    @State private var selectedUrl: String = ""
    @State private var customUrl: String = ""
    @State private var pinCode: String = ""
    @State private var pairing = false
    @State private var errorMsg: String?

    var body: some View {
        ZStack {
            CinemaCanvas()

            HStack(spacing: 70) {
                // Left: Brand & Auto-Discovered Hubs on Home Wi-Fi
                VStack(alignment: .leading, spacing: 28) {
                    HStack(spacing: 16) {
                        Image(systemName: "play.rectangle.fill")
                            .font(.system(size: 52))
                            .foregroundStyle(LinearGradient(colors: [.indigo, .cyan], startPoint: .topLeading, endPoint: .bottomTrailing))
                        VStack(alignment: .leading, spacing: 4) {
                            Text("MediaHub")
                                .font(.system(size: 46, weight: .heavy))
                                .foregroundStyle(.white)
                            Text("Apple TV 4K · Legion & MacBook Cinema")
                                .font(.headline)
                                .foregroundStyle(.white.opacity(0.65))
                        }
                    }

                    Text("1. Choose your MediaHub server on Wi-Fi (or enter a Tailscale URL):")
                        .font(.title3)
                        .foregroundStyle(.white.opacity(0.92))

                    if discovery.isScanning && discovery.discoveredHubs.isEmpty {
                        HStack(spacing: 14) {
                            ProgressView()
                            Text("Scanning local Wi-Fi for Legion & MacBook...")
                                .foregroundStyle(.white.opacity(0.68))
                        }
                        .padding(.vertical, 12)
                    } else if discovery.discoveredHubs.isEmpty {
                        Text("No hubs auto-discovered yet. Ensure MediaHub is running on your PC or Mac, or enter its LAN/Tailscale URL on the right.")
                            .font(.callout)
                            .foregroundStyle(.white.opacity(0.68))
                    } else {
                        VStack(spacing: 14) {
                            ForEach(discovery.discoveredHubs) { found in
                                let url = found.lanUrl ?? found.tailscaleUrl ?? ""
                                let isSelected = selectedUrl == url
                                Button {
                                    selectedUrl = url
                                    customUrl = url
                                } label: {
                                    HStack {
                                        VStack(alignment: .leading, spacing: 4) {
                                            HStack(spacing: 10) {
                                                Image(systemName: found.os == "win32" ? "desktopcomputer" : "laptopcomputer")
                                                Text(found.nodeLabel)
                                                    .font(.headline.bold())
                                                if found.pairingActive == true {
                                                    PosterBadge(text: "PIN Ready", icon: "checkmark.circle.fill", style: .watched)
                                                }
                                            }
                                            Text(url)
                                                .font(.caption)
                                                .opacity(0.75)
                                        }
                                        Spacer()
                                        if isSelected {
                                            Image(systemName: "checkmark.circle.fill")
                                                .font(.title3)
                                        }
                                    }
                                    .padding(20)
                                    .frame(maxWidth: .infinity)
                                }
                                .buttonStyle(TvRowCardStyle(isSelected: isSelected))
                            }
                        }
                    }

                    Button {
                        discovery.scan()
                    } label: {
                        Label("Rescan Wi-Fi Network", systemImage: "arrow.clockwise")
                            .font(.callout.bold())
                    }
                    .buttonStyle(TvPillButtonStyle())
                }
                .frame(maxWidth: 720, alignment: .leading)

                // Right: 6-Digit Pairing PIN Entry
                VStack(alignment: .leading, spacing: 24) {
                    Text("2. Enter 6-Digit Pairing PIN")
                        .font(.title2.bold())
                        .foregroundStyle(.white)

                    Text("Open MediaHub on your Mac or PC → Downloads → Organizer & Storage → click \"Pair Apple TV (6-Digit PIN)\". Pairing once auto-configures both Legion & MacBook.")
                        .font(.callout)
                        .foregroundStyle(.white.opacity(0.70))

                    TextField("Hub URL (e.g. http://192.168.1.50:3101)", text: $customUrl)
                        .textContentType(.URL)
                        .autocorrectionDisabled()

                    TextField("6-Digit PIN (e.g. 482917)", text: $pinCode)
                        .keyboardType(.numberPad)

                    if let errorMsg {
                        Text(errorMsg)
                            .font(.callout)
                            .foregroundStyle(.red)
                    }

                    Button {
                        Task { await submitPair() }
                    } label: {
                        HStack(spacing: 10) {
                            if pairing { ProgressView() }
                            Text(pairing ? "Pairing..." : "Pair Apple TV")
                                .font(.headline.bold())
                        }
                        .frame(minWidth: 260)
                    }
                    .buttonStyle(TvPillButtonStyle(prominent: true))
                    .disabled(pairing || customUrl.trimmingCharacters(in: .whitespaces).isEmpty || pinCode.filter(\.isNumber).count != 6)
                }
                .padding(40)
                .background(Color.white.opacity(0.06))
                .overlay(RoundedRectangle(cornerRadius: 24).stroke(Color.white.opacity(0.12), lineWidth: 1))
                .cornerRadius(24)
                .frame(maxWidth: 680)
            }
            .padding(60)
        }
        .onAppear {
            discovery.scan()
        }
        .onChange(of: discovery.discoveredHubs) { _, list in
            if customUrl.isEmpty, let first = list.first, let u = first.lanUrl ?? first.tailscaleUrl {
                selectedUrl = u
                customUrl = u
            }
        }
    }

    private func submitPair() async {
        pairing = true
        errorMsg = nil
        do {
            try await hub.claimPin(hubURL: customUrl, pin: pinCode)
        } catch {
            errorMsg = error.localizedDescription
        }
        pairing = false
    }
}
