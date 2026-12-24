package io.github.negrutlaurentiu.albumist;

import static org.junit.Assert.assertEquals;

import org.junit.Test;

public class AlbumStorageTest {
    private static final long MB = 1024 * 1024;
    private static final long GB = 1024 * MB;

    @Test
    public void importsStayAboveTheLimitWhereTheWebViewDeletes() {
        assertEquals(2 * GB, AlbumStorage.reserve(128 * GB, false));
        assertEquals(800 * MB, AlbumStorage.reserve(8000 * MB, false));
    }

    @Test
    public void markedStorageOnlyLeavesWhatTheWebViewRefusesToFill() {
        assertEquals(GB, AlbumStorage.reserve(256 * GB, true));
        assertEquals(320 * MB, AlbumStorage.reserve(32000 * MB, true));
        assertEquals(200 * MB, AlbumStorage.reserve(6 * GB, true));
    }
}
