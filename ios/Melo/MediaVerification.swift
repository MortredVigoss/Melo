#if DEBUG && targetEnvironment(simulator)
import UIKit

/// Simulator-only acceptance for video handling through the real ChatStore send path, with a fake
/// model (no account or network). Pictures: ImageWorkflowVerification.
@MainActor enum MediaVerification {
    static func run() async {
        let url = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("Melo/media-verification.json")
        var result: [String: Any] = ["passed": false]
        do {
            // A real video (pushed into Documents by the test script): frames + transcript note,
            //    sent as frames with the transcript text, and only a short line kept in the chat.
            let sample = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0].appendingPathComponent("media-verification-sample.mp4")
            if FileManager.default.fileExists(atPath: sample.path) {
                let digest = try await VideoStudy.digest(url: sample, name: "sample.mp4")
                guard digest.frameTimes == [0, 12, 24, 36, 48], digest.frames.count == 5 else { throw MeloError.message("视频抽帧不对：\(digest.frameTimes)") }
                var lastPrompt = ""
                let videoStore = ChatStore(directory: FileManager.default.temporaryDirectory.appendingPathComponent("media-video-" + UUID().uuidString), replyLoader: { messages, _ in
                    lastPrompt = messages.last?.content ?? ""; return ModelReply(text: "视频讲的是测试画面。")
                })
                guard let videoChat = videoStore.newChat() else { throw MeloError.message("无法创建对话") }
                videoStore.pendingVideos[videoChat] = digest
                videoStore.send("", chatID: videoChat)
                for _ in 0..<200 where videoStore.anySending { try? await Task.sleep(nanoseconds: 25_000_000) }
                let messages = videoStore.chats.first(where: { $0.id == videoChat })?.messages ?? []
                guard lastPrompt.contains("随后的 5 张图片"), lastPrompt.contains("视频语音文字稿") else { throw MeloError.message("模型没有收到视频画面说明：\(lastPrompt.prefix(120))") }
                guard messages.first?.content.hasSuffix(VideoStudy.chatLine(digest)) == true, messages.last?.role == "assistant", videoStore.pendingVideos[videoChat] == nil else { throw MeloError.message("视频消息保存不对") }
                guard videoStore.saveVideoKnowledge(digest), videoStore.preferences.knowledge?.last?.title == "视频：sample.mp4" else { throw MeloError.message("视频没有存入知识") }
                result["video"] = ["frames": digest.frames.count, "times": digest.frameTimes, "transcriptNote": digest.transcriptNote]
            } else { result["video"] = "未提供样例视频" }
            result["passed"] = true
        } catch { result["error"] = error.localizedDescription }
        try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try? JSONSerialization.data(withJSONObject: result, options: [.prettyPrinted, .sortedKeys]).write(to: url, options: .atomic)
    }
}
#endif
