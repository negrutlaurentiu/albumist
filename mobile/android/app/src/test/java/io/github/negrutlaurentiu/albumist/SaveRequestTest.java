package io.github.negrutlaurentiu.albumist;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class SaveRequestTest {

    @Test
    public void acceptsTheTwoTargetsOfSaveJs() {
        SaveRequest dl = SaveRequest.of("Album-1.zip", "application/zip", 314572800, "downloads");
        assertFalse(dl.share);
        assertEquals("Album-1.zip", dl.name);
        assertEquals("application/zip", dl.type);
        assertEquals(314572800L, dl.size);

        SaveRequest sh = SaveRequest.of("pagina-03.jpg", "image/jpeg", 12, "share");
        assertTrue(sh.share);
        assertEquals("image/jpeg", sh.type);

        assertEquals(0L, SaveRequest.of("empty.txt", "text/plain", 0, "downloads").size);
        assertEquals(SaveRequest.MAX_BYTES, SaveRequest.of("big.mp4", "video/mp4", SaveRequest.MAX_BYTES, "share").size);
    }

    @Test
    public void refusesWhatTheAppNeverSends() {
        Object[][] cases = {
                {"Album.zip", "application/zip", 10.0, "Downloads"},
                {"Album.zip", "application/zip", 10.0, ""},
                {"Album.zip", "application/zip", 10.0, null},
                {"Album.zip", "application/zip", -1.0, "downloads"},
                {"Album.zip", "application/zip", 1.5, "downloads"},
                {"Album.zip", "application/zip", Double.NaN, "downloads"},
                {"Album.zip", "application/zip", Double.POSITIVE_INFINITY, "downloads"},
                {"Album.zip", "application/zip", (double) (SaveRequest.MAX_BYTES + 1), "downloads"},
                {"index.html", "text/html", 10.0, "share"},
                {"app.apk", "application/vnd.android.package-archive", 10.0, "downloads"},
        };
        for (Object[] c : cases) {
            assertNull(c[0] + " " + c[2] + " " + c[3], SaveRequest.of((String) c[0], (String) c[1], (Double) c[2], (String) c[3]));
        }
    }

    @Test
    public void namesArriveSanitised() {
        assertEquals("evil.zip", SaveRequest.of("../../shared_prefs/evil.zip", "application/zip", 1, "downloads").name);
    }
}
