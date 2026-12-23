package io.github.negrutlaurentiu.albumist;

/**
 * A checked saveBegin call from the page (see NativeBridge): where the file goes, its name, type and exact size.
 * Pure Java, covered by the JVM unit tests.
 */
final class SaveRequest {
    /** Larger than any single export (ZIP parts stop at 300 MB; a slideshow MP4 is capped at 5 Mbps). */
    static final long MAX_BYTES = 2L * 1024 * 1024 * 1024;

    final String name;
    final String type;
    final long size;
    /** true: staged for the share sheet; false: saved in Downloads. */
    final boolean share;

    private SaveRequest(String name, String type, long size, boolean share) {
        this.name = name;
        this.type = type;
        this.size = size;
        this.share = share;
    }

    /** The request, or null when the target, the size or the kind of file is not one the app saves. */
    static SaveRequest of(String name, String declaredType, double size, String target) {
        boolean share;
        if ("share".equals(target)) {
            share = true;
        } else if ("downloads".equals(target)) {
            share = false;
        } else {
            return null;
        }
        if (Double.isNaN(size) || size < 0 || size > MAX_BYTES || size != Math.rint(size)) return null;
        FileNames.Export export = FileNames.export(name, declaredType);
        if (export == null) return null;
        return new SaveRequest(export.name, export.type, (long) size, share);
    }
}
