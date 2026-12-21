package com.ashishkhokhar.stickos;

import android.content.Context;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;

import com.ashishkhokhar.stickos.core.Bundle;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.HashSet;
import java.util.Iterator;
import java.util.Set;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

/**
 * Keeps the built-in web code current without a new APK.
 *
 * Updates come from dist/catalog.json in the GitHub repo over HTTPS. Every package is checked against the SHA-256 in
 * the catalog before it is unpacked into a private folder ("overlay") that the local server reads before the APK's own
 * copy. Nothing is ever loaded from the stick. When a newer APK ships a newer copy, the older overlay copy is dropped.
 */
final class Updater {
    static final String CATALOG = "https://raw.githubusercontent.com/ashish-khokhar/sandisk-wireless-apps/main/dist/catalog.json";
    static final String MIRROR = "https://cdn.jsdelivr.net/gh/ashish-khokhar/sandisk-wireless-apps@main/dist/catalog.json";
    static final String RELEASES = "https://api.github.com/repos/ashish-khokhar/sandisk-wireless-apps/releases?per_page=20";

    interface Progress { void say(String text); }

    private final Context ctx;
    private final File overlay;
    private final Bundle.Dir overlayBundle;
    private volatile Set<String> trusted = new HashSet<>();

    Updater(Context ctx) {
        this.ctx = ctx.getApplicationContext();
        this.overlay = new File(this.ctx.getFilesDir(), "overlay");
        //noinspection ResultOfMethodCallIgnored
        overlay.mkdirs();
        this.overlayBundle = new Bundle.Dir(overlay);
        prune();
        refreshTrusted();
    }

    Bundle overlay() { return overlayBundle; }
    boolean isTrusted(String id) { return trusted.contains(id); }

    String appVersion() {
        try { PackageInfo p = ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0); return p.versionName; }
        catch (PackageManager.NameNotFoundException e) { return "?"; }
    }

    // ------------------------------------------------------------------ what's installed
    private JSONObject shipped() {
        try (InputStream in = ctx.getAssets().open("www/_app/bundle.json")) { return new JSONObject(new String(readAll(in), StandardCharsets.UTF_8)); }
        catch (IOException | JSONException e) { return new JSONObject(); }
    }

    private File versionsFile() { return new File(overlay, "versions.json"); }

    private synchronized JSONObject versions() {
        try (InputStream in = new java.io.FileInputStream(versionsFile())) { return new JSONObject(new String(readAll(in), StandardCharsets.UTF_8)); }
        catch (IOException | JSONException e) { return new JSONObject(); }
    }

    private synchronized void saveVersions(JSONObject v) throws IOException {
        File tmp = new File(overlay, "versions.json.tmp");
        try (OutputStream o = new FileOutputStream(tmp)) { o.write(v.toString().getBytes(StandardCharsets.UTF_8)); }
        if (!tmp.renameTo(versionsFile())) throw new IOException("could not save versions");
    }

    /** {version, core, apps:[{id,name,version,entry,icon,description}]}: the newest of shipped and downloaded. */
    synchronized JSONObject effective() {
        JSONObject out = new JSONObject();
        try {
            JSONObject ship = shipped(), v = versions();
            String core = ship.optString("core", "0.0.0");
            if (cmp(v.optString("core", "0.0.0"), core) > 0) core = v.optString("core");
            JSONObject apps = new JSONObject();
            JSONArray sa = ship.optJSONArray("apps");
            if (sa != null) for (int i = 0; i < sa.length(); i++) apps.put(sa.getJSONObject(i).getString("id"), sa.getJSONObject(i));
            JSONObject va = v.optJSONObject("apps");
            if (va != null) for (Iterator<String> it = va.keys(); it.hasNext(); ) {
                String id = it.next(); JSONObject m = va.getJSONObject(id); JSONObject s = apps.optJSONObject(id);
                if (s == null || cmp(m.optString("version"), s.optString("version")) > 0) apps.put(id, m);
            }
            JSONArray list = new JSONArray();
            for (Iterator<String> it = apps.keys(); it.hasNext(); ) list.put(apps.get(it.next()));
            out.put("version", appVersion()).put("core", core).put("apps", list);
        } catch (JSONException ignored) { }
        return out;
    }

    private void refreshTrusted() {
        Set<String> t = new HashSet<>();
        JSONArray a = effective().optJSONArray("apps");
        if (a != null) for (int i = 0; i < a.length(); i++) t.add(a.optJSONObject(i).optString("id"));
        trusted = t;
    }

    /** A newer APK may ship newer code than an earlier download: drop overlay copies that are no longer newer. */
    private synchronized void prune() {
        try {
            JSONObject ship = shipped(), v = versions();
            boolean changed = false;
            if (v.has("core") && cmp(v.getString("core"), ship.optString("core", "0.0.0")) <= 0) {
                File core = new File(overlay, "myconnect/stickos");
                File[] kids = core.listFiles();
                if (kids != null) for (File k : kids) if (!k.getName().equals("apps")) deleteTree(k);
                v.remove("core"); changed = true;
            }
            JSONObject va = v.optJSONObject("apps");
            JSONArray sa = ship.optJSONArray("apps");
            if (va != null && sa != null) for (int i = 0; i < sa.length(); i++) {
                JSONObject s = sa.getJSONObject(i); JSONObject m = va.optJSONObject(s.getString("id"));
                if (m != null && cmp(m.optString("version"), s.optString("version")) <= 0) {
                    deleteTree(new File(overlay, "myconnect/stickos/apps/" + s.getString("id")));
                    va.remove(s.getString("id")); changed = true;
                }
            }
            if (changed) saveVersions(v);
        } catch (JSONException | IOException ignored) { }
    }

    // ------------------------------------------------------------------ checking
    /** Compares the catalog (and the latest app release) with what's installed. Returns JSON for the settings screen. */
    String check() {
        JSONObject out = new JSONObject();
        try {
            JSONObject cat = new JSONObject(new String(fetchCatalogBytes(), StandardCharsets.UTF_8));
            JSONObject eff = effective();
            JSONObject core = cat.optJSONObject("core");
            if (core != null) out.put("core", new JSONObject().put("installed", eff.optString("core")).put("available", core.optString("version"))
                .put("update", cmp(core.optString("version"), eff.optString("core")) > 0));
            JSONArray have = eff.optJSONArray("apps"), apps = new JSONArray();
            JSONArray ca = cat.optJSONArray("apps");
            if (ca != null) for (int i = 0; i < ca.length(); i++) {
                JSONObject a = ca.getJSONObject(i); String inst = null;
                if (have != null) for (int j = 0; j < have.length(); j++) if (have.getJSONObject(j).optString("id").equals(a.optString("id"))) inst = have.getJSONObject(j).optString("version");
                apps.put(new JSONObject().put("id", a.optString("id")).put("name", a.optString("name")).put("available", a.optString("version"))
                    .put("installed", inst).put("isNew", inst == null).put("update", inst != null && cmp(a.optString("version"), inst) > 0));
            }
            out.put("apps", apps);
        } catch (IOException | JSONException e) {
            try { out.put("error", "Couldn't check for updates: " + e.getMessage() + ". Updates need internet (mobile data works while the phone is on the stick's Wi-Fi)."); } catch (JSONException ignored) { }
        }
        try {
            JSONArray rel = new JSONArray(new String(httpsGet(RELEASES, 2_000_000), StandardCharsets.UTF_8));
            for (int i = 0; i < rel.length(); i++) {
                JSONObject r = rel.getJSONObject(i);
                String tag = r.optString("tag_name");
                if (!tag.startsWith("app-v") || r.optBoolean("draft") || r.optBoolean("prerelease")) continue;
                String ver = tag.substring(5), url = r.optString("html_url");
                JSONArray as = r.optJSONArray("assets");
                if (as != null) for (int j = 0; j < as.length(); j++) if (as.getJSONObject(j).optString("name").endsWith(".apk")) url = as.getJSONObject(j).optString("browser_download_url");
                out.put("apk", new JSONObject().put("installed", appVersion()).put("available", ver).put("url", url).put("update", cmp(ver, appVersion()) > 0));
                break;
            }
        } catch (IOException | JSONException ignored) { /* release check is optional */ }
        return out.toString();
    }

    // ------------------------------------------------------------------ installing
    /** Installs one item ("core", an app id) or everything that's newer ("all"). */
    synchronized void install(String which, Progress p) throws IOException, JSONException {
        String catUrl = CATALOG;
        byte[] catBytes;
        try { catBytes = httpsGet(CATALOG, 1_000_000); } catch (IOException e) { catBytes = httpsGet(MIRROR, 1_000_000); catUrl = MIRROR; }
        JSONObject cat = new JSONObject(new String(catBytes, StandardCharsets.UTF_8));
        JSONObject eff = effective();
        JSONObject v = versions();
        int done = 0;
        JSONArray ca = cat.optJSONArray("apps");
        if (ca != null) for (int i = 0; i < ca.length(); i++) {
            JSONObject a = ca.getJSONObject(i); String id = a.getString("id");
            if (!which.equals(id) && !(which.equals("all") && newerThanInstalled(eff, id, a.getString("version")))) continue;
            p.say("Downloading " + a.optString("name", id) + " " + a.getString("version") + "\u2026");
            byte[] zip = download(catUrl, a.getString("file"), a.getString("sha256"));
            installApp(id, zip, v);
            done++;
        }
        JSONObject core = cat.optJSONObject("core");
        if (core != null && (which.equals("core") || (which.equals("all") && cmp(core.getString("version"), eff.optString("core")) > 0))) {
            p.say("Downloading StickOS " + core.getString("version") + "\u2026");
            byte[] zip = download(catUrl, core.getString("file"), core.getString("sha256"));
            installCore(zip);
            v.put("core", core.getString("version"));
            done++;
        }
        saveVersions(v);
        refreshTrusted();
        p.say(done == 0 ? "Nothing to update." : "Updated " + done + " item(s).");
    }

    private static boolean newerThanInstalled(JSONObject eff, String id, String ver) {
        JSONArray have = eff.optJSONArray("apps");
        if (have != null) for (int j = 0; j < have.length(); j++) {
            JSONObject h = have.optJSONObject(j);
            if (h != null && id.equals(h.optString("id"))) return cmp(ver, h.optString("version")) > 0;
        }
        return false; // new apps are installed one by one, on purpose
    }

    private byte[] download(String catUrl, String file, String sha256) throws IOException {
        String base = catUrl.substring(0, catUrl.lastIndexOf('/') + 1);
        byte[] b = httpsGet(base + file, 50_000_000);
        String got = sha256Hex(b);
        if (!got.equalsIgnoreCase(sha256)) throw new IOException(file + " failed its checksum check (got " + got.substring(0, 12) + "\u2026); not installed");
        return b;
    }

    private void installApp(String id, byte[] zip, JSONObject v) throws IOException, JSONException {
        if (!id.matches("^[a-z0-9][a-z0-9-]{1,31}$")) throw new IOException("bad app id " + id);
        File tmp = new File(overlay, "tmp-" + id);
        deleteTree(tmp);
        unzip(zip, tmp, null);
        File mf = new File(tmp, "manifest.json");
        JSONObject m;
        try (InputStream in = new java.io.FileInputStream(mf)) { m = new JSONObject(new String(readAll(in), StandardCharsets.UTF_8)); }
        if (!id.equals(m.optString("id"))) { deleteTree(tmp); throw new IOException("package is for " + m.optString("id") + ", not " + id); }
        File dest = new File(overlay, "myconnect/stickos/apps/" + id);
        //noinspection ResultOfMethodCallIgnored
        dest.getParentFile().mkdirs();
        deleteTree(dest);
        if (!tmp.renameTo(dest)) throw new IOException("could not move " + id + " into place");
        JSONObject apps = v.optJSONObject("apps");
        if (apps == null) { apps = new JSONObject(); v.put("apps", apps); }
        apps.put(id, new JSONObject().put("id", id).put("name", m.optString("name", id)).put("version", m.optString("version")).put("entry", m.optString("entry", "index.html"))
            .put("icon", m.optString("icon", "")).put("description", m.optString("description", "")));
    }

    private void installCore(byte[] zip) throws IOException {
        // the core zip holds stickos/...; it lands at myconnect/stickos/..., leaving the apps folder alone
        File tmp = new File(overlay, "tmp-core");
        deleteTree(tmp);
        unzip(zip, tmp, "stickos/");
        if (!new File(tmp, "launcher.html").isFile()) { deleteTree(tmp); throw new IOException("that isn't a StickOS core package"); }
        File dest = new File(overlay, "myconnect/stickos");
        //noinspection ResultOfMethodCallIgnored
        dest.mkdirs();
        moveInto(tmp, dest);
        deleteTree(tmp);
    }

    private static void moveInto(File from, File to) throws IOException {
        File[] kids = from.listFiles();
        if (kids == null) return;
        for (File k : kids) {
            if (k.getName().equals("apps")) continue;
            File d = new File(to, k.getName());
            if (k.isDirectory()) { //noinspection ResultOfMethodCallIgnored
                d.mkdirs(); moveInto(k, d); }
            else { //noinspection ResultOfMethodCallIgnored
                d.delete(); if (!k.renameTo(d)) throw new IOException("could not place " + d.getName()); }
        }
    }

    /** Unzips into dir. With a prefix, only entries under it are kept (prefix stripped). Rejects path tricks. */
    private static void unzip(byte[] zip, File dir, String prefix) throws IOException {
        //noinspection ResultOfMethodCallIgnored
        dir.mkdirs();
        String root = dir.getCanonicalPath() + File.separator;
        try (ZipInputStream z = new ZipInputStream(new java.io.ByteArrayInputStream(zip))) {
            ZipEntry e;
            while ((e = z.getNextEntry()) != null) {
                String name = e.getName();
                if (prefix != null) { if (!name.startsWith(prefix)) continue; name = name.substring(prefix.length()); }
                if (name.isEmpty() || e.isDirectory()) continue;
                File f = new File(dir, name);
                if (!f.getCanonicalPath().startsWith(root)) throw new IOException("bad path in package: " + e.getName());
                //noinspection ResultOfMethodCallIgnored
                f.getParentFile().mkdirs();
                try (OutputStream o = new FileOutputStream(f)) { byte[] b = new byte[65536]; int n; while ((n = z.read(b)) > 0) o.write(b, 0, n); }
            }
        }
    }

    // ------------------------------------------------------------------ network
    private byte[] fetchCatalogBytes() throws IOException {
        try { return httpsGet(CATALOG, 1_000_000); } catch (IOException e) { return httpsGet(MIRROR, 1_000_000); }
    }

    /** HTTPS GET over a network that actually has internet (not the stick's Wi-Fi). */
    private byte[] httpsGet(String url, int max) throws IOException {
        Network net = internetNetwork();
        URL u = new URL(url + (url.contains("?") ? "&" : "?") + "t=" + System.currentTimeMillis());
        HttpURLConnection c = (HttpURLConnection) (net != null ? net.openConnection(u) : u.openConnection());
        c.setConnectTimeout(10_000); c.setReadTimeout(30_000);
        c.setRequestProperty("User-Agent", "StickOS-Android/" + appVersion());
        c.setRequestProperty("Accept", "application/json, application/octet-stream, */*");
        try {
            int code = c.getResponseCode();
            if (code != 200) throw new IOException("HTTP " + code + " from " + u.getHost());
            try (InputStream in = c.getInputStream()) {
                ByteArrayOutputStream b = new ByteArrayOutputStream(); byte[] buf = new byte[65536]; int n;
                while ((n = in.read(buf)) > 0) { b.write(buf, 0, n); if (b.size() > max) throw new IOException("download too large"); }
                return b.toByteArray();
            }
        } finally { c.disconnect(); }
    }

    private Network internetNetwork() {
        ConnectivityManager cm = (ConnectivityManager) ctx.getSystemService(Context.CONNECTIVITY_SERVICE);
        Network best = null;
        for (Network n : cm.getAllNetworks()) {
            NetworkCapabilities c = cm.getNetworkCapabilities(n);
            if (c == null || !c.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)) continue;
            if (c.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)) return n;
            if (best == null) best = n;
        }
        return best;
    }

    // ------------------------------------------------------------------ small helpers
    static int cmp(String a, String b) {
        String[] x = (a == null ? "0" : a).split("[.-]"), y = (b == null ? "0" : b).split("[.-]");
        for (int i = 0; i < 3; i++) {
            int p = i < x.length ? num(x[i]) : 0, q = i < y.length ? num(y[i]) : 0;
            if (p != q) return p < q ? -1 : 1;
        }
        return 0;
    }
    private static int num(String s) { try { return Integer.parseInt(s.replaceAll("\\D.*", "")); } catch (NumberFormatException e) { return 0; } }

    static String sha256Hex(byte[] b) {
        try {
            byte[] d = MessageDigest.getInstance("SHA-256").digest(b);
            StringBuilder s = new StringBuilder();
            for (byte x : d) s.append(String.format("%02x", x));
            return s.toString();
        } catch (java.security.NoSuchAlgorithmException e) { throw new IllegalStateException(e); }
    }

    private static byte[] readAll(InputStream in) throws IOException {
        ByteArrayOutputStream b = new ByteArrayOutputStream(); byte[] buf = new byte[65536]; int n;
        while ((n = in.read(buf)) > 0) b.write(buf, 0, n);
        return b.toByteArray();
    }

    private static void deleteTree(File f) {
        if (f == null || !f.exists()) return;
        File[] kids = f.listFiles();
        if (kids != null) for (File k : kids) deleteTree(k);
        //noinspection ResultOfMethodCallIgnored
        f.delete();
    }
}
