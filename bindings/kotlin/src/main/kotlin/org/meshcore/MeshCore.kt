package org.meshcore

import com.sun.jna.Library
import com.sun.jna.Native
import com.sun.jna.Pointer
import com.sun.jna.ptr.PointerByReference

/** Raw C ABI (include/meshcore.h). Strings returned by the library are freed with mc_string_free. */
internal interface MeshCoreC : Library {
    fun mc_abi_version(): Int
    fun mc_node_open(configJson: String?, errOut: PointerByReference?): Pointer?
    fun mc_node_call(node: Pointer, method: String, argsJson: String?): Pointer?
    fun mc_node_poll_event(node: Pointer, timeoutMs: Int): Pointer?
    fun mc_string_free(s: Pointer?)
    fun mc_node_close(node: Pointer?)

    companion object {
        // The C ABI is UTF-8 only; JNA would otherwise use the platform charset for String args.
        val lib: MeshCoreC by lazy {
            Native.load("meshcore_ffi", MeshCoreC::class.java, mapOf(Library.OPTION_STRING_ENCODING to "UTF-8"))
        }
    }
}

/** Error returned by a MeshCore call: `code` is one of the api.md error codes. */
class MeshCoreException(val code: String, message: String) : RuntimeException("$code: $message")

/**
 * A MeshCore node. All arguments and results are JSON strings following docs/development/api.md;
 * use any JSON library to build and parse them. Thread-safe except [close], which must be called
 * once after all other calls returned.
 */
class MeshNode private constructor(private var handle: Pointer?) : AutoCloseable {
    companion object {
        const val ABI_VERSION = 1

        /** Open a node; [configJson] keys: data_dir, listen_tcp, listen_ws, advertise, lan, lan_port. */
        fun open(configJson: String = "{}"): MeshNode {
            val c = MeshCoreC.lib
            check(c.mc_abi_version() == ABI_VERSION) { "MeshCore ABI mismatch: ${c.mc_abi_version()}" }
            val err = PointerByReference()
            val h = c.mc_node_open(configJson, err)
            if (h == null) {
                val e = take(err.value) ?: "{\"error\":{\"code\":\"internal\",\"message\":\"open failed\"}}"
                throw parseError(e)
            }
            return MeshNode(h)
        }

        private fun take(p: Pointer?): String? {
            if (p == null) return null
            try {
                return p.getString(0, "UTF-8")
            } finally {
                MeshCoreC.lib.mc_string_free(p)
            }
        }

        private val codeRe = Regex("\"code\"\\s*:\\s*\"([^\"]*)\"")
        private val msgRe = Regex("\"message\"\\s*:\\s*\"((?:[^\"\\\\]|\\\\.)*)\"")
        private fun parseError(json: String) = MeshCoreException(
            codeRe.find(json)?.groupValues?.get(1) ?: "internal",
            msgRe.find(json)?.groupValues?.get(1) ?: json,
        )
    }

    private fun h(): Pointer = handle ?: throw IllegalStateException("node is closed")

    /**
     * Call an API method with JSON args. Returns the JSON of the `result` member's envelope,
     * i.e. the full `{"result": ...}` string; throws [MeshCoreException] on `{"error": ...}`.
     */
    fun callRaw(method: String, argsJson: String = "{}"): String {
        val out = take(MeshCoreC.lib.mc_node_call(h(), method, argsJson))
            ?: throw MeshCoreException("internal", "allocation failure")
        if (out.startsWith("{\"error\"")) throw parseError(out)
        return out
    }

    /** Next event JSON, or null if none arrived within [timeoutMs]. */
    fun pollEvent(timeoutMs: Int): String? = take(MeshCoreC.lib.mc_node_poll_event(h(), timeoutMs))

    override fun close() {
        val p = handle ?: return
        handle = null
        MeshCoreC.lib.mc_node_close(p)
    }
}
