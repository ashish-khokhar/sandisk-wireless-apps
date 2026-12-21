package com.ashishkhokhar.stickos.core;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * HTTP Digest (RFC 2617, MD5, qop=auth): the stick's "web login", which it asks for when reached through the home
 * network. The realm is the stick's Wi-Fi name; the old SanDisk app's user was "owner".
 */
public final class Digest {
    /** What the stick sent in WWW-Authenticate. */
    public static final class Challenge {
        public final String realm, nonce, opaque, qop, algorithm;
        private final AtomicInteger nc = new AtomicInteger();
        Challenge(String realm, String nonce, String opaque, String qop, String algorithm) {
            this.realm = realm; this.nonce = nonce; this.opaque = opaque; this.qop = qop; this.algorithm = algorithm;
        }
    }

    private Digest() {}
    private static final SecureRandom RNG = new SecureRandom();

    /** Parses a WWW-Authenticate header; null unless it is a Digest challenge. */
    public static Challenge parse(String header) {
        if (header == null || !header.trim().regionMatches(true, 0, "Digest", 0, 6)) return null;
        Map<String, String> p = new HashMap<>();
        Matcher m = Pattern.compile("(\\w+)\\s*=\\s*(\"([^\"]*)\"|([^,\\s]*))").matcher(header.trim().substring(6));
        while (m.find()) p.put(m.group(1).toLowerCase(Locale.ROOT), m.group(3) != null ? m.group(3) : m.group(4));
        if (p.get("nonce") == null) return null;
        return new Challenge(p.getOrDefault("realm", ""), p.get("nonce"), p.get("opaque"), p.get("qop"), p.get("algorithm"));
    }

    /** The Authorization header value for one request. */
    public static String authorization(Challenge c, String method, String uri, String user, String password) {
        String ha1 = md5(user + ":" + c.realm + ":" + password);
        String ha2 = md5(method + ":" + uri);
        boolean qopAuth = c.qop != null && c.qop.toLowerCase(Locale.ROOT).contains("auth");
        StringBuilder h = new StringBuilder("Digest username=\"").append(user).append("\", realm=\"").append(c.realm)
            .append("\", nonce=\"").append(c.nonce).append("\", uri=\"").append(uri).append("\", algorithm=MD5");
        if (qopAuth) {
            String nc = String.format("%08x", c.nc.incrementAndGet());
            byte[] r = new byte[8]; RNG.nextBytes(r);
            String cnonce = hex(r);
            h.append(", qop=auth, nc=").append(nc).append(", cnonce=\"").append(cnonce).append('"')
             .append(", response=\"").append(md5(ha1 + ":" + c.nonce + ":" + nc + ":" + cnonce + ":auth:" + ha2)).append('"');
        } else {
            h.append(", response=\"").append(md5(ha1 + ":" + c.nonce + ":" + ha2)).append('"');
        }
        if (c.opaque != null) h.append(", opaque=\"").append(c.opaque).append('"');
        return h.toString();
    }

    static String md5(String s) {
        try { return hex(MessageDigest.getInstance("MD5").digest(s.getBytes(StandardCharsets.ISO_8859_1))); }
        catch (java.security.NoSuchAlgorithmException e) { throw new IllegalStateException(e); }
    }
    static String hex(byte[] b) { StringBuilder s = new StringBuilder(); for (byte x : b) s.append(String.format("%02x", x)); return s.toString(); }
}
