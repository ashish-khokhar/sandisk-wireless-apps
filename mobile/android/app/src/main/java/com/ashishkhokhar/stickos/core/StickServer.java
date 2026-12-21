package com.ashishkhokhar.stickos.core;

import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Semaphore;

/**
 * The app's private web server on 127.0.0.1.
 *
 * The WebView only ever talks to this server, so the StickOS apps see one origin and work unchanged. Two kinds of
 * requests:
 *  - Code (launcher, SDK, the built-in apps): always served from the app itself, never from the stick. Nobody on the
 *    network can swap Vault's code, which was the main weakness of running it straight from the stick.
 *  - Data (files on the card, /settings.xml, app data): forwarded to the stick over whichever network reaches it.
 *
 * Only the WebView can use it: every request must carry a secret cookie, and the Host header must be ours.
 */
public final class StickServer {
    public static final String COOKIE = "stickos_t";

    /** Which apps count as trusted (shipped or verified-updated), and whether stick-installed apps may run at all. */
    public interface Policy {
        boolean isTrustedApp(String id);
        boolean allowThirdParty();
    }

    public interface Listener {
        /** The stick stopped answering: the app should look for it again. */
        void onUpstreamFailed(String why);
        /** The stick asked for its web login and we have none, or the wrong one. */
        default void onLoginRequired(String realm) { }
    }

    private static final class Upstream {
        final Dialer dialer; final String host; final int port;
        Upstream(Dialer d, String h, int p) { dialer = d; host = h; port = p; }
    }

    private final Bundle bundle;
    private final String token;
    private final Policy policy;
    private final Listener listener;
    private final File tmpDir;
    private volatile Upstream upstream;
    private volatile String webUser, webPass;            // the stick's web login (asked for through the home network)
    private volatile Digest.Challenge challenge;         // last challenge seen, reused so most requests need one round trip
    private ServerSocket server;
    private ExecutorService pool;
    private int port;
    // The stick is a tiny device that falls over under bursts of requests; keep only a few in flight.
    private final Semaphore upstreamSlots = new Semaphore(3, true);

    public StickServer(Bundle bundle, String token, Policy policy, Listener listener, File tmpDir) {
        this.bundle = bundle; this.token = token; this.policy = policy; this.listener = listener; this.tmpDir = tmpDir;
    }

    /** Binds to the first free port in the list (a fixed port keeps the origin, and so browser storage, stable). */
    public synchronized int start(int... ports) throws IOException {
        IOException last = null;
        for (int p : ports) {
            try {
                server = new ServerSocket(p, 64, InetAddress.getByName("127.0.0.1"));
                break;
            } catch (IOException e) { last = e; }
        }
        if (server == null) throw last != null ? last : new IOException("no port");
        port = server.getLocalPort();
        pool = Executors.newCachedThreadPool(r -> { Thread t = new Thread(r, "stickos-http"); t.setDaemon(true); return t; });
        Thread accept = new Thread(() -> {
            while (!server.isClosed()) {
                try { Socket c = server.accept(); pool.execute(() -> handle(c)); }
                catch (IOException e) { if (server.isClosed()) break; }
            }
        }, "stickos-accept");
        accept.setDaemon(true);
        accept.start();
        return port;
    }

    public synchronized void stop() {
        try { if (server != null) server.close(); } catch (IOException ignored) { }
        if (pool != null) pool.shutdownNow();
    }

    public int port() { return port; }
    public String origin() { return "http://127.0.0.1:" + port; }

    /** Point data requests at a stick (host on a given network), or null when there is no stick. */
    public void setUpstream(Dialer dialer, String host, int port) { upstream = dialer == null ? null : new Upstream(dialer, host, port); }
    public boolean hasUpstream() { return upstream != null; }
    /** User and password for the stick's web login; null to clear. */
    public void setCredentials(String user, String password) { webUser = user; webPass = password; challenge = null; }

    // ------------------------------------------------------------------ request handling
    private static final class Req {
        String method, target, path, query, version;
        final List<String[]> headers = new ArrayList<>();
        String header(String name) { for (String[] h : headers) if (h[0].equalsIgnoreCase(name)) return h[1]; return null; }
    }

    private void handle(Socket c) {
        try (Socket client = c) {
            client.setSoTimeout(60_000);
            BufferedInputStream in = new BufferedInputStream(client.getInputStream(), 64 * 1024);
            OutputStream out = new BufferedOutputStream(client.getOutputStream(), 64 * 1024);
            Req r = readRequest(in);
            if (r == null) return;

            String host = r.header("Host");
            if (host == null || !(host.equals("127.0.0.1:" + port) || host.equals("localhost:" + port))) { simple(out, 421, "Wrong host"); return; }
            if (r.header("Service-Worker") != null) { simple(out, 403, "Service workers are disabled"); return; }

            // First load can carry the secret in the URL; trade it for a cookie and drop it from the address.
            String qToken = queryParam(r.query, "__t");
            if (qToken != null && qToken.equals(token)) {
                String clean = stripParam(r.target, "__t");
                write(out, 302, "Found", new String[][]{{"Location", clean}, {"Set-Cookie", COOKIE + "=" + token + "; Path=/; HttpOnly; SameSite=Strict"}, {"Cache-Control", "no-store"}}, new byte[0], false);
                return;
            }
            if (!token.equals(cookie(r.header("Cookie"), COOKIE))) { simple(out, 403, "Forbidden"); return; }

            route(r, in, out);
        } catch (IOException | RuntimeException e) {
            if (System.getProperty("stickos.debug") != null) e.printStackTrace();
            // client went away, or a bad request: nothing useful to report
        }
    }

    private enum Kind { BUNDLE, UPSTREAM, FORBIDDEN, REDIRECT_HOME }

    /** Decides where a path is served from. Package-private for tests. */
    Kind classify(String method, String path) {
        boolean read = method.equals("GET") || method.equals("HEAD");
        if (path.equals("/")) return Kind.REDIRECT_HOME;
        if (path.startsWith("/_app/")) return read ? Kind.BUNDLE : Kind.FORBIDDEN;
        // /cache/<token>/myconnect/... is the stick's cache-busting alias of the same file: same rules
        String p = path.matches("^/cache/[^/]+/myconnect/.*") ? path.substring(path.indexOf("/myconnect/")) : path;
        String base = "/myconnect/stickos/";
        if (!p.startsWith(base)) return Kind.UPSTREAM;
        if (!read) return Kind.UPSTREAM;                          // writes (installs, app data) always go to the stick
        String rest = p.substring(base.length());
        if (rest.isEmpty() || rest.endsWith("/")) return Kind.UPSTREAM;            // folder listings
        if (rest.startsWith("appdata/") || rest.equals("registry.json")) return Kind.UPSTREAM;
        if (rest.startsWith("apps/")) {
            String[] seg = rest.split("/", 3);
            if (seg.length < 3) return Kind.UPSTREAM;
            if (policy.isTrustedApp(seg[1])) return Kind.BUNDLE;
            return policy.allowThirdParty() ? Kind.UPSTREAM : Kind.FORBIDDEN;
        }
        return Kind.BUNDLE;                                        // launcher, SDK, libraries: only ever our own copy
    }

    private void route(Req r, BufferedInputStream in, OutputStream out) throws IOException {
        Kind k = classify(r.method, r.path);
        switch (k) {
            case REDIRECT_HOME:
                write(out, 302, "Found", new String[][]{{"Location", "/_app/index.html"}, {"Cache-Control", "no-store"}}, new byte[0], false);
                return;
            case FORBIDDEN:
                simple(out, 403, "This app wasn't installed through StickOS's verified catalog. Allow stick apps in StickOS settings to run it.");
                return;
            case BUNDLE:
                serveBundle(r, out);
                return;
            default:
                forward(r, in, out);
        }
    }

    private void serveBundle(Req r, OutputStream out) throws IOException {
        String p = r.path.matches("^/cache/[^/]+/myconnect/.*") ? r.path.substring(r.path.indexOf("/myconnect/")) : r.path;
        String rel = URLDecoder.decode(p.substring(1).replace("+", "%2B"), "UTF-8");
        if (rel.endsWith("/")) rel += "index.html";
        if (rel.contains("..") || rel.contains("\\")) { simple(out, 400, "Bad path"); return; }
        InputStream f = bundle.open(rel);
        if (f == null) { simple(out, 404, "Not found"); return; }
        byte[] body;
        try (InputStream fi = f) { body = readAll(fi); }
        write(out, 200, "OK", new String[][]{{"Content-Type", mime(rel)}, {"Cache-Control", "no-cache"}, {"X-Content-Type-Options", "nosniff"}, {"X-StickOS", "bundled"}}, body, r.method.equals("HEAD"));
    }

    private void forward(Req r, BufferedInputStream in, OutputStream out) throws IOException {
        Upstream up = upstream;
        if (up == null) { write(out, 503, "Service Unavailable", new String[][]{{"Content-Type", "application/json"}, {"X-StickOS", "offline"}}, "{\"error\":\"not connected to the stick\"}".getBytes(StandardCharsets.UTF_8), false); return; }
        String user = webUser, pass = webPass;
        boolean canLogin = user != null && pass != null;

        // Request body. A chunked body is always spooled (the stick wants a length). With a web login in play the body
        // is spooled too, so it can be sent again after a login challenge. Otherwise it streams straight through.
        long len = -1; File spool = null;
        String te = r.header("Transfer-Encoding");
        if (te != null && te.toLowerCase(Locale.ROOT).contains("chunked")) {
            spool = File.createTempFile("upload", ".bin", tmpDir);
            try (OutputStream so = new FileOutputStream(spool)) { len = dechunk(in, so); }
        } else if (r.header("Content-Length") != null) {
            len = Long.parseLong(r.header("Content-Length").trim());
            if (canLogin && len > 0) {
                spool = File.createTempFile("upload", ".bin", tmpDir);
                try (OutputStream so = new FileOutputStream(spool)) { copy(in, so, len); }
            }
        }

        boolean slot = false;
        try {
            upstreamSlots.acquireUninterruptibly(); slot = true;
            for (int attempt = 0; ; attempt++) {
                Socket s;
                try { s = up.dialer.dial(up.host, up.port, 6000); }
                catch (IOException e) {
                    listener.onUpstreamFailed("can't reach the stick at " + up.host + ": " + e.getMessage());
                    write(out, 502, "Bad Gateway", new String[][]{{"Content-Type", "application/json"}, {"X-StickOS", "offline"}}, "{\"error\":\"the stick is not answering\"}".getBytes(StandardCharsets.UTF_8), false);
                    return;
                }
                try (Socket stick = s) {
                    stick.setSoTimeout(120_000);
                    OutputStream so = new BufferedOutputStream(stick.getOutputStream(), 64 * 1024);
                    StringBuilder h = new StringBuilder();
                    h.append(r.method).append(' ').append(r.target).append(" HTTP/1.1\r\n");
                    h.append("Host: ").append(up.host).append("\r\n");
                    for (String[] hd : r.headers) {
                        String n = hd[0].toLowerCase(Locale.ROOT);
                        if (n.equals("host") || n.equals("cookie") || n.equals("connection") || n.equals("keep-alive") || n.equals("origin") || n.equals("referer")
                            || n.equals("transfer-encoding") || n.equals("content-length") || n.equals("upgrade") || n.equals("te") || n.startsWith("proxy-")
                            || n.startsWith("sec-") || n.equals("x-requested-with") || n.equals("authorization")) continue;
                        if (n.equals("destination")) { h.append("Destination: ").append(rewriteDestination(hd[1], up)).append("\r\n"); continue; }
                        h.append(hd[0]).append(": ").append(hd[1]).append("\r\n");
                    }
                    Digest.Challenge ch = challenge;
                    if (canLogin && ch != null) h.append("Authorization: ").append(Digest.authorization(ch, r.method, r.target, user, pass)).append("\r\n");
                    if (len >= 0) h.append("Content-Length: ").append(len).append("\r\n");
                    h.append("Connection: close\r\n\r\n");
                    so.write(h.toString().getBytes(StandardCharsets.ISO_8859_1));
                    if (spool != null) { try (InputStream fi = new FileInputStream(spool)) { copy(fi, so, -1); } }
                    else if (len > 0) copy(in, so, len);
                    so.flush();

                    InputStream si = new BufferedInputStream(stick.getInputStream(), 64 * 1024);
                    byte[] head = readHead(si);
                    if (head == null) throw new IOException("empty answer from the stick");
                    String hs = new String(head, StandardCharsets.ISO_8859_1);
                    int status = parseStatus(hs);
                    if (status == 401) {
                        Digest.Challenge fresh = Digest.parse(headerValue(hs, "www-authenticate"));
                        boolean bodyReplayable = spool != null || len <= 0;
                        if (fresh != null && canLogin && attempt == 0 && bodyReplayable) { challenge = fresh; continue; } // log in and send again
                        listener.onLoginRequired(fresh != null ? fresh.realm : "");
                    }
                    // pass status, headers and body through untouched
                    out.write(head);
                    long rlen = headerLong(hs, "content-length");
                    boolean noBody = r.method.equals("HEAD") || status == 204 || status == 304 || (status >= 100 && status < 200);
                    if (!noBody) copy(si, out, rlen); // -1 = until the stick closes the connection
                    out.flush();
                    return;
                }
            }
        } finally {
            if (slot) upstreamSlots.release();
            if (spool != null) //noinspection ResultOfMethodCallIgnored
                spool.delete();
        }
    }

    private static String headerValue(String head, String name) {
        for (String l : head.split("\r\n")) { int c = l.indexOf(':'); if (c > 0 && l.substring(0, c).trim().equalsIgnoreCase(name)) return l.substring(c + 1).trim(); }
        return null;
    }

    /** MOVE's Destination header names our origin; the stick expects its own. */
    private String rewriteDestination(String dest, Upstream up) {
        int i = dest.indexOf("://");
        if (i < 0) return dest;
        int slash = dest.indexOf('/', i + 3);
        String path = slash < 0 ? "/" : dest.substring(slash);
        return "http://" + up.host + (up.port == 80 ? "" : ":" + up.port) + path;
    }

    // ------------------------------------------------------------------ HTTP plumbing
    private static Req readRequest(InputStream in) throws IOException {
        byte[] head = readHead(in);
        if (head == null) return null;
        String[] lines = new String(head, StandardCharsets.ISO_8859_1).split("\r\n");
        String[] first = lines[0].split(" ");
        if (first.length < 3) return null;
        Req r = new Req();
        r.method = first[0].toUpperCase(Locale.ROOT); r.target = first[1]; r.version = first[2];
        int q = r.target.indexOf('?');
        r.path = q < 0 ? r.target : r.target.substring(0, q);
        r.query = q < 0 ? null : r.target.substring(q + 1);
        if (!r.path.startsWith("/")) return null;
        for (int i = 1; i < lines.length; i++) {
            int c = lines[i].indexOf(':');
            if (c > 0) r.headers.add(new String[]{lines[i].substring(0, c).trim(), lines[i].substring(c + 1).trim()});
        }
        return r;
    }

    /** Reads up to and including the blank line. Null if the connection closed first. */
    private static byte[] readHead(InputStream in) throws IOException {
        ByteArrayOutputStream b = new ByteArrayOutputStream(1024);
        int state = 0, ch;
        while ((ch = in.read()) >= 0) {
            b.write(ch);
            if (b.size() > 64 * 1024) throw new IOException("header too large");
            if (ch == '\r' && (state == 0 || state == 2)) state++;
            else if (ch == '\n' && (state == 1 || state == 3)) { state++; if (state == 4) return b.toByteArray(); }
            else state = 0;
        }
        return null;
    }

    private static long dechunk(InputStream in, OutputStream out) throws IOException {
        long total = 0;
        while (true) {
            String line = readLine(in);
            if (line == null) throw new IOException("truncated chunked body");
            int size = Integer.parseInt(line.split(";")[0].trim(), 16);
            if (size == 0) { while (true) { String t = readLine(in); if (t == null || t.isEmpty()) break; } return total; }
            copy(in, out, size); total += size;
            readLine(in);
        }
    }
    private static String readLine(InputStream in) throws IOException {
        ByteArrayOutputStream b = new ByteArrayOutputStream(); int ch;
        while ((ch = in.read()) >= 0) { if (ch == '\n') break; if (ch != '\r') b.write(ch); }
        return ch < 0 && b.size() == 0 ? null : b.toString("ISO-8859-1");
    }

    /** Copies n bytes (or until EOF when n < 0). */
    private static void copy(InputStream in, OutputStream out, long n) throws IOException {
        byte[] buf = new byte[64 * 1024];
        long left = n;
        while (n < 0 || left > 0) {
            int want = n < 0 ? buf.length : (int) Math.min(buf.length, left);
            int got = in.read(buf, 0, want);
            if (got < 0) { if (n < 0) return; throw new IOException("connection closed early"); }
            out.write(buf, 0, got);
            left -= got;
        }
    }

    private static byte[] readAll(InputStream in) throws IOException {
        ByteArrayOutputStream b = new ByteArrayOutputStream(); copy(in, b, -1); return b.toByteArray();
    }

    private static int parseStatus(String head) {
        try { return Integer.parseInt(head.substring(9, 12)); } catch (RuntimeException e) { return 0; }
    }
    private static long headerLong(String head, String name) {
        for (String l : head.split("\r\n")) {
            int c = l.indexOf(':');
            if (c > 0 && l.substring(0, c).trim().equalsIgnoreCase(name)) { try { return Long.parseLong(l.substring(c + 1).trim()); } catch (NumberFormatException e) { return -1; } }
        }
        return -1;
    }

    private static void simple(OutputStream out, int code, String text) throws IOException {
        write(out, code, reason(code), new String[][]{{"Content-Type", "text/plain; charset=utf-8"}}, text.getBytes(StandardCharsets.UTF_8), false);
    }
    private static void write(OutputStream out, int code, String reason, String[][] headers, byte[] body, boolean headOnly) throws IOException {
        StringBuilder h = new StringBuilder("HTTP/1.1 ").append(code).append(' ').append(reason).append("\r\n");
        for (String[] kv : headers) h.append(kv[0]).append(": ").append(kv[1]).append("\r\n");
        h.append("Content-Length: ").append(body.length).append("\r\nConnection: close\r\n\r\n");
        out.write(h.toString().getBytes(StandardCharsets.ISO_8859_1));
        if (!headOnly) out.write(body);
        out.flush();
    }
    private static String reason(int c) {
        switch (c) { case 200: return "OK"; case 302: return "Found"; case 400: return "Bad Request"; case 403: return "Forbidden"; case 404: return "Not Found";
            case 421: return "Misdirected Request"; case 502: return "Bad Gateway"; case 503: return "Service Unavailable"; default: return "Status"; }
    }

    static String cookie(String header, String name) {
        if (header == null) return null;
        for (String part : header.split(";")) { String t = part.trim(); if (t.startsWith(name + "=")) return t.substring(name.length() + 1); }
        return null;
    }
    static String queryParam(String q, String name) {
        if (q == null) return null;
        for (String part : q.split("&")) if (part.startsWith(name + "=")) return part.substring(name.length() + 1);
        return null;
    }
    static String stripParam(String target, String name) {
        int q = target.indexOf('?');
        if (q < 0) return target;
        StringBuilder keep = new StringBuilder();
        for (String part : target.substring(q + 1).split("&")) if (!part.startsWith(name + "=") && !part.isEmpty()) keep.append(keep.length() == 0 ? "" : "&").append(part);
        return target.substring(0, q) + (keep.length() == 0 ? "" : "?" + keep);
    }

    private static final Map<String, String> MIME = new HashMap<>();
    static {
        String[][] m = {{"html", "text/html; charset=utf-8"}, {"js", "text/javascript; charset=utf-8"}, {"mjs", "text/javascript; charset=utf-8"}, {"css", "text/css; charset=utf-8"},
            {"json", "application/json"}, {"svg", "image/svg+xml"}, {"png", "image/png"}, {"jpg", "image/jpeg"}, {"jpeg", "image/jpeg"}, {"webp", "image/webp"},
            {"ico", "image/x-icon"}, {"woff2", "font/woff2"}, {"txt", "text/plain; charset=utf-8"}, {"wasm", "application/wasm"}};
        for (String[] kv : m) MIME.put(kv[0], kv[1]);
    }
    static String mime(String name) {
        int d = name.lastIndexOf('.');
        String t = d < 0 ? null : MIME.get(name.substring(d + 1).toLowerCase(Locale.ROOT));
        return t != null ? t : "application/octet-stream";
    }
}
