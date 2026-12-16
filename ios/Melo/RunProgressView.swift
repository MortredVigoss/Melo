import SwiftUI

/// One disclosure per run. Removing the detail subtree also resets all file
/// disclosures. Live updates retain the state of rows with the same ID.
struct RunDisclosure: View {
    @Binding var selection: String?
    let key: String
    var reader: ScrollViewProxy? = nil
    let record: ExecutionRecord?
    var patches: [ReplyPatch] = []
    var status: String? = nil
    var background: String = ""
    var stop: (() -> Void)? = nil
    var requiresForeground = false
    private var expanded: Bool { selection == key }

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 6) {
                Button {
                    if expanded { selection = nil }
                    else { selection = key }
                } label: {
                    HStack(spacing: 7) {
                        if let status {
                            ProgressView().controlSize(.small).tint(meloGold)
                            Text(verbatim: status).foregroundStyle(.secondary).lineLimit(1)
                        }
                        Text("执行详情").foregroundStyle(meloAccent).layoutPriority(1)
                        Image(systemName: expanded ? "chevron.down" : "chevron.right")
                            .font(.caption2).foregroundStyle(.secondary)
                    }.font(.footnote).frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                        .contentShape(Rectangle())
                }.buttonStyle(.plain).id("run-header:" + key).accessibilityIdentifier("chat.execution")
                    .accessibilityValue(expanded ? Text("收起") : Text("展开"))
                if let stop {
                    Button(action: stop) { Text("停止").font(.footnote).frame(minWidth: 44, minHeight: 44) }
                        .foregroundStyle(meloAccent).accessibilityIdentifier("chat.stop")
                }
            }
            if requiresForeground && !background.isEmpty {
                Label { Text(verbatim: background) } icon: { Image(systemName: "exclamationmark.triangle") }
                    .font(.caption).foregroundStyle(meloGold).fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("chat.execution.foregroundWarning")
            }
            if expanded {
                let steps = record.map { RunProgress.steps($0, limit: .max) } ?? []
                let links = ReplyPatch.links(steps: steps, patches: patches)
                VStack(alignment: .leading, spacing: 8) {
                    RunProgressList(steps: steps, links: links, reader: reader, key: key)
                    ForEach(patches.filter { patch in !links.values.contains { $0.id == patch.id } }) { patch in
                        RunFileRow(title: String(localized: "差异预览"), path: patch.path ?? "", patch: patch,
                                   reader: reader, anchor: key + ":patch:" + String(patch.id))
                    }
                    if let record { ExecutionTimingView(record: record) }
                    if !requiresForeground && !background.isEmpty {
                        Text(verbatim: background).font(.caption).foregroundStyle(meloGold)
                    }
                }.padding(.leading, 12).padding(.bottom, 5)
                    .overlay(alignment: .leading) { Rectangle().fill(MeloTheme.edge).frame(width: 1) }
                    .onAppear { reader?.scrollTo("run-header:" + key, anchor: .top) }
            }
        }.frame(maxWidth: .infinity, alignment: .leading)
    }
}

struct RunProgressList: View {
    let steps: [RunStep]
    let links: [String: ReplyPatch]
    let reader: ScrollViewProxy?
    let key: String
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(steps) { step in
                if let receipt = step.receipt {
                    RunFileRow(title: step.title, path: receipt.path, patch: links[step.id], receipt: receipt,
                               reader: reader, anchor: key + ":" + step.id)
                } else {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Group {
                            switch step.state {
                            case .running: ProgressView().controlSize(.mini)
                            case .done: Image(systemName: "checkmark").foregroundStyle(meloGold)
                            case .failed: Image(systemName: "xmark").foregroundStyle(.red)
                            }
                        }.font(.caption2).frame(width: 14)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(verbatim: step.title).font(.footnote)
                            if !step.detail.isEmpty {
                                Text(verbatim: step.detail).font(.caption).foregroundStyle(.secondary).lineLimit(2)
                            }
                        }
                    }.accessibilityElement(children: .combine)
                }
            }
        }
    }
}

private struct RunFileRow: View {
    let title: String
    let path: String
    let patch: ReplyPatch?
    var receipt: RunFileReceipt? = nil
    let reader: ScrollViewProxy?
    let anchor: String
    @State private var open = false

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Button { open.toggle() } label: {
                HStack(spacing: 8) {
                    Image(systemName: receipt == nil ? "chevron.left.forwardslash.chevron.right" : "checkmark")
                        .font(.caption2).frame(width: 14)
                    Text(verbatim: title).layoutPriority(1)
                    if !path.isEmpty {
                        Text(verbatim: path).font(.system(.caption, design: .monospaced))
                            .lineLimit(1).truncationMode(.middle).foregroundStyle(MeloTheme.muted)
                    }
                    Image(systemName: open ? "chevron.down" : "chevron.right").font(.caption2)
                }.font(.footnote).foregroundStyle(meloAccent)
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).contentShape(Rectangle())
            }.buttonStyle(.plain).id(anchor).accessibilityIdentifier("chat.execution.file")
                .accessibilityValue(open ? Text("收起") : Text("展开"))
            if open && patch == nil {
                receiptText.onAppear { reader?.scrollTo(anchor, anchor: UnitPoint(x: 0.5, y: 0.25)) }
            }
        }.sheet(isPresented: Binding(get: { open && patch != nil }, set: { open = $0 })) {
            if let patch {
                NavigationStack {
                    ScrollView {
                        VStack(alignment: .leading, spacing: 12) {
                            ReplyPatchView(patch: patch)
                            receiptText
                        }.padding(16)
                    }.background(meloBackground).navigationTitle(Text(verbatim: path.isEmpty ? title : path))
                        .navigationBarTitleDisplayMode(.inline)
                        .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") { open = false } } }
                }.tint(meloAccent).presentationDetents([.large])
            }
        }
    }

    @ViewBuilder private var receiptText: some View {
        if let receipt {
            Text(verbatim: receipt.output.isEmpty ? receipt.path : receipt.output)
                .font(.caption).foregroundStyle(.secondary).textSelection(.enabled)
                .accessibilityIdentifier("chat.execution.receipt")
        }
    }
}

/// Keep reply patches distinct from file receipts. The copy action always
/// copies the full patch, even on a later page.
private struct ReplyPatchView: View {
    let patch: ReplyPatch
    @State private var page = 0
    private let pageSize = 160
    @ScaledMetric(relativeTo: .caption) private var lineHeight = 18.0

    var body: some View {
        let presentation = patch.presentation
        let lines = presentation.lines
        let pages = max(1, (lines.count + pageSize - 1) / pageSize)
        let current = min(page, pages - 1)
        let first = current * pageSize
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 4) {
                Text("回复中的差异").foregroundStyle(.secondary)
                if pages > 1 {
                    Button { page = current - 1 } label: {
                        Image(systemName: "chevron.left").frame(width: 44, height: 44)
                    }.disabled(current == 0).accessibilityLabel("上一页")
                    Text("\(current + 1)/\(pages)").monospacedDigit()
                        .accessibilityLabel("第 \(current + 1) 页，共 \(pages) 页")
                    Button { page = current + 1 } label: {
                        Image(systemName: "chevron.right").frame(width: 44, height: 44)
                    }.disabled(current + 1 == pages).accessibilityLabel("下一页")
                }
                Spacer(minLength: 0)
                Button { UIPasteboard.general.string = patch.text } label: {
                    Image(systemName: "doc.on.doc").frame(width: 44, height: 44)
                }.accessibilityLabel("复制代码").accessibilityIdentifier("chat.execution.copy")
            }.font(.caption).padding(.leading, 10)
            Divider()
            GeometryReader { size in
                ScrollView([.horizontal, .vertical]) {
                    VStack(alignment: .leading, spacing: 3) {
                        ForEach(first..<min(first + pageSize, lines.count), id: \.self) { i in
                            let line = lines[i]
                            let header = presentation.headers.contains(i)
                            let color: Color = header ? .secondary : line.hasPrefix("+") ? .green : line.hasPrefix("-") ? .red : .primary
                            Text(verbatim: line.isEmpty ? " " : line).foregroundStyle(color)
                        }
                    }.font(.system(.caption, design: .monospaced)).fixedSize().padding(10).textSelection(.enabled)
                        .frame(minWidth: size.size.width, alignment: .leading)
                }.scrollBounceBehavior(.basedOnSize).id(current)
            }
            .frame(height: min(248, CGFloat(min(pageSize, lines.count - first)) * lineHeight + 20))
        }.overlay { RoundedRectangle(cornerRadius: MeloTheme.controlRadius).stroke(MeloTheme.edgeRaised) }
    }
}
