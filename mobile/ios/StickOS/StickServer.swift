import Foundation
import Network

/// The app's private web server on 127.0.0.1, same rules as the Android one (StickServer.java):
/// code (launcher, SDK, built-in apps) is always served from the app; data is forwarded to the stick.
/// Every request needs the secret cookie and our own Host header.
final class StickServer {
    static let cookieName = "stickos_t"

    var isTrustedApp: (String) -> Bool = { _ in false }
    var allowThirdParty: () -> Bool = { false }
    var onUpstreamFailed: (String) -> Void = { _ in }
    var onLoginRequired: (String) -> Void = { _ in }
    private var _credentials: (String, String)?
    /// The stick's web login (asked for through the home network).
    var credentials: (String, String)? {
        get { lock.lock(); defer { lock.unlock() }; return _credentials }
        set { lock.lock(); _credentials = newValue; lock.unlock() }
    }

    private let token: String
    private let roots: [URL]                // overlay (verified updates) first, then the app's own copy
    private let queue = DispatchQueue(label: "stickos.server", attributes: .concurrent)
    private var listener: NWListener?
    private let lock = NSLock()
    private var _upstream: String?
    private(set) var port: UInt16 = 0
    private let slots = DispatchSemaphore(value: 3)   // the stick falls over under bursts; few requests at a time

    init(token: String, roots: [URL]) { self.token = token; self.roots = roots }

    var origin: String { "http://127.0.0.1:\(port)" }
    var upstream: String? {
        get { lock.lock(); defer { lock.unlock() }; return _upstream }
        set { lock.lock(); _upstream = newValue; lock.unlock() }
    }

    /// Binds the first free port (a fixed port keeps the origin, and so saved web settings, stable).
    func start(ports: [UInt16]) throws {
        for p in ports {
            let params = NWParameters.tcp
            params.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: NWEndpoint.Port(rawValue: p)!)
            params.allowLocalEndpointReuse = true
            guard let l = try? NWListener(using: params) else { continue }
            let ready = DispatchSemaphore(value: 0)
            var ok = false
            l.stateUpdateHandler = { st in
                switch st {
                case .ready: ok = true; ready.signal()
                case .failed, .cancelled: ready.signal()
                default: break
                }
            }
            l.newConnectionHandler = { [weak self] c in self?.accept(c) }
            l.start(queue: queue)
            _ = ready.wait(timeout: .now() + 2)
            if ok { listener = l; port = p; return }
            l.cancel()
        }
        throw NSError(domain: "StickServer", code: 1, userInfo: [NSLocalizedDescriptionKey: "no free port"])
    }

    func stop() { listener?.cancel() }

    // MARK: - request reading

    private struct Request {
        var method = "", target = "", path = "", query: String? = nil
        var headers: [(String, String)] = []
        var body: Data? = nil
        var bodyFile: URL? = nil
        func header(_ n: String) -> String? { headers.first { $0.0.caseInsensitiveCompare(n) == .orderedSame }?.1 }
    }

    private func accept(_ c: NWConnection) {
        c.start(queue: queue)
        readHead(c, Data()) { [weak self] head, rest in
            guard let self = self, let head = head, var req = Self.parse(head) else { c.cancel(); return }
            self.readBody(c, req, rest) { body, file in
                req.body = body; req.bodyFile = file
                self.handle(req, c)
            }
        }
    }

    private func readHead(_ c: NWConnection, _ buf: Data, _ done: @escaping (Data?, Data) -> Void) {
        c.receive(minimumIncompleteLength: 1, maximumLength: 65536) { data, _, complete, err in
            var b = buf
            if let d = data { b.append(d) }
            if let r = b.range(of: Data("\r\n\r\n".utf8)) {
                done(b.subdata(in: 0..<r.upperBound), b.subdata(in: r.upperBound..<b.count)); return
            }
            if complete || err != nil || b.count > 65536 { done(nil, Data()); return }
            self.readHead(c, b, done)
        }
    }

    /// Reads the request body. Bodies over 4 MB (photo and video uploads) go to a temp file instead of memory.
    private func readBody(_ c: NWConnection, _ r: Request, _ rest: Data, _ done: @escaping (Data?, URL?) -> Void) {
        if let te = r.header("Transfer-Encoding"), te.lowercased().contains("chunked") {
            readAllChunked(c, rest) { done($0, nil) }
            return
        }
        guard let lenS = r.header("Content-Length"), let len = Int(lenS.trimmingCharacters(in: .whitespaces)), len > 0 else { done(nil, nil); return }
        if len <= 4 * 1024 * 1024 {
            readExact(c, rest, len) { done($0, nil) }
            return
        }
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("upload-\(UUID().uuidString)")
        FileManager.default.createFile(atPath: url.path, contents: nil)
        guard let fh = try? FileHandle(forWritingTo: url) else { done(nil, nil); return }
        fh.write(rest.prefix(len))
        var left = len - min(len, rest.count)
        func pump() {
            if left == 0 { try? fh.close(); done(nil, url); return }
            c.receive(minimumIncompleteLength: 1, maximumLength: min(left, 1 << 20)) { data, _, complete, err in
                if let d = data, !d.isEmpty { fh.write(d); left -= d.count }
                if (complete || err != nil) && left > 0 { try? fh.close(); done(nil, nil); return }
                pump()
            }
        }
        pump()
    }

    private func readExact(_ c: NWConnection, _ have: Data, _ n: Int, _ done: @escaping (Data?) -> Void) {
        if have.count >= n { done(have.prefix(n)); return }
        c.receive(minimumIncompleteLength: 1, maximumLength: n - have.count) { data, _, complete, err in
            var b = have; if let d = data { b.append(d) }
            if b.count >= n { done(b.prefix(n)); return }
            if complete || err != nil { done(nil); return }
            self.readExact(c, b, n, done)
        }
    }

    private func readAllChunked(_ c: NWConnection, _ have: Data, _ done: @escaping (Data?) -> Void) {
        if let body = Self.dechunk(have) { done(body); return }
        c.receive(minimumIncompleteLength: 1, maximumLength: 1 << 20) { data, _, complete, err in
            var b = have; if let d = data { b.append(d) }
            if complete || err != nil { done(Self.dechunk(b)); return }
            self.readAllChunked(c, b, done)
        }
    }

    /// Decodes a complete chunked body, or nil if more bytes are needed.
    static func dechunk(_ b: Data) -> Data? {
        var out = Data(); var p = b.startIndex
        while true {
            guard let eol = b.range(of: Data("\r\n".utf8), in: p..<b.endIndex) else { return nil }
            let sizeLine = String(decoding: b[p..<eol.lowerBound], as: UTF8.self).split(separator: ";").first.map(String.init) ?? ""
            guard let size = Int(sizeLine.trimmingCharacters(in: .whitespaces), radix: 16) else { return nil }
            let start = eol.upperBound
            if size == 0 { return out }
            guard b.distance(from: start, to: b.endIndex) >= size + 2 else { return nil }
            let end = b.index(start, offsetBy: size)
            out.append(b[start..<end])
            p = b.index(end, offsetBy: 2)
        }
    }

    private static func parse(_ head: Data) -> Request? {
        let text = String(decoding: head, as: UTF8.self)
        let lines = text.components(separatedBy: "\r\n")
        let first = lines[0].split(separator: " ")
        guard first.count >= 3 else { return nil }
        var r = Request()
        r.method = first[0].uppercased(); r.target = String(first[1])
        if let q = r.target.firstIndex(of: "?") { r.path = String(r.target[..<q]); r.query = String(r.target[r.target.index(after: q)...]) } else { r.path = r.target }
        guard r.path.hasPrefix("/") else { return nil }
        for l in lines.dropFirst() where !l.isEmpty {
            if let c = l.firstIndex(of: ":") { r.headers.append((String(l[..<c]).trimmingCharacters(in: .whitespaces), String(l[l.index(after: c)...]).trimmingCharacters(in: .whitespaces))) }
        }
        return r
    }

    // MARK: - routing

    enum Kind { case bundle, upstream, forbidden, redirectHome }

    /// Where a path is served from. Same table as StickServer.java.
    func classify(_ method: String, _ path: String) -> Kind {
        let read = method == "GET" || method == "HEAD"
        if path == "/" { return .redirectHome }
        if path.hasPrefix("/_app/") { return read ? .bundle : .forbidden }
        var p = path
        if path.hasPrefix("/cache/"), let r = path.range(of: "/myconnect/") { p = String(path[r.lowerBound...]) }
        let base = "/myconnect/stickos/"
        guard p.hasPrefix(base) else { return .upstream }
        if !read { return .upstream }
        let rest = String(p.dropFirst(base.count))
        if rest.isEmpty || rest.hasSuffix("/") { return .upstream }
        if rest.hasPrefix("appdata/") || rest == "registry.json" { return .upstream }
        if rest.hasPrefix("apps/") {
            let seg = rest.split(separator: "/", maxSplits: 2, omittingEmptySubsequences: false)
            if seg.count < 3 { return .upstream }
            if isTrustedApp(String(seg[1])) { return .bundle }
            return allowThirdParty() ? .upstream : .forbidden
        }
        return .bundle
    }

    private func handle(_ r: Request, _ c: NWConnection) {
        let host = r.header("Host") ?? ""
        guard host == "127.0.0.1:\(port)" || host == "localhost:\(port)" else { return simple(c, 421, "Wrong host") }
        if r.header("Service-Worker") != nil { return simple(c, 403, "Service workers are disabled") }
        if let q = r.query, Self.param(q, "__t") == token {
            return send(c, 302, [("Location", Self.stripParam(r.target, "__t")), ("Set-Cookie", "\(Self.cookieName)=\(token); Path=/; HttpOnly; SameSite=Strict"), ("Cache-Control", "no-store")], Data())
        }
        guard Self.cookie(r.header("Cookie"), Self.cookieName) == token else { return simple(c, 403, "Forbidden") }
        switch classify(r.method, r.path) {
        case .redirectHome: send(c, 302, [("Location", "/_app/index.html"), ("Cache-Control", "no-store")], Data())
        case .forbidden: simple(c, 403, "This app wasn't installed through StickOS's verified catalog. Allow stick apps in StickOS settings to run it.")
        case .bundle: serveBundle(r, c)
        case .upstream: forward(r, c)
        }
    }

    private func serveBundle(_ r: Request, _ c: NWConnection) {
        var p = r.path
        if p.hasPrefix("/cache/"), let range = p.range(of: "/myconnect/") { p = String(p[range.lowerBound...]) }
        var rel = (String(p.dropFirst()).removingPercentEncoding ?? "")
        if rel.hasSuffix("/") { rel += "index.html" }
        if rel.contains("..") { return simple(c, 400, "Bad path") }
        for root in roots {
            let f = root.appendingPathComponent(rel)
            if let d = try? Data(contentsOf: f) {
                return send(c, 200, [("Content-Type", Self.mime(rel)), ("Cache-Control", "no-cache"), ("X-Content-Type-Options", "nosniff"), ("X-StickOS", "bundled")], r.method == "HEAD" ? Data() : d, contentLength: d.count)
            }
        }
        simple(c, 404, "Not found")
    }

    // MARK: - forwarding to the stick

    private func forward(_ r: Request, _ c: NWConnection) {
        guard let up = upstream else {
            return send(c, 503, [("Content-Type", "application/json"), ("X-StickOS", "offline")], Data("{\"error\":\"not connected to the stick\"}".utf8))
        }
        guard let url = URL(string: "http://\(up)\(r.target)") else { return simple(c, 400, "Bad URL") }
        var q = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 120)
        q.httpMethod = r.method
        let skip: Set<String> = ["host", "cookie", "connection", "keep-alive", "origin", "referer", "transfer-encoding", "content-length", "upgrade", "te", "x-requested-with", "accept-encoding"]
        for (k, v) in r.headers {
            let n = k.lowercased()
            if skip.contains(n) || n.hasPrefix("proxy-") || n.hasPrefix("sec-") { continue }
            if n == "destination" { q.setValue(Self.rewriteDestination(v, up), forHTTPHeaderField: "Destination"); continue }
            q.setValue(v, forHTTPHeaderField: k)
        }
        q.setValue("close", forHTTPHeaderField: "Connection")
        q.setValue("identity", forHTTPHeaderField: "Accept-Encoding") // keep lengths exact: no compression
        slots.wait()
        let relay = Relay(conn: c, head: r.method == "HEAD", credentials: credentials, loginRequired: { [weak self] realm in self?.onLoginRequired(realm) }) { [weak self] failed in
            self?.slots.signal()
            if let f = r.bodyFile { try? FileManager.default.removeItem(at: f) }
            if let why = failed { self?.onUpstreamFailed(why) }
        }
        let cfg = URLSessionConfiguration.ephemeral
        cfg.urlCache = nil; cfg.httpCookieStorage = nil; cfg.httpShouldSetCookies = false
        cfg.timeoutIntervalForRequest = 120; cfg.allowsCellularAccess = false
        let session = URLSession(configuration: cfg, delegate: relay, delegateQueue: nil)
        let task: URLSessionTask
        if let f = r.bodyFile { task = session.uploadTask(with: q, fromFile: f) }
        else if let b = r.body { task = session.uploadTask(with: q, from: b) }
        else { task = session.dataTask(with: q) }
        relay.task = task
        task.resume()
        session.finishTasksAndInvalidate()
    }

    /// Streams the stick's answer back to the WebView, pausing the download when the WebView is slower than the stick.
    private final class Relay: NSObject, URLSessionDataDelegate {
        let conn: NWConnection; let head: Bool; let finished: (String?) -> Void
        let credentials: (String, String)?; let loginRequired: (String) -> Void
        weak var task: URLSessionTask?
        private var sentHead = false, pending = 0, done = false
        private let lock = NSLock()
        init(conn: NWConnection, head: Bool, credentials: (String, String)?, loginRequired: @escaping (String) -> Void, finished: @escaping (String?) -> Void) {
            self.conn = conn; self.head = head; self.credentials = credentials; self.loginRequired = loginRequired; self.finished = finished
        }

        /// The stick's web login (HTTP Digest). URLSession re-sends the request, body included, with the answer.
        func urlSession(_ s: URLSession, task: URLSessionTask, didReceive ch: URLAuthenticationChallenge, completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
            if ch.protectionSpace.authenticationMethod == NSURLAuthenticationMethodHTTPDigest, ch.previousFailureCount == 0, let c = credentials {
                completionHandler(.useCredential, URLCredential(user: c.0, password: c.1, persistence: .none))
            } else {
                loginRequired(ch.protectionSpace.realm ?? "")
                completionHandler(.performDefaultHandling, nil)   // the 401 goes back to the page
            }
        }

        func urlSession(_ s: URLSession, task: URLSessionTask, willPerformHTTPRedirection r: HTTPURLResponse, newRequest: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
            completionHandler(nil) // pass redirects through untouched
        }

        func urlSession(_ s: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse, completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
            guard let h = response as? HTTPURLResponse else { completionHandler(.cancel); return }
            var text = "HTTP/1.1 \(h.statusCode) \(HTTPURLResponse.localizedString(forStatusCode: h.statusCode).capitalized)\r\n"
            for (k, v) in h.allHeaderFields {
                let key = "\(k)"; let n = key.lowercased()
                if n == "connection" || n == "transfer-encoding" || n == "keep-alive" || n == "content-encoding" { continue }
                text += "\(key): \(v)\r\n"
            }
            text += "Connection: close\r\n\r\n"
            sentHead = true
            write(Data(text.utf8))
            completionHandler(.allow)
        }

        func urlSession(_ s: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
            if head { return }
            write(data)
        }

        func urlSession(_ s: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
            if let e = error, !sentHead {
                let body = Data("{\"error\":\"the stick is not answering\"}".utf8)
                write(Data("HTTP/1.1 502 Bad Gateway\r\nContent-Type: application/json\r\nX-StickOS: offline\r\nContent-Length: \(body.count)\r\nConnection: close\r\n\r\n".utf8) + body)
                close(failed: e.localizedDescription)
            } else { close(failed: nil) }
        }

        private func write(_ d: Data) {
            lock.lock(); pending += d.count; let over = pending > 4 << 20; lock.unlock()
            if over { task?.suspend() }
            conn.send(content: d, completion: .contentProcessed { [weak self] _ in
                guard let self = self else { return }
                self.lock.lock(); self.pending -= d.count; let low = self.pending < 1 << 20; let fin = self.done && self.pending == 0; self.lock.unlock()
                if low, let t = self.task, t.state == .suspended { t.resume() }
                if fin { self.conn.cancel() }
            })
        }

        private func close(failed: String?) {
            lock.lock(); done = true; let empty = pending == 0; lock.unlock()
            if empty { conn.cancel() }
            finished(failed)
        }
    }

    // MARK: - helpers

    private func simple(_ c: NWConnection, _ code: Int, _ text: String) {
        send(c, code, [("Content-Type", "text/plain; charset=utf-8")], Data(text.utf8))
    }

    private func send(_ c: NWConnection, _ code: Int, _ headers: [(String, String)], _ body: Data, contentLength: Int? = nil) {
        var h = "HTTP/1.1 \(code) \(HTTPURLResponse.localizedString(forStatusCode: code).capitalized)\r\n"
        for (k, v) in headers { h += "\(k): \(v)\r\n" }
        h += "Content-Length: \(contentLength ?? body.count)\r\nConnection: close\r\n\r\n"
        c.send(content: Data(h.utf8) + body, completion: .contentProcessed { _ in c.cancel() })
    }

    static func rewriteDestination(_ dest: String, _ up: String) -> String {
        guard let u = URLComponents(string: dest) else { return dest }
        return "http://\(up)\(u.percentEncodedPath)"
    }

    static func cookie(_ header: String?, _ name: String) -> String? {
        guard let header = header else { return nil }
        for part in header.split(separator: ";") {
            let t = part.trimmingCharacters(in: .whitespaces)
            if t.hasPrefix(name + "=") { return String(t.dropFirst(name.count + 1)) }
        }
        return nil
    }

    static func param(_ q: String, _ name: String) -> String? {
        for part in q.split(separator: "&") where part.hasPrefix(name + "=") { return String(part.dropFirst(name.count + 1)) }
        return nil
    }

    static func stripParam(_ target: String, _ name: String) -> String {
        guard let q = target.firstIndex(of: "?") else { return target }
        let keep = target[target.index(after: q)...].split(separator: "&").filter { !$0.hasPrefix(name + "=") }
        return String(target[..<q]) + (keep.isEmpty ? "" : "?" + keep.joined(separator: "&"))
    }

    static func mime(_ name: String) -> String {
        switch (name as NSString).pathExtension.lowercased() {
        case "html": return "text/html; charset=utf-8"
        case "js", "mjs": return "text/javascript; charset=utf-8"
        case "css": return "text/css; charset=utf-8"
        case "json": return "application/json"
        case "svg": return "image/svg+xml"
        case "png": return "image/png"
        case "jpg", "jpeg": return "image/jpeg"
        case "webp": return "image/webp"
        case "txt": return "text/plain; charset=utf-8"
        case "wasm": return "application/wasm"
        default: return "application/octet-stream"
        }
    }
}
