package io.github.negrutlaurentiu.albumist;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

import java.nio.charset.StandardCharsets;
import java.util.BitSet;

public class GalleryIndexTest {

    private static GalleryIndex.Row row(long id, String name) {
        GalleryIndex.Row r = new GalleryIndex.Row();
        r.id = id;
        r.name = name;
        r.type = "image/jpeg";
        r.size = 2_000_000;
        r.modifiedS = 1_720_000_000;
        r.takenMs = 1_719_999_990_000L;
        r.addedS = 1_720_000_100;
        r.width = 4000;
        r.height = 3000;
        r.bucketId = "-1739773001";
        r.bucketName = "Camera";
        r.path = "DCIM/Camera/";
        return r;
    }

    private static String text(GalleryIndex.Builder b) {
        return new String(b.json(), StandardCharsets.UTF_8);
    }

    @Test
    public void theAnswerIsTheContracts() {
        GalleryIndex.Builder b = new GalleryIndex.Builder("full", true);
        assertTrue(b.add(row(42, "IMG_1.jpg")));
        GalleryIndex.Row second = row(41, "plajă \"2\".heic");
        second.type = "image/heic";
        second.takenMs = 0;
        second.bucketId = "7";
        second.bucketName = null; // a file in the storage root
        second.path = "/";
        assertTrue(b.add(second));
        GalleryIndex index = b.build();
        assertTrue(index.gen, index.gen.matches("[0-9a-f]{16}"));
        assertEquals("{\"v\":1,\"gen\":\"" + index.gen + "\",\"access\":\"full\",\"location\":true,\"rows\":["
                + "[42,\"IMG_1.jpg\",2000000,1720000000000,1719999990000,1720000100000,4000,3000,0,0],"
                + "[41,\"plajă _2_.heic\",2000000,1720000000000,0,1720000100000,4000,3000,1,1]],"
                + "\"types\":[\"image/jpeg\",\"image/heic\"],"
                + "\"buckets\":[[\"-1739773001\",\"Camera\",\"DCIM/Camera/\"],[\"7\",\"\",\"/\"]]}", text(b));

        assertEquals(2, index.count);
        assertEquals(1, index.find(41));
        assertEquals("image/heic", index.type(1));
        assertEquals(-1, index.find(43));
        assertEquals(-1, index.find(40));
    }

    @Test
    public void sizesAreUprightAndZeroWhenUnknown() {
        int[][] cases = { // width, height, orientation -> w, h
                {4000, 3000, 0, 4000, 3000}, {4000, 3000, 90, 3000, 4000}, {4000, 3000, 180, 4000, 3000},
                {4000, 3000, 270, 3000, 4000}, {0, 3000, 90, 0, 0}, {4000, 0, 0, 0, 0}, {-1, -1, 0, 0, 0},
        };
        for (int[] c : cases) {
            GalleryIndex.Row r = row(1, "a.jpg");
            r.width = c[0];
            r.height = c[1];
            r.orientation = c[2];
            GalleryIndex.Builder b = new GalleryIndex.Builder("full", true);
            b.add(r);
            GalleryIndex index = b.build();
            assertTrue(text(b), text(b).contains("," + c[3] + "," + c[4] + ",0,0]]"));
            assertEquals(c[2], index.orientation(0));
        }
    }

    @Test
    public void missingDatesAreZero() {
        GalleryIndex.Row r = row(1, "a.jpg");
        r.takenMs = -1; // MediaStore's answer when the file's date does not parse
        r.modifiedS = 0;
        r.addedS = 0;
        GalleryIndex.Builder b = new GalleryIndex.Builder("full", true);
        b.add(r);
        b.build();
        assertTrue(text(b), text(b).contains("[1,\"a.jpg\",2000000,0,0,0,4000,3000,0,0]"));
    }

    @Test
    public void onlyPhotosAreListed() {
        GalleryIndex.Builder b = new GalleryIndex.Builder("full", true);
        String[][] refused = {{"image/gif", "a.gif"}, {"image/svg+xml", "a.svg"}, {"image/svg", "a"}, {"video/mp4", "a.mp4"},
                {"application/octet-stream", "a.gif"}, {null, "a.pdf"}, {"image/*", "x.GIF"}};
        for (String[] c : refused) {
            GalleryIndex.Row r = row(100, c[1]);
            r.type = c[0];
            assertFalse(c[0] + " " + c[1], b.add(r));
        }
        GalleryIndex.Row empty = row(100, "a.jpg");
        empty.size = 0;
        assertFalse(b.add(empty));

        GalleryIndex.Row untyped = row(100, "a.HEIC");
        untyped.type = null;
        assertTrue(b.add(untyped));
        assertFalse("the same row twice", b.add(row(100, "a.jpg")));
        assertFalse("out of order", b.add(row(101, "a.jpg")));
        assertTrue(b.add(row(99, "a.jpg")));
        assertEquals(2, b.build().count);
    }

    /** The page builds the photo's identity from the name: it has to be the one SharedFiles gives the same photo. */
    @Test
    public void namesAreTheOnesASharedPhotoGets() {
        assertEquals("IMG_1.jpg", GalleryIndex.photoName("IMG_1.jpg", 5, "image/jpeg"));
        assertEquals("a_b.jpg", GalleryIndex.photoName("x/a:b.jpg", 5, "image/jpeg"));
        assertEquals("scan.jpg", GalleryIndex.photoName("scan", 5, "image/jpeg"));
        assertEquals("5.png", GalleryIndex.photoName(null, 5, "image/png"));
        assertEquals("5", GalleryIndex.photoName("...", 5, ""));
    }

    private static String gen(String access, boolean location, GalleryIndex.Row... rows) {
        GalleryIndex.Builder b = new GalleryIndex.Builder(access, location);
        for (GalleryIndex.Row r : rows) b.add(r);
        return b.build().gen;
    }

    @Test
    public void genChangesOnlyWithTheContent() {
        String base = gen("full", true, row(2, "a.jpg"), row(1, "b.jpg"));
        assertEquals(base, gen("full", true, row(2, "a.jpg"), row(1, "b.jpg")));
        assertNotEquals(base, gen("partial", true, row(2, "a.jpg"), row(1, "b.jpg")));
        assertNotEquals("the places have to be read again", base, gen("full", false, row(2, "a.jpg"), row(1, "b.jpg")));
        assertNotEquals(base, gen("full", true, row(2, "a.jpg")));
        GalleryIndex.Row edited = row(1, "b.jpg");
        edited.modifiedS++;
        assertNotEquals(base, gen("full", true, row(2, "a.jpg"), edited));
        GalleryIndex.Row moved = row(1, "b.jpg");
        moved.bucketId = "9";
        assertNotEquals(base, gen("full", true, row(2, "a.jpg"), moved));
    }

    @Test
    public void aLargeLibraryIsOneValidAnswer() {
        GalleryIndex.Builder b = new GalleryIndex.Builder("full", true);
        int n = 50_000;
        for (int i = n; i > 0; i--) assertTrue(b.add(row(i * 3L, "poză " + i + ".jpg")));
        GalleryIndex index = b.build();
        assertEquals(n, index.count);
        for (int i = 1; i <= n; i += 777) {
            assertEquals(i * 3L, index.id(index.find(i * 3L)));
            assertEquals(-1, index.find(i * 3L + 1));
        }
        String json = text(b);
        assertTrue(json.startsWith("{\"v\":1,\"gen\":\"" + index.gen + "\""));
        assertEquals(n, json.split("poză ", -1).length - 1);
        assertTrue(json.endsWith("\"buckets\":[[\"-1739773001\",\"Camera\",\"DCIM/Camera/\"]]}"));
    }

    @Test
    public void photosWithoutADateAreScannedFirstThenTheNewest() {
        long[] taken = {50, 0, 90, 0, 70};
        GalleryIndex.Builder b = new GalleryIndex.Builder("full", true);
        for (int i = 0; i < taken.length; i++) {
            GalleryIndex.Row r = row(100 - i, "a.jpg");
            r.takenMs = taken[i];
            b.add(r);
        }
        GalleryIndex index = b.build();
        BitSet skip = new BitSet();
        assertArrayEquals(new int[]{1, 3, 2, 4, 0}, index.scanOrder(skip));
        skip.set(3);
        skip.set(4);
        assertArrayEquals(new int[]{1, 2, 0}, index.scanOrder(skip));
    }

    @Test
    public void jsonTextIsEscaped() {
        String[][] cases = {
                {"", "\"\""}, {"a\"b\\c", "\"a\\\"b\\\\c\""}, {"a\nb\u0000\u001f", "\"a\\u000ab\\u0000\\u001f\""},
                {"Poze de vară", "\"Poze de vară\""}, {"\uD83D\uDE00", "\"\uD83D\uDE00\""},
                {"\uD83D", "\"\\ud83d\""}, {"\uDE00x", "\"\\ude00x\""}, {"</script>", "\"</script>\""},
        };
        for (String[] c : cases) {
            StringBuilder out = new StringBuilder();
            GalleryIndex.quote(out, c[0]);
            assertEquals(c[1], out.toString());
        }
    }

    @Test
    public void oldAndroidPathsBecomeRelative() {
        String[][] cases = {
                {"/storage/emulated/0/DCIM/Camera/a.jpg", "DCIM/Camera/"},
                {"/storage/emulated/0/a.jpg", "/"},
                {"/storage/1A2B-3C4D/DCIM/100CANON/a.jpg", "DCIM/100CANON/"},
                {"/sdcard/WhatsApp/Media/WhatsApp Images/a.jpg", "WhatsApp/Media/WhatsApp Images/"},
                {"/mnt/usb/a.jpg", "mnt/usb/"},
                {"/storage/emulated/a.jpg", ""}, {"a.jpg", ""}, {"", ""}, {null, ""},
        };
        for (String[] c : cases) assertEquals(c[0], c[1], GalleryIndex.relativePath(c[0]));
    }

    @Test
    public void scannedRowsAndPlacesAreTheContracts() {
        StringBuilder out = new StringBuilder();
        MetaScanner.appendRow(out, 7, "2024:07:14 10:22:31", 45.65, -25.6, 1234);
        MetaScanner.appendRow(out, 8, null, Double.NaN, Double.NaN, -1);
        MetaScanner.appendPlace(out, new String[]{"Brașov", "Brașov", "RO", "Brașov"});
        assertEquals("[7,\"2024:07:14 10:22:31\",45.65,-25.6,1234][8,null,null,null,-1]"
                + "[\"Brașov\",\"Brașov\",\"RO\",\"Brașov\"]", out.toString());
    }
}
