package io.github.negrutlaurentiu.albumist;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;

/**
 * Names the place of a photo from its coordinates, offline: the bundled GeoNames table (assets/places/places.bin; its
 * format is described in tools/gen_places.py, which writes it) held as one byte array. Pure Java, so the JVM tests run
 * it on the shipped table. Immutable once loaded: the scanner's threads share one instance.
 *
 * Place names (c) GeoNames (geonames.org), CC BY 4.0, modified.
 */
final class PlaceIndex {
    /** No place when the best score (km from the place, less the radius of its town) is above this. */
    private static final double MAX_SCORE_KM = 20;
    /** The radius given to the largest cities; without it a mall in Bucharest would belong to the village next to it. */
    private static final double MAX_RADIUS_KM = 12;
    private static final double REACH_KM = MAX_SCORE_KM + MAX_RADIUS_KM;
    private static final double KM_PER_LAT = 111.2;
    private static final double KM_PER_LNG = 111.32; // at the equator

    private static final byte[] MAGIC = {'A', 'P', 'L', '1'};
    private static final int HEADER = 18; // magic, 8 bytes of date, u32 places, u16 countries
    private static final int FIXED = 7; // bytes per place before the names

    /**
     * Romania's counties by GeoNames admin1 code. Written by hand: GeoNames' own list mixes "Sibiu County", "Vrancea"
     * and the old cedilla letters. Code 24 is not used.
     */
    private static final String[] COUNTIES = {
            "", "Alba", "Arad", "Argeș", "Bacău", "Bihor", "Bistrița-Năsăud", "Botoșani", "Brăila", "Brașov",
            "București", "Buzău", "Caraș-Severin", "Cluj", "Constanța", "Covasna", "Dâmbovița", "Dolj", "Galați", "Gorj",
            "Harghita", "Hunedoara", "Ialomița", "Iași", "", "Maramureș", "Mehedinți", "Mureș", "Neamț", "Olt",
            "Prahova", "Sălaj", "Satu Mare", "Sibiu", "Suceava", "Teleorman", "Timiș", "Tulcea", "Vaslui", "Vâlcea",
            "Vrancea", "Călărași", "Giurgiu", "Ilfov",
    };

    private final byte[] raw;
    private final int n;
    private final int countries; // offsets into raw
    private final int country;
    private final int county;
    private final int population;
    /** Latitude and longitude as the file's u16 steps, rows sorted by latitude. */
    private final char[] lat;
    private final char[] lng;
    /** Where each name starts in raw; names[n] is one past the separator the last name does not have. */
    private final int[] names;

    private PlaceIndex(byte[] raw) throws IOException {
        this.raw = raw;
        if (raw.length < HEADER || !Arrays.equals(Arrays.copyOf(raw, MAGIC.length), MAGIC)) throw bad("no header");
        long count = (long) u16(12) << 16 | u16(14);
        int nCountries = u16(16);
        countries = HEADER;
        int at = HEADER + 2 * nCountries;
        if (count == 0 || at + FIXED * count > raw.length) throw bad("cut short");
        n = (int) count;

        lat = new char[n];
        lng = new char[n];
        int v = 0;
        for (int i = 0; i < n; i++) {
            v += (raw[at + i] & 255) << 8 | raw[at + n + i] & 255;
            if (v > 65535) throw bad("latitude");
            lat[i] = (char) v;
        }
        at += 2 * n;
        for (int i = 0; i < n; i++) lng[i] = (char) ((raw[at + i] & 255) << 8 | raw[at + n + i] & 255);
        country = at + 2 * n;
        county = country + n;
        population = county + n;
        at = population + n;
        for (int i = 0; i < n; i++) {
            if ((raw[country + i] & 255) >= nCountries || (raw[county + i] & 255) >= COUNTIES.length) throw bad("codes");
        }

        names = new int[n + 1];
        names[0] = at;
        int k = 1;
        for (int i = at; i < raw.length; i++) {
            if (raw[i] != '\n') continue;
            if (k == n) throw bad("too many names");
            names[k++] = i + 1;
        }
        if (k != n) throw bad("names missing");
        names[n] = raw.length + 1;
    }

    /** Reads the whole table; the caller closes the stream. IOException also when it is not a places table. */
    static PlaceIndex load(InputStream in) throws IOException {
        // InputStream.readAllBytes needs API 33.
        ByteArrayOutputStream out = new ByteArrayOutputStream(1 << 20);
        byte[] buf = new byte[64 * 1024];
        for (int got; (got = in.read(buf)) > 0; ) out.write(buf, 0, got);
        return new PlaceIndex(out.toByteArray());
    }

    /** How many places the table holds; valid indexes are 0 to size() - 1. */
    int size() {
        return n;
    }

    /** The place a photo taken here belongs to, or -1 (at sea, in the wild, not a coordinate). */
    int find(double latitude, double longitude) {
        if (!(Math.abs(latitude) <= 90) || !(Math.abs(longitude) <= 180)) return -1; // also NaN
        double y = (latitude + 90) * 65535 / 180;
        double band = REACH_KM / KM_PER_LAT * 65535 / 180;
        double kmPerStepY = KM_PER_LAT * 180 / 65535;
        double kmPerStepX = KM_PER_LNG * Math.cos(Math.toRadians(latitude)) * 360 / 65535;
        double x = (longitude + 180) * 65535 / 360;

        double best = MAX_SCORE_KM;
        int found = -1;
        for (int i = firstFrom(y - band); i < n && lat[i] <= y + band; i++) {
            double dx = Math.abs(lng[i] - x);
            if (dx > 65535 / 2.0) dx = 65535 - dx; // across the 180° meridian
            dx *= kmPerStepX;
            if (dx > REACH_KM) continue;
            double dy = (lat[i] - y) * kmPerStepY;
            double score = Math.sqrt(dx * dx + dy * dy) - radiusKm(raw[population + i] & 255);
            if (score <= best) {
                best = score;
                found = i;
            }
        }
        return found;
    }

    /** {Romanian name, English name, country code, Romanian county or ""} of a place found by find(). */
    String[] get(int index) {
        int start = names[index];
        String text = new String(raw, start, names[index + 1] - 1 - start, StandardCharsets.UTF_8);
        int tab = text.indexOf('\t');
        String ro = tab < 0 ? text : text.substring(0, tab);
        String en = tab < 0 ? text : text.substring(tab + 1);
        String cc = new String(raw, countries + 2 * (raw[country + index] & 255), 2, StandardCharsets.US_ASCII);
        return new String[] {ro, en, cc, COUNTIES[raw[county + index] & 255]};
    }

    /** The radius of a town, about 4.5 km at 200,000 people; the table holds 8 * log2(population + 1). */
    private static double radiusKm(int log) {
        return Math.min(MAX_RADIUS_KM, Math.sqrt(Math.pow(2, log / 8.0)) / 100);
    }

    /** The first row whose latitude is at least v. */
    private int firstFrom(double v) {
        int lo = 0;
        int hi = n;
        while (lo < hi) {
            int mid = (lo + hi) >>> 1;
            if (lat[mid] < v) lo = mid + 1;
            else hi = mid;
        }
        return lo;
    }

    private int u16(int at) {
        return (raw[at] & 255) << 8 | raw[at + 1] & 255;
    }

    private static IOException bad(String why) {
        return new IOException("places.bin: " + why);
    }
}
