import SwiftUI

struct UsageBudgetEditor: View {
    @Binding var json: String
    var model: String
    var connectionID: String
    var editing = true
    @State private var records=[[String:Any]]()
    @State private var correctionID=""
    @State private var correctionCost=""
    @State private var correctionQuantities="{}"
    @State private var confirmed=false
    @State private var status = ""
    @State private var textDrafts=[String:String]()
    private var value: [String: Any] { ((try? JSONSerialization.jsonObject(with:Data(json.utf8))) as? [String: Any]) ?? [:] }
    private func write(_ value: [String: Any]) { if let data = try? JSONSerialization.data(withJSONObject:value, options:[.prettyPrinted,.sortedKeys]) { json=String(decoding:data,as:UTF8.self) } }
    private func field(_ title: String, key: String, fallback: String = "") -> some View {
        VStack(alignment:.leading,spacing:4) {
        Text(LocalizedStringKey(title)).font(.caption).foregroundStyle(.secondary)
        TextField(LocalizedStringKey(title), text: Binding(get:{ textDrafts[key] ?? value[key].map { String(describing:$0) } ?? fallback },set:{ text in textDrafts[key]=text;var p=value;p[key]=text;write(p) })).textFieldStyle(.roundedBorder).accessibilityIdentifier("usage."+key)
        }
    }
    private func limit(_ title: String, period: String, metric: String) -> some View {
        let fieldKey="limit."+period+"."+metric
        return VStack(alignment:.leading,spacing:4) {
        Text(LocalizedStringKey(title)).font(.caption).foregroundStyle(.secondary)
        TextField(LocalizedStringKey(title), text: Binding(get:{
            if let draft=textDrafts[fieldKey] { return draft }
            let row=(value["limits"] as? [[String: Any]] ?? []).first { $0["period"] as? String == period && $0["metric"] as? String == metric }
            return (row?["max"] as? Double).map { String($0) } ?? ""
        },set:{ text in
            textDrafts[fieldKey]=text
            var p=value, rows=(p["limits"] as? [[String: Any]] ?? []).filter { !($0["period"] as? String == period && $0["metric"] as? String == metric) }
            if !text.isEmpty { rows.append(["period":period,"metric":metric,"max":Double(text) as Any? ?? text]) }
            p["limits"]=rows;write(p)
        })).textFieldStyle(.roundedBorder).accessibilityIdentifier("usage."+fieldKey)
        }
    }
    private func meter(_ title: String, metric: String, per: Double, reservation: Bool = false) -> some View {
        let fieldKey=(reservation ? "reserve." : "price."+model+".")+metric
        return VStack(alignment:.leading,spacing:4) {
        Text(LocalizedStringKey(title)).font(.caption).foregroundStyle(.secondary)
        TextField(LocalizedStringKey(title), text:Binding(get:{
            if let draft=textDrafts[fieldKey] { return draft }
            if reservation { return ((value["reserve"] as? [String: Any])?[metric] as? Double).map { String($0) } ?? "" }
            let prices=value["prices"] as? [String: [String: Any]], rows=prices?[model]?["meters"] as? [[String: Any]] ?? []
            return (rows.first { $0["metric"] as? String == metric }?["price"] as? Double).map { String($0) } ?? ""
        },set:{ text in
            textDrafts[fieldKey]=text
            var p=value
            if reservation {
                var r=p["reserve"] as? [String: Any] ?? [:];r[metric]=text.isEmpty ? nil : Double(text) as Any? ?? text;p["reserve"]=r
            } else {
                var prices=p["prices"] as? [String: [String: Any]] ?? [:], row=prices[model] ?? [:]
                var rows=(row["meters"] as? [[String: Any]] ?? []).filter { $0["metric"] as? String != metric }
                if !text.isEmpty { rows.append(["metric":metric,"price":Double(text) as Any? ?? text,"per":per]) }
                row["meters"]=rows;prices[model]=rows.isEmpty ? nil : row;p["prices"]=prices
            }
            write(p)
        })).textFieldStyle(.roundedBorder).accessibilityIdentifier("usage."+fieldKey)
        }
    }
    var body: some View {
        DisclosureGroup("用量与预算") {
            Text("本机独立额度；其他设备请分配各自份额。未知费用不会当成零。").font(.caption).foregroundStyle(.secondary)
            Group {
            field("币种",key:"currency",fallback:"USD")
            field("预算时区",key:"timeZone",fallback:"UTC")
            limit("每日金额上限",period:"day",metric:"cost")
            limit("每月金额上限",period:"month",metric:"cost")
            limit("每次任务金额上限",period:"task",metric:"cost")
            limit("每日 Token 上限",period:"day",metric:"tokens")
            limit("每日请求次数上限",period:"day",metric:"requests")
            limit("每日语音秒数上限",period:"day",metric:"seconds")
            Text("上限留空表示不限；填 0 表示停止新请求。修改额度后可以继续原任务。").font(.caption)
            DisclosureGroup("当前模型价格") {
                meter("普通输入 / 百万 Token",metric:"input",per:1e6)
                meter("输出 / 百万 Token",metric:"output",per:1e6)
                meter("缓存读取 / 百万 Token",metric:"cached",per:1e6)
                meter("缓存写入 / 百万 Token",metric:"cacheWrite",per:1e6)
                meter("语音 / 分钟",metric:"seconds",per:60)
                meter("每张图片",metric:"images",per:1)
                meter("每次请求",metric:"requests",per:1)
            }
            DisclosureGroup("每次调用预留") {
                Text("预留是估算；服务延迟或超出预留可能造成超额。启用语音额度时，需要设置单次预留秒数，到时自动结束。").font(.caption)
                meter("预留普通输入 Token",metric:"input",per:1,reservation:true)
                meter("预留输出 Token",metric:"output",per:1,reservation:true)
                meter("预留缓存读取 Token",metric:"cached",per:1,reservation:true)
                meter("预留缓存写入 Token",metric:"cacheWrite",per:1,reservation:true)
                meter("预留总 Token",metric:"tokens",per:1,reservation:true)
                meter("预留语音秒数",metric:"seconds",per:1,reservation:true)
                meter("预留图片数量",metric:"images",per:1,reservation:true)
            }
            DisclosureGroup("其他计费单位") { TextEditor(text:$json).font(.system(.caption,design:.monospaced)).frame(height:160) }
            }.disabled(!editing)
            Button("查看用量") {
                do { let s=try NativeUsageBudget.summary(id:connectionID,json:json);records=(s["recent"] as? [[String:Any]] ?? []).filter { $0["cost"] is NSNull || $0["status"] as? String == "pending" };let totals=s["totals"] as? [String:[String:Any]] ?? [:];status=["day","month"].map { period in
                    let row=totals[period] ?? [:], amount=(row["estimatedCost"] as? Double).map { String(format:"%.4f",$0) } ?? NSLocalizedString("未知",comment:"")
                    return NSLocalizedString(period,comment:"") + ": " + amount + " " + (s["currency"] as? String ?? "") + " · " + String(row["requests"] as? Int ?? 0) + " " + NSLocalizedString("requests",comment:"")
                }.joined(separator:"\n") }
                catch { status=error.localizedDescription }
            }
            if !records.isEmpty {
                DisclosureGroup("核对未知用量") {
                    Text("仅在已核对供应商记录后填写。原回执保留；仍在运行的请求不能修改。").font(.caption)
                    Picker("调用记录",selection:$correctionID) {
                        Text("—").tag("")
                        ForEach(records.indices,id:\.self) { i in
                            Text(verbatim:(records[i]["model"] as? String ?? "")+" · "+Date(timeIntervalSince1970:(records[i]["at"] as? Double ?? 0)/1000).formatted()).tag(records[i]["id"] as? String ?? "")
                        }
                    }
                    TextField("已核对金额",text:$correctionCost)
                    Text("已核对用量 JSON").font(.caption)
                    TextEditor(text:$correctionQuantities).font(.system(.caption,design:.monospaced)).frame(height:80)
                    Toggle("我已核对该调用的金额和用量",isOn:$confirmed)
                    Button("保存核对结果") {
                        do {
                            guard let cost=Double(correctionCost), let quantities=try JSONSerialization.jsonObject(with:Data(correctionQuantities.utf8)) as? [String:Any] else { throw UsageBudgetFailure(message:NSLocalizedString("请填写已核对金额。",comment:"")) }
                            try NativeUsageBudget.reconcile(id:correctionID,connection:connectionID,json:json,cost:cost,quantities:quantities,confirmed:confirmed)
                            records=[];confirmed=false;status=NSLocalizedString("核对结果已保存。",comment:"")
                        } catch { status=error.localizedDescription }
                    }.disabled(!confirmed || correctionID.isEmpty)
                }
            }
            if !status.isEmpty { ScrollView { Text(verbatim:status).font(.caption).textSelection(.enabled) }.frame(maxHeight:180) }
        }.onChange(of:connectionID) { _ in textDrafts=[:];status="" }
    }
}
