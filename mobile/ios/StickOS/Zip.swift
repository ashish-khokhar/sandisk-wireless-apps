import Foundation
import Compression

/// Minimal zip reader for update packages (stored and deflated entries), with path checks.
enum Zip {
    struct Entry { let name: String; let data: Data }

    static func entries(_ zip: Data) throws -> [Entry] {
        let b = [UInt8](zip)
        func u16(_ o: Int) -> Int { Int(b[o]) | Int(b[o + 1]) << 8 }
        func u32(_ o: Int) -> Int { u16(o) | u16(o + 2) << 16 }
        // end of central directory: last occurrence of PK\5\6
        var eocd = -1
        var i = b.count - 22
        while i >= max(0, b.count - 65557) { if b[i] == 0x50 && b[i + 1] == 0x4b && b[i + 2] == 5 && b[i + 3] == 6 { eocd = i; break }; i -= 1 }
        guard eocd >= 0 else { throw err("not a zip file") }
        let count = u16(eocd + 10)
        var p = u32(eocd + 16)
        var out: [Entry] = []
        for _ in 0..<count {
            guard p + 46 <= b.count, u32(p) == 0x02014b50 else { throw err("damaged zip directory") }
            let method = u16(p + 10), csize = u32(p + 20), usize = u32(p + 24)
            let nlen = u16(p + 28), xlen = u16(p + 30), clen = u16(p + 32), local = u32(p + 42)
            let name = String(decoding: b[(p + 46)..<(p + 46 + nlen)], as: UTF8.self)
            p += 46 + nlen + xlen + clen
            if name.hasSuffix("/") { continue }
            guard local + 30 <= b.count, u32(local) == 0x04034b50 else { throw err("damaged zip entry \(name)") }
            let start = local + 30 + u16(local + 26) + u16(local + 28)
            guard start + csize <= b.count else { throw err("truncated zip entry \(name)") }
            let raw = Data(b[start..<(start + csize)])
            switch method {
            case 0: out.append(Entry(name: name, data: raw))
            case 8: out.append(Entry(name: name, data: try inflate(raw, size: usize)))
            default: throw err("unsupported compression in \(name)")
            }
        }
        return out
    }

    private static func inflate(_ d: Data, size: Int) throws -> Data {
        if size == 0 { return Data() }
        var out = Data(count: size)
        let n = out.withUnsafeMutableBytes { dst in
            d.withUnsafeBytes { src in
                compression_decode_buffer(dst.bindMemory(to: UInt8.self).baseAddress!, size, src.bindMemory(to: UInt8.self).baseAddress!, d.count, nil, COMPRESSION_ZLIB)
            }
        }
        guard n == size else { throw err("couldn't unpack zip entry") }
        return out
    }

    /// Writes entries under dir (optionally only those under prefix, with the prefix removed). Rejects "..".
    static func extract(_ zip: Data, to dir: URL, prefix: String? = nil) throws {
        let fm = FileManager.default
        try fm.createDirectory(at: dir, withIntermediateDirectories: true)
        for e in try entries(zip) {
            var name = e.name
            if let p = prefix { guard name.hasPrefix(p) else { continue }; name = String(name.dropFirst(p.count)) }
            if name.isEmpty { continue }
            guard !name.split(separator: "/").contains(".."), !name.hasPrefix("/") else { throw err("bad path in package: \(e.name)") }
            let f = dir.appendingPathComponent(name)
            try fm.createDirectory(at: f.deletingLastPathComponent(), withIntermediateDirectories: true)
            try e.data.write(to: f)
        }
    }

    private static func err(_ s: String) -> NSError { NSError(domain: "Zip", code: 1, userInfo: [NSLocalizedDescriptionKey: s]) }
}
