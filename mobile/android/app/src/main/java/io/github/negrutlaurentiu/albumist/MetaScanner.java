package io.github.negrutlaurentiu.albumist;

import android.annotation.SuppressLint;
import android.content.ContentResolver;
import android.media.ExifInterface;
import android.net.Uri;
import android.os.Build;
import android.os.ParcelFileDescriptor;
import android.os.Process;
import android.provider.MediaStore;
import android.system.ErrnoException;
import android.system.Os;
import android.system.OsConstants;
import android.util.Log;

import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.BitSet;
import java.util.List;
import java.util.TreeSet;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.BooleanSupplier;

/**
 * Reads the EXIF date and place of every photo of one index, in the background: first what the cache already knows,
 * then the files, on three low-priority threads. MediaStore gives neither value reliably (its date is often missing or
 * shifted by the time zone, its coordinates are always empty).
 * <p>
 * The page polls the results with batch(): rows are only ever added, in the order they finish, so a page that asks
 * again from where it stopped misses nothing. A photo that cannot be read still gets a row, or the count would never
 * reach the total.
 */
final class MetaScanner {
    /** Rows in one answer. */
    static final int BATCH = 2000;
    private static final String TAG = "AlbumistMeta";
    private static final int THREADS = 3;
    private static final int SAVE_EVERY = 100;
    /**
     * Below the page and the thumbnails, but one step above THREAD_PRIORITY_BACKGROUND: from there on Android moves
     * the thread to a small share of the slowest cores, and the scan would take many times longer.
     */
    private static final int PRIORITY = Process.THREAD_PRIORITY_BACKGROUND + Process.THREAD_PRIORITY_MORE_FAVORABLE;

    /** Names places; loading the table may fail, the dates must still come. */
    interface Places {
        /** The place of these coordinates, or -1. */
        int find(double lat, double lng);

        /** {Romanian name, English name, country code, Romanian county or ""}. */
        String[] get(int place);
    }

    final GalleryIndex index;
    private final ContentResolver resolver;
    private final MetaStore store;
    private final Places places;
    /** Whether the app may still read photos at all; a scan stops as soon as it may not. */
    private final BooleanSupplier allowed;
    private volatile boolean cancelled;

    // Finished rows. Entries below `finished` never change, so they are read outside the lock.
    private final long[] ids;
    private final String[] dates;
    private final double[] lats;
    private final double[] lngs;
    private final int[] place;
    private int finished;

    private int[] order = {};
    private final AtomicInteger next = new AtomicInteger();
    private final AtomicInteger working = new AtomicInteger(THREADS);
    private final List<MetaStore.Meta> unsaved = new ArrayList<>();

    MetaScanner(GalleryIndex index, ContentResolver resolver, MetaStore store, Places places,
                BooleanSupplier allowed) {
        this.index = index;
        this.resolver = resolver;
        this.store = store;
        this.places = places;
        this.allowed = allowed;
        ids = new long[index.count];
        dates = new String[index.count];
        lats = new double[index.count];
        lngs = new double[index.count];
        place = new int[index.count];
    }

    void start() {
        new Thread(() -> {
            Process.setThreadPriority(PRIORITY);
            order = index.scanOrder(cached());
            for (int i = 1; i < THREADS; i++) new Thread(this::work, "albumist-exif-" + i).start();
            work();
        }, "albumist-exif-0").start();
    }

    /** Stops after the file being read. What was read since the last save is dropped. */
    void cancel() {
        cancelled = true;
    }

    /** Whether it ended before the last photo: it will never report the rest. */
    boolean stopped() {
        return cancelled;
    }

    // ------------------------------------------------------------------ the page's side

    /** The rows from `from` on, as JSON (at most BATCH). Never waits for the scan. */
    String batch(int from) {
        int have;
        synchronized (this) {
            have = finished;
        }
        int start = Math.min(from, have);
        int end = Math.min(have, start + BATCH);
        StringBuilder out = new StringBuilder(64 + (end - start) * 64);
        out.append("{\"v\":1,\"next\":").append(end).append(",\"total\":").append(ids.length)
                .append(",\"done\":").append(end == ids.length).append(",\"rows\":[");
        TreeSet<Integer> used = new TreeSet<>();
        for (int i = start; i < end; i++) {
            if (i > start) out.append(',');
            appendRow(out, ids[i], dates[i], lats[i], lngs[i], place[i]);
            if (place[i] >= 0) used.add(place[i]);
        }
        out.append("],\"places\":{");
        boolean first = true;
        for (int p : used) {
            if (!first) out.append(',');
            first = false;
            out.append('"').append(p).append("\":");
            appendPlace(out, places.get(p));
        }
        return out.append("}}").toString();
    }

    static void appendRow(StringBuilder out, long id, String date, double lat, double lng, int place) {
        out.append('[').append(id).append(',');
        if (date == null) out.append("null");
        else GalleryIndex.quote(out, date);
        if (Double.isNaN(lat) || Double.isNaN(lng)) out.append(",null,null,");
        else out.append(',').append(lat).append(',').append(lng).append(',');
        out.append(place).append(']');
    }

    static void appendPlace(StringBuilder out, String[] names) {
        out.append('[');
        for (int i = 0; i < names.length; i++) {
            if (i > 0) out.append(',');
            GalleryIndex.quote(out, names[i]);
        }
        out.append(']');
    }

    // ------------------------------------------------------------------ the scan

    /** Adds what the cache knows about this index's photos; the cache drops the rest. Returns the photos done. */
    private BitSet cached() {
        BitSet done = new BitSet(index.count);
        store.load(m -> {
            if (cancelled) return true;
            int i = index.find(m.id);
            if (i < 0 || m.modified != index.modified(i) || m.size != index.size(i)) return false;
            if (index.location && !m.locationRead) return false; // the location is allowed now: read the file again
            done.set(i);
            add(m);
            return true;
        });
        return done;
    }

    private void work() {
        Process.setThreadPriority(PRIORITY);
        byte[] buffer = new byte[ExifHead.HEAD_BYTES];
        int k;
        while (!cancelled && (k = next.getAndIncrement()) < order.length) {
            int i = order[k];
            MetaStore.Meta m = new MetaStore.Meta();
            m.id = index.id(i);
            m.modified = index.modified(i);
            m.size = index.size(i);
            boolean read = false;
            try {
                read(m, buffer);
                read = true;
            } catch (SecurityException e) {
                if (!allowed.getAsBoolean()) {
                    Log.w(TAG, "the access to the photos was taken back: the scan stops");
                    cancelled = true;
                    return;
                }
                Log.w(TAG, "a photo is no longer allowed");
            } catch (IOException e) {
                Log.w(TAG, "a photo's dates could not be read: " + e.getMessage()); // deleted since the index, usually
            } catch (RuntimeException | OutOfMemoryError e) {
                Log.e(TAG, "a photo's dates could not be read", e);
            }
            if (cancelled) return;
            add(m);
            if (read) save(m, false);
        }
        if (working.decrementAndGet() == 0) save(null, true);
    }

    private void add(MetaStore.Meta m) {
        // Coordinates cached under an earlier permission are not shown while the location is not allowed.
        boolean located = index.location && !Double.isNaN(m.lat) && !Double.isNaN(m.lng);
        int p = located ? places.find(m.lat, m.lng) : -1;
        synchronized (this) {
            ids[finished] = m.id;
            dates[finished] = m.date;
            lats[finished] = located ? m.lat : Double.NaN;
            lngs[finished] = located ? m.lng : Double.NaN;
            place[finished] = p;
            finished++;
        }
    }

    private void save(MetaStore.Meta m, boolean all) {
        List<MetaStore.Meta> rows;
        synchronized (unsaved) {
            if (m != null) unsaved.add(m);
            if (!all && unsaved.size() < SAVE_EVERY) return;
            rows = new ArrayList<>(unsaved);
            unsaved.clear();
        }
        store.save(rows, () -> !cancelled);
    }

    // ------------------------------------------------------------------ one file

    /** Fills in the date and the place of one photo from its file. */
    private void read(MetaStore.Meta m, byte[] buffer) throws IOException {
        Uri uri = GalleryIndex.uri(m.id);
        if (index.location && Build.VERSION.SDK_INT >= 29) {
            try {
                // Without this Android 10+ may hand out the bytes with the location blanked, which looks like "none".
                read(m, MediaStore.setRequireOriginal(uri), buffer);
                m.locationRead = true;
                return;
            } catch (UnsupportedOperationException e) {
                Log.w(TAG, "the location in a photo is not readable: " + e.getMessage());
            }
        }
        read(m, uri, buffer);
        m.locationRead = Build.VERSION.SDK_INT < 29;
    }

    private void read(MetaStore.Meta m, Uri uri, byte[] buffer) throws IOException {
        try (ParcelFileDescriptor file = resolver.openFileDescriptor(uri, "r")) {
            if (file == null) throw new IOException("the provider returned no file");
            ExifHead.Result r;
            try (InputStream in = new FileInputStream(file.getFileDescriptor())) { // leaves closing the file to `file`
                int len = fill(in, buffer, 0);
                boolean jpeg = len > 2 && (buffer[0] & 255) == 0xff && (buffer[1] & 255) == 0xd8;
                r = jpeg ? jpeg(in, buffer, len) : other(file);
            }
            m.date = r.date;
            m.lat = r.lat;
            m.lng = r.lng;
        }
    }

    private static ExifHead.Result jpeg(InputStream in, byte[] head, int len) throws IOException {
        ExifHead.Result r = ExifHead.read(head, len);
        if (!r.needMore || len < head.length) return r; // complete, or the whole file is already here
        byte[] more = Arrays.copyOf(head, ExifHead.MORE_BYTES);
        return ExifHead.read(more, fill(in, more, len));
    }

    /** HEIC, PNG, WebP, raw: the platform's reader (no library for it in the APK), which needs the file itself. */
    @SuppressLint("ExifInterface")
    private static ExifHead.Result other(ParcelFileDescriptor file) throws IOException {
        try {
            Os.lseek(file.getFileDescriptor(), 0, OsConstants.SEEK_SET);
        } catch (ErrnoException e) {
            throw new IOException("not a plain file", e);
        }
        ExifInterface exif = new ExifInterface(file.getFileDescriptor());
        float[] position = new float[2];
        return ExifHead.gps(exif.getLatLong(position) ? position : null,
                exif.getAttribute(ExifInterface.TAG_DATETIME_ORIGINAL),
                exif.getAttribute(ExifInterface.TAG_DATETIME_DIGITIZED),
                exif.getAttribute(ExifInterface.TAG_DATETIME));
    }

    /** Reads on from `at` until the buffer is full or the file ends; returns how much of the buffer is filled. */
    private static int fill(InputStream in, byte[] buffer, int at) throws IOException {
        int n;
        while (at < buffer.length && (n = in.read(buffer, at, buffer.length - at)) > 0) at += n;
        return at;
    }
}
