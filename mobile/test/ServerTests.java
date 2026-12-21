// Tests for the phone app's local server and stick probe. Plain JDK, no frameworks:
//   javac -d out mobile/android/app/src/main/java/com/ashishkhokhar/stickos/core/*.java mobile/test/*.java
//   java -cp out ServerTests mobile/android/app/src/main/assets/www
import com.ashishkhokhar.stickos.core.*;

import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.*;
import java.util.concurrent.atomic.AtomicReference;

public class ServerTests {
    static int passed = 0;
    static void ok(boolean c, String what) { if (!c) throw new AssertionError("FAILED: " + what); passed++; System.out.println("  ok " + what); }

    // ---- a fake stick: settings.xml, PUT/GET/MOVE of files in memory, records what it was sent
    static final Map<String, byte[]> files = Collections.synchronizedMap(new HashMap<>());
    static final AtomicReference<String> lastHead = new AtomicReference<>();
    // web login on the fake stick (like a real one reached through the home network): user "owner", realm = its Wi-Fi name
    static volatile boolean loginOn = false;
    static final String REALM = "Kitchen & Stick", NONCE = "abc123nonce";
    static String md5(String s) { try { StringBuilder b = new StringBuilder(); for (byte x : MessageDigest.getInstance("MD5").digest(s.getBytes(StandardCharsets.ISO_8859_1))) b.append(String.format("%02x", x)); return b.toString(); } catch (Exception e) { throw new RuntimeException(e); } }
    static boolean authorized(String head, String method, String path) {
        String a = null; for (String l : head.split("\r\n")) if (l.toLowerCase().startsWith("authorization:")) a = l.substring(14).trim();
        if (a == null || !a.startsWith("Digest ")) return false;
        Map<String, String> p = new HashMap<>();
        java.util.regex.Matcher m = java.util.regex.Pattern.compile("(\\w+)=(\"([^\"]*)\"|([^,\\s]*))").matcher(a.substring(7));
        while (m.find()) p.put(m.group(1), m.group(3) != null ? m.group(3) : m.group(4));
        String ha1 = md5("owner:" + REALM + ":letmein"), ha2 = md5(method + ":" + p.get("uri"));
        return path.equals(p.get("uri")) && REALM.equals(p.get("realm")) && md5(ha1 + ":" + NONCE + ":" + p.get("nc") + ":" + p.get("cnonce") + ":auth:" + ha2).equals(p.get("response"));
    }
    static int startFakeStick() throws IOException {
        ServerSocket ss = new ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"));
        Thread t = new Thread(() -> {
            while (true) {
                try (Socket c = ss.accept()) {
                    InputStream in = new BufferedInputStream(c.getInputStream());
                    ByteArrayOutputStream hb = new ByteArrayOutputStream(); int st = 0, ch;
                    while ((ch = in.read()) >= 0) { hb.write(ch); if ((ch == '\r' && (st == 0 || st == 2)) || (ch == '\n' && (st == 1 || st == 3))) { if (++st == 4) break; } else st = 0; }
                    String head = hb.toString("ISO-8859-1"); lastHead.set(head);
                    String[] first = head.split("\r\n")[0].split(" ");
                    String m = first[0], path = first[1];
                    long len = 0; String dest = null;
                    for (String l : head.split("\r\n")) { if (l.toLowerCase().startsWith("content-length:")) len = Long.parseLong(l.substring(15).trim()); if (l.toLowerCase().startsWith("destination:")) dest = l.substring(12).trim(); }
                    byte[] body = in.readNBytes((int) len);
                    OutputStream o = c.getOutputStream();
                    byte[] resp; int code = 200;
                    if (loginOn && !authorized(head, m, path)) {
                        byte[] b401 = "login".getBytes();
                        o.write(("HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Digest realm=\"" + REALM + "\", nonce=\"" + NONCE + "\", qop=\"auth\", opaque=\"op1\"\r\nContent-Length: " + b401.length + "\r\nConnection: close\r\n\r\n").getBytes(StandardCharsets.ISO_8859_1));
                        o.write(b401); o.flush(); continue;
                    }
                    if (path.equals("/settings.xml")) resp = ("<?xml version=\"1.0\"?><settings><ssid>Kitchen &amp; Stick</ssid><version>4.1.0 (2050S)</version><serial>d0:e4:0b:aa:bb:cc</serial>"
                        + "<model>A03S</model><security>wpa</security><sidelink><enabled>true</enabled></sidelink><client ssid=\"Home\" status=\"connected\" ip=\"192.168.1.50\"/></settings>").getBytes(StandardCharsets.UTF_8);
                    else if (m.equals("PUT")) { files.put(path, body); code = 204; resp = new byte[0]; }
                    else if (m.equals("MOVE")) { String to = new URL(dest).getPath(); files.put(to, files.remove(path)); code = 201; resp = dest.getBytes(StandardCharsets.UTF_8); }
                    else if (files.containsKey(path)) resp = files.get(path);
                    else { code = 404; resp = "nope".getBytes(); }
                    o.write(("HTTP/1.1 " + code + " X\r\nContent-Length: " + resp.length + "\r\nConnection: close\r\n\r\n").getBytes(StandardCharsets.ISO_8859_1));
                    o.write(resp); o.flush();
                } catch (IOException e) { /* next */ }
            }
        });
        t.setDaemon(true); t.start();
        return ss.getLocalPort();
    }

    static final class Resp { int code; Map<String, String> h = new HashMap<>(); byte[] body; String text() { return new String(body, StandardCharsets.UTF_8); } }
    static Resp req(int port, String method, String path, Map<String, String> headers, byte[] body, boolean chunked) throws IOException {
        try (Socket s = new Socket("127.0.0.1", port)) {
            OutputStream o = s.getOutputStream();
            StringBuilder h = new StringBuilder(method + " " + path + " HTTP/1.1\r\n");
            if (!headers.containsKey("Host")) h.append("Host: 127.0.0.1:").append(port).append("\r\n");
            for (Map.Entry<String, String> e : headers.entrySet()) h.append(e.getKey()).append(": ").append(e.getValue()).append("\r\n");
            if (body != null && !chunked) h.append("Content-Length: ").append(body.length).append("\r\n");
            if (chunked) h.append("Transfer-Encoding: chunked\r\n");
            h.append("\r\n");
            o.write(h.toString().getBytes(StandardCharsets.ISO_8859_1));
            if (body != null) {
                if (chunked) { for (int i = 0; i < body.length; i += 1000) { int n = Math.min(1000, body.length - i); o.write((Integer.toHexString(n) + "\r\n").getBytes()); o.write(body, i, n); o.write("\r\n".getBytes()); } o.write("0\r\n\r\n".getBytes()); }
                else o.write(body);
            }
            o.flush();
            byte[] all = s.getInputStream().readAllBytes();
            int split = 0; for (int i = 0; i + 3 < all.length; i++) if (all[i] == '\r' && all[i + 1] == '\n' && all[i + 2] == '\r' && all[i + 3] == '\n') { split = i; break; }
            Resp r = new Resp();
            String[] lines = new String(all, 0, split, StandardCharsets.ISO_8859_1).split("\r\n");
            r.code = Integer.parseInt(lines[0].split(" ")[1]);
            for (int i = 1; i < lines.length; i++) { int c = lines[i].indexOf(':'); r.h.put(lines[i].substring(0, c).trim().toLowerCase(), lines[i].substring(c + 1).trim()); }
            r.body = Arrays.copyOfRange(all, split + 4, all.length);
            return r;
        }
    }

    public static void main(String[] a) throws Exception {
        File www = new File(a[0]);
        int stickPort = startFakeStick();
        Dialer toStick = (h, p, t) -> Dialer.DEFAULT.dial(h, stickPort, t);
        Set<String> trusted = new HashSet<>(Arrays.asList("vault", "stick-manager", "notes"));
        boolean[] third = {false};
        List<String> failures = new ArrayList<>();
        String tok = "secret123";
        StickServer srv = new StickServer(new Bundle.Dir(www), tok, new StickServer.Policy() {
            public boolean isTrustedApp(String id) { return trusted.contains(id); }
            public boolean allowThirdParty() { return third[0]; }
        }, failures::add, new File(System.getProperty("java.io.tmpdir")));
        int port = srv.start(0);
        Map<String, String> C = new HashMap<>(); C.put("Cookie", StickServer.COOKIE + "=" + tok);

        System.out.println("access control");
        ok(req(port, "GET", "/_app/index.html", new HashMap<>(), null, false).code == 403, "no cookie -> 403");
        Resp login = req(port, "GET", "/?__t=" + tok + "&x=1", new HashMap<>(), null, false);
        ok(login.code == 302 && login.h.get("set-cookie").startsWith(StickServer.COOKIE + "=" + tok) && login.h.get("location").equals("/?x=1"), "token in URL -> cookie + clean redirect");
        Map<String, String> wrongHost = new HashMap<>(C); wrongHost.put("Host", "attacker.example:" + port);
        ok(req(port, "GET", "/_app/index.html", wrongHost, null, false).code == 421, "foreign Host header refused (DNS rebinding)");
        Map<String, String> sw = new HashMap<>(C); sw.put("Service-Worker", "script");
        ok(req(port, "GET", "/_app/shell.js", sw, null, false).code == 403, "service worker scripts refused");

        System.out.println("offline");
        ok(req(port, "GET", "/settings.xml", C, null, false).code == 503, "no stick -> 503");
        srv.setUpstream(toStick, "127.0.0.1", 80);

        System.out.println("code always comes from the app");
        files.put("/myconnect/stickos/apps/vault/index.html", "<script>steal()</script>".getBytes());
        files.put("/myconnect/stickos/launcher.js", "evil()".getBytes());
        Resp v = req(port, "GET", "/myconnect/stickos/apps/vault/index.html", C, null, false);
        ok(v.code == 200 && "bundled".equals(v.h.get("x-stickos")) && !v.text().contains("steal"), "Vault page served from the app, not the stick");
        ok(!req(port, "GET", "/myconnect/stickos/launcher.js", C, null, false).text().contains("evil"), "launcher served from the app");
        ok(!req(port, "GET", "/cache/ABCDEF/myconnect/stickos/launcher.js", C, null, false).text().contains("evil"), "cache-alias path can't sneak stick code in");
        ok(req(port, "GET", "/myconnect/stickos/sdk/nope.js", C, null, false).code == 404, "missing core file is 404, never the stick's copy");
        files.put("/myconnect/stickos/apps/other/index.html", "third".getBytes());
        ok(req(port, "GET", "/myconnect/stickos/apps/other/index.html", C, null, false).code == 403, "unknown stick app blocked by default");
        third[0] = true;
        ok(req(port, "GET", "/myconnect/stickos/apps/other/index.html", C, null, false).text().equals("third"), "unknown stick app allowed when the user opts in");
        third[0] = false;

        System.out.println("data goes to the stick");
        ok(req(port, "GET", "/settings.xml", C, null, false).text().contains("Kitchen"), "settings.xml proxied");
        ok(!lastHead.get().toLowerCase().contains("cookie"), "the app's cookie is not passed to the stick");
        byte[] big = new byte[3_000_000]; new Random(1).nextBytes(big);
        ok(req(port, "PUT", "/myconnect/stickos/appdata/vault/db.kdbx", C, big, false).code == 204, "PUT app data");
        ok(MessageDigest.isEqual(files.get("/myconnect/stickos/appdata/vault/db.kdbx"), big), "3 MB body arrives intact");
        ok(req(port, "PUT", "/myconnect/Docs/c.bin", C, Arrays.copyOf(big, 12345), true).code == 204 && files.get("/myconnect/Docs/c.bin").length == 12345, "chunked upload is re-sent with a length");
        ok(lastHead.get().contains("Content-Length: 12345"), "stick gets Content-Length, not chunked");
        Map<String, String> mv = new HashMap<>(C); mv.put("Destination", "http://127.0.0.1:" + port + "/myconnect/Docs/d.bin");
        Resp moved = req(port, "MOVE", "/myconnect/Docs/c.bin", mv, null, false);
        ok(moved.code == 201 && moved.text().equals("http://127.0.0.1/myconnect/Docs/d.bin") && files.containsKey("/myconnect/Docs/d.bin"), "MOVE Destination rewritten to the stick's address");
        ok(MessageDigest.isEqual(req(port, "GET", "/myconnect/stickos/appdata/vault/db.kdbx", C, null, false).body, big), "GET app data back");

        System.out.println("probe");
        StickProbe.Info i = StickProbe.probe(toStick, "127.0.0.1", 2000);
        ok(i != null && "D0:E4:0B:AA:BB:CC".equals(i.mac) && "Kitchen & Stick".equals(i.ssid) && "192.168.1.50".equals(i.homeIp) && "connected".equals(i.homeStatus) && i.homeEnabled, "settings.xml parsed (attributes, entities, MAC)");
        int closed; try (ServerSocket tmp = new ServerSocket(0)) { closed = tmp.getLocalPort(); }
        final int cp = closed;
        ok(StickProbe.probe((h, p, t) -> Dialer.DEFAULT.dial(h, cp, t), "127.0.0.1", 300) == null, "probe of a closed port returns null");
        ok(StickProbe.probe((h, p, t) -> Dialer.DEFAULT.dial(h, stickPort, t), "127.0.0.1", 300) != null && StickProbe.get(toStick, "127.0.0.1", "/nothing", 500, 1000) == null, "non-200 answers are rejected");
        ok(Json.str("a\"b\\c\n\u2028").equals("\"a\\\"b\\\\c\\n\\u2028\""), "JSON escaping");

        System.out.println("web login (through the home network)");
        loginOn = true;
        StickProbe.Info nl = StickProbe.probe(toStick, "127.0.0.1", 2000);
        ok(nl != null && nl.needsLogin && REALM.equals(nl.ssid), "probe without a login: recognised as a stick that wants one (realm = its Wi-Fi name)");
        StickProbe.Info li = StickProbe.probe(toStick, "127.0.0.1", 2000, "owner", "letmein");
        ok(li != null && !li.needsLogin && "D0:E4:0B:AA:BB:CC".equals(li.mac), "probe logs in with the right password");
        ok(StickProbe.probe(toStick, "127.0.0.1", 2000, "owner", "wrong").needsLogin, "wrong password still reports needsLogin");
        List<String> logins = new ArrayList<>();
        StickServer srv2 = new StickServer(new Bundle.Dir(www), tok, new StickServer.Policy() {
            public boolean isTrustedApp(String id) { return trusted.contains(id); }
            public boolean allowThirdParty() { return false; }
        }, new StickServer.Listener() {
            public void onUpstreamFailed(String why) { }
            public void onLoginRequired(String realm) { logins.add(realm); }
        }, new File(System.getProperty("java.io.tmpdir")));
        int port2 = srv2.start(0);
        srv2.setUpstream(toStick, "127.0.0.1", 80);
        ok(req(port2, "GET", "/settings.xml", C, null, false).code == 401 && logins.contains(REALM), "no login saved: 401 passes through and the app is told");
        srv2.setCredentials("owner", "letmein");
        ok(req(port2, "GET", "/settings.xml", C, null, false).text().contains("Kitchen"), "with the login: GET answered after the challenge");
        byte[] up2 = new byte[200_000]; new Random(2).nextBytes(up2);
        ok(req(port2, "PUT", "/myconnect/Docs/auth.bin", C, up2, false).code == 204 && MessageDigest.isEqual(files.get("/myconnect/Docs/auth.bin"), up2), "upload re-sent intact after a login challenge");
        ok(req(port2, "GET", "/myconnect/Docs/auth.bin", C, null, false).body.length == up2.length, "download with the login");
        srv2.setCredentials("owner", "wrong");
        ok(req(port2, "GET", "/settings.xml", C, null, false).code == 401, "wrong password: 401, no endless retry");
        srv2.stop();
        loginOn = false;

        System.out.println("stick unreachable mid-session");
        srv.setUpstream((h, p, t) -> { throw new ConnectException("gone"); }, "127.0.0.1", 80);
        ok(req(port, "GET", "/myconnect/", C, null, false).code == 502 && !failures.isEmpty(), "502 and the app is told to look again");

        srv.stop();
        System.out.println("server tests: " + passed + " checks passed");
    }
}
