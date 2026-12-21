package com.ashishkhokhar.stickos;

import android.content.res.AssetManager;

import com.ashishkhokhar.stickos.core.Bundle;

import java.io.IOException;
import java.io.InputStream;

/** The web code that shipped inside the APK (assets/www). */
final class AssetBundle implements Bundle {
    private final AssetManager assets;
    AssetBundle(AssetManager assets) { this.assets = assets; }
    @Override public InputStream open(String path) {
        try { return assets.open("www/" + path); } catch (IOException e) { return null; }
    }
}
