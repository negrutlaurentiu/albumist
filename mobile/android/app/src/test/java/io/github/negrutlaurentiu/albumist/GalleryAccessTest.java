package io.github.negrutlaurentiu.albumist;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

import java.util.Arrays;
import java.util.HashSet;
import java.util.Set;
import java.util.function.Predicate;

public class GalleryAccessTest {
    private static final String STORAGE = "android.permission.READ_EXTERNAL_STORAGE";
    private static final String IMAGES = "android.permission.READ_MEDIA_IMAGES";
    private static final String SELECTED = "android.permission.READ_MEDIA_VISUAL_USER_SELECTED";
    private static final String LOCATION = "android.permission.ACCESS_MEDIA_LOCATION";

    private static Predicate<String> granted(String... names) {
        Set<String> set = new HashSet<>(Arrays.asList(names));
        return set::contains;
    }

    @Test
    public void eachAndroidIsAskedForWhatItKnows() {
        for (int sdk : new int[]{26, 28}) assertArrayEquals(new String[]{STORAGE}, GalleryAccess.permissions(sdk));
        for (int sdk : new int[]{29, 32}) assertArrayEquals(new String[]{STORAGE, LOCATION}, GalleryAccess.permissions(sdk));
        assertArrayEquals(new String[]{IMAGES, LOCATION}, GalleryAccess.permissions(33));
        for (int sdk : new int[]{34, 37}) {
            assertArrayEquals(new String[]{IMAGES, SELECTED, LOCATION}, GalleryAccess.permissions(sdk));
        }
    }

    @Test
    public void levelFollowsThePermissionsOfThatAndroid() {
        Object[][] cases = {
                {26, granted(), "denied"},
                {26, granted(STORAGE), "full"},
                {32, granted(STORAGE, LOCATION), "full"},
                {32, granted(LOCATION), "denied"},
                {33, granted(IMAGES), "full"},
                {33, granted(STORAGE), "denied"},
                {33, granted(SELECTED), "denied"}, // the partial choice exists from Android 14 on
                {34, granted(SELECTED, LOCATION), "partial"},
                {34, granted(LOCATION), "denied"},
                {37, granted(IMAGES, SELECTED), "full"},
        };
        for (Object[] c : cases) {
            @SuppressWarnings("unchecked") Predicate<String> has = (Predicate<String>) c[1];
            assertEquals(c[0] + " " + c[2], c[2], GalleryAccess.level((int) c[0], has));
        }
        assertTrue(GalleryAccess.location(28, granted(STORAGE)));
        assertFalse(GalleryAccess.location(29, granted(STORAGE)));
        assertTrue(GalleryAccess.location(34, granted(SELECTED, LOCATION)));
    }

    @Test
    public void askSaysWhatTheUserMeetsNext() {
        Object[][] cases = { // level, rationale, blocked, ask
                {"denied", false, false, "dialog"},
                {"denied", true, false, "dialog"},
                {"denied", false, true, "settings"},
                {"partial", true, false, "all"},
                {"partial", false, false, "picker"},
                {"partial", false, true, "picker"},
                {"full", false, false, "dialog"},
        };
        for (Object[] c : cases) {
            assertEquals(Arrays.toString(c), c[3], GalleryAccess.ask((String) c[0], (boolean) c[1], (boolean) c[2]));
        }
    }

    @Test
    public void blockedIsReadFromTheLastAnswer() {
        // first refusal: Android will ask once more
        GalleryAccess a = new GalleryAccess();
        assertEquals("dialog", a.ask("denied", false));
        assertTrue(a.begin(false, 1000));
        assertFalse("one request at a time", a.begin(false, 1100));
        a.answered("denied", true, 5000);
        assertEquals("dialog", a.ask("denied", true));

        // second refusal: it was the last question
        assertTrue(a.begin(true, 10_000));
        a.answered("denied", false, 15_000);
        assertEquals("settings", a.ask("denied", false));

        // allowed in Settings, then taken back there: the old refusal no longer counts
        assertEquals("dialog", a.ask("full", false));
        assertEquals("dialog", a.ask("denied", false));
    }

    @Test
    public void anAnswerWithoutADialogMeansBlockedAndAClosedDialogDoesNot() {
        GalleryAccess fresh = new GalleryAccess(); // a new process, refused for good in an earlier one
        fresh.begin(false, 1000);
        fresh.answered("denied", false, 1050);
        assertEquals("settings", fresh.ask("denied", false));

        GalleryAccess closed = new GalleryAccess(); // Back on the first dialog: nothing was answered
        closed.begin(false, 1000);
        closed.answered("denied", false, 4000);
        assertEquals("dialog", closed.ask("denied", false));

        GalleryAccess recreated = new GalleryAccess(); // the activity restarted under the dialog
        recreated.answered("denied", false, 100);
        assertEquals("dialog", recreated.ask("denied", false));
        assertTrue(recreated.begin(false, 200));
    }

    @Test
    public void jsonHasTheContractsKeys() {
        assertEquals("{\"access\":\"partial\",\"location\":true,\"ask\":\"all\",\"photosApp\":false,\"sdk\":34}",
                GalleryAccess.json("partial", true, "all", false, 34));
    }
}
