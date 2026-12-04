# JSch makes its ciphers, key exchanges and signatures from class names in its
# config, and Bouncy Castle registers its algorithms the same way: keep them
# whole, or a release build connects to nothing.
-keep class com.jcraft.jsch.** { *; }
-keep class org.bouncycastle.** { *; }
# Optional parts JSch can use when they're there (logging, agents, Kerberos).
-dontwarn com.jcraft.jsch.**
-dontwarn org.bouncycastle.**
-dontwarn org.slf4j.**
-dontwarn org.apache.logging.log4j.**
-dontwarn com.sun.jna.**
-dontwarn org.newsclub.net.unix.**
-dontwarn javax.naming.**
-dontwarn org.ietf.jgss.**
