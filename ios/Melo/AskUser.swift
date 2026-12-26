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
    /// The draft with the number of an answer in front, for the user to add their conditions (`draftWithNumber`).
    static func draft(_ draft: String, number: Int, of count: Int) -> String {
        let taken = (1...max(1, count)).map { "\($0) + " }.first { draft.hasPrefix($0) } ?? ""
        return "\(number) + " + draft.dropFirst(taken.count)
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
    func save(_ work: Data, messageID: String, chatID: String) throws {
        guard var record = try JSONSerialization.jsonObject(with: work) as? [String: Any] else { return }
        record["messageId"] = messageID
        try BackgroundReplyStorage.write(JSONSerialization.data(withJSONObject: record), to: file(chatID))
    }
    func clear(_ chatID: String) { try? FileManager.default.removeItem(at: file(chatID)) }
    /// The saved work for the message the user sends now. `messages` ends with that message.
    func resumed(_ messages: [ChatMessage], chatID: String) -> [String: Any]? {
        guard let text = messages.last?.content, let data = try? Data(contentsOf: file(chatID)),
              let record = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let index = messages.firstIndex(where: { $0.id == record["messageId"] as? String }) else { return nil }
        // Only a message that directly follows the question can be one of its answers.
        let choices = index == messages.count - 2 ? messages[index].choices?.object : nil
        return PhoneAsking.value("resume", ["record": record, "text": text, "choices": choices as Any? ?? NSNull()]) as? [String: Any]
    }
}
