package io.github.negrutlaurentiu.albumist;

import android.content.ContentResolver;
import android.content.Context;
import android.content.res.AssetFileDescriptor;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.ColorSpace;
import android.graphics.ImageDecoder;
import android.graphics.Matrix;
import android.graphics.Point;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.CancellationSignal;
import android.os.OperationCanceledException;
import android.provider.DocumentsContract;
import android.provider.MediaStore;
import android.util.Log;
import android.util.Size;
import android.webkit.WebResourceResponse;

import androidx.annotation.NonNull;
import androidx.annotation.RequiresApi;
import androidx.webkit.WebViewAssetLoader;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;
import java.util.function.Predicate;

/**
 * Answers /gallery/... (the forms are in GalleryPaths): the list of the phone's photos, the dates and places read from
 * them, thumbnails and originals. Nothing is copied or kept outside this app, and the page never names a file: it sends
 * ids, which count only when the current index holds them.
 * <p>
 * The WebView calls handle() on a small pool of its own background threads, several at once, and the page's other
 * requests need the same threads. So every answer is complete when it is returned (no stream left open on MediaStore,
 * but for the originals), the work per photo is limited, and nothing waits for the EXIF scan. The permission is checked
 * on every request: the user can take it back at any moment.
 */
final class GalleryHandler implements WebViewAssetLoader.PathHandler {
    private static final String TAG = "AlbumistGallery";
    private static final String PLACES = "places/places.bin";
    private static final int THUMBS_AT_ONCE = 4;
    private static final int WAIT_SECONDS = 5;
    private static final int THUMB_SIDE = 512;
    /** More than any thumbnail: a phone whose gallery answers with the photo itself gets a decoded one instead. */
    private static final int MAX_THUMB_BYTES = 1 << 20;
    private static final int THUMB_QUALITY = 80;
    private static final int PREVIEW_QUALITY = 85;
    /** What an album prints from (and a HEIC's thumbnail is made from), compressed again there: little loss here. */
    private static final int PRINT_QUALITY = 95;

    private final Context context;
    private final ContentResolver resolver;
    private final MetaStore store;
    private final PlaceNames places = new PlaceNames();
    private final Semaphore thumbs = new Semaphore(THUMBS_AT_ONCE, true);
    private final Semaphore decodes = new Semaphore(1, true);
    /** Stops the reading of the library when the activity goes; only one reading runs at a time. */
    private final CancellationSignal closing = new CancellationSignal();

    /** Held while MediaStore is read, so two requests do not read the whole library side by side. */
    private final Object reading = new Object();
    /** Guards the fields below; never held during I/O, so close() can take it on the UI thread. */
    private final Object state = new Object();
    private GalleryIndex index;
    private MetaScanner scanner;
    private boolean closed;

    GalleryHandler(Context context) {
        this.context = context.getApplicationContext();
        resolver = this.context.getContentResolver();
        store = new MetaStore(this.context);
    }

    // ------------------------------------------------------------------ requests (the WebView's threads)

    @Override
    public WebResourceResponse handle(@NonNull String path) {
        GalleryPaths p = GalleryPaths.parse(path);
        if (p == null) {
            Log.w(TAG, "refused gallery path");
            return Responses.notFound();
        }
        try {
            if (!allowed()) return Responses.forbidden();
            switch (p.kind) {
                case INDEX:
                    return readIndex();
                case META:
                    return meta(p);
                case THUMB:
                    return thumb(p.id);
                case FULL:
                    return full(p.id);
                default:
                    return jpeg(p.id, p.edge);
            }
        } catch (SecurityException e) {
            Log.w(TAG, "no access: " + p.kind, e);
            return Responses.forbidden();
        } catch (FileNotFoundException e) {
            Log.w(TAG, p.kind + ": the photo is gone or not readable: " + e.getMessage());
            return Responses.notFound();
        } catch (IOException | RuntimeException e) {
            Log.e(TAG, p.kind + " failed", e);
            boolean onePhoto = p.kind != GalleryPaths.Kind.INDEX && p.kind != GalleryPaths.Kind.META;
            return onePhoto ? Responses.notFound() : Responses.failed();
        } catch (OutOfMemoryError e) {
            Log.e(TAG, p.kind + ": not enough memory now", e);
            return Responses.busy();
        }
    }

    private WebResourceResponse readIndex() {
        synchronized (reading) {
            Predicate<String> granted = GalleryAccess.granted(context);
            String level = GalleryAccess.level(Build.VERSION.SDK_INT, granted);
            if (GalleryAccess.DENIED.equals(level)) return Responses.forbidden();
            GalleryIndex.Builder builder =
                    new GalleryIndex.Builder(level, GalleryAccess.location(Build.VERSION.SDK_INT, granted));
            long start = System.nanoTime();
            try {
                GalleryIndex.query(resolver, context.getPackageName(), builder, closing);
            } catch (OperationCanceledException e) {
                return Responses.failed(); // the activity is gone, and the page with it
            } catch (FileNotFoundException e) {
                Log.e(TAG, "the photos could not be listed", e);
                return Responses.failed();
            }
            GalleryIndex fresh = builder.build();
            synchronized (state) {
                if (closed) return Responses.failed();
                // The same photos: the running (or finished) scan goes on, and the page keeps its place in it.
                if (index == null || !index.gen.equals(fresh.gen) || scanner.stopped()) {
                    if (scanner != null) scanner.cancel();
                    index = fresh;
                    scanner = new MetaScanner(fresh, resolver, store, places, this::allowed);
                    scanner.start();
                }
            }
            Log.i(TAG, "index: " + fresh.count + " photos in " + (System.nanoTime() - start) / 1_000_000 + " ms");
            return Responses.json(builder.json());
        }
    }

    private WebResourceResponse meta(GalleryPaths p) {
        MetaScanner s;
        synchronized (state) {
            s = scanner;
        }
        if (s == null || !s.index.gen.equals(p.gen)) return Responses.gone();
        return Responses.json(s.batch(p.from).getBytes(StandardCharsets.UTF_8));
    }

    private WebResourceResponse thumb(long id) throws IOException {
        GalleryIndex now = holding(id);
        if (now == null) return Responses.notFound();
        if (!enter(thumbs)) return Responses.busy();
        try {
            byte[] jpeg = Build.VERSION.SDK_INT >= 29 ? storedThumbnail(id) : oldThumbnail(id, now);
            return jpeg == null ? Responses.notFound() : Responses.thumbnail(jpeg);
        } finally {
            thumbs.release();
        }
    }

    /**
     * The original bytes. With the location permission Android leaves the coordinates in, which the page's EXIF reader
     * ignores; an export is a new picture without them.
     */
    private WebResourceResponse full(long id) throws IOException {
        GalleryIndex now = holding(id);
        if (now == null) return Responses.notFound();
        InputStream in = resolver.openInputStream(GalleryIndex.uri(id));
        if (in == null) throw new FileNotFoundException("the provider returned no stream");
        String type = now.type(now.find(id));
        return Responses.noStore(type.isEmpty() ? "application/octet-stream" : type, in);
    }

    private WebResourceResponse jpeg(long id, int edge) throws IOException {
        GalleryIndex now = holding(id);
        if (now == null) return Responses.notFound();
        if (!enter(decodes)) return Responses.busy();
        try {
            Bitmap photo = decode(id, edge, now.orientation(now.find(id)));
            if (photo == null) return Responses.unsupported();
            byte[] jpeg = compress(photo, edge > 1600 ? PRINT_QUALITY : PREVIEW_QUALITY);
            return Responses.noStore("image/jpeg", new ByteArrayInputStream(jpeg));
        } finally {
            decodes.release();
        }
    }

    /** The current index when it holds this photo, else null: no other id is ever opened. */
    private GalleryIndex holding(long id) {
        synchronized (state) {
            return index != null && index.find(id) >= 0 ? index : null;
        }
    }

    private boolean allowed() {
        return !GalleryAccess.DENIED.equals(GalleryAccess.level(Build.VERSION.SDK_INT, GalleryAccess.granted(context)));
    }

    /** Waits for a free place, at most WAIT_SECONDS. */
    private static boolean enter(Semaphore gate) {
        try {
            return gate.tryAcquire(WAIT_SECONDS, TimeUnit.SECONDS);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return false;
        }
    }

    // ------------------------------------------------------------------ pictures

    /** Android 10+: the JPEG that MediaStore keeps for this photo (upright, HEIC included), not encoded again. */
    @RequiresApi(29)
    private byte[] storedThumbnail(long id) throws IOException {
        Uri uri = GalleryIndex.uri(id);
        Bundle wanted = new Bundle();
        wanted.putParcelable(ContentResolver.EXTRA_SIZE, new Point(THUMB_SIDE, THUMB_SIDE));
        try (AssetFileDescriptor file = resolver.openTypedAssetFile(uri, "image/*", wanted, null)) {
            if (file == null) throw new FileNotFoundException("no thumbnail");
            Bundle extras = file.getExtras();
            boolean upright = extras == null || extras.getInt(DocumentsContract.EXTRA_ORIENTATION, 0) == 0;
            if (upright) {
                try (InputStream in = file.createInputStream()) {
                    byte[] jpeg = readJpeg(in);
                    if (jpeg != null) return jpeg;
                }
            }
        }
        // some phones answer with another format, the photo itself, or a picture that still has to be turned
        return compress(resolver.loadThumbnail(uri, new Size(THUMB_SIDE, THUMB_SIDE), null), THUMB_QUALITY);
    }

    /** The stream's bytes when they are a JPEG of a thumbnail's size, else null. */
    private static byte[] readJpeg(InputStream in) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream(1 << 16);
        byte[] buffer = new byte[1 << 14];
        for (int n; (n = in.read(buffer)) > 0; ) {
            out.write(buffer, 0, n);
            if (out.size() > MAX_THUMB_BYTES) return null;
        }
        byte[] b = out.toByteArray();
        return b.length > 2 && (b[0] & 255) == 0xff && (b[1] & 255) == 0xd8 && (b[2] & 255) == 0xff ? b : null;
    }

    /** Android 8 and 9: a bitmap that is not turned upright. */
    @SuppressWarnings("deprecation")
    private byte[] oldThumbnail(long id, GalleryIndex now) throws IOException {
        int orientation = now.orientation(now.find(id));
        Bitmap b = MediaStore.Images.Thumbnails.getThumbnail(resolver, id, MediaStore.Images.Thumbnails.MINI_KIND, null);
        b = b != null ? turn(b, orientation, 1) : decode(id, THUMB_SIDE, orientation);
        return b == null ? null : compress(b, THUMB_QUALITY);
    }

    /** The photo upright, with its long side at most `edge`; null when this phone cannot decode it. */
    private Bitmap decode(long id, int edge, int orientation) throws IOException {
        Uri uri = GalleryIndex.uri(id);
        return Build.VERSION.SDK_INT >= 28 ? decodeModern(uri, edge) : decodeOld(uri, edge, orientation);
    }

    @RequiresApi(28)
    private Bitmap decodeModern(Uri uri, int edge) throws IOException {
        try {
            return ImageDecoder.decodeBitmap(ImageDecoder.createSource(resolver, uri), (decoder, info, source) -> {
                Size full = info.getSize();
                int side = Math.max(full.getWidth(), full.getHeight());
                if (side > edge) {
                    decoder.setTargetSize(Math.max(1, Math.round((float) full.getWidth() * edge / side)),
                            Math.max(1, Math.round((float) full.getHeight() * edge / side)));
                }
                decoder.setAllocator(ImageDecoder.ALLOCATOR_SOFTWARE); // compress() needs the pixels in memory
                decoder.setTargetColorSpace(ColorSpace.get(ColorSpace.Named.SRGB)); // as the page's canvas makes it
            });
        } catch (FileNotFoundException e) {
            throw e; // gone, which is not "cannot decode"
        } catch (IOException e) {
            Log.w(TAG, "a photo could not be decoded: " + e.getMessage());
            return null;
        }
    }

    private Bitmap decodeOld(Uri uri, int edge, int orientation) throws IOException {
        BitmapFactory.Options o = new BitmapFactory.Options();
        o.inJustDecodeBounds = true;
        decodeOld(uri, o);
        int side = Math.max(o.outWidth, o.outHeight);
        if (side <= 0) return null;
        o.inJustDecodeBounds = false;
        o.inSampleSize = 1;
        while (side / (o.inSampleSize * 2) >= edge) o.inSampleSize *= 2;
        Bitmap b = decodeOld(uri, o);
        if (b == null) return null;
        return turn(b, orientation, Math.min(1f, (float) edge / Math.max(b.getWidth(), b.getHeight())));
    }

    private Bitmap decodeOld(Uri uri, BitmapFactory.Options o) throws IOException {
        try (InputStream in = resolver.openInputStream(uri)) {
            if (in == null) throw new FileNotFoundException("the provider returned no stream");
            return BitmapFactory.decodeStream(in, null, o);
        }
    }

    private static Bitmap turn(Bitmap b, int degrees, float scale) {
        if (degrees % 360 == 0 && scale == 1) return b;
        Matrix m = new Matrix();
        m.postScale(scale, scale);
        m.postRotate(degrees);
        Bitmap turned = Bitmap.createBitmap(b, 0, 0, b.getWidth(), b.getHeight(), m, true);
        if (turned != b) b.recycle();
        return turned;
    }

    /** The bitmap as a JPEG, transparent parts on white (JPEG would make them black). The bitmap is used up. */
    private static byte[] compress(Bitmap bitmap, int quality) throws IOException {
        Bitmap b = bitmap;
        if (b.hasAlpha()) {
            b = Bitmap.createBitmap(bitmap.getWidth(), bitmap.getHeight(), Bitmap.Config.ARGB_8888);
            Canvas canvas = new Canvas(b);
            canvas.drawColor(Color.WHITE);
            canvas.drawBitmap(bitmap, 0, 0, null);
            bitmap.recycle();
        }
        ByteArrayOutputStream out = new ByteArrayOutputStream(1 << 18);
        boolean ok = b.compress(Bitmap.CompressFormat.JPEG, quality, out);
        b.recycle();
        if (!ok) throw new IOException("JPEG encoding failed");
        return out.toByteArray();
    }

    // ------------------------------------------------------------------ lifecycle (the UI thread; none of it waits)

    /** Called with every reading of the permission: without access, what was read from the photos is deleted. */
    void onAccess(String level) {
        if (GalleryAccess.DENIED.equals(level)) new Thread(this::forget, "albumist-forget").start();
    }

    private void forget() {
        synchronized (reading) {
            if (allowed()) return; // allowed again while this thread was starting
            synchronized (state) {
                if (scanner != null) scanner.cancel();
                scanner = null;
                index = null;
            }
            store.delete();
        }
    }

    /** The activity is being destroyed: its page is gone, and the next one starts with a new handler. */
    void close() {
        synchronized (state) {
            closed = true;
            if (scanner != null) scanner.cancel();
            scanner = null;
            index = null;
        }
        // Both can wait for another thread (a binder call, a save in progress).
        new Thread(() -> {
            closing.cancel();
            store.close();
        }, "albumist-gallery-close").start();
    }

    // ------------------------------------------------------------------ place names

    /** The bundled place table, loaded when the first photo with coordinates turns up. */
    private final class PlaceNames implements MetaScanner.Places {
        /** Cells of 0.002 degrees, about 200 m: people take many photos in one spot, and a lookup is slow for thousands. */
        private static final double CELLS_PER_DEGREE = 500;
        private final Map<Long, Integer> cells = new HashMap<>();
        private PlaceIndex table;
        private boolean failed;

        @Override
        public int find(double lat, double lng) {
            PlaceIndex t = table();
            if (t == null) return -1;
            long y = Math.round(lat * CELLS_PER_DEGREE);
            long x = Math.round(lng * CELLS_PER_DEGREE);
            long cell = y * 1_000_000 + x;
            synchronized (cells) {
                Integer known = cells.get(cell);
                if (known != null) return known;
            }
            // Looked up at the middle of the cell, so the answer does not depend on which photo came first.
            int place = t.find(y / CELLS_PER_DEGREE, x / CELLS_PER_DEGREE);
            synchronized (cells) {
                cells.put(cell, place);
            }
            return place;
        }

        @Override
        public String[] get(int place) {
            return table().get(place);
        }

        private synchronized PlaceIndex table() {
            if (table != null || failed) return table;
            try (InputStream in = context.getAssets().open(PLACES)) {
                table = PlaceIndex.load(in);
            } catch (IOException | RuntimeException e) {
                failed = true;
                Log.e(TAG, "the place table is unreadable: the photos get no places", e);
            }
            return table;
        }
    }
}
