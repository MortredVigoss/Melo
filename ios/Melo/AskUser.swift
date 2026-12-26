import Foundation

/// How the Agent asks the user something on this phone, and what it may suggest to send next. The rules are the
/// shared ones (shared/agent/askUser.js, choices.js); this only carries them to the loop, the store and the page.
struct PhoneAsking {
    static let toolName = "ask_user"
    /// The question tool, when this turn may ask.
    var definition: PhoneToolDefinition? = nil
    /// Whether the answer may offer messages to send next: the user left it on, and there is a page to show them.
    var suggests = false
    /// What an earlier turn had done before the question the user now answers.
    var resumed: [String: Any]? = nil
    var workIsCurrent: (@MainActor () -> Bool)? = nil
    var workBinding: String? = nil

    static func value(_ action: String, _ fields: [String: Any]) -> Any? {
        var input = fields; input["action"] = action
        return SharedLoopPolicy.value("askUser", input)
    }
    static func definition(messages: [ChatMessage], inputTokens: Int) -> PhoneToolDefinition? {
        AgentLoopRequest.definition(value("definition", ["messages": messages.map(\.loopRow), "inputTokens": inputTokens]) as? [String: Any])
    }
    /// The lines of the finishing rules about asking and about suggestions, when there is room for them (`askUser.js`).
    static func rule(_ name: String) -> String { (AgentLoopContract.shared.raw["choices"] as? [String: Any])?[name] as? String ?? "" }
    static func hasRoom(inputTokens: Int) -> Bool { inputTokens >= ((AgentLoopContract.shared.raw["choices"] as? [String: Any])?["limits"] as? [String: Any])?["minInputTokens"] as? Int ?? .max }
    /// A question where no button can be tapped: the call hears its answers in one sentence.
    static func spoken(_ message: ChatMessage) -> String {
        guard let choices = message.choices, choices.isQuestion else { return message.content }
        return value("text", ["content": message.content, "choices": choices.object, "spoken": true]) as? String ?? message.content
    }
    /// An earlier message as the model reads it: with the answers that were offered under its question.
    static func forModel(_ message: ChatMessage) -> String {
        guard let choices = message.choices, choices.isQuestion else { return message.content }
        return value("forModel", ["content": message.content, "choices": choices.object]) as? String ?? message.content
    }
    /// The draft with an answer in front, for the user to add their conditions (`draftWithOption`).
    static func draft(_ draft: String, option: MessageChoices.Option, of choices: MessageChoices) -> String {
        let taken = choices.options.map { $0.label + " + " }.first { draft.hasPrefix($0) } ?? ""
        return option.label + " + " + draft.dropFirst(taken.count)
    }
    /// What may be shown below a message, whoever wrote the field.
    static func shown(_ message: ChatMessage) -> MessageChoices? {
        message.role == "assistant" ? message.choices.flatMap { MessageChoices(value("normalize", ["choices": $0.object])) } : nil
    }
}

/// What a turn had done before it asked, one file per conversation, as on the desktop (pendingQuestion.js). It is
/// written before the question is saved and read by the next turn, today or after a restart. It stays on this phone.
struct PhonePendingWork {
    let directory: URL
    private func file(_ chatID: String) -> URL { directory.appendingPathComponent(PhoneCoreTurn.fingerprint(chatID) + ".json") }
    /// The route is already a fingerprint of the actual recipient and credential,
    /// not a display name. Only a digest of this snapshot goes to disk.
    static func scope(route: String, agent: String, project: String?, permissions: [String], grants: [String],
                      access: [String: Bool], service: [String: Bool], sources: [String: Bool], knowledge: [String]) -> String {
        let snapshot: [String: Any] = ["route":route, "agent":agent, "project":project ?? "", "permissions":permissions.sorted(),
            "grants":grants.sorted(), "access":access, "service":service, "sources":sources, "knowledge":knowledge.sorted()]
        guard !route.isEmpty, let bytes = try? JSONSerialization.data(withJSONObject: snapshot, options: [.sortedKeys]) else { return "" }
        return PhoneCoreTurn.fingerprint(String(decoding: bytes, as: UTF8.self))
    }

    func save(_ work: Data, messageID: String, chatID: String, scope: String) throws {
        guard var record = try JSONSerialization.jsonObject(with: work) as? [String: Any] else { return }
        record["messageId"] = messageID
        record["scope"] = scope
        try BackgroundReplyStorage.write(JSONSerialization.data(withJSONObject: record), to: file(chatID))
    }
    func clear(_ chatID: String) { try? FileManager.default.removeItem(at: file(chatID)) }
    /// Messages include the user turn being submitted (or retried). A trace
    /// never answers a question, but any intervening user/assistant turn does.
    static func pendingID(_ messages: [ChatMessage]) -> String? {
        guard messages.last?.role == "user",
              let pending = messages.dropLast().last(where: { !PhoneToolTrace.isTrace($0) }),
              pending.role == "assistant", pending.choices?.isQuestion == true else { return nil }
        return pending.id
    }
    func resumed(_ messages: [ChatMessage], chatID: String, scope: String) -> [String: Any]? {
        guard let id = Self.pendingID(messages),
              let data = try? Data(contentsOf: file(chatID)), let record = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              id == record["messageId"] as? String else { return nil }
        return PhoneAsking.value("resume", ["record": record, "scope": scope, "questionId": id]) as? [String: Any]
    }
}
