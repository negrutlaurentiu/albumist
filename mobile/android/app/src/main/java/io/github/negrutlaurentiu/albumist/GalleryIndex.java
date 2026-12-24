package io.github.negrutlaurentiu.albumist;

import android.annotation.SuppressLint;
import android.content.ContentResolver;
import android.content.ContentUris;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.CancellationSignal;
import android.provider.MediaStore;

import java.io.ByteArrayOutputStream;
import java.io.FileNotFoundException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.BitSet;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * One reading of the photos on the phone (MediaStore), never changed afterwards. The page gets it as JSON
 * (/gallery/index); the app keeps the few numbers it needs to open a photo by id and to read its EXIF. Only ids found
 * here are ever turned into a content URI. Everything but {@link #query} is pure and covered by the JVM unit tests.
 */
final class GalleryIndex {
    /** 16 hex digits: the same photos under the same access give the same value, and the page then changes nothing. */
    final String gen;
    final boolean location;
    final int count;
    private final long[] ids; // descending
    private final long[] size;
    private final long[] modified;
    private final long[] taken;
    private final short[] orientation;
    private final short[] type;
    private final String[] types;

    private GalleryIndex(Builder b, String gen) {
        this.gen = gen;
        location = b.location;
        count = b.count;
        ids = Arrays.copyOf(b.ids, count);
        size = Arrays.copyOf(b.size, count);
        modified = Arrays.copyOf(b.modified, count);
        taken = Arrays.copyOf(b.taken, count);
        orientation = Arrays.copyOf(b.orientation, count);
        type = Arrays.copyOf(b.type, count);
        types = new String[b.types.size()];
        for (Map.Entry<String, Integer> e : b.types.entrySet()) types[e.getValue()] = e.getKey();
    }

    /** The position of a photo, or -1 when it is not in this index. */
    int find(long id) {
        int lo = 0;
        int hi = count - 1;
        while (lo <= hi) {
            int mid = (lo + hi) >>> 1;
            if (ids[mid] == id) return mid;
            if (ids[mid] > id) lo = mid + 1;
            else hi = mid - 1;
        }
        return -1;
    }

    long id(int i) {
        return ids[i];
    }

    long size(int i) {
        return size[i];
    }

    long modified(int i) {
        return modified[i];
    }

    int orientation(int i) {
        return orientation[i];
    }

    String type(int i) {
        return types[type[i]];
    }

    /**
     * The order to read EXIF in, without the photos in `skip`: first those with no date in MediaStore (until their
     * EXIF is read, the page can only guess their date), then the newest.
     */
    int[] scanOrder(BitSet skip) {
        List<Integer> dated = new ArrayList<>();
        int[] order = new int[count - skip.cardinality()];
        int n = 0;
        for (int i = 0; i < count; i++) {
            if (skip.get(i)) continue;
            if (taken[i] == 0) order[n++] = i;
            else dated.add(i);
        }
        dated.sort((a, b) -> Long.compare(taken[b], taken[a]));
        for (int i : dated) order[n++] = i;
        return order;
    }

    // ------------------------------------------------------------------ building

    /** One MediaStore row as read; the builder decides what becomes of it. */
    static final class Row {
        long id;
        String name;
        String type;
        long size;
        /** Seconds, as MediaStore stores them. */
        long modifiedS;
        long takenMs;
        long addedS;
        int width;
        int height;
        int orientation;
        String bucketId;
        String bucketName;
        String path;
    }

    /** Collects the rows (newest id first) and writes the page's JSON as they come, so no row is held twice. */
    static final class Builder {
        private static final String NO_GEN = "0000000000000000";
        private static final int FLUSH = 8192;

        private final boolean location;
        private final ByteArrayOutputStream out = new ByteArrayOutputStream(1 << 16);
        private final StringBuilder text = new StringBuilder(FLUSH + 1024);
        private final Map<String, Integer> types = new HashMap<>();
        private final Map<String, Integer> buckets = new HashMap<>();
        private final StringBuilder bucketRows = new StringBuilder();
        private final int genAt;
        private int count;
        private long[] ids = new long[1024];
        private long[] size = new long[1024];
        private long[] modified = new long[1024];
        private long[] taken = new long[1024];
        private short[] orientation = new short[1024];
        private short[] type = new short[1024];
        private byte[] json;

        Builder(String access, boolean location) {
            this.location = location;
            text.append("{\"v\":1,\"gen\":\"");
            genAt = text.length();
            text.append(NO_GEN).append("\",\"access\":\"").append(access).append("\",\"location\":").append(location)
                    .append(",\"rows\":[");
        }

        /** Adds a photo; false when it is not one the page should see. */
        boolean add(Row r) {
            if (r.size <= 0) return false;
            String mime = FileNames.baseType(r.type);
            String name = photoName(r.name, r.id, mime);
            if (!FileNames.isPhoto(mime, name) || isDrawing(mime, name)) return false;
            // The cursor re-reads MediaStore window by window: a photo added meanwhile can show a row twice.
            if (count > 0 && r.id >= ids[count - 1]) return false;
            Integer t = types.get(mime);
            if (t == null) {
                if (types.size() == Short.MAX_VALUE) return false;
                t = types.size();
                types.put(mime, t);
            }
            if (count == ids.length) grow();
            boolean sized = r.width > 0 && r.height > 0;
            boolean turned = r.orientation == 90 || r.orientation == 270;
            ids[count] = r.id;
            size[count] = r.size;
            modified[count] = Math.max(0, r.modifiedS) * 1000;
            taken[count] = Math.max(0, r.takenMs); // -1: MediaStore could not read the date in the file
            orientation[count] = (short) r.orientation;
            type[count] = (short) (int) t;
            if (count > 0) text.append(',');
            text.append('[').append(r.id).append(',');
            quote(text, name);
            text.append(',').append(r.size).append(',').append(modified[count]).append(',').append(taken[count])
                    .append(',').append(Math.max(0, r.addedS) * 1000)
                    .append(',').append(!sized ? 0 : turned ? r.height : r.width)
                    .append(',').append(!sized ? 0 : turned ? r.width : r.height)
                    .append(',').append(bucket(r)).append(',').append((int) t).append(']');
            count++;
            if (text.length() >= FLUSH) flush();
            return true;
        }

        private int bucket(Row r) {
            String id = r.bucketId == null || r.bucketId.isEmpty() ? "root" : r.bucketId;
            Integer known = buckets.get(id);
            if (known != null) return known;
            int n = buckets.size();
            buckets.put(id, n);
            if (n > 0) bucketRows.append(',');
            bucketRows.append('[');
            quote(bucketRows, id);
            bucketRows.append(',');
            quote(bucketRows, r.bucketName == null ? "" : r.bucketName);
            bucketRows.append(',');
            quote(bucketRows, r.path == null ? "" : r.path);
            bucketRows.append(']');
            return n;
        }

        private void grow() {
            int n = ids.length * 2;
            ids = Arrays.copyOf(ids, n);
            size = Arrays.copyOf(size, n);
            modified = Arrays.copyOf(modified, n);
            taken = Arrays.copyOf(taken, n);
            orientation = Arrays.copyOf(orientation, n);
            type = Arrays.copyOf(type, n);
        }

        private void flush() {
            byte[] b = text.toString().getBytes(StandardCharsets.UTF_8);
            out.write(b, 0, b.length);
            text.setLength(0);
        }

        GalleryIndex build() {
            String[] names = new String[types.size()];
            for (Map.Entry<String, Integer> e : types.entrySet()) names[e.getValue()] = e.getKey();
            text.append("],\"types\":[");
            for (int i = 0; i < names.length; i++) {
                if (i > 0) text.append(',');
                quote(text, names[i]);
            }
            text.append("],\"buckets\":[").append(bucketRows).append("]}");
            flush();
            json = out.toByteArray();
            // The hash covers the whole answer (access and location included) with zeros where it then goes itself.
            String gen = hash(json);
            byte[] g = gen.getBytes(StandardCharsets.US_ASCII);
            System.arraycopy(g, 0, json, genAt, g.length);
            return new GalleryIndex(this, gen);
        }

        /** The answer for the page, after build(). */
        byte[] json() {
            return json;
        }
    }

    /**
     * The name a photo gets, the same as when it is shared from MediaStore (SharedFiles): the page derives the photo's
     * identity from name, size and date, and must recognise it on both ways in.
     */
    static String photoName(String displayName, long id, String type) {
        String name = FileNames.safeName(displayName);
        if (name.isEmpty()) name = Long.toString(id);
        return FileNames.extension(name).isEmpty() ? name + FileNames.photoExtension(type) : name;
    }

    /** GIF and SVG: images for MediaStore, never album photos. */
    private static boolean isDrawing(String type, String name) {
        String ext = FileNames.extension(name);
        return type.equals("image/gif") || type.startsWith("image/svg") || ext.equals("gif") || ext.equals("svg");
    }

    private static String hash(byte[] bytes) {
        try {
            byte[] d = MessageDigest.getInstance("SHA-256").digest(bytes);
            StringBuilder s = new StringBuilder(16);
            for (int i = 0; i < 8; i++) {
                s.append(Character.forDigit((d[i] >> 4) & 15, 16)).append(Character.forDigit(d[i] & 15, 16));
            }
            return s.toString();
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException("every Android has SHA-256", e);
        }
    }

    /** Appends a JSON string (folder and file names are other people's text: quotes, controls, broken surrogates). */
    static void quote(StringBuilder out, String s) {
        out.append('"');
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c == '"' || c == '\\') {
                out.append('\\').append(c);
            } else if (c < 0x20 || c == 0x7f || (Character.isSurrogate(c) && !isPaired(s, i))) {
                out.append("\\u");
                for (int shift = 12; shift >= 0; shift -= 4) out.append(Character.forDigit((c >> shift) & 15, 16));
            } else {
                out.append(c);
            }
        }
        out.append('"');
    }

    private static boolean isPaired(String s, int i) {
        char c = s.charAt(i);
        return Character.isHighSurrogate(c) ? i + 1 < s.length() && Character.isLowSurrogate(s.charAt(i + 1))
                : i > 0 && Character.isHighSurrogate(s.charAt(i - 1));
    }

    /**
     * Android 8 and 9 give a file path instead of RELATIVE_PATH: "/storage/emulated/0/DCIM/Camera/a.jpg" becomes
     * "DCIM/Camera/", as Android 10 writes it ("/" for a file in the storage root, "" when unknown).
     */
    @SuppressLint("SdCardPath") // recognised in MediaStore's answer, never opened
    static String relativePath(String data) {
        if (data == null || !data.startsWith("/")) return "";
        int from;
        if (data.startsWith("/storage/emulated/")) {
            from = data.indexOf('/', "/storage/emulated/".length());
        } else if (data.startsWith("/storage/")) {
            from = data.indexOf('/', "/storage/".length());
        } else if (data.startsWith("/sdcard/")) {
            from = "/sdcard".length();
        } else {
            from = 0;
        }
        int to = data.lastIndexOf('/');
        if (from < 0 || to < from) return "";
        return to == from ? "/" : data.substring(from + 1, to + 1);
    }

    // ------------------------------------------------------------------ MediaStore

    /** Every image on every mounted volume (the SD card included). */
    static Uri collection() {
        return Build.VERSION.SDK_INT >= 29 ? MediaStore.Images.Media.getContentUri(MediaStore.VOLUME_EXTERNAL)
                : MediaStore.Images.Media.EXTERNAL_CONTENT_URI;
    }

    static Uri uri(long id) {
        return ContentUris.withAppendedId(collection(), id);
    }

    /**
     * Reads the phone's photos into `into`; with partial access MediaStore lists only the allowed ones. Trashed files
     * and files still being written are left out by MediaStore itself. `ownPackage`'s files are Albumist's exports.
     */
    @SuppressLint("InlinedApi")
    @SuppressWarnings("deprecation") // DATA: the only path Android 8 and 9 have
    static void query(ContentResolver resolver, String ownPackage, Builder into, CancellationSignal cancel)
            throws FileNotFoundException {
        boolean modern = Build.VERSION.SDK_INT >= 29;
        List<String> columns = new ArrayList<>(Arrays.asList(
                MediaStore.Images.Media._ID, MediaStore.Images.Media.DISPLAY_NAME, MediaStore.Images.Media.MIME_TYPE,
                MediaStore.Images.Media.SIZE, MediaStore.Images.Media.DATE_MODIFIED, MediaStore.Images.Media.DATE_TAKEN,
                MediaStore.Images.Media.DATE_ADDED, MediaStore.Images.Media.WIDTH, MediaStore.Images.Media.HEIGHT,
                MediaStore.Images.Media.ORIENTATION, MediaStore.Images.Media.BUCKET_ID,
                MediaStore.Images.Media.BUCKET_DISPLAY_NAME,
                modern ? MediaStore.Images.Media.RELATIVE_PATH : MediaStore.Images.Media.DATA));
        if (modern) columns.add(MediaStore.Images.Media.OWNER_PACKAGE_NAME);
        try (Cursor c = resolver.query(collection(), columns.toArray(new String[0]), null, null,
                MediaStore.Images.Media._ID + " DESC", cancel)) {
            if (c == null) throw new FileNotFoundException("MediaStore gave no answer");
            Row r = new Row();
            while (c.moveToNext()) {
                if (modern && ownPackage.equals(c.getString(13))) continue;
                // the columns come in the order they were asked for; a null number reads as 0
                r.id = c.getLong(0);
                r.name = c.getString(1);
                r.type = c.getString(2);
                r.size = c.getLong(3);
                r.modifiedS = c.getLong(4);
                r.takenMs = c.getLong(5);
                r.addedS = c.getLong(6);
                r.width = c.getInt(7);
                r.height = c.getInt(8);
                r.orientation = c.getInt(9);
                r.bucketId = c.getString(10);
                r.bucketName = c.getString(11);
                r.path = modern ? c.getString(12) : relativePath(c.getString(12));
                into.add(r);
            }
        }
    }
}
