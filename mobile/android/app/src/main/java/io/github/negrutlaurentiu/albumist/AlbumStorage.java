package io.github.negrutlaurentiu.albumist;

import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.SQLException;
import android.database.sqlite.SQLiteDatabase;
import android.util.Log;

import java.io.File;

/**
 * Keeps the WebView from deleting the albums when the phone runs short of space.
 * <p>
 * Albums (IndexedDB) and photo copies (OPFS) are browser storage, and Chromium treats that as a cache: with less than
 * 10% of the disk (at most 2 GB) free it deletes the storage of the whole app, some five minutes after the start or at
 * once when a write finds the disk full. A browser spares what navigator.storage.persist() marked, but a WebView
 * always refuses that. So the app sets the same mark itself, in the WebView's list of storages, a small SQLite file in
 * the app's own data folder.
 * <p>
 * It must be done before the process has a WebView: from then on Chromium has the file open, and a second SQLite library
 * on an open file can damage it. The entry appears when the page first stores something, so the first run of a new
 * installation is not protected yet; reserve() keeps imports away from the limit meanwhile. A future WebView may keep
 * its list in another way: then nothing is marked, the log says so, and reserve() stays careful.
 */
final class AlbumStorage {
    private static final String TAG = "AlbumistStorage";
    private static final String LIST = "app_webview/Default/WebStorage/QuotaManager";
    private static final long MB = 1024 * 1024;
    private static final long GB = 1024 * MB;

    private static boolean done; // main thread
    private static volatile boolean kept;

    private AlbumStorage() {}

    /** Marks the albums' storage as not to be deleted. Call before the first WebView; later calls do nothing. */
    static void keep(Context ctx) {
        if (done) return;
        done = true;
        File list = new File(ctx.getDataDir(), LIST);
        if (!list.isFile()) return; // the first run
        // The error handler replaces Android's, which would delete a damaged file: mending it is up to Chromium.
        try (SQLiteDatabase db = SQLiteDatabase.openDatabase(list.getPath(), null,
                SQLiteDatabase.OPEN_READWRITE | SQLiteDatabase.NO_LOCALIZED_COLLATORS,
                broken -> Log.w(TAG, "the WebView's storage list is damaged"))) {
            String where = "storage_key = ?";
            String[] key = {MainActivity.ORIGIN + "/"};
            ContentValues mark = new ContentValues();
            mark.put("persistent", 1);
            db.update("buckets", mark, where + " AND persistent = 0", key);
            try (Cursor c = db.query("buckets", new String[]{"persistent"}, where, key, null, null, null)) {
                kept = c.moveToFirst() && c.getInt(0) == 1;
            }
        } catch (SQLException | IllegalStateException e) {
            Log.w(TAG, "the albums' storage could not be marked as kept", e);
        }
        if (!kept) Log.w(TAG, "the albums' storage is not protected in this run");
    }

    /** Bytes the album's copies can still take. */
    static long room(Context ctx) {
        File dir = ctx.getFilesDir();
        return Math.max(0, dir.getUsableSpace() - reserve(dir.getTotalSpace(), kept));
    }

    /**
     * Free bytes that imports leave alone on a disk of `total` bytes. Chromium refuses to write into the last 1% (at
     * most 1 GB), and the phone itself needs some room; without the mark above, going under 10% (at most 2 GB) would
     * cost every album.
     */
    static long reserve(long total, boolean kept) {
        return kept ? Math.max(200 * MB, Math.min(total / 100, GB)) : Math.max(200 * MB, Math.min(total / 10, 2 * GB));
    }
}
