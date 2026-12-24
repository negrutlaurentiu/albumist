package io.github.negrutlaurentiu.albumist;

import android.Manifest;
import android.annotation.SuppressLint;
import android.content.Context;
import android.content.pm.PackageManager;

import androidx.core.content.ContextCompat;

import java.util.function.Predicate;

/**
 * What Albumist may read of the phone's photos, and what the user meets when asked again. The rules are pure (Android's
 * level and the granted permissions come in as arguments), so the JVM unit tests cover every Android version.
 * <p>
 * Android never says "the user refused for good": it is worked out from the last answer, kept only in memory (Android
 * and the user can change it at any time) and it only decides which button the page offers first.
 */
@SuppressLint("InlinedApi") // every permission name is used only from its own Android on; before that it is plain text
final class GalleryAccess {
    static final String FULL = "full";
    static final String PARTIAL = "partial";
    static final String DENIED = "denied";

    static final String ASK_DIALOG = "dialog";
    static final String ASK_ALL = "all";
    static final String ASK_PICKER = "picker";
    static final String ASK_SETTINGS = "settings";

    /** An answer faster than this came from Android itself: nobody reads and taps a dialog in that time. */
    static final long NO_DIALOG_MS = 400;

    private boolean blocked;
    private boolean asking;
    private boolean rationaleBefore;
    private long askedAt;

    // ------------------------------------------------------------------ rules

    /**
     * The permissions of one request. They go together: Android shows a single dialog for them, and refuses without
     * any dialog a request that names only the "selected photos" ones.
     */
    static String[] permissions(int sdk) {
        if (sdk >= 34) {
            return new String[]{Manifest.permission.READ_MEDIA_IMAGES,
                    Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED, Manifest.permission.ACCESS_MEDIA_LOCATION};
        }
        if (sdk >= 33) {
            return new String[]{Manifest.permission.READ_MEDIA_IMAGES, Manifest.permission.ACCESS_MEDIA_LOCATION};
        }
        if (sdk >= 29) {
            return new String[]{Manifest.permission.READ_EXTERNAL_STORAGE, Manifest.permission.ACCESS_MEDIA_LOCATION};
        }
        return new String[]{Manifest.permission.READ_EXTERNAL_STORAGE};
    }

    /** The permission that means "all photos"; its rationale flag tells what Android will show next. */
    static String allPhotos(int sdk) {
        return sdk >= 33 ? Manifest.permission.READ_MEDIA_IMAGES : Manifest.permission.READ_EXTERNAL_STORAGE;
    }

    static String level(int sdk, Predicate<String> granted) {
        if (granted.test(allPhotos(sdk))) return FULL;
        if (sdk >= 34 && granted.test(Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED)) return PARTIAL;
        return DENIED;
    }

    /** Whether the places in the photos can be read (before Android 10 they came with the storage permission). */
    static boolean location(int sdk, Predicate<String> granted) {
        return sdk < 29 || granted.test(Manifest.permission.ACCESS_MEDIA_LOCATION);
    }

    /**
     * What the user meets on the next request. `rationale` is shouldShowRequestPermissionRationale(allPhotos): with
     * partial access it turns false once Android stops offering "Allow all" and opens only its photo picker.
     */
    static String ask(String level, boolean rationale, boolean blocked) {
        if (PARTIAL.equals(level)) return rationale ? ASK_ALL : ASK_PICKER;
        return DENIED.equals(level) && blocked ? ASK_SETTINGS : ASK_DIALOG;
    }

    /**
     * Whether a refused request means Android will not ask again. The rationale flag is false both before the first
     * request and after the last allowed one, so it only counts together with a flag that was true before, or with an
     * answer too quick for a dialog. A dialog closed without an answer is neither.
     */
    static boolean blockedAfter(boolean rationaleBefore, boolean rationaleAfter, long tookMs) {
        return !rationaleAfter && (rationaleBefore || tookMs < NO_DIALOG_MS);
    }

    /** `sdk` is Android's level: the page names the dialog's button, and "Allow all" exists only from 34 (Android 14). */
    static String json(String level, boolean location, String ask, boolean photosApp, int sdk) {
        return "{\"access\":\"" + level + "\",\"location\":" + location + ",\"ask\":\"" + ask
                + "\",\"photosApp\":" + photosApp + ",\"sdk\":" + sdk + "}";
    }

    // ------------------------------------------------------------------ the last request (UI and bridge threads)

    /** Before the permission request; false when one is still open (Android would cancel the second one). */
    synchronized boolean begin(boolean rationale, long now) {
        if (asking) return false;
        asking = true;
        rationaleBefore = rationale;
        askedAt = now;
        return true;
    }

    /** After the answer. An answer to a request made before the activity was recreated has no start: not blocked. */
    synchronized void answered(String level, boolean rationale, long now) {
        blocked = asking && DENIED.equals(level) && blockedAfter(rationaleBefore, rationale, now - askedAt);
        asking = false;
    }

    /** What the user meets next, from the state as it is now. */
    synchronized String ask(String level, boolean rationale) {
        if (!DENIED.equals(level) || rationale) blocked = false; // changed in Settings since the refusal
        return ask(level, rationale, blocked);
    }

    // ------------------------------------------------------------------ Android

    static Predicate<String> granted(Context context) {
        return permission -> ContextCompat.checkSelfPermission(context, permission) == PackageManager.PERMISSION_GRANTED;
    }
}
