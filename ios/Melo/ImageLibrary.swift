import Foundation
import CryptoKit
import ImageIO
import UniformTypeIdentifiers
import CoreGraphics

struct LocalImage: Codable, Equatable, Identifiable {
    var id: String
    var width: Int
    var height: Int
    var mimeType: String
    var title: String
    var createdAt = timestamp()
    var referenceIDs: [String] = []
    var reportedModel: String = ""
    var revisedPrompt: String = ""
    var fileExtension: String { mimeType == "image/jpeg" ? "jpg" : "png" }
}
struct ImageLibraryIndex: Codable {
    var version = 1
    var assets: [String: LocalImage] = [:]
    var messages: [String: [String]] = [:]
    var requests: [String: ImageTaskPlan] = [:]
    var pendingRemovals: [LocalImage]?
}
final class ImageLibrary {
    let directory: URL
    private(set) var index = ImageLibraryIndex()
    private(set) var ready = true
    init(directory: URL) {
        self.directory = directory
        let file = directory.appendingPathComponent("index.json")
        if FileManager.default.fileExists(atPath: file.path) {
            do {
                let data = try Data(contentsOf: file)
                guard data.count <= 16*1024*1024 else { throw MeloError.message("图片目录过大") }
                index = try JSONDecoder().decode(ImageLibraryIndex.self, from: data)
                guard index.version == 1, index.assets.allSatisfy({ $0.key == $0.value.id && UUID(uuidString: $0.key) != nil && ["image/png","image/jpeg"].contains($0.value.mimeType) }) else { throw MeloError.message("图片目录无效") }
            } catch { ready = false }
        }
    }
    func url(_ image: LocalImage) throws -> URL {
        guard UUID(uuidString: image.id) != nil, ["image/png","image/jpeg"].contains(image.mimeType) else { throw MeloError.message("图片路径无效。") }
        let url = directory.appendingPathComponent(image.id + "." + image.fileExtension)
        guard url.resolvingSymlinksInPath().deletingLastPathComponent().standardizedFileURL.path == directory.resolvingSymlinksInPath().standardizedFileURL.path else { throw MeloError.message("图片文件不在此对话资料库中。") }
        return url
    }
    func data(_ image: LocalImage) throws -> Data {
        let url = try url(image)
        guard (try url.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? Int.max) <= ImageLibrary.storedLimit else { throw MeloError.message("图片文件超过容量限制。") }
        return try Data(contentsOf: url)
    }
    /// Stored copies (≤4096 px) of a 4K result can exceed 24 MB.
    static let storedLimit = 64*1024*1024
    /// Picked photos may be large originals; only a ≤4096 px copy is kept and sent.
    static let importLimit = 100*1024*1024
    /// Sum of the copies sent in one request.
    static let requestLimit = 40*1024*1024
    func images(for message: String) -> [LocalImage] { (index.messages[message] ?? []).compactMap { index.assets[$0] } }
    /// Transfer copies for a request: stored images are sent as-is when small, otherwise
    /// re-encoded (JPEG unless transparent) at most `maxDimension` px. Stored files never change.
    func inputs(_ refs: [ImageReference], maxDimension: Int = 4096, originalDigest: Data? = nil) throws -> [ImageInput] {
        if refs.isEmpty { return [] }
        guard ready else { throw MeloError.message("图片目录无法读取，原文件已保留。") }
        var total = 0
        return try refs.map { ref in
            guard let image = index.assets[ref.id] else { throw MeloError.message("参考图已不存在，请重新选择。") }
            var bytes = try data(image), mimeType = image.mimeType
            if let originalDigest, Data(SHA256.hash(data:bytes)) != originalDigest {
                throw MeloError.message("原图已变化，请核对后重新选择。")
            }
            if bytes.count > 6*1024*1024 || max(image.width, image.height) > maxDimension || Self.orientation(bytes) != 1 {
                let copy = try Self.decoded(bytes, maxDimension: maxDimension)
                let jpeg = !Self.hasAlpha(copy)
                bytes = try Self.encoded(copy, jpeg: jpeg); mimeType = jpeg ? "image/jpeg" : "image/png"
            }
            total += bytes.count
            guard total <= Self.requestLimit else { throw MeloError.message("这次附带的图片合计超过 40 MB（已按传输副本压缩），请减少张数；原图已保留。") }
            return ImageInput(data: bytes, mimeType: mimeType, role: ref.role)
        }
    }
    func bind(_ images: [LocalImage], to message: String, request: ImageTaskPlan? = nil) throws {
        var next = index; next.messages[message] = images.map(\.id)
        if let request { next.requests[message] = request }
        try commit(next)
    }
    func removeMessages(_ messages: Set<String>, protecting: Set<String> = []) throws {
        var next = index
        var candidates = Set(messages.flatMap { next.messages[$0] ?? [] })
        candidates.formUnion(messages.flatMap { next.requests[$0]?.references.map(\.id) ?? [] })
        for id in messages { next.messages[id] = nil; next.requests[id] = nil }
        var retained = Set(next.messages.values.flatMap { $0 }).union(protecting)
        retained.formUnion(next.requests.values.flatMap { $0.references.map(\.id) })
        retained.formUnion(Set(next.assets.keys).subtracting(candidates))
        var queue = Array(retained)
        while let id = queue.popLast() {
            for reference in next.assets[id]?.referenceIDs ?? [] where retained.insert(reference).inserted { queue.append(reference) }
        }
        let removed = candidates.subtracting(retained).compactMap { next.assets.removeValue(forKey: $0) }
        next.pendingRemovals = (next.pendingRemovals ?? []) + removed
        if !messages.isEmpty || !removed.isEmpty { try commit(next) }
        for image in index.pendingRemovals ?? [] {
            let file = try url(image)
            if FileManager.default.fileExists(atPath: file.path) { try FileManager.default.removeItem(at: file) }
        }
        if index.pendingRemovals?.isEmpty == false { var finished = index; finished.pendingRemovals = nil; try commit(finished) }
    }
    private func commit(_ next: ImageLibraryIndex) throws {
        guard ready else { throw MeloError.message("图片目录无法读取，已停止写入以保留原文件。") }
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try Self.write(JSONEncoder().encode(next), to: directory.appendingPathComponent("index.json"))
        index = next
    }
    static func write(_ data: Data, to url: URL) throws {
        #if os(iOS)
        try data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        #else
        try data.write(to: url, options: .atomic)
        #endif
    }
    func store(_ data: Data, title: String, references: [String] = [], reportedModel: String = "", revisedPrompt: String = "", photo: Bool = false) throws -> LocalImage {
        let image = try Self.decoded(data)
        // Imported photos without transparency are kept as high-quality JPEG; generated results stay PNG.
        return try store(image, title: title, references: references, reportedModel: reportedModel, revisedPrompt: revisedPrompt, jpeg: photo && !Self.hasAlpha(image))
    }
    static func hasAlpha(_ image: CGImage) -> Bool {
        ![.none, .noneSkipFirst, .noneSkipLast].contains(image.alphaInfo)
    }
    static func orientation(_ data: Data) -> Int {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any] else { return 1 }
        return properties[kCGImagePropertyOrientation] as? Int ?? 1
    }
    /// Keep the full-resolution JPEG delivered by the native camera. Preview
    /// and provider inputs are bounded copies; neither rewrites this original.
    func storeCameraPhoto(_ data: Data) throws -> LocalImage {
        guard ready, data.count <= Self.storedLimit,
              let source = CGImageSourceCreateWithData(data as CFData, nil),
              CGImageSourceGetType(source) as String? == UTType.jpeg.identifier,
              let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let width = properties[kCGImagePropertyPixelWidth] as? Int,
              let height = properties[kCGImagePropertyPixelHeight] as? Int else { throw MeloError.message("无法保存拍摄的照片。") }
        _ = try Self.decoded(data, maxDimension: 512)
        let rotated = (5...8).contains(Self.orientation(data))
        let asset = LocalImage(id:UUID().uuidString, width:rotated ? height : width, height:rotated ? width : height, mimeType:"image/jpeg", title:"拍摄的照片")
        try FileManager.default.createDirectory(at:directory, withIntermediateDirectories:true)
        let file = try url(asset)
        try Self.write(data, to:file)
        var next = index; next.assets[asset.id] = asset
        do { try commit(next) } catch { try? FileManager.default.removeItem(at:file); throw error }
        return asset
    }
    func store(_ image: CGImage, title: String, references: [String] = [], reportedModel: String = "", revisedPrompt: String = "", jpeg: Bool = false) throws -> LocalImage {
        let bytes = try Self.encoded(image, jpeg: jpeg)
        guard bytes.count <= ImageLibrary.storedLimit else { throw MeloError.message("处理后的图片超过 64 MB，请缩小尺寸。") }
        let asset = LocalImage(id: UUID().uuidString, width: image.width, height: image.height, mimeType: jpeg ? "image/jpeg" : "image/png", title: title, referenceIDs: references, reportedModel: reportedModel, revisedPrompt: revisedPrompt)
        guard ready else { throw MeloError.message("图片目录不可用。") }
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let file = try url(asset); try Self.write(bytes, to: file)
        var next = index; next.assets[asset.id] = asset
        do { try commit(next) } catch { try? FileManager.default.removeItem(at: file); throw error }
        return asset
    }
    static func decoded(_ data: Data, maxDimension: Int = 4096) throws -> CGImage {
        guard data.count <= Self.importLimit,
              let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache:false] as CFDictionary),
              let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString:Any],
              let width = props[kCGImagePropertyPixelWidth] as? Int, let height = props[kCGImagePropertyPixelHeight] as? Int,
              width > 0, height > 0, width <= 16000, height <= 16000, width*height <= 80_000_000,
              let image = CGImageSourceCreateThumbnailAtIndex(source, 0, [kCGImageSourceCreateThumbnailFromImageAlways:true,kCGImageSourceCreateThumbnailWithTransform:true,kCGImageSourceThumbnailMaxPixelSize:maxDimension,kCGImageSourceShouldCacheImmediately:true] as CFDictionary) else { throw MeloError.message("无法读取这张图片；请选择有效图片，单张不超过 24 MB。") }
        return image
    }
    static func encoded(_ image: CGImage, jpeg: Bool = false) throws -> Data {
        let output = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(output, (jpeg ? UTType.jpeg.identifier : UTType.png.identifier) as CFString, 1, nil) else { throw MeloError.message("无法转换图片。") }
        CGImageDestinationAddImage(dest, image, jpeg ? [kCGImageDestinationLossyCompressionQuality:0.92] as CFDictionary : nil)
        guard CGImageDestinationFinalize(dest) else { throw MeloError.message("无法保存图片。") }
        return output as Data
    }
    func transformed(_ asset: LocalImage, operation: String) throws -> LocalImage {
        let original = try Self.decoded(data(asset)); var output = original
        if operation == "square" {
            let side = min(original.width,original.height)
            guard let crop = original.cropping(to: CGRect(x:(original.width-side)/2,y:(original.height-side)/2,width:side,height:side)) else { throw MeloError.message("裁剪失败。") }
            output = crop
        } else if operation == "rotate" || operation == "1024" || operation == "2048" {
            let rotate = operation == "rotate", scale = rotate ? 1.0 : min(1,Double(Int(operation)!)/Double(max(original.width,original.height)))
            let width = rotate ? original.height : max(1,Int(Double(original.width)*scale))
            let height = rotate ? original.width : max(1,Int(Double(original.height)*scale))
            guard let ctx = CGContext(data:nil,width:width,height:height,bitsPerComponent:8,bytesPerRow:0,space:CGColorSpaceCreateDeviceRGB(),bitmapInfo:CGImageAlphaInfo.premultipliedLast.rawValue) else { throw MeloError.message("图片处理内存不足。") }
            ctx.interpolationQuality = .high
            if rotate { ctx.translateBy(x:CGFloat(width),y:0);ctx.rotate(by:.pi/2);ctx.draw(original,in:CGRect(x:0,y:0,width:original.width,height:original.height)) }
            else { ctx.draw(original,in:CGRect(x:0,y:0,width:width,height:height)) }
            guard let image = ctx.makeImage() else { throw MeloError.message("图片处理失败。") };output=image
        } else if operation != "jpeg" && operation != "png" { throw MeloError.message("不支持的图片操作。") }
        return try store(output,title:"处理后的图片",references:[asset.id],jpeg:operation == "jpeg")
    }
}


// Checkpoint one operation per original. An absent response is never evidence
// that a request was not sent. Only an explicitly pending slot may start.
struct PhotoRecovery: Codable {
    private struct Slot: Codable {
        let id: String
        let original: Data
        var status = "pending"
        var outputs = [String:Data]()
    }
    private let plan: ImageTaskPlan
    private let promptDigest: String
    private var slots: [Slot]
    var total: Int { slots.count }
    var hasPending: Bool { slots.contains { $0.status == "pending" } }

    private static func digest(_ image: LocalImage, in library: ImageLibrary) throws -> Data {
        let file = try library.url(image)
        guard try file.resourceValues(forKeys:[.isRegularFileKey,.isSymbolicLinkKey]).isRegularFile == true,
              try file.resourceValues(forKeys:[.isSymbolicLinkKey]).isSymbolicLink != true else { throw SharedAgentCoreError.invalidReply }
        return Data(SHA256.hash(data:try library.data(image)))
    }

    init(plan: ImageTaskPlan, prompt: String, library: ImageLibrary) throws {
        guard plan.action == .edit, plan.separately == true, plan.references.count > 1,
              plan.references.count <= ImageTaskPlan.maxReferences,
              Set(plan.references.map(\.id)).count == plan.references.count else { throw SharedAgentCoreError.invalidReply }
        self.plan = plan
        promptDigest = PhoneCoreTurn.fingerprint(prompt)
        slots = try plan.references.map { ref in
            guard let image = library.index.assets[ref.id] else { throw SharedAgentCoreError.invalidReply }
            return Slot(id:ref.id,original:try Self.digest(image,in:library))
        }
    }
    func matches(plan: ImageTaskPlan, prompt: String) -> Bool {
        self.plan == plan && slots.map(\.id) == plan.references.map(\.id) && promptDigest == PhoneCoreTurn.fingerprint(prompt)
    }
    func isPending(_ index: Int) -> Bool {
        slots.indices.contains(index) && slots[index].status == "pending" && slots[index].outputs.isEmpty
    }
    func inputs(_ index: Int, library: ImageLibrary) throws -> [ImageInput] {
        guard isPending(index),
              let image = library.index.assets[slots[index].id],
              try Self.digest(image,in:library) == slots[index].original else {
            throw MeloError.message("原图或操作记录已变化，请核对后重新选择。")
        }
        return try library.inputs([plan.references[index]],originalDigest:slots[index].original)
    }
    // A dispatched slot must be discoverable through its scene on cold launch.
    // Publish in this order so either write failing keeps the old slot pending.
    func admit(_ index: Int, saveScene: () throws -> Void, saveCheckpoint: (PhotoRecovery) throws -> Void) throws {
        guard isPending(index) else { throw SharedAgentCoreError.invalidReply }
        var staged = self
        staged.slots[index].status = "dispatched"
        try saveScene()
        try saveCheckpoint(staged)
    }
    mutating func save(_ index: Int, results: [LocalImage], library: ImageLibrary) throws {
        guard slots.indices.contains(index), slots[index].status == "dispatched", !results.isEmpty else { throw SharedAgentCoreError.invalidReply }
        var outputs = [String:Data]()
        for image in results {
            guard image.referenceIDs == [slots[index].id], outputs[image.id] == nil,
                  library.index.assets[image.id] == image else { throw SharedAgentCoreError.invalidReply }
            outputs[image.id] = try Self.digest(image,in:library)
        }
        slots[index].outputs = outputs
        slots[index].status = "saved"
    }
    struct Delivery {
        let images: [LocalImage]
        let receipt: AgentCompletionReceipt
        let pending: [Int]
    }
    func delivery(in library: ImageLibrary, bindingMatches: Bool = false, authorized: Bool = false, resume: Bool = false) throws -> Delivery {
        guard slots.map(\.id) == plan.references.map(\.id), slots.count <= ImageTaskPlan.maxReferences,
              Set(slots.map(\.id)).count == slots.count else { throw SharedAgentCoreError.invalidReply }
        var verified = [String:[LocalImage]]()
        let items: [[String:Any]] = try slots.map { slot in
            guard ["pending","dispatched","saved"].contains(slot.status),
                  (slot.status == "saved") == !slot.outputs.isEmpty else { throw SharedAgentCoreError.invalidReply }
            if slot.status == "saved" {
                let valid = slot.outputs.keys.sorted().compactMap { id -> LocalImage? in
                    guard let asset = library.index.assets[id], asset.referenceIDs == [slot.id],
                          let stamp = try? Self.digest(asset,in:library), stamp == slot.outputs[id] else { return nil }
                    return asset
                }
                if valid.count == slot.outputs.count { verified[slot.id] = valid }
            }
            return ["id":slot.id,"status":slot.status,"verified":verified[slot.id] != nil]
        }
        guard let result = SharedLoopPolicy.value("turnLifecycle", ["action":"recover","items":items,
            "authorized":authorized,"bindingMatches":bindingMatches,"explicitResume":resume]) as? [String:Any],
              let done = result["completedIds"] as? [String], let pending = result["resumeIds"] as? [String],
              let review = result["reviewIds"] as? [String] else { throw SharedAgentCoreError.unavailable }
        let evidence = done.compactMap { verified[$0]?.first?.id }
        let complete = !slots.isEmpty && slots.count == evidence.count
        var summary = "已逐张修改 \(evidence.count)/\(total) 张。"
        if !review.isEmpty { summary += "另有 \(review.count) 张结果待核对，可能已经计费，不会自动重发。" }
        let remaining = slots.filter { $0.status == "pending" }.count
        if remaining > 0 { summary += "还有 \(remaining) 张未发出。" }
        let receipt = AgentCompletionReceipt(version:1,kind:"action",outcome:complete ? "completed" : "partial",
            goalState:complete ? "verified" : "unverified",reason:complete ? "IMAGE_SAVED" : "IMAGE_PARTIAL",
            evidenceIds:evidence,completedSteps:evidence.count,summary:summary)
        return Delivery(images:done.flatMap { verified[$0] ?? [] },receipt:receipt,
                        pending:slots.indices.filter { pending.contains(slots[$0].id) })
    }
}
