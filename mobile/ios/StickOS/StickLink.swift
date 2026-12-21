import Foundation
import Network
import NetworkExtension

/// Finds the stick and keeps a route to it (iOS side of StickLink.java):
///  1. already on the stick's own Wi-Fi (172.25.63.1 answers as our stick)?
///  2. on the home network: last known address, Bonjour (_airstash._tcp), then a scan of the /24
///  3. otherwise join the stick's Wi-Fi with NEHotspotConfiguration: iOS asks "Join <name>?" once, and the
///     configuration is dropped again when the app leaves the screen (joinOnce), so the phone goes back to normal.
@MainActor
final class StickLink {
    static let gateway = "172.25.63.1"
    var onState: (String) -> Void = { _ in }

    private let server: StickServer
    private let d = UserDefaults.standard
    private var gen = 0
    private(set) var phase = "idle"
    private var via: String?, host: String?, message: String?
    private var info: StickInfo?
    private var steps: [[String: String]] = []
    private var monitor: NWPathMonitor?
    private var lastFailCheck = Date.distantPast

    init(server: StickServer) {
        self.server = server
        let m = NWPathMonitor(requiredInterfaceType: .wifi)
        m.pathUpdateHandler = { [weak self] _ in Task { @MainActor in self?.verifySoon(reason: "The phone changed Wi-Fi networks.") } }
        m.start(queue: DispatchQueue(label: "stickos.path"))
        monitor = m
        applyCredentials()
    }

    var isConnected: Bool { phase == "connected" }
    var allowThirdParty: Bool { d.bool(forKey: "stick.allowThird") }
    func setAllowThirdParty(_ b: Bool) { d.set(b, forKey: "stick.allowThird"); emit() }

    func setup(ssid: String, password: String) {
        d.set(true, forKey: "stick.setup")
        d.set(ssid.trimmingCharacters(in: .whitespaces).isEmpty ? nil : ssid, forKey: "stick.ssid")
        Keychain.set("wifi", password)
        search(autoJoin: true)
    }

    func saveWifi(ssid: String, password: String, changePassword: Bool) {
        d.set(ssid.trimmingCharacters(in: .whitespaces).isEmpty ? nil : ssid, forKey: "stick.ssid")
        if changePassword { Keychain.set("wifi", password) }
        emit()
    }

    func setPassword(_ pw: String) { Keychain.set("wifi", pw); applyCredentials(); emit() }

    // The stick's web login (HTTP Digest), asked for when it is reached through the home network. Until one is saved
    // we try the stick's Wi-Fi password with user "owner", which is what the old SanDisk app set up.
    private var webUser: String { Keychain.get("webUser") ?? "owner" }
    private var webPass: String? { Keychain.get("webPass") ?? Keychain.get("wifi") }
    private func applyCredentials() { server.credentials = webPass.map { (webUser, $0) } }
    func saveWebLogin(user: String, password: String) {
        Keychain.set("webUser", user.trimmingCharacters(in: .whitespaces).isEmpty ? nil : user)
        Keychain.set("webPass", password)
        applyCredentials()
        search(autoJoin: true)
    }
    func loginRequired(_ realm: String) {
        guard isConnected else { return }
        message = "The stick asked for its web login. Enter the user name and password set in Stick Manager \u{2192} Device \u{2192} Web login."
        setPhase("needsLogin")
    }

    func forget() {
        gen += 1
        if let s = d.string(forKey: "stick.ssid") { NEHotspotConfigurationManager.shared.removeConfiguration(forSSID: s) }
        for k in ["stick.setup", "stick.mac", "stick.ssid", "stick.homeIp", "stick.allowThird"] { d.removeObject(forKey: k) }
        Keychain.clear()
        server.credentials = nil
        server.upstream = nil
        info = nil; via = nil; host = nil; message = nil
        setPhase("idle")
    }

    func cancel() {
        gen += 1
        message = "Cancelled."
        if !isConnected { setPhase("notFound") }
    }

    func search(autoJoin: Bool) {
        guard d.bool(forKey: "stick.setup") else { setPhase("idle"); return }
        gen += 1
        let g = gen
        Task { await doSearch(g, autoJoin) }
    }

    func join(password: String?) {
        gen += 1
        let g = gen
        Task { await doJoin(g, (password ?? "").isEmpty ? nil : password) }
    }

    // MARK: - search

    private func doSearch(_ g: Int, _ autoJoin: Bool) async {
        steps = []; message = nil
        setPhase("searching")
        let mac = d.string(forKey: "stick.mac")

        step("Checking the stick's own Wi-Fi")
        if let i = await StickProbe.probe(Self.gateway, user: webUser, password: webPass), matches(i, mac) { mark("done"); connected(g, Self.gateway, "stick", i); return }
        mark("fail")
        guard g == gen else { return }

        if let last = d.string(forKey: "stick.homeIp") {
            step("Trying its last home address \(last)")
            if let i = await StickProbe.probe(last, user: webUser, password: webPass), matches(i, mac) { mark("done"); connected(g, last, "home", i); return }
            mark("fail")
        }
        guard g == gen else { return }
        step("Looking for it on your home Wi-Fi")
        for h in await Bonjour.find(timeout: 4) {
            guard g == gen else { return }
            if let i = await StickProbe.probe(h, user: webUser, password: webPass), matches(i, mac) { mark("done"); connected(g, h, "home", i); return }
        }
        mark("fail")
        if let own = Self.wifiAddress() {
            step("Checking every address on \(own.split(separator: ".").prefix(3).joined(separator: ".")).x")
            if let i = await StickProbe.scanSubnet(ownIp: own, user: webUser, password: webPass, accept: { [ssid = d.string(forKey: "stick.ssid")] x in StickLink.match(x, mac, ssid) }) { guard g == gen else { return }; mark("done"); connected(g, i.host, "home", i); return }
            mark("fail")
        }
        guard g == gen else { return }
        if autoJoin { await doJoin(g, nil) } else { message = "Your stick isn't on this network."; setPhase("notFound") }
    }

    private func doJoin(_ g: Int, _ pwOverride: String?) async {
        guard g == gen else { return }
        guard let ssid = d.string(forKey: "stick.ssid"), !ssid.isEmpty else {
            message = "Enter the stick's Wi-Fi name. An iPhone can only join a network by its name."
            setPhase("notFound"); return
        }
        let pw = pwOverride ?? Keychain.get("wifi")
        step("Joining \u{201C}\(ssid)\u{201D}")
        setPhase("joining")
        let conf: NEHotspotConfiguration
        if let pw = pw, !pw.isEmpty { conf = NEHotspotConfiguration(ssid: ssid, passphrase: pw, isWEP: false) } else { conf = NEHotspotConfiguration(ssid: ssid) }
        conf.joinOnce = true
        do {
            try await NEHotspotConfigurationManager.shared.apply(conf)
        } catch let e as NSError where e.domain == NEHotspotConfigurationErrorDomain && e.code == NEHotspotConfigurationError.alreadyAssociated.rawValue {
            // already on it: fine
        } catch {
            guard g == gen else { return }
            mark("fail")
            message = "Couldn't join \u{201C}\(ssid)\u{201D}: \(error.localizedDescription)"
            setPhase("notFound"); return
        }
        for _ in 0..<10 {
            guard g == gen else { return }
            if let i = await StickProbe.probe(Self.gateway, user: webUser, password: webPass) {
                if let p = pwOverride { Keychain.set("wifi", p) }
                mark("done"); connected(g, Self.gateway, "stick", i); return
            }
            try? await Task.sleep(nanoseconds: 1_000_000_000)
        }
        guard g == gen else { return }
        mark("fail")
        message = "Joined \u{201C}\(ssid)\u{201D}, but no stick answered on it."
        setPhase("notFound")
    }

    private func connected(_ g: Int, _ h: String, _ how: String, _ i: StickInfo) {
        guard g == gen else { return }
        via = how; host = h; info = i; message = nil
        server.upstream = h
        d.set(true, forKey: "stick.setup")
        if let m = i.mac { d.set(m, forKey: "stick.mac") }
        if let s = i.ssid, !i.needsLogin { d.set(s, forKey: "stick.ssid") }   // learn its Wi-Fi name for next time
        if how == "home" { d.set(h, forKey: "stick.homeIp") } else if let hi = i.homeIp { d.set(hi, forKey: "stick.homeIp") }
        if i.needsLogin {
            message = "Found your stick on the home network, but it asks for its web login. Enter the user name and password set in Stick Manager \u{2192} Device \u{2192} Web login."
            setPhase("needsLogin"); return
        }
        setPhase("connected")
    }

    private func lost(_ why: String) {
        guard isConnected else { return }
        server.upstream = nil
        message = why
        setPhase("lost")
        Task { try? await Task.sleep(nanoseconds: 1_500_000_000); if self.phase == "lost" { self.search(autoJoin: true) } }
    }

    /// A request to the stick failed, or the Wi-Fi changed: check before declaring it lost.
    func verifySoon(reason: String) {
        guard isConnected, Date().timeIntervalSince(lastFailCheck) > 5, let h = host else { return }
        lastFailCheck = Date()
        Task {
            for _ in 0..<3 { if await StickProbe.probe(h, user: webUser, password: webPass) != nil { return }; try? await Task.sleep(nanoseconds: 800_000_000) }
            self.lost(reason)
        }
    }

    /// Our stick? By MAC once known; a stick that only showed its login prompt is matched by its realm (its Wi-Fi name).
    private func matches(_ i: StickInfo, _ mac: String?) -> Bool { Self.match(i, mac, d.string(forKey: "stick.ssid")) }
    nonisolated private static func match(_ i: StickInfo, _ mac: String?, _ ssid: String?) -> Bool {
        if i.needsLogin { return ssid != nil && ssid == i.ssid }
        return mac == nil || mac!.caseInsensitiveCompare(i.mac ?? "") == .orderedSame
    }

    // MARK: - state for the web pages

    private func step(_ label: String) { steps.append(["label": label, "status": "on"]); emit() }
    private func mark(_ s: String) { if !steps.isEmpty { steps[steps.count - 1]["status"] = s }; emit() }
    private func setPhase(_ p: String) { phase = p; emit() }
    private func emit() { onState(stateJSON()) }

    func stateJSON() -> String {
        var o: [String: Any] = ["phase": phase, "allowThirdParty": allowThirdParty, "steps": steps, "platform": "ios"]
        o["via"] = Self.orNull(via); o["host"] = Self.orNull(host); o["message"] = Self.orNull(message)
        if let i = info, let data = try? JSONEncoder().encode(i), let obj = try? JSONSerialization.jsonObject(with: data) { o["stick"] = obj } else { o["stick"] = NSNull() }
        if d.bool(forKey: "stick.setup") {
            o["saved"] = ["mac": Self.orNull(d.string(forKey: "stick.mac")), "ssid": Self.orNull(d.string(forKey: "stick.ssid")),
                          "homeIp": Self.orNull(d.string(forKey: "stick.homeIp")), "hasPassword": Keychain.get("wifi") != nil,
                          "webUser": webUser, "hasWebPassword": Keychain.get("webPass") != nil] as [String: Any]
        } else { o["saved"] = NSNull() }
        o["needSsid"] = (d.string(forKey: "stick.ssid") ?? "").isEmpty
        let data = (try? JSONSerialization.data(withJSONObject: o)) ?? Data("{}".utf8)
        return String(decoding: data, as: UTF8.self)
    }

    private static func orNull(_ s: String?) -> Any { s.map { $0 as Any } ?? NSNull() }

    /// The phone's IPv4 address on Wi-Fi (en0).
    static func wifiAddress() -> String? {
        var ifaddr: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&ifaddr) == 0, let first = ifaddr else { return nil }
        defer { freeifaddrs(ifaddr) }
        for p in sequence(first: first, next: { $0.pointee.ifa_next }) {
            let a = p.pointee
            guard let sa = a.ifa_addr, sa.pointee.sa_family == UInt8(AF_INET), String(cString: a.ifa_name) == "en0" else { continue }
            var buf = [CChar](repeating: 0, count: Int(NI_MAXHOST))
            if getnameinfo(sa, socklen_t(sa.pointee.sa_len), &buf, socklen_t(buf.count), nil, 0, NI_NUMERICHOST) == 0 { return String(cString: buf) }
        }
        return nil
    }
}
