package io.github.negrutlaurentiu.albumist;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class AssetPathsTest {

    @Test
    public void normalizeKeepsPathsInsideTheAppFolder() {
        String[][] ok = {
                {"", "index.html"},
                {"index.html", "index.html"},
                {"core/layout.js", "core/layout.js"},
                {"data/formats.json", "data/formats.json"},
                {"vendor/mediabunny.min.mjs", "vendor/mediabunny.min.mjs"},
                {"icons/icon-192.png", "icons/icon-192.png"},
        };
        for (String[] c : ok) assertEquals(c[0], c[1], AssetPaths.normalize(c[0]));

        String[] refused = {null, "..", "../secret", "core/../../x", "./index.html", "core//layout.js", "/etc/hosts",
                "core\\layout.js", "ui/", "a\0b"};
        for (String path : refused) assertNull(String.valueOf(path), AssetPaths.normalize(path));
    }

    @Test
    public void mimeTypesLetModulesRun() {
        String[][] cases = {
                {"index.html", "text/html"},
                {"app.js", "text/javascript"},
                {"vendor/mediabunny.min.mjs", "text/javascript"},
                {"styles.css", "text/css"},
                {"data/formats.json", "application/json"},
                {"manifest.webmanifest", "application/manifest+json"},
                {"assets/logo.svg", "image/svg+xml"},
                {"icons/icon-192.png", "image/png"},
                {"README", "application/octet-stream"},
                {"x.unknown", "application/octet-stream"},
        };
        for (String[] c : cases) assertEquals(c[0], c[1], AssetPaths.mimeType(c[0]));
        assertTrue(AssetPaths.isText("text/javascript"));
        assertTrue(AssetPaths.isText("application/json"));
        assertFalse(AssetPaths.isText("image/png"));
    }
}
