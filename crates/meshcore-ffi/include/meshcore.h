/*
 * MeshCore C ABI, version 1.
 *
 * All data crosses the boundary as UTF-8 JSON following docs/development/api.md.
 * Strings returned by this library are owned by the caller and must be released with
 * mc_string_free (never with free). No function unwinds or aborts on bad input: errors
 * are returned as {"error":{"code","message"}} JSON.
 *
 * Threading: a handle may be used from several threads concurrently, except that
 * mc_node_close must be called exactly once, after all other calls on that handle returned.
 *
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
#ifndef MESHCORE_H
#define MESHCORE_H

#ifdef __cplusplus
extern "C" {
#endif

#define MC_ABI_VERSION 1

typedef struct McNode McNode;

/* ABI version implemented by the linked library; compare with MC_ABI_VERSION. */
int mc_abi_version(void);

/* Open a node. config_json may be NULL or "{}" (in-memory node, ephemeral identity).
 * Keys: data_dir, listen_tcp, listen_ws, advertise (array), lan (bool), lan_port.
 * Returns NULL on failure and, if err_out is non-NULL, stores an error JSON string in *err_out. */
McNode *mc_node_open(const char *config_json, char **err_out);

/* Call an API method. args_json may be NULL (= "{}").
 * Returns {"result":...} or {"error":{...}} JSON; NULL only on allocation failure. */
char *mc_node_call(const McNode *node, const char *method, const char *args_json);

/* Wait up to timeout_ms for the next event; returns event JSON or NULL on timeout.
 * Emits {"type":"lagged","missed":N} if events were dropped because the caller fell behind. */
char *mc_node_poll_event(const McNode *node, int timeout_ms);
/* Event threads: poll with a short timeout and check your own stop flag; join the thread
 * before mc_node_close (no call may be in progress on the handle when it is closed). */

/* Release a string returned by this library. NULL is ignored. */
void mc_string_free(char *s);

/* Shut down and free the node. NULL is ignored. */
void mc_node_close(McNode *node);

#ifdef __cplusplus
}
#endif

#endif /* MESHCORE_H */
