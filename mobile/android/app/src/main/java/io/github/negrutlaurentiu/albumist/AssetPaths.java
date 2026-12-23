package io.github.negrutlaurentiu.albumist;

import java.util.HashMap;
import java.util.Map;

/** Paths and types of the bundled app files (assets/app/). Pure Java, covered by the JVM unit tests. */
final class AssetPaths {
    private AssetPaths() {
    }

    private static final Map<String, String> TYPES = new HashMap<>();

    static {
        TYPES.put("html", "text/html");
        TYPES.put("js", "text/javascript");
        TYPES.put("mjs", "text/javascript");
        TYPES.put("css", "text/css");
        TYPES.put("json", "application/json");
        TYPES.put("webmanifest", "application/manifest+json");
        TYPES.put("txt", "text/plain");
        TYPES.put("svg", "image/svg+xml");
        TYPES.put("png", "image/png");
        TYPES.put("jpg", "image/jpeg");
        TYPES.put("jpeg", "image/jpeg");
        TYPES.put("webp", "image/webp");
        TYPES.put("ico", "image/x-icon");
        TYPES.put("woff2", "font/woff2");
        TYPES.put("woff", "font/woff");
        TYPES.put("wasm", "application/wasm");
    }

    /**
     * The asset path under app/ for a request path below /app/ ("" is the app's start page), or null for anything
     * that could leave that folder or name no file: "..", ".", empty segments, backslashes, NUL, a leading slash.
     */
    static String normalize(String path) {
        if (path == null) return null;
        if (path.isEmpty()) return "index.html";
        if (path.startsWith("/") || path.indexOf('\\') >= 0 || path.indexOf('\0') >= 0) return null;
        for (String segment : path.split("/", -1)) {
            if (segment.isEmpty() || segment.equals(".") || segment.equals("..")) return null;
        }
        return path;
    }

    /** The Content-Type of a bundled file; ES modules need a JavaScript type or the WebView refuses to run them. */
    static String mimeType(String path) {
        String type = TYPES.get(FileNames.extension(path));
        return type != null ? type : "application/octet-stream";
    }

    /** Text types are served as UTF-8. */
    static boolean isText(String type) {
        return type.startsWith("text/") || type.equals("application/json") || type.equals("application/manifest+json")
                || type.equals("image/svg+xml");
    }
}
