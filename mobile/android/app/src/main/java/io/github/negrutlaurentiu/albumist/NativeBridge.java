package io.github.negrutlaurentiu.albumist;

import android.content.ClipData;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.media.MediaScannerConnection;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.provider.Settings;
import android.util.Base64;
import android.util.Log;
import android.webkit.JavascriptInterface;

import androidx.annotation.RequiresApi;
import androidx.core.content.FileProvider;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

/**
 * window.AlbumistAndroid: how the page gets exports off the phone and reads photos shared into the app. In a WebView
 * neither {@code <a download>} of a blob nor navigator.share works, so the page sends each file here in base64
 * chunks. The contract is the page's (mobile/app/export/save.js and import/picker.js):
 * <pre>
 *   saveBegin(name, mime, size, target "downloads" | "share") -> token ("" = refused)
 *   saveChunk(token, base64) -> boolean
 *   saveEnd(token) -> "ok" | "error:&lt;reason&gt;"
 *   shareStaged(title) -> "ok" | "error:&lt;reason&gt;"   (share sheet with every file staged since the last call)
 *   sharedFiles() -> JSON [{url, name, type, size, lastModified}]
 *   clearShared()
 *   galleryAccess() -> JSON {access, location, ask, photosApp, sdk}   (GalleryAccess)
 *   galleryRequest()   galleryOpenPhotos() -> boolean   gallerySettings()
 *   freeSpace() -> bytes
 * </pre>
 * The photos themselves do not pass through here (a call blocks the page's script until it returns): the page
 * fetches them from /gallery/ (GalleryHandler), and learns about a changed permission from the
 * "albumist:gallery-access" event (MainActivity).
 * <p>
 * The WebView calls these on its own background thread, one at a time. Only the app's own pages can reach them: the
 * WebView loads nothing but the bundled files (MainActivity), and the app has no INTERNET permission.
 */
final class NativeBridge {
    static final String NAME = "AlbumistAndroid";
    static final String SHARE_DIR = "shared-out";
    private static final String TAG = "AlbumistBridge";
    private static final String GOOGLE_PHOTOS = "com.google.android.apps.photos";
    private static final int MAX_OPEN = 8;
    private static final int MAX_STAGED = 100;
    private static final long KEEP_STAGED_MS = 24L * 60 * 60 * 1000;

    /** What the bridge needs from the activity. */
    interface Host {
        Context context();

        /** Runs on the UI thread. */
        void ui(Runnable action);

        void toast(String text);

        /** Android 8 and 9: asks for the storage permission and waits for the answer (never on the UI thread). */
        boolean awaitStoragePermission();

        /** What the app may read of the phone's photos now (GalleryAccess.json). Any thread. */
        String galleryAccess();

        /** Asks for access to the photos; the answer reaches the page as an event. UI thread. */
        void requestGallery();
    }

    private static final class Session {
        final SaveRequest req;
        final OutputStream out;
        final Uri mediaUri; // Android 10+: the Downloads entry, pending until saveEnd
        final File file;    // Android 8-9 download, or a file staged for the share sheet
        long written;
        boolean failed;

        Session(SaveRequest req, OutputStream out, Uri mediaUri, File file) {
            this.req = req;
            this.out = out;
            this.mediaUri = mediaUri;
            this.file = file;
        }
    }

    private static final class Staged {
        final File file;
        final String type;

        Staged(File file, String type) {
            this.file = file;
            this.type = type;
        }
    }

    private final Host host;
    private final SharedFiles shared;
    private final Map<String, Session> sessions = new HashMap<>();
    private final List<Staged> staged = new ArrayList<>();
    private File stageDir;

    NativeBridge(Host host, SharedFiles shared) {
        this.host = host;
        this.shared = shared;
    }

    // ------------------------------------------------------------------ saving and sharing exports

    @JavascriptInterface
    public synchronized String saveBegin(String name, String mime, double size, String target) {
        SaveRequest req = SaveRequest.of(name, mime, size, target);
        if (req == null) {
            Log.w(TAG, "saveBegin refused: target, size or kind of file not allowed (" + FileNames.baseType(mime) + ")");
            return "";
        }
        if (sessions.size() >= MAX_OPEN) {
            Log.w(TAG, "saveBegin refused: " + MAX_OPEN + " files already open");
            return "";
        }
        if (req.share && staged.size() >= MAX_STAGED) {
            Log.w(TAG, "saveBegin refused: " + MAX_STAGED + " files already wait for the share sheet");
            return "";
        }
        try {
            Session s;
            if (req.share) {
                s = openStaged(req);
            } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                s = openDownload(req);
            } else {
                s = openLegacyDownload(req);
            }
            if (s == null) return "";
            String token = UUID.randomUUID().toString();
            sessions.put(token, s);
            return token;
        } catch (IOException | RuntimeException e) {
            Log.e(TAG, "saveBegin failed", e);
            return "";
        }
    }

    @JavascriptInterface
    public synchronized boolean saveChunk(String token, String base64) {
        Session s = token == null ? null : sessions.get(token);
        if (s == null || s.failed) return false;
        byte[] bytes;
        try {
            bytes = Base64.decode(base64 == null ? "" : base64, Base64.DEFAULT);
        } catch (IllegalArgumentException e) {
            Log.e(TAG, "saveChunk: not base64", e);
            s.failed = true;
            return false;
        }
        if (s.written + bytes.length > s.req.size) {
            Log.e(TAG, "saveChunk: more bytes than the announced " + s.req.size);
            s.failed = true;
            return false;
        }
        try {
            s.out.write(bytes);
            s.written += bytes.length;
            return true;
        } catch (IOException e) {
            Log.e(TAG, "saveChunk: write failed", e);
            s.failed = true;
            return false;
        }
    }

    @JavascriptInterface
    public synchronized String saveEnd(String token) {
        Session s = token == null ? null : sessions.remove(token);
        if (s == null) return "error:unknown_token";
        if (s.failed) {
            discard(s);
            return "error:write_failed";
        }
        if (s.written != s.req.size) {
            Log.e(TAG, "saveEnd: " + s.written + " of " + s.req.size + " bytes arrived");
            discard(s);
            return "error:incomplete";
        }
        try {
            s.out.close();
        } catch (IOException e) {
            Log.e(TAG, "saveEnd: closing failed", e);
            discard(s);
            return "error:io";
        }
        try {
            if (s.req.share) {
                staged.add(new Staged(s.file, s.req.type));
            } else if (s.mediaUri != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                publishDownload(s);
            } else {
                MediaScannerConnection.scanFile(host.context(), new String[]{s.file.getAbsolutePath()},
                        new String[]{s.req.type}, null);
                host.toast(host.context().getString(R.string.saved_to_downloads, s.file.getName()));
            }
            return "ok";
        } catch (RuntimeException e) {
            Log.e(TAG, "saveEnd: finishing failed", e);
            discard(s);
            return "error:io";
        }
    }

    @JavascriptInterface
    public synchronized String shareStaged(String title) {
        if (staged.isEmpty()) return "error:nothing_staged";
        List<Staged> files = new ArrayList<>(staged);
        staged.clear();
        stageDir = null; // the next share gets a folder of its own; these files stay until the receiving app read them
        Context ctx = host.context();
        String authority = ctx.getPackageName() + ".files";
        ArrayList<Uri> uris = new ArrayList<>();
        List<String> types = new ArrayList<>();
        try {
            for (Staged f : files) {
                uris.add(FileProvider.getUriForFile(ctx, authority, f.file));
                types.add(f.type);
            }
        } catch (IllegalArgumentException e) {
            Log.e(TAG, "shareStaged: a staged file is outside the shared folder", e);
            return "error:io";
        }
        Intent send = new Intent(uris.size() == 1 ? Intent.ACTION_SEND : Intent.ACTION_SEND_MULTIPLE);
        if (uris.size() == 1) {
            send.putExtra(Intent.EXTRA_STREAM, uris.get(0));
        } else {
            send.putParcelableArrayListExtra(Intent.EXTRA_STREAM, uris);
        }
        send.setType(FileNames.shareType(types));
        ClipData clip = ClipData.newRawUri(files.get(0).file.getName(), uris.get(0));
        for (int i = 1; i < uris.size(); i++) clip.addItem(new ClipData.Item(uris.get(i)));
        send.setClipData(clip);
        send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        String heading = FileNames.safeName(title);
        Intent chooser = Intent.createChooser(send, heading.isEmpty() ? ctx.getString(R.string.share_title) : heading);
        host.ui(() -> {
            try {
                ctx.startActivity(chooser);
            } catch (RuntimeException e) {
                Log.e(TAG, "the share sheet did not open", e);
            }
        });
        return "ok";
    }

    // ------------------------------------------------------------------ photos shared into the app

    @JavascriptInterface
    public String sharedFiles() {
        return shared.listJson();
    }

    @JavascriptInterface
    public void clearShared() {
        shared.clear();
    }

    // ------------------------------------------------------------------ the phone's photos

    @JavascriptInterface
    public String galleryAccess() {
        return host.galleryAccess();
    }

    /** Returns at once: the page must stay alive under Android's permission dialog. */
    @JavascriptInterface
    public void galleryRequest() {
        host.ui(host::requestGallery);
    }

    /** The app's page in Settings, the only place to allow the photos once Android no longer asks. */
    @JavascriptInterface
    public void gallerySettings() {
        Context ctx = host.context();
        open(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", ctx.getPackageName(), null)));
    }

    /** Opens Google Photos, where the user can download what is only in the cloud; false when it is not installed. */
    @JavascriptInterface
    public boolean galleryOpenPhotos() {
        Intent photos = googlePhotos(host.context());
        if (photos == null) return false;
        open(photos);
        return true;
    }

    /**
     * Bytes the album's copies can still take (AlbumStorage). The page cannot tell: navigator.storage.estimate() gives a
     * share of the whole disk, however full it is. A double, because the page's numbers are.
     */
    @JavascriptInterface
    public double freeSpace() {
        return AlbumStorage.room(host.context());
    }

    /** The intent that opens Google Photos, or null (not installed, or switched off). */
    static Intent googlePhotos(Context ctx) {
        return ctx.getPackageManager().getLaunchIntentForPackage(GOOGLE_PHOTOS);
    }

    private void open(Intent intent) {
        host.ui(() -> {
            try {
                host.context().startActivity(intent);
            } catch (RuntimeException e) {
                Log.e(TAG, "could not open " + intent.getAction(), e);
            }
        });
    }

    // ------------------------------------------------------------------ lifecycle

    /** The page is gone (renderer lost, activity destroyed): unfinished files are removed. */
    synchronized void reset() {
        for (Session s : sessions.values()) discard(s);
        sessions.clear();
    }

    /** Removes staged share folders older than a day (the receiving apps have long read them). */
    static void pruneShareCache(File cacheDir, long now) {
        File[] dirs = new File(cacheDir, SHARE_DIR).listFiles();
        if (dirs == null) return;
        for (File d : dirs) {
            if (now - d.lastModified() > KEEP_STAGED_MS) deleteTree(d);
        }
    }

    // ------------------------------------------------------------------ internals

    private Session openStaged(SaveRequest req) throws IOException {
        if (stageDir == null) {
            stageDir = new File(new File(host.context().getCacheDir(), SHARE_DIR), UUID.randomUUID().toString());
        }
        File f = createUnique(stageDir, req.name);
        return new Session(req, new FileOutputStream(f), null, f);
    }

    @RequiresApi(Build.VERSION_CODES.Q)
    private Session openDownload(SaveRequest req) throws IOException {
        ContentResolver r = host.context().getContentResolver();
        ContentValues v = new ContentValues();
        v.put(MediaStore.MediaColumns.DISPLAY_NAME, req.name);
        v.put(MediaStore.MediaColumns.MIME_TYPE, req.type);
        v.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
        v.put(MediaStore.MediaColumns.IS_PENDING, 1);
        Uri uri = r.insert(MediaStore.Downloads.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY), v);
        if (uri == null) throw new IOException("MediaStore refused a new download");
        OutputStream out;
        try {
            out = r.openOutputStream(uri, "w");
        } catch (IOException | RuntimeException e) {
            r.delete(uri, null, null);
            throw e;
        }
        if (out == null) {
            r.delete(uri, null, null);
            throw new IOException("MediaStore gave no output stream");
        }
        return new Session(req, out, uri, null);
    }

    @RequiresApi(Build.VERSION_CODES.Q)
    private void publishDownload(Session s) {
        ContentResolver r = host.context().getContentResolver();
        ContentValues done = new ContentValues();
        done.put(MediaStore.MediaColumns.IS_PENDING, 0);
        r.update(s.mediaUri, done, null, null);
        String shown = s.req.name;
        try (Cursor c = r.query(s.mediaUri, new String[]{MediaStore.MediaColumns.DISPLAY_NAME}, null, null, null)) {
            if (c != null && c.moveToFirst() && !c.isNull(0)) shown = c.getString(0); // "Album (1).zip" when taken
        } catch (RuntimeException e) {
            Log.w(TAG, "saved, but its final name is unknown", e);
        }
        host.toast(host.context().getString(R.string.saved_to_downloads, shown));
    }

    /** Android 8 and 9: Downloads through the file system, after the storage permission. */
    @SuppressWarnings("deprecation")
    private Session openLegacyDownload(SaveRequest req) throws IOException {
        if (!host.awaitStoragePermission()) {
            host.toast(host.context().getString(R.string.storage_denied));
            return null;
        }
        File dir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS);
        File f = createUnique(dir, req.name);
        return new Session(req, new FileOutputStream(f), null, f);
    }

    /** Creates `name` in `dir`, or "name (2)", "name (3)", ... when taken. */
    static File createUnique(File dir, String name) throws IOException {
        if (!dir.isDirectory() && !dir.mkdirs()) throw new IOException("cannot create " + dir);
        for (int n = 1; n < 1000; n++) {
            File f = new File(dir, n == 1 ? name : FileNames.withCounter(name, n));
            if (f.createNewFile()) return f;
        }
        throw new IOException("no free name for " + name);
    }

    private void discard(Session s) {
        try {
            s.out.close();
        } catch (IOException e) {
            Log.w(TAG, "closing an abandoned file failed", e);
        }
        if (s.mediaUri != null) {
            try {
                host.context().getContentResolver().delete(s.mediaUri, null, null);
            } catch (RuntimeException e) {
                Log.e(TAG, "an unfinished download could not be removed", e);
            }
        }
        if (s.file != null && s.file.exists() && !s.file.delete()) {
            Log.e(TAG, "an unfinished file could not be removed: " + s.file.getName());
        }
    }

    private static void deleteTree(File f) {
        File[] children = f.listFiles();
        if (children != null) {
            for (File c : children) deleteTree(c);
        }
        if (!f.delete()) Log.w(TAG, "could not remove " + f.getName());
    }
}
