import Foundation

/// A public city and a day in that city's timezone. Never derive location from contacts,
/// the calendar, device coordinates, or an IP address.
struct LiveVoiceWeatherQuery: Equatable {
  enum Day: Equatable { case now, today, tomorrow, dayAfter }
  let city: String?
  let day: Day
  let chinese: Bool

  static func capture(_ pattern: String, in text: String) -> String? {
    guard let regex = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]),
      let match = regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)),
      let range = Range(match.range(at: 1), in: text)
    else { return nil }
    return String(text[range]).trimmingCharacters(in: .whitespaces)
  }

  static func cityName(_ raw: String) -> String? {
    let name = raw.trimmingCharacters(in: .whitespacesAndNewlines.union(.punctuationCharacters))
    guard name.count <= 48, !LiveVoiceRoute.requiresAgent(name),
      name.range(
        of: #"^(?:[\p{Han}]{2,9}|[\p{Latin}][\p{Latin}'’-]*(?: [\p{Latin}][\p{Latin}'’-]*){0,3})$"#,
        options: .regularExpression) != nil,
      name.range(
        of:
          #"我|你|她|不用查|别查|算了|取消|住址|办公室|医院|学校|酒店|餐厅|机场|车站|门口|家里|外面|那儿|这里|天气|预报|降雨|几度|现在|今天|明天|后天|下午|晚上|小时|早上|周|昨天|附近|当地|那边|哪里|会不会|是否|能否|一下|怎么样|并|再|顺便|且|以及|然后|如果|的话|帮|请|\b(here|there|home|office|hotel|hospital|school|airport|station|stop|cancel|never mind|find|write|draft|account|remind|what|who|where|how|me|my|us|then|and|nearby|week|next|hour|afternoon|tonight|today|tomorrow|yesterday|weather|forecast|please|also|in|for|at|is|it|going|will|be|can)\b"#,
        options: [.regularExpression, .caseInsensitive]) == nil
    else { return nil }
    return name
  }

  // The OS supplies localized exemplar cities offline. Other cities can be
  // named explicitly in a follow-up, without uploading an unclassified reply.
  private static let knownCities: Set<String> = {
    var names = Set<String>()
    for locale in ["en_US", "zh_CN"] {
      let formatter = DateFormatter()
      formatter.locale = Locale(identifier: locale)
      formatter.dateFormat = "VVV"
      let date = Date(timeIntervalSince1970: 0)
      for id in TimeZone.knownTimeZoneIdentifiers where id.contains("/") && !id.hasPrefix("Etc/") {
        formatter.timeZone = TimeZone(identifier: id)
        names.insert(formatter.string(from: date).lowercased())
      }
    }
    return names
  }()

  static func parseEligible(_ raw: String) -> Self? {
    let s = raw.lowercased().trimmingCharacters(
      in: .whitespacesAndNewlines.union(.punctuationCharacters))
    guard !s.isEmpty else { return nil }
    let zh = s.range(of: #"\p{Han}"#, options: .regularExpression) != nil
    let day: Day =
      s.contains("后天") || s.contains("day after tomorrow")
      ? .dayAfter
      : s.contains("明天") || s.contains("tomorrow")
        ? .tomorrow
        : s.contains("现在") || s.contains("right now") || s.contains("currently")
          || s.contains("current ") || s.hasPrefix("is it raining") ? .now : .today
    let weather =
      #"(?:天气(?:预报)?(?:怎么样|如何|怎样|好吗)?|会(?:不会)?下雨吗?|下不下雨|下雨(?:吗|么)?|气温(?:多少(?:度)?|怎么样)?|冷不冷|热不热|多少度|几度)"#
    let time = #"(?:今天|明天|后天|现在)"#
    let place = #"([\p{Han}\p{Latin}][\p{Han}\p{Latin} '’-]{0,47}?)"#
    let enPlace = #"([\p{Latin}][\p{Latin} '’-]{0,47}?)"#
    let enDay = #"(?:the day after tomorrow|day after tomorrow|tomorrow|today|right now|currently)"#
    let enWeather = #"(?:weather(?: forecast)?|forecast|temperature)"#
    let enStart =
      #"(?:what(?:'s| is)(?: the)? |how(?:'s| is)(?: the)? |(?:check |tell me )(?:the )?|the )?"#
    let patterns: [String]
    if zh {
      let prefix = #"^(?:请(?:问)?|帮我|给我)?(?:查(?:一?下|查)?|看看|看一下)?"#
      patterns = [
        prefix + "(?:" + time + ")?" + place + "(?:" + time + ")?的?" + weather + "$",
        prefix + "(?:" + time + ")?的?" + weather + "()$",
      ]
    } else {
      patterns = [
        "^" + enStart + "(?:current )?" + enWeather + "(?: like)?(?: " + enDay + ")? (?:in|for|at) "
          + enPlace + "(?: " + enDay + ")?$",
        "^is it raining in " + enPlace + "(?: right now)?$",
        "^will it rain(?: " + enDay + ")? in " + enPlace + "(?: " + enDay + ")?$",
        "^" + enStart + "(?:current )?" + enWeather + "(?: like)?(?: " + enDay + ")?()$",
        "^will it rain(?: " + enDay + ")?()$",
      ]
    }
    for pattern in patterns {
      if let value = capture(pattern, in: s) {
        if value.isEmpty { return Self(city: nil, day: day, chinese: zh) }
        if let city = cityName(value) {
          return Self(city: knownCities.contains(city.lowercased()) ? city : nil, day: day, chinese: zh)
        }
      }
    }
    return nil
  }

  func followingCity(_ text: String) -> Self? {
    guard city == nil else { return nil }
    let reply = text.trimmingCharacters(in: .whitespacesAndNewlines)
    let explicit = Self.capture(#"^(?:城市是|城市名是|the city is\s+)(.+)$"#, in: reply)
    let name = explicit ?? reply.replacingOccurrences(
      of: #"^(?:我在|我说的是|in )"#, with: "", options: [.regularExpression, .caseInsensitive])
    guard let city = Self.cityName(name) else { return nil }
    guard explicit != nil || Self.knownCities.contains(city.lowercased()) else { return self }
    return Self(city: city, day: day, chinese: chinese)
  }
}

enum LiveVoiceWeather {
  enum Failure: Error { case noForecast }
  struct Place: Decodable {
    let name: String
    let latitude, longitude: Double
    let country: String?
    let population: Int?
  }
  private struct Places: Decodable { let results: [Place]? }
  private struct Forecast: Decodable {
    struct Daily: Decodable {
      let time: [String]
      let temperature_2m_max, temperature_2m_min: [Double?]
      let precipitation_probability_max: [Int?]
      let weather_code: [Int?]
    }
    struct Current: Decodable {
      let time: String
      let temperature_2m: Double?
      let precipitation: Double?
      let weather_code: Int?
    }
    let timezone: String
    let daily: Daily
    let current: Current?
  }

  static func condition(_ code: Int?, chinese: Bool) throws -> String {
    let words: (String, String)
    switch code {
    case 0: words = ("晴", "clear")
    case 1, 2: words = ("晴到多云", "mainly clear to partly cloudy")
    case 3: words = ("阴", "overcast")
    case 45, 48: words = ("有雾", "fog")
    case 51, 53, 55: words = ("毛毛雨", "drizzle")
    case 56, 57, 66, 67: words = ("冻雨", "freezing precipitation")
    case 61, 63, 65: words = ("有雨", "rain")
    case 71, 73, 75, 77: words = ("有雪", "snow")
    case 80, 81, 82: words = ("阵雨", "rain showers")
    case 85, 86: words = ("阵雪", "snow showers")
    case 95, 96, 99: words = ("雷暴", "thunderstorms")
    default: throw Failure.noForecast
    }
    return chinese ? words.0 : words.1
  }

  // Origins and API routes of the public service, kept apart from the forecast and permission logic.
  private enum Endpoint {
    case geocoding, forecast

    func url(query: [URLQueryItem]) throws -> URL {
      var components = URLComponents()
      components.scheme = "https"
      switch self {
      case .geocoding:
        components.host = "geocoding-api.open-meteo.com"
        components.path = "/v1/search"
      case .forecast:
        components.host = "api.open-meteo.com"
        components.path = "/v1/forecast"
      }
      components.queryItems = query
      guard let url = components.url else { throw Failure.noForecast }
      return url
    }
  }

  typealias Fetch = (URL) async throws -> Data

  static func download(_ url: URL) async throws -> Data {
    var request = URLRequest(
      url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 4)
    request.httpShouldHandleCookies = false
    let (data, response) = try await URLSession.shared.data(for: request)
    guard (response as? HTTPURLResponse)?.statusCode == 200, data.count <= 128_000 else {
      throw Failure.noForecast
    }
    return data
  }

  static func report(
    _ query: LiveVoiceWeatherQuery, fetch: Fetch = download, now: Date = Date(),
    allowed: @MainActor () -> Bool = { true }
  ) async throws -> String {
    guard let city = query.city else { throw Failure.noForecast }
    let geo = try Endpoint.geocoding.url(query: [
      .init(name: "name", value: city), .init(name: "count", value: "5"),
      .init(name: "language", value: query.chinese ? "zh" : "en"),
    ])
    try Task.checkCancellation()
    guard await allowed() else { throw Failure.noForecast }
    let places = try JSONDecoder().decode(Places.self, from: try await fetch(geo)).results ?? []
    let matches = places.filter {
      $0.name.compare(city, options: [.caseInsensitive, .diacriticInsensitive]) == .orderedSame
    }
    .sorted { ($0.population ?? 0) > ($1.population ?? 0) }
    guard let place = matches.first, (-90...90).contains(place.latitude),
      (-180...180).contains(place.longitude),
      matches.count == 1
        || Double(place.population ?? 0) > 10 * Double(max(1, matches[1].population ?? 0))
    else { throw Failure.noForecast }
    try Task.checkCancellation()
    let forecastURL = try Endpoint.forecast.url(query: [
      .init(name: "latitude", value: String(place.latitude)),
      .init(name: "longitude", value: String(place.longitude)),
      .init(name: "timezone", value: "auto"), .init(name: "forecast_days", value: "3"),
      .init(
        name: "daily",
        value: "temperature_2m_min,temperature_2m_max,precipitation_probability_max,weather_code"),
      .init(name: "current", value: "temperature_2m,precipitation,weather_code"),
    ])
    guard await allowed() else { throw Failure.noForecast }
    let forecast = try JSONDecoder().decode(Forecast.self, from: try await fetch(forecastURL))
    try Task.checkCancellation()
    guard let zone = TimeZone(identifier: forecast.timezone) else { throw Failure.noForecast }
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = zone
    let fmt = DateFormatter()
    fmt.locale = Locale(identifier: "en_US_POSIX")
    fmt.timeZone = zone
    fmt.dateFormat = "yyyy-MM-dd"
    let offset = query.day == .dayAfter ? 2 : query.day == .tomorrow ? 1 : 0
    guard let target = calendar.date(byAdding: .day, value: offset, to: now) else {
      throw Failure.noForecast
    }
    let date = fmt.string(from: target)
    let location = [place.name, place.country].compactMap { $0 }.joined(
      separator: query.chinese ? "，" : ", ")
    if query.day == .now {
      fmt.dateFormat = "yyyy-MM-dd'T'HH:mm"
      guard let current = forecast.current, let at = fmt.date(from: current.time),
        abs(at.timeIntervalSince(now)) < 3600,
        let temp = current.temperature_2m, let rain = current.precipitation,
        (-100...70).contains(temp), (0...1000).contains(rain)
      else { throw Failure.noForecast }
      let sky = try condition(current.weather_code, chinese: query.chinese)
      return query.chinese
        ? "\(location)，\(sky)，当前气温 \(Int(temp.rounded())) 摄氏度，当前时段降水量 \(rain) 毫米。来源：Open-Meteo。"
        : "\(location): currently \(sky), \(Int(temp.rounded())) degrees Celsius, with \(rain) millimetres of precipitation this interval. Source: Open-Meteo."
    }
    let d = forecast.daily
    guard let i = d.time.firstIndex(of: date), d.temperature_2m_min.indices.contains(i),
      d.temperature_2m_max.indices.contains(i),
      d.precipitation_probability_max.indices.contains(i), let low = d.temperature_2m_min[i],
      let high = d.temperature_2m_max[i],
      let rain = d.precipitation_probability_max[i], (0...100).contains(rain),
      (-100...70).contains(low), (-100...70).contains(high), low <= high,
      d.weather_code.indices.contains(i)
    else { throw Failure.noForecast }
    let sky = try condition(d.weather_code[i], chinese: query.chinese)
    return query.chinese
      ? "\(location)，\(date) \(sky)，预计最低 \(Int(low.rounded()))、最高 \(Int(high.rounded())) 摄氏度，当天最高降水概率 \(rain)%。来源：Open-Meteo。"
      : "\(location), \(date): \(sky), a low of \(Int(low.rounded())) and a high of \(Int(high.rounded())) degrees Celsius, with a peak precipitation probability of \(rain)%. Source: Open-Meteo."
  }
}
