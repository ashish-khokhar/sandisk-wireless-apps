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

    func setPassword(_ pw: String) { Keychain.set("wifi", pw); emit() }

    func forget() {
        gen += 1
        if let s = d.string(forKey: "stick.ssid") { NEHotspotConfigurationManager.shared.removeConfiguration(forSSID: s) }
        for k in ["stick.setup", "stick.mac", "stick.ssid", "stick.homeIp", "stick.allowThird"] { d.removeObject(forKey: k) }
        Keychain.clear()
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
        if let i = await StickProbe.probe(Self.gateway), matches(i, mac) { mark("done"); connected(g, Self.gateway, "stick", i); return }
        mark("fail")
        guard g == gen else { return }

        if let last = d.string(forKey: "stick.homeIp") {
            step("Trying its last home address \(last)")
            if let i = await StickProbe.probe(last), matches(i, mac) { mark("done"); connected(g, last, "home", i); return }
            mark("fail")
        }
        guard g == gen else { return }
        step("Looking for it on your home Wi-Fi")
        for h in await Bonjour.find(timeout: 4) {
            guard g == gen else { return }
            if let i = await StickProbe.probe(h), matches(i, mac) { mark("done"); connected(g, h, "home", i); return }
        }
        mark("fail")
        if let own = Self.wifiAddress() {
            step("Checking every address on \(own.split(separator: ".").prefix(3).joined(separator: ".")).x")
            if let i = await StickProbe.scanSubnet(ownIp: own, wantMac: mac) { guard g == gen else { return }; mark("done"); connected(g, i.host, "home", i); return }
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
            if let i = await StickProbe.probe(Self.gateway) {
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
        if let s = i.ssid { d.set(s, forKey: "stick.ssid") }   // learn its Wi-Fi name for next time
        if how == "home" { d.set(h, forKey: "stick.homeIp") } else if let hi = i.homeIp { d.set(hi, forKey: "stick.homeIp") }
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
            for _ in 0..<3 { if await StickProbe.probe(h) != nil { return }; try? await Task.sleep(nanoseconds: 800_000_000) }
            self.lost(reason)
        }
    }

    private func matches(_ i: StickInfo, _ mac: String?) -> Bool { mac == nil || mac!.caseInsensitiveCompare(i.mac ?? "") == .orderedSame }

    // MARK: - state for the web pages

    private func step(_ label: String) { steps.append(["label": label, "status": "on"]); emit() }
    private func mark(_ s: String) { if !steps.isEmpty { steps[steps.count - 1]["status"] = s }; emit() }
    private func setPhase(_ p: String) { phase = p; emit() }
    private func emit() { onState(stateJSON()) }

    func stateJSON() -> String {
        var o: [String: Any] = ["phase": phase, "allowThirdParty": allowThirdParty, "steps": steps, "platform": "ios"]
        o["via"] = via ?? NSNull(); o["host"] = host ?? NSNull(); o["message"] = message ?? NSNull()
        if let i = info, let data = try? JSONEncoder().encode(i), let obj = try? JSONSerialization.jsonObject(with: data) { o["stick"] = obj } else { o["stick"] = NSNull() }
        if d.bool(forKey: "stick.setup") {
            o["saved"] = ["mac": d.string(forKey: "stick.mac") ?? NSNull(), "ssid": d.string(forKey: "stick.ssid") ?? NSNull(),
                          "homeIp": d.string(forKey: "stick.homeIp") ?? NSNull(), "hasPassword": Keychain.get("wifi") != nil] as [String: Any]
        } else { o["saved"] = NSNull() }
        o["needSsid"] = (d.string(forKey: "stick.ssid") ?? "").isEmpty
        let data = (try? JSONSerialization.data(withJSONObject: o)) ?? Data("{}".utf8)
        return String(decoding: data, as: UTF8.self)
    }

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

/// Bonjour lookup of _airstash._tcp, the service the stick advertises on a home network.
enum Bonjour {
    static func find(timeout: TimeInterval) async -> [String] {
        await withCheckedContinuation { (cont: CheckedContinuation<[String], Never>) in
            let q = DispatchQueue(label: "stickos.bonjour")
            let browser = NWBrowser(for: .bonjour(type: "_airstash._tcp", domain: nil), using: .tcp)
            var endpoints: [NWEndpoint] = []
            browser.browseResultsChangedHandler = { results, _ in endpoints = results.map { $0.endpoint } }
            browser.start(queue: q)
            q.asyncAfter(deadline: .now() + timeout) {
                browser.cancel()
                var hosts: [String] = []
                let group = DispatchGroup()
                for ep in endpoints {
                    group.enter()
                    let c = NWConnection(to: ep, using: .tcp)
                    var finished = false
                    let finish = { if !finished { finished = true; c.cancel(); group.leave() } }
                    c.stateUpdateHandler = { st in
                        switch st {
                        case .ready:
                            if case .hostPort(let host, _)? = c.currentPath?.remoteEndpoint, case .ipv4(let a) = host { hosts.append("\(a)") }
                            finish()
                        case .failed, .cancelled: finish()
                        default: break
                        }
                    }
                    c.start(queue: q)
                    q.asyncAfter(deadline: .now() + 3) { finish() }
                }
                group.notify(queue: q) { cont.resume(returning: hosts) }
            }
        }
    }
}
