package com.ashishkhokhar.stickos;

import android.util.Base64;
import android.webkit.JavascriptInterface;

import java.io.ByteArrayInputStream;

/**
 * What the web pages can ask the app to do (window.StickNative). Answers that take time come back as
 * window.__stickEvent(name, data). Nothing here hands secrets to the page: the stick's Wi-Fi password goes in, never out.
 */
final class NativeBridge {
    private final MainActivity app;
    NativeBridge(MainActivity app) { this.app = app; }

    @JavascriptInterface public String getState() { return app.link.stateJson(); }
    @JavascriptInterface public String appInfo() { return app.updater.effective().toString(); }
    @JavascriptInterface public void search(boolean autoJoin) { app.link.search(autoJoin); }
    @JavascriptInterface public void join(String password) { app.link.join(password); }
    @JavascriptInterface public void cancel() { app.link.cancel(); }
    @JavascriptInterface public void setup(String ssid, String password) { app.link.setup(ssid, password); }
    @JavascriptInterface public void saveWifi(String ssid, String password, boolean changePassword) { app.link.saveWifi(ssid, password, changePassword); }
    @JavascriptInterface public void setPassword(String password) { app.link.setPassword(password); }
    @JavascriptInterface public void saveWebLogin(String user, String password) { app.link.saveWebLogin(user, password); }
    @JavascriptInterface public void setAllowThirdParty(boolean allow) { app.link.setAllowThirdParty(allow); }
    @JavascriptInterface public void forget() { app.link.forget(); }

    @JavascriptInterface public void checkUpdates() {
        app.background(() -> app.event("updates", app.updater.check()));
    }

    @JavascriptInterface public void installUpdate(String which) {
        app.background(() -> {
            try {
                app.updater.install(which, text -> app.event("updateProgress", "{\"text\":" + com.ashishkhokhar.stickos.core.Json.str(text) + "}"));
                app.event("toast", "{\"text\":\"Updated. Reloading\u2026\"}");
                app.reloadSoon();
            } catch (Exception e) {
                app.event("toast", "{\"error\":true,\"text\":" + com.ashishkhokhar.stickos.core.Json.str("Update failed: " + e.getMessage()) + "}");
            }
            app.event("updates", app.updater.check());
        });
    }

    @JavascriptInterface public void openExternal(String url) { app.openExternal(url); }

    @JavascriptInterface public void saveFile(String name, String mime, String base64) {
        app.background(() -> {
            try { app.toast("Saved to " + Downloads.save(app, name, mime, new ByteArrayInputStream(Base64.decode(base64, Base64.DEFAULT)))); }
            catch (Exception e) { app.toast("Couldn't save: " + e.getMessage()); }
        });
    }

    @JavascriptInterface public void toast(String text) { app.toast(text); }
}
