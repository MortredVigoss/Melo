import AppKit
import Foundation
import UserNotifications

/// Follows what Melo's background service is running, also while no window is
/// open (src/http/runRoutes.js, GET /api/runs). It keeps the number of running
/// tasks for closing and quitting, and tells the user in a macOS notification
/// when a task has ended or needs an answer. What needs an answer is told once
/// the user is away from the window, and taken back once it is answered.
final class RunMonitor: NSObject, UNUserNotificationCenterDelegate {
  static let preferenceKey = "melo.notifications"
  static let askedKey = "melo.notificationsAsked"
  private static let waitingKey = "waiting"

  struct Run: Decodable {
    let runId: String
    let status: String
  }
  struct Notice: Decodable {
    let id: Int
    /// Nil when it is not about a run.
    let runId: String?
    let chatId: String?
    let notification: String
  }
  /// A conversation where something happened that the user has not looked at.
  struct Unread: Decodable {
    let chatId: String?
  }
  struct State: Decodable {
    let revision: Int
    let notice: Int
    let runs: [Run]
    let notices: [Notice]
    /// Nil from a service that does not know it.
    let unread: [Unread]?
  }
  /// A notification that may still be on the screen.
  private struct Shown {
    let chatId: String?
    let waiting: Bool
  }

  /// Everything the service runs now. Read and changed on the main thread only.
  private(set) var runs: [Run] = []
  /// An unavailable service says nothing about completion, even if the last
  /// snapshot was empty. Only an authoritative stop clears an unknown state.
  private(set) var stateUnknown = false
  var protectsWork: Bool { stateUnknown || !runs.isEmpty }
  /// Whether the user can see Melo's own window; then a notification would only repeat it.
  var windowInFront: () -> Bool = { false }
  /// The user pressed a notification: show this conversation.
  var openChat: (String?) -> Void = { _ in }
  /// Tests replace the system notification. The second value says whether the task still waits for the user.
  lazy var present: (Notice, Bool) -> Void = { [weak self] notice, waiting in self?.notify(notice, waiting: waiting) }
  /// Tests replace this too: what was said about these runs is answered or seen.
  lazy var withdraw: (Set<String>) -> Void = { [weak self] runIds in self?.removeNotifications(of: runIds) }

  /// By run.
  private var shown: [String: Shown] = [:]
  /// Waiting runs the user could see in the window, so that nothing was said yet.
  private var untold: [String: Notice] = [:]
  private var askingToNotify = false
  private var service: (origin: URL, token: String)?
  /// The newest notice that was read. The numbers also grow over a restart of the service.
  private var lastNotice: Int?

  private let session: URLSession
  private var request: URLSessionDataTask?
  private var attempt = UUID()
  private var activity: NSObjectProtocol?

  override init() {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
    // Longer than the service keeps one request open while nothing changes.
    configuration.timeoutIntervalForRequest = 60
    session = URLSession(configuration: configuration)
    super.init()
  }

  /// Notifications need an app bundle; a bare test binary has none.
  func receiveNotificationClicks() {
    guard Bundle.main.bundleIdentifier != nil else { return }
    let center = UNUserNotificationCenter.current()
    center.delegate = self
    // Nothing waits yet. What still says so is left from a Melo that did not end by itself.
    center.getDeliveredNotifications { delivered in
      let outdated = delivered.filter { $0.request.content.userInfo[Self.waitingKey] as? Bool == true }
      center.removeDeliveredNotifications(withIdentifiers: outdated.map { $0.request.identifier })
    }
  }

  func start(origin: URL, token: String) {
    stop()
    let attempt = UUID()
    self.attempt = attempt
    service = (origin, token)
    stateUnknown = true
    follow(attempt: attempt, origin: origin, token: token, after: nil)
  }

  func stop() {
    attempt = UUID()
    request?.cancel()
    request = nil
    service = nil
    stateUnknown = false
    update([])
    // The runs of a service that is gone cannot be answered any more.
    let unanswerable = Set(shown.filter { $0.value.waiting }.keys)
    if !unanswerable.isEmpty { withdraw(unanswerable) }
    shown = [:]
    untold = [:]
  }

  /// Whether a reminder or a scheduled task is still to come (src/http/scheduledTaskRoutes.js).
  /// When the active service cannot answer in time, closing the window keeps it running.
  func somethingIsPlanned(_ answer: @escaping (Bool) -> Void) {
    guard let service = service else { DispatchQueue.main.async { answer(false) }; return }
    struct Planned: Decodable { let pending: Int }
    var urlRequest = URLRequest(url: service.origin.appendingPathComponent("api/scheduled-tasks/pending"))
    urlRequest.timeoutInterval = 2
    urlRequest.setValue(service.token, forHTTPHeaderField: "x-melo-token")
    let attempt = self.attempt
    session.dataTask(with: urlRequest) { [weak self] data, response, error in
      let answered = error == nil && (response as? HTTPURLResponse)?.statusCode == 200
      let planned = answered ? data.flatMap { try? JSONDecoder().decode(Planned.self, from: $0) } : nil
      DispatchQueue.main.async { answer(self?.attempt != attempt || planned?.pending != 0) }
    }.resume()
  }

  private func follow(attempt: UUID, origin: URL, token: String, after: Int?) {
    guard self.attempt == attempt else { return }
    var components = URLComponents(url: origin, resolvingAgainstBaseURL: false)!
    components.path = "/api/runs"
    var query: [URLQueryItem] = []
    if let after = after {
      // Answered as soon as something changes.
      query += [URLQueryItem(name: "wait", value: "1"), URLQueryItem(name: "after", value: String(after))]
    }
    if let notice = lastNotice { query.append(URLQueryItem(name: "notice", value: String(notice))) }
    if !query.isEmpty { components.queryItems = query }
    var urlRequest = URLRequest(url: components.url!)
    urlRequest.setValue(token, forHTTPHeaderField: "x-melo-token")
    let task = session.dataTask(with: urlRequest) { [weak self] data, response, error in
      let answered = error == nil && (response as? HTTPURLResponse)?.statusCode == 200
      let state = answered ? data.flatMap { try? JSONDecoder().decode(State.self, from: $0) } : nil
      DispatchQueue.main.async {
        guard let self = self, self.attempt == attempt else { return }
        guard let state = state else {
          // Preserve work and approvals until a successful snapshot. Failing
          // a long poll invalidates the revision, not the notice cursor.
          self.stateUnknown = true
          DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in
            self?.follow(attempt: attempt, origin: origin, token: token, after: nil)
          }
          return
        }
        self.stateUnknown = false
        self.update(state.runs)
        self.lastNotice = state.notice
        self.tell(state)
        self.follow(attempt: attempt, origin: origin, token: token, after: state.revision)
      }
    }
    request = task
    task.resume()
  }

  private func update(_ runs: [Run]) {
    self.runs = runs
    // The Mac stays awake while something works, and may sleep while a task only waits for the user.
    let working = runs.contains { $0.status == "running" }
    if working, activity == nil {
      activity = ProcessInfo.processInfo.beginActivity(options: .userInitiated, reason: "Melo is running a task")
    } else if !working, let current = activity {
      ProcessInfo.processInfo.endActivity(current)
      activity = nil
    }
  }

  // MARK: notifications

  private func tell(_ state: State) {
    let going = Set(state.runs.map { $0.runId })
    let waiting = Set(state.runs.filter { $0.status == "waiting" }.map { $0.runId })
    let unread: Set<String>? = state.unread.map { rows in Set(rows.compactMap { $0.chatId }) }
    let away = !windowInFront()
    var outdated = Set<String>()
    for (runId, row) in shown {
      if row.waiting {
        if !waiting.contains(runId) { outdated.insert(runId) }
      } else if let unread = unread, let chatId = row.chatId, !unread.contains(chatId) {
        outdated.insert(runId)
      }
    }
    untold = untold.filter { waiting.contains($0.key) }
    // Only the newest one about a run still says how it is.
    var newest: [String: Int] = [:]
    for notice in state.notices { if let runId = notice.runId { newest[runId] = notice.id } }
    for notice in state.notices {
      let waits = notice.runId.map { waiting.contains($0) } ?? false
      if let runId = notice.runId {
        // The other notices of a run that still goes on are about a question that is answered.
        guard newest[runId] == notice.id, waits || !going.contains(runId) else { continue }
        // Without the permission that was just asked for, nothing has been shown.
        if waits, !away || askingToNotify { untold[runId] = notice }
      }
      guard away else { continue }
      show(notice, waiting: waits)
      // It takes the place of the one before.
      if let runId = notice.runId { outdated.remove(runId) }
    }
    if !outdated.isEmpty {
      for runId in outdated { shown[runId] = nil }
      withdraw(outdated)
    }
  }

  private func show(_ notice: Notice, waiting: Bool) {
    if let runId = notice.runId { shown[runId] = Shown(chatId: notice.chatId, waiting: waiting) }
    present(notice, waiting)
  }

  /// The user has gone to another app, or the window is closed or minimized:
  /// says once what still waits for them there.
  func windowLeft() {
    guard !windowInFront() else { return }
    if !runs.isEmpty { askToNotifyOnce() }
    else if mayAskToNotify { somethingIsPlanned { [weak self] planned in if planned { self?.askToNotifyOnce() } } }
    if !askingToNotify { tellWhatWaits() }
  }

  private func tellWhatWaits() {
    guard !windowInFront() else { return }
    for notice in untold.values { show(notice, waiting: true) }
    untold = [:]
  }

  private var mayAskToNotify: Bool {
    let saved = UserDefaults.standard
    return Bundle.main.bundleIdentifier != nil && saved.object(forKey: Self.preferenceKey) == nil && !saved.bool(forKey: Self.askedKey)
  }

  /// The user leaves while something goes on or is still to come: ask, one time
  /// only, whether Melo may tell them about it. The settings page can change it later.
  func askToNotifyOnce() {
    guard mayAskToNotify else { return }
    UserDefaults.standard.set(true, forKey: Self.askedKey)
    askingToNotify = true
    UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { allowed, _ in
      UserDefaults.standard.set(allowed, forKey: Self.preferenceKey)
      DispatchQueue.main.async { [weak self] in
        self?.askingToNotify = false
        if allowed { self?.tellWhatWaits() }
      }
    }
  }

  /// Off only when the user turned it off or refused. Someone who left the
  /// question open and allows it in the macOS settings later has not refused.
  static var wantsNotifications: Bool {
    UserDefaults.standard.object(forKey: preferenceKey) == nil || UserDefaults.standard.bool(forKey: preferenceKey)
  }

  private static func identifier(ofRun runId: String) -> String { "melo-run-" + runId }

  private func removeNotifications(of runIds: Set<String>) {
    guard Bundle.main.bundleIdentifier != nil else { return }
    let identifiers = runIds.map { Self.identifier(ofRun: $0) }
    let center = UNUserNotificationCenter.current()
    center.removePendingNotificationRequests(withIdentifiers: identifiers)
    center.removeDeliveredNotifications(withIdentifiers: identifiers)
  }

  private func notify(_ notice: Notice, waiting: Bool) {
    guard Bundle.main.bundleIdentifier != nil, Self.wantsNotifications else { return }
    // No words of the user or of a reply: a notification can show on a locked screen.
    let content = UNMutableNotificationContent()
    content.title = "Melo"
    content.body = notice.notification
    content.sound = .default
    var userInfo: [String: Any] = [Self.waitingKey: waiting]
    if let chatId = notice.chatId { userInfo["chatId"] = chatId }
    content.userInfo = userInfo
    // One per task: "finished" takes the place of "waiting for you".
    let identifier = notice.runId.map { Self.identifier(ofRun: $0) } ?? "melo-notice-\(notice.id)"
    UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: identifier, content: content, trigger: nil))
  }

  func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                              withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
    if #available(macOS 11, *) { completionHandler([.banner, .sound]) } else { completionHandler([.alert, .sound]) }
  }

  func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                              withCompletionHandler completionHandler: @escaping () -> Void) {
    let chatId = response.notification.request.content.userInfo["chatId"] as? String
    DispatchQueue.main.async { [weak self] in self?.openChat(chatId) }
    completionHandler()
  }
}
