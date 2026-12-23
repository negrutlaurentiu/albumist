# The page calls these by name through window.AlbumistAndroid (mobile/app/export/save.js, import/picker.js):
# R8 must neither remove nor rename them.
-keepclassmembers class io.github.negrutlaurentiu.albumist.NativeBridge {
    @android.webkit.JavascriptInterface <methods>;
}
-keepattributes JavascriptInterface
