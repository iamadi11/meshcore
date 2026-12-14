// Kotlin/JVM binding over the MeshCore C ABI (crates/meshcore-ffi) using JNA.
plugins {
    kotlin("jvm") version "2.1.21"
}

group = "org.meshcore"
version = "0.1.0"

repositories { mavenCentral() }

dependencies {
    implementation("net.java.dev.jna:jna:5.17.0")
    testImplementation(kotlin("test"))
}

kotlin { jvmToolchain(21) }

// Tests load libmeshcore_ffi from the Cargo target directory (build it first: cargo build -p meshcore-ffi).
val cargoTarget = System.getenv("CARGO_TARGET_DIR") ?: rootDir.resolve("../../target").path
val nativeDir = File(cargoTarget).resolve("debug").canonicalPath
tasks.test {
    useJUnitPlatform()
    systemProperty("jna.library.path", nativeDir)
    testLogging { events("passed", "failed", "skipped"); showStandardStreams = false }
}
