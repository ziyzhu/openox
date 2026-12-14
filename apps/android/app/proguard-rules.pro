-keepattributes *Annotation*, InnerClasses
-keepclassmembers @kotlinx.serialization.Serializable class ai.openox.ox.** {
    *** Companion;
    kotlinx.serialization.KSerializer serializer(...);
}

# JGit references JVM-only APIs (JMX, Kerberos/GSS, SLF4J binding) on code paths Android never takes.
-dontwarn java.lang.management.**
-dontwarn javax.management.**
-dontwarn org.ietf.jgss.**
-dontwarn org.slf4j.impl.**
