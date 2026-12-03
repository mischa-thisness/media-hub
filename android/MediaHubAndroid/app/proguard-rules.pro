# Keep WebView JavaScript bridge methods
-keepclassmembers class dev.mediahub.android.MainActivity$AndroidWebBridge {
    @android.webkit.JavascriptInterface <methods>;
}
-keepattributes *Annotation*
# FFmpeg audio renderer: DefaultRenderersFactory loads it by reflection and it binds JNI methods.
-keep class androidx.media3.decoder.ffmpeg.** { *; }
-keepclasseswithmembernames class * {
    native <methods>;
}
