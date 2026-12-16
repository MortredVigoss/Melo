#if DEBUG && targetEnvironment(simulator)
import Foundation

/// Simulator-only preview: A → B → C → back to A through the real send path with a fake
/// model, so the topic markers in the chat can be seen and the return can be tapped.
@MainActor enum TopicPreview {
    /// Isolated history with the public fields of a v1 tool receipt. The
    /// patch belongs to the assistant message, not to the tool or sync schema.
    static func compact() -> ChatStore {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("compact-" + UUID().uuidString)
        let question = ChatMessage(role: "user", content: "把展览列表的编号与说明排齐，间距改为 12px。")
        let ambiguous = ProcessInfo.processInfo.arguments.contains("-melo-preview-ambiguous")
        let header = ambiguous ? "" : "diff --git a/gallery.css b/gallery.css\n"
        let answer = ChatMessage(role: "assistant", content: """
        已对齐编号和说明，间距改为 12px。
        ```diff
        \(header)--- a/gallery.css
        +++ b/gallery.css
        @@ -1,4 +1,4 @@
         .exhibit {
        -  display: flex;
        -  gap: 6px;
        +  display: grid;
        +  gap: 12px;
         }
        ```
        """)
        let chat = Conversation(title: "展览动线与观众体验", messages: [question, answer])
        var record = ExecutionRecord(chatId: chat.id, query: question.content, requestedModel: "Preview")
        record.operations = [
            ExecutionOperation(id: "read", module: "files", name: "file_read", status: "completed", input: "path: gallery.css"),
            ExecutionOperation(id: "edit", module: "files", name: "file_edit", status: "completed",
                               input: "path: gallery.css", output: "Edited gallery.css")
        ]
        record.finish("completed", messageID: answer.id)
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            try JSONEncoder().encode(SyncSnapshot(chats: [chat])).write(to: folder.appendingPathComponent("conversations.json"))
            try JSONEncoder().encode([record]).write(to: folder.appendingPathComponent("execution-records.json"))
        } catch { fatalError("Compact conversation preview failed to prepare local records: \(error)") }
        let store = ChatStore(directory: folder, replyLoader: { _, _ in
            try await Task.sleep(for: .seconds(45))
            return ModelReply(text: "检查完成。")
        }, loadConnections: { [] })
        store.selectedConversationID = chat.id
        return store
    }


    static func store() -> ChatStore {
        let store = ChatStore(directory: FileManager.default.temporaryDirectory.appendingPathComponent("topic-preview-" + UUID().uuidString), replyLoader: { messages, _ in
            let question = (messages.last?.content ?? "").components(separatedBy: "\n\n[本轮参考").first ?? ""
            return ModelReply(text: "（示例回答）" + question)
        })
        guard let chat = store.newChat() else { return store }
        store.selectedConversationID = chat
        Task { @MainActor in
            for question in ["帮我写一个 Python 爬虫，抓取豆瓣电影 Top250 的片名和评分", "爬虫遇到 403 怎么办", "明天北京天气怎么样", "推荐几本科幻小说", "那个爬虫怎么加代理"] {
                store.send(question, chatID: chat)
                for _ in 0..<200 where store.anySending { try? await Task.sleep(nanoseconds: 25_000_000) }
            }
        }
        return store
    }
}
#endif
