package io.github.negrutlaurentiu.albumist;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.DataOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Paths;
import java.util.Arrays;
import org.junit.BeforeClass;
import org.junit.Test;

public class PlaceIndexTest {

    /** The table the APK ships; Gradle runs the tests in mobile/android/app. */
    private static final String SHIPPED = "src/main/assets/places/places.bin";
    private static PlaceIndex places;

    @BeforeClass
    public static void loadTheShippedTable() throws IOException {
        try (InputStream in = Files.newInputStream(Paths.get(SHIPPED))) {
            places = PlaceIndex.load(in);
        }
    }

    private static String at(double lat, double lng) {
        int i = places.find(lat, lng);
        return i < 0 ? "-" : String.join("|", places.get(i));
    }

    @Test
    public void namesPlacesInRomania() {
        Object[][] cases = {
                // Quarters and malls at the edge of a large city belong to it, not to the village next door.
                {"Băneasa mall", 44.5080, 26.0890, "București|Bucharest|RO|București"},
                {"Berceni", 44.3750, 26.1300, "București|Bucharest|RO|București"},
                {"Mamaia", 44.2540, 28.6190, "Constanța|Constanța|RO|Constanța"},
                {"Otopeni airport", 44.5711, 26.0850, "Otopeni|Otopeni|RO|Ilfov"},
                {"Bran castle", 45.5150, 25.3672, "Bran|Bran|RO|Brașov"},
                {"Peleș castle", 45.3600, 25.5426, "Sinaia|Sinaia|RO|Prahova"},
                {"Vama Veche", 43.7530, 28.5740, "Vama Veche|Vama Veche|RO|Constanța"},
                {"Sibiu", 45.7970, 24.1520, "Sibiu|Sibiu|RO|Sibiu"},
                {"Viscri", 46.0550, 25.0890, "Viscri|Viscri|RO|Brașov"},
        };
        for (Object[] c : cases) assertEquals((String) c[0], c[3], at((double) c[1], (double) c[2]));
    }

    @Test
    public void namesPlacesAbroadInBothLanguages() {
        Object[][] cases = {
                {"Trevi fountain", 41.9009, 12.4833, "Roma|Rome|IT|"}, // not Vatican City
                {"Westminster", 51.4995, -0.1248, "Londra|London|GB|"},
                {"Louvre", 48.8606, 2.3376, "Paris|Paris|FR|"}, // not "Paris 01 Louvre"
                {"Schönbrunn", 48.1845, 16.3122, "Viena|Vienna|AT|"},
                {"Oía, Santorini", 36.4618, 25.3753, "Oía|Oía|GR|"},
                {"Chișinău", 47.0245, 28.8323, "Chișinău|Chisinau|MD|"},
                {"Konstanz", 47.6603, 9.1758, "Konstanz|Konstanz|DE|"}, // GeoNames' Romanian name is "Constanța"
                {"Manhattan", 40.7580, -73.9855, "US"},
        };
        for (Object[] c : cases) {
            String got = at((double) c[1], (double) c[2]);
            if ("US".equals(c[3])) assertTrue(got, got.contains("|US|"));
            else assertEquals((String) c[0], c[3], got);
        }
    }

    @Test
    public void hasNoPlaceFarFromEveryTown() {
        double[][] none = {
                {0, -30}, {43.2, 31.5}, {90, 0}, {-90, 180}, {0, 0}, // oceans, the Black Sea, the poles
                {Double.NaN, 25}, {45, Double.NaN}, {90.01, 25}, {45, 180.5}, {Double.POSITIVE_INFINITY, 0},
        };
        for (double[] c : none) assertEquals(c[0] + ", " + c[1], -1, places.find(c[0], c[1]));
    }

    @Test
    public void theShippedTableIsWhatThePlanSays() {
        assertTrue(places.size() + " places", places.size() > 140_000 && places.size() < 160_000);
        int romanian = 0;
        for (int i = 0; i < places.size(); i++) {
            String[] p = places.get(i);
            for (String name : new String[] {p[0], p[1]}) {
                assertFalse(i + ": " + name, name.isEmpty() || name.indexOf('\t') >= 0);
            }
            boolean ro = p[2].equals("RO");
            assertEquals(p[0], ro, !p[3].isEmpty());
            if (!ro) continue;
            romanian++;
            assertFalse("old cedilla letters in " + p[0], p[0].matches(".*[şţŞŢ].*"));
            if (!p[0].equals("București")) assertEquals(p[0], p[1]);
        }
        assertTrue(romanian + " in Romania", romanian > 12_000);
        assertEquals("București", places.get(places.find(44.4323, 26.1063))[0]);
    }

    @Test
    public void aSmallPlaceReachesTwentyKilometresAndALargeCityThirtyTwo() throws IOException {
        PlaceIndex p = PlaceIndex.load(new ByteArrayInputStream(
                table(new Object[][] {{45.0, 25.0, 0, "Sat"}, {55.0, 25.0, 2_000_000, "Oraș\tCity"}})));
        double km = 1 / 111.2;
        assertEquals(0, p.find(45 + 19.5 * km, 25));
        assertEquals(-1, p.find(45 + 20.5 * km, 25));
        assertEquals(1, p.find(55 - 31.5 * km, 25));
        assertEquals(-1, p.find(55 - 32.5 * km, 25));
        // Longitude degrees are shorter at 55° north.
        assertEquals(1, p.find(55, 25 + 31 * km / Math.cos(Math.toRadians(55))));
        assertEquals(-1, p.find(55, 25 + 33 * km / Math.cos(Math.toRadians(55))));
        assertArrayEquals(new String[] {"Oraș", "City", "FJ", ""}, p.get(1));
        assertArrayEquals(new String[] {"Sat", "Sat", "FJ", ""}, p.get(0));
    }

    @Test
    public void looksAcrossTheDateLine() throws IOException {
        PlaceIndex p = PlaceIndex.load(new ByteArrayInputStream(
                table(new Object[][] {{-16.8, -179.97, 0, "East"}, {-16.0, 179.97, 0, "West"}})));
        assertEquals(0, p.find(-16.8, 179.98));
        assertEquals(1, p.find(-16.0, -179.98));
    }

    @Test
    public void refusesAnythingThatIsNotAWholeTable() throws IOException {
        byte[] good = table(new Object[][] {{45.0, 25.0, 0, "A"}, {46.0, 25.0, 0, "B"}});
        byte[] magic = good.clone();
        magic[0] = 'X';
        byte[] county = good.clone();
        county[20 + 8 + 2] = 99;
        byte[][] refused = {{}, "<!DOCTYPE html>".getBytes(StandardCharsets.US_ASCII), Arrays.copyOf(good, 17),
                Arrays.copyOf(good, 30), Arrays.copyOf(good, good.length - 2), magic, county};
        for (byte[] b : refused) {
            try {
                PlaceIndex.load(new ByteArrayInputStream(b));
                fail("loaded " + b.length + " bytes");
            } catch (IOException expected) {
                assertTrue(expected.getMessage().startsWith("places.bin"));
            }
        }
    }

    /** A table in tools/gen_places.py's format; rows are {lat, lng, population, name}, sorted by latitude, all in FJ. */
    private static byte[] table(Object[][] rows) throws IOException {
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        DataOutputStream out = new DataOutputStream(bytes);
        out.writeBytes("APL120260101");
        out.writeInt(rows.length);
        out.writeShort(1);
        out.writeBytes("FJ");
        int[] lat = new int[rows.length];
        int[] lng = new int[rows.length];
        int before = 0;
        for (int i = 0; i < rows.length; i++) {
            int v = (int) Math.round(((double) rows[i][0] + 90) * 65535 / 180);
            lat[i] = v - before;
            before = v;
            lng[i] = (int) Math.round(((double) rows[i][1] + 180) * 65535 / 360);
        }
        for (int[] column : new int[][] {lat, lng}) {
            for (int v : column) out.writeByte(v >> 8);
            for (int v : column) out.writeByte(v);
        }
        out.write(new byte[2 * rows.length]); // country 0, no county
        StringBuilder names = new StringBuilder();
        for (Object[] r : rows) {
            out.writeByte((int) (8 * Math.round(Math.log((int) r[2] + 1) / Math.log(2))));
            names.append(names.length() == 0 ? "" : "\n").append(r[3]);
        }
        out.write(names.toString().getBytes(StandardCharsets.UTF_8));
        return bytes.toByteArray();
    }
}
