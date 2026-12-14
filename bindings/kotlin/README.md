# MeshCore Kotlin/JVM binding

A thin Kotlin wrapper over the C ABI (`crates/meshcore-ffi/include/meshcore.h`) using JNA.
Arguments and results are JSON strings following `docs/development/api.md`.

```kotlin
MeshNode.open("""{"data_dir":"/path/to/data","listen_tcp":"0.0.0.0:7400"}""").use { node ->
    val ws = node.callRaw("create_workspace", """{"name":"Team"}""")   // {"result":{"ws":"..."}}
    val ev = node.pollEvent(1000)                                         // event JSON or null
}
```

Test (Linux, JDK 21, Gradle 8): `cargo build -p meshcore-ffi && (cd bindings/kotlin && gradle test)`,
or `make test-kotlin`. Tests load `libmeshcore_ffi` from `target/debug` (or `$CARGO_TARGET_DIR/debug`).

Status: tested on Linux x86_64 / JVM only. **Android is not tested**: it needs the native library
cross-compiled with the Android NDK and packaged per ABI (`jniLibs/`), plus JNA's Android AAR.
