# Active only if this library minifies itself (minifyEnabled in build.gradle, off). What a host's R8
# applies is consumer-rules.pro. Capacitor finds @PluginMethod members by reflection, so both plugin
# classes must survive:
# -keep class net.dotnetdreamer.videokit.videocomposer.** { *; }
# -keep class net.dotnetdreamer.videokit.postpublisher.** { *; }
# Media3, OkHttp and WorkManager ship their own consumer rules.
