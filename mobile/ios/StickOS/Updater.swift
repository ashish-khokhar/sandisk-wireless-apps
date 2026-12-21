import Foundation
import CryptoKit

/// Keeps the built-in web code current from dist/catalog.json in the GitHub repo (same scheme as Updater.java):
/// HTTPS only, SHA-256 checked, unpacked into a private "overlay" folder that the local server reads first.
final class Updater {
    static let catalog = URL(string: "https://raw.githubusercontent.com/ashish-khokhar/sandisk-wireless-apps/main/dist/catalog.json")!
    static let mirror = URL(string: "https://cdn.jsdelivr.net/gh/ashish-khokhar/sandisk-wireless-apps@main/dist/catalog.json")!

    let overlay: URL
    let shippedRoot: URL
    private var trusted = Set<String>()
    private let lock = NSLock()

    init() {
        let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        overlay = support.appendingPathComponent("overlay", isDirectory: true)
        shippedRoot = Bundle.main.resourceURL!.appendingPathComponent("www", isDirectory: true)
        try? FileManager.default.createDirectory(at: overlay, withIntermediateDirectories: true)
        prune()
        refreshTrusted()
    }

    var appVersion: String { Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "?" }
    func isTrusted(_ id: String) -> Bool { lock.lock(); defer { lock.unlock() }; return trusted.contains(id) }

    private func json(_ url: URL) -> [String: Any] {
        guard let d = try? Data(contentsOf: url), let o = try? JSONSerialization.jsonObject(with: d) as? [String: Any] else { return [:] }
        return o
    }
    private var shipped: [String: Any] { json(shippedRoot.appendingPathComponent("_app/bundle.json")) }
    private var versionsURL: URL { overlay.appendingPathComponent("versions.json") }
    private var versions: [String: Any] { json(versionsURL) }
    private func save(_ v: [String: Any]) throws { try JSONSerialization.data(withJSONObject: v).write(to: versionsURL, options: .atomic) }

    /// {version, core, apps:[...]}: newest of what shipped and what was downloaded.
    func effective() -> [String: Any] {
        let ship = shipped, v = versions
        var core = ship["core"] as? String ?? "0.0.0"
        if let vc = v["core"] as? String, Self.cmp(vc, core) > 0 { core = vc }
        var apps: [String: [String: Any]] = [:]
        for a in ship["apps"] as? [[String: Any]] ?? [] { if let id = a["id"] as? String { apps[id] = a } }
        for (id, m) in v["apps"] as? [String: [String: Any]] ?? [:] {
            if let s = apps[id], Self.cmp(m["version"] as? String, s["version"] as? String) <= 0 { continue }
            apps[id] = m
        }
        return ["version": appVersion, "core": core, "apps": Array(apps.values)]
    }

    private func refreshTrusted() {
        let ids = (effective()["apps"] as? [[String: Any]] ?? []).compactMap { $0["id"] as? String }
        lock.lock(); trusted = Set(ids); lock.unlock()
    }

    /// Drops downloaded copies that a newer app version has caught up with.
    private func prune() {
        var v = versions; let ship = shipped; var changed = false
        let fm = FileManager.default
        if let vc = v["core"] as? String, Self.cmp(vc, ship["core"] as? String) <= 0 {
            let core = overlay.appendingPathComponent("myconnect/stickos")
            for k in (try? fm.contentsOfDirectory(atPath: core.path)) ?? [] where k != "apps" { try? fm.removeItem(at: core.appendingPathComponent(k)) }
            v["core"] = nil; changed = true
        }
        var va = v["apps"] as? [String: [String: Any]] ?? [:]
        for s in ship["apps"] as? [[String: Any]] ?? [] {
            guard let id = s["id"] as? String, let m = va[id] else { continue }
            if Self.cmp(m["version"] as? String, s["version"] as? String) <= 0 {
                try? fm.removeItem(at: overlay.appendingPathComponent("myconnect/stickos/apps/\(id)"))
                va[id] = nil; changed = true
            }
        }
        v["apps"] = va
        if changed { try? save(v) }
    }

    // MARK: - network

    private func get(_ url: URL) async throws -> Data {
        var c = URLComponents(url: url, resolvingAgainstBaseURL: false)!
        c.queryItems = [URLQueryItem(name: "t", value: String(Int(Date().timeIntervalSince1970)))]
        var q = URLRequest(url: c.url!, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 30)
        q.setValue("StickOS-iOS/\(appVersion)", forHTTPHeaderField: "User-Agent")
        let (d, r) = try await URLSession.shared.data(for: q)
        guard (r as? HTTPURLResponse)?.statusCode == 200 else { throw Self.err("HTTP \((r as? HTTPURLResponse)?.statusCode ?? 0) from \(url.host ?? "")") }
        return d
    }

    private func fetchCatalog() async throws -> ([String: Any], URL) {
        for u in [Self.catalog, Self.mirror] {
            if let d = try? await get(u), let o = try? JSONSerialization.jsonObject(with: d) as? [String: Any] { return (o, u) }
        }
        throw Self.err("couldn't reach the catalog (no internet?)")
    }

    func check() async -> String {
        var out: [String: Any] = [:]
        do {
            let (cat, _) = try await fetchCatalog()
            let eff = effective()
            if let core = cat["core"] as? [String: Any], let av = core["version"] as? String {
                out["core"] = ["installed": eff["core"] ?? "", "available": av, "update": Self.cmp(av, eff["core"] as? String) > 0]
            }
            let have = eff["apps"] as? [[String: Any]] ?? []
            out["apps"] = (cat["apps"] as? [[String: Any]] ?? []).map { a -> [String: Any] in
                let id = a["id"] as? String ?? "", av = a["version"] as? String ?? ""
                let inst = have.first { ($0["id"] as? String) == id }?["version"] as? String
                return ["id": id, "name": a["name"] ?? id, "available": av, "installed": inst.map { $0 as Any } ?? NSNull(), "isNew": inst == nil, "update": inst != nil && Self.cmp(av, inst) > 0]
            }
        } catch {
            out["error"] = "Couldn't check for updates: \(error.localizedDescription)"
        }
        let d = (try? JSONSerialization.data(withJSONObject: out)) ?? Data("{}".utf8)
        return String(decoding: d, as: UTF8.self)
    }

    func install(_ which: String, progress: (String) -> Void) async throws {
        let (cat, catURL) = try await fetchCatalog()
        let base = catURL.deletingLastPathComponent()
        let eff = effective()
        var v = versions
        var va = v["apps"] as? [String: [String: Any]] ?? [:]
        var done = 0
        let have = eff["apps"] as? [[String: Any]] ?? []
        for a in cat["apps"] as? [[String: Any]] ?? [] {
            guard let id = a["id"] as? String, let ver = a["version"] as? String, let file = a["file"] as? String, let sum = a["sha256"] as? String else { continue }
            let inst = have.first { ($0["id"] as? String) == id }?["version"] as? String
            guard which == id || (which == "all" && inst != nil && Self.cmp(ver, inst) > 0) else { continue }
            guard id.range(of: "^[a-z0-9][a-z0-9-]{1,31}$", options: .regularExpression) != nil else { throw Self.err("bad app id \(id)") }
            progress("Downloading \(a["name"] as? String ?? id) \(ver)\u{2026}")
            let zip = try await download(base.appendingPathComponent(file), sum)
            let tmp = overlay.appendingPathComponent("tmp-\(id)")
            try? FileManager.default.removeItem(at: tmp)
            try Zip.extract(zip, to: tmp)
            let m = json(tmp.appendingPathComponent("manifest.json"))
            guard (m["id"] as? String) == id else { try? FileManager.default.removeItem(at: tmp); throw Self.err("package is not \(id)") }
            let dest = overlay.appendingPathComponent("myconnect/stickos/apps/\(id)")
            try FileManager.default.createDirectory(at: dest.deletingLastPathComponent(), withIntermediateDirectories: true)
            try? FileManager.default.removeItem(at: dest)
            try FileManager.default.moveItem(at: tmp, to: dest)
            va[id] = ["id": id, "name": m["name"] ?? id, "version": m["version"] ?? ver, "entry": m["entry"] ?? "index.html", "icon": m["icon"] ?? "", "description": m["description"] ?? ""]
            done += 1
        }
        if let core = cat["core"] as? [String: Any], let ver = core["version"] as? String, let file = core["file"] as? String, let sum = core["sha256"] as? String,
           which == "core" || (which == "all" && Self.cmp(ver, eff["core"] as? String) > 0) {
            progress("Downloading StickOS \(ver)\u{2026}")
            let zip = try await download(base.appendingPathComponent(file), sum)
            let tmp = overlay.appendingPathComponent("tmp-core")
            try? FileManager.default.removeItem(at: tmp)
            try Zip.extract(zip, to: tmp, prefix: "stickos/")
            guard FileManager.default.fileExists(atPath: tmp.appendingPathComponent("launcher.html").path) else { throw Self.err("that isn't a StickOS core package") }
            let dest = overlay.appendingPathComponent("myconnect/stickos")
            try FileManager.default.createDirectory(at: dest, withIntermediateDirectories: true)
            for k in try FileManager.default.contentsOfDirectory(atPath: tmp.path) where k != "apps" {
                try? FileManager.default.removeItem(at: dest.appendingPathComponent(k))
                try FileManager.default.moveItem(at: tmp.appendingPathComponent(k), to: dest.appendingPathComponent(k))
            }
            try? FileManager.default.removeItem(at: tmp)
            v["core"] = ver
            done += 1
        }
        v["apps"] = va
        try save(v)
        refreshTrusted()
        progress(done == 0 ? "Nothing to update." : "Updated \(done) item(s).")
    }

    private func download(_ url: URL, _ sha256: String) async throws -> Data {
        let d = try await get(url)
        let got = SHA256.hash(data: d).map { String(format: "%02x", $0) }.joined()
        guard got.caseInsensitiveCompare(sha256) == .orderedSame else { throw Self.err("\(url.lastPathComponent) failed its checksum check; not installed") }
        return d
    }

    static func cmp(_ a: String?, _ b: String?) -> Int {
        let x = (a ?? "0").split(whereSeparator: { $0 == "." || $0 == "-" }).map { Int($0.prefix { $0.isNumber }) ?? 0 }
        let y = (b ?? "0").split(whereSeparator: { $0 == "." || $0 == "-" }).map { Int($0.prefix { $0.isNumber }) ?? 0 }
        for i in 0..<3 {
            let p = i < x.count ? x[i] : 0, q = i < y.count ? y[i] : 0
            if p != q { return p < q ? -1 : 1 }
        }
        return 0
    }

    private static func err(_ s: String) -> NSError { NSError(domain: "Updater", code: 1, userInfo: [NSLocalizedDescriptionKey: s]) }
}
