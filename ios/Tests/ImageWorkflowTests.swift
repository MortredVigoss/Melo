import Foundation
import CoreGraphics
import ImageIO
import UniformTypeIdentifiers

@main struct ImageWorkflowTests {
    static func main() async throws {
        let inspection = ImageReviewRequest(imageID: UUID().uuidString, requirements: "检查准确文字")
        let reviewed = try inspection.plan.checked()
        assert(reviewed.action == .analyze && reviewed.references.count == 1)
        assert(inspection.prompt.contains("检查准确文字") && inspection.prompt.contains("不要修改或生成"))

        func check(_ value: @autoclosure () throws -> Bool, _ message: String = "Image regression", file: StaticString = #file, line: UInt = #line) throws { let result = try value(); assert(result, message, file: file, line: line) }
        let root=FileManager.default.temporaryDirectory.appendingPathComponent("MeloImageTests-"+UUID().uuidString)
        defer{try? FileManager.default.removeItem(at:root)}
        let context=CGContext(data:nil,width:96,height:64,bitsPerComponent:8,bytesPerRow:0,space:CGColorSpaceCreateDeviceRGB(),bitmapInfo:CGImageAlphaInfo.premultipliedLast.rawValue)!
        context.setFillColor(CGColor(red:1,green:0.5,blue:0,alpha:1));context.fill(CGRect(x:0,y:0,width:96,height:64))
        let data=try ImageLibrary.encoded(context.makeImage()!)
        let library=ImageLibrary(directory:root)
        let original=try library.store(data,title:"fixture")
        let originalStoredBytes = try library.data(original)
        // Native capture originals survive storage, preview, orientation fixes
        // and request downsampling byte-for-byte, including after cold reload.
        let captured = try ImageLibrary.encoded(context.makeImage()!, jpeg:true)
        let camera = try library.storeCameraPhoto(captured)
        try check(try library.data(camera) == captured)
        try check(try ImageLibrary(directory:root).data(camera) == captured)
        let rotatedData = NSMutableData()
        let destination = CGImageDestinationCreateWithData(rotatedData, UTType.jpeg.identifier as CFString, 1, nil)!
        CGImageDestinationAddImage(destination, context.makeImage()!, [kCGImagePropertyOrientation:6] as CFDictionary)
        assert(CGImageDestinationFinalize(destination))
        let rotatedPhoto = try library.storeCameraPhoto(rotatedData as Data)
        try check(rotatedPhoto.width == 64 && rotatedPhoto.height == 96)
        let orientedInput = try library.inputs([ImageReference(id:rotatedPhoto.id)])[0]
        let oriented = try ImageLibrary.decoded(orientedInput.data)
        try check(oriented.width == 64 && oriented.height == 96)
        try check(ImageLibrary.orientation(orientedInput.data) == 1)
        try check(try library.data(rotatedPhoto) == rotatedData as Data)
        let wideContext = CGContext(data:nil,width:5000,height:20,bitsPerComponent:8,bytesPerRow:0,space:CGColorSpaceCreateDeviceRGB(),bitmapInfo:CGImageAlphaInfo.noneSkipLast.rawValue)!
        let fullSize = try ImageLibrary.encoded(wideContext.makeImage()!,jpeg:true)
        let fullPhoto = try library.storeCameraPhoto(fullSize)
        try check(fullPhoto.width == 5000)
        let reduced = try library.inputs([ImageReference(id:fullPhoto.id)],maxDimension:1024)[0]
        try check(try ImageLibrary.decoded(reduced.data).width == 1024)
        try check(try library.data(fullPhoto) == fullSize)
        let beforeInvalid = library.index.assets.count
        try check((try? library.storeCameraPhoto(Data("not a JPEG".utf8))) == nil)
        try check((try? library.storeCameraPhoto(data)) == nil, "Only native JPEG captures use the original-preserving entry point")
        try check(library.index.assets.count == beforeInvalid)
        try check(try library.data(original) == originalStoredBytes, "Existing image bytes must remain untouched")
        let uploaded = ImageTaskPlan(references:[ImageReference(id:original.id)])
        // What a request sends depends on the plan alone; no word of the prompt is read.
        for prompt in ["改一下背景墙，其他保持不变", "不要换背景，只分析"] {
            let edit = try ImageTaskPlan(action:.edit,references:uploaded.references).checked()
            let request = ImageRequestBody.responses(messages:[ChatMessage(role:"user",content:prompt)],inputs:try library.inputs(edit.references),task:edit,model:"account-model",instructions:"")
            try check((request["tools"] as? [[String:String]])?.first?["action"] == "edit" && (request["tool_choice"] as? [String:String])?["type"] == "image_generation")
            let blocks=(request["input"] as! [[String:Any]])[0]["content"] as! [[String:Any]]
            try check(blocks.last?["image_url"] as? String == "data:"+original.mimeType+";base64,"+(try library.data(original)).base64EncodedString(), "Edit request must carry the stored input bytes")
            let question = ImageRequestBody.responses(messages:[ChatMessage(role:"user",content:prompt)],inputs:try library.inputs(uploaded.references),task:uploaded,model:"account-model",instructions:"")
            try check(question["tools"] == nil && question["tool_choice"] == nil)
        }
        try check((try? ImageTaskPlan(references: (0..<9).map { _ in ImageReference(id: UUID().uuidString) }).checked()) == nil, "more than eight photos accepted")
        try check((try? ImageTaskPlan(references: uploaded.references + uploaded.references).checked()) == nil)
        try check((try? ImageTaskPlan(action:.generate,size:"17x3").checked()) == nil && (try? ImageTaskPlan(action:.generate,model:" ").checked()) == nil)
        _ = try ImageTaskPlan(model: "").checked() // an invalid picture model must not block text chat
        for action in [ImageAction.edit, .generate] {
            try ImageTaskPlan(action:action).validateRoute(useChatGPT:true,apiProtocol:"responses")
            do { try ImageTaskPlan(action:action).validateRoute(useChatGPT:false,apiProtocol:"anthropic"); fatalError("Anthropic image tool admitted") } catch {}
            try ImageTaskPlan(action:action).validateRoute(useChatGPT:false,apiProtocol:"chat-completions")
        }
        try ImageTaskPlan(action:.analyze).validateRoute(useChatGPT:true,apiProtocol:"responses")
        let legacy = Data(#"{"action":"edit","references":[],"model":"gpt-image-2","size":"auto","quality":"auto"}"#.utf8)
        try check(try JSONDecoder().decode(ImageTaskPlan.self,from:legacy).connectionID == nil)
        let selected = ImageTaskPlan(action:.edit,references:uploaded.references,connectionID:"image-api-fixture")
        try check(try JSONDecoder().decode(ImageTaskPlan.self,from:JSONEncoder().encode(selected)) == selected)
        let plan=try ImageTaskPlan(action:.edit,references:[ImageReference(id:original.id,role:"subject")]).checked()
        try library.bind([original],to:"question",request:plan)
        let restored=ImageLibrary(directory:root)
        try check(restored.ready && restored.images(for:"question")==[original])
        try check(restored.index.requests["question"]==plan)
        let originalBytes = try restored.data(original)
        let rotated=try restored.transformed(original,operation:"rotate")
        try check(rotated.width==64 && rotated.height==96 && rotated.referenceIDs==[original.id])
        let cropped=try restored.transformed(original,operation:"square")
        try check(cropped.width==64 && cropped.height==64)
        let jpeg=try restored.transformed(original,operation:"jpeg")
        try check(jpeg.mimeType=="image/jpeg" && (try restored.data(jpeg)).starts(with:[0xff,0xd8,0xff]))
        try check(try restored.data(original)==originalBytes,"Original bytes must survive every local edit")
        var escaped=original;escaped.id="../outside"
        do{_=try restored.url(escaped);fatalError("Path traversal accepted")}catch{}
        do{_=try library.store(Data("not an image".utf8),title:"invalid");fatalError("Nonimage accepted")}catch{}
        let inputs=try restored.inputs(plan.references)
        let input=[ChatMessage(role:"user",content:"把橙色改成蓝色，其余不变")]
        let body=ImageRequestBody.responses(messages:input,inputs:inputs,task:plan,model:"account-model",instructions:"role")
        let content=((body["input"] as! [[String:Any]])[0]["content"] as! [[String:Any]])
        try check(content.count==2 && content[1]["type"] as? String=="input_image")
        try check(content[1]["image_url"] as? String==inputs[0].dataURL)
        try check((body["tools"] as! [[String:String]])[0]["action"]=="edit")
        try check((body["instructions"] as! String).contains("用户明确要求的变化优先"))
        try check((body["tools"] as! [[String:String]])[0]["model"]=="gpt-image-2")
        for anthropic in [false,true] {
            let rows=ImageRequestBody.chat(messages:input,inputs:inputs,anthropic:anthropic)
            let blocks=rows[0]["content"] as! [[String:Any]]
            try check(blocks[1]["type"] as? String==(anthropic ? "image":"image_url"))
        }
        let cleanup = ImageLibrary(directory: root.appendingPathComponent("cleanup"))
        let exclusive = try cleanup.store(data, title: "exclusive"), shared = try cleanup.store(data, title: "shared")
        let draftImage = try cleanup.store(data, title: "draft"), ancestor = try cleanup.store(data, title: "ancestor")
        let descendant = try cleanup.store(data, title: "descendant", references: [ancestor.id])
        try cleanup.bind([exclusive, shared, draftImage, ancestor], to: "removed")
        try cleanup.bind([shared, descendant], to: "kept")
        try cleanup.removeMessages(["removed"], protecting: [draftImage.id])
        assert(cleanup.images(for: "removed").isEmpty && cleanup.index.assets[exclusive.id] == nil)
        try check(!FileManager.default.fileExists(atPath: try cleanup.url(exclusive).path))
        for image in [shared, draftImage, ancestor, descendant] { try check(!(try cleanup.data(image)).isEmpty) }
        let reloaded = ImageLibrary(directory: cleanup.directory)
        assert(reloaded.index.assets[exclusive.id] == nil && reloaded.images(for: "kept").count == 2)
        try reloaded.removeMessages(["removed"], protecting: [draftImage.id]) // crash/retry is idempotent
        let encoded=data.base64EncodedString()
        let item:[String:Any]=["id":"image-1","type":"image_generation_call","status":"completed","result":encoded,"model":"reported-image-model","revised_prompt":"fixture"]
        func wire(_ object:[String:Any]) throws -> Data { Data(("data: "+String(data:try JSONSerialization.data(withJSONObject:object),encoding:.utf8)!+"\r\n\r\n").utf8) }
        var stream=ChatGPTSSE(maxBytes:64*1024*1024,acceptImageCompletion:true)
        for byte in try wire(["type":"response.output_item.done","item":item]) {try stream.accept(byte)}
        do{_=try stream.finish();fatalError("Tool completion must not substitute response completion")}catch{}
        try check(stream.stream.images.isEmpty)
        for byte in try wire(["type":"response.completed","response":["status":"completed","model":"language-model","output":[item]]]) {try stream.accept(byte)}
        try check(try stream.finish()=="图片已生成。")
        try check(stream.stream.images.count==1 && stream.stream.images[0].data==data && stream.stream.images[0].reportedModel=="reported-image-model")
        try check(stream.stream.observation.pipeline.contains{$0.id=="image:generate" && $0.status=="completed"})
        for status in ["failed","incomplete"] {
            var broken=ChatGPTSSE();do{for byte in try wire(["type":"response.\(status)","response":["status":status]]){try broken.accept(byte)};fatalError("Incomplete accepted")}catch{}
        }
        var invalid=ChatGPTStream(acceptImageCompletion:true)
        do {
            func receive(_ event: [String:Any], _ parser: inout ChatGPTStream) throws {
                try parser.accept(String(decoding:JSONSerialization.data(withJSONObject:event),as:UTF8.self))
            }
            let provisional: [String:Any] = ["type":"response.output_item.done","item":item,"output_index":0]
            var replacement = item; replacement["id"] = "another-image"
            var failed = item; failed["status"] = "failed"
            var changed = item; changed["result"] = captured.base64EncodedString()
            let tails: [[String:Any]] = [
                ["status":"completed","output":[item]], ["status":"completed","output":[]],
                ["status":"completed"], ["status":"completed","output":[replacement]],
                ["status":"completed","output":[failed]], ["status":"completed","output":[changed]]
            ]
            for (index,tail) in tails.enumerated() {
                var parser = ChatGPTStream(acceptImageCompletion:index != 0)
                try receive(provisional,&parser)
                assert(!parser.completed && parser.images.isEmpty)
                do {
                    try receive(["type":"response.completed","response":tail],&parser)
                    _ = try parser.result()
                    fatalError("Unconfirmed image reached delivery")
                } catch {
                    assert(parser.images.isEmpty && !parser.observation.pipeline.contains { $0.id=="image:generate" && $0.status=="completed" })
                }
            }
        }
        do{try invalid.accept(String(data:try JSONSerialization.data(withJSONObject:["type":"response.completed","response":["status":"completed","output":[["type":"image_generation_call","status":"completed","result":"bad"]]]]),encoding:.utf8)!);fatalError("Bad image accepted")}catch{}
        var limited=ChatGPTSSE(maxBytes:10)
        do{for byte in Data(repeating:65,count:11){try limited.accept(byte)};fatalError("Unbounded SSE accepted")}catch{}
        try check(try ImageNetwork.endpoint(from:"https://example.invalid/v1/chat/completions",editing:true).path=="/v1/images/edits")
        let (multipart,type)=try ImageNetwork.payload(prompt:"change color",task:plan,inputs:inputs,boundary:"test-boundary")
        try check(type.contains("multipart/form-data") && multipart.range(of:inputs[0].data) != nil)
        let header=String(decoding:multipart,as:UTF8.self)
        try check(header.contains("name=\"image[]\"") && header.contains("--test-boundary--"))
        let (json,_) = try ImageNetwork.payload(prompt:"Generate",task:ImageTaskPlan(action:.generate),inputs:[],boundary:"unused")
        try check((try JSONSerialization.jsonObject(with:json) as! [String:Any])["n"] as? Int==1)
        let config=URLSessionConfiguration.ephemeral;config.protocolClasses=[ImageHTTPFixture.self]
        let session=URLSession(configuration:config);defer{session.invalidateAndCancel()}
        ImageHTTPFixture.payload=try JSONSerialization.data(withJSONObject:["model":"image-provider-model","data":[["b64_json":encoded]]])
        do {
            _ = try await ImageNetwork.reply(prompt:"Generate", task:ImageTaskPlan(action:.generate), inputs:[], endpoint:"https://fixture.invalid/v1", token:"fixture-key", session:session, allowed:{ false })
            try check(false, "A revoked image request reached the transport")
        } catch MeloError.message(let message) { try check(message.contains("停止后续图片请求")) }
        let generated=try await ImageNetwork.reply(prompt:"Generate an image",task:ImageTaskPlan(action:.generate),inputs:[],endpoint:"https://fixture.invalid/v1/chat/completions",token:"fixture-key",session:session)
        try check(generated.images.count==1 && generated.images[0].reportedModel=="image-provider-model")
        ImageHTTPFixture.expectedPath="/v1/images/edits"
        ImageHTTPFixture.expectedInput=inputs[0].data
        let edited=try await ImageNetwork.reply(prompt:"背景墙换成黑色木纹，压低一点曝光",task:plan,inputs:inputs,endpoint:"https://fixture.invalid/v1/chat/completions",token:"fixture-key",session:session)
        try check(edited.images.first?.data == data && ImageHTTPFixture.calls==2)
        ImageHTTPFixture.expectedPath="/v1/images/generations"; ImageHTTPFixture.expectedInput=nil
        ImageHTTPFixture.status=403
        do{_=try await ImageNetwork.reply(prompt:"Generate",task:ImageTaskPlan(action:.generate),inputs:[],endpoint:"https://fixture.invalid/v1/chat/completions",token:"fixture-key",session:session);fatalError("Unauthorized image response accepted")}catch{}
        try check(ImageHTTPFixture.calls==3,"A failed image request must not silently retry")
        ImageHTTPFixture.status=400
        ImageHTTPFixture.payload=Data(#"{"error":{"code":"unsupported_tool","param":"tools[0].type","message":"private prompt and sk-fixture-secret"}}"#.utf8)
        do { _=try await ImageNetwork.reply(prompt:"Generate",task:ImageTaskPlan(action:.generate),inputs:[],endpoint:"https://fixture.invalid/v1",token:"fixture-key",session:session);fatalError("HTTP 400 accepted") }
        catch { try check(error.localizedDescription.contains("unsupported_tool") && !error.localizedDescription.contains("private prompt") && !error.localizedDescription.contains("sk-fixture")) }
        try check(ImageHTTPFixture.calls==4,"Rejection must not cause an automatic retry")
        var failedStream=ChatGPTStream()
        do { try failedStream.accept(#"{"type":"response.failed","response":{"error":{"code":"unsupported_tool","param":"tools[0].type"}}}"#); fatalError("failed stream accepted") }
        catch { try check(error.localizedDescription.contains("unsupported_tool")) }
        // A damaged image index must not disable ordinary text chat.
        try Data("broken".utf8).write(to:root.appendingPathComponent("index.json"))
        let broken=ImageLibrary(directory:root);try check(!broken.ready && (try broken.inputs([])).isEmpty)
        do{_=try broken.inputs(plan.references);fatalError("Corrupt index accepted for images")}catch{}
        let newFromStyle = ImageTaskPlan(action:.generate,references:[ImageReference(id:original.id,role:"style")]).annotatedPrompt("生成一张写着 MELO 的新海报")
        try check(newFromStyle.contains("不锁定第一张图的构图") && newFromStyle.contains("不复制无关主体或文字") && newFromStyle.contains("MELO"), "generation references must not inherit edit preservation")
        let directoryStyle = ImageLibrary(directory: URL(fileURLWithPath: root.appendingPathComponent("DirectoryStyle").path, isDirectory: true))
        let directoryAsset = try directoryStyle.store(data, title: "Directory URL regression")
        try check(!directoryStyle.data(directoryAsset).isEmpty, "directory URL flags must not reject sandbox images")
        // A large photo (beyond the old 24 MB limit) is accepted: a ≤4096 px JPEG copy is kept,
        // a smaller transfer copy is sent for analysis, and the stored file is never rewritten.
        let side = 3200
        var noise = [UInt8](repeating: 0, count: side * side * 4)
        for index in stride(from: 0, to: noise.count, by: 4) { noise[index] = UInt8.random(in: 0...255); noise[index+1] = UInt8.random(in: 0...255); noise[index+2] = UInt8.random(in: 0...255); noise[index+3] = 255 }
        let provider = CGDataProvider(data: Data(noise) as CFData)!
        let big = CGImage(width: side, height: side, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: side * 4, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.noneSkipLast.rawValue), provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent)!
        let bigData = try ImageLibrary.encoded(big)
        try check(bigData.count > 24*1024*1024, "fixture must exceed the old limit (\(bigData.count))")
        let photo = try library.store(bigData, title: "large", photo: true)
        try check(photo.mimeType == "image/jpeg" && max(photo.width, photo.height) <= 4096, "large photo kept as a bounded JPEG copy")
        let storedBefore = try library.data(photo)
        let analysis = try library.inputs([ImageReference(id: photo.id)], maxDimension: 2048)
        let sent = try ImageLibrary.decoded(analysis[0].data, maxDimension: 10000)
        try check(max(sent.width, sent.height) <= 2048 && analysis[0].data.count < storedBefore.count, "analysis sends a smaller transfer copy")
        try check(try library.data(photo) == storedBefore, "sending never rewrites the stored photo")
        let generatedKeepsPNG = try library.store(bigData, title: "result")
        try check(generatedKeepsPNG.mimeType == "image/png", "generated results stay lossless")
        // Conversation image context: two photos, a result made from photo 1, then follow-ups.
        func image(_ id: String, source: String? = nil) -> LocalImage { LocalImage(id: id, width: 10, height: 10, mimeType: "image/png", title: id, referenceIDs: source.map { [$0] } ?? []) }
        let photoA = UUID().uuidString, photoB = UUID().uuidString, resultA = UUID().uuidString
        let upload = ChatMessage(role: "user", content: "都换成晴天"), answer = ChatMessage(role: "assistant", content: "已修改第一张")
        let owned: [String: [LocalImage]] = [upload.id: [image(photoA), image(photoB)], answer.id: [image(resultA, source: photoA)]]
        let catalog = ImageContext.catalog([upload, answer]) { owned[$0] ?? [] }
        try check(catalog.map(\.number) == [1, 2, 3] && catalog[2].sourceID == photoA)
        try check(ImageContext.marker(for: upload.id, in: catalog) == "[此消息附带图片：图1、图2]" && ImageContext.marker(for: answer.id, in: catalog) == "[此回复生成图片：图3（由图1修改）]")
        // A follow-up linked to an earlier result is not a new upload: ordinals still mean the original upload.
        let followUpMessage = ChatMessage(role: "user", content: "第二张再亮一点")
        let ownedLater = owned.merging([followUpMessage.id: [image(resultA, source: photoA)]]) { a, _ in a }
        let later = ImageContext.catalog([upload, answer, followUpMessage]) { ownedLater[$0] ?? [] }
        try check(later.count == 3, "re-used images keep their number")
        try check(ImageContext.attachmentNote([photoB], catalog: catalog) == "[本轮附带：图2（你上传的第 2 张），按顺序对应随后的图片]")
        try await pictureTool(root: root, data: data)
        print("Image workflow passed: persisted originals/references, safe formats/paths, local transforms, provider payloads, the picture tool, complete image SSE and failure boundaries")
    }

    /// The model names pictures by number; the tool makes, stores and numbers them.
    @MainActor static func pictureTool(root: URL, data: Data) async throws {
        func check(_ value: Bool, _ message: String = "Picture tool", line: UInt = #line) { assert(value, message, line: line) }
        let library = ImageLibrary(directory: root.appendingPathComponent("tool"))
        let photos = try (0..<3).map { try library.store(data, title: "photo \($0)") }
        let question = ChatMessage(role: "user", content: "都调亮")
        try library.bind(photos, to: question.id)
        let catalog = ImageContext.catalog([question]) { library.images(for: $0) }
        var sent: [(ImageTaskPlan, String, Int)] = [], progress: [Int] = [], refused = -1, stop = false
        func tool(_ run: String) -> PictureTool {
            PictureTool(library: library, settings: ImageTaskPlan(references: [ImageReference(id: photos[1].id, role: "style")], size: "1536x1024", quality: "low"), runID: run, catalog: catalog,
                        interrupted: { stop }, onProgress: { progress += [$0, $1] }) { plan, prompt, inputs in
                sent.append((plan, prompt, inputs.count))
                if sent.count - 1 == refused { throw MeloError.message("服务拒绝") }
                return ModelReply(text: sent.count == 1 ? "按默认尺寸生成" : "", images: [ImagePayload(data: data, mimeType: "image/png")])
            }
        }
        func call(_ tool: PictureTool, _ arguments: String) async -> (PhoneToolOutcome, PhoneToolResult) {
            let result = await tool.run(ResponsesFunctionCall(callID: "c", name: PictureTool.name, arguments: arguments)); return (PhoneToolEnvelope.parse(result.output), result)
        }
        // The model can return an action outside the declared enum. The executor, not the prompt, limits inspection.
        var inspections = 0
        let inspect = PictureTool(library: library, settings: ImageReviewRequest(imageID: photos[0].id, requirements: "").plan, runID: "review", catalog: catalog) { _, _, _ in
            inspections += 1
            return ModelReply(text: "unexpected")
        }
        let viewed = await call(inspect, #"{"action":"view","pictures":[1]}"#)
        let edits = await call(inspect, #"{"action":"edit","pictures":[1],"prompt":"retouch"}"#)
        let creates = await call(inspect, #"{"action":"generate","prompt":"poster"}"#)
        check(viewed.0.ok && viewed.1.imageJPEG != nil && !edits.0.ok && !creates.0.ok && inspections == 0, "inspection must not make pictures")
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [ImageHTTPFixture.self]
        let session = URLSession(configuration: config)
        defer { session.invalidateAndCancel() }
        func billed(_ store: ImageLibrary) -> PictureTool {
            PictureTool(library: store, settings: .init(), runID: "lost", catalog: catalog) { plan, prompt, inputs in
                try await ImageNetwork.reply(prompt: prompt, task: plan, inputs: inputs, endpoint: "https://fixture.invalid/v1", token: "fixture-key", session: session)
            }
        }
        let initial = ImageHTTPFixture.calls, lost = billed(library)
        let create = #"{"action":"generate","prompt":"landscape"}"#
        ImageHTTPFixture.status = 200
        ImageHTTPFixture.disconnect = true
        let disconnected = await call(lost, create)
        check(ImageHTTPFixture.calls == initial + 1 && disconnected.0.code == "OPERATION_UNCERTAIN" && !AgentLoop.nothingWritten.contains(disconnected.0.code ?? ""), "unknown picture result is not a refusal")
        ImageHTTPFixture.disconnect = false
        let repeated = await call(lost, create)
        check(repeated.0.code == "OPERATION_UNCERTAIN" && ImageHTTPFixture.calls == initial + 1, "lost response was sent again")
        ImageHTTPFixture.payload = Data("{}".utf8)
        let malformed = await call(billed(library), create)
        check(malformed.0.code == "OPERATION_UNCERTAIN" && ImageHTTPFixture.calls == initial + 2)
        ImageHTTPFixture.status = 403
        let denied = await call(billed(library), create)
        check(denied.0.code == PictureTool.failed && ImageHTTPFixture.calls == initial + 3)
        // Valid service response, but no directory can be created at this path.
        let blocked = root.appendingPathComponent("read-only")
        try data.write(to: blocked)
        ImageHTTPFixture.status = 200
        ImageHTTPFixture.payload = try JSONSerialization.data(withJSONObject:["data":[["b64_json":data.base64EncodedString()]]])
        let failedSave = await call(billed(ImageLibrary(directory: blocked)), create)
        check(failedSave.0.code == "OPERATION_UNCERTAIN" && failedSave.0.output.contains("local saving failed") && ImageHTTPFixture.calls == initial + 4)
        let heldByScope = await lost.run(ResponsesFunctionCall(callID: "c", name: PictureTool.name, arguments: create), view: true, allowCreation: false)
        check(PhoneToolEnvelope.parse(heldByScope.output).code == "CAPABILITY_DENIED" && ImageHTTPFixture.calls == initial + 4)
        let noView = await lost.run(ResponsesFunctionCall(callID: "v", name: PictureTool.name, arguments: #"{"action":"view","pictures":[1]}"#), view: false, allowCreation: true)
        check(noView.imageJPEG == nil && PhoneToolEnvelope.parse(noView.output).code == "CAPABILITY_DENIED")
        // A new instruction after the batch is taken invalidates every unsent request,
        // even when the old capability itself is still allowed. Do not parse its words.
        for change in ["pause", "改用另一个尺寸", ""] {
            let queue = PhoneSupplements()
            let before = ImageHTTPFixture.calls
            let routed = PictureTool(library: library, settings: .init(), runID: UUID().uuidString,
                                      catalog: catalog, interrupted: { !queue.queued.isEmpty }) { plan, prompt, inputs in
                if !change.isEmpty { check(queue.add(change)) }
                return try await ImageNetwork.reply(prompt: prompt, task: plan, inputs: inputs, endpoint: "https://fixture.invalid/v1",
                                                    token: "fixture-key", session: session, allowed: { queue.allows("image_generation") })
            }
            let outcome = await call(routed, create)
            check(ImageHTTPFixture.calls - before == (change.isEmpty ? 1 : 0), "a stale picture plan reached the service")
            check(change.isEmpty ? outcome.0.ok : outcome.0.code == PictureTool.failed)
            check(queue.queued == (change.isEmpty ? [] : [change]))
        }
        // An image service need not be the conversation's language model.
        // Charge only the selected picture profile, including after credentials rotate.
        let quota = #"{"currency":"AUD","limits":[{"period":"day","metric":"requests","max":1}]}"#
        try NativeUsageBudget.register(id: "chat", endpoint: "https://chat.invalid/v1", key: "chat-fixture", json: quota)
        try NativeUsageBudget.register(id: "art", endpoint: "https://fixture.invalid/v1/chat/completions", key: "fixture-key", json: quota)
        try NativeUsageBudget.register(id: "other", endpoint: "https://fixture.invalid/v1", key: "fixture-key", json: nil)
        let beforeRoute = ImageHTTPFixture.calls
        try await NativeUsageBudget.$currentConnectionID.withValue("chat") {
            let fresh = ImageTaskPlan(action: .generate, connectionID: "art")
            func request(_ settings: ImageTaskPlan) async throws -> ModelReply {
                try await ImageNetwork.reply(prompt: "fixture", task: settings, inputs: [], endpoint: "https://fixture.invalid/v1/chat/completions", token: "fixture-key", session: session)
            }
            _ = try await request(fresh)
            check(NativeUsageBudget.currentConnectionID == "chat")
            for settings in [fresh, ImageTaskPlan(action: .generate, connectionID: "removed")] {
                do { _ = try await request(settings); assertionFailure("Budget or deleted profile silently fell back") }
                catch is UsageBudgetFailure {}
            }
            try NativeUsageBudget.register(id: "art", endpoint: "https://fixture.invalid/v1", key: "changed-key", json: nil)
            do { _ = try await request(fresh); assertionFailure("Stale picture credential admitted") }
            catch let error as UsageBudgetFailure { check(error.code == "BUDGET_CONNECTION") }
            check(ImageHTTPFixture.calls == beforeRoute + 1)
            let chatUsage = try NativeUsageBudget.summary(id: "chat", json: quota)
            check((chatUsage["recent"] as? [Any])?.isEmpty == true)
        }
        let one = tool("run-1")
        for wrong in [#"{"action":"edit","pictures":[1.2],"prompt":"retouch"}"#, #"{"action":"edit","pictures":[true],"prompt":"retouch"}"#, #"{"action":"edit","pictures":[1,"2"],"prompt":"retouch"}"#, "{}", #"{"action":"edit","prompt":"x"}"#, #"{"action":"edit","pictures":[1]}"#, #"{"action":"generate"}"#, #"{"action":"view"}"#, #"{"action":"view","pictures":[1,2]}"#, #"{"action":"edit","pictures":[9],"prompt":"x"}"#] {
            let (outcome, _) = await call(one, wrong); check(outcome.code == "INVALID_ARGS", wrong)
        }
        check(sent.isEmpty && progress.isEmpty, "a call that is not complete starts nothing")
        let (seen, look) = await call(one, #"{"action":"view","pictures":[2]}"#)
        check(seen.ok && look.imageURL == "图2" && look.imageJPEG?.starts(with: [0xff, 0xd8, 0xff]) == true && sent.isEmpty)
        // Together: one request with the chosen size, quality and roles; its note reaches the model.
        let (both, _) = await call(one, #"{"action":"generate","pictures":[1,2],"prompt":"合成海报"}"#)
        check(both.output.contains("图4 from 图1、图2") && both.output.contains("按默认尺寸生成"), both.output)
        check(sent.count == 1 && sent[0].0.action == .generate && sent[0].0.size == "1536x1024" && sent[0].0.quality == "low" && sent[0].0.references.map(\.role) == ["reference", "style"] && sent[0].1 == "合成海报" && sent[0].2 == 2)
        // Each by itself; the one that fails does not drop the others.
        refused = 2
        let (each, _) = await call(one, #"{"action":"edit","pictures":[1,2,3],"each":true,"prompt":"调亮"}"#)
        check(each.ok && each.output.contains("failed") && each.output.contains("服务拒绝") && sent.count == 4 && sent.dropFirst().allSatisfy { $0.0.references.count == 1 && $0.0.action == .edit }, each.output)
        check(one.made.count == 3 && library.images(for: "run-1") == one.made && Set(one.made.dropFirst().flatMap(\.referenceIDs)).count == 2 && progress == [1, 0, 0, 1, 3, 0, 0, 1, 0, 1] , "\(progress)")
        // A continued reply finds them again, under the same numbers; a new picture can be changed in turn.
        let resumed = tool("run-1"); refused = -1
        let (again, _) = await call(resumed, #"{"action":"edit","pictures":[6],"prompt":"再亮一点"}"#)
        check(again.output.contains("图7 from 图6") && resumed.made.count == 4, again.output)
        // Nothing further starts once the user has added something; nothing made is a failure the reply survives.
        stop = true; let before = sent.count
        let (held, _) = await call(tool("run-2"), #"{"action":"generate","prompt":"一只猫"}"#)
        check(!held.ok && held.code == PictureTool.failed && AgentLoop.nothingWritten.contains(PictureTool.failed) && held.output.contains("not started") && sent.count == before, held.output)
        // What is offered follows what is allowed; looking is no action.
        func actions(_ view: Bool, _ make: Bool) -> [String]? { ((PictureTool.definition(view: view, make: make)?.parameters["properties"] as? [String: Any])?["action"] as? [String: Any])?["enum"] as? [String] }
        check(actions(true, true) == ["view", "generate", "edit"] && actions(true, false) == ["view"] && actions(false, true) == ["generate", "edit"] && actions(false, false) == nil)
        check(PhoneCoreTurn.effect(PictureTool.name, arguments: #"{"action":"view"}"#) == "read" && PhoneCoreTurn.effect(PictureTool.name, arguments: #"{"action":"edit"}"#) == "write")
        // Restart on both sides of the chat write by reopening a staged index.
        let current = resumed.made, originalBytes = try current.map(library.data)
        let transfer = "run-1", destination = UUID().uuidString
        func restart(committed: Bool) throws {
            let copy = root.appendingPathComponent("staged-" + UUID().uuidString)
            try FileManager.default.copyItem(at: library.directory, to: copy)
            let reopened = ImageLibrary(directory: copy)
            check(reopened.images(for: transfer) == current && reopened.images(for: destination) == current)
            try reopened.reconcileTransfers(savedMessages: committed ? [destination] : [])
            let ready = ImageLibrary(directory: copy)
            check(ready.images(for: committed ? destination : transfer) == current)
            check(ready.images(for: committed ? transfer : destination).isEmpty && ready.index.pendingTransfers == nil)
            let persisted = try current.map(ready.data)
            check(persisted == originalBytes)
        }
        do {
            try library.publish(from: transfer, to: destination) {
                try restart(committed: false)
                throw CocoaError(.fileWriteOutOfSpace)
            }
            assertionFailure("failed save was not propagated")
        } catch let failure as CocoaError { check(failure.code == .fileWriteOutOfSpace) }
        let afterFailure = ImageLibrary(directory: library.directory)
        check(afterFailure.images(for: transfer) == current && afterFailure.images(for: destination).isEmpty)
        try library.publish(from: transfer, to: destination) { try restart(committed: true) }
        check(library.images(for: destination) == current && library.images(for: transfer).isEmpty)
        let permission = CapabilityRequirement.phoneTool(PictureTool.name)
        check(permission.allows(["generateMedia"]) && !permission.allows(["network"]))
    }
}

final class ImageHTTPFixture: URLProtocol {
    static var payload=Data()
    static var status=200
    static var calls=0
    static var disconnect=false
    static var expectedPath="/v1/images/generations"
    static var expectedInput: Data?
    override class func canInit(with request: URLRequest)->Bool{true}
    override class func canonicalRequest(for request: URLRequest)->URLRequest{request}
    override func startLoading(){
        Self.calls += 1
        if Self.disconnect { client?.urlProtocol(self, didFailWithError: URLError(.networkConnectionLost)); return }
        assert(request.url?.path==Self.expectedPath && request.httpMethod=="POST")
        assert(request.value(forHTTPHeaderField:"Authorization")=="Bearer fixture-key")
        if let input=Self.expectedInput {
            var body=request.httpBody ?? Data()
            if let stream=request.httpBodyStream {
                stream.open();defer{stream.close()};var buffer=[UInt8](repeating:0,count:8192)
                while stream.hasBytesAvailable { let count=stream.read(&buffer,maxLength:buffer.count);if count<=0{break};body.append(contentsOf:buffer.prefix(count)) }
            }
            assert(request.value(forHTTPHeaderField:"Content-Type")?.contains("multipart/form-data")==true)
            assert(body.range(of:input) != nil && String(decoding:body,as:UTF8.self).contains("gpt-image-2"))
        }
        let response=HTTPURLResponse(url:request.url!,statusCode:Self.status,httpVersion:"HTTP/1.1",headerFields:["Content-Type":"application/json"])!
        client?.urlProtocol(self,didReceive:response,cacheStoragePolicy:.notAllowed)
        client?.urlProtocol(self,didLoad:Self.payload);client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading(){}
}
