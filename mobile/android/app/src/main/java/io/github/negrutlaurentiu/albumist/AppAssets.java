package io.github.negrutlaurentiu.albumist;

import android.content.res.AssetManager;
import android.util.Log;
import android.webkit.WebResourceResponse;

import androidx.annotation.NonNull;
import androidx.webkit.WebViewAssetLoader;

import java.io.FileNotFoundException;
import java.io.IOException;
import java.io.InputStream;

/**
 * Serves https://appassets.androidplatform.net/app/... from the APK's assets/app/ (a copy of mobile/app/ made at build
 * time), so the app runs offline from the first launch and every APK update brings its own files.
 */
final class AppAssets implements WebViewAssetLoader.PathHandler {
    static final String ASSET_DIR = "app/";
    private static final String TAG = "AlbumistAssets";
    private final AssetManager assets;

    AppAssets(AssetManager assets) {
        this.assets = assets;
    }

    @Override
    public WebResourceResponse handle(@NonNull String path) {
        String rel = AssetPaths.normalize(path);
        if (rel == null) {
            Log.w(TAG, "refused asset path: " + path);
            return Responses.notFound();
        }
        try {
            InputStream in = assets.open(ASSET_DIR + rel, AssetManager.ACCESS_STREAMING);
            return Responses.ok(AssetPaths.mimeType(rel), in);
        } catch (FileNotFoundException e) {
            // expected for sw.js (left out of the APK on purpose) and for a mistyped path
            Log.i(TAG, "no such asset: " + rel);
            return Responses.notFound();
        } catch (IOException e) {
            Log.e(TAG, "asset unreadable: " + rel, e);
            return Responses.notFound();
        }
    }
}
