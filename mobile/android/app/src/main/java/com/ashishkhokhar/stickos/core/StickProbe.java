package com.ashishkhokhar.stickos.core;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Asks an address "are you a SanDisk Connect stick?" by reading its /settings.xml. */
public final class StickProbe {
    private StickProbe() {}

    /** What a stick said about itself. */
    public static final class Info {
        public String host;        // address we reached it at
        public String mac;         // <serial> is really the MAC address
        public String ssid;        // its own Wi-Fi name
        public String model;
        public String firmware;
        public String homeIp;      // address on the home network, if it has joined one
        public String homeStatus;
        public boolean homeEnabled;
        public String security;    // own Wi-Fi security: none / wpa / wep
        public boolean needsLogin; // answered 401: its web login is on, and we have no (or the wrong) user/password

        public String toJson() {
            return "{" + Json.kv("host", host) + "," + Json.kv("mac", mac) + "," + Json.kv("ssid", ssid) + "," + Json.kv("model", model) + ","
                + Json.kv("firmware", firmware) + "," + Json.kv("homeIp", homeIp) + "," + Json.kv("homeStatus", homeStatus) + ","
                + "\"homeEnabled\":" + homeEnabled + ",\"needsLogin\":" + needsLogin + "," + Json.kv("security", security) + "}";
        }
    }

    /** One HTTP answer. */
    public static final class Resp {
        public int status; public String head; public byte[] body;
        public String header(String name) {
            for (String l : head.split("\r\n")) { int c = l.indexOf(':'); if (c > 0 && l.substring(0, c).trim().equalsIgnoreCase(name)) return l.substring(c + 1).trim(); }
            return null;
        }
    }

    /** Minimal GET over a given network, optionally with an Authorization header. Null on network errors. */
    public static Resp request(Dialer dialer, String host, String path, int timeoutMs, int maxBytes, String authorization) {
        try (Socket s = dialer.dial(host, 80, timeoutMs)) {
            s.setSoTimeout(timeoutMs * 2);
            OutputStream out = s.getOutputStream();
            out.write(("GET " + path + " HTTP/1.1\r\nHost: " + host + "\r\nConnection: close\r\nCache-Control: no-cache\r\n"
                + (authorization != null ? "Authorization: " + authorization + "\r\n" : "") + "\r\n").getBytes(StandardCharsets.ISO_8859_1));
            out.flush();
            InputStream in = s.getInputStream();
            ByteArrayOutputStream buf = new ByteArrayOutputStream();
            byte[] b = new byte[8192]; int n;
            while ((n = in.read(b)) > 0) { buf.write(b, 0, n); if (buf.size() > maxBytes) return null; }
            byte[] all = buf.toByteArray();
            int split = indexOf(all, "\r\n\r\n".getBytes(StandardCharsets.ISO_8859_1));
            if (split < 0) return null;
            Resp r = new Resp();
            r.head = new String(all, 0, split, StandardCharsets.ISO_8859_1);
            if (!r.head.startsWith("HTTP/1.")) return null;
            r.status = Integer.parseInt(r.head.substring(9, 12));
            r.body = new byte[all.length - split - 4];
            System.arraycopy(all, split + 4, r.body, 0, r.body.length);
            if (r.head.toLowerCase().contains("transfer-encoding: chunked")) r.body = unchunk(r.body);
            return r;
        } catch (IOException | RuntimeException e) {
            return null;
        }
    }

    /** Body of a 200 answer, or null. */
    public static byte[] get(Dialer dialer, String host, String path, int timeoutMs, int maxBytes) {
        Resp r = request(dialer, host, path, timeoutMs, maxBytes, null);
        return r != null && r.status == 200 ? r.body : null;
    }

    public static Info probe(Dialer dialer, String host, int timeoutMs) { return probe(dialer, host, timeoutMs, null, null); }

    /**
     * Stick info if host answers like a stick, else null. With its web login on (through the home network) the stick
     * answers 401: with a user/password we log in; without (or with a wrong one) the result is marked needsLogin and
     * its ssid is the login realm, which is the stick's Wi-Fi name.
     */
    public static Info probe(Dialer dialer, String host, int timeoutMs, String user, String password) {
        Resp r = request(dialer, host, "/settings.xml", timeoutMs, 256 * 1024, null);
        if (r == null) return null;
        if (r.status == 401) {
            Digest.Challenge ch = Digest.parse(r.header("WWW-Authenticate"));
            if (ch == null || ch.realm.isEmpty()) return null;
            if (user != null && password != null) {
                Resp r2 = request(dialer, host, "/settings.xml", timeoutMs, 256 * 1024, Digest.authorization(ch, "GET", "/settings.xml", user, password));
                if (r2 != null && r2.status == 200) return parse(new String(r2.body, StandardCharsets.UTF_8), host);
            }
            Info i = new Info();
            i.host = host; i.ssid = ch.realm; i.needsLogin = true;
            return i;
        }
        return r.status == 200 ? parse(new String(r.body, StandardCharsets.UTF_8), host) : null;
    }

    static Info parse(String x, String host) {
        // a stick's settings always carry these; a random web server won't
        if (!x.contains("<ssid") || !(x.contains("<serial") || x.contains("<version"))) return null;
        Info i = new Info();
        i.host = host;
        i.mac = norm(tag(x, "serial"));
        i.ssid = tag(x, "ssid");
        i.model = tag(x, "model");
        i.firmware = tag(x, "version");
        i.security = tag(x, "security");
        String client = element(x, "client");
        if (client != null) {
            i.homeIp = firstNonEmpty(attr(client, "ip"), tag(client, "ip"));
            i.homeStatus = firstNonEmpty(attr(client, "status"), tag(client, "status"));
            if ("0.0.0.0".equals(i.homeIp)) i.homeIp = null;
        }
        String side = element(x, "sidelink");
        i.homeEnabled = side != null && ("true".equals(tag(side, "enabled")) || "true".equals(attr(side, "enabled")));
        return i;
    }

    /** Checks every address of a /24 in parallel; first stick found that `accept` agrees with. */
    public static Info scanSubnet(Dialer dialer, String ownIp, java.util.function.Predicate<Info> accept, int timeoutMs, int threads, String user, String password) {
        String[] p = ownIp.split("\\.");
        if (p.length != 4) return null;
        String base = p[0] + "." + p[1] + "." + p[2] + ".";
        List<String> hosts = new ArrayList<>();
        for (int i = 1; i < 255; i++) if (!(base + i).equals(ownIp)) hosts.add(base + i);
        AtomicReference<Info> found = new AtomicReference<>();
        ExecutorService pool = Executors.newFixedThreadPool(threads);
        for (String h : hosts) pool.execute(() -> {
            if (found.get() != null) return;
            Info i = probe(dialer, h, timeoutMs, user, password);
            if (i != null && accept.test(i)) found.compareAndSet(null, i);
        });
        pool.shutdown();
        try {
            long end = System.currentTimeMillis() + timeoutMs * 4L * (hosts.size() / threads + 2);
            while (!pool.isTerminated() && found.get() == null && System.currentTimeMillis() < end) pool.awaitTermination(100, TimeUnit.MILLISECONDS);
        } catch (InterruptedException e) { Thread.currentThread().interrupt(); }
        pool.shutdownNow();
        return found.get();
    }

    // ---- tiny XML helpers (settings.xml is small and flat enough) ----
    static String tag(String x, String name) {
        Matcher m = Pattern.compile("<" + name + "(\\s[^>]*)?>([^<]*)</" + name + ">").matcher(x);
        return m.find() ? xmlUnescape(m.group(2).trim()) : null;
    }
    static String element(String x, String name) {
        Matcher m = Pattern.compile("<" + name + "(\\s[^>]*)?(/>|>([\\s\\S]*?)</" + name + ">)").matcher(x);
        return m.find() ? m.group(0) : null;
    }
    static String attr(String el, String name) {
        Matcher m = Pattern.compile("^<[^>]*\\s" + name + "=\"([^\"]*)\"").matcher(el);
        return m.find() ? xmlUnescape(m.group(1)) : null;
    }
    static String xmlUnescape(String s) {
        return s.replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"").replace("&apos;", "'").replace("&amp;", "&");
    }
    static String norm(String mac) { return mac == null ? null : mac.trim().toUpperCase(); }
    static String firstNonEmpty(String a, String b) { return a != null && !a.isEmpty() ? a : (b != null && !b.isEmpty() ? b : null); }
    static int indexOf(byte[] a, byte[] pat) {
        outer: for (int i = 0; i <= a.length - pat.length; i++) { for (int j = 0; j < pat.length; j++) if (a[i + j] != pat[j]) continue outer; return i; }
        return -1;
    }
    static byte[] unchunk(byte[] b) {
        ByteArrayOutputStream out = new ByteArrayOutputStream(); int p = 0;
        while (p < b.length) {
            int eol = p; while (eol + 1 < b.length && !(b[eol] == '\r' && b[eol + 1] == '\n')) eol++;
            int len; try { len = Integer.parseInt(new String(b, p, eol - p, StandardCharsets.ISO_8859_1).split(";")[0].trim(), 16); } catch (NumberFormatException e) { break; }
            if (len == 0) break;
            int start = eol + 2; if (start + len > b.length) break;
            out.write(b, start, len); p = start + len + 2;
        }
        return out.toByteArray();
    }
}
