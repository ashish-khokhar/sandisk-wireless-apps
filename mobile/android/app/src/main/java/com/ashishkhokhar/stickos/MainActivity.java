package com.ashishkhokhar.stickos;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.graphics.Color;
import android.graphics.Insets;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.webkit.CookieManager;
import android.webkit.PermissionRequest;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.ServiceWorkerClient;
import android.webkit.ServiceWorkerController;
import android.webkit.URLUtil;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.TextView;
import android.widget.Toast;

import com.ashishkhokhar.stickos.core.Json;
import com.ashishkhokhar.stickos.core.StickServer;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLDecoder;
import java.security.SecureRandom;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** One screen: a WebView showing StickOS, served by the app's own local server (see StickServer). */
public class MainActivity extends Activity {
    // A fixed port keeps the page's origin, and so its saved settings and Vault preferences, the same between launches.
    private static final int[] PORTS = {47820, 47821, 47822, 47823, 47824, 47825, 47826, 47827, 47828, 47829};
    private static final int REQ_FILE = 11, REQ_STORAGE = 12, REQ_WIFI = 13;

    StickServer server;
    StickLink link;
    Updater updater;
    private WebView web;
    private FrameLayout root;
    private String token;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService bg = Executors.newCachedThreadPool();
    private ValueCallback<Uri[]> fileCb;
    private View customView;
    private WebChromeClient.CustomViewCallback customCb;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        root = new FrameLayout(this);
        boolean night = (getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES;
        root.setBackgroundColor(night ? Color.rgb(18, 18, 18) : Color.WHITE);
        setContentView(root);
        applyInsets();

        SharedPreferences app = getSharedPreferences("app", MODE_PRIVATE);
        token = app.getString("token", null);
        if (token == null) {
            byte[] r = new byte[24]; new SecureRandom().nextBytes(r);
            StringBuilder b = new StringBuilder(); for (byte x : r) b.append(String.format("%02x", x));
            token = b.toString();
            app.edit().putString("token", token).apply();
        }

        updater = new Updater(this);
        server = new StickServer(new com.ashishkhokhar.stickos.core.Bundle.Layered(updater.overlay(), new AssetBundle(getAssets())), token,
            new StickServer.Policy() {
                @Override public boolean isTrustedApp(String id) { return updater.isTrusted(id); }
                @Override public boolean allowThirdParty() { return link != null && link.allowThirdParty(); }
            },
            new StickServer.Listener() {
                @Override public void onUpstreamFailed(String why) { if (link != null) link.onUpstreamFailed(why); }
                @Override public void onLoginRequired(String realm) { if (link != null) link.onLoginRequired(realm); }
            }, getCacheDir());
        try {
            server.start(PORTS);
        } catch (IOException e) {
            TextView t = new TextView(this);
            t.setText("StickOS couldn't start its local server: " + e.getMessage());
            t.setPadding(40, 80, 40, 40);
            root.addView(t);
            return;
        }
        link = new StickLink(this, server, new StickLink.Observer() {
            @Override public void onState(String json) { event("state", json); }
            @Override public void needsWifiPermission() {
                if (Build.VERSION.SDK_INT >= 33) main.post(() -> requestPermissions(new String[]{"android.permission.NEARBY_WIFI_DEVICES"}, REQ_WIFI));
            }
        });

        web = new WebView(this);
        setupWebView();
        root.addView(web, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        web.loadUrl(server.origin() + "/?__t=" + token);
        link.search(true);
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (link == null) return;
        String p = link.phase();
        // Coming back to the app: reconnect if the stick was lost; after a failed attempt just look again quietly
        // (the user may have joined the stick's Wi-Fi by hand meanwhile).
        if (p.equals("lost") || p.equals("idle")) link.search(true);
        else if (p.equals("notFound")) link.search(false);
    }

    @Override
    protected void onDestroy() {
        if (link != null) link.shutdown();
        if (server != null) server.stop();
        if (web != null) { web.destroy(); web = null; }
        bg.shutdownNow();
        super.onDestroy();
    }

    @SuppressWarnings("deprecation")
    @Override
    public void onBackPressed() {
        if (customView != null) { hideCustomView(); return; }
        if (web != null && web.canGoBack()) { web.goBack(); return; }
        super.onBackPressed();
    }

    // ------------------------------------------------------------------ WebView
    @SuppressLint({"SetJavaScriptEnabled", "JavascriptInterface"})
    private void setupWebView() {
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setSupportMultipleWindows(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        s.setUserAgentString(s.getUserAgentString() + " StickOS-Android/" + updater.appVersion());
        CookieManager.getInstance().setAcceptCookie(true);
        web.addJavascriptInterface(new NativeBridge(this), "StickNative");

        // A service worker could sit between the page and our server and swap code. Refuse them all.
        if (Build.VERSION.SDK_INT >= 24) {
            ServiceWorkerController.getInstance().setServiceWorkerClient(new ServiceWorkerClient() {
                @Override public WebResourceResponse shouldInterceptRequest(WebResourceRequest request) {
                    return new WebResourceResponse("text/plain", "utf-8", 403, "Forbidden", null, new ByteArrayInputStream(new byte[0]));
                }
            });
        }

        web.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest r) {
                Uri u = r.getUrl();
                String scheme = u.getScheme() == null ? "" : u.getScheme();
                if (scheme.equals("about") || scheme.equals("blob") || scheme.equals("data")) return false;
                if (server.origin().equals(scheme + "://" + u.getAuthority())) return false;
                openExternal(u.toString()); // anything else opens in the browser, never inside the app
                return true;
            }
            @Override public boolean onRenderProcessGone(WebView v, RenderProcessGoneDetail d) {
                root.removeView(web); web.destroy(); web = null; recreate();
                return true;
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            @Override public boolean onShowFileChooser(WebView v, ValueCallback<Uri[]> cb, FileChooserParams p) {
                if (fileCb != null) fileCb.onReceiveValue(null);
                fileCb = cb;
                Intent i = p.createIntent();
                i.addCategory(Intent.CATEGORY_OPENABLE);
                if (p.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE) i.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                try { startActivityForResult(i, REQ_FILE); }
                catch (ActivityNotFoundException e) { fileCb = null; return false; }
                return true;
            }
            @Override public void onShowCustomView(View view, CustomViewCallback cb) {
                if (customView != null) { cb.onCustomViewHidden(); return; }
                customView = view; customCb = cb;
                root.addView(view, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
                web.setVisibility(View.GONE);
            }
            @Override public void onHideCustomView() { hideCustomView(); }
            @Override public void onPermissionRequest(PermissionRequest request) { request.deny(); }
        });

        web.setDownloadListener((url, ua, disposition, mime, length) -> download(url, disposition, mime));
    }

    private void hideCustomView() {
        if (customView == null) return;
        root.removeView(customView);
        customView = null;
        if (web != null) web.setVisibility(View.VISIBLE);
        if (customCb != null) { customCb.onCustomViewHidden(); customCb = null; }
    }

    @Override
    public void onRequestPermissionsResult(int req, String[] perms, int[] results) {
        super.onRequestPermissionsResult(req, perms, results);
        if (req == REQ_WIFI && results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED && link != null) link.join(null);
    }

    @Override
    protected void onActivityResult(int req, int result, Intent data) {
        super.onActivityResult(req, result, data);
        if (req != REQ_FILE || fileCb == null) return;
        Uri[] picked = null;
        if (result == RESULT_OK && data != null) {
            if (data.getClipData() != null) {
                picked = new Uri[data.getClipData().getItemCount()];
                for (int i = 0; i < picked.length; i++) picked[i] = data.getClipData().getItemAt(i).getUri();
            } else if (data.getData() != null) picked = new Uri[]{data.getData()};
        }
        fileCb.onReceiveValue(picked);
        fileCb = null;
    }

    /** Edge-to-edge (forced on Android 15): keep the page clear of the status bar, navigation bar and keyboard. */
    private void applyInsets() {
        if (Build.VERSION.SDK_INT < 35) return;
        root.setOnApplyWindowInsetsListener((v, insets) -> {
            Insets i = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.ime() | WindowInsets.Type.displayCutout());
            v.setPadding(i.left, i.top, i.right, i.bottom);
            return WindowInsets.CONSUMED;
        });
    }

    // ------------------------------------------------------------------ downloads
    private static final String BLOB_JS =
        "(function(u,mime,fallback){function find(w){try{var a=w.document.querySelector('a[href=\"'+u+'\"]');if(a&&a.getAttribute('download'))return a.getAttribute('download');"
      + "for(var i=0;i<w.frames.length;i++){var r=find(w.frames[i]);if(r)return r;}}catch(e){}return null;}"
      + "var name=find(window)||fallback;fetch(u).then(function(r){return r.blob();}).then(function(b){var f=new FileReader();"
      + "f.onload=function(){StickNative.saveFile(name,b.type||mime,String(f.result).split(',')[1]||'');};f.readAsDataURL(b);})"
      + ".catch(function(e){StickNative.toast('Download failed: '+e.message);});})";

    private void download(String url, String disposition, String mime) {
        if (Build.VERSION.SDK_INT < 29 && checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.WRITE_EXTERNAL_STORAGE}, REQ_STORAGE);
            toast("Allow storage access, then tap download again.");
            return;
        }
        String guess = URLUtil.guessFileName(url, disposition, mime);
        try { guess = URLDecoder.decode(guess, "UTF-8"); } catch (Exception ignored) { }
        if (url.startsWith("blob:")) {
            web.evaluateJavascript(BLOB_JS + "(" + Json.str(url) + "," + Json.str(mime) + "," + Json.str(guess) + ")", null);
            return;
        }
        if (!url.startsWith(server.origin())) { openExternal(url); return; }
        final String name = guess;
        toast("Downloading " + name + "\u2026");
        background(() -> {
            HttpURLConnection c = null;
            try {
                c = (HttpURLConnection) new URL(url).openConnection();
                c.setRequestProperty("Cookie", StickServer.COOKIE + "=" + token);
                c.setReadTimeout(120_000);
                if (c.getResponseCode() != 200) throw new IOException("the stick answered " + c.getResponseCode());
                try (InputStream in = c.getInputStream()) { toast("Saved to " + Downloads.save(this, name, mime, in)); }
            } catch (IOException e) {
                toast("Download failed: " + e.getMessage());
            } finally { if (c != null) c.disconnect(); }
        });
    }

    // ------------------------------------------------------------------ helpers used by the bridge and the link
    void event(String name, String json) {
        main.post(() -> {
            if (web != null) web.evaluateJavascript("window.__stickEvent&&window.__stickEvent(" + Json.str(name) + "," + json + ")", null);
        });
    }

    void background(Runnable r) { bg.execute(r); }
    void reloadSoon() { main.postDelayed(() -> { if (web != null) web.reload(); }, 800); }
    void toast(String text) { main.post(() -> Toast.makeText(this, text, Toast.LENGTH_LONG).show()); }

    void openExternal(String url) {
        main.post(() -> {
            try { startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url))); }
            catch (ActivityNotFoundException e) { toast("No app can open " + url); }
        });
    }
}
