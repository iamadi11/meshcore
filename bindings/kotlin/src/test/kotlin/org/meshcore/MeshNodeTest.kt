package org.meshcore

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

class MeshNodeTest {
    private fun field(json: String, key: String): String =
        Regex("\"$key\"\\s*:\\s*\"([^\"]*)\"").find(json)?.groupValues?.get(1) ?: error("no $key in $json")

    @Test
    fun twoNodesSyncOverTcp() {
        MeshNode.open("""{"listen_tcp":"127.0.0.1:0"}""").use { a ->
            MeshNode.open().use { b ->
                val bPeer = field(b.callRaw("peer_id"), "peer_id")
                val ws = field(a.callRaw("create_workspace", """{"name":"kotlin"}"""), "ws")
                a.callRaw("put", """{"ws":"$ws","coll":"tasks","id":"t1","fields":{"title":"from Kotlin ✓"}}""")
                val ticket = field(a.callRaw("invite", """{"ws":"$ws","peer":"$bPeer","role":"writer"}"""), "ticket")
                b.callRaw("join", """{"ticket":"$ticket"}""")
                var got = ""
                val deadline = System.currentTimeMillis() + 15_000
                while (System.currentTimeMillis() < deadline && !got.contains("from Kotlin ✓")) {
                    b.pollEvent(100)
                    got = try { b.callRaw("get", """{"ws":"$ws","coll":"tasks","id":"t1"}""") } catch (e: MeshCoreException) { "" }
                }
                assertTrue(got.contains("from Kotlin ✓"), "B received A's record: $got")
            }
        }
    }

    @Test
    fun errorsAreTypedExceptions() {
        MeshNode.open().use { n ->
            val e = assertFailsWith<MeshCoreException> { n.callRaw("no_such_method") }
            assertEquals("unknown_method", e.code)
            assertEquals("bad_args", assertFailsWith<MeshCoreException> { n.callRaw("put", "{not json") }.code)
        }
        assertEquals("bad_args", assertFailsWith<MeshCoreException> { MeshNode.open("""{"bogus":1}""") }.code)
    }

    @Test
    fun closedNodeIsRejected() {
        val n = MeshNode.open()
        n.close()
        n.close() // idempotent
        assertFailsWith<IllegalStateException> { n.callRaw("peer_id") }
    }
}
