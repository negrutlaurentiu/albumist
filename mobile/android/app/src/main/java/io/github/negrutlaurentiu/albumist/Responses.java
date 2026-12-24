package io.github.negrutlaurentiu.albumist;

import android.webkit.WebResourceResponse;

import java.io.ByteArrayInputStream;
import java.io.InputStream;
import java.util.HashMap;
import java.util.Map;

/** The responses the WebView gets for its requests: every one is answered inside the app, none reaches a network. */
final class Responses {
    private Responses() {
    }

    static WebResourceResponse ok(String type, InputStream body) {
        Map<String, String> headers = new HashMap<>();
        headers.put("Cache-Control", "no-cache");
        headers.put("X-Content-Type-Options", "nosniff");
        return new WebResourceResponse(type, AssetPaths.isText(type) ? "utf-8" : null, 200, "OK", headers, body);
    }

    /** A shared photo: never kept in the WebView's cache. */
    static WebResourceResponse noStore(String type, InputStream body) {
        Map<String, String> headers = new HashMap<>();
        headers.put("Cache-Control", "no-store");
        headers.put("X-Content-Type-Options", "nosniff");
        return new WebResourceResponse(type, null, 200, "OK", headers, body);
    }

    /** An answer made for this request: the phone's photos change under the page, so nothing keeps it. */
    static WebResourceResponse json(byte[] body) {
        Map<String, String> headers = new HashMap<>();
        headers.put("Cache-Control", "no-store");
        headers.put("X-Content-Type-Options", "nosniff");
        return new WebResourceResponse("application/json", "utf-8", 200, "OK", headers, new ByteArrayInputStream(body));
    }

    /** A thumbnail: its address changes with the photo (?v=<modified>), so the WebView may keep it. */
    static WebResourceResponse thumbnail(byte[] jpeg) {
        Map<String, String> headers = new HashMap<>();
        headers.put("Cache-Control", "private, max-age=86400, immutable");
        headers.put("X-Content-Type-Options", "nosniff");
        return new WebResourceResponse("image/jpeg", null, 200, "OK", headers, new ByteArrayInputStream(jpeg));
    }

    static WebResourceResponse notFound() {
        return empty(404, "Not Found");
    }

    /** A request for anything outside the app (the app has no INTERNET permission; this keeps the refusal explicit). */
    static WebResourceResponse forbidden() {
        return empty(403, "Forbidden");
    }

    /** The page asked about an index that has been replaced since. */
    static WebResourceResponse gone() {
        return empty(410, "Gone");
    }

    /** The phone cannot decode this photo. */
    static WebResourceResponse unsupported() {
        return empty(415, "Unsupported Media Type");
    }

    static WebResourceResponse failed() {
        return empty(500, "Internal Server Error");
    }

    /** Too much asked at once; the page tries again. */
    static WebResourceResponse busy() {
        return empty(503, "Service Unavailable");
    }

    private static WebResourceResponse empty(int status, String reason) {
        Map<String, String> headers = new HashMap<>();
        headers.put("Cache-Control", "no-store");
        return new WebResourceResponse("text/plain", "utf-8", status, reason, headers, new ByteArrayInputStream(new byte[0]));
    }
}
