package io.github.negrutlaurentiu.albumist;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;

import org.junit.Test;

public class GalleryPathsTest {
    private static final String GEN = "0123456789abcdef";

    @Test
    public void everyFormOfTheContractIsRead() {
        assertEquals(GalleryPaths.Kind.INDEX, GalleryPaths.parse("index").kind);

        GalleryPaths meta = GalleryPaths.parse("meta/" + GEN + "/2000");
        assertEquals(GalleryPaths.Kind.META, meta.kind);
        assertEquals(GEN, meta.gen);
        assertEquals(2000, meta.from);

        GalleryPaths thumb = GalleryPaths.parse("thumb/1000012345");
        assertEquals(GalleryPaths.Kind.THUMB, thumb.kind);
        assertEquals(1000012345L, thumb.id);

        GalleryPaths full = GalleryPaths.parse("full/" + Long.MAX_VALUE);
        assertEquals(GalleryPaths.Kind.FULL, full.kind);
        assertEquals(Long.MAX_VALUE, full.id);

        for (int edge : new int[]{1600, 3000}) {
            GalleryPaths jpeg = GalleryPaths.parse("jpeg/7/" + edge);
            assertEquals(GalleryPaths.Kind.JPEG, jpeg.kind);
            assertEquals(7, jpeg.id);
            assertEquals(edge, jpeg.edge);
        }
    }

    @Test
    public void anythingElseIsRefused() {
        String[] refused = {null, "", "/", "index/", "/index", "index/1", "Index", "INDEX", "..", "thumb", "thumb/",
                "thumb/1/", "thumb/1/2", "thumb//1", "thumb/-1", "thumb/+1", "thumb/1.0", "thumb/ 1", "thumb/1 ", "thumb/0x1",
                "thumb/abc", "thumb/\u0661\u0662", // digits of another script
                "thumb/9223372036854775808", "thumb/12345678901234567890", "thumb/1?v=2",
                "thumb/content://media/external/images/media/1", "thumb/../full/1", "thumb/1\0", "full", "full/", "full/a",
                "full/1/2", "jpeg/1", "jpeg/1/", "jpeg/1/1599", "jpeg/1/01600", "jpeg/1/99999", "jpeg/1/1600/", "jpeg//1600",
                "meta", "meta/" + GEN, "meta/" + GEN + "/", "meta/" + GEN + "/-1", "meta/" + GEN + "/1/2",
                "meta/" + GEN + "/9999999999", "meta/0123456789ABCDEF/0", "meta/0123456789abcde/0",
                "meta/0123456789abcdeg/0", "meta//0", "unknown/1", "thumb/" + "1".repeat(100)};
        for (String path : refused) assertNull(String.valueOf(path), GalleryPaths.parse(path));
        assertNotNull(GalleryPaths.parse("meta/" + GEN + "/0"));
    }
}
