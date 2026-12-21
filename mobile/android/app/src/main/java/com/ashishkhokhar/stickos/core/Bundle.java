package com.ashishkhokhar.stickos.core;

import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;

/**
 * Where the app's trusted web code comes from: files shipped inside the app, with an optional "overlay" folder on top
 * that holds verified updates downloaded from the catalog. Paths are relative, like "myconnect/stickos/launcher.html".
 */
public interface Bundle {
    /** Opens a file, or returns null if this bundle doesn't have it. */
    InputStream open(String path) throws IOException;

    /** Plain folder on disk (the update overlay, and tests). */
    final class Dir implements Bundle {
        private final File root;
        public Dir(File root) { this.root = root; }
        public File root() { return root; }
        @Override public InputStream open(String path) throws IOException {
            if (path.contains("..")) return null;
            File f = new File(root, path);
            return f.isFile() ? new FileInputStream(f) : null;
        }
    }

    /** First bundle that has the file wins: overlay (updates) first, then what shipped with the app. */
    final class Layered implements Bundle {
        private final Bundle[] layers;
        public Layered(Bundle... layers) { this.layers = layers; }
        @Override public InputStream open(String path) throws IOException {
            for (Bundle b : layers) { if (b == null) continue; InputStream in = b.open(path); if (in != null) return in; }
            return null;
        }
    }
}
