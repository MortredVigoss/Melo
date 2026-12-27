import Foundation

/// The images of one conversation, numbered in order (图1, 图2 …). The messages
/// the model reads name them by these numbers, and the picture tool takes them.
struct CatalogImage: Equatable {
    let id: String
    let number: Int
    let messageID: String
    let fromUser: Bool
    /// Position inside its own message (0-based), e.g. the 2nd photo of an upload.
    let position: Int
    /// For a result: the image it was made from.
    let sourceID: String?
}

enum ImageContext {
    static func catalog(_ messages: [ChatMessage], images: (String) -> [LocalImage]) -> [CatalogImage] {
        var result: [CatalogImage] = []
        for message in messages {
            // A follow-up is linked to the earlier images it used; those are not new uploads.
            let fresh = images(message.id).filter { image in !result.contains { $0.id == image.id } }
            for (position, image) in fresh.enumerated() {
                result.append(CatalogImage(id: image.id, number: result.count + 1, messageID: message.id, fromUser: message.role == "user", position: position, sourceID: message.role == "user" ? nil : image.referenceIDs.first))
            }
        }
        return result
    }

    /// One line per message that carries images, so the model knows what exists and by which number.
    static func marker(for messageID: String, in catalog: [CatalogImage]) -> String? {
        let own = catalog.filter { $0.messageID == messageID }
        guard !own.isEmpty else { return nil }
        let names = own.map { image -> String in
            guard !image.fromUser, let source = image.sourceID, let origin = catalog.first(where: { $0.id == source }) else { return "图\(image.number)" }
            return "图\(image.number)（由图\(origin.number)修改）"
        }
        return own[0].fromUser ? "[此消息附带图片：\(names.joined(separator: "、"))]" : "[此回复生成图片：\(names.joined(separator: "、"))]"
    }

    /// Names the attached images for the model, e.g. "本轮附带：图2（你上传的第 2 张）".
    static func attachmentNote(_ ids: [String], catalog: [CatalogImage]) -> String? {
        let names = ids.compactMap { id in catalog.first { $0.id == id } }.map { image -> String in
            image.fromUser ? "图\(image.number)（你上传的第 \(image.position + 1) 张）" : "图\(image.number)（之前生成的结果）"
        }
        return names.isEmpty ? nil : "[本轮附带：\(names.joined(separator: "、"))，按顺序对应随后的图片]"
    }
}

/// One independent marker for each billable job, including jobs dispatched in parallel.
/// The transport marks the last boundary before URLSession. A lost response after that
/// boundary is not proof of rejection. Only a definitive refusal clears the marker.
final class PictureDispatch: @unchecked Sendable {
    @TaskLocal static var current: PictureDispatch?
    private let lock = NSLock()
    private var dispatched = false
    func sending() { lock.withLock { dispatched = true } }
    func received(status: Int) {
        if [400, 401, 403, 404, 413, 422, 429].contains(status) { lock.withLock { dispatched = false } }
    }
    var unresolved: Bool { lock.withLock { dispatched } }
}

/// The picture tool of one reply. Whether a picture is to be looked at, changed or made, and which one is
/// meant, is for the model to understand; it names them by number. What is made is stored at once.
@MainActor final class PictureTool {
    nonisolated static let name = "image"
    /// No picture was made; the reply goes on and says so.
    nonisolated static let failed = "PICTURE_FAILED"
    /// One request to the image service: the plan with its references, what is wanted, and the copies to send.
    typealias Make = @MainActor (ImageTaskPlan, String, [ImageInput]) async throws -> ModelReply
    private let library: ImageLibrary
    private let settings: ImageTaskPlan
    /// Holds what was made until the answer is saved; a continued reply finds it there again.
    private let runID: String
    private let make: Make
    /// The user has added something that the model has not read yet: nothing further is started.
    private let interrupted: @MainActor () -> Bool
    /// Pictures that were asked for, and pictures that arrived.
    private let onProgress: @MainActor (_ wanted: Int, _ made: Int) -> Void
    private var catalog: [CatalogImage]
    private(set) var made: [LocalImage]
    private var awaitingReconciliation = false

    init(library: ImageLibrary, settings: ImageTaskPlan, runID: String, catalog: [CatalogImage], interrupted: @escaping @MainActor () -> Bool = { false },
         onProgress: @escaping @MainActor (Int, Int) -> Void = { _, _ in }, make: @escaping Make) {
        self.library = library; self.settings = settings; self.runID = runID; self.interrupted = interrupted; self.onProgress = onProgress; self.make = make
        self.catalog = catalog; made = library.images(for: runID)
        for image in made { number(image) }
    }
    @discardableResult private func number(_ image: LocalImage) -> CatalogImage {
        let entry = CatalogImage(id: image.id, number: (catalog.last?.number ?? 0) + 1, messageID: runID, fromUser: false, position: 0, sourceID: image.referenceIDs.first)
        catalog.append(entry); return entry
    }

    nonisolated static func makesPicture(_ arguments: String) -> Bool {
        ((try? JSONSerialization.jsonObject(with: Data(arguments.utf8))) as? [String: Any])?["action"] as? String != "view"
    }
    nonisolated static func definition(view: Bool, make: Bool) -> PhoneToolDefinition? {
        guard view || make else { return nil }
        let actions = (view ? ["view"] : []) + (make ? ["generate", "edit"] : [])
        var text = "The pictures of this conversation. The messages number them 图1, 图2 …"
        if view { text += " view: look at one again; only those attached to the latest message are in front of you." }
        if make { text += " generate: a new picture. edit: change pictures. Both cost quota, so only when the user wants a picture. The result is shown under your answer." }
        var properties: [String: Any] = ["action": ["type": "string", "enum": actions],
                                         "pictures": ["type": "array", "items": ["type": "integer"], "description": "Their numbers. view: one. edit: those to change. generate: those to follow, if any."]]
        if make {
            properties["prompt"] = ["type": "string", "description": "generate: what it shows. edit: what to change, and to keep the rest. Everything the user asked for, exact text included."]
            properties["each"] = ["type": "boolean", "description": "edit: true changes every picture by itself; otherwise they all go into one new picture."]
        }
        return PhoneToolDefinition(name: name, description: text, parameters: ["type": "object", "additionalProperties": false, "required": ["action"], "properties": properties])
    }

    func run(_ call: ResponsesFunctionCall, view allowView: Bool = true, allowCreation: Bool = true) async -> PhoneToolResult {
        func refuse(_ text: String) -> PhoneToolResult { PhoneToolResult(output: PhoneToolEnvelope.failure("INVALID_ARGS", text)) }
        let args = (try? JSONSerialization.jsonObject(with: Data(call.arguments.utf8))) as? [String: Any] ?? [:]
        let action = args["action"] as? String ?? ""
        guard action == "view" ? allowView : (allowCreation && settings.action != .analyze) else {
            return PhoneToolResult(output: PhoneToolEnvelope.failure("CAPABILITY_DENIED", "This picture action is not available in this turn."))
        }
        // Never coerce a boolean, truncate a fractional index or drop a malformed
        // entry: doing so would change which actual originals the request sends.
        guard let numbers = (args["pictures"] ?? []) as? [NSNumber],
              numbers.allSatisfy({ CFGetTypeID($0) != CFBooleanGetTypeID() && $0.doubleValue == Double($0.intValue) }),
              args["each"].map({ CFGetTypeID($0 as CFTypeRef) == CFBooleanGetTypeID() }) ?? true else {
            return refuse("Use integer picture numbers and a boolean each flag.")
        }
        var named: [CatalogImage] = []
        for value in numbers {
            let number = value.intValue
            guard let image = catalog.first(where: { $0.number == number }) else {
                return refuse(catalog.isEmpty ? "This conversation has no pictures yet." : "There is no 图\(number). This conversation has 图1 to 图\(catalog.count).")
            }
            if !named.contains(image) { named.append(image) }
        }
        if action == "view" { return named.count == 1 ? view(named[0]) : refuse("view takes the number of one picture.") }
        guard let action = ImageAction(rawValue: action), action == .generate || action == .edit else { return refuse("Unknown action.") }
        guard !awaitingReconciliation else {
            return PhoneToolResult(output: PhoneToolEnvelope.failure("OPERATION_UNCERTAIN", "Check the previous picture request before making another."))
        }
        let prompt = (args["prompt"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !prompt.isEmpty, prompt.utf16.count <= 24000 else { return refuse("`prompt` must say what is wanted, in at most 24000 characters.") }
        guard action == .generate || !named.isEmpty else { return refuse("edit needs the numbers of the pictures to change.") }
        guard named.count <= ImageTaskPlan.maxReferences else { return refuse("At most \(ImageTaskPlan.maxReferences) pictures in one call.") }
        return await create(action, prompt: prompt, jobs: action == .edit && args["each"] as? Bool == true ? named.map { [$0] } : [named])
    }

    private func view(_ image: CatalogImage) -> PhoneToolResult {
        guard let asset = library.index.assets[image.id], let data = try? library.data(asset), let jpeg = try? ImageLibrary.opaque(data, maxDimension: 2048) else {
            return PhoneToolResult(output: PhoneToolEnvelope.failure("NOT_FOUND", "图\(image.number) can no longer be read."))
        }
        return PhoneToolResult(output: PhoneToolEnvelope.success(#"{"shown":"图\#(image.number)"}"#), imageJPEG: jpeg, imageURL: "图\(image.number)")
    }

    /// One request per job, two at a time. One that fails does not drop the others, and what was made is kept.
    private func create(_ action: ImageAction, prompt: String, jobs: [[CatalogImage]]) async -> PhoneToolResult {
        var results: [String] = [], failures: [String] = [], notes: Set<String> = [], started = 0
        var uncertain = false, unsaved = false
        onProgress(jobs.count, 0)
        while started < jobs.count, !uncertain, !unsaved, !Task.isCancelled, !interrupted() {
            let batch = Array(jobs[started..<min(started + 2, jobs.count)])
            started += batch.count
            let before = results.count
            let outcomes = await withTaskGroup(of: (Int, Result<ModelReply, Error>, Bool).self) { group in
                for (index, job) in batch.enumerated() {
                    group.addTask { @MainActor in
                        var plan = self.settings
                        plan.action = action
                        plan.references = job.map { image in self.settings.references.first { $0.id == image.id } ?? ImageReference(id: image.id) }
                        let attempt = PictureDispatch()
                        do {
                            let checked = try plan.checked(), inputs = try self.library.inputs(plan.references)
                            // A child can outlive its admission to this batch. Carry the plan's
                            // freshness check to *each* transport attempt, including size fallbacks.
                            let gate = PhoneExecutionScope.dispatch.narrowed { _ in !self.interrupted() }
                            let reply = try await PhoneExecutionScope.$dispatch.withValue(gate) {
                                try await PictureDispatch.$current.withValue(attempt) {
                                    try await self.make(checked, prompt, inputs)
                                }
                            }
                            return (index, .success(reply), false)
                        } catch {
                            return (index, .failure(error), attempt.unresolved)
                        }
                    }
                }
                var all: [(Int, Result<ModelReply, Error>, Bool)] = []
                for await outcome in group { all.append(outcome) }
                return all.sorted { $0.0 < $1.0 }
            }
            for (job, (_, outcome, pending)) in zip(batch, outcomes) {
                let source = job.map { "图\($0.number)" }.joined(separator: "、")
                do {
                    let reply = try outcome.get()
                    guard !reply.images.isEmpty else { uncertain = true; throw MeloError.message("The service returned no picture.") }
                    if !reply.text.isEmpty { notes.insert(reply.text) }
                    for payload in reply.images {
                        let image: LocalImage
                        do {
                            image = try library.storeResult(payload, title: action == .edit ? "修改后的图片" : "生成的图片", references: job.map(\.id), runID: runID)
                        } catch {
                            unsaved = true
                            failures.append(source + ": " + error.localizedDescription)
                            continue
                        }
                        made.append(image)
                        results.append("图\(number(image).number)" + (source.isEmpty ? "" : " from \(source)"))
                    }
                } catch {
                    uncertain = uncertain || pending
                    failures.append((source.isEmpty ? "" : source + ": ") + error.localizedDescription)
                }
            }
            onProgress(0, results.count - before)
        }
        if uncertain || unsaved {
            // Keep the cursor in flight even for a partial batch. The next action
            // is reconciliation (or local recovery), never automatic regeneration.
            awaitingReconciliation = true
            let issue = unsaved ? "The service returned a picture but local saving failed." : "The service may have processed the request."
            return PhoneToolResult(output: PhoneToolEnvelope.failure("OPERATION_UNCERTAIN", "\(issue) Saved \(results.count). Check the result before any further request."))
        }
        let waiting = jobs.count - started
        if waiting > 0 { failures.append("\(waiting) not started: the user has added something; read it first.") }
        guard !results.isEmpty else { return PhoneToolResult(output: PhoneToolEnvelope.failure(Self.failed, failures.joined(separator: "\n") + "\nNo picture was made. Tell the user why; do not send the same request again.")) }
        var output: [String: Any] = ["made": results]
        if !failures.isEmpty { output["failed"] = failures }
        if !notes.isEmpty { output["note"] = notes.sorted() }
        return PhoneToolResult(output: PhoneToolEnvelope.success(String(decoding: (try? JSONSerialization.data(withJSONObject: output, options: [.sortedKeys])) ?? Data("{}".utf8), as: UTF8.self)))
    }
}
