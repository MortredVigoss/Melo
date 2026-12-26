#if DEBUG && targetEnvironment(simulator)
import UIKit

/// Fixed answers for the conversation model and the picture service, with what they were asked.
final class PictureService: URLProtocol, @unchecked Sendable {
    private static let lock = NSLock()
    nonisolated(unsafe) private static var replies: [[String:Any]] = [], picture = Data(), failing = 0, hanging = 0
    nonisolated(unsafe) private(set) static var chats: [String] = [], pictures = 0
    static var log: String { "chats \(chats.count), pictures \(pictures), last " + String(chats.last?.suffix(300) ?? "") }
    /// `failing` / `hanging`: the number of the picture request that is refused or never answered.
    static func reset(picture: Data, replies: [[String:Any]], failing: Int = 0, hanging: Int = 0) {
        lock.lock(); defer { lock.unlock() }
        self.picture = picture; self.replies = replies; self.failing = failing; self.hanging = hanging; chats = []; pictures = 0
    }
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}
    override func startLoading() {
        var body = request.httpBody ?? Data()
        if let stream = request.httpBodyStream {
            stream.open(); defer { stream.close() }
            var buffer = [UInt8](repeating:0,count:65_536)
            while stream.hasBytesAvailable { let count = stream.read(&buffer,maxLength:buffer.count); if count <= 0 { break }; body.append(contentsOf:buffer.prefix(count)) }
        }
        Self.lock.lock(); defer { Self.lock.unlock() }
        var status = 200, answer: [String:Any]
        if request.url!.path.contains("/images/") {
            Self.pictures += 1
            if Self.pictures == Self.hanging { return }
            if Self.pictures == Self.failing { status = 400 }
            answer = ["model":"fixture-only","data":[["b64_json":Self.picture.base64EncodedString()]]]
        } else {
            Self.chats.append(String(decoding:body,as:UTF8.self))
            if Self.replies.isEmpty { status = 400; answer = ["error":["message":"no scripted answer"]] }
            else { let next = Self.replies.removeFirst(); answer = ["model":"fixture-chat","choices":[["index":0,"finish_reason":next["tool_calls"] == nil ? "stop" : "tool_calls","message":next]]] }
        }
        client?.urlProtocol(self,didReceive:HTTPURLResponse(url:request.url!,statusCode:status,httpVersion:"HTTP/1.1",headerFields:["Content-Type":"application/json"])!,cacheStoragePolicy:.notAllowed)
        client?.urlProtocol(self,didLoad:try! JSONSerialization.data(withJSONObject:answer)); client?.urlProtocolDidFinishLoading(self)
    }
}

@MainActor enum ImageWorkflowVerification {
    static var running=false
    static func fixture(_ blue: Bool) throws -> Data {
        let format=UIGraphicsImageRendererFormat();format.scale=1
        return UIGraphicsImageRenderer(size:CGSize(width:640,height:420),format:format).pngData { context in
            UIColor(white:0.035,alpha:1).setFill();context.fill(CGRect(x:0,y:0,width:640,height:420))
            (blue ? UIColor.systemBlue : UIColor.systemOrange).setFill();context.cgContext.fillEllipse(in:CGRect(x:220,y:80,width:200,height:200))
            let attrs:[NSAttributedString.Key:Any]=[.font:UIFont.systemFont(ofSize:30,weight:.medium),.foregroundColor:UIColor.white]
            "MELO IMAGE QA".draw(at:CGPoint(x:180,y:315),withAttributes:attrs)
        }
    }
    static func run() async {
        guard !running else{return};running=true
        let parent=FileManager.default.urls(for:.applicationSupportDirectory,in:.userDomainMask)[0]
        let root=parent.appendingPathComponent("ImageVerification-"+UUID().uuidString)
        var result:[String:Any]=["passed":false,"realProvider":false]
        do {
            let orange=try fixture(false),blue=try fixture(true)
            var connection = LLMConnection(id:"picture-chat",name:"Picture chat",baseURL:"https://fixture.invalid/v1",model:"fixture-chat",key:"fixture-only")
            var disabled = connection; disabled.id = "no-pictures"; disabled.model = "opaque-image"
            disabled.modelCapabilities = ["opaque-image":["imageGen":false]]
            let network = URLSessionConfiguration.ephemeral; network.protocolClasses = [PictureService.self]
            let session = URLSession(configuration:network)
            // The conversation goes through the real loop: a scripted model names pictures by number, a fixed service answers.
            func open(_ name: String) -> (ChatStore, String) {
                let store = ChatStore(directory:root.appendingPathComponent(name),loadConnections:{[connection,disabled]},session:session), chat = store.newChat()!
                _ = store.updatePreferences { $0.chatModels = [chat:ConversationModel(connectionID:connection.id,model:connection.model)] }
                return (store,chat)
            }
            func settle(_ store: ChatStore) async throws { for _ in 0..<500 where store.anySending { try await Task.sleep(for:.milliseconds(20)) } }
            func call(_ arguments: String) -> [String:Any] { ["role":"assistant","content":"","tool_calls":[["id":"call-"+UUID().uuidString.prefix(8),"type":"function","function":["name":"image","arguments":arguments]]]] }
            func say(_ text: String) -> [String:Any] { ["role":"assistant","content":text] }
            func require(_ value: Bool, _ message: String) throws { if !value { throw MeloError.message(message) } }
            func made(_ store: ChatStore, _ chat: String) -> [LocalImage] { store.chats.first { $0.id == chat }?.messages.last.map { store.imageLibrary.images(for:$0.id) } ?? [] }

            // 1. One picture is changed as the model asks, saved with its original, and still there after a restart.
            let (store,chat) = open("edit"), input = try store.importImage(orange)
            PictureService.reset(picture:blue,replies:[call(#"{"action":"edit","pictures":[1],"prompt":"背景换成蓝色，其余不变"}"#),say("改好了。")])
            store.send("改一下背景墙，换成蓝色",chatID:chat,imageTask:ImageTaskPlan(references:[ImageReference(id:input.id)],size:"1536x1024"))
            try await settle(store)
            let output = made(store,chat)
            try require(output.count == 1 && output[0].referenceIDs == [input.id] && output[0].reportedModel == "fixture-only","修改结果没有保存或没有对应原图：\(store.error ?? "") \(PictureService.log)")
            try require(PictureService.pictures == 1 && PictureService.chats.count == 2 && PictureService.chats[1].contains("图2 from 图1"),"模型没有收到新图的编号")
            try require(store.executionRecords.last?.imageProgress?.saved == 1 && store.executionRecords.last?.imageProgress?.requested == 1,"图片进度不对")
            let restored = ChatStore(directory:root.appendingPathComponent("edit"),loadConnections:{[connection]},session:session)
            try require(made(restored,chat) == output && restored.imageLibrary.index.messages[store.executionRecords.last!.runId] == nil,"重启后图片关联不对")
            // 2. A later question without an attachment: the model looks at the original again; nothing is made.
            PictureService.reset(picture:blue,replies:[call(#"{"action":"view","pictures":[1]}"#),say("原图里是橙色圆形。")])
            store.send("最早那张原图里是什么？",chatID:chat); try await settle(store)
            try require(PictureService.pictures == 0 && PictureService.chats.count == 2 && PictureService.chats[1].contains("data:image\\/jpeg;base64") && PictureService.chats[1].contains("[picture 图1]"),"模型没有看到原图")
            try require(made(store,chat).isEmpty && store.chats.first { $0.id == chat }?.messages.last?.content == "原图里是橙色圆形。","查看图片不应产生附件")
            // 3. Every picture by itself; one that fails is reported and does not drop the others.
            let (many,manyChat) = open("each"), three = try (0..<3).map { _ in try many.importImage(orange) }
            PictureService.reset(picture:blue,replies:[call(#"{"action":"edit","pictures":[1,2,3],"each":true,"prompt":"调亮一点"}"#),say("两张改好了，有一张没有成功。")],failing:3)
            many.send("都调亮一点",chatID:manyChat,imageTask:ImageTaskPlan(references:three.map { ImageReference(id:$0.id) })); try await settle(many)
            try require(PictureService.pictures == 3 && Set(made(many,manyChat).flatMap(\.referenceIDs)).count == 2 && made(many,manyChat).allSatisfy { $0.referenceIDs.count == 1 } && PictureService.chats.last?.contains("failed") == true,"逐张修改不对：\(PictureService.log)")
            // 4. Together: one request with every picture.
            PictureService.reset(picture:blue,replies:[call(#"{"action":"generate","pictures":[1,2,3],"prompt":"合成一张海报"}"#),say("海报好了。")])
            many.send("把这三张合成一张海报",chatID:manyChat); try await settle(many)
            try require(PictureService.pictures == 1 && made(many,manyChat).first?.referenceIDs == three.map(\.id),"合成应只发一次请求")
            // 5. Stopped halfway: what is made stays visible under the trace, and the question can be sent again.
            let (stopped,stoppedChat) = open("stop"), pair = try (0..<3).map { _ in try stopped.importImage(orange) }
            PictureService.reset(picture:blue,replies:[call(#"{"action":"edit","pictures":[1,2,3],"each":true,"prompt":"调亮一点"}"#)],hanging:3)
            stopped.send("都调亮一点",chatID:stoppedChat,imageTask:ImageTaskPlan(references:pair.map { ImageReference(id:$0.id) }))
            for _ in 0..<500 where PictureService.pictures < 3 { try await Task.sleep(for:.milliseconds(20)) }
            try await Task.sleep(for:.milliseconds(200)); stopped.cancel(chatID:stoppedChat); try await settle(stopped)
            let trace = stopped.chats.first { $0.id == stoppedChat }!.messages.last!
            try require(PhoneToolTrace.isTrace(trace) && made(stopped,stoppedChat).count == 2 && stopped.awaitingReply(stoppedChat),"停止后已做好的图片没有保留：\(trace.content)")
            // 6. A connection without pictures: the service is never asked, the reply still arrives and the model knows why.
            let (denied,deniedChat) = open("disabled"), deniedInput = try denied.importImage(orange)
            PictureService.reset(picture:blue,replies:[call(#"{"action":"edit","pictures":[1],"prompt":"背景改蓝"}"#),say("这个连接不支持图片输出。")])
            denied.send("把背景改蓝",chatID:deniedChat,imageTask:ImageTaskPlan(references:[ImageReference(id:deniedInput.id)],model:"opaque-image",connectionID:disabled.id)); try await settle(denied)
            try require(PictureService.pictures == 0 && PictureService.chats.last?.contains("不支持图片输出") == true && made(denied,deniedChat).isEmpty && denied.error == nil,"不支持图片的连接处理不对")
            // 7. A failed conversation request keeps the question and its pictures; a retry may choose another picture connection.
            let (failing,failingChat) = open("retry"), kept = try failing.importImage(orange)
            PictureService.reset(picture:blue,replies:[])
            failing.send("把背景改蓝",chatID:failingChat,imageTask:ImageTaskPlan(references:[ImageReference(id:kept.id)])); try await settle(failing)
            let asked = failing.chats.first { $0.id == failingChat }!.messages.first!
            try require(failing.imageLibrary.images(for:asked.id) == [kept] && failing.executionRecords.last?.pipeline?.contains { $0.id == "reply:failure" && !$0.output.isEmpty } == true,"失败丢失参考图或原因")
            PictureService.reset(picture:blue,replies:[call(#"{"action":"edit","pictures":[1],"prompt":"背景改蓝"}"#),say("改好了。")])
            failing.send("",chatID:failingChat,retry:true,imageTask:ImageTaskPlan(connectionID:connection.id)); try await settle(failing)
            try require(made(failing,failingChat).first?.referenceIDs == [kept.id] && failing.imageLibrary.index.requests[asked.id]?.connectionID == connection.id && failing.chats.first { $0.id == failingChat }!.messages.filter { $0.role == "user" }.count == 1,"重试重复问题或没有保存图片关联")
            // 8. A model that cannot see still has a numbered picture changed; the picture itself is not sent to it.
            connection.modelCapabilities = ["fixture-chat":["vision":false]]
            let (blind,blindChat) = open("blind"), unseen = try blind.importImage(orange)
            PictureService.reset(picture:blue,replies:[call(#"{"action":"edit","pictures":[1],"prompt":"背景改蓝"}"#),say("改好了。")])
            blind.send("把背景改蓝",chatID:blindChat,imageTask:ImageTaskPlan(references:[ImageReference(id:unseen.id)])); try await settle(blind)
            try require(PictureService.pictures == 1 && !PictureService.chats.contains { $0.contains("base64") } && made(blind,blindChat).count == 1,"看不到图片的模型处理不对：\(blind.error ?? "")")
            // An unsigned-in Codex phone must stop before creating a failed request, preserving its draft.
            let blocked=ChatStore(directory:root.appendingPathComponent("blocked"))
            let blockedChat=blocked.newChat()!,blockedInput=try blocked.importImage(orange)
            _ = blocked.updatePreferences { p in
                if p.chatModels == nil { p.chatModels = [:] }
                p.chatModels?[blockedChat] = ConversationModel(connectionID:"chatgpt",model:"gpt-6-astra")
            }
            let requirement="改一下背景墙，换成黑色木纹，压低一点曝光"
            let blockedPlan=ImageTaskPlan(references:[ImageReference(id:blockedInput.id)])
            blocked.composerDrafts[blockedChat] = ConversationDraft(text:requirement,imagePlan:blockedPlan)
            blocked.send(requirement,chatID:blockedChat,imageTask:blockedPlan)
            guard blocked.error?.contains(CodexOAuth.loginRequired)==true,!blocked.anySending,blocked.chats.first?.messages.isEmpty==true,blocked.executionRecords.isEmpty,
                  blocked.composerDrafts[blockedChat]?.text==requirement,blocked.composerDrafts[blockedChat]?.imagePlan==blockedPlan else {throw MeloError.message("Unsigned Codex route did not preserve input at preflight")}
            do { _=try await blocked.account.picture(ImageTaskPlan(action:.edit,references:blockedPlan.references),prompt:requirement,inputs:[],model:"gpt-6-astra");throw MeloError.message("Unsigned direct account route admitted") }
            catch { guard error.localizedDescription==CodexOAuth.loginRequired else {throw error} }
            let zoom = ImageZoomScrollView()
            zoom.frame = CGRect(x:0,y:0,width:390,height:500)
            let bitmap = UIImage(data:orange)!
            zoom.display(bitmap,id:"first");zoom.layoutIfNeeded()
            zoom.setZoomScale(1.7,animated:false);zoom.layoutIfNeeded()
            zoom.display(bitmap,id:"first");zoom.layoutIfNeeded()
            guard abs(zoom.zoomScale - 1.7) < 0.001 else { throw MeloError.message("View update reset zoom") }
            zoom.setZoomScale(zoom.zoomScale * 1.4,animated:false);zoom.layoutIfNeeded()
            guard abs(zoom.zoomScale - 2.38) < 0.001,zoom.bouncesZoom,zoom.maximumZoomScale == 4,
                  zoom.contentSize.width > zoom.bounds.width else {throw MeloError.message("Zoom must accumulate with elastic limits and pannable content")}
            zoom.contentOffset.x += 30
            let panned = zoom.contentOffset.x
            zoom.layoutIfNeeded()
            guard abs(zoom.contentOffset.x - panned) < 0.01, zoom.isScrollEnabled else { throw MeloError.message("Layout reset the image pan") }
            zoom.frame.size = CGSize(width:500,height:390);zoom.layoutIfNeeded()
            guard abs(zoom.zoomScale - 2.38) < 0.001 else {throw MeloError.message("Resize reset zoom")}
            zoom.display(bitmap,id:"second");zoom.layoutIfNeeded()
            guard zoom.zoomScale == 1 else {throw MeloError.message("New image did not reset fit")}
            result=["passed":true,"realProvider":false,"edit":true,"view":true,"each":true,"together":true,"stoppedKeepsPictures":true,"connectionWithoutPictures":true,"retry":true,"modelWithoutVision":true,"unsignedPreflight":true,"nativeCumulativeZoom":true,"nativeElasticLimit":true,"zoomSurvivesViewUpdate":true]
        } catch {result["error"]=error.localizedDescription}
        try? FileManager.default.createDirectory(at:parent,withIntermediateDirectories:true)
        if let data=try? JSONSerialization.data(withJSONObject:result,options:[.sortedKeys,.prettyPrinted]) {try? data.write(to:parent.appendingPathComponent("image-verification.json"),options:.atomic)}
    }
    static func seedPreview(_ store: ChatStore) {
        guard store.chats.isEmpty else{return}
        do {
            let chat=store.newChat()!,orange=try store.importImage(fixture(false),title:"测试原图"),blue=try store.imageLibrary.store(fixture(true),title:"测试结果",references:[orange.id],reportedModel:"fixture-only")
            let question=ChatMessage(role:"user",content:"把中间的橙色圆形改成蓝色，其他内容保留。"),reply=ChatMessage(role:"assistant",content:"图片界面测试 · 以下为本机绘制的测试夹具，不是真实模型生成结果。")
            try store.imageLibrary.bind([orange],to:question.id,request:ImageTaskPlan(action:.edit,references:[ImageReference(id:orange.id)]))
            try store.imageLibrary.bind([blue],to:reply.id)
            let index=store.chats.firstIndex{$0.id==chat}!
            store.chats[index].title="图片处理验收";store.chats[index].messages=[question,reply];try store.save()
        } catch {store.error=error.localizedDescription}
    }
}
#endif
