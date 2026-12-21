import Foundation
import Network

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
