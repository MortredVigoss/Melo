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

extension View {
    /// The 44 pt area a finger needs, around a label that keeps its drawn size.
    /// Use it inside a button's label: a frame outside the button only adds empty space.
    func touchTarget(alignment: Alignment = .center) -> some View {
        frame(minWidth: 44, minHeight: 44, alignment: alignment).contentShape(Rectangle())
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
