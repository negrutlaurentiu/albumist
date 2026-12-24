package io.github.negrutlaurentiu.albumist;

/**
 * What a request below /gallery/ asks for. Pure Java, covered by the JVM unit tests. WebViewAssetLoader hands over the
 * path only (no query string), so every parameter is a path segment; anything that is not exactly one of these forms
 * is refused:
 * <pre>
 *   index                the photos on the phone
 *   meta/&lt;gen&gt;/&lt;from&gt;    EXIF dates and places read so far, from row `from` on
 *   thumb/&lt;id&gt;           a small upright JPEG
 *   full/&lt;id&gt;            the original file
 *   jpeg/&lt;id&gt;/&lt;edge&gt;    an upright JPEG, long edge at most `edge` (1600 for the preview, 3000 for an import)
 * </pre>
 */
final class GalleryPaths {
    static final String PREFIX = "/gallery/";
    private static final int MAX_PATH = 64;
    private static final int GEN_LENGTH = 16;

    enum Kind { INDEX, META, THUMB, FULL, JPEG }

    final Kind kind;
    /** THUMB, FULL, JPEG: the MediaStore id. It still has to be in the current index before it is used. */
    final long id;
    /** META: the index the page is asking about. */
    final String gen;
    /** META: the first row wanted. */
    final int from;
    /** JPEG: the longest side. */
    final int edge;

    private GalleryPaths(Kind kind, long id, String gen, int from, int edge) {
        this.kind = kind;
        this.id = id;
        this.gen = gen;
        this.from = from;
        this.edge = edge;
    }

    /** The request, or null when the path is none of the known forms. */
    static GalleryPaths parse(String path) {
        if (path == null || path.length() > MAX_PATH) return null;
        String[] p = path.split("/", -1);
        switch (p[0]) {
            case "index":
                return p.length == 1 ? new GalleryPaths(Kind.INDEX, -1, null, 0, 0) : null;
            case "meta": {
                if (p.length != 3 || !isGen(p[1])) return null;
                long from = digits(p[2], 9);
                return from < 0 ? null : new GalleryPaths(Kind.META, -1, p[1], (int) from, 0);
            }
            case "thumb":
                return p.length == 2 ? photo(Kind.THUMB, p[1], 0) : null;
            case "full":
                return p.length == 2 ? photo(Kind.FULL, p[1], 0) : null;
            case "jpeg":
                if (p.length != 3) return null;
                if (p[2].equals("1600")) return photo(Kind.JPEG, p[1], 1600);
                if (p[2].equals("3000")) return photo(Kind.JPEG, p[1], 3000);
                return null;
            default:
                return null;
        }
    }

    private static GalleryPaths photo(Kind kind, String text, int edge) {
        long id = digits(text, 19);
        return id < 0 ? null : new GalleryPaths(kind, id, null, 0, edge);
    }

    /** 1 to `max` ASCII digits as a number, or -1 (Long.parseLong alone would take "+5" and other scripts' digits). */
    private static long digits(String s, int max) {
        if (s.isEmpty() || s.length() > max) return -1;
        for (int i = 0; i < s.length(); i++) {
            if (s.charAt(i) < '0' || s.charAt(i) > '9') return -1;
        }
        try {
            return Long.parseLong(s);
        } catch (NumberFormatException e) {
            return -1; // 19 digits above Long.MAX_VALUE: no such id
        }
    }

    private static boolean isGen(String s) {
        if (s.length() != GEN_LENGTH) return false;
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (!(c >= '0' && c <= '9') && !(c >= 'a' && c <= 'f')) return false;
        }
        return true;
    }
}
