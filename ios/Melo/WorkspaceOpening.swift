import SwiftUI
import WebKit
import ImageIO
import AudioToolbox

/// Transparent artwork shared by the opening and the conversation overlay.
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
                // Frame the visible bust, not the empty margins of the wide canvas.
                let height = hero ? min(space.size.height * 0.78, space.size.width * 0.83, 440)
                                  : min(space.size.height * 0.90, min(space.size.width * 0.92, 370) * 129 / 204)
                let width = min(space.size.width, height * 204 / 129)
                PortraitLayers(hero: hero, moving: scenePhase == .active && !reduceMotion && !workspaceReduceMotion, pose: pose, tier: tier)
                    .frame(width: width, height: height)
                    .opacity(reduceTransparency ? 0.5 : composing ? 0.87 : 1)
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: hero ? .center : .bottomTrailing)
                    .offset(y: hero ? space.size.height * 0.08 : 0)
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
    private let figure = CALayer()
    private let left = CALayer(), right = CALayer(), bodyLayer = CALayer(), rim = CALayer()
    private let glint = CAGradientLayer()
    private let sparks = (0..<3).map { _ in CAShapeLayer() }
    private let stars = ShoulderStars()
    private var requested = PortraitComposition(tier: .medium, pose: .idle)
    private var displayed: PortraitComposition?
    private var lastSize = CGSize.zero
    private var lastScale: CGFloat = 0
    private var wantsMotion = false
    private var isHero = true

    override init(frame: CGRect) {
        super.init(frame: frame)
        isUserInteractionEnabled = false
        // Scrollable text must remain visible through every gap in the artwork.
        isOpaque = false
        backgroundColor = .clear
        // Composite rear stars behind the actual alpha of each pose.
        layer.allowsGroupOpacity = true
        layer.addSublayer(stars.rear)
        layer.addSublayer(figure)
        layer.addSublayer(stars.front)
        left.anchorPoint = CGPoint(x: 0.372, y: 0.341)
        right.anchorPoint = CGPoint(x: 0.628, y: 0.356)
        rim.opacity = 0.5
        for plane in [left, right, bodyLayer, rim] { figure.addSublayer(plane) }
        glint.startPoint = CGPoint(x: 0.12, y: 0)
        glint.endPoint = CGPoint(x: 0.8, y: 1)
        glint.colors = [UIColor.clear.cgColor, UIColor(MeloTheme.portraitGlint).withAlphaComponent(0.40).cgColor, UIColor.clear.cgColor]
        figure.addSublayer(glint)
        for layer in sparks {
            layer.fillColor = UIColor(MeloTheme.portraitSpark).cgColor
            figure.addSublayer(layer)
        }
    }

    required init?(coder: NSCoder) { return nil }

    func setPresentation(moving: Bool, pose: ConversationPose, tier: ReasoningAppearance, hero: Bool = false) {
        let next = PortraitComposition(tier: tier, pose: pose)
        if next != requested {
            requested = next
            setNeedsLayout()
        }
        if moving != wantsMotion || hero != isHero {
            isHero = hero
            // Keep the broad rim light on the home illustration only.
            rim.isHidden = !hero
            wantsMotion = moving
            syncMotion()
        }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let scale = max(1, traitCollection.displayScale)
        guard bounds.width > 0, bounds.height > 0,
              lastSize != bounds.size || scale != lastScale || displayed != requested else { return }
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        defer { CATransaction.commit() }

        var art = requested
        let imageWidth = max(bounds.width, bounds.height * 204 / 129)
        let pixels = min(1632, max(256, Int(ceil(imageWidth * scale / 128)) * 128))
        var bitmap = OpeningArtwork.image(art.image, pixels: pixels)
        if bitmap == nil && !art.layered {
            art = PortraitComposition(tier: .medium, pose: .idle)
            bitmap = OpeningArtwork.image(art.image, pixels: pixels)
        }
        guard let bitmap else {
            displayed = nil
            figure.isHidden = true
            stars.setTier(.low)
            syncMotion()
            return
        }
        lastSize = bounds.size
        lastScale = scale
        displayed = art
        figure.isHidden = false
        bodyLayer.contents = bitmap
        for (plane, name) in zip([left, right, rim], ["hair-left", "hair-right", "rim"]) {
            plane.contents = art.layered ? OpeningArtwork.image(name, pixels: pixels) : nil
        }
        let rect = art.frame(in: bounds.size, aspect: CGFloat(bitmap.width) / CGFloat(bitmap.height))
        figure.bounds = CGRect(origin: .zero, size: rect.size)
        figure.position = CGPoint(x: rect.midX, y: rect.midY)
        for plane in [left, right, bodyLayer, rim] {
            plane.contentsScale = scale
            plane.bounds = figure.bounds
            plane.position = CGPoint(x: rect.width * plane.anchorPoint.x, y: rect.height * plane.anchorPoint.y)
        }
        if let end = art.fadeEnd {
            let fade = CAGradientLayer()
            fade.frame = figure.bounds
            fade.colors = [1, 0.844, 0.5, 0.156, 0].map { UIColor.black.withAlphaComponent($0).cgColor }
            fade.locations = (0...4).map { NSNumber(value: Double(end) - Double(4 - $0) * 0.03) }
            figure.mask = fade
        } else { figure.mask = nil }
        placeHighlights(on: bitmap, art: art, scale: scale)
        stars.setTier(art.tier)
        syncMotion()
    }

    /// Sample once per layout, never per frame. All highlights are attached to
    /// the same plane as the artwork, including the entire Ultra silhouette.
    private func placeHighlights(on image: CGImage, art: PortraitComposition, scale: CGFloat) {
        glint.mask = nil
        for layer in sparks { layer.path = nil }
        let box = figure.bounds
        let h = 256, w = Int((CGFloat(h) * box.width / box.height).rounded())
        let format = CGBitmapInfo.byteOrder32Big.rawValue | CGImageAlphaInfo.premultipliedLast.rawValue
        guard let context = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4,
                                      space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: format),
              let pixels = context.data?.assumingMemoryBound(to: UInt8.self) else { return }
        context.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
        let metal = CGMutablePath()
        let flecks = sparks.map { _ in CGMutablePath() }
        let anchors = art.ornaments
        let dx = box.width / CGFloat(w), dy = box.height / CGFloat(h)
        let rich = art.tier == .high || art.tier == .max
        let cutoff: CGFloat = art.tier == .max ? (art.pose == .idle ? 0.65 : 0.97) : 0.90
        for y in 1..<(h - 1) {
            let v = CGFloat(y) / CGFloat(h)
            for x in 1..<(w - 1) {
                let i = (w * y + x) * 4
                guard pixels[i + 3] > 100 else { continue }
                let u = CGFloat(x) / CGFloat(w)
                let point = CGPoint(x: u * box.width, y: v * box.height)
                // Blonde locks have a similar red channel. Require the deeper
                // blue falloff in the metal, and exclude translucent hair edges.
                let blue = Int(pixels[i + 2])
                if pixels[i + 3] > 180, blue < 155, Int(pixels[i]) - blue > 70, Int(pixels[i + 1]) - blue > 27,
                   (hypot((u - anchors.clasp.x) * box.width / box.height, v - anchors.clasp.y) < 0.038 ||
                    hypot((u - anchors.brooch.x) * box.width / box.height, v - anchors.brooch.y) < 0.034) {
                    metal.addRect(CGRect(origin: point, size: CGSize(width: dx, height: dy)))
                }
                guard rich, v > (art.tier == .max ? 0.04 : 0.56), v < cutoff,
                      abs(u - 0.5) > 0.10,
                      pixels[i - 1] < 58 || pixels[i + 7] < 58 ||
                      pixels[i - 4 * w + 3] < 58 || pixels[i + 4 * w + 3] < 58 else { continue }
                let seed = (x * 131 + y * 71 + x * y) % 113
                guard seed < (art.tier == .max ? 44 : 21) else { continue }
                let d = max(1.5 / scale, dy * (seed % 5 == 0 ? 1.7 : 0.96))
                flecks[seed % flecks.count].addEllipse(in: CGRect(x: point.x, y: point.y, width: d, height: d))
            }
        }
        let mask = CAShapeLayer()
        mask.frame = box
        mask.contentsScale = scale
        mask.path = metal
        glint.frame = box
        glint.mask = mask
        for (layer, path) in zip(sparks, flecks) {
            layer.frame = box
            layer.contentsScale = scale
            if !path.isEmpty { layer.path = path }
        }
    }

    override func didMoveToWindow() { super.didMoveToWindow(); syncMotion() }
    private func syncMotion() {
        let active = wantsMotion && window != nil && displayed != nil && bounds.height > 0
        stars.update(size: bounds.size, moving: active, floating: !isHero,
                     lifted: displayed?.tier == .max && displayed?.pose == .idle)
        glint.isHidden = !active || glint.mask == nil
        for plane in [figure, left, right, glint] { plane.removeAllAnimations() }
        for layer in sparks {
            layer.removeAllAnimations()
            layer.opacity = 0.32
        }
        guard active else { return }
        // A common projective transform keeps straight lines straight. Never
        // interpolate between poses, even during a streaming reply.
        func tilt(_ amount: CGFloat) -> NSValue {
            var matrix = CATransform3DIdentity
            matrix.m34 = -0.19 / bounds.height
            matrix = CATransform3DTranslate(matrix, 0, -amount * bounds.height * 0.004, 0)
            matrix = CATransform3DRotate(matrix, amount * 0.057, 0.24, 1, 0)
            return NSValue(caTransform3D: matrix)
        }
        pulse(figure, key: "transform", from: tilt(-1), to: tilt(1), seconds: 4.6)
        pulse(glint, key: "locations", from: [0, 0.009, 0.018], to: [0.982, 0.991, 1], seconds: 3.2)
        for (index, layer) in sparks.enumerated() where layer.path != nil {
            let duration = 1.04 + Double(index) * 0.43
            pulse(layer, key: "opacity", from: 0.08, to: 0.96, seconds: duration)
            pulse(layer, key: "transform.translation.y", from: 0, to: -1.8, seconds: duration)
        }
        if displayed?.layered == true {
            sway(left, degrees: [0,1.6,-0.85,0], times: [0,0.31,0.72,1], duration: 5.8)
            sway(right, degrees: [0,-1.3,1,0], times: [0,0.38,0.78,1], duration: 7.1)
        }
    }

    private func pulse(_ plane: CALayer, key: String, from: Any, to: Any, seconds: Double) {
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

/// Each atlas has 72 volume slices. Rotate them at 24–26 Hz without
/// scheduling a display link; orbit and scale remain continuously interpolated.
private final class ShoulderStars {
    let rear = CALayer()
    let front = CALayer()
    private let epoch = CACurrentMediaTime()
    private let phases: [Double] = [-0.315, 5.685, 11.685]
    private let spins: [Double] = [2.8, -2.96, 2.89]
    private var tier: ReasoningAppearance?
    private var lifted = false
    private var lastSize = CGSize.zero
    private var wasMoving = false
    private var wasFloating = false

    func setTier(_ newTier: ReasoningAppearance) {
        guard tier != newTier else { return }
        tier = newTier
        lastSize = .zero
        let atlas = newTier == .medium ? "star-volume" : "star-volume-rich"
        let texture = newTier == .low ? nil : OpeningArtwork.image(atlas, pixels: 1728)
        for group in [rear, front] {
            group.isHidden = texture == nil
            for sprite in group.sublayers ?? [] { sprite.sublayers?.first?.mask?.contents = texture }
        }
    }

    private static let frames = (0...72).map { index -> NSValue in
        let tile = index % 72
        return NSValue(cgRect: CGRect(x: CGFloat(tile % 12) / 12, y: CGFloat(tile / 12) / 6,
                                      width: 1.0 / 12.0, height: 1.0 / 6.0))
    }
    init() {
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
                dust.mask = volume
                sprite.addSublayer(dust)
                group.addSublayer(sprite)
            }
        }
    }

    func update(size: CGSize, moving requestedMotion: Bool, floating: Bool, lifted: Bool) {
        let moving = requestedMotion && tier != .low && !rear.isHidden
        guard size.width > 0, size.height > 0,
              size != lastSize || moving != wasMoving || lifted != self.lifted || floating != wasFloating else { return }
        wasFloating = floating
        self.lifted = lifted
        lastSize = size
        wasMoving = moving
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        let frame = CGRect(origin: .zero, size: size)
        let side = size.height * (tier == .medium ? 0.178 : 0.20)
        // The outer tenth of each atlas tile is stray dust. Clip each moving
        // sphere itself so its surroundings, including its path, stay clear.
        let diameter = floating ? side * 0.8 : side
        for group in [rear, front] {
            group.frame = frame
            let isFront = group === front
            for (index, sprite) in (group.sublayers ?? []).enumerated() {
                sprite.removeAnimation(forKey: "orbit")
                sprite.bounds = CGRect(x: 0, y: 0, width: diameter, height: diameter)
                sprite.cornerRadius = floating ? diameter / 2 : 0
                sprite.masksToBounds = floating
                guard let dust = sprite.sublayers?.first, let volume = dust.mask else { continue }
                dust.bounds = CGRect(x: 0, y: 0, width: side, height: side)
                dust.position = CGPoint(x: diameter / 2, y: diameter / 2)
                volume.frame = dust.bounds
                volume.contentsRect = Self.frames[index * 24].cgRectValue
                volume.removeAnimation(forKey: "turn")
                let phase = phases[index] / 18
                let initial = pose(phase, size: size, front: isFront, index: index)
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
                let samples = (0...72).map { pose(Double($0) / 72, size: size, front: isFront, index: index) }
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

    private func pose(_ phase: Double, size: CGSize, front: Bool, index: Int) -> (point: CGPoint, scale: CGFloat, opacity: Double) {
        let angle = 2 * Double.pi * phase
        let z = sin(angle)
        let radius = min(tier == .max ? 0.587 : 0.687, 0.388 * Double(size.width / size.height))
        let x = radius * cos(angle)
        let y = (lifted ? -0.088 : 0.037) + 0.261 * z + (index == 2 ? 0.225 : -0.217) * x + 0.038 * exp(-24 * x * x) * z
        let perspective = 1 / (1 - 0.111 * z)
        let point = CGPoint(x: size.width / 2 + size.height * (x * perspective),
                            y: size.height * (0.5 + y * perspective))
        let frontFraction = min(1, max(0, 0.5 + z / 0.2))
        let opacity = front ? frontFraction : (1 - frontFraction) * 0.76
        return (point, CGFloat(0.91 + 0.19 * z), opacity)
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
