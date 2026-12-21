import Foundation

/// "Are you a SanDisk Connect stick?" Reads /settings.xml from an address. Same checks as StickProbe.java.
struct StickInfo: Codable {
    var host: String
    var mac: String?
    var ssid: String?
    var model: String?
    var firmware: String?
    var homeIp: String?
    var homeStatus: String?
    var homeEnabled: Bool
    var security: String?
}

enum StickProbe {
    static let session: URLSession = {
        let c = URLSessionConfiguration.ephemeral
        c.timeoutIntervalForRequest = 3
        c.urlCache = nil
        c.allowsCellularAccess = false
        return URLSession(configuration: c)
    }()

    static func probe(_ host: String, timeout: TimeInterval = 2) async -> StickInfo? {
        guard let url = URL(string: "http://\(host)/settings.xml") else { return nil }
        var q = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeout)
        q.setValue("close", forHTTPHeaderField: "Connection")
        guard let (data, resp) = try? await session.data(for: q), (resp as? HTTPURLResponse)?.statusCode == 200, data.count < 256 * 1024 else { return nil }
        return parse(String(decoding: data, as: UTF8.self), host: host)
    }

    static func parse(_ x: String, host: String) -> StickInfo? {
        guard x.contains("<ssid"), x.contains("<serial") || x.contains("<version") else { return nil }
        var i = StickInfo(host: host, mac: tag(x, "serial")?.uppercased(), ssid: tag(x, "ssid"), model: tag(x, "model"), firmware: tag(x, "version"),
                          homeIp: nil, homeStatus: nil, homeEnabled: false, security: tag(x, "security"))
        if let client = element(x, "client") {
            i.homeIp = nonEmpty(attr(client, "ip")) ?? nonEmpty(tag(client, "ip"))
            i.homeStatus = nonEmpty(attr(client, "status")) ?? nonEmpty(tag(client, "status"))
            if i.homeIp == "0.0.0.0" { i.homeIp = nil }
        }
        if let side = element(x, "sidelink") { i.homeEnabled = tag(side, "enabled") == "true" || attr(side, "enabled") == "true" }
        return i
    }

    /// Checks every address of the phone's /24 in parallel; returns the first stick (matching mac, if given).
    static func scanSubnet(ownIp: String, wantMac: String?) async -> StickInfo? {
        let p = ownIp.split(separator: ".")
        guard p.count == 4 else { return nil }
        let base = p.prefix(3).joined(separator: ".")
        let hosts = (1..<255).map { "\(base).\($0)" }.filter { $0 != ownIp }
        return await withTaskGroup(of: StickInfo?.self, returning: StickInfo?.self) { g in
            var next = 0
            while next < min(32, hosts.count) { let h = hosts[next]; g.addTask { await probe(h, timeout: 1) }; next += 1 }
            while let r = await g.next() {
                if let r = r, wantMac == nil || wantMac?.caseInsensitiveCompare(r.mac ?? "") == .orderedSame { g.cancelAll(); return r }
                if next < hosts.count { let h = hosts[next]; g.addTask { await probe(h, timeout: 1) }; next += 1 }
            }
            return nil
        }
    }

    static func tag(_ x: String, _ name: String) -> String? {
        firstMatch(x, "<\(name)(\\s[^>]*)?>([^<]*)</\(name)>", group: 2).map { unescape($0.trimmingCharacters(in: .whitespaces)) }
    }
    static func element(_ x: String, _ name: String) -> String? { firstMatch(x, "<\(name)(\\s[^>]*)?(/>|>([\\s\\S]*?)</\(name)>)", group: 0) }
    static func attr(_ el: String, _ name: String) -> String? { firstMatch(el, "^<[^>]*\\s\(name)=\"([^\"]*)\"", group: 1).map(unescape) }
    static func nonEmpty(_ s: String?) -> String? { (s?.isEmpty ?? true) ? nil : s }
    static func unescape(_ s: String) -> String {
        s.replacingOccurrences(of: "&lt;", with: "<").replacingOccurrences(of: "&gt;", with: ">").replacingOccurrences(of: "&quot;", with: "\"")
            .replacingOccurrences(of: "&apos;", with: "'").replacingOccurrences(of: "&amp;", with: "&")
    }
    private static func firstMatch(_ s: String, _ pattern: String, group: Int) -> String? {
        guard let re = try? NSRegularExpression(pattern: pattern), let m = re.firstMatch(in: s, range: NSRange(s.startIndex..., in: s)),
              let r = Range(m.range(at: group), in: s) else { return nil }
        return String(s[r])
    }
}
