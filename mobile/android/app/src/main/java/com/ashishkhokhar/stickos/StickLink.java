package com.ashishkhokhar.stickos;

import android.annotation.SuppressLint;
import android.content.Context;
import android.content.SharedPreferences;
import android.net.ConnectivityManager;
import android.net.LinkAddress;
import android.net.LinkProperties;
import android.net.MacAddress;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.NetworkRequest;
import android.net.RouteInfo;
import android.net.nsd.NsdManager;
import android.net.nsd.NsdServiceInfo;
import android.net.wifi.WifiConfiguration;
import android.net.wifi.WifiManager;
import android.net.wifi.WifiNetworkSpecifier;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;

import com.ashishkhokhar.stickos.core.Dialer;
import com.ashishkhokhar.stickos.core.Json;
import com.ashishkhokhar.stickos.core.StickProbe;
import com.ashishkhokhar.stickos.core.StickServer;

import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

/**
 * Finds the stick and keeps a route to it.
 *
 * Order, every time the app needs the stick:
 *  1. Already on the stick's own Wi-Fi?          (a Wi-Fi network whose gateway is 172.25.63.1 and answers as our stick)
 *  2. On the home network?                        last known address, then mDNS (_airstash._tcp), then a scan of the /24
 *  3. Otherwise join the stick's Wi-Fi:          Android 10+: a WifiNetworkSpecifier request. Android shows a one-tap
 *     "Connect" sheet listing only matching networks (by saved name, or by SanDisk's hardware prefix on first setup),
 *     the connection is just for this app, and the phone keeps mobile data for everything else. Older Android: the
 *     network is added and joined directly.
 *
 * All traffic to the stick goes through the Network object we found (its own socket factory), so it works whichever
 * network the rest of the phone uses.
 */
final class StickLink implements StickServer.Listener {
    interface Observer {
        void onState(String json);
        /** Android refused to join a network for lack of a permission: ask the user, then call join again. */
        default void needsWifiPermission() { }
    }

    static final String STICK_GATEWAY = "172.25.63.1";
    private static final String SERVICE = "_airstash._tcp";

    private final Context ctx;
    private final ConnectivityManager cm;
    private final WifiManager wm;
    private final SharedPreferences prefs;
    private final SecretStore secrets;
    private final StickServer server;
    private final Observer observer;
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private final Handler main = new Handler(Looper.getMainLooper());

    private volatile int gen;
    private volatile String phase = "idle", via, host, message;
    private volatile StickProbe.Info info;
    private final List<String[]> steps = Collections.synchronizedList(new ArrayList<>());
    private volatile Network current;
    private ConnectivityManager.NetworkCallback joinCb, watchCb;
    private volatile long lastFailCheck;

    StickLink(Context ctx, StickServer server, Observer observer) {
        this.ctx = ctx.getApplicationContext();
        this.cm = (ConnectivityManager) this.ctx.getSystemService(Context.CONNECTIVITY_SERVICE);
        this.wm = (WifiManager) this.ctx.getSystemService(Context.WIFI_SERVICE);
        this.prefs = this.ctx.getSharedPreferences("stick", Context.MODE_PRIVATE);
        this.secrets = new SecretStore(this.ctx);
        this.server = server;
        this.observer = observer;
        server.setCredentials(webUser(), webPass());
    }

    // ------------------------------------------------------------------ public API (called from the JS bridge)
    boolean isConnected() { return "connected".equals(phase); }
    boolean allowThirdParty() { return prefs.getBoolean("allowThird", false); }
    void setAllowThirdParty(boolean b) { prefs.edit().putBoolean("allowThird", b).apply(); emit(); }
    String phase() { return phase; }

    void setup(String ssid, String password) {
        prefs.edit().putBoolean("setup", true).putString("ssid", empty(ssid) ? null : ssid).apply();
        secrets.put("wifi", password);
        search(true);
    }

    void saveWifi(String ssid, String password, boolean changePassword) {
        prefs.edit().putString("ssid", empty(ssid) ? null : ssid).apply();
        if (changePassword) secrets.put("wifi", password);
        emit();
    }

    void setPassword(String password) { secrets.put("wifi", password); server.setCredentials(webUser(), webPass()); emit(); }

    // The stick's web login (HTTP Digest), asked for when it is reached through the home network. Until one is saved
    // we try the stick's Wi-Fi password with user "owner", which is what the old SanDisk app set up.
    private String webUser() { String u = secrets.get("webUser"); return u != null ? u : "owner"; }
    private String webPass() { String p = secrets.get("webPass"); return p != null ? p : secrets.get("wifi"); }
    void saveWebLogin(String user, String password) {
        secrets.put("webUser", empty(user) ? null : user.trim());
        secrets.put("webPass", password);
        server.setCredentials(webUser(), webPass());
        search(true);
    }
    @Override public void onLoginRequired(String realm) {
        if (!isConnected()) return;
        message = "The stick asked for its web login" + (empty(realm) ? "." : " (\u201C" + realm + "\u201D).") + " Enter the user name and password set in Stick Manager \u2192 Device \u2192 Web login.";
        setPhase("needsLogin");
    }

    void forget() {
        gen++;
        releaseJoin();
        server.setUpstream(null, null, 80);
        prefs.edit().clear().apply();
        secrets.clear();
        server.setCredentials(null, null);
        current = null; info = null; via = null; host = null; message = null;
        setPhase("idle");
    }

    void cancel() {
        gen++;
        releaseJoin();
        message = "Cancelled.";
        if (!isConnected()) setPhase("notFound");
    }

    /** Looks for the stick. autoJoin: if it isn't on this network, go straight to joining its Wi-Fi. */
    void search(boolean autoJoin) {
        if (!prefs.getBoolean("setup", false)) { setPhase("idle"); return; }
        final int g = ++gen;
        worker.execute(() -> doSearch(g, autoJoin));
    }

    void join(String passwordOverride) {
        final int g = ++gen;
        worker.execute(() -> doJoin(g, empty(passwordOverride) ? null : passwordOverride));
    }

    void shutdown() { gen++; releaseJoin(); unwatch(); worker.shutdownNow(); }

    // ------------------------------------------------------------------ the search
    private void doSearch(int g, boolean autoJoin) {
        steps.clear(); message = null;
        setPhase("searching");
        String wantMac = prefs.getString("mac", null);

        // 1. a Wi-Fi network that is the stick's own (joined by hand, or by us earlier)
        step("Checking the stick's own Wi-Fi", "on");
        for (Network n : cm.getAllNetworks()) {
            if (g != gen) return;
            NetworkCapabilities c = cm.getNetworkCapabilities(n);
            if (c == null || !c.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) continue;
            String gw = gateway(cm.getLinkProperties(n));
            if (!STICK_GATEWAY.equals(gw)) continue;
            StickProbe.Info i = StickProbe.probe(dialer(n), gw, 2500, webUser(), webPass());
            if (matches(i, wantMac)) { stepDone(); connected(g, n, gw, "stick", i); return; }
        }
        stepFail();

        // 2. the home network
        Network act = cm.getActiveNetwork();
        NetworkCapabilities ac = act == null ? null : cm.getNetworkCapabilities(act);
        LinkProperties alp = act == null ? null : cm.getLinkProperties(act);
        boolean lan = ac != null && (ac.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) || ac.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET));
        if (lan && !STICK_GATEWAY.equals(gateway(alp))) {
            Dialer d = dialer(act);
            String last = prefs.getString("homeIp", null);
            if (last != null) {
                step("Trying its last home address " + last, "on");
                StickProbe.Info i = StickProbe.probe(d, last, 2000, webUser(), webPass());
                if (g != gen) return;
                if (matches(i, wantMac)) { stepDone(); connected(g, act, last, "home", i); return; }
                stepFail();
            }
            step("Looking for it on your home Wi-Fi", "on");
            for (String h : discover(g, 4000)) {
                if (g != gen) return;
                StickProbe.Info i = StickProbe.probe(d, h, 2000, webUser(), webPass());
                if (matches(i, wantMac)) { stepDone(); connected(g, act, h, "home", i); return; }
            }
            stepFail();
            String own = ownIpv4(alp);
            if (own != null) {
                step("Checking every address on " + own.substring(0, own.lastIndexOf('.')) + ".x", "on");
                StickProbe.Info i = StickProbe.scanSubnet(d, own, x -> matches(x, wantMac), 700, 32, webUser(), webPass());
                if (g != gen) return;
                if (i != null) { stepDone(); connected(g, act, i.host, "home", i); return; }
                stepFail();
            }
        } else {
            step("Home Wi-Fi: the phone isn't on a Wi-Fi network", "fail");
        }
        if (g != gen) return;

        // 3. join its own Wi-Fi
        if (autoJoin) doJoin(g, null);
        else { message = "Your stick isn't on this network."; setPhase("notFound"); }
    }

    private void doJoin(int g, String passwordOverride) {
        if (g != gen) return;
        String ssid = prefs.getString("ssid", null);
        String pw = passwordOverride != null ? passwordOverride : secrets.get("wifi");
        step("Joining " + (ssid != null ? "\u201C" + ssid + "\u201D" : "the stick's Wi-Fi"), "on");
        setPhase("joining");
        if (Build.VERSION.SDK_INT >= 29) joinModern(g, ssid, pw, passwordOverride != null);
        else joinLegacy(g, ssid, pw, passwordOverride != null);
    }

    @android.annotation.TargetApi(29)
    private void joinModern(int g, String ssid, String pw, boolean savePw) {
        WifiNetworkSpecifier.Builder b = new WifiNetworkSpecifier.Builder();
        if (!empty(ssid)) b.setSsid(ssid);
        // First setup: no name yet. SanDisk/AirStash sticks use D0:E4:0B or D2:E4:0B hardware addresses; the mask
        // matches both, so Android only lists sticks.
        else b.setBssidPattern(MacAddress.fromString("d0:e4:0b:00:00:00"), MacAddress.fromString("fd:ff:ff:00:00:00"));
        if (!empty(pw)) b.setWpa2Passphrase(pw);
        NetworkRequest req = new NetworkRequest.Builder()
            .addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
            .removeCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
            .setNetworkSpecifier(b.build())
            .build();
        main.post(() -> {
            releaseJoin();
            joinCb = new ConnectivityManager.NetworkCallback() {
                @Override public void onAvailable(Network n) { worker.execute(() -> afterJoin(g, n, savePw ? pw : null)); }
                @Override public void onUnavailable() {
                    if (g != gen) return;
                    stepFail();
                    message = empty(ssid)
                        ? "No stick joined. If it has a Wi-Fi password, enter it and try again. If it still isn't listed, type its Wi-Fi name in Settings."
                        : "Couldn't join \u201C" + ssid + "\u201D. Is the stick on and nearby, and is the password right?";
                    setPhase("notFound");
                }
                @Override public void onLost(Network n) { if (n.equals(current)) lost("The stick's Wi-Fi dropped."); }
            };
            try { cm.requestNetwork(req, joinCb, 90_000); }
            catch (SecurityException e) {
                // some Android 13+ builds want the "nearby Wi-Fi devices" permission for this
                joinCb = null; stepFail(); message = "Android needs permission to connect to nearby Wi-Fi devices."; setPhase("notFound");
                observer.needsWifiPermission();
            }
            catch (RuntimeException e) { joinCb = null; message = "Android refused the Wi-Fi request: " + e.getMessage(); setPhase("notFound"); }
        });
    }

    @SuppressWarnings("deprecation")
    @SuppressLint("MissingPermission")
    private void joinLegacy(int g, String ssid, String pw, boolean savePw) {
        if (empty(ssid)) {
            stepFail();
            message = "This Android version can't search for the stick by itself. Enter the stick's Wi-Fi name in Settings, or join it in Android's Wi-Fi settings and come back.";
            setPhase("notFound");
            return;
        }
        WifiConfiguration conf = new WifiConfiguration();
        conf.SSID = "\"" + ssid + "\"";
        if (!empty(pw)) conf.preSharedKey = "\"" + pw + "\"";
        else conf.allowedKeyManagement.set(WifiConfiguration.KeyMgmt.NONE);
        int id = wm.addNetwork(conf);
        if (id == -1) {
            List<WifiConfiguration> known = wm.getConfiguredNetworks();
            if (known != null) for (WifiConfiguration c : known) if (conf.SSID.equals(c.SSID)) { id = c.networkId; break; }
        }
        if (id == -1) { stepFail(); message = "Android wouldn't add the stick's Wi-Fi. Join it in Android's Wi-Fi settings, then come back."; setPhase("notFound"); return; }
        wm.enableNetwork(id, true);
        wm.reconnect();
        long end = System.currentTimeMillis() + 30_000;
        while (System.currentTimeMillis() < end && g == gen) {
            sleep(1500);
            for (Network n : cm.getAllNetworks()) {
                NetworkCapabilities c = cm.getNetworkCapabilities(n);
                if (c == null || !c.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) continue;
                String gw = gateway(cm.getLinkProperties(n));
                if (!STICK_GATEWAY.equals(gw)) continue;
                StickProbe.Info i = StickProbe.probe(dialer(n), gw, 2500, webUser(), webPass());
                if (i != null) { if (savePw) secrets.put("wifi", pw); stepDone(); connected(g, n, gw, "stick", i); watchDefault(); return; }
            }
        }
        if (g != gen) return;
        stepFail();
        message = "Couldn't join \u201C" + ssid + "\u201D. Check the stick is on and the password is right.";
        setPhase("notFound");
    }

    private void afterJoin(int g, Network n, String pwToSave) {
        if (g != gen) return;
        // the link can need a moment before it has an address
        for (int tries = 0; tries < 8 && g == gen; tries++) {
            String gw = gateway(cm.getLinkProperties(n));
            if (gw == null) gw = STICK_GATEWAY;
            StickProbe.Info i = StickProbe.probe(dialer(n), gw, 2500, webUser(), webPass());
            if (i != null) {
                if (pwToSave != null) secrets.put("wifi", pwToSave);
                stepDone();
                connected(g, n, gw, "stick", i);
                return;
            }
            sleep(1000);
        }
        if (g != gen) return;
        stepFail();
        message = "Joined a Wi-Fi network, but no stick answered on it.";
        releaseJoin();
        setPhase("notFound");
    }

    private void connected(int g, Network n, String h, String how, StickProbe.Info i) {
        if (g != gen) return;
        current = n; via = how; host = h; info = i; message = null;
        server.setUpstream(dialer(n), h, 80);
        SharedPreferences.Editor e = prefs.edit().putBoolean("setup", true);
        if (i.mac != null) e.putString("mac", i.mac);
        if (i.ssid != null && !i.needsLogin) e.putString("ssid", i.ssid);           // learn its Wi-Fi name, so next time we ask for exactly that network
        if ("home".equals(how)) e.putString("homeIp", h);
        else if (i.homeIp != null) e.putString("homeIp", i.homeIp);
        e.apply();
        if ("home".equals(how)) { releaseJoin(); watchDefault(); }
        if (i.needsLogin) {
            message = "Found your stick on the home network, but it asks for its web login. Enter the user name and password set in Stick Manager \u2192 Device \u2192 Web login.";
            setPhase("needsLogin");
            return;
        }
        setPhase("connected");
    }

    private void lost(String why) {
        if (!isConnected()) return;
        server.setUpstream(null, null, 80);
        current = null; message = why;
        setPhase("lost");
        main.postDelayed(() -> { if ("lost".equals(phase)) search(true); }, 1500);
    }

    /** The local server says a request to the stick failed: check before declaring it lost (one bad request is normal for this stick). */
    @Override public void onUpstreamFailed(String why) {
        long now = System.currentTimeMillis();
        if (now - lastFailCheck < 5000) return;
        lastFailCheck = now;
        final Network n = current; final String h = host;
        if (n == null || h == null) return;
        worker.execute(() -> {
            for (int t = 0; t < 3; t++) { if (StickProbe.probe(dialer(n), h, 2500, webUser(), webPass()) != null) return; sleep(800); }
            lost("The stick stopped answering.");
        });
    }

    // ------------------------------------------------------------------ discovery helpers
    /** mDNS: the stick advertises _airstash._tcp on the home network (that's how the old SanDisk app found it). */
    @SuppressWarnings("deprecation")
    private List<String> discover(int g, long waitMs) {
        List<String> hosts = Collections.synchronizedList(new ArrayList<>());
        NsdManager nsd = (NsdManager) ctx.getSystemService(Context.NSD_SERVICE);
        if (nsd == null) return hosts;
        List<NsdServiceInfo> found = Collections.synchronizedList(new ArrayList<>());
        WifiManager.MulticastLock lock = wm.createMulticastLock("stickos");
        lock.setReferenceCounted(false);
        NsdManager.DiscoveryListener dl = new NsdManager.DiscoveryListener() {
            @Override public void onStartDiscoveryFailed(String t, int e) { }
            @Override public void onStopDiscoveryFailed(String t, int e) { }
            @Override public void onDiscoveryStarted(String t) { }
            @Override public void onDiscoveryStopped(String t) { }
            @Override public void onServiceFound(NsdServiceInfo s) { found.add(s); }
            @Override public void onServiceLost(NsdServiceInfo s) { }
        };
        try {
            lock.acquire();
            nsd.discoverServices(SERVICE, NsdManager.PROTOCOL_DNS_SD, dl);
            long end = System.currentTimeMillis() + waitMs;
            while (System.currentTimeMillis() < end && g == gen && found.isEmpty()) sleep(200);
            if (!found.isEmpty()) sleep(500); // let a second answer arrive
            try { nsd.stopServiceDiscovery(dl); } catch (RuntimeException ignored) { }
            for (NsdServiceInfo s : new ArrayList<>(found)) {
                if (g != gen) break;
                CountDownLatch latch = new CountDownLatch(1);
                try {
                    nsd.resolveService(s, new NsdManager.ResolveListener() {
                        @Override public void onResolveFailed(NsdServiceInfo si, int e) { latch.countDown(); }
                        @Override public void onServiceResolved(NsdServiceInfo r) {
                            InetAddress a = r.getHost();
                            if (a instanceof Inet4Address) hosts.add(a.getHostAddress());
                            latch.countDown();
                        }
                    });
                    latch.await(3, TimeUnit.SECONDS);
                } catch (RuntimeException | InterruptedException ignored) { }
            }
        } finally {
            lock.release();
        }
        return hosts;
    }

    /** Our stick? By MAC once known; a stick that only showed its login prompt is matched by its realm (its Wi-Fi name). */
    private boolean matches(StickProbe.Info i, String wantMac) {
        if (i == null) return false;
        if (i.needsLogin) { String ssid = prefs.getString("ssid", null); return ssid != null && ssid.equals(i.ssid); }
        return wantMac == null || wantMac.equalsIgnoreCase(i.mac);
    }

    static Dialer dialer(Network n) {
        return (h, p, t) -> {
            Socket s = n.getSocketFactory().createSocket();
            s.connect(new InetSocketAddress(InetAddress.getByName(h), p), t);
            return s;
        };
    }

    private static String gateway(LinkProperties lp) {
        if (lp == null) return null;
        for (RouteInfo r : lp.getRoutes()) {
            if (r.isDefaultRoute() && r.getGateway() instanceof Inet4Address) return r.getGateway().getHostAddress();
        }
        return null;
    }

    private static String ownIpv4(LinkProperties lp) {
        if (lp == null) return null;
        for (LinkAddress a : lp.getLinkAddresses()) {
            if (a.getAddress() instanceof Inet4Address && a.getPrefixLength() >= 16) return a.getAddress().getHostAddress();
        }
        return null;
    }

    private void watchDefault() {
        main.post(() -> {
            if (watchCb != null) return;
            watchCb = new ConnectivityManager.NetworkCallback() {
                @Override public void onLost(Network n) { if (n.equals(current)) lost("The phone left the network the stick was on."); }
            };
            try { cm.registerDefaultNetworkCallback(watchCb); } catch (RuntimeException e) { watchCb = null; }
        });
    }

    private void unwatch() {
        main.post(() -> {
            if (watchCb != null) { try { cm.unregisterNetworkCallback(watchCb); } catch (RuntimeException ignored) { } watchCb = null; }
        });
    }

    private void releaseJoin() {
        main.post(() -> {
            if (joinCb != null) { try { cm.unregisterNetworkCallback(joinCb); } catch (RuntimeException ignored) { } joinCb = null; }
        });
    }

    // ------------------------------------------------------------------ state reporting
    private void step(String label, String status) { steps.add(new String[]{label, status}); emit(); }
    private void stepDone() { mark("done"); }
    private void stepFail() { mark("fail"); }
    private void mark(String s) { synchronized (steps) { if (!steps.isEmpty()) steps.get(steps.size() - 1)[1] = s; } emit(); }
    private void setPhase(String p) { phase = p; emit(); }
    private void emit() { observer.onState(stateJson()); }

    String stateJson() {
        StringBuilder b = new StringBuilder("{");
        b.append(Json.kv("phase", phase)).append(',').append(Json.kv("via", via)).append(',').append(Json.kv("host", host)).append(',')
         .append(Json.kv("message", message)).append(",\"allowThirdParty\":").append(allowThirdParty()).append(",\"steps\":[");
        synchronized (steps) {
            for (int i = 0; i < steps.size(); i++) b.append(i == 0 ? "" : ",").append('{').append(Json.kv("label", steps.get(i)[0])).append(',').append(Json.kv("status", steps.get(i)[1])).append('}');
        }
        b.append("],\"stick\":").append(info == null ? "null" : info.toJson());
        if (prefs.getBoolean("setup", false)) {
            b.append(",\"saved\":{").append(Json.kv("mac", prefs.getString("mac", null))).append(',').append(Json.kv("ssid", prefs.getString("ssid", null))).append(',')
             .append(Json.kv("homeIp", prefs.getString("homeIp", null))).append(",\"hasPassword\":").append(secrets.get("wifi") != null).append(',').append(Json.kv("webUser", webUser())).append(",\"hasWebPassword\":").append(secrets.get("webPass") != null).append('}');
        } else b.append(",\"saved\":null");
        return b.append('}').toString();
    }

    private static boolean empty(String s) { return s == null || s.trim().isEmpty(); }
    private static void sleep(long ms) { try { Thread.sleep(ms); } catch (InterruptedException e) { Thread.currentThread().interrupt(); } }
}
