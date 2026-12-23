package io.github.negrutlaurentiu.albumist;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

import java.util.Arrays;
import java.util.Collections;

public class FileNamesTest {

    @Test
    public void safeNameKeepsOnlyAUsableLastSegment() {
        String[][] cases = {
                {"Album.zip", "Album.zip"},
                {"Vacanța la mare 2026.zip", "Vacanța la mare 2026.zip"},
                {"../../data/evil.zip", "evil.zip"},
                {"C:\\Users\\x\\poza.jpg", "poza.jpg"},
                {"a<b>c:d\"e|f?g*h.jpg", "a_b_c_d_e_f_g_h.jpg"},
                {"ctrl\u0000\u0007\u001fname.txt", "ctrlname.txt"},
                {"photo\u202Egpj.exe", "photogpj.exe"},            // a right-to-left override cannot disguise the extension
                {"zero\u200Bwidth.jpg", "zerowidth.jpg"},
                {"tab\there.jpg", "tabhere.jpg"},
                {"nbsp name.jpg", "nbsp name.jpg"},
                {"...hidden.zip", "hidden.zip"},
                {"trailing. . .", "trailing"},
                {"   spaced  .zip  ", "spaced  .zip"},
                {"", ""},
                {"////", ""},
                {"...", ""},
        };
        for (String[] c : cases) assertEquals(c[0], c[1], FileNames.safeName(c[0]));
        assertEquals("", FileNames.safeName(null));
    }

    @Test
    public void safeNameCutsLongNamesByBytesAndKeepsTheExtension() {
        String longAscii = repeat("a", 300) + ".zip";
        String cut = FileNames.safeName(longAscii);
        assertTrue(cut.endsWith(".zip"));
        assertEquals(FileNames.MAX_NAME_BYTES, FileNames.utf8Length(cut));

        String longRo = repeat("ș", 150) + ".jpg";           // 2 bytes each in UTF-8
        String cutRo = FileNames.safeName(longRo);
        assertTrue(cutRo.endsWith(".jpg"));
        assertTrue(FileNames.utf8Length(cutRo) <= FileNames.MAX_NAME_BYTES);

        String emoji = repeat("\uD83D\uDCF7", 80) + ".mp4";  // 4 bytes each, never split in half
        String cutEmoji = FileNames.safeName(emoji);
        assertTrue(cutEmoji.endsWith(".mp4"));
        assertTrue(FileNames.utf8Length(cutEmoji) <= FileNames.MAX_NAME_BYTES);
        assertEquals(0, cutEmoji.replace(".mp4", "").replace("\uD83D\uDCF7", "").length());
    }

    @Test
    public void extensionAndCounter() {
        assertEquals("zip", FileNames.extension("Album.ZIP"));
        assertEquals("", FileNames.extension("Album"));
        assertEquals("", FileNames.extension(".zip"));
        assertEquals("", FileNames.extension("Album."));
        assertEquals("gz", FileNames.extension("a.tar.gz"));
        assertEquals("Album (2).zip", FileNames.withCounter("Album.zip", 2));
        assertEquals("Album (3)", FileNames.withCounter("Album", 3));
        assertEquals("a.tar (2).gz", FileNames.withCounter("a.tar.gz", 2));
    }

    @Test
    public void exportTypeFollowsTheExtension() {
        Object[][] cases = {
                // name, declared type, expected name, expected type (null: refused)
                {"Album.zip", "application/zip", "Album.zip", "application/zip"},
                {"Album.zip", "application/octet-stream", "Album.zip", "application/zip"},
                {"Album.zip", "", "Album.zip", "application/zip"},
                {"slideshow.mp4", "video/mp4", "slideshow.mp4", "video/mp4"},
                {"pagina-01.JPG", "image/jpeg", "pagina-01.JPG", "image/jpeg"},
                {"album.txt", "text/plain;charset=utf-8", "album.txt", "text/plain"},
                {"Album", "application/zip", "Album.zip", "application/zip"},
                {"", "video/mp4", "Albumist.mp4", "video/mp4"},
                {"page.html", "image/jpeg", "page.html.jpg", "image/jpeg"},
                {"page.html", "text/html", null, null},
                {"tool.apk", "application/vnd.android.package-archive", null, null},
                {"noext", "", null, null},
        };
        for (Object[] c : cases) {
            FileNames.Export e = FileNames.export((String) c[0], (String) c[1]);
            if (c[2] == null) {
                assertNull(c[0] + " must be refused", e);
            } else {
                assertEquals(c[0] + " name", c[2], e.name);
                assertEquals(c[0] + " type", c[3], e.type);
            }
        }
    }

    @Test
    public void photoPickerOnlyForImageWildcard() {
        FileNames.Picker gallery = FileNames.pickerFor(new String[]{"image/*"});
        assertTrue(gallery.photos);

        // the "files" input of mobile/app/import/picker.js (FILES_ACCEPT), as one entry or split
        String[] files = {".jpg", ".jpeg", ".png", ".heic", ".heif", ".webp", ".tif", ".tiff"};
        String[] expected = {"image/jpeg", "image/png", "image/heic", "image/heif", "image/webp", "image/tiff"};
        FileNames.Picker docs = FileNames.pickerFor(files);
        assertFalse(docs.photos);
        assertArrayEquals(expected, docs.types);
        assertArrayEquals(expected, FileNames.pickerFor(new String[]{String.join(",", files)}).types);
        assertArrayEquals(expected, FileNames.pickerFor(new String[]{" .JPG , .jpeg,.png,.heic,.heif,.webp,.tif,.tiff "}).types);

        Object[][] cases = {
                {new String[]{}, false, new String[]{"*/*"}},
                {new String[]{""}, false, new String[]{"*/*"}},
                {null, false, new String[]{"*/*"}},
                {new String[]{"image/*", ".heic"}, false, new String[]{"image/*", "image/heic"}},
                {new String[]{"image/jpeg"}, false, new String[]{"image/jpeg"}},
                {new String[]{".exe", "not a type"}, false, new String[]{"*/*"}},
                {new String[]{"IMAGE/*"}, true, new String[]{"image/*"}},
        };
        for (Object[] c : cases) {
            FileNames.Picker p = FileNames.pickerFor((String[]) c[0]);
            assertEquals(Arrays.toString((String[]) c[0]), c[1], p.photos);
            assertArrayEquals(Arrays.toString((String[]) c[0]), (String[]) c[2], p.types);
        }
    }

    @Test
    public void shareTypeIsTheNarrowestCommonType() {
        assertEquals("image/jpeg", FileNames.shareType(Arrays.asList("image/jpeg", "image/jpeg")));
        assertEquals("image/*", FileNames.shareType(Arrays.asList("image/jpeg", "image/png")));
        assertEquals("*/*", FileNames.shareType(Arrays.asList("image/jpeg", "text/plain")));
        assertEquals("application/zip", FileNames.shareType(Collections.singletonList("application/zip")));
        assertEquals("text/plain", FileNames.shareType(Collections.singletonList("text/plain;charset=utf-8")));
        assertEquals("*/*", FileNames.shareType(Collections.emptyList()));
    }

    @Test
    public void isPhotoByTypeOrByExtension() {
        assertTrue(FileNames.isPhoto("image/jpeg", "x"));
        assertTrue(FileNames.isPhoto("image/heic", "IMG_1.HEIC"));
        assertTrue(FileNames.isPhoto(null, "IMG_1.heic"));
        assertTrue(FileNames.isPhoto("application/octet-stream", "scan.tiff"));
        assertFalse(FileNames.isPhoto("video/mp4", "clip.jpg"));
        assertFalse(FileNames.isPhoto(null, "notes.txt"));
        assertFalse(FileNames.isPhoto("", ""));
        assertTrue(FileNames.isPhoto("image/*", "19"));                // SEND_MULTIPLE's declared type
    }

    @Test
    public void photoExtensionForNamelessShares() {
        assertEquals(".jpg", FileNames.photoExtension("image/jpeg"));
        assertEquals(".heic", FileNames.photoExtension("image/heic"));
        assertEquals(".tiff", FileNames.photoExtension("image/tiff"));
        assertEquals(".png", FileNames.photoExtension("IMAGE/PNG"));
        assertEquals("", FileNames.photoExtension("image/*"));
        assertEquals("", FileNames.photoExtension(""));
        assertEquals("", FileNames.photoExtension(null));
    }

    private static String repeat(String s, int n) {
        StringBuilder b = new StringBuilder();
        for (int i = 0; i < n; i++) b.append(s);
        return b.toString();
    }
}
