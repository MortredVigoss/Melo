import SwiftUI
import WebKit
import ImageIO
import AudioToolbox

/// Local artwork, reused by the launch scene and the conversation background.
enum OpeningArtwork {
    static let directory = Bundle.main.resourceURL?.appendingPathComponent("opening", isDirectory: true)
    private static let cache: NSCache<NSString, CGImage> = {
        let images = NSCache<NSString, CGImage>()
        images.totalCostLimit = 24 * 1024 * 1024
        return images
    }()
    static func image(_ name: String, pixels: Int) -> CGImage? {
        let key = "\(name)-\(pixels)" as NSString
        if let existing = cache.object(forKey: key) { return existing }
        guard let url = directory?.appendingPathComponent(name + ".webp"),
              let source = CGImageSourceCreateWithURL(url as CFURL, nil) else { return nil }
        let options: [CFString: Any] = [kCGImageSourceCreateThumbnailFromImageAlways: true,
                                      kCGImageSourceThumbnailMaxPixelSize: pixels,
                                      kCGImageSourceShouldCacheImmediately: true]
        guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
        cache.setObject(image, forKey: key, cost: image.height * image.bytesPerRow)
        return image
    }
}

struct ConversationPortrait: View {
    let composing: Bool
    let pose: ConversationPose
    let tier: ReasoningAppearance
    var hero = false
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @AppStorage("melo.reduceMotion") private var workspaceReduceMotion = false

    var body: some View {
        GeometryReader { space in
            if space.size.height > 90 {
                let width = min(space.size.height * 0.90 * 204 / 129, space.size.width * (hero ? 1 : 0.92), hero ? 540 : 370)
                PortraitLayers(hero: hero, moving: scenePhase == .active && !reduceMotion && !workspaceReduceMotion, pose: pose, tier: tier)
                    .frame(width: width, height: width * 129 / 204)
                    .opacity(reduceTransparency ? 0.5 : composing ? 0.87 : 1)
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: hero ? .bottom : .bottomTrailing)
                    .padding(.trailing, hero ? 0 : 5)
            }
        }
        .accessibilityHidden(true).allowsHitTesting(false)
    }
}

private struct PortraitLayers: UIViewRepresentable {
    let hero: Bool
    let moving: Bool
    let pose: ConversationPose
    let tier: ReasoningAppearance
    func makeUIView(context: Context) -> PortraitView { PortraitView() }
    func updateUIView(_ view: PortraitView, context: Context) { view.setPresentation(moving: moving, pose: pose, tier: tier, hero: hero) }
    static func dismantleUIView(_ view: PortraitView, coordinator: ()) { view.setPresentation(moving: false, pose: .idle, tier: .medium) }
}

private final class PortraitView: UIView {
    private let left = CALayer(), right = CALayer(), bodyLayer = CALayer(), rim = CALayer()
    private let stars = ShoulderStars()
    private let poseRim = CALayer()
    private var requestedPose = ConversationPose.idle
    private var tier = ReasoningAppearance.medium
    private let tierPoster = CALayer()
    private var wantsMotion = false
    // Share decoded textures across chat switches.
    private var decodedPixels = 0
    override init(frame: CGRect) {
        super.init(frame: frame)
        isUserInteractionEnabled = false
        left.anchorPoint = CGPoint(x: 0.372, y: 0.341)
        right.anchorPoint = CGPoint(x: 0.628, y: 0.356)
        layer.addSublayer(stars.rear)
        for plane in [left,right,bodyLayer,rim] {
            plane.contentsGravity = .resizeAspect
            layer.addSublayer(plane)
        }
        tierPoster.contentsGravity = .resizeAspect
        tierPoster.opacity = 0.49
        tierPoster.isHidden = true
        layer.addSublayer(tierPoster)
        poseRim.contentsGravity = .resizeAspect
        poseRim.isHidden = true
        layer.addSublayer(poseRim)
        layer.addSublayer(stars.front)
        left.opacity = 0.51; right.opacity = 0.51; bodyLayer.opacity = 0.46; rim.opacity = 0.58
    }
    required init?(coder: NSCoder) { return nil }
    override func layoutSubviews() {
        super.layoutSubviews()
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        let displayScale = max(1, traitCollection.displayScale)
        let pixels = min(1632, max(384, Int(ceil(bounds.width * displayScale / 128)) * 128))
        if bounds.width > 0, pixels != decodedPixels {
            for (plane, name) in zip([left,right,bodyLayer,rim], ["hair-left","hair-right","portrait","rim"]) {
                plane.contentsScale = displayScale
                plane.contents = OpeningArtwork.image(name, pixels: pixels)
            }
            decodedPixels = pixels
        }
        for plane in [left,right,bodyLayer,rim] {
            plane.bounds = CGRect(origin: .zero, size: bounds.size)
            plane.position = CGPoint(x: bounds.width * plane.anchorPoint.x, y: bounds.height * plane.anchorPoint.y)
        }
        let side = bounds.height * (tier == .max ? 1 : 1.09)
        let bottom = bounds.height * (tier == .max ? 1 : 1.04)
        tierPoster.frame = CGRect(x: (bounds.width - side) / 2, y: bottom - side,
                                 width: side, height: side)
        poseRim.frame = tierPoster.frame
        CATransaction.commit()
        stars.update(size: bounds.size, moving: wantsMotion && window != nil)
    }
    override func didMoveToWindow() { super.didMoveToWindow(); syncMotion() }
    func setPresentation(moving: Bool, pose: ConversationPose, tier newTier: ReasoningAppearance, hero: Bool = false) {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        left.opacity = hero ? 1 : 0.51
        right.opacity = hero ? 1 : 0.51
        bodyLayer.opacity = hero ? 1 : 0.46
        tierPoster.opacity = hero ? 1 : 0.49
        CATransaction.commit()
        if tier != newTier || requestedPose != pose {
            let hasPlate = newTier != .medium || pose != .idle
            let name = "pose-" + newTier.rawValue + "-" + pose.rawValue
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            tierPoster.contents = hasPlate ? OpeningArtwork.image(name, pixels: 800) : nil
            poseRim.contents = newTier == .max ? OpeningArtwork.image(name + "-rim", pixels: 800) : nil
            poseRim.isHidden = newTier != .max
            tierPoster.isHidden = !hasPlate
            for plane in [left, right, bodyLayer, rim] { plane.isHidden = hasPlate }
            stars.setPoseVisible(hasPlate)
            stars.setTier(newTier)
            CATransaction.commit()
            if tier != newTier { setNeedsLayout() }
            tier = newTier
            requestedPose = pose
        }
        wantsMotion = moving
        syncMotion()
    }

    private func syncMotion() {
        let animate = wantsMotion && window != nil
        stars.update(size: bounds.size, moving: animate)
        pulse(poseRim, key: "opacity", from: 0.22, to: 0.82, seconds: 2.8, active: animate && tier == .max)
        pulse(poseRim, key: "transform.translation.y", from: 0, to: -1, seconds: 2.8, active: animate && tier == .max)
        pulse(tierPoster, key: "transform.translation.y", from: 0, to: -1, seconds: 4.6,
              active: animate && tier != .max && !tierPoster.isHidden)
        guard animate && tier == .medium && requestedPose == .idle else {
            left.removeAnimation(forKey: "sway"); right.removeAnimation(forKey: "sway"); return
        }
        guard left.animation(forKey: "sway") == nil else { return }
        sway(left, degrees: [0,1.6,-0.85,0], times: [0,0.31,0.72,1], duration: 5.8)
        sway(right, degrees: [0,-1.3,1,0], times: [0,0.38,0.78,1], duration: 7.1)
    }
    private func pulse(_ plane: CALayer, key: String, from: Double, to: Double, seconds: Double, active: Bool) {
        guard active else { plane.removeAnimation(forKey: key); return }
        guard plane.animation(forKey: key) == nil else { return }
        let motion = CABasicAnimation(keyPath: key)
        motion.fromValue = from
        motion.toValue = to
        motion.duration = seconds
        motion.autoreverses = true
        motion.repeatCount = .infinity
        motion.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
        plane.add(motion, forKey: key)
    }

    private func sway(_ layer: CALayer, degrees: [Double], times: [NSNumber], duration: Double) {
        let motion = CAKeyframeAnimation(keyPath: "transform.rotation.z")
        motion.values = degrees.map { $0 * .pi / 180 }
        motion.keyTimes = times
        motion.timingFunctions = Array(repeating: CAMediaTimingFunction(name: .easeInEaseOut), count: 3)
        motion.duration = duration
        motion.repeatCount = .infinity
        layer.add(motion, forKey: "sway")
    }
}

/// Match the web portrait's 18-second projected orbit. The rear layer is cut
/// out using the body's alpha, even when the portrait itself is translucent.
private final class ShoulderStars {
    let rear = CALayer()
    let front = CALayer()
    private let clearance = CALayer()
    private let epoch = CACurrentMediaTime()
    private let phases: [Double] = [2, 8, 14]
    private let spins: [Double] = [6.4, -7.2, 6.9]
    private static let atlas = OpeningArtwork.image("star-volume", pixels: 1728)
    private static let richAtlas = OpeningArtwork.image("star-volume-rich", pixels: 1728)
    private var tier = ReasoningAppearance.medium

    func setTier(_ newTier: ReasoningAppearance) {
        guard tier != newTier else { return }
        tier = newTier
        let texture = (tier == .high || tier == .max) ? Self.richAtlas : Self.atlas
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        for group in [rear, front] {
            group.isHidden = tier == .low
            for sprite in group.sublayers ?? [] { sprite.sublayers?.first?.mask?.contents = texture }
        }
        CATransaction.commit()
    }

    private static let frames = (0...72).map { index -> NSValue in
        let tile = index % 72
        return NSValue(cgRect: CGRect(x: CGFloat(tile % 12) / 12, y: CGFloat(tile / 12) / 6,
                                      width: 1.0 / 12.0, height: 1.0 / 6.0))
    }
    private static let clearanceTexture = OpeningArtwork.image("star-clearance", pixels: 700)
    private static let poseClearance = OpeningArtwork.image("pose-clearance", pixels: 700)
    func setPoseVisible(_ visible: Bool) {
        clearance.contents = visible ? Self.poseClearance : Self.clearanceTexture
    }

    private var lastSize = CGSize.zero
    private var wasMoving = false

    init() {
        clearance.contents = Self.clearanceTexture
        rear.mask = clearance
        for group in [rear, front] {
            for color in [MeloTheme.readingGold, MeloTheme.readingOrange, MeloTheme.readingPurple] {
                let palette = [MeloTheme.readingText, color, color.opacity(0.82), color]
                let sprite = CALayer()
                let dust = CAGradientLayer()
                dust.type = .radial
                dust.startPoint = CGPoint(x: 0.30, y: 0.26)
                dust.endPoint = CGPoint(x: 1, y: 1)
                dust.locations = [0, 0.44, 0.82, 1]
                dust.colors = palette.map { UIColor($0).cgColor }
                let volume = CALayer()
                volume.contents = Self.atlas
                dust.mask = volume
                sprite.addSublayer(dust)
                group.addSublayer(sprite)
            }
        }
    }

    func update(size: CGSize, moving requestedMotion: Bool) {
        let moving = requestedMotion && tier != .low
        guard size.width > 0, size.height > 0, size != lastSize || moving != wasMoving else { return }
        lastSize = size
        wasMoving = moving
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        let frame = CGRect(origin: .zero, size: size)
        clearance.frame = frame
        let side = min(82, max(38, size.width * 0.155))
        for group in [rear, front] {
            group.frame = frame
            let isFront = group === front
            for (index, sprite) in (group.sublayers ?? []).enumerated() {
                sprite.removeAnimation(forKey: "orbit")
                sprite.bounds = CGRect(x: 0, y: 0, width: side, height: side)
                guard let dust = sprite.sublayers?.first, let volume = dust.mask else { continue }
                dust.bounds = sprite.bounds
                dust.position = CGPoint(x: side / 2, y: side / 2)
                volume.frame = dust.bounds
                volume.contentsRect = Self.frames[index * 24].cgRectValue
                volume.removeAnimation(forKey: "turn")
                let phase = phases[index] / 18
                let initial = pose(phase, size: size, front: isFront)
                sprite.position = initial.point
                sprite.transform = CATransform3DMakeScale(initial.scale, initial.scale, 1)
                sprite.opacity = Float(initial.opacity)
                guard moving else { continue }
                let turn = CAKeyframeAnimation(keyPath: "contentsRect")
                turn.values = spins[index] < 0 ? Array(Self.frames.reversed()) : Self.frames
                turn.keyTimes = (0...72).map { NSNumber(value: Double($0) / 72) }
                turn.calculationMode = .discrete
                turn.duration = abs(spins[index])
                turn.beginTime = volume.convertTime(epoch, from: nil) - abs(spins[index]) * Double(index) / 3
                turn.repeatCount = .infinity
                volume.add(turn, forKey: "turn")
                let samples = (0...32).map { pose(Double($0) / 32, size: size, front: isFront) }
                let position = CAKeyframeAnimation(keyPath: "position")
                position.values = samples.map { NSValue(cgPoint: $0.point) }
                let scale = CAKeyframeAnimation(keyPath: "transform.scale")
                scale.values = samples.map { $0.scale }
                let opacity = CAKeyframeAnimation(keyPath: "opacity")
                opacity.values = samples.map { $0.opacity }
                let orbit = CAAnimationGroup()
                for animation in [position, scale, opacity] { animation.duration = 18 }
                orbit.animations = [position, scale, opacity]
                orbit.duration = 18
                orbit.beginTime = sprite.convertTime(epoch, from: nil) - phases[index]
                orbit.repeatCount = .infinity
                sprite.add(orbit, forKey: "orbit")
            }
        }
        CATransaction.commit()
    }

    private func pose(_ phase: Double, size: CGSize, front: Bool) -> (point: CGPoint, scale: CGFloat, opacity: Double) {
        let angle = 2 * Double.pi * phase
        let x = cos(angle), z = sin(angle)
        let point = CGPoint(x: size.width * (0.5 + 0.42 * x),
                            y: size.height * (0.68 + 0.10 * z - 0.10 * x))
        let frontFraction = min(1, max(0, 0.5 + z / 0.30))
        let opacity = front ? frontFraction : (1 - frontFraction) * 0.72
        return (point, 0.91 + 0.19 * z, opacity)
    }
}

struct WorkspaceOpening: UIViewRepresentable {
    let language: String
    let workspaceReady: Bool
    let finish: (Bool) -> Void

    final class Coordinator: NSObject, WKScriptMessageHandler, WKNavigationDelegate {
        let finish: (Bool) -> Void
        init(finish: @escaping (Bool) -> Void) { self.finish = finish }
        private var probe: SystemSoundID = 0
        private var workspaceReady = false
        private var waitingLabel = ""
        private var welcomeFinished = false

        func setWorkspace(ready: Bool, language: String, in webView: WKWebView) {
            let label = ready ? "" : InterfaceCopy.localized("正在打开你的工作空间", language: language)
            guard workspaceReady != ready || waitingLabel != label else { return }
            workspaceReady = ready
            waitingLabel = label
            if welcomeFinished { sendWorkspace(to: webView) }
        }

        private func sendWorkspace(to webView: WKWebView) {
            webView.callAsyncJavaScript("window.meloOpeningSetWorkspaceState({ready, label})",
                                        arguments: ["ready": workspaceReady, "label": waitingLabel],
                                        in: nil, in: .page, completionHandler: nil)
        }

        func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
            welcomeFinished = false
        }

        // iOS exposes audio policy but no Ring/Silent switch position. In silent mode the
        // system normally skips a UI sound immediately. Two timed silent samples avoid
        // treating a cold or stalled callback as proof that the phone is ringing.
        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            cancelProbe()
            guard let url = OpeningArtwork.directory?.appendingPathComponent("ringer-probe.wav"),
                  AudioServicesCreateSystemSoundID(url as CFURL, &probe) == kAudioServicesNoError else { return }
            sampleRinger(in: webView, remaining: 2)
        }

        private func sampleRinger(in webView: WKWebView, remaining: Int) {
            let sound = probe
            let start = ProcessInfo.processInfo.systemUptime
            AudioServicesPlaySystemSoundWithCompletion(sound) { [weak self, weak webView] in
                let elapsed = ProcessInfo.processInfo.systemUptime - start
                DispatchQueue.main.async {
                    guard let self, self.probe == sound, let webView else { return }
                    guard (0.24...0.58).contains(elapsed) else { self.cancelProbe(); return }
                    if remaining > 1 {
                        self.sampleRinger(in: webView, remaining: remaining - 1)
                    } else {
                        self.cancelProbe()
                        webView.evaluateJavaScript("window.dispatchEvent(new Event('melo-opening-ringing'))", completionHandler: nil)
                    }
                }
            }
        }

        func cancelProbe() {
            guard probe != 0 else { return }
            AudioServicesDisposeSystemSoundID(probe)
            probe = 0
        }
        func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
            guard message.frameInfo.isMainFrame, let command = message.body as? String else { return }
            switch command {
            case "ready":
                guard let webView = message.webView else { return }
                welcomeFinished = true
                sendWorkspace(to: webView)
            case "arrive":
                if welcomeFinished && workspaceReady { finish(true) }
            case "dismiss":
                finish(false)
            default:
                break
            }
        }
        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { finish(false) }
        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { finish(false) }
        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { finish(false) }
    }
    func makeCoordinator() -> Coordinator { Coordinator(finish: finish) }
    func makeUIView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        // Only this bundled opening may start its ambient audio without a tap.
        configuration.mediaTypesRequiringUserActionForPlayback = .video
        configuration.userContentController.add(context.coordinator, name: "meloOpening")
        let view = WKWebView(frame: .zero, configuration: configuration)
        view.navigationDelegate = context.coordinator
        view.isOpaque = false
        view.backgroundColor = .clear
        view.scrollView.contentInsetAdjustmentBehavior = .never
        view.scrollView.isScrollEnabled = false
        context.coordinator.setWorkspace(ready: workspaceReady, language: language, in: view)
        guard let directory = OpeningArtwork.directory,
              var page = URLComponents(url: directory.appendingPathComponent("index.html"), resolvingAgainstBaseURL: false)
        else { DispatchQueue.main.async { finish(false) }; return view }
        page.fragment = language
        if let url = page.url { view.loadFileURL(url, allowingReadAccessTo: directory) }
        return view
    }
    func updateUIView(_ view: WKWebView, context: Context) {
        context.coordinator.setWorkspace(ready: workspaceReady, language: language, in: view)
    }
    static func dismantleUIView(_ view: WKWebView, coordinator: Coordinator) {
        coordinator.cancelProbe()
        view.navigationDelegate = nil
        view.configuration.userContentController.removeScriptMessageHandler(forName: "meloOpening")
        view.stopLoading()
    }
}
