package io.github.negrutlaurentiu.albumist;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.Random;
import java.util.TreeMap;
import java.util.stream.Stream;
import org.junit.Test;

public class ExifHeadTest {

    /** exif.js's own fixtures (tools/gen_exif_fixtures.py); Gradle runs the tests in mobile/android/app. */
    private static final Path FIXTURES = Paths.get("../../tests/fixtures/exif");

    private static final int ASCII = 2, SHORT = 3, LONG = 4, RATIONAL = 5, UNDEFINED = 7, SRATIONAL = 10;
    private static final String DATE = "2024:07:14 10:22:31";

    // ---------------------------------------------------------------- the files exif.js is tested on

    @Test
    public void readsTheDateTheAlbumWillUse() throws IOException {
        // expected.json's "taken", as the tag has it: the same date must come out of dates.js and of here.
        TreeMap<String, String> dates = new TreeMap<>();
        dates.put("app-before.jpg", "2018:06:07 08:09:10");
        dates.put("bad-exif-pointer.jpg", "2015:05:05 05:05:05");
        dates.put("be-full.jpg", "2019:01:02 03:04:01");
        dates.put("be-orient8.jpg", null);
        dates.put("exif-beyond-256k.jpg", "2017:05:04 03:02:01");
        dates.put("ifd0-original.jpg", "2001:02:03 04:05:06");
        dates.put("le-full.jpg", "2024:07:14 10:22:31");
        dates.put("no-exif-ifd.jpg", "2012:08:09 10:11:12");
        dates.put("no-exif.jpg", null);
        dates.put("odd-dates.jpg", "2023-05-06 07:08:09"); // DateTimeOriginal is all zeros
        dates.put("progressive.jpg", "2016:01:01 00:00:00");
        dates.put("reset-clock.jpg", null); // 1980
        dates.put("tiny-app1.jpg", null);
        dates.put("truncated-ifd0.jpg", null);
        dates.put("utf8-make.jpg", "2020:02:02 02:02:02");

        List<String> files = new ArrayList<>();
        try (Stream<Path> list = Files.list(FIXTURES)) {
            list.map(p -> p.getFileName().toString()).filter(n -> n.endsWith(".jpg")).sorted().forEach(files::add);
        }
        assertEquals("a new fixture needs its date here", new ArrayList<>(dates.keySet()), files);

        for (String file : files) {
            byte[] all = Files.readAllBytes(FIXTURES.resolve(file));
            ExifHead.Result r = ExifHead.read(all, Math.min(all.length, ExifHead.HEAD_BYTES));
            assertEquals(file, file.equals("exif-beyond-256k.jpg"), r.needMore);
            if (r.needMore) r = ExifHead.read(all, Math.min(all.length, ExifHead.MORE_BYTES));
            assertFalse(file, r.needMore);
            assertEquals(file, dates.get(file), r.date);
            assertFalse(file, r.hasPosition()); // le-full.jpg has a GPS block that holds only its version
        }
    }

    @Test
    public void leavesOtherFilesToThePlatform() throws IOException {
        byte[] heic = Files.readAllBytes(FIXTURES.resolve("heic-o1.heic"));
        for (byte[] b : new byte[][] {heic, {}, {(byte) 0xff, (byte) 0xd8}, "GIF89a".getBytes(StandardCharsets.US_ASCII)}) {
            assertEmpty(ExifHead.read(b, b.length));
        }
        assertEmpty(ExifHead.read(null, 10));
        assertEmpty(ExifHead.read(new byte[100], 0));
    }

    private static void assertEmpty(ExifHead.Result r) {
        assertNull(r.date);
        assertTrue(Double.isNaN(r.lat) && Double.isNaN(r.lng));
        assertFalse(r.needMore);
    }

    // ---------------------------------------------------------------- position

    @Test
    public void readsPositionsInBothByteOrdersAndEveryHemisphere() {
        Object[][] cases = {
                {"N", "E", 45.65, 25.6}, {"S", "W", -45.65, -25.6}, {"N", "W", 45.65, -25.6}, {"s", "e", -45.65, 25.6},
        };
        for (ByteOrder order : new ByteOrder[] {ByteOrder.LITTLE_ENDIAN, ByteOrder.BIG_ENDIAN}) {
            for (Object[] c : cases) {
                ExifHead.Result r = read(new Exif(order).taken(DATE)
                        .gps((String) c[0], new long[] {45, 1, 39, 1, 0, 1}, (String) c[1], new long[] {25, 1, 36, 1, 0, 1}));
                assertEquals(DATE, r.date);
                assertEquals((double) c[2], r.lat, 0);
                assertEquals((double) c[3], r.lng, 0);
            }
        }
        // Seconds as a fraction, and minutes with decimals as some cameras write them.
        ExifHead.Result r = read(new Exif(ByteOrder.BIG_ENDIAN)
                .gps("N", new long[] {44, 1, 26, 1, 2358, 100}, "E", new long[] {26, 1, 61872, 10000, 0, 1}));
        assertEquals(44.43988, r.lat, 0);
        assertEquals(26.10312, r.lng, 0);
        assertNull(r.date);
    }

    @Test
    public void ignoresPositionsThatAreNotReal() {
        long[] zero = {0, 1, 0, 1, 0, 1};
        long[] lat = {45, 1, 39, 1, 0, 1};
        long[] lng = {25, 1, 36, 1, 0, 1};
        Object[][] cases = {
                {"N", zero, "E", zero}, // no fix yet
                {"N", new long[] {0, 0, 0, 0, 0, 0}, "E", new long[] {0, 0, 0, 0, 0, 0}},
                {"N", new long[] {45, 1, 39, 1, 0, 0}, "E", lng},
                {"N", new long[] {91, 1, 0, 1, 0, 1}, "E", lng},
                {"N", lat, "E", new long[] {180, 1, 1, 1, 0, 1}},
                {"\0", lat, "\0", lng}, // no hemisphere
                {"E", lat, "N", lng},
        };
        for (Object[] c : cases) {
            ExifHead.Result r = read(new Exif(ByteOrder.LITTLE_ENDIAN).taken(DATE)
                    .gps((String) c[0], (long[]) c[1], (String) c[2], (long[]) c[3]));
            assertFalse(Arrays.toString((long[]) c[1]), r.hasPosition());
            assertTrue(Double.isNaN(r.lat) && Double.isNaN(r.lng));
            assertEquals(DATE, r.date);
        }
        // On the equator or the Greenwich meridian is a real place; only both at once is not.
        ExifHead.Result london = read(new Exif(ByteOrder.LITTLE_ENDIAN).gps("N", new long[] {51, 1, 30, 1, 0, 1}, "E", zero));
        assertEquals(51.5, london.lat, 0);
        assertEquals(0, london.lng, 0);
    }

    @Test
    public void readsSignedPositions() {
        Exif e = new Exif(ByteOrder.BIG_ENDIAN);
        e.gps.add(e.text(1, "S")); // the sign and the letter say the same thing: not north again
        e.gps.add(e.entry(2, SRATIONAL, -33, 1, 0, 1, 0, 1));
        e.gps.add(e.text(3, "E"));
        e.gps.add(e.entry(4, SRATIONAL, 18, 1, 30, 1, 0, 1));
        ExifHead.Result r = read(e);
        assertEquals(-33, r.lat, 0);
        assertEquals(18.5, r.lng, 0);
    }

    // ---------------------------------------------------------------- date

    @Test
    public void takesTheFirstPlausibleDate() {
        int year = java.time.LocalDate.now().getYear();
        String[][] cases = { // {original, digitized, IFD0 date, expected}
                {"2024:07:14 10:22:31", "2020:01:01 00:00:00", "2021:01:01 00:00:00", "2024:07:14 10:22:31"},
                {"0000:00:00 00:00:00", "2020:01:01 00:00:00", "2021:01:01 00:00:00", "2020:01:01 00:00:00"},
                {"    :  :     :  :  ", null, "2021:01:01 00:00:00", "2021:01:01 00:00:00"},
                {"2023:02:29 10:00:00", null, null, null}, // no such day
                {"2024:02:29 24:00:00", null, null, null},
                {"1989:12:31 23:59:59", null, null, null},
                {"1990:01:01 00:00:00", null, null, "1990:01:01 00:00:00"},
                {(year + 1) + ":01:01 00:00:00", null, null, (year + 1) + ":01:01 00:00:00"},
                {(year + 2) + ":01:01 00:00:00", null, null, null},
                {"2024/7/4", null, null, "2024/7/4"},
                {"2024:07:14 10:22", null, null, "2024:07:14 10:22"},
                {"\"2024-07-14T10:22:31.5Z\"", null, null, "2024-07-14T10:22:31"}, // only the date reaches the page
        };
        for (String[] c : cases) {
            Exif e = new Exif(ByteOrder.LITTLE_ENDIAN).taken(c[0]);
            if (c[1] != null) e.sub.add(e.text(0x9004, c[1]));
            if (c[2] != null) e.main.add(e.text(0x0132, c[2]));
            assertEquals(c[0], c[3], read(e).date);
        }
        // Text stored as bytes, with a letter dates.js drops.
        Exif e = new Exif(ByteOrder.BIG_ENDIAN);
        e.sub.add(e.raw(0x9003, UNDEFINED, "2024\u00a0:07:14 10:22:31".getBytes(StandardCharsets.ISO_8859_1)));
        assertEquals(DATE, read(e).date);
    }

    @Test
    public void takesValuesFromThePlatformReader() {
        ExifHead.Result r = ExifHead.gps(new float[] {45.65f, 25.6f}, "2024:07:14 10:22:31");
        assertEquals(DATE, r.date);
        assertEquals(45.65, r.lat, 0); // not 45.650001525...
        assertEquals(25.6, r.lng, 0);
        assertFalse(r.needMore);

        assertEquals("2020:01:01 00:00:00", ExifHead.gps(null, null, "1970:01:01 00:00:00", "2020:01:01 00:00:00").date);
        String none = null;
        for (float[] f : new float[][] {null, {}, {0, 0}, {Float.NaN, 25}, {45, 200}}) assertEmpty(ExifHead.gps(f, none));
        assertEmpty(ExifHead.gps(null, (String[]) null));
    }

    // ---------------------------------------------------------------- how much is read

    @Test
    public void oneShortReadIsEnoughForAUsualPhoto() {
        // A 50 KB thumbnail after the tags, then colour profile, depth map and other segments past the first 64 KB.
        Exif e = usual();
        byte[] file = jpeg(segment(0xe1, padded(e.bytes(), 50_000)), segment(0xe2, new byte[60_000]),
                segment(0xe1, new byte[60_000]), sof());
        assertUsual(ExifHead.read(file, ExifHead.HEAD_BYTES));
        // The EXIF segment itself is cut by the head: its tags are all in the part we have.
        file = jpeg(segment(0xe0, new byte[14]), segment(0xe1, padded(e.bytes(), 65_000)), sof());
        assertUsual(ExifHead.read(file, 4096));
    }

    @Test
    public void asksForMoreWhenSomethingIsStillMissing() {
        byte[] exif = segment(0xe1, usual().bytes());
        byte[] file = jpeg(segment(0xed, new byte[65_000]), segment(0xed, new byte[65_000]), exif, sof());
        ExifHead.Result r = ExifHead.read(file, ExifHead.HEAD_BYTES);
        assertNull(r.date);
        assertTrue(r.needMore);
        assertUsual(ExifHead.read(file, file.length));

        // Wherever the head ends, the answer is right or says that more is needed.
        file = jpeg(segment(0xe0, new byte[14]), exif, sof());
        for (int len = 3; len <= file.length; len++) {
            r = ExifHead.read(file, len);
            if (!r.needMore) assertUsual(r);
        }

        // No EXIF before the frame header: exif.js does not look further either.
        file = jpeg(sof(), segment(0xe2, new byte[60_000]), segment(0xe2, new byte[60_000]), exif);
        assertEmpty(ExifHead.read(file, ExifHead.HEAD_BYTES));
    }

    @Test
    public void joinsAnExifBlockSplitOverSegments() {
        byte[] body = usual().bytes();
        int half = body.length / 2;
        byte[] rest = new byte[6 + body.length - half];
        System.arraycopy(body, 0, rest, 0, 6);
        System.arraycopy(body, half, rest, 6, body.length - half);
        assertUsual(ExifHead.read(jpeg(segment(0xe1, Arrays.copyOf(body, half)), segment(0xe1, rest), sof()), 1 << 16));
    }

    @Test
    public void neverThrowsForDamagedBytes() {
        byte[] good = jpeg(segment(0xe1, usual().bytes()), sof());
        Random random = new Random(7);
        for (int round = 0; round < 20_000; round++) {
            byte[] b = good.clone();
            for (int i = 1 + random.nextInt(6); i > 0; i--) b[2 + random.nextInt(b.length - 2)] = (byte) random.nextInt(256);
            ExifHead.Result r = ExifHead.read(b, 3 + random.nextInt(b.length));
            assertEquals(Double.isNaN(r.lat), Double.isNaN(r.lng));
            if (r.hasPosition()) assertTrue(Math.abs(r.lat) <= 90 && Math.abs(r.lng) <= 180);
        }
    }

    // ---------------------------------------------------------------- synthetic JPEGs

    private static Exif usual() {
        return new Exif(ByteOrder.LITTLE_ENDIAN).taken(DATE)
                .gps("N", new long[] {45, 1, 39, 1, 0, 1}, "E", new long[] {25, 1, 36, 1, 0, 1});
    }

    private static void assertUsual(ExifHead.Result r) {
        assertEquals(DATE, r.date);
        assertEquals(45.65, r.lat, 0);
        assertEquals(25.6, r.lng, 0);
        assertFalse(r.needMore);
    }

    private static ExifHead.Result read(Exif e) {
        byte[] file = jpeg(segment(0xe1, e.bytes()), sof());
        ExifHead.Result r = ExifHead.read(file, file.length);
        assertFalse(r.needMore);
        return r;
    }

    private static byte[] jpeg(byte[]... segments) {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        out.write(0xff);
        out.write(0xd8);
        for (byte[] s : segments) out.write(s, 0, s.length);
        out.write(new byte[] {(byte) 0xff, (byte) 0xda}, 0, 2); // the picture data starts
        return out.toByteArray();
    }

    private static byte[] segment(int marker, byte[] body) {
        return ByteBuffer.allocate(4 + body.length).put((byte) 0xff).put((byte) marker)
                .putShort((short) (body.length + 2)).put(body).array();
    }

    private static byte[] sof() {
        return segment(0xc0, new byte[] {8, 0, 30, 0, 40, 1, 1, 0x11, 0});
    }

    private static byte[] padded(byte[] b, int size) {
        return Arrays.copyOf(b, size);
    }

    /** An EXIF block with the directories the reader follows. */
    private static final class Exif {
        /** A directory entry; a pointer has no data until the directory it points to has a place. */
        private record Entry(int tag, int type, int count, byte[] data) {
        }

        final ByteOrder order;
        final List<Entry> main = new ArrayList<>();
        final List<Entry> sub = new ArrayList<>();
        final List<Entry> gps = new ArrayList<>();

        Exif(ByteOrder order) {
            this.order = order;
            main.add(entry(0x0112, SHORT, 1));
        }

        Exif taken(String date) {
            sub.add(text(0x9003, date));
            return this;
        }

        Exif gps(String latRef, long[] lat, String lngRef, long[] lng) {
            Collections.addAll(gps, text(1, latRef), entry(2, RATIONAL, lat), text(3, lngRef), entry(4, RATIONAL, lng));
            return this;
        }

        Entry text(int tag, String s) {
            return raw(tag, ASCII, (s + "\0").getBytes(StandardCharsets.ISO_8859_1));
        }

        Entry raw(int tag, int type, byte[] data) {
            return new Entry(tag, type, data.length, data);
        }

        /** SHORT and LONG values, or rationals as numerator, denominator pairs. */
        Entry entry(int tag, int type, long... values) {
            ByteBuffer b = ByteBuffer.allocate(values.length * (type == SHORT ? 2 : 4)).order(order);
            for (long v : values) {
                if (type == SHORT) b.putShort((short) v);
                else b.putInt((int) v);
            }
            return new Entry(tag, type, type == SHORT || type == LONG ? values.length : values.length / 2, b.array());
        }

        /** "Exif\0\0", the TIFF header, then each directory with its values behind it. */
        byte[] bytes() {
            List<Entry> top = new ArrayList<>(main);
            int subAt = 8 + size(main) + 12 * ((sub.isEmpty() ? 0 : 1) + (gps.isEmpty() ? 0 : 1));
            int gpsAt = subAt + (sub.isEmpty() ? 0 : size(sub));
            if (!sub.isEmpty()) top.add(entry(0x8769, LONG, subAt));
            if (!gps.isEmpty()) top.add(entry(0x8825, LONG, gpsAt));
            ByteBuffer b = ByteBuffer.allocate(6 + gpsAt + (gps.isEmpty() ? 0 : size(gps))).order(order);
            b.put("Exif\0\0".getBytes(StandardCharsets.US_ASCII));
            b.put((order == ByteOrder.BIG_ENDIAN ? "MM" : "II").getBytes(StandardCharsets.US_ASCII));
            b.putShort((short) 42).putInt(8);
            write(b, top);
            if (!sub.isEmpty()) write(b, sub);
            if (!gps.isEmpty()) write(b, gps);
            return b.array();
        }

        private static int size(List<Entry> ifd) {
            int n = 2 + 12 * ifd.size() + 4;
            for (Entry e : ifd) if (e.data.length > 4) n += e.data.length;
            return n;
        }

        private static void write(ByteBuffer b, List<Entry> ifd) {
            int values = b.position() - 6 + 2 + 12 * ifd.size() + 4;
            b.putShort((short) ifd.size());
            for (Entry e : ifd) {
                b.putShort((short) e.tag).putShort((short) e.type).putInt(e.count);
                if (e.data.length > 4) {
                    b.putInt(values);
                    values += e.data.length;
                } else {
                    b.put(Arrays.copyOf(e.data, 4));
                }
            }
            b.putInt(0);
            for (Entry e : ifd) if (e.data.length > 4) b.put(e.data);
        }
    }
}
