package io.github.negrutlaurentiu.albumist;

import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * File names and types that cross between the page and Android. Pure Java (no Android classes) so the JVM unit tests
 * cover every rule. Names come from the page or from another app, so they are treated as untrusted text.
 */
final class FileNames {
    private FileNames() {
    }

    /** Longest file name kept, in UTF-8 bytes (Android's file systems stop at 255; MediaStore may add " (1)"). */
    static final int MAX_NAME_BYTES = 200;
    private static final int MAX_EXT = 10;
    private static final String RESERVED = "<>:\"|?*";
    private static final Pattern MIME = Pattern.compile("^[a-z0-9][a-z0-9!#$&^_.+-]*/(\\*|[a-z0-9][a-z0-9!#$&^_.+-]*)$");

    /** What Albumist exports (print JPEGs, screen images, album.txt, the ZIP parts, the slideshow MP4), by extension. */
    private static final Map<String, String> EXPORT_TYPES = new HashMap<>();
    /** The extension a bare type gets when the page sends a name without one. */
    private static final Map<String, String> EXPORT_EXT = new HashMap<>();
    /** The photo types the files picker offers (the desktop's library.SUPPORTED_EXT), by extension. */
    private static final Map<String, String> PHOTO_TYPES = new HashMap<>();

    static {
        EXPORT_TYPES.put("zip", "application/zip");
        EXPORT_TYPES.put("mp4", "video/mp4");
        EXPORT_TYPES.put("jpg", "image/jpeg");
        EXPORT_TYPES.put("jpeg", "image/jpeg");
        EXPORT_TYPES.put("png", "image/png");
        EXPORT_TYPES.put("webp", "image/webp");
        EXPORT_TYPES.put("txt", "text/plain");
        EXPORT_EXT.put("application/zip", "zip");
        EXPORT_EXT.put("application/x-zip-compressed", "zip");
        EXPORT_EXT.put("video/mp4", "mp4");
        EXPORT_EXT.put("image/jpeg", "jpg");
        EXPORT_EXT.put("image/png", "png");
        EXPORT_EXT.put("image/webp", "webp");
        EXPORT_EXT.put("text/plain", "txt");
        PHOTO_TYPES.put("jpg", "image/jpeg");
        PHOTO_TYPES.put("jpeg", "image/jpeg");
        PHOTO_TYPES.put("png", "image/png");
        PHOTO_TYPES.put("heic", "image/heic");
        PHOTO_TYPES.put("heif", "image/heif");
        PHOTO_TYPES.put("webp", "image/webp");
        PHOTO_TYPES.put("tif", "image/tiff");
        PHOTO_TYPES.put("tiff", "image/tiff");
    }

    /**
     * A file name safe to create on Android: the last path segment only, without control, format (bidi override,
     * zero-width) or reserved characters, without leading dots or trailing dots and spaces, at most MAX_NAME_BYTES
     * UTF-8 bytes (the extension is kept when the name is cut). Returns "" when nothing usable is left.
     */
    static String safeName(String raw) {
        if (raw == null) return "";
        int cut = Math.max(raw.lastIndexOf('/'), raw.lastIndexOf('\\'));
        String s = raw.substring(cut + 1);
        StringBuilder b = new StringBuilder(s.length());
        for (int i = 0; i < s.length(); ) {
            int cp = s.codePointAt(i);
            i += Character.charCount(cp);
            int type = Character.getType(cp);
            if (type == Character.CONTROL || type == Character.FORMAT || type == Character.SURROGATE
                    || type == Character.PRIVATE_USE || type == Character.UNASSIGNED) {
                continue;
            }
            if (cp < 0x80 && RESERVED.indexOf(cp) >= 0) {
                b.append('_');
            } else if (Character.isWhitespace(cp) || Character.isSpaceChar(cp)) {
                b.append(' ');
            } else {
                b.appendCodePoint(cp);
            }
        }
        String name = b.toString().trim();
        int start = 0;
        while (start < name.length() && name.charAt(start) == '.') start++;
        int end = name.length();
        while (end > start && (name.charAt(end - 1) == '.' || name.charAt(end - 1) == ' ')) end--;
        name = name.substring(start, end).trim();
        return limit(name);
    }

    private static String limit(String name) {
        if (utf8Length(name) <= MAX_NAME_BYTES) return name;
        String ext = extension(name);
        String suffix = ext.isEmpty() || ext.length() > MAX_EXT ? "" : name.substring(name.length() - ext.length() - 1);
        String stem = name.substring(0, name.length() - suffix.length());
        int budget = MAX_NAME_BYTES - utf8Length(suffix);
        StringBuilder b = new StringBuilder();
        int used = 0;
        for (int i = 0; i < stem.length(); ) {
            int cp = stem.codePointAt(i);
            int n = utf8Length(cp);
            if (used + n > budget) break;
            b.appendCodePoint(cp);
            used += n;
            i += Character.charCount(cp);
        }
        return b.toString().trim() + suffix;
    }

    static int utf8Length(String s) {
        int n = 0;
        for (int i = 0; i < s.length(); ) {
            int cp = s.codePointAt(i);
            n += utf8Length(cp);
            i += Character.charCount(cp);
        }
        return n;
    }

    private static int utf8Length(int cp) {
        return cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
    }

    /** The lower-case extension without the dot, or "" (a name that is only ".ext" has none). */
    static String extension(String name) {
        if (name == null) return "";
        int dot = name.lastIndexOf('.');
        if (dot <= 0 || dot == name.length() - 1) return "";
        return name.substring(dot + 1).toLowerCase(Locale.ROOT);
    }

    /** "Album.zip", 2 -> "Album (2).zip"; "Album", 2 -> "Album (2)". */
    static String withCounter(String name, int n) {
        String ext = extension(name);
        if (ext.isEmpty()) return name + " (" + n + ")";
        return name.substring(0, name.length() - ext.length() - 1) + " (" + n + ")." + name.substring(name.length() - ext.length());
    }

    /** The type without parameters, lower case ("text/plain;charset=utf-8" -> "text/plain"), or "". */
    static String baseType(String type) {
        if (type == null) return "";
        int semi = type.indexOf(';');
        return (semi >= 0 ? type.substring(0, semi) : type).trim().toLowerCase(Locale.ROOT);
    }

    /** An export's final name and type. */
    static final class Export {
        final String name;
        final String type;

        Export(String name, String type) {
            this.name = name;
            this.type = type;
        }
    }

    /**
     * The name and type an export is saved under, or null when it is not a kind of file Albumist exports. The type
     * follows the extension; the declared type only names a file that came without an extension.
     */
    static Export export(String rawName, String declaredType) {
        String name = safeName(rawName);
        String ext = extension(name);
        String type = EXPORT_TYPES.get(ext);
        if (type == null) {
            String guessed = EXPORT_EXT.get(baseType(declaredType));
            if (guessed == null) return null;
            ext = guessed;
            type = EXPORT_TYPES.get(guessed);
            name = limit((name.isEmpty() ? "Albumist" : name) + "." + guessed);
        }
        return new Export(name, type);
    }

    /** ".jpg" for "image/jpeg" and the like (a shared photo whose provider gave no file name), else "". */
    static String photoExtension(String type) {
        String t = baseType(type);
        for (Map.Entry<String, String> e : PHOTO_TYPES.entrySet()) {
            if (e.getValue().equals(t) && !e.getKey().equals("jpeg") && !e.getKey().equals("tif")) return "." + e.getKey();
        }
        return "";
    }

    /** True for a type or a name that is one of the photo formats Albumist reads. */
    static boolean isPhoto(String type, String name) {
        String t = baseType(type);
        if (t.startsWith("image/")) return true;
        return (t.isEmpty() || t.equals("application/octet-stream")) && PHOTO_TYPES.containsKey(extension(name));
    }

    /** Which picker a file input asks for. */
    static final class Picker {
        /** The system photo picker (Google Photos cloud items included); else the document picker with `types`. */
        final boolean photos;
        final String[] types;

        Picker(boolean photos, String[] types) {
            this.photos = photos;
            this.types = types;
        }
    }

    /**
     * The picker for an input's accept list (WebView passes it as given: ["image/*"], or [".jpg", ".jpeg", ...]).
     * Only accept="image/*" opens the photo picker; an extension list opens the document picker (Drive, Downloads,
     * WhatsApp), which is what that second input is for.
     */
    static Picker pickerFor(String[] accept) {
        List<String> tokens = new ArrayList<>();
        if (accept != null) {
            for (String entry : accept) {
                if (entry == null) continue;
                for (String t : entry.split(",")) {
                    String tok = t.trim().toLowerCase(Locale.ROOT);
                    if (!tok.isEmpty()) tokens.add(tok);
                }
            }
        }
        if (!tokens.isEmpty() && Collections.frequency(tokens, "image/*") == tokens.size()) {
            return new Picker(true, new String[]{"image/*"});
        }
        Set<String> types = new LinkedHashSet<>();
        for (String tok : tokens) {
            if (tok.startsWith(".")) {
                String type = PHOTO_TYPES.get(tok.substring(1));
                if (type != null) types.add(type);
            } else if (MIME.matcher(tok).matches()) {
                types.add(tok);
            }
        }
        if (types.isEmpty()) types.add("*/*");
        return new Picker(false, types.toArray(new String[0]));
    }

    /** One type for a share intent carrying these: the type when all agree, "image/*" for mixed images, else "*\/*". */
    static String shareType(List<String> types) {
        String first = null;
        String top = null;
        boolean same = true;
        boolean sameTop = true;
        for (String raw : types) {
            String t = baseType(raw);
            int slash = t.indexOf('/');
            String tTop = slash > 0 ? t.substring(0, slash) : t;
            if (first == null) {
                first = t;
                top = tTop;
                continue;
            }
            same &= t.equals(first);
            sameTop &= tTop.equals(top);
        }
        if (first == null || first.isEmpty()) return "*/*";
        if (same) return first;
        return sameTop ? top + "/*" : "*/*";
    }
}
