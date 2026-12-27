import XCTest

final class ConnectionSaveTests: XCTestCase {
    private let app = XCUIApplication()
    // An upper bound, not a speed requirement: a hosted CI Mac can stall for a minute in the middle of a run.
    // A wait ends as soon as its element appears, so a healthy run never pays for it.
    private let stepTimeout: TimeInterval = 90

    override func tearDown() {
        // The whole screen, not the app: it also shows system alerts and a crash back to the Home Screen.
        if let run = testRun, run.totalFailureCount > 0 {
            let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
            attachment.name = "FAILED \(name)"; attachment.lifetime = .keepAlways; add(attachment)
            if app.state == .runningForeground { print(app.debugDescription) }
        }
        super.tearDown()
    }

    func testWelcomeHandsOffToTheLocalWorkspace() {
        continueAfterFailure = false
        app.launchArguments = ["-melo-preview-section", "1", "-melo.reduceMotion", "NO",
                               "-melo.interfaceLanguage", "en"]
        app.launch()
        // The app also hosts a WebView behind the opening. Select the opening's own action.
        let skip = app.buttons["Skip"]
        XCTAssertTrue(skip.waitForExistence(timeout: 5))
        // The welcome ends at 10.774 s. A broken native handshake would wait for the 22 s watchdog.
        XCTAssertTrue(skip.waitForNonExistence(timeout: 17))
        XCTAssertTrue(app.buttons["history.new"].isHittable)
    }

    func testUsageBudgetDecimalPersistsInExistingVoiceSettings() {
        continueAfterFailure = false
        openSettings(); app.buttons["liveVoice.open"].tap()
        app.buttons["liveVoice.add"].tap()
        for (id,value) in [("liveVoice.endpoint","wss://future.example/live"),("liveVoice.model","future-voice-model"),("liveVoice.voice","test-voice")] {
            let input=app.textFields[id]; input.tap();input.typeText(value+"\n")
        }
        app.secureTextFields["liveVoice.key"].tap(); app.secureTextFields["liveVoice.key"].typeText("fixture-budget-key")
        let budget=app.buttons["用量与预算"]
        for _ in 0..<8 where !budget.isHittable { app.swipeUp() }
        XCTAssertTrue(budget.exists); budget.tap()
        let field=app.textFields["usage.limit.day.cost"]
        for _ in 0..<8 where !field.isHittable { app.swipeUp() }
        XCTAssertTrue(field.exists);field.tap()
        if let value=field.value as? String, Double(value) != nil { field.typeText(String(repeating:XCUIKeyboardKey.delete.rawValue,count:value.count)) }
        field.typeText("10.25")
        XCTAssertEqual(field.value as? String,"10.25")
        XCTAssertTrue(app.staticTexts["每日金额上限"].exists,"The field name remains visible after entering a value")
        capture("Native voice budget decimal and local device scope")
        let save=app.buttons["liveVoice.save"]
        for _ in 0..<10 where !save.isHittable { app.swipeUp() }
        save.tap()
        XCTAssertTrue(app.staticTexts["已保存，下次通话生效。"].waitForExistence(timeout:5))
        // Saving a quota must not trigger a call.
        XCTAssertFalse(app.buttons["挂断语音通话"].exists)
        app.terminate()
        openSettings();app.buttons["liveVoice.open"].tap()
        let reopened=app.buttons["用量与预算"]
        for _ in 0..<8 where !reopened.isHittable { app.swipeUp() }
        reopened.tap()
        XCTAssertEqual(app.textFields["usage.limit.day.cost"].value as? String,"10.25")
    }

    func testVoiceHasNoExtraHistoryEntry() {
        continueAfterFailure = false
        app.launchArguments = ["-melo-preview-section", "1", "-melo.liveVoice.provider.v1", "system", "-melo.interfaceLanguage", "zh-CN", "-AppleLanguages", "(zh-Hans)"]
        app.launch()
        let advisory = app.alerts.buttons["知道了"]
        if advisory.waitForExistence(timeout: 1) { advisory.tap() }
        let skip = app.webViews.buttons["跳过"]
        if skip.waitForExistence(timeout: 3) { skip.tap() }
        if advisory.exists { advisory.tap() }
        XCTAssertTrue(app.staticTexts["这里还没有对话"].waitForExistence(timeout: 12))
        XCTAssertTrue(app.buttons["history.new"].exists)
        XCTAssertFalse(app.buttons["history.voice"].exists)
        XCTAssertFalse(app.buttons["directVoice.start"].exists)
        XCTAssertEqual(app.alerts.count, 0)
        capture("History keeps its existing entries")
    }

    func testExistingVoiceButtonRequiresItsOwnAPI() {
        continueAfterFailure = false
        app.launchArguments = ["-melo-preview-section", "1", "-melo-preview-topics", "-melo.liveVoice.provider.v1", "system", "-melo.interfaceLanguage", "zh-CN", "-AppleLanguages", "(zh-Hans)"]
        app.launch()
        let advisory = app.alerts.buttons["知道了"]
        if advisory.waitForExistence(timeout: 1) { advisory.tap() }
        let skip = app.webViews.buttons["跳过"]
        if skip.waitForExistence(timeout: 3) { skip.tap() }
        if advisory.exists { advisory.tap() }
        let entry = app.buttons["chat.voiceCall"]
        XCTAssertTrue(entry.waitForExistence(timeout: 12))
        entry.tap()
        let configure = app.buttons["directVoice.configure"]
        XCTAssertTrue(configure.waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["请先配置实时语音 API。"].exists)
        XCTAssertTrue(app.descendants(matching: .any).matching(identifier: "chat.composer").firstMatch.exists)
        XCTAssertFalse(app.buttons["挂断语音通话"].exists)
        XCTAssertFalse(app.buttons["说完后等待"].exists)
        capture("Existing composer call without API")
        configure.tap()
        let picker = app.buttons["liveVoice.provider"]
        XCTAssertTrue(picker.waitForExistence(timeout: 5))
        picker.tap(); app.buttons["OpenAI GPT-Live"].tap()
        XCTAssertEqual(app.textFields["liveVoice.model"].value as? String, "gpt-live-1.1")
        app.buttons["liveVoice.save"].tap()
        XCTAssertTrue(app.staticTexts["请填写安全 WebSocket 地址，以及协议要求的模型、凭证和音色。"].waitForExistence(timeout: 3))
        capture("Voice API configuration from composer")
        app.buttons["liveVoice.add"].tap()
        XCTAssertTrue(app.textFields["liveVoice.name"].exists)
        let protocolPicker = app.buttons["liveVoice.protocol"]
        protocolPicker.tap(); app.buttons["Gemini Live"].tap()
        XCTAssertTrue((app.textFields["liveVoice.endpoint"].value as? String ?? "").contains("generativelanguage.googleapis.com"))
        let model = app.textFields["liveVoice.model"]
        model.tap(); model.typeText("future-model-2030\n")
        XCTAssertEqual(model.value as? String, "future-model-2030")
        app.buttons["协议配置（高级）"].tap()
        XCTAssertTrue(app.textViews["liveVoice.protocolJSON"].waitForExistence(timeout: 3))
        XCTAssertTrue(app.buttons["liveVoice.import"].exists)
        capture("Custom voice connection and protocol editor")
        app.buttons["directVoice.settingsClose"].tap()
        XCTAssertTrue(entry.waitForExistence(timeout: 3))
        entry.tap()
        XCTAssertTrue(configure.waitForExistence(timeout: 3))
        XCTAssertTrue(app.staticTexts["请先配置实时语音 API。"].exists)
        XCTAssertEqual(app.alerts.count, 0, "Without voice credentials, the existing button must not request microphone or speech permission")
    }

    private func capture(_ name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name; attachment.lifetime = .keepAlways; add(attachment)
    }

    private func launchCompact(large: Bool = false, ambiguous: Bool = false) {
        continueAfterFailure = false
        app.launchArguments = ["-melo-preview-section", "1", "-melo-preview-compact",
                               "-melo.reduceMotion", "YES", "-melo.interfaceLanguage", "zh-CN",
                               "-AppleLanguages", "(zh-Hans)", "-melo.textSize", large ? "larger" : "system"]
        if ambiguous { app.launchArguments.append("-melo-preview-ambiguous") }
        app.launch()
        let advisory = app.alerts.buttons["知道了"]
        if advisory.waitForExistence(timeout: 1) { advisory.tap() }
        XCTAssertTrue(app.buttons["chat.execution"].firstMatch.waitForExistence(timeout: 12))
    }

    func testCompactAmbiguousPaths() {
        launchCompact(ambiguous: true)
        app.buttons["chat.execution"].firstMatch.tap()
        let files = app.buttons.matching(identifier: "chat.execution.file")
        XCTAssertTrue(files.element(boundBy: 1).waitForExistence(timeout: 3))
        XCTAssertEqual(files.count, 2)
        let receipt = app.staticTexts["chat.execution.receipt"].firstMatch
        let copy = app.buttons["chat.execution.copy"].firstMatch
        files.element(boundBy: 0).tap()
        XCTAssertTrue(receipt.waitForExistence(timeout: 3))
        XCTAssertFalse(copy.exists)
        files.element(boundBy: 0).tap()
        XCTAssertTrue(receipt.waitForNonExistence(timeout: 3))
        files.element(boundBy: 1).tap()
        XCTAssertTrue(copy.waitForExistence(timeout: 3))
        XCTAssertFalse(receipt.exists)
        XCTAssertTrue(app.staticTexts["+  gap: 12px;"].exists)
        capture("compact-ambiguous-paths")
    }

    func testCompactExecutionDisclosures() {
        launchCompact()
        let details = app.buttons["chat.execution"].firstMatch
        let file = app.buttons["chat.execution.file"].firstMatch
        let copy = app.buttons["chat.execution.copy"].firstMatch
        let receipt = app.staticTexts["chat.execution.receipt"].firstMatch
        XCTAssertFalse(file.exists)
        XCTAssertFalse(copy.exists)
        XCTAssertFalse(receipt.exists)
        XCTAssertFalse(app.staticTexts["+  gap: 12px;"].exists)
        XCTAssertGreaterThanOrEqual(details.frame.height, 43)
        capture("compact-01-summary")
        details.tap()
        XCTAssertTrue(file.waitForExistence(timeout: 3))
        XCTAssertFalse(copy.exists)
        XCTAssertFalse(receipt.exists)
        XCTAssertEqual(app.buttons.matching(identifier: "chat.execution.file").count, 1)
        capture("compact-02-steps")
        file.tap()
        XCTAssertTrue(copy.waitForExistence(timeout: 3))
        XCTAssertTrue(receipt.exists)
        XCTAssertTrue(app.staticTexts["+  gap: 12px;"].exists)
        XCTAssertTrue(app.staticTexts["-  gap: 6px;"].exists)
        XCTAssertTrue(copy.isHittable)
        capture("compact-03-patch")
        // The patch is presented as a sheet. Verify it closes before tapping
        // the disclosure behind it, which must still be expanded.
        let done = app.buttons["完成"].firstMatch
        XCTAssertTrue(done.isHittable)
        done.tap()
        XCTAssertTrue(copy.waitForNonExistence(timeout: 3))
        XCTAssertTrue(file.isHittable)
        XCTAssertTrue(details.isHittable)
        details.tap()
        XCTAssertTrue(copy.waitForNonExistence(timeout: 3))
        details.tap()
        XCTAssertTrue(file.waitForExistence(timeout: 3))
        XCTAssertFalse(copy.exists)
        XCTAssertFalse(receipt.exists)
        details.tap()
        let input = app.descendants(matching: .any).matching(identifier: "chat.composer").firstMatch
        input.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        input.typeText("first\nsecond")
        let two = input.frame.height
        input.typeText("\nthird")
        let three = input.frame.height
        input.typeText("\nfourth\nfifth")
        XCTAssertTrue((input.value as? String)?.contains("fifth") == true)
        XCTAssertGreaterThan(three, two)
        XCTAssertEqual(three, input.frame.height, accuracy: 1)
        XCTAssertTrue(app.buttons["chat.voiceCall"].isHittable)
        XCTAssertTrue(app.buttons["chat.dismissKeyboard"].isHittable)
        capture("compact-04-keyboard")
        app.buttons["发送消息"].tap()
        XCTAssertTrue(app.buttons["chat.stop"].waitForExistence(timeout: 5))
        let running = app.buttons.matching(identifier: "chat.execution").element(boundBy: 1)
        XCTAssertTrue(running.isHittable)
        capture("compact-05-running")
        running.tap()
        XCTAssertTrue(app.buttons["chat.stop"].isHittable)
        app.buttons["chat.stop"].tap()
        XCTAssertTrue(app.buttons["chat.stop"].waitForNonExistence(timeout: 5))
    }

    func testCompactExecutionLargeText() {
        launchCompact(large: true)
        let details = app.buttons["chat.execution"].firstMatch
        XCTAssertTrue(details.isHittable)
        details.tap()
        let file = app.buttons["chat.execution.file"].firstMatch
        XCTAssertTrue(file.waitForExistence(timeout: 4))
        XCTAssertTrue(file.isHittable)
        XCTAssertLessThanOrEqual(file.frame.maxX, app.frame.maxX)
        XCTAssertTrue(app.buttons["chat.voiceCall"].isHittable)
        capture("compact-06-large")
    }


    private func launchFloatingChat(motion: Bool = false) {
        continueAfterFailure = false
        app.launchArguments = ["-melo-preview-section", "1", "-melo-preview-topics", "-melo-preview-dictation",
                               "-melo.reduceMotion", motion ? "NO" : "YES",
                               "-melo.interfaceLanguage", "zh-CN", "-AppleLanguages", "(zh-Hans)"]
        app.launch()
        let notice = app.alerts.buttons["知道了"]
        if notice.waitForExistence(timeout: 1) { notice.tap() }
        if motion {
            let skip = app.webViews.buttons["跳过"]
            if skip.waitForExistence(timeout: 3) { skip.tap() }
        }
        if notice.exists { notice.tap() }
        XCTAssertTrue(app.buttons["chat.dictation"].waitForExistence(timeout: 20))
        let end = app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "那个爬虫怎么加代理"))
        XCTAssertTrue(end.firstMatch.waitForExistence(timeout: 12))
        XCTAssertTrue(app.buttons["chat.stop"].waitForNonExistence(timeout: 12))
    }

    func testPortraitFloatsOverScrollableContent() {
        launchFloatingChat(motion: true)
        let messages = app.scrollViews["chat.messages"].firstMatch
        let field = app.descendants(matching: .any)["chat.composer"]
        XCTAssertTrue(messages.waitForExistence(timeout: 5))
        XCTAssertLessThan(field.frame.minY - messages.frame.maxY, 64)
        let finalText = app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "那个爬虫怎么加代理")).firstMatch
        let top = finalText.frame.minY
        capture("floating-chat-before")
        let start = messages.coordinate(withNormalizedOffset: CGVector(dx: 0.77, dy: 0.87))
        start.press(forDuration: 0.06, thenDragTo: start.withOffset(CGVector(dx: 0, dy: -154)))
        XCTAssertLessThan(finalText.frame.minY, top - 45)
        capture("floating-chat-cleared")
        start.press(forDuration: 0.04, thenDragTo: start.withOffset(CGVector(dx: 0, dy: 180)))
        XCTAssertGreaterThan(finalText.frame.minY, top - 44)
        capture("floating-chat-pass-through")
    }

    func testDictationArrowSendsFinalWordsAndMicKeepsDraft() {
        launchFloatingChat()
        let mic = app.buttons["chat.dictation"]
        let field = app.descendants(matching: .any)["chat.composer"]
        mic.tap()
        let submit = app.buttons["停止听写并发送"]
        XCTAssertTrue(submit.waitForExistence(timeout: 4))
        XCTAssertTrue(submit.isEnabled)
        XCTAssertTrue(app.staticTexts["chat.dictation.preview"].waitForExistence(timeout: 4))
        capture("dictation-before-send")
        submit.tap()
        let messages = app.scrollViews["chat.messages"]
        let sent = messages.staticTexts.containing(NSPredicate(format: "label == %@", "Dictated ending"))
        XCTAssertTrue(sent.firstMatch.waitForExistence(timeout: 6))
        XCTAssertEqual(sent.count, 1)
        XCTAssertTrue(app.buttons["发送消息"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.staticTexts["chat.dictation.preview"].exists)
        capture("dictation-final-sent")
        mic.tap()
        XCTAssertTrue(submit.waitForExistence(timeout: 4))
        mic.tap()
        let retained = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value CONTAINS %@", "Dictated ending"), object: field)
        XCTAssertEqual(XCTWaiter.wait(for: [retained], timeout: 5), .completed)
        XCTAssertEqual(sent.count, 1)
        capture("dictation-draft-kept")
    }

    func testHomeComposerAnchorsAndDismisses() {
        checkComposer(home: true)
    }

    func testConversationComposerAnchorsAndDismisses() {
        checkComposer(home: false)
    }

    private func checkComposer(home: Bool) {
        continueAfterFailure = false
        let scope = home ? "home" : "chat"
        app.launchArguments = ["-melo-preview-section", home ? "0" : "1", "-melo-preview-topics",
                               "-melo.reduceMotion", "YES", "-melo.interfaceLanguage", "zh-CN", "-AppleLanguages", "(zh-Hans)"]
        app.launch()
        let advisory = app.alerts.buttons["知道了"].firstMatch
        if advisory.waitForExistence(timeout: 2) { advisory.tap() }
        let field = app.descendants(matching: .any).matching(identifier: scope + ".composer").firstMatch
        let collapse = app.buttons[scope + ".dismissKeyboard"]
        let keyboard = app.keyboards.firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 8))
        let initialBottom = field.frame.maxY
        capture(scope + "-idle")
        // Includes the home indicator and, in chat, the 44 pt action row.
        XCTAssertLessThan(app.frame.maxY - initialBottom, home ? 60 : 108)
        field.tap()
        XCTAssertTrue(keyboard.waitForExistence(timeout: 5))
        XCTAssertTrue(collapse.waitForExistence(timeout: 3))
        XCTAssertTrue(collapse.isHittable)
        XCTAssertGreaterThanOrEqual(collapse.frame.width, 44)
        XCTAssertGreaterThanOrEqual(collapse.frame.height, 44)
        // XCUI's key grid excludes the candidate strip on a Chinese keyboard.
        let panel = app.otherElements["inputView"].firstMatch
        let top = panel.exists ? panel.frame.minY : keyboard.frame.minY
        XCTAssertLessThanOrEqual(collapse.frame.maxY, top)
        XCTAssertLessThan(top - field.frame.maxY, home ? 28 : 72)
        field.typeText("draft")
        capture(scope + "-typing")
        collapse.tap()
        XCTAssertTrue(keyboard.waitForNonExistence(timeout: 4))
        XCTAssertTrue(collapse.waitForNonExistence(timeout: 3))
        XCTAssertEqual(field.frame.maxY, initialBottom, accuracy: 2)

        field.tap()
        XCTAssertTrue(keyboard.waitForExistence(timeout: 4))
        let surface = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.30))
        surface.tap()
        XCTAssertTrue(keyboard.waitForNonExistence(timeout: 4))
        field.tap()
        XCTAssertTrue(keyboard.waitForExistence(timeout: 4))
        surface.press(forDuration: 0.05, thenDragTo: surface.withOffset(CGVector(dx: 0, dy: 86)))
        XCTAssertTrue(keyboard.waitForNonExistence(timeout: 4))
        XCTAssertTrue((field.value as? String)?.contains("draft") == true)
        XCTAssertEqual(field.frame.maxY, initialBottom, accuracy: 2)
    }

    func testOpeningHandsOffToAnEditableConversation() {
        app.launchArguments = ["-melo-preview-section", "1", "-melo-preview-topics", "-melo.interfaceLanguage", "zh-CN", "-AppleLanguages", "(zh-Hans)"]
        app.launch()
        let skip = app.webViews.buttons["跳过"]
        let acknowledge = app.alerts.buttons["知道了"]
        // A storage advisory takes precedence over the opening on a clean simulator.
        if acknowledge.waitForExistence(timeout: 1) { acknowledge.tap() }
        if skip.waitForExistence(timeout: 3) { skip.tap() }
        if acknowledge.exists { acknowledge.tap() }
        let field = app.descendants(matching: .any).matching(identifier: "chat.composer").firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 12))
        capture("Conversation portrait")
        field.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 4))
        capture("Conversation with keyboard")
    }

    func testTaskSpaceOpensFromChatAndStaysClosedAfterReturning() {
        app.launchArguments = ["-melo-preview-section", "1", "-melo-preview-topics", "-melo.interfaceLanguage", "zh-CN", "-AppleLanguages", "(zh-Hans)"]
        app.launch()
        let advisory = app.alerts.buttons["知道了"]
        if advisory.waitForExistence(timeout: 1) { advisory.tap() }
        let skip = app.webViews.buttons["跳过"]
        if skip.waitForExistence(timeout: 3) { skip.tap() }
        if advisory.exists { advisory.tap() }
        let inspect = app.buttons["打开任务空间"]
        XCTAssertTrue(inspect.waitForExistence(timeout: 15))
        XCTAssertTrue(inspect.isHittable)
        inspect.tap()
        let back = app.buttons.matching(NSPredicate(format: "label CONTAINS %@ OR label CONTAINS[c] %@", "回到对话", "Back to chat")).firstMatch
        XCTAssertTrue(back.waitForExistence(timeout: 15))
        let steps = app.webViews.staticTexts["最近步骤"]
        XCTAssertTrue(steps.waitForExistence(timeout: 12))
        capture("Task workspace black gold")
        back.tap()
        XCTAssertTrue(inspect.waitForExistence(timeout: 10))
        XCTAssertTrue(inspect.isHittable)
    }

    private func saveConnection() {
        let save = app.buttons["connection.save"]
        let form = app.scrollViews.containing(.button, identifier: "connection.save").firstMatch
        let navigation = app.navigationBars["模型连接与 API Key"]
        for _ in 0..<6 {
            let bottom = app.keyboards.firstMatch.exists ? app.keyboards.firstMatch.frame.minY : app.frame.maxY
            if save.isHittable && save.frame.minY >= navigation.frame.maxY && save.frame.maxY <= bottom { break }
            form.swipeDown()
        }
        XCTAssertTrue(save.isHittable)
        XCTAssertGreaterThanOrEqual(save.frame.minY, navigation.frame.maxY)
        save.tap()
        XCTAssertTrue(app.buttons["connection.edit"].waitForExistence(timeout: stepTimeout), "Saving must finish before testing or reopening the connection.")
    }

    private func launchSettings() {
        // The opening hides the workspace for its whole length and has its own test.
        app.launchArguments = ["-melo-preview-section", "3", "-melo.reduceMotion", "YES", "-melo.interfaceLanguage", "zh-CN", "-AppleLanguages", "(zh-Hans)"]
        app.launch()
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: stepTimeout))
    }

    private func openSettings() {
        launchSettings()
        let settings = app.buttons["模型连接与 API Key"]
        XCTAssertTrue(settings.waitForExistence(timeout: stepTimeout))
        let ready = XCTNSPredicateExpectation(predicate: NSPredicate(format: "isHittable == true AND isEnabled == true"), object: settings)
        XCTAssertEqual(XCTWaiter.wait(for: [ready], timeout: stepTimeout), .completed)
        settings.tap()
        let methods = app.segmentedControls["connection.method"]
        // A cold simulator can drop the first touch. Only open the read-only sheet again
        // if we are still on the original settings screen. Never repeat an edit or a request.
        if !methods.waitForExistence(timeout: 8), app.state == .runningForeground,
           app.staticTexts["系统设置"].exists, !app.alerts.firstMatch.exists,
           !app.sheets.firstMatch.exists, !app.navigationBars["模型连接与 API Key"].exists,
           settings.exists, settings.isEnabled, settings.isHittable, !methods.exists {
            capture("Still on settings after opening the connection sheet")
            settings.tap()
        }
        XCTAssertTrue(methods.waitForExistence(timeout: stepTimeout))
    }

    func testPresentationOfSettingsAndNestedSheets() {
        continueAfterFailure = false
        launchSettings()

        let model = app.buttons["模型连接与 API Key"]
        XCTAssertTrue(model.waitForExistence(timeout: 12))
        capture("iPhone settings")
        app.buttons["编辑"].firstMatch.tap()
        XCTAssertTrue(app.textFields["你的昵称"].exists)
        app.buttons["取消"].firstMatch.tap()
        XCTAssertFalse(app.textFields["你的昵称"].exists)

        model.tap()
        XCTAssertTrue(app.segmentedControls["connection.method"].waitForExistence(timeout: 5))
        capture("iPhone connection sheet")
        app.navigationBars.buttons["完成"].tap()

        let permissions = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "权限与文件")).firstMatch
        if !permissions.isHittable { app.scrollViews.firstMatch.swipeUp() }
        permissions.tap()
        app.buttons["打开本机文件"].tap()
        XCTAssertTrue(app.navigationBars["本机文件"].waitForExistence(timeout: 5))
        capture("iPhone nested file sheet")
        app.navigationBars["本机文件"].buttons["完成"].tap()
        XCTAssertTrue(app.buttons["打开本机文件"].waitForExistence(timeout: 5))
        app.navigationBars["权限与文件"].buttons["完成"].tap()
        XCTAssertTrue(model.waitForExistence(timeout: 5))
    }

    func testCustomVoiceConnectionsPersistIndependently() {
        continueAfterFailure = false
        openSettings(); app.buttons["liveVoice.open"].tap()
        let suffix = String(UUID().uuidString.prefix(6))
        let firstName = "Future " + suffix, secondName = "Second " + suffix
        func replace(_ id: String, _ value: String) {
            let field = app.textFields[id]
            field.tap(); field.typeKey("a", modifierFlags: .command); field.typeText(value + "\n")
        }
        app.buttons["liveVoice.add"].tap()
        replace("liveVoice.name", firstName)
        app.buttons["liveVoice.protocol"].tap(); app.buttons["Gemini Live"].tap()
        replace("liveVoice.endpoint", "wss://voice.example.invalid/first")
        replace("liveVoice.model", "future-model-2030")
        app.secureTextFields["liveVoice.key"].tap()
        app.secureTextFields["liveVoice.key"].typeText("first-fixture-secret\n")
        app.buttons["liveVoice.save"].tap()
        XCTAssertTrue(app.staticTexts["已保存，下次通话生效。"].waitForExistence(timeout: 4))
        app.buttons["liveVoice.add"].tap()
        replace("liveVoice.name", secondName)
        replace("liveVoice.endpoint", "wss://voice.example.invalid/second")
        replace("liveVoice.model", "another-future-model")
        app.buttons["liveVoice.save"].tap()
        XCTAssertTrue(app.staticTexts["请填写安全 WebSocket 地址，以及协议要求的模型、凭证和音色。"].waitForExistence(timeout: 3), "A new slot cannot reuse the previous connection's key")
        app.secureTextFields["liveVoice.key"].tap()
        app.secureTextFields["liveVoice.key"].typeText("second-fixture-secret\n")
        app.buttons["liveVoice.save"].tap()
        XCTAssertTrue(app.staticTexts["已保存，下次通话生效。"].waitForExistence(timeout: 4))
        app.terminate(); openSettings(); app.buttons["liveVoice.open"].tap()
        XCTAssertEqual(app.textFields["liveVoice.model"].value as? String, "another-future-model")
        app.buttons["liveVoice.provider"].tap(); app.buttons[firstName].tap()
        XCTAssertEqual(app.textFields["liveVoice.model"].value as? String, "future-model-2030")
        XCTAssertEqual(app.textFields["liveVoice.endpoint"].value as? String, "wss://voice.example.invalid/first")
        XCTAssertEqual(app.secureTextFields["liveVoice.key"].placeholderValue, "API Key（留空保留）")
        app.buttons["liveVoice.save"].tap()
        XCTAssertTrue(app.staticTexts["已保存，下次通话生效。"].waitForExistence(timeout: 4))
        capture("Independent custom voice connections saved and reopened")
        app.buttons["liveVoice.provider"].tap(); app.buttons["暂未启用"].tap()
        app.buttons["liveVoice.save"].tap()
    }

    func testLiveVoiceSaveSwitchAndReopen() throws {
        continueAfterFailure = false
        openSettings()
        let entry = app.buttons["liveVoice.open"]
        XCTAssertTrue(entry.waitForExistence(timeout:5)); entry.tap()
        let picker = app.buttons["liveVoice.provider"]
        XCTAssertTrue(picker.waitForExistence(timeout:5)); picker.tap()
        app.buttons["OpenAI GPT-Live"].tap()
        let fixture = ProcessInfo.processInfo.environment["MELO_VOICE_QA_URL"]
        if let fixture {
            let endpoint = app.textFields["liveVoice.endpoint"]
            endpoint.tap()
            endpoint.typeKey("a", modifierFlags:.command)
            endpoint.typeText(fixture)
            XCTAssertEqual(endpoint.value as? String,fixture)
        }
        let field = app.secureTextFields["liveVoice.key"]
        field.tap(); field.typeText("fixture-voice-key")
        app.buttons["liveVoice.save"].tap()
        XCTAssertTrue(app.staticTexts["已保存，下次通话生效。"].waitForExistence(timeout:4))
        picker.tap(); app.buttons["豆包 Seeduplex"].tap()
        XCTAssertEqual(app.textFields["liveVoice.model"].value as? String,"1.2.6.1")
        picker.tap(); app.buttons["OpenAI GPT-Live"].tap()
        XCTAssertEqual(app.textFields["liveVoice.model"].value as? String,"gpt-live-1.1")
        app.buttons["liveVoice.save"].tap()
        XCTAssertTrue(app.staticTexts["已保存，下次通话生效。"].waitForExistence(timeout:4))
        app.terminate(); openSettings(); app.buttons["liveVoice.open"].tap()
        XCTAssertTrue(app.secureTextFields["liveVoice.key"].waitForExistence(timeout:5))
        XCTAssertEqual(app.secureTextFields["liveVoice.key"].placeholderValue,"API Key（留空保留）")
        if fixture != nil {
            app.buttons["测试语音连接"].tap()
            XCTAssertTrue(app.staticTexts["语音会话握手成功。"].waitForExistence(timeout:12))
        }
    }

    /// The mock service holds every streamed reply half finished until it is told to complete it.
    private func releaseReply(_ service: String) {
        var request = URLRequest(url: URL(string: "/release", relativeTo: URL(string: service))!)
        request.httpMethod = "POST"
        let done = expectation(description: "The mock service completes the held reply")
        URLSession.shared.dataTask(with: request) { _, response, _ in
            if (response as? HTTPURLResponse)?.statusCode == 204 { done.fulfill() }
        }.resume()
        wait(for: [done], timeout: stepTimeout)
    }

    /// Taps can land during a sheet transition. Retry focus, never the input.
    private func enter(_ text: String, into field: XCUIElement, expected: String? = nil, secure: Bool = false,
                       file: StaticString = #filePath, line: UInt = #line) {
        guard field.waitForExistence(timeout: stepTimeout) else {
            return XCTFail("The requested input did not appear.", file: file, line: line)
        }
        let end = Date().addingTimeInterval(stepTimeout)
        repeat {
            field.tap()
            let focus = XCTNSPredicateExpectation(predicate: NSPredicate(format: "hasKeyboardFocus == true"), object: field)
            if XCTWaiter.wait(for: [focus], timeout: 10) == .completed {
                field.typeText(text)
                // A saved credential is proved by the fixture's authenticated
                // requests, never by printing or reading a password field.
                if !secure { waitForText(expected ?? text, in: field, file: file, line: line) }
                return
            }
        } while Date() < end
        XCTFail("The requested input never acquired keyboard focus.", file: file, line: line)
    }

    /// Keyboard event delivery and the accessibility value can settle on different frames.
    private func waitForText(_ text: String, in field: XCUIElement, file: StaticString = #filePath, line: UInt = #line) {
        let match = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", text), object: field)
        XCTAssertEqual(XCTWaiter.wait(for: [match], timeout: stepTimeout), .completed,
                       "The input did not reach its expected value.", file: file, line: line)
    }

    private func chooseConnectionMethod(_ method: String) {
        let segment = app.segmentedControls["connection.method"].buttons[method]
        XCTAssertTrue(segment.waitForExistence(timeout: stepTimeout))
        let ready = XCTNSPredicateExpectation(predicate: NSPredicate(format: "isHittable == true AND isEnabled == true"), object: segment)
        XCTAssertEqual(XCTWaiter.wait(for: [ready], timeout: stepTimeout), .completed)
        // A short, single press keeps the segment touched across a busy frame.
        // The selection must actually change before we use the new form.
        segment.press(forDuration: 0.2)
        let selected = XCTNSPredicateExpectation(predicate: NSPredicate(format: "isSelected == true"), object: segment)
        XCTAssertEqual(XCTWaiter.wait(for: [selected], timeout: stepTimeout), .completed)
    }

    private func openCustomConnection() {
        chooseConnectionMethod("API Key")
        let add = app.buttons["添加 API Key 连接"]
        XCTAssertTrue(add.waitForExistence(timeout: stepTimeout))
        add.tap()
        let custom = app.buttons["自定义兼容服务"]
        XCTAssertTrue(custom.waitForExistence(timeout: stepTimeout))
        custom.tap()
    }

    private func enterFixtureConnection(_ url: String) {
        // Resolve the named key field while the whole new profile is on screen,
        // before typing into the URL field brings up the URL keyboard.
        enter("melo-ui-fixture-key", into: app.secureTextFields["connection.apiKey"], secure: true)
        enter(url, into: app.textFields["服务 Base URL（HTTPS）"])
    }

    /// Melo does a step, asks, and is closed. Opened again, the answers can still be tapped, and the tapped one
    /// goes on from the step before the question (shared/agent/askUser.js).
    func testAQuestionOutlivesARestartAndATappedAnswerGoesOn() throws {
        guard let fixture = ProcessInfo.processInfo.environment["MELO_CONNECTION_QA_URL"] else { throw XCTSkip("Needs the mock service of test-connection-save-ui.py.") }
        continueAfterFailure = false
        openSettings()
        openCustomConnection()
        enterFixtureConnection(fixture)
        saveConnection()
        XCTAssertTrue(app.staticTexts["API Key 已保存"].waitForExistence(timeout: stepTimeout))
        app.buttons["connection.edit"].tap()
        enter("melo-ui-fixture", into: app.textFields["模型 ID"])
        saveConnection()
        app.buttons["设为默认连接"].tap()
        XCTAssertTrue(app.buttons["当前默认连接"].waitForExistence(timeout: stepTimeout))
        app.terminate()
        app.launchArguments = ["-melo.reduceMotion", "YES", "-melo.interfaceLanguage", "zh-CN"]
        app.launch()
        let home = app.descendants(matching: .any)["home.composer"]
        XCTAssertTrue(home.waitForExistence(timeout: stepTimeout))
        enter("MELO_ASK two tickets", into: home)
        app.buttons["发送消息"].tap()
        let choices = app.buttons.matching(identifier: "chat.choice")
        XCTAssertTrue(choices.firstMatch.waitForExistence(timeout: stepTimeout), "A question offers its answers.")
        XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "Two tickets come to 4242.")).firstMatch.exists)
        capture("A question with its answers")

        app.terminate()
        app.launchArguments += ["-melo-preview-section", "1"]
        app.launch()
        XCTAssertTrue(choices.firstMatch.waitForExistence(timeout: stepTimeout), "The question is still open after a restart.")
        XCTAssertEqual(choices.count, 2)
        XCTAssertTrue(choices.element(boundBy: 1).label.contains("Sunday"), "The answers keep their order.")
        let composer = app.descendants(matching: .any)["chat.composer"]
        enter("my notes", into: composer)
        capture("After a restart, with a draft")
        choices.element(boundBy: 1).tap()
        XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "Sunday, for 4242 in all.")).firstMatch.waitForExistence(timeout: stepTimeout), "The next turn has the earlier step.")
        XCTAssertTrue(app.staticTexts["接下来可以说"].waitForExistence(timeout: stepTimeout))
        XCTAssertEqual(choices.count, 2)
        XCTAssertEqual(composer.value as? String, "my notes", "A tapped answer leaves the draft alone.")
        XCTAssertFalse(app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "[NEXT")).firstMatch.exists)
        XCTAssertTrue(choices.element(boundBy: 0).isHittable && choices.element(boundBy: 1).isHittable, "Nobody scrolled: the end of the long answer comes into view with what to say next.")
        capture("The answer goes on and offers what to say next")

        // Plans the user asked for. While they are written the user reads further up, and the page stays there.
        composer.tap(); composer.typeText(" three plans ")
        let combined = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value CONTAINS %@ AND value CONTAINS %@", "my notes", "three plans"), object: composer)
        XCTAssertEqual(XCTWaiter.wait(for: [combined], timeout: stepTimeout), .completed)
        app.buttons["发送消息"].tap()
        let messages = app.scrollViews["chat.messages"], extend = app.buttons.matching(identifier: "chat.choice.extend")
        for _ in 0..<3 { messages.swipeDown() }
        XCTAssertFalse(extend.firstMatch.waitForExistence(timeout: 10) && extend.firstMatch.isHittable, "The page stays where the user reads.")
        capture("The page stays where the user reads")
        for _ in 0..<12 where !(extend.element(boundBy: 2).exists && extend.element(boundBy: 2).isHittable) { messages.swipeUp() }
        // The plus takes an answer into the composer, where a condition is added.
        XCTAssertTrue(extend.element(boundBy: 2).waitForExistence(timeout: stepTimeout), "Each plan can be taken with conditions.")
        capture("An answer to tap for each plan")
        extend.element(boundBy: 0).tap()
        waitForText("By train + ", in: composer)
        extend.element(boundBy: 2).tap()
        waitForText("By bike + ", in: composer)
        composer.typeText("my notes")
        waitForText("By bike + my notes", in: composer)
        XCTAssertEqual(composer.value as? String, "By bike + my notes")
        capture("Plans, and the third with a condition")
        app.buttons["发送消息"].tap()
        XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "By bike, as you noted.")).firstMatch.waitForExistence(timeout: stepTimeout), "The model knows the answers and their order.")
    }

    func testSaveKeyThenReopenAndUseConnection() throws {
        continueAfterFailure = false
        openSettings()
        let methods = app.segmentedControls["connection.method"]
        XCTAssertTrue(methods.waitForExistence(timeout: stepTimeout))
        XCTAssertTrue(app.secureTextFields.firstMatch.waitForNonExistence(timeout: stepTimeout))
        capture("ChatGPT login form")
        chooseConnectionMethod("API Key")
        XCTAssertTrue(app.buttons["添加 API Key 连接"].waitForExistence(timeout: stepTimeout))
        chooseConnectionMethod("ChatGPT 账号登录")
        XCTAssertTrue(app.buttons["添加 API Key 连接"].waitForNonExistence(timeout: stepTimeout))
        XCTAssertTrue(app.secureTextFields.firstMatch.waitForNonExistence(timeout: stepTimeout))
        openCustomConnection()
        let fixture = ProcessInfo.processInfo.environment["MELO_CONNECTION_QA_URL"]
        if let fixture {
            XCTAssertEqual(URL(string: fixture)?.host, "127.0.0.1")
        }
        let service = fixture ?? "https://example.invalid/v1"
        enterFixtureConnection(service)
        capture("Custom API connection form")
        saveConnection()
        let saved = app.staticTexts["API Key 已保存"]
        XCTAssertTrue(saved.waitForExistence(timeout: stepTimeout), "The saved credential needs a visible receipt alongside the account.")
        app.terminate()
        openSettings()
        XCTAssertTrue(saved.waitForExistence(timeout: stepTimeout), "Reopening must show the account just saved, even when Codex is still the default.")
        capture("Reopened saved connection")
        app.buttons["connection.edit"].tap()
        enter("melo-ui-fixture", into: app.textFields["模型 ID"])
        saveConnection()
        XCTAssertTrue(saved.exists)
        if let fixture {
            app.buttons["测试已保存连接"].tap()
            XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "MELO_KEY_ACCEPTED")).firstMatch.waitForExistence(timeout: stepTimeout), "Testing the saved connection must show the service's answer.")
            app.buttons["设为默认连接"].tap()
            XCTAssertTrue(app.buttons["当前默认连接"].waitForExistence(timeout: stepTimeout), "The tested connection must become the default.")
            app.terminate()
            app.launchArguments = ["-melo.reduceMotion", "YES", "-melo.interfaceLanguage", "zh-CN"]
            app.launch()
            let home = app.descendants(matching: .any)["home.composer"]
            XCTAssertTrue(home.waitForExistence(timeout: stepTimeout), "The reopened app must offer the home composer.")
            enter("Hello", into: home)
            let composer = app.descendants(matching: .any)["chat.composer"]
            app.buttons["发送消息"].tap()
            let draft = app.descendants(matching: .any)["chat.replyDraft"].firstMatch
            XCTAssertTrue(draft.waitForExistence(timeout: stepTimeout), "Provisional text must appear before the delayed terminal frame.")
            XCTAssertTrue(app.staticTexts["MELO_CHAT_"].firstMatch.exists)
            capture("Live reply draft before provider completion")
            releaseReply(fixture)
            let finished = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: draft)
            XCTAssertEqual(XCTWaiter.wait(for: [finished], timeout: stepTimeout), .completed)
            XCTAssertTrue(app.staticTexts["MELO_CHAT_ACCEPTED"].firstMatch.waitForExistence(timeout: stepTimeout), "The finished reply must stay in the conversation.")
            capture("Verified reply replaces provisional draft")
            enter("Hello again", into: composer)
            app.buttons["发送消息"].tap()
            XCTAssertTrue(draft.waitForExistence(timeout: stepTimeout))
            app.buttons["停止"].tap()
            let cancelled = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: draft)
            XCTAssertEqual(XCTWaiter.wait(for: [cancelled], timeout: stepTimeout), .completed)
            releaseReply(fixture)
            // Let the fixture's late terminal frame arrive; it must not commit a second reply.
            RunLoop.current.run(until: Date().addingTimeInterval(4.5))
            XCTAssertEqual(app.staticTexts.matching(identifier: "MELO_CHAT_ACCEPTED").count, 1)
            capture("Cancellation clears draft and discards late reply")
        }
    }
}
