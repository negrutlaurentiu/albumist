package io.github.negrutlaurentiu.albumist;

import android.content.Context;
import android.database.Cursor;
import android.database.SQLException;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;
import android.database.sqlite.SQLiteStatement;
import android.util.Log;

import java.io.File;
import java.util.ArrayList;
import java.util.List;
import java.util.function.BooleanSupplier;
import java.util.function.Predicate;

/**
 * The dates and coordinates read from the photos' EXIF, so only the first scan of a library is slow. It holds only
 * what the app may read now: photos that are gone or no longer allowed are removed, and the whole file is deleted when
 * the user takes the access back. It lives in the no-backup folder (MediaStore ids mean nothing on another phone).
 * <p>
 * It is only a cache: when the database fails, the scan reads the files again. All methods are safe on any thread.
 */
final class MetaStore {
    private static final String TAG = "AlbumistMeta";
    private static final String FILE = "gallery-meta.db";
    /** Raise it when the table or what is read from the files changes: the old rows are dropped. */
    private static final int VERSION = 1;

    /** What the EXIF of one photo says. */
    static final class Meta {
        long id;
        /** With `size`: the file these values were read from; when either differs, the row is stale. */
        long modified;
        long size;
        /** The date text as in the file, or null. */
        String date;
        /** NaN when the photo has no place, or when it was not readable. */
        double lat = Double.NaN;
        double lng = Double.NaN;
        /** Whether the location could be read at all: without the permission Android blanks it in the bytes. */
        boolean locationRead;
    }

    private final File file;
    private final SQLiteOpenHelper helper;
    private boolean closed;

    MetaStore(Context context) {
        file = new File(context.getNoBackupFilesDir(), FILE);
        helper = new SQLiteOpenHelper(context, file.getAbsolutePath(), null, VERSION) {
            @Override
            public void onCreate(SQLiteDatabase db) {
                db.execSQL("CREATE TABLE meta(id INTEGER PRIMARY KEY, mtime INTEGER NOT NULL, size INTEGER NOT NULL,"
                        + " taken TEXT, lat REAL, lng REAL, loc_read INTEGER NOT NULL)");
            }

            @Override
            public void onUpgrade(SQLiteDatabase db, int from, int to) {
                db.execSQL("DROP TABLE IF EXISTS meta");
                onCreate(db);
            }

            @Override
            public void onDowngrade(SQLiteDatabase db, int from, int to) {
                onUpgrade(db, from, to);
            }
        };
    }

    /**
     * Hands every row to `use` and removes those it returns false for. They are removed after the last row was read: a
     * cursor holds about 5000 rows at a time and runs its query again for the next ones, by position, so with rows
     * gone meanwhile it looks for some that are no longer there and throws.
     */
    synchronized void load(Predicate<Meta> use) {
        if (closed || !file.exists()) return;
        List<Long> stale = new ArrayList<>();
        try {
            SQLiteDatabase db = helper.getWritableDatabase();
            try (Cursor c = db.rawQuery("SELECT id, mtime, size, taken, lat, lng, loc_read FROM meta", null)) {
                while (c.moveToNext()) {
                    Meta m = new Meta();
                    m.id = c.getLong(0);
                    m.modified = c.getLong(1);
                    m.size = c.getLong(2);
                    m.date = c.getString(3);
                    if (!c.isNull(4) && !c.isNull(5)) {
                        m.lat = c.getDouble(4);
                        m.lng = c.getDouble(5);
                    }
                    m.locationRead = c.getInt(6) != 0;
                    if (!use.test(m)) stale.add(m.id);
                }
            }
            if (stale.isEmpty()) return;
            db.beginTransaction();
            try (SQLiteStatement drop = db.compileStatement("DELETE FROM meta WHERE id = ?")) {
                for (long id : stale) {
                    drop.bindLong(1, id);
                    drop.executeUpdateDelete();
                }
                db.setTransactionSuccessful();
            } finally {
                db.endTransaction();
            }
        } catch (SQLException | IllegalStateException e) { // a cursor that cannot be read throws the second
            Log.e(TAG, "cached photo dates unreadable: the files are read again", e);
        }
    }

    /**
     * Stores the rows, unless `current` says that their scan was stopped. The check runs under the same lock as
     * delete(), so a scan that was still finishing cannot write coordinates back after the access was taken away.
     */
    synchronized void save(List<Meta> rows, BooleanSupplier current) {
        if (closed || rows.isEmpty() || !current.getAsBoolean()) return;
        try {
            SQLiteDatabase db = helper.getWritableDatabase();
            db.beginTransaction();
            try (SQLiteStatement put = db.compileStatement(
                    "INSERT OR REPLACE INTO meta(id, mtime, size, taken, lat, lng, loc_read) VALUES(?,?,?,?,?,?,?)")) {
                for (Meta m : rows) {
                    put.clearBindings(); // an unbound value is NULL
                    put.bindLong(1, m.id);
                    put.bindLong(2, m.modified);
                    put.bindLong(3, m.size);
                    if (m.date != null) put.bindString(4, m.date);
                    if (!Double.isNaN(m.lat) && !Double.isNaN(m.lng)) {
                        put.bindDouble(5, m.lat);
                        put.bindDouble(6, m.lng);
                    }
                    put.bindLong(7, m.locationRead ? 1 : 0);
                    put.executeInsert();
                }
                db.setTransactionSuccessful();
            } finally {
                db.endTransaction();
            }
        } catch (SQLException e) {
            Log.e(TAG, "photo dates not cached: they will be read again next time", e);
        }
    }

    /** The access was taken back: nothing read from the photos stays on the phone. */
    synchronized void delete() {
        if (!file.exists()) return;
        helper.close();
        if (SQLiteDatabase.deleteDatabase(file)) Log.i(TAG, "no access to the photos: their cached dates are deleted");
        else Log.e(TAG, "the cached photo dates could not be deleted");
    }

    synchronized void close() {
        closed = true;
        helper.close();
    }
}
