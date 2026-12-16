import Foundation

// Live steps shown in the chat come only from the real execution record; running
// steps are always kept, finished ones trimmed to the most recent.
@main struct RunProgressTests {
    static func main() {
        var fileRun = ExecutionRecord(chatId: "chat", query: "Update CSS", requestedModel: "fixture")
        let edit = ExecutionOperation(id: "write", module: "files", name: "[agent:a] file_edit",
                                      status: "completed", input: "path: /temp/gallery.css", output: "Edited")
        let patch = ReplyPatch(id: 1, text: "--- /temp/gallery.css\n+++ /temp/gallery.css\n@@ -1 +1 @@\n-0\n+1")
        fileRun.operations = [edit]
        let edits = RunProgress.steps(fileRun, limit: .max)
        assert(edits.first?.receipt?.path == "/temp/gallery.css")
        assert(ReplyPatch.links(steps: edits, patches: [patch])["op:write"]?.id == 1)
        assert(ReplyPatch.links(steps: edits, patches: [patch, patch]).isEmpty)
        assert(ReplyPatch.links(steps: edits, patches: [.init(id: 2, text: "+++ b/notgallery.css")]).isEmpty)
        assert(ReplyPatch.links(steps: edits, patches: [.init(id: 3, text: "+++ b/gallery.css\n+++ b/other.css")]).isEmpty)
        let code = ReplyPatch(id: 4, text: "diff --git a/config.json b/config.json\n--- a/config.json\n+++ b/config.json\n@@ -1 +1 @@\n--- old\n+++ new")
        assert(code.path == "config.json" && code.presentation.headers == [1, 2])
        let multiple = ReplyPatch(id: 5, text: code.text + "\n--- a/other\n+++ b/other\n@@ -0,0 +1 @@\n+1")
        assert(multiple.path == nil && multiple.presentation.headers == [1, 2, 6, 7])
        for suffix in ["old mode 100644\nnew mode 100755", "similarity index 100%\nrename from z\nrename to x", "Binary files a/z and b/z differ"] {
            let extra = "diff --git a/z b/z\n" + suffix
            for combined in [code.text + "\n" + extra, extra + "\n" + code.text] {
                let ambiguous = ReplyPatch(id: 17, text: combined)
                assert(ambiguous.path == nil, "A second Git section must not link to one receipt")
            }
        }
        var nested = edit
        nested.input = "path: tests/config.json"
        fileRun.operations = [nested]
        assert(ReplyPatch.links(steps: RunProgress.steps(fileRun), patches: [code]).isEmpty)
        nested.input = "path: ./config.json"
        fileRun.operations = [nested]
        assert(ReplyPatch.links(steps: RunProgress.steps(fileRun), patches: [code])["op:write"]?.id == 4)
        let noRoot = ReplyPatch(id: 6, text: "--- a/gallery.css\n+++ b/gallery.css\n@@ -1 +1 @@\n-0\n+1")
        assert(ReplyPatch.links(steps: edits, patches: [noRoot]).isEmpty)
        fileRun.operations = [edit]
        assert(!RunProgress.shouldFollow(true, reading: "history"))
        assert(!RunProgress.shouldFollow(false, reading: nil))
        assert(RunProgress.shouldFollow(true, reading: nil))
        let literalB = ReplyPatch(id: 7, text: "--- b/config.json\n+++ b/config.json\n@@ -1 +1 @@\n-1\n+2")
        assert(literalB.path == "b/config.json")
        assert(code.path == "config.json")
        let created = ReplyPatch(id: 8, text: "diff --git a/config.json b/config.json\nnew file mode 100644\nindex 0000000..1111111\n--- /dev/null\n+++ b/config.json\n@@ -0,0 +1 @@\n+{}")
        assert(created.path == "config.json")
        var subdir = nested
        subdir.id = "sub"
        subdir.input = "path: b/config.json"
        fileRun.operations = [nested, subdir]
        let linked = ReplyPatch.links(steps: RunProgress.steps(fileRun), patches: [created, literalB])
        assert(linked["op:write"]?.id == created.id && linked["op:sub"]?.id == literalB.id)
        let plainDirs = ReplyPatch(id: 12, text: "--- a/config.json\n+++ b/config.json\n@@ -1 +1 @@\n-1\n+2")
        assert(ReplyPatch.links(steps: RunProgress.steps(fileRun), patches: [plainDirs]).isEmpty, "ambiguous a/ and b/ directories")
        let wrongHeader = ReplyPatch(id: 13, text: "diff --git a/x b/x\n" + plainDirs.text)
        assert(wrongHeader.path == nil)
        let ambiguous = ReplyPatch(id: 9, text: "--- /dev/null\n+++ b/config.json\n@@ -0,0 +1 @@\n+{}")
        assert(ReplyPatch.links(steps: RunProgress.steps(fileRun), patches: [ambiguous]).isEmpty)
        let mismatch = ReplyPatch(id: 10, text: "diff --git a/other b/other\nnew file mode 100644\n--- /dev/null\n+++ b/config.json\n@@ -0,0 +1 @@\n+{}")
        assert(mismatch.path == nil)
        fileRun.operations = [edit]
        var repeated = edit
        repeated.id = "write2"
        fileRun.operations.append(repeated)
        assert(ReplyPatch.links(steps: RunProgress.steps(fileRun), patches: [patch]).isEmpty)
        for status in ["queued", "running", "cancelled", "failed", "interrupted"] {
            repeated.status = status
            assert(RunFileReceipt(repeated) == nil)
        }
        repeated.status = "done"
        repeated.name = "file_read"
        assert(RunFileReceipt(repeated) == nil)
        repeated.name = "file_write"
        assert(RunFileReceipt(repeated)?.output == "Edited")
        repeated.name = "bash"
        assert(RunFileReceipt(repeated) == nil)

        let saved = Date(timeIntervalSince1970: 1_000)
        // The two tall Ultra boards must not be stretched into squares. The
        // visible slanted tip and hilt are inset inside a transparent square.
        var plates = Set<String>()
        for tier in [ReasoningAppearance.low, .medium, .high, .max] {
            for pose in [ConversationPose.idle, .think, .work] {
                let art = PortraitComposition(tier: tier, pose: pose)
                plates.insert(art.image)
                let layered = tier == .medium && pose == .idle
                assert(art.image == (layered ? "portrait" : "pose-\(tier.rawValue)-\(pose.rawValue)"))
                assert((art.fadeEnd == nil) == (tier == .max))
                let anchors = art.ornaments
                assert(anchors.clasp.x > 0.5 && anchors.clasp.x < anchors.brooch.x && anchors.brooch.x < 1)
                assert(anchors.clasp.y > 0 && anchors.clasp.y < anchors.brooch.y && anchors.brooch.y < 1)
                if let tail = art.fadeEnd {
                    assert(tail - 0.12 > anchors.brooch.y && tail <= 1)
                    if pose == .work { assert(tail == 0.932) }
                }
                for height in [CGFloat(84), 124, 259] {
                    let size = CGSize(width: height * 204 / 129, height: height)
                    let aspect: CGFloat = layered ? 204 / 129 : tier == .max && pose != .work ? 2 / 3 : 1
                    let rect = art.frame(in: size, aspect: aspect)
                    assert(abs(rect.width / rect.height - aspect) < 0.0001)
                    if tier == .max {
                        assert(rect.minX > 0 && rect.maxX < size.width)
                        let top: CGFloat = pose == .work ? 0.085 : 0.018
                        let bottom: CGFloat = pose == .work ? 0.89 : 0.99
                        assert(rect.minY + top * rect.height > height * 0.01)
                        assert(rect.minY + bottom * rect.height < height * 0.996)
                    }
                }
            }
        }
        assert(plates.count == 12)

        let until = saved.addingTimeInterval(ConversationPose.readingHold)
        assert(until.timeIntervalSince(saved) == 30)
        let cases: [(ConversationPose?, Bool, Date?, Date, ConversationPose)] = [
            (nil, false, nil, saved, .idle), (nil, true, until, saved, .think),
            (.work, true, nil, until.addingTimeInterval(60), .work),
            (.work, false, until, until.addingTimeInterval(-0.001), .work),
            (.work, false, until, until, .idle), (nil, false, until, saved, .work),
            (nil, false, until, until.addingTimeInterval(60), .idle),
            (.idle, false, until, saved, .idle), (.idle, true, until, saved, .idle)
        ]
        for (intent, sending, deadline, now, expected) in cases {
            assert(ConversationPose.current(intent: intent, sending: sending, readingUntil: deadline, now: now) == expected)
        }
        assert((ReasoningAppearance.reported(["model": "high", "reasoning": false]) ?? .medium) == .medium)
        assert((ReasoningAppearance.reported(["reasoning_effort": "future"]) ?? .medium) == .medium)
        assert(ReasoningAppearance.reported(["reasoning_effort": "LOW"]) == .low)
        assert(ReasoningAppearance.reported(["output_config": ["effort": "high"]]) == .high)
        assert(ReasoningAppearance.reported(["reasoning": ["effort": "xhigh"]]) == .max)
        var record = ExecutionRecord(chatId: "c", query: "q", requestedModel: "m")
        record.pipeline = (1...8).map { ExecutionStage(id: "s\($0)", name: "步骤 \($0)", status: $0 == 3 ? "running" : $0 == 5 ? "failed" : "completed", output: "第 \($0) 步\n详情") }
        record.pipeline?.append(ExecutionStage(id: "reply:render", name: "本机聊天渲染", status: "completed"))
        record.operations = [ExecutionOperation(id: "o1", module: "search", name: "native_web_search", status: "running", query: "悉尼天气")]
        let steps = RunProgress.steps(record, limit: 4)
        assert(steps.count == 4, "\(steps.map(\.title))")
        assert(steps.map(\.id) == ["stage:s6", "stage:s7", "stage:s8", "op:o1"])
        assert(RunProgress.steps(record).map(\.id) == ["stage:s7", "stage:s8", "op:o1"])
        record.operations = (1...6).map { ExecutionOperation(id: "p\($0)", module: "files", name: "read", status: "running") }
        assert(RunProgress.steps(record).map(\.id) == ["op:p4", "op:p5", "op:p6"])
        assert(record.operations.count == 6)
        assert(!steps.contains { $0.title == "本机聊天渲染" } && !steps.contains { $0.detail.contains("\n") })
        assert(RunProgress.state("cancelled") == .failed && RunProgress.state("queued") == .running)
        // 2026-11-10. A running member shows its task; steps are in the order they happened, so the newest
        // stage is not the one that is cut; a call the loop answered or refused reads in words.
        var live = ExecutionRecord(chatId: "c", query: "q", requestedModel: "m")
        live.pipeline = [ExecutionStage(id: "internal:1", name: "检索成员", status: "running", input: "读场馆页面，找今天的营业时间", startedAt: "2026-11-10T01:00:05.000Z")]
        assert(RunProgress.steps(live).first?.detail == "读场馆页面，找今天的营业时间", "a running member shows what it was asked to do")
        var ordered = ExecutionRecord(chatId: "c", query: "q", requestedModel: "m")
        ordered.pipeline = [ExecutionStage(id: "model:response", name: "模型请求", status: "completed", startedAt: "2026-11-10T01:00:01.000Z"),
                            ExecutionStage(id: "limit:delivery", name: "整理已确认的内容", status: "completed", output: "已通过核对", startedAt: "2026-11-10T01:00:09.000Z")]
        ordered.operations = (2...7).map { ExecutionOperation(id: "o\($0)", module: "search", name: "网页 · 打开", status: "completed", input: "https://a.example/\($0)", startedAt: "2026-11-10T01:00:0\($0).000Z") }
        let recent = RunProgress.steps(ordered, limit: 3)
        assert(recent.map(\.id) == ["op:o6", "op:o7", "stage:limit:delivery"], "the last thing that happened is the last row: \(recent.map(\.id))")
        func refused(_ name: String, _ code: String?, ok: Bool = false) -> ExecutionToolCall {
            ExecutionToolCall(iteration: 0, call: ResponsesFunctionCall(callID: "x", name: name, arguments: "{}"), args: OrderedJSON.arguments("{}"),
                              outcome: PhoneToolEnvelope.finalize(ok: ok, error: code, output: ""), executed: false, started: Date(), finished: Date())
        }
        let denied = RunProgress.unexecuted(refused("open_url", "CAPABILITY_DENIED"))
        assert(denied.name == "网页 · 打开" && denied.status == "failed" && denied.output == "未执行：当前没有这项权限", "\(denied)")
        let reused = RunProgress.unexecuted(refused("reminders_create", nil, ok: true))
        assert(reused.status == "completed" && reused.output == "沿用已保存的结果" && reused.name.hasPrefix("手机数据 · "), "a result reused after a pause is not a failure: \(reused)")
        assert(RunProgress.unexecuted(refused("melo_escalate", nil, ok: true)).output == "已记录")
        assert(RunProgress.stopReason("NO_PROGRESS") == "连续几轮没有新进展（NO_PROGRESS）" && RunProgress.stopReason("SOMETHING_NEW") == "SOMETHING_NEW")
        assert(RunProgress.unexecuted(refused("web_screenshot", "TOO_MANY_SCREENSHOTS")).output == "未执行：本次回复的截图次数已用完")
        let unknown = RunProgress.unexecuted(refused("mystery_tool", "SOME_NEW_CODE"))
        assert(unknown.name == "工具 · mystery_tool" && unknown.output == "未执行：SOME_NEW_CODE", "a code without wording is shown as it is")
        print("Run progress tests passed: rolling latest three, parallel calls capped, searches shown, render stage hidden")
    }
}
