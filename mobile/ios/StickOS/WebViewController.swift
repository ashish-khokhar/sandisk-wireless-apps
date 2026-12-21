import UIKit
import WebKit

/// One screen: a WKWebView showing StickOS from the app's own local server, plus the bridge (window.StickNative)
/// that the shell and launcher use. Same bridge methods as the Android app.
final class WebViewController: UIViewController, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate {
    private static let ports: [UInt16] = Array(47820...47829)

    private var web: WKWebView!
    private var server: StickServer!
    private var link: StickLink!
    private let updater = Updater()
    private var token = ""
    private var downloads: [ObjectIdentifier: URL] = [:]

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground

        if let t = UserDefaults.standard.string(forKey: "app.token") { token = t } else {
            var b = [UInt8](repeating: 0, count: 24)
            _ = SecRandomCopyBytes(kSecRandomDefault, b.count, &b)
            token = b.map { String(format: "%02x", $0) }.joined()
            UserDefaults.standard.set(token, forKey: "app.token")
        }

        server = StickServer(token: token, roots: [updater.overlay, updater.shippedRoot])
        server.isTrustedApp = { [updater] id in updater.isTrusted(id) }
        server.allowThirdParty = { UserDefaults.standard.bool(forKey: "stick.allowThird") }
        do { try server.start(ports: Self.ports) } catch {
            let l = UILabel(); l.text = "StickOS couldn't start its local server: \(error.localizedDescription)"; l.numberOfLines = 0
            l.frame = view.bounds.insetBy(dx: 20, dy: 80); view.addSubview(l); return
        }
        link = StickLink(server: server)
        server.onUpstreamFailed = { [weak self] _ in Task { @MainActor in self?.link.verifySoon(reason: "The stick stopped answering.") } }
        server.onLoginRequired = { [weak self] realm in Task { @MainActor in self?.link.loginRequired(realm) } }
        link.onState = { [weak self] json in self?.event("state", json); self?.refreshShim() }

        let cfg = WKWebViewConfiguration()
        cfg.allowsInlineMediaPlayback = true
        cfg.mediaTypesRequiringUserActionForPlayback = []
        cfg.userContentController.add(self, name: "stick")
        cfg.websiteDataStore = .default()
        web = WKWebView(frame: .zero, configuration: cfg)
        web.navigationDelegate = self
        web.uiDelegate = self
        web.allowsBackForwardNavigationGestures = true
        web.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(web)
        NSLayoutConstraint.activate([
            web.leadingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.leadingAnchor), web.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor),
            web.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor), web.bottomAnchor.constraint(equalTo: view.bottomAnchor),
        ])
        refreshShim()
        web.load(URLRequest(url: URL(string: "\(server.origin)/?__t=\(token)")!))
        link.search(autoJoin: true)

        NotificationCenter.default.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            guard let self = self, let link = self.link else { return }
            if link.phase == "lost" || link.phase == "idle" { link.search(autoJoin: true) } else if link.phase == "notFound" { link.search(autoJoin: false) }
        }
    }

    // MARK: - bridge

    /// window.StickNative for every page. WKWebView messages are one-way, so the answers the pages read
    /// synchronously (state, app info) are kept in a small cache that the app refreshes on every change.
    private func refreshShim() {
        guard let web = web else { return }
        let info = (try? JSONSerialization.data(withJSONObject: updater.effective())).map { String(decoding: $0, as: UTF8.self) } ?? "{}"
        let js = """
        (function(){
          if (window.StickNative) return;
          var cache = {state: \(link.stateJSON()), info: \(info)};
          function post(m, a) { window.webkit.messageHandlers.stick.postMessage({m: m, a: a || []}); }
          window.__stickCache = function(k, v) { cache[k] = v; };
          window.StickNative = {
            getState: function(){ return JSON.stringify(cache.state); }, appInfo: function(){ return JSON.stringify(cache.info); },
            search: function(a){ post('search', [!!a]); }, join: function(p){ post('join', [p || '']); }, cancel: function(){ post('cancel'); },
            setup: function(s, p){ post('setup', [s || '', p || '']); }, saveWifi: function(s, p, c){ post('saveWifi', [s || '', p || '', !!c]); },
            setPassword: function(p){ post('setPassword', [p || '']); }, saveWebLogin: function(u, p){ post('saveWebLogin', [u || 'owner', p || '']); }, setAllowThirdParty: function(b){ post('setAllowThirdParty', [!!b]); },
            forget: function(){ post('forget'); }, checkUpdates: function(){ post('checkUpdates'); }, installUpdate: function(w){ post('installUpdate', [w]); },
            openExternal: function(u){ post('openExternal', [u]); }, toast: function(t){ post('toast', [t]); }, saveFile: function(){ }
          };
        })();
        """
        let uc = web.configuration.userContentController
        uc.removeAllUserScripts()
        uc.addUserScript(WKUserScript(source: js, injectionTime: .atDocumentStart, forMainFrameOnly: false))
    }

    func userContentController(_ uc: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.securityOrigin.host == "127.0.0.1", let body = message.body as? [String: Any], let m = body["m"] as? String else { return }
        let a = body["a"] as? [Any] ?? []
        let s = { (i: Int) -> String in a.count > i ? (a[i] as? String ?? "") : "" }
        let b = { (i: Int) -> Bool in a.count > i ? (a[i] as? Bool ?? false) : false }
        switch m {
        case "search": link.search(autoJoin: b(0))
        case "join": link.join(password: s(0))
        case "cancel": link.cancel()
        case "setup": link.setup(ssid: s(0), password: s(1))
        case "saveWifi": link.saveWifi(ssid: s(0), password: s(1), changePassword: b(2))
        case "setPassword": link.setPassword(s(0))
        case "saveWebLogin": link.saveWebLogin(user: s(0), password: s(1))
        case "setAllowThirdParty": link.setAllowThirdParty(b(0))
        case "forget": link.forget()
        case "checkUpdates": Task { let r = await updater.check(); event("updates", r) }
        case "installUpdate":
            Task {
                do {
                    try await updater.install(s(0)) { t in self.event("updateProgress", self.jsonString(["text": t])) }
                    refreshShim()
                    event("toast", jsonString(["text": "Updated. Reloading\u{2026}"]))
                    try? await Task.sleep(nanoseconds: 800_000_000)
                    web.reload()
                } catch {
                    event("toast", jsonString(["error": true, "text": "Update failed: \(error.localizedDescription)"]))
                }
                event("updates", await updater.check())
            }
        case "openExternal": if let u = URL(string: s(0)) { UIApplication.shared.open(u) }
        case "toast": toast(s(0))
        default: break
        }
    }

    private func jsonString(_ o: [String: Any]) -> String {
        String(decoding: (try? JSONSerialization.data(withJSONObject: o)) ?? Data("{}".utf8), as: UTF8.self)
    }

    func event(_ name: String, _ json: String) {
        DispatchQueue.main.async {
            let n = self.jsonString(["n": name])
            self.web?.evaluateJavaScript("(function(){var n=\(n).n,d=\(json);if(n==='state'&&window.__stickCache)__stickCache('state',d);window.__stickEvent&&window.__stickEvent(n,d);})()")
        }
    }

    private func toast(_ text: String) {
        let a = UIAlertController(title: nil, message: text, preferredStyle: .alert)
        present(a, animated: true)
        DispatchQueue.main.asyncAfter(deadline: .now() + 2.5) { a.dismiss(animated: true) }
    }

    // MARK: - navigation: our origin only; everything else opens in Safari

    func webView(_ w: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        if action.shouldPerformDownload { decisionHandler(.download); return }
        guard let u = action.request.url else { decisionHandler(.cancel); return }
        let scheme = u.scheme ?? ""
        if ["about", "blob", "data"].contains(scheme) || (u.host == "127.0.0.1" && u.port == Int(server.port)) { decisionHandler(.allow); return }
        UIApplication.shared.open(u)
        decisionHandler(.cancel)
    }

    func webView(_ w: WKWebView, decidePolicyFor response: WKNavigationResponse, decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        decisionHandler(response.canShowMIMEType ? .allow : .download)
    }

    func webView(_ w: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) { download.delegate = self }
    func webView(_ w: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) { download.delegate = self }

    func webViewWebContentProcessDidTerminate(_ w: WKWebView) { w.reload() }

    // JS alert / confirm
    func webView(_ w: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let a = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        a.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler() })
        present(a, animated: true)
    }
    func webView(_ w: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let a = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        a.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in completionHandler(false) })
        a.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler(true) })
        present(a, animated: true)
    }

    // MARK: - downloads: save to a temp file, then offer the share sheet (Save to Files, AirDrop, …)

    func download(_ d: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let url = dir.appendingPathComponent(suggestedFilename.isEmpty ? "download" : suggestedFilename)
        downloads[ObjectIdentifier(d)] = url
        completionHandler(url)
    }

    func downloadDidFinish(_ d: WKDownload) {
        guard let url = downloads.removeValue(forKey: ObjectIdentifier(d)) else { return }
        let share = UIActivityViewController(activityItems: [url], applicationActivities: nil)
        share.popoverPresentationController?.sourceView = view
        share.popoverPresentationController?.sourceRect = CGRect(x: view.bounds.midX, y: view.bounds.midY, width: 1, height: 1)
        present(share, animated: true)
    }

    func download(_ d: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        downloads.removeValue(forKey: ObjectIdentifier(d))
        toast("Download failed: \(error.localizedDescription)")
    }
}
