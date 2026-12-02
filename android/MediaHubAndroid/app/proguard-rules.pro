# Keep WebView JavaScript bridge methods
-keepclassmembers class dev.mediahub.android.MainActivity$AndroidWebBridge {
    @android.webkit.JavascriptInterface <methods>;
}
-keepattributes *Annotation*
