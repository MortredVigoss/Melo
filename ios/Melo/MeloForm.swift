import SwiftUI

private struct SmokeWorkspaceKey: EnvironmentKey {
    static let defaultValue = false
}

extension EnvironmentValues {
    var usesSmokeGlass: Bool {
        get { self[SmokeWorkspaceKey.self] }
        set { self[SmokeWorkspaceKey.self] = newValue }
    }
}

/// Shared by every app-owned sheet, including sheets opened from another sheet.
struct MeloSheetStack<Content: View>: View {
    @ViewBuilder let content: () -> Content

    var body: some View {
        NavigationStack {
            content()
        }
        .presentationBackground { SmokeSheetSurface() }
        .presentationDragIndicator(.visible)
        .environment(\.usesSmokeGlass, true)
        .preferredColorScheme(.dark)
        .foregroundStyle(MeloTheme.text, MeloTheme.muted, MeloTheme.soft)
        .tint(MeloTheme.gold)
    }
}

struct SmokeSheetSurface: View {
    @Environment(\.accessibilityReduceTransparency) private var opaque

    var body: some View {
        ZStack {
            if opaque {
                MeloTheme.smokeSheetOpaque
            } else {
                Rectangle().fill(.ultraThinMaterial)
                MeloTheme.smokeSheet
            }
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}

struct SmokeCardSurface: View {
    @Environment(\.accessibilityReduceTransparency) private var opaque

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: MeloTheme.cardRadius, style: .continuous)
        shape.fill(opaque ? MeloTheme.smokeCardOpaque : MeloTheme.smokeCard)
            .overlay {
                shape.strokeBorder(LinearGradient(colors: [MeloTheme.text.opacity(0.34), MeloTheme.smokeRim, MeloTheme.edgeSoft],
                                                  startPoint: .topLeading, endPoint: .bottomTrailing), lineWidth: 0.7)
            }
            .allowsHitTesting(false)
            .accessibilityHidden(true)
    }
}

struct SmokeControlStyle: ButtonStyle {
    @Environment(\.accessibilityReduceTransparency) private var opaque

    func makeBody(configuration: Configuration) -> some View {
        let fill = opaque ? MeloTheme.smokeControlOpaque : MeloTheme.smokeControl
        let pressed = opaque ? MeloTheme.smokeActiveOpaque : MeloTheme.smokeActive
        return configuration.label
            .font(.subheadline.weight(.medium))
            .foregroundStyle(MeloTheme.text)
            .padding(.horizontal, 15)
            .frame(minHeight: 44)
            .background(configuration.isPressed ? pressed : fill, in: Capsule())
            .overlay { Capsule().strokeBorder(MeloTheme.smokeRim, lineWidth: 0.7).allowsHitTesting(false) }
            .contentShape(Capsule())
    }
}

/// A fixed, inclined star cluster. Its constellation is compiled once per process;
/// scrolling a settings card needs no timer, WebView, or particle simulation.
struct SettingsSky: View {
    private struct Star {
        let position: CGPoint
        let diameter: CGFloat
        let opacity: Double
    }

    private static let stars: [Star] = {
        var seed: UInt64 = 20261128
        func sample() -> Double {
            seed = seed &* 6364136223846793005 &+ 1442695040888963407
            return Double(seed >> 11) / 9007199254740992
        }
        return (0..<480).map { index in
            let x = sample()
            let y = index < 340 ? 0.22 + (0.84 - x) * 0.34 + (sample() + sample() + sample() - 1.5) * 0.095 : sample()
            return Star(position: CGPoint(x: x, y: y), diameter: 0.45 + sample() * 1.05, opacity: 0.09 + sample() * 0.34)
        }
    }()

    @Environment(\.accessibilityReduceTransparency) private var opaque

    var body: some View {
        ZStack {
            MeloTheme.smokeSkyOpaque
            if !opaque { MeloTheme.smokeSky }
            Canvas { context, size in
                let center = CGPoint(x: size.width * 0.84, y: size.height * 0.22)
                var dust = context
                dust.translateBy(x: center.x, y: center.y)
                dust.rotate(by: .degrees(-26))
                dust.scaleBy(x: 1, y: 0.22)
                let radius = size.width * 0.58
                let cloud = Path(ellipseIn: CGRect(x: -radius, y: -radius, width: radius*2, height: radius*2))
                dust.fill(cloud, with: .radialGradient(Gradient(colors: [MeloTheme.gold.opacity(0.18), .clear]), center: .zero, startRadius: 0, endRadius: radius))
                for star in Self.stars {
                    let point = star.position
                    let rect = CGRect(x: point.x * size.width, y: point.y * size.height, width: star.diameter, height: star.diameter)
                    context.fill(Path(ellipseIn: rect), with: .color(MeloTheme.text.opacity(star.opacity)))
                }
            }
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}

/// Keep native rows, pickers and keyboard handling.
struct MeloForm<Content: View>: View {
    @Environment(\.accessibilityReduceTransparency) private var opaque
    @ViewBuilder let content: () -> Content
    var body: some View {
        Form { content().listRowBackground(opaque ? MeloTheme.smokeCardOpaque : MeloTheme.smokeCard) }
            .scrollContentBackground(.hidden)
            .tint(MeloTheme.gold)
    }
}
