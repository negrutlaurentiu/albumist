package io.github.negrutlaurentiu.albumist;

import android.content.ClipData;
import android.content.ContentResolver;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.os.Bundle;
import android.provider.DocumentsContract;
import android.provider.MediaStore;
import android.provider.OpenableColumns;
import android.util.Log;
import android.webkit.WebResourceResponse;

import androidx.annotation.NonNull;
import androidx.core.content.IntentCompat;
import androidx.core.os.BundleCompat;
import androidx.webkit.WebViewAssetLoader;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.FileNotFoundException;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;

/**
 * Photos shared into Albumist from another app (ACTION_SEND / ACTION_SEND_MULTIPLE). They stay where they are: the
 * page reads them through https://appassets.androidplatform.net/shared/<batch>/<n>, which this handler answers from
 * the sending app's content URI (the read grant lasts as long as Albumist's task). Contract with the page:
 * mobile/app/import/picker.js (sharedFiles() lists them, clearShared() forgets them once imported).
 */
final class SharedFiles implements WebViewAssetLoader.PathHandler {
    static final String PREFIX = "/shared/";
    /** The page takes at most this many (import/picker.js MAX_SHARED). */
    static final int MAX = 1000;
    private static final String TAG = "AlbumistShared";
    private static final String STATE_URIS = "albumist.shared.uris";
    private static final String STATE_TYPES = "albumist.shared.types";
    private static final String STATE_TIMES = "albumist.shared.times";

    private final ContentResolver resolver;
    private final String ownAuthority;
    private final ArrayList<Uri> uris = new ArrayList<>();
    /** The type the sending app declared for each item (the intent's type), used when its provider names none. */
    private final ArrayList<String> declared = new ArrayList<>();
    /**
     * When each item was shared: its date when the provider has none. The page makes a photo's id from its date, so
     * the date must stay the same for as long as the photo waits, or a second import would not know the photo again.
     */
    private final ArrayList<Long> received = new ArrayList<>();
    private final Map<Uri, Meta> metas = new HashMap<>();
    private String batch = newBatch();
    private int leftOut;

    SharedFiles(ContentResolver resolver, String ownAuthority) {
        this.resolver = resolver;
        this.ownAuthority = ownAuthority;
    }

    private static String newBatch() {
        return UUID.randomUUID().toString().replace("-", "");
    }

    /** What the page is told about one shared file. */
    private static final class Meta {
        final String name;
        /** A concrete type ("image/jpeg"), or "" when neither the provider nor the sender named one. */
        final String type;
        /** Whether to offer it: the provider's or the sender's type is an image type, or the name a photo's. */
        final boolean photo;
        final long size;
        final long lastModified;
        final boolean readable;

        Meta(String name, String type, boolean photo, long size, long lastModified, boolean readable) {
            this.name = name;
            this.type = type;
            this.photo = photo;
            this.size = size;
            this.lastModified = lastModified;
            this.readable = readable;
        }
    }

    /** Adds the photos of a share intent; returns how many were new. Other intents add nothing. */
    synchronized int receive(Intent intent) {
        leftOut = 0; // told once: an intent that shares nothing (the app's icon) must not repeat the last share's count
        if (intent == null) return 0;
        String action = intent.getAction();
        if (!Intent.ACTION_SEND.equals(action) && !Intent.ACTION_SEND_MULTIPLE.equals(action)) return 0;
        LinkedHashSet<Uri> found = new LinkedHashSet<>();
        if (Intent.ACTION_SEND.equals(action)) {
            Uri one = IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri.class);
            if (one != null) found.add(one);
        } else {
            ArrayList<Uri> many = IntentCompat.getParcelableArrayListExtra(intent, Intent.EXTRA_STREAM, Uri.class);
            if (many != null) found.addAll(many);
        }
        ClipData clip = intent.getClipData();
        if (clip != null) {
            for (int i = 0; i < clip.getItemCount(); i++) {
                Uri u = clip.getItemAt(i).getUri();
                if (u != null) found.add(u);
            }
        }
        String type = FileNames.baseType(intent.getType());
        int added = 0;
        long now = System.currentTimeMillis();
        Set<Uri> waiting = new HashSet<>(uris);
        for (Uri u : found) {
            if (!acceptable(u)) {
                Log.w(TAG, "shared item left out (not a content URI from another app): " + u.getScheme());
                continue;
            }
            if (waiting.contains(u)) continue;
            if (uris.size() >= MAX) {
                leftOut++;
                continue;
            }
            uris.add(u);
            declared.add(type);
            received.add(now + added); // a millisecond apart: two files of one name and size stay two photos
            added++;
        }
        if (leftOut > 0) Log.w(TAG, "more than " + MAX + " shared files: " + leftOut + " left out");
        Log.i(TAG, "share received: " + found.size() + " items, " + added + " new, " + uris.size() + " waiting");
        return added;
    }

    /**
     * Only content:// URIs from another app. A file:// URI could point into Albumist's own private files, and our
     * own FileProvider only holds exports, so both are refused.
     */
    private boolean acceptable(Uri u) {
        return ContentResolver.SCHEME_CONTENT.equals(u.getScheme()) && u.getAuthority() != null
                && !u.getAuthority().equals(ownAuthority);
    }

    /** How many photos of the last share did not fit under MAX (the user has to be told: they would look lost). */
    synchronized int leftOut() {
        return leftOut;
    }

    synchronized int count() {
        return uris.size();
    }

    /** For onSaveInstanceState: the list survives the activity being recreated (the read grants live in the task). */
    synchronized void save(Bundle out) {
        out.putParcelableArrayList(STATE_URIS, new ArrayList<>(uris));
        out.putStringArrayList(STATE_TYPES, new ArrayList<>(declared));
        long[] times = new long[received.size()];
        for (int i = 0; i < times.length; i++) times[i] = received.get(i);
        out.putLongArray(STATE_TIMES, times);
    }

    synchronized void restore(Bundle in) {
        ArrayList<Uri> savedUris = BundleCompat.getParcelableArrayList(in, STATE_URIS, Uri.class);
        ArrayList<String> savedTypes = in.getStringArrayList(STATE_TYPES);
        long[] savedTimes = in.getLongArray(STATE_TIMES);
        long now = System.currentTimeMillis();
        uris.clear();
        declared.clear();
        received.clear();
        metas.clear();
        if (savedUris == null) return;
        for (int i = 0; i < savedUris.size(); i++) {
            Uri u = savedUris.get(i);
            if (u == null || !acceptable(u) || uris.size() >= MAX || uris.contains(u)) continue;
            uris.add(u);
            declared.add(savedTypes != null && i < savedTypes.size() ? savedTypes.get(i) : "");
            received.add(savedTimes != null && i < savedTimes.length ? savedTimes[i] : now + i);
        }
    }

    /** Forget every shared file (the page imported them). Their URLs stop working. */
    synchronized void clear() {
        uris.clear();
        declared.clear();
        received.clear();
        metas.clear();
        batch = newBatch();
    }

    /**
     * JSON [{url, name, type, size, lastModified}] of the shared photos, in share order. lastModified is never 0: a
     * provider without a date gets the time of the share. Runs on the bridge thread.
     */
    String listJson() {
        List<Uri> list;
        List<String> types;
        List<Long> times;
        String b;
        synchronized (this) {
            list = new ArrayList<>(uris);
            types = new ArrayList<>(declared);
            times = new ArrayList<>(received);
            b = batch;
        }
        JSONArray out = new JSONArray();
        for (int i = 0; i < list.size(); i++) {
            Meta m = metaFor(list.get(i), types.get(i));
            if (!m.readable || !m.photo) {
                Log.w(TAG, "shared item " + i + " left out: " + (m.readable ? "not a photo" : "unreadable"));
                continue;
            }
            try {
                JSONObject o = new JSONObject();
                o.put("url", MainActivity.ORIGIN + PREFIX + b + "/" + i);
                o.put("name", m.name);
                o.put("type", m.type);
                o.put("size", m.size);
                o.put("lastModified", m.lastModified > 0 ? m.lastModified : times.get(i));
                out.put(o);
            } catch (JSONException e) {
                Log.e(TAG, "shared file left out of the list", e);
            }
        }
        return out.toString();
    }

    private Meta metaFor(Uri uri, String declaredType) {
        synchronized (this) {
            Meta cached = metas.get(uri);
            if (cached != null) return cached;
        }
        Meta m = query(uri, declaredType);
        synchronized (this) {
            metas.put(uri, m);
        }
        return m;
    }

    /**
     * Name, type, size and date from the sending app's provider; columns a provider lacks are skipped. When the
     * provider names no type, the sender's declared one counts ("image/jpeg"; "image/*" only says it is a photo).
     */
    private Meta query(Uri uri, String declaredType) {
        String name = null;
        long size = -1;
        long modified = 0;
        String type = null;
        try {
            type = FileNames.baseType(resolver.getType(uri));
        } catch (RuntimeException e) {
            Log.w(TAG, "shared file type unknown", e);
        }
        if (type == null || type.isEmpty()) type = declaredType == null ? "" : declaredType;
        try (Cursor c = resolver.query(uri, null, null, null, null)) {
            if (c != null && !c.moveToFirst()) {
                // MediaStore answers an item the app may not read (or that is gone) with no row, not an error
                Log.w(TAG, "a shared file has no row in its provider: no access, or deleted");
                return new Meta("", "", false, -1, 0, false);
            }
            if (c != null) {
                name = string(c, OpenableColumns.DISPLAY_NAME);
                size = number(c, OpenableColumns.SIZE, -1);
                modified = number(c, DocumentsContract.Document.COLUMN_LAST_MODIFIED, 0);
                if (modified <= 0) {
                    long seconds = number(c, MediaStore.MediaColumns.DATE_MODIFIED, 0);
                    modified = seconds > 0 ? seconds * 1000 : 0;
                }
            }
        } catch (SecurityException e) {
            Log.w(TAG, "no read access to a shared file", e);
            return new Meta("", "", false, -1, 0, false);
        } catch (RuntimeException e) {
            // some providers refuse a query with no column list; the name then falls back to the URI
            Log.w(TAG, "shared file details unreadable", e);
        }
        String safe = FileNames.safeName(name);
        if (safe.isEmpty()) safe = FileNames.safeName(uri.getLastPathSegment());
        if (safe.isEmpty()) safe = "photo";
        boolean photo = FileNames.isPhoto(type, safe);
        String concrete = type.endsWith("/*") ? "" : type;
        if (FileNames.extension(safe).isEmpty()) safe = safe + FileNames.photoExtension(concrete);
        return new Meta(safe, concrete, photo, size, Math.max(0, modified), true);
    }

    private static String string(Cursor c, String column) {
        int i = c.getColumnIndex(column);
        return i >= 0 && !c.isNull(i) ? c.getString(i) : null;
    }

    private static long number(Cursor c, String column, long fallback) {
        int i = c.getColumnIndex(column);
        if (i < 0 || c.isNull(i)) return fallback;
        try {
            return c.getLong(i);
        } catch (RuntimeException e) {
            Log.w(TAG, "column " + column + " is not a number", e);
            return fallback;
        }
    }

    /** Answers /shared/<batch>/<n> with that file's bytes (IO thread). An old batch or a bad index is a 404. */
    @Override
    public WebResourceResponse handle(@NonNull String path) {
        int slash = path.indexOf('/');
        if (slash <= 0) return Responses.notFound();
        Uri uri;
        String declaredType;
        synchronized (this) {
            if (!path.substring(0, slash).equals(batch)) return Responses.notFound();
            int index;
            try {
                index = Integer.parseInt(path.substring(slash + 1));
            } catch (NumberFormatException e) {
                Log.w(TAG, "bad shared file path");
                return Responses.notFound();
            }
            if (index < 0 || index >= uris.size()) return Responses.notFound();
            uri = uris.get(index);
            declaredType = declared.get(index);
        }
        Meta m = metaFor(uri, declaredType);
        if (!m.readable || !m.photo) return Responses.notFound();
        try {
            InputStream in = resolver.openInputStream(uri);
            if (in == null) throw new FileNotFoundException("the provider returned no stream");
            return Responses.noStore(m.type.isEmpty() ? "application/octet-stream" : m.type, in);
        } catch (FileNotFoundException | SecurityException e) {
            Log.e(TAG, "shared file unreadable", e);
            return Responses.notFound();
        }
    }
}
