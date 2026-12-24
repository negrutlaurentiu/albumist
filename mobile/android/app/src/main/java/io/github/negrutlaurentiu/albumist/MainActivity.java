package io.github.negrutlaurentiu.albumist;

import android.Manifest;
import android.annotation.SuppressLint;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Log;
import android.view.ViewGroup;
import android.webkit.PermissionRequest;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.Toast;

import androidx.activity.ComponentActivity;
import androidx.activity.EdgeToEdge;
import androidx.activity.OnBackPressedCallback;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.PickVisualMediaRequest;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.core.content.ContextCompat;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.webkit.ServiceWorkerClientCompat;
import androidx.webkit.ServiceWorkerControllerCompat;
import androidx.webkit.ServiceWorkerWebSettingsCompat;
import androidx.webkit.WebViewAssetLoader;
import androidx.webkit.WebViewFeature;

import java.util.Collections;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.function.Predicate;

/**
 * Albumist on Android: one WebView showing the phone app (mobile/app/), which is bundled in the APK and served from
 * https://appassets.androidplatform.net/app/ by WebViewAssetLoader. Nothing is fetched from the network. The native
 * parts are the ones a WebView lacks: the system photo/document pickers for {@code <input type=file>}, saving and
 * sharing exports (NativeBridge), receiving photos shared from other apps (SharedFiles), and listing the phone's own
 * photos once the user allows it (GalleryHandler, GalleryAccess).
 */
public final class MainActivity extends ComponentActivity implements NativeBridge.Host {
    static final String HOST = WebViewAssetLoader.DEFAULT_DOMAIN;
    static final String ORIGIN = "https://" + HOST;
    static final String APP_PATH = "/app/";
    static final String START_URL = ORIGIN + APP_PATH;
    private static final String TAG = "Albumist";
    private static final String STATE_WEBVIEW = "albumist.webview";
    private static final String STATE_SHARED = "albumist.shared";
    /** Closes the page's open sheet (a {@code <dialog>}) on Back, as the back gesture does in Chrome. */
    private static final String CLOSE_SHEET_JS = "(function(){var d=document.querySelectorAll('dialog[open]');"
            + "if(!d.length)return false;var x=d[d.length-1];"
            + "if(typeof x.requestClose==='function'){x.requestClose();}else{x.close();}return true;})()";
    /** On the albums list a reload shows the "photos received" banner; elsewhere the page is left alone. */
    private static final String SHOW_SHARED_JS = "(function(){var h=location.hash;"
            + "if(!h||h==='#'||h==='#/'){location.reload();return 'home';}return 'busy';})()";

    private FrameLayout root;
    private WebView webView;
    private WebViewAssetLoader assets;
    private SharedFiles shared;
    private NativeBridge bridge;
    private GalleryHandler gallery;
    private final GalleryAccess galleryAccess = new GalleryAccess();
    private ValueCallback<Uri[]> pendingChooser;
    private CountDownLatch permissionLatch;
    private volatile boolean permissionGranted;

    private final ActivityResultLauncher<PickVisualMediaRequest> pickPhotos =
            registerForActivityResult(new ActivityResultContracts.PickMultipleVisualMedia(), this::deliverPicked);
    private final ActivityResultLauncher<PickVisualMediaRequest> pickPhoto =
            registerForActivityResult(new ActivityResultContracts.PickVisualMedia(), this::deliverOne);
    private final ActivityResultLauncher<String[]> openDocuments =
            registerForActivityResult(new ActivityResultContracts.OpenMultipleDocuments(), this::deliverPicked);
    private final ActivityResultLauncher<String[]> openDocument =
            registerForActivityResult(new ActivityResultContracts.OpenDocument(), this::deliverOne);
    private final ActivityResultLauncher<String> storagePermission =
            registerForActivityResult(new ActivityResultContracts.RequestPermission(), this::onStoragePermission);
    private final ActivityResultLauncher<String[]> galleryPermission =
            registerForActivityResult(new ActivityResultContracts.RequestMultiplePermissions(), granted -> onGalleryAnswer());

    @Override
    protected void onCreate(@Nullable Bundle state) {
        super.onCreate(state);
        EdgeToEdge.enable(this);
        shared = new SharedFiles(getContentResolver(), getPackageName() + ".files");
        bridge = new NativeBridge(this, shared);
        gallery = new GalleryHandler(this);
        assets = new WebViewAssetLoader.Builder()
                .setDomain(HOST)
                .addPathHandler(APP_PATH, new AppAssets(getAssets()))
                .addPathHandler(SharedFiles.PREFIX, shared)
                .addPathHandler(GalleryPaths.PREFIX, gallery)
                .build();
        blockServiceWorkers();
        long now = System.currentTimeMillis();
        new Thread(() -> NativeBridge.pruneShareCache(getCacheDir(), now), "albumist-prune").start();

        root = new FrameLayout(this);
        root.setBackgroundColor(ContextCompat.getColor(this, R.color.paper));
        // The page sits between the system bars and above the keyboard (the bars draw over the paper colour).
        ViewCompat.setOnApplyWindowInsetsListener(root, (v, insets) -> {
            Insets bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout());
            Insets ime = insets.getInsets(WindowInsetsCompat.Type.ime());
            v.setPadding(bars.left, bars.top, bars.right, Math.max(bars.bottom, ime.bottom));
            return WindowInsetsCompat.CONSUMED;
        });
        setContentView(root);
        AlbumStorage.keep(this); // before the first WebView
        webView = newWebView();
        root.addView(webView, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        getOnBackPressedDispatcher().addCallback(this, back);

        boolean restored = false;
        if (state != null) {
            Bundle saved = state.getBundle(STATE_SHARED);
            if (saved != null) shared.restore(saved);
            Bundle web = state.getBundle(STATE_WEBVIEW);
            restored = web != null && webView.restoreState(web) != null;
        } else {
            shared.receive(getIntent());
            tellLeftOut();
        }
        if (!restored) webView.loadUrl(START_URL);
    }

    @SuppressLint({"SetJavaScriptEnabled", "JavascriptInterface"})
    private WebView newWebView() {
        WebView web = new WebView(this);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setGeolocationEnabled(false);
        s.setSupportMultipleWindows(false);
        s.setJavaScriptCanOpenWindowsAutomatically(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        s.setSafeBrowsingEnabled(false);
        s.setMediaPlaybackRequiresUserGesture(true);
        web.setBackgroundColor(ContextCompat.getColor(this, R.color.paper));
        web.setWebViewClient(new Client());
        web.setWebChromeClient(new Chrome());
        web.setDownloadListener((url, userAgent, disposition, type, length) ->
                // exports go through window.AlbumistAndroid (save.js); a plain download link has nowhere to go
                Log.w(TAG, "download link ignored (" + type + "): exports must use the native bridge"));
        web.addJavascriptInterface(bridge, NativeBridge.NAME);
        WebView.setWebContentsDebuggingEnabled((getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0);
        return web;
    }

    /**
     * No service worker in the APK: the files are already on the phone, and a worker's cache would keep serving an
     * older version after an update. sw.js is not bundled, and every worker request is answered 404 here.
     */
    private void blockServiceWorkers() {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.SERVICE_WORKER_BASIC_USAGE)) return;
        ServiceWorkerControllerCompat sw = ServiceWorkerControllerCompat.getInstance();
        sw.setServiceWorkerClient(new ServiceWorkerClientCompat() {
            @Override
            public WebResourceResponse shouldInterceptRequest(@NonNull WebResourceRequest request) {
                return Responses.notFound();
            }
        });
        ServiceWorkerWebSettingsCompat settings = sw.getServiceWorkerWebSettings();
        if (WebViewFeature.isFeatureSupported(WebViewFeature.SERVICE_WORKER_BLOCK_NETWORK_LOADS)) {
            settings.setBlockNetworkLoads(true);
        }
        if (WebViewFeature.isFeatureSupported(WebViewFeature.SERVICE_WORKER_FILE_ACCESS)) {
            settings.setAllowFileAccess(false);
        }
        if (WebViewFeature.isFeatureSupported(WebViewFeature.SERVICE_WORKER_CONTENT_ACCESS)) {
            settings.setAllowContentAccess(false);
        }
    }

    static boolean isAppPage(Uri u) {
        String path = u.getPath();
        return "https".equals(u.getScheme()) && HOST.equals(u.getHost()) && u.getPort() == -1
                && path != null && path.startsWith(APP_PATH);
    }

    private final class Client extends WebViewClient {
        @Override
        public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            Uri u = request.getUrl();
            WebResourceResponse r = assets.shouldInterceptRequest(u);
            if (r != null) return r;
            String scheme = u.getScheme();
            if ("http".equalsIgnoreCase(scheme) || "https".equalsIgnoreCase(scheme)) {
                Log.w(TAG, "request outside the app refused: " + u.getHost());
                return Responses.forbidden();
            }
            return null; // data:, blob: and the like stay inside the page
        }

        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            Uri u = request.getUrl();
            if (isAppPage(u)) return false;
            if (request.isForMainFrame() && request.hasGesture()) {
                openOutside(u);
            } else {
                Log.w(TAG, "navigation outside the app refused: " + u.getScheme());
            }
            return true;
        }

        @Override
        public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
            Log.e(TAG, "the page's renderer is gone (crashed: " + detail.didCrash() + ")");
            if (view == webView) restartWebView();
            return true;
        }
    }

    private final class Chrome extends WebChromeClient {
        @Override
        public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
            if (pendingChooser != null) pendingChooser.onReceiveValue(null);
            pendingChooser = callback;
            boolean multiple = params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE;
            FileNames.Picker picker = FileNames.pickerFor(params.getAcceptTypes());
            try {
                if (picker.photos) {
                    PickVisualMediaRequest req = new PickVisualMediaRequest.Builder()
                            .setMediaType(ActivityResultContracts.PickVisualMedia.ImageOnly.INSTANCE)
                            .build();
                    (multiple ? pickPhotos : pickPhoto).launch(req);
                } else {
                    (multiple ? openDocuments : openDocument).launch(picker.types);
                }
            } catch (ActivityNotFoundException e) {
                Log.e(TAG, "no picker on this phone", e);
                deliverPicked(null);
                toast(getString(R.string.no_picker));
            }
            return true;
        }

        @Override
        public void onPermissionRequest(PermissionRequest request) {
            request.deny(); // no camera, microphone or other device access
        }
    }

    private void deliverOne(@Nullable Uri uri) {
        deliverPicked(uri == null ? null : Collections.singletonList(uri));
    }

    /** Hands the picked files to the page's input ("cancel" when nothing was picked). */
    private void deliverPicked(@Nullable List<Uri> uris) {
        ValueCallback<Uri[]> cb = pendingChooser;
        pendingChooser = null;
        if (cb == null) return;
        cb.onReceiveValue(uris == null || uris.isEmpty() ? null : uris.toArray(new Uri[0]));
    }

    private void openOutside(Uri u) {
        String scheme = u.getScheme();
        if (!"https".equalsIgnoreCase(scheme) && !"http".equalsIgnoreCase(scheme) && !"mailto".equalsIgnoreCase(scheme)) {
            Log.w(TAG, "link with scheme " + scheme + " not opened");
            return;
        }
        Intent view = new Intent(Intent.ACTION_VIEW, u).addCategory(Intent.CATEGORY_BROWSABLE);
        try {
            startActivity(view);
        } catch (ActivityNotFoundException e) {
            Log.w(TAG, "no app opens " + scheme + " links", e);
            toast(getString(R.string.no_app_for_link));
        }
    }

    /** After the renderer died (usually out of memory during an export): a fresh WebView on the albums list. */
    private void restartWebView() {
        bridge.reset();
        root.removeView(webView);
        webView.destroy();
        webView = newWebView();
        root.addView(webView, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        webView.loadUrl(START_URL);
        toast(getString(R.string.restarted));
    }

    private final OnBackPressedCallback back = new OnBackPressedCallback(true) {
        @Override
        public void handleOnBackPressed() {
            WebView web = webView;
            if (web == null) {
                leave();
                return;
            }
            web.evaluateJavascript(CLOSE_SHEET_JS, closed -> {
                if ("true".equals(closed)) return;
                if (web == webView && web.canGoBack()) {
                    web.goBack();
                } else {
                    leave();
                }
            });
        }

        private void leave() {
            setEnabled(false);
            getOnBackPressedDispatcher().onBackPressed();
            setEnabled(true);
        }
    };

    @Override
    protected void onNewIntent(@NonNull Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        int added = shared.receive(intent);
        tellLeftOut();
        if (added <= 0 || webView == null) return;
        int waiting = shared.count();
        webView.evaluateJavascript(SHOW_SHARED_JS, where -> {
            if (!"\"home\"".equals(where)) {
                toast(getResources().getQuantityString(R.plurals.shared_waiting, waiting, waiting));
            }
        });
    }

    /** Android hands over any number of shared photos; the page takes SharedFiles.MAX. */
    private void tellLeftOut() {
        int n = shared.leftOut();
        if (n > 0) toast(getResources().getQuantityString(R.plurals.shared_left_out, n, SharedFiles.MAX, n));
    }

    @Override
    protected void onSaveInstanceState(@NonNull Bundle out) {
        super.onSaveInstanceState(out);
        if (webView != null) {
            Bundle web = new Bundle();
            webView.saveState(web);
            out.putBundle(STATE_WEBVIEW, web);
        }
        Bundle sharedState = new Bundle();
        shared.save(sharedState);
        out.putBundle(STATE_SHARED, sharedState);
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (webView != null) webView.onResume();
        // Every time, not only after a change: with partial access the user may have just allowed more photos.
        sendGalleryAccess();
    }

    @Override
    protected void onPause() {
        if (webView != null) webView.onPause();
        super.onPause();
    }

    @Override
    protected void onDestroy() {
        deliverPicked(null);
        CountDownLatch latch = permissionLatch;
        if (latch != null) latch.countDown();
        bridge.reset();
        gallery.close();
        if (webView != null) {
            root.removeView(webView);
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }

    // ------------------------------------------------------------------ NativeBridge.Host

    @Override
    public Context context() {
        return this;
    }

    @Override
    public void ui(Runnable action) {
        runOnUiThread(action);
    }

    @Override
    public void toast(String text) {
        runOnUiThread(() -> Toast.makeText(this, text, Toast.LENGTH_LONG).show());
    }

    @Override
    public boolean awaitStoragePermission() {
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.WRITE_EXTERNAL_STORAGE)
                == PackageManager.PERMISSION_GRANTED) {
            return true;
        }
        if (Looper.myLooper() == Looper.getMainLooper()) {
            Log.e(TAG, "storage permission asked on the UI thread; not waiting");
            return false;
        }
        CountDownLatch latch = new CountDownLatch(1);
        permissionGranted = false;
        permissionLatch = latch;
        runOnUiThread(() -> storagePermission.launch(Manifest.permission.WRITE_EXTERNAL_STORAGE));
        try {
            if (!latch.await(2, TimeUnit.MINUTES)) {
                Log.w(TAG, "no answer to the storage permission");
                return false;
            }
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            Log.w(TAG, "interrupted while waiting for the storage permission", e);
            return false;
        } finally {
            permissionLatch = null;
        }
        return permissionGranted;
    }

    /** Read afresh on every call: the user can change it in Settings at any time. */
    @Override
    public String galleryAccess() {
        Predicate<String> granted = GalleryAccess.granted(this);
        String level = GalleryAccess.level(Build.VERSION.SDK_INT, granted);
        return GalleryAccess.json(level, GalleryAccess.location(Build.VERSION.SDK_INT, granted),
                galleryAccess.ask(level, mayExplainGallery()), NativeBridge.googlePhotos(this) != null,
                Build.VERSION.SDK_INT);
    }

    private boolean mayExplainGallery() {
        return shouldShowRequestPermissionRationale(GalleryAccess.allPhotos(Build.VERSION.SDK_INT));
    }

    /** Unlike awaitStoragePermission nobody waits here: the page goes on, and the answer comes as an event. */
    @Override
    public void requestGallery() {
        if (!galleryAccess.begin(mayExplainGallery(), SystemClock.elapsedRealtime())) return;
        galleryPermission.launch(GalleryAccess.permissions(Build.VERSION.SDK_INT));
    }

    private void onGalleryAnswer() {
        String level = GalleryAccess.level(Build.VERSION.SDK_INT, GalleryAccess.granted(this));
        galleryAccess.answered(level, mayExplainGallery(), SystemClock.elapsedRealtime());
        sendGalleryAccess();
    }

    /** Tells the page what it may read now; without access, the gallery drops what it had read. */
    private void sendGalleryAccess() {
        gallery.onAccess(GalleryAccess.level(Build.VERSION.SDK_INT, GalleryAccess.granted(this)));
        if (webView == null) return;
        webView.evaluateJavascript("window.dispatchEvent(new CustomEvent('albumist:gallery-access',{detail:"
                + galleryAccess() + "}))", null);
    }

    private void onStoragePermission(Boolean granted) {
        permissionGranted = Boolean.TRUE.equals(granted);
        CountDownLatch latch = permissionLatch;
        if (latch != null) latch.countDown();
    }
}
