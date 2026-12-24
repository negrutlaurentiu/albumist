package io.github.negrutlaurentiu.albumist;

import java.nio.charset.StandardCharsets;
import java.time.DateTimeException;
import java.time.LocalDate;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * When and where a photo was taken, from the first bytes of a JPEG. The Gallery's scan opens every photo on the phone,
 * so it reads one short head per file instead of handing the file to android.media.ExifInterface.
 *
 * The date is the one mobile/app/core/exif.js + dates.js choose when the photo is imported (same segment walk, same
 * rules for damaged blocks, same order of tags): a photo must not sit under one day in the Gallery and another in the
 * album. ExifHeadTest replays mobile/tests/fixtures/exif, the files exif.js is tested on. Pure Java, never throws for
 * damaged bytes.
 */
final class ExifHead {
    /** Enough for almost every photo: the tags come before the EXIF thumbnail, and one EXIF segment ends by 64 KB. */
    static final int HEAD_BYTES = 64 * 1024;
    /** For the one second read, when needMore is set: as far into the file as exif.js looks. */
    static final int MORE_BYTES = 512 * 1024;

    /** What a head says. */
    static final class Result {
        /**
         * The date as the camera wrote it, "2024:07:14 10:22:31" (some write "2024-07-14", or no time), null when there
         * is no plausible one. Only the part that is a date: dates.js reads the same values from it as from the tag.
         */
        final String date;
        /** Degrees with 5 decimals (1 m, what a float holds); both NaN when the photo has no usable position. */
        final double lat;
        final double lng;
        /**
         * The head ended before everything was read. Read again with MORE_BYTES, once: a cut or damaged file keeps this
         * set however much is read, and what was found so far is still valid.
         */
        final boolean needMore;

        private Result(String date, double[] position, boolean needMore) {
            this.date = date;
            this.lat = position == null ? Double.NaN : position[0];
            this.lng = position == null ? Double.NaN : position[1];
            this.needMore = needMore;
        }

        boolean hasPosition() {
            return !Double.isNaN(lat);
        }
    }

    private static final int EXIF_IFD = 0x8769;
    private static final int GPS_IFD = 0x8825;
    private static final int DATE_TIME = 0x0132;
    private static final int DATE_TIME_ORIGINAL = 0x9003;
    private static final int DATE_TIME_DIGITIZED = 0x9004;
    private static final int MIN_YEAR = 1990; // dates.py MIN_YEAR: a camera with a reset clock says 1970 or 1980

    /** dates.js EXIF_RE. */
    private static final Pattern DATE = Pattern.compile("(\\d{4})[:\\-/.](\\d{1,2})[:\\-/.](\\d{1,2})"
            + "(?:[ T]+(\\d{1,2})[:.](\\d{1,2})(?:[:.](\\d{1,2}))?)?");
    private static final byte[] EXIF = {'E', 'x', 'i', 'f', 0, 0};
    /** Bytes per value of each TIFF type, 0 for unknown ones (exif.js UNIT). */
    private static final int[] UNIT = {0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8, 4, 0, 0, 8};

    private ExifHead() {
    }

    /** Reads the first len bytes of a JPEG. Anything that is not a JPEG gives an empty result: use gps() for those. */
    static Result read(byte[] head, int len) {
        int end = head == null ? 0 : Math.min(len, head.length);
        if (end < 3 || (head[0] & 255) != 0xff || (head[1] & 255) != 0xd8 || (head[2] & 255) != 0xff) {
            return new Result(null, null, false);
        }
        List<int[]> exif = new ArrayList<>(1); // [from, to) of every EXIF segment's body, header included
        boolean sof = false;
        boolean cut = true; // until a marker says that the headers are over
        int pos = 2;
        while (pos + 2 <= end) {
            int marker = head[pos + 1] & 255;
            if ((head[pos] & 255) != 0xff || marker == 0xff) { // junk between segments, or a fill byte
                pos++;
                continue;
            }
            if (marker == 0x00 || marker == 0x01 || (marker >= 0xd0 && marker <= 0xd8)) { // no length
                pos += 2;
                continue;
            }
            if (marker == 0xd9 || marker == 0xda) { // end of image, start of the picture data
                cut = false;
                break;
            }
            if (pos + 4 > end) break;
            int size = (head[pos + 2] & 255) << 8 | head[pos + 3] & 255;
            if (size < 2) {
                cut = false;
                break;
            }
            int next = pos + 2 + size;
            // A segment cut by the head still counts: its tags are usually all in the part we have.
            if (marker == 0xe1 && size >= 8 && isExif(head, pos + 4, Math.min(next, end))) {
                exif.add(new int[] {pos + 4, Math.min(next, end)});
            } else if (isSof(marker)) {
                sof = true;
            }
            pos = next;
        }
        // exif.js does not read on for an EXIF block behind the frame header, so neither do we.
        boolean more = cut && !sof;
        if (exif.isEmpty()) return new Result(null, null, more);
        return readTiff(tiffOf(head, exif), more);
    }

    /**
     * The same result for the other types, from android.media.ExifInterface: getLatLong()'s array, or null when it
     * returned false, and the date attributes in this order: DateTimeOriginal, DateTimeDigitized, DateTime.
     */
    static Result gps(float[] latLng, String... dates) {
        String date = null;
        for (int i = 0; dates != null && i < dates.length && date == null; i++) date = plausibleDate(dates[i]);
        return new Result(date, latLng == null || latLng.length < 2 ? null : position(latLng[0], latLng[1]), false);
    }

    /** The date inside a tag's text when it is a real one, from 1990 to next year; else null. */
    private static String plausibleDate(String text) {
        if (text == null) return null;
        Matcher m = DATE.matcher(text);
        if (!m.find()) return null;
        int year = Integer.parseInt(m.group(1));
        try {
            LocalDate.of(year, number(m, 2), number(m, 3));
        } catch (DateTimeException e) {
            return null;
        }
        boolean real = number(m, 4) < 24 && number(m, 5) < 60 && number(m, 6) < 60;
        return real && year >= MIN_YEAR && year <= LocalDate.now().getYear() + 1 ? m.group() : null;
    }

    private static int number(Matcher m, int group) {
        return m.group(group) == null ? 0 : Integer.parseInt(m.group(group));
    }

    /** {lat, lng}, or null for what a phone without a fix writes: 0/0, NaN, out of range. */
    private static double[] position(double lat, double lng) {
        if (!(Math.abs(lat) <= 90) || !(Math.abs(lng) <= 180)) return null; // also NaN
        double[] p = {Math.round(lat * 1e5) / 1e5, Math.round(lng * 1e5) / 1e5};
        return p[0] == 0 && p[1] == 0 ? null : p;
    }

    // ---------------------------------------------------------------- JPEG segments

    private static boolean isSof(int marker) {
        return marker >= 0xc0 && marker <= 0xcf && marker != 0xc4 && marker != 0xc8 && marker != 0xcc;
    }

    private static boolean isExif(byte[] b, int from, int to) {
        if (to - from < EXIF.length) return false;
        for (int i = 0; i < EXIF.length; i++) if (b[from + i] != EXIF[i]) return false;
        return true;
    }

    /** The EXIF block without its header(s). A block over 64 KB is split over several segments: they are joined. */
    private static Tiff tiffOf(byte[] head, List<int[]> exif) {
        byte[] b = head;
        int from = exif.get(0)[0];
        int to = exif.get(0)[1];
        if (exif.size() > 1) {
            int size = 0;
            for (int[] s : exif) size += s[1] - s[0];
            b = new byte[size];
            int at = 0;
            for (int[] s : exif) {
                int skip = at == 0 ? 0 : EXIF.length;
                System.arraycopy(head, s[0] + skip, b, at, s[1] - s[0] - skip);
                at += s[1] - s[0] - skip;
            }
            from = 0;
            to = at;
        }
        while (isExif(b, from, to)) from += EXIF.length;
        return new Tiff(b, from, to);
    }

    // ---------------------------------------------------------------- TIFF (the EXIF block)

    private static Result readTiff(Tiff t, boolean more) {
        if (!t.valid) return new Result(null, null, more);
        Ifd main = t.ifd(t.u32(4));
        Ifd sub = t.ifd(main.pointer(EXIF_IFD));
        Ifd gps = t.ifd(main.pointer(GPS_IFD));

        String first = plausibleDate(sub.text(DATE_TIME_ORIGINAL));
        String date = first;
        if (date == null) date = plausibleDate(sub.text(DATE_TIME_DIGITIZED));
        if (date == null) date = plausibleDate(main.text(DATE_TIME_ORIGINAL));
        if (date == null) date = plausibleDate(main.text(DATE_TIME));

        double lat = gps.degrees(1, 2, 'N', 'S');
        double lng = gps.degrees(3, 4, 'E', 'W');
        double[] position = position(lat, lng);

        // Read on only for something that can still change: most photos are done here, whatever follows the EXIF block.
        boolean dateDone = first != null || !(main.cut || sub.cut);
        boolean placeDone = position != null || !(main.cut || gps.cut);
        return new Result(date, position, more && !(dateDone && placeDone));
    }

    private static final class Entry {
        final int type;
        final int at;
        final int size;

        Entry(int type, int at, int size) {
            this.type = type;
            this.at = at;
            this.size = size;
        }
    }

    /** The bytes [from, to) of b as a TIFF block: offsets inside it count from `from`. */
    private static final class Tiff {
        final byte[] b;
        final int from;
        final int to;
        final boolean little;
        final boolean valid;

        Tiff(byte[] b, int from, int to) {
            this.b = b;
            this.from = from;
            this.to = to;
            boolean room = to - from >= 8;
            little = room && b[from] == 'I' && b[from + 1] == 'I';
            boolean big = room && b[from] == 'M' && b[from + 1] == 'M';
            valid = (little || big)
                    && ((b[from + 2] == '*' && b[from + 3] == 0) || (b[from + 2] == 0 && b[from + 3] == '*'));
        }

        int u16(int at) {
            int x = b[from + at] & 255;
            int y = b[from + at + 1] & 255;
            return little ? y << 8 | x : x << 8 | y;
        }

        long u32(int at) {
            long x = u16(at);
            long y = u16(at + 2);
            return little ? y << 16 | x : x << 16 | y;
        }

        /**
         * One directory, read as Pillow and exif.js do: an unknown type or an empty value is skipped; an entry or a
         * value past the end of the block ends the directory and keeps what came before it. off < 0: no directory.
         */
        Ifd ifd(long off) {
            Ifd ifd = new Ifd(this);
            if (off < 0) return ifd;
            int len = to - from;
            if (off + 2 > len) {
                ifd.cut = true;
                return ifd;
            }
            int n = u16((int) off);
            int pos = (int) off + 2;
            for (int i = 0; i < n; i++, pos += 12) {
                if (pos + 12 > len) {
                    ifd.cut = true;
                    break;
                }
                int type = u16(pos + 2);
                int unit = type < UNIT.length ? UNIT[type] : 0;
                long size = u32(pos + 4) * unit;
                if (size == 0) continue;
                long at = size > 4 ? u32(pos + 8) : pos + 8;
                if (at + size > len) {
                    ifd.cut = true;
                    break;
                }
                ifd.entries.put(u16(pos), new Entry(type, (int) at, (int) size));
            }
            return ifd;
        }
    }

    private static final class Ifd {
        final Tiff t;
        final Map<Integer, Entry> entries = new HashMap<>();
        /** The directory, or a value in it, runs past the end of the block. */
        boolean cut;

        Ifd(Tiff t) {
            this.t = t;
        }

        /** The offset of a directory inside this one, -1 when absent. */
        long pointer(int tag) {
            Entry e = entries.get(tag);
            if (e == null) return -1;
            if (e.type == 3 || e.type == 8) return t.u16(e.at);
            return e.type == 4 || e.type == 9 || e.type == 13 ? t.u32(e.at) : -1;
        }

        /** A text tag; some cameras store text as BYTE or UNDEFINED, where dates.js drops what is not ASCII. */
        String text(int tag) {
            Entry e = entries.get(tag);
            if (e == null || (e.type != 1 && e.type != 2 && e.type != 7)) return null;
            String s = new String(t.b, t.from + e.at, e.size, StandardCharsets.ISO_8859_1);
            return e.type == 2 ? s : s.replaceAll("[\\x80-\\xff]", "");
        }

        /** Degrees from a N/S/E/W tag and its degrees, minutes and seconds; NaN when unusable. */
        double degrees(int refTag, int tag, char positive, char negative) {
            String ref = text(refTag);
            Entry e = entries.get(tag);
            if (ref == null || ref.isEmpty() || e == null || (e.type != 5 && e.type != 10)) return Double.NaN;
            char side = Character.toUpperCase(ref.charAt(0));
            if (side != positive && side != negative) return Double.NaN; // guessing would pick the wrong hemisphere
            double value = 0;
            for (int i = 0; i < 3 && i < e.size / 8; i++) {
                long num = t.u32(e.at + 8 * i);
                long den = t.u32(e.at + 8 * i + 4);
                if (e.type == 10) { // signed
                    num = (int) num;
                    den = (int) den;
                }
                if (den == 0) return Double.NaN;
                value += (double) num / den / Math.pow(60, i);
            }
            return side == negative ? -Math.abs(value) : value;
        }
    }
}
