# Rules a host's R8 applies to its whole app when it minifies (consumerProguardFiles in build.gradle).

# ML Kit makes each of its component registrars by reflection, through the no-argument constructor:
# the common parts, labeling, subject segmentation and selfie segmentation each have one. The rule that
# keeps them comes from firebase-components, and the 16.1.0 these ML Kit versions resolve to keeps the
# classes without naming the constructor. R8 kept it anyway until AGP 9, whose strict full mode for
# keep rules (android.r8.strictFullModeForKeepRules) does not, so every registrar failed with "Could
# not instantiate ...Registrar" (NoSuchMethodException: <init> []), and labeling, Cutout and Focus
# stopped working in a minified release. firebase-components 19.0.0 ships this same rule itself.
-keep class * implements com.google.firebase.components.ComponentRegistrar { void <init>(); }
