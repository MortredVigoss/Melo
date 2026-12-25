import AppKit
import Foundation
import UserNotifications

/// Follows what Melo's background service is running, also while no window is
/// open (src/http/runRoutes.js, GET /api/runs). It keeps the number of running
/// tasks for closing and quitting, and tells the user in a macOS notification
/// when a task has ended or needs an answer.
final class RunMonitor: NSObject, UNUserNotificationCenterDelegate {
  static let preferenceKey = "melo.notifications"

  struct Run: Decodable {
    let runId: String
    let status: String
  }
  struct Notice: Decodable {
    let id: Int
    let runId: String
    let chatId: String?
    let notification: String
  }
  struct State: Decodable {
    let revision: Int
    let notice: Int
    let runs: [Run]
    let notices: [Notice]
  }

  /// Everything the service runs now. Read and changed on the main thread only.
  private(set) var runs: [Run] = []
  /// Whether the user can see Melo's own window; then a notification would only repeat it.
  var windowInFront: () -> Bool = { false }
  /// The user pressed a notification: show this conversation.
  var openChat: (String?) -> Void = { _ in }
  /// Tests replace the system notification.
  lazy var present: (Notice) -> Void = { [weak self] notice in self?.notify(notice) }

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
    UNUserNotificationCenter.current().delegate = self
  }

  func start(origin: URL, token: String) {
    stop()
    let attempt = UUID()
    self.attempt = attempt
    follow(attempt: attempt, origin: origin, token: token, after: nil, notice: nil)
  }

  func stop() {
    attempt = UUID()
    request?.cancel()
    request = nil
    update([])
  }

  private func follow(attempt: UUID, origin: URL, token: String, after: Int?, notice: Int?) {
    guard self.attempt == attempt else { return }
    var components = URLComponents(url: origin, resolvingAgainstBaseURL: false)!
    components.path = "/api/runs"
    if let after = after, let notice = notice {
      // Answered as soon as something changes.
      components.queryItems = [
        URLQueryItem(name: "wait", value: "1"),
        URLQueryItem(name: "after", value: String(after)),
        URLQueryItem(name: "notice", value: String(notice)),
      ]
    }
    var urlRequest = URLRequest(url: components.url!)
    urlRequest.setValue(token, forHTTPHeaderField: "x-melo-token")
    let task = session.dataTask(with: urlRequest) { [weak self] data, response, _ in
      let answered = (response as? HTTPURLResponse)?.statusCode == 200
      let state = answered ? data.flatMap { try? JSONDecoder().decode(State.self, from: $0) } : nil
      DispatchQueue.main.async {
        guard let self = self, self.attempt == attempt else { return }
        guard let state = state else {
          // The service is starting again or has stopped. Nothing is known to run meanwhile.
          self.update([])
          DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in
            self?.follow(attempt: attempt, origin: origin, token: token, after: after, notice: notice)
          }
          return
        }
        self.update(state.runs)
        if !self.windowInFront() { state.notices.forEach(self.present) }
        self.follow(attempt: attempt, origin: origin, token: token, after: state.revision, notice: state.notice)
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

  /// The window is closed while tasks go on: ask once whether Melo may say when they end.
  func askToNotifyOnce() {
    guard Bundle.main.bundleIdentifier != nil, UserDefaults.standard.object(forKey: Self.preferenceKey) == nil else { return }
    UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { allowed, _ in
      UserDefaults.standard.set(allowed, forKey: Self.preferenceKey)
    }
  }

  private func notify(_ notice: Notice) {
    guard Bundle.main.bundleIdentifier != nil, UserDefaults.standard.bool(forKey: Self.preferenceKey) else { return }
    // No words of the user or of a reply: a notification can show on a locked screen.
    let content = UNMutableNotificationContent()
    content.title = "Melo"
    content.body = notice.notification
    content.sound = .default
    if let chatId = notice.chatId { content.userInfo = ["chatId": chatId] }
    // One per task: "finished" takes the place of "waiting for you".
    UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: "melo-run-" + notice.runId, content: content, trigger: nil))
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
