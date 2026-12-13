import Foundation

enum ConversationPose: String {
    case idle, think, work

    static let readingHold: TimeInterval = 30

    static func current(intent: Self?, sending: Bool, readingUntil: Date?, now: Date = Date()) -> Self {
        if intent == .idle { return .idle }
        if sending { return intent == .work ? .work : .think }
        return readingUntil.map { now < $0 } == true ? .work : .idle
    }
}

/// What a running reply is doing right now, for the chat itself (the task space
/// shows the full record). Built only from the real execution record: model
/// requests, searches, image work, phone data, team members, supplements.
struct RunStep: Equatable, Identifiable {
    enum State: Equatable { case running, done, failed }
    let id: String
    let title: String
    let detail: String
    let state: State
    var receipt: RunFileReceipt? = nil
}

/// A portable tool receipt describes a completed operation. A diff included
/// in an answer is separate evidence, never a reason to claim a successful edit.
struct RunFileReceipt: Equatable {
    let path: String
    let output: String

    static func tool(_ name: String) -> String {
        guard name.hasPrefix("[agent:") || name.hasPrefix("[skill:"),
              let end = name.firstIndex(of: "]") else { return name }
        return name[name.index(after: end)...].trimmingCharacters(in: .whitespaces)
    }

    init?(_ operation: ExecutionOperation) {
        guard RunProgress.state(operation.status) == .done,
              ["file_edit", "file_write"].contains(Self.tool(operation.name)) else { return nil }
        let input = operation.input.split(separator: "\n")
        let location = input.first { $0.hasPrefix("path:") || $0.hasPrefix("file_path:") }
        path = location?.drop(while: { $0 != ":" }).dropFirst().trimmingCharacters(in: .whitespaces) ?? ""
        output = operation.output.isEmpty ? operation.resultSummary : operation.output
        guard !output.isEmpty || !path.isEmpty else { return nil }
    }
}

struct ReplyPatch: Identifiable {
    let id: Int
    let text: String
    // Parse only when the disclosure needs the patch. A code line inside a
    // hunk can look exactly like a header, even across a page boundary.
    struct Presentation {
        let lines: [String]
        let headers: Set<Int>
        let path: String?
    }

    var presentation: Presentation {
        let lines = text.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n")
        var headers = Set<Int>()
        var old = 0, new = 0
        func count(_ range: Substring) -> Int {
            let parts = range.split(separator: ",")
            return parts.count == 2 ? Int(parts[1]) ?? 0 : 1
        }
        for (i, line) in lines.enumerated() {
            if line.hasPrefix("diff --git ") { old = 0; new = 0; continue }
            if line.hasPrefix("@@ ") {
                let parts = line.split(separator: " ", maxSplits: 3)
                if parts.count >= 3 { old = count(parts[1]); new = count(parts[2]) }
                continue
            }
            if old > 0 || new > 0 {
                if old > 0 && (line.hasPrefix("-") || line.hasPrefix(" ")) { old -= 1 }
                if new > 0 && (line.hasPrefix("+") || line.hasPrefix(" ")) { new -= 1 }
                continue
            }
            if line.hasPrefix("--- "), i + 1 < lines.count, lines[i+1].hasPrefix("+++ ") {
                headers.insert(i)
                headers.insert(i+1)
            }
        }
        // A mode-only change, rename or binary section has no ---/+++ pair.
        // Such a multi-file patch cannot be attributed to one file receipt.
        let sections = lines.indices.filter { lines[$0].hasPrefix("diff --git ") }
        guard sections.count <= 1,
              !lines.contains(where: { $0.hasPrefix("diff --cc ") || $0.hasPrefix("diff --combined ") }),
              sections.first.map({ $0 < (headers.min() ?? 0) }) ?? true
        else { return Presentation(lines: lines, headers: headers, path: nil) }
        var path: String?
        if headers.count == 2, let index = headers.max() {
            var value = lines[index].dropFirst(4).prefix(while: { $0 != "\t" })
            let original = lines[index - 1].dropFirst(4).prefix(while: { $0 != "\t" })
            // In a plain unified diff "b/" may be a real directory.
            if original == "/dev/null" && value.hasPrefix("b/") {
                // A plain diff may target an actual b/ directory. Require the
                // matching Git header and creation marker before linking.
                let target = value.dropFirst(2)
                let prefix = lines[..<(index - 1)]
                guard let start = prefix.lastIndex(where: { $0.hasPrefix("diff --git ") }),
                      lines[start] == "diff --git a/\(target) b/\(target)",
                      prefix[start...].contains(where: { $0.hasPrefix("new file mode ") })
                else { return Presentation(lines: lines, headers: headers, path: nil) }
                value = target
            } else if original.hasPrefix("a/") && value.hasPrefix("b/") {
                // A plain diff may compare literal a/ and b/ directories.
                // Only a matching Git file header authorizes stripping them.
                let prefix = lines[..<(index - 1)]
                guard let start = prefix.lastIndex(where: { $0.hasPrefix("diff --git ") }),
                      lines[start] == "diff --git \(original) \(value)"
                else { return Presentation(lines: lines, headers: headers, path: nil) }
                value = value.dropFirst(2)
            }
            if !value.isEmpty && value != "/dev/null" { path = String(value) }
        }
        return Presentation(lines: lines, headers: headers, path: path)
    }
    var path: String? { presentation.path }

    // Do not pair an example with an unrelated edit, or guess which of
    // several writes to the same file it shows. Keep its source label in UI.
    static func links(steps: [RunStep], patches: [ReplyPatch]) -> [String: ReplyPatch] {
        guard !patches.isEmpty else { return [:] }
        func relative(_ path: String) -> Substring {
            path.hasPrefix("./") ? path.dropFirst(2) : path[...]
        }
        var links: [String: ReplyPatch] = [:]
        var ambiguous = Set<String>()
        for patch in patches {
            guard let path = patch.path, !path.isEmpty else { continue }
            let matches = steps.filter { step in
                guard let file = step.receipt else { return false }
                // No workspace root is available in a portable receipt.
                // Only remove an explicit current-directory prefix.
                return relative(file.path) == relative(path)
            }
            guard matches.count == 1, let id = matches.first?.id else { continue }
            if links[id] != nil { ambiguous.insert(id) }
            links[id] = patch
        }
        for id in ambiguous { links[id] = nil }
        return links
    }
}



enum RunProgress {
    static func shouldFollow(_ following: Bool, reading: String?) -> Bool {
        following && reading == nil
    }

    static func state(_ status: String) -> RunStep.State {
        switch status {
        case "completed", "done", "succeeded": return .done
        case "failed", "cancelled", "error", "interrupted": return .failed
        default: return .running
        }
    }
    /// Latest steps first-to-last, at most `limit`, older events remain in the full execution record.
    static func steps(_ record: ExecutionRecord, limit: Int = 3) -> [RunStep] {
        var timed: [(step: RunStep, at: String)] = []
        for stage in record.pipeline ?? [] where stage.id != "reply:render" {
            // A stage that is still running has no result yet: it shows what it was asked to do
            // (a member's task), as on the desktop. The row used to be blank until the member reported.
            let text = stage.output.isEmpty ? stage.input : stage.output
            let detail = String(text.replacingOccurrences(of: "\n", with: " ").prefix(80))
            timed.append((RunStep(id: "stage:" + stage.id, title: String(localized: String.LocalizationValue(stage.name)), detail: detail, state: state(stage.status)), stage.startedAt ?? stage.finishedAt ?? ""))
        }
        for operation in record.operations {
            let what: String = operation.query.isEmpty ? operation.input : operation.query
            let summary: String = operation.resultSummary.isEmpty ? what : what + " · " + operation.resultSummary
            let title: String
            switch RunFileReceipt.tool(operation.name) {
            case "native_web_search": title = String(localized: "联网搜索")
            case "file_read": title = String(localized: "读取文件")
            case "file_edit": title = String(localized: "修改文件")
            case "file_write": title = String(localized: "写入文件")
            default: title = operation.name
            }
            timed.append((RunStep(id: "op:" + operation.id, title: title, detail: String(summary.prefix(80)), state: state(operation.status), receipt: RunFileReceipt(operation)), operation.startedAt ?? operation.finishedAt ?? ""))
        }
        // In the order things happened, as on the desktop (runSteps.js). Stages and tool calls used to be
        // listed one group after the other, so with more steps than fit the most recent stages were the
        // ones cut. Records without times on every step keep the old order.
        let steps = timed.allSatisfy { !$0.at.isEmpty }
            ? timed.enumerated().sorted { ($0.element.at, $0.offset) < ($1.element.at, $1.offset) }.map(\.element.step)
            : timed.map(\.step)
        return Array(steps.suffix(max(0, limit)))
    }

    /// Why the loop stopped itself, in words; the code stays next to them. Unknown codes are shown as they are.
    static let stopReasons: [String: String] = [
        "REPEATED_TOOL_FAILURE": "工具连续失败", "NO_PROGRESS": "连续几轮没有新进展", "GOAL_CHECK_LIMIT": "核对次数已用完",
        "ROUND_LIMIT": "已到执行轮数上限", "DEADLINE_EXCEEDED": "已到运行时限", "GOAL_CHECK_TOOLS": "核对时出现了工具调用",
    ]
    static func stopReason(_ code: String) -> String { stopReasons[code].map { $0 + "（" + code + "）" } ?? code }
    /// The name a tool is shown under, the same one its executed calls carry in the run record.
    static func toolName(_ id: String) -> String {
        if let web = WebPageToolSpec.named(id) { return web.recordName }
        if let device = DeviceToolSpec.named(id) { return "手机数据 · " + device.actionLabel }
        return ["read_history": "早期对话 · 读取原文", "calculator": "计算", "route_task": "派单", "task_progress": "任务进度", "melo_escalate": "切换模型", "web_search": "联网搜索"][id] ?? "工具 · " + id
    }
    /// Why a call did not reach its tool, in words. Codes without an entry are shown as they are.
    static let refusals: [String: String] = [
        "CAPABILITY_DENIED": "当前没有这项权限", "PERMISSION_DENIED": "已被拒绝", "UNKNOWN_TOOL": "没有这个工具", "ROUTE_DENIED": "现在不能派单",
        "ALREADY_EXECUTED": "同样的操作已经完成", "ALREADY_ATTEMPTED": "同样的操作已经尝试过", "REPEATED_FAILURE": "同样的调用已连续失败",
        "BUDGET_EXHAUSTED": "运行预算已用完", "ABORTED": "已停止", "INVALID_TOOL_ARGUMENTS": "参数不符合要求", "INVALID_ARGS": "参数不符合要求",
        "PREREQUISITE_MISSING": "前置步骤尚未完成", "ROUTING_REQUIRES_STRONG": "需要先切换到更强的模型", "TOOL_NOT_PERMITTED": "本轮不允许",
        "TOO_MANY_SCREENSHOTS": "本次回复的截图次数已用完",
    ]
    /// A call the loop answered or refused itself, without reaching a tool, as one row of the record.
    /// A call Melo answered (a saved result reused after a pause, a request to switch model) is not a
    /// failure; it used to be shown as one, like every refusal, under the tool's internal name and
    /// with the bare reason code (2026-11-10).
    static func unexecuted(_ call: ExecutionToolCall) -> (name: String, status: String, output: String) {
        let name = toolName(call.toolId)
        if call.status != "error" { return (name, "completed", call.toolId == "melo_escalate" ? "已记录" : "沿用已保存的结果") }
        let code = call.code ?? "UNKNOWN"
        return (name, "failed", "未执行：" + (refusals[code] ?? code))
    }
}
