/* End-to-end test of the C ABI: two nodes in one process sync over TCP. */
#include "meshcore.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

static int failures = 0;
#define CHECK(cond, msg) do { if (!(cond)) { fprintf(stderr, "FAIL: %s (line %d)\n", msg, __LINE__); failures++; } } while (0)

/* Extract the first string value for "key" from flat JSON (test helper; ids are hex). */
static int json_str(const char *json, const char *key, char *out, size_t cap) {
    char pat[64];
    snprintf(pat, sizeof pat, "\"%s\":\"", key);
    const char *p = strstr(json, pat);
    if (!p) return 0;
    p += strlen(pat);
    const char *e = strchr(p, '"');
    if (!e || (size_t)(e - p) >= cap) return 0;
    memcpy(out, p, (size_t)(e - p));
    out[e - p] = 0;
    return 1;
}

static char *call(McNode *n, const char *m, const char *a) {
    char *r = mc_node_call(n, m, a);
    if (!r) { fprintf(stderr, "NULL result for %s\n", m); exit(2); }
    return r;
}

static void sleep_ms(long ms) {
    struct timespec ts = { ms / 1000, (ms % 1000) * 1000000L };
    nanosleep(&ts, NULL);
}

int main(void) {
    CHECK(mc_abi_version() == MC_ABI_VERSION, "abi version");

    char *err = NULL;
    McNode *bad = mc_node_open("{\"bogus\":true}", &err);
    CHECK(bad == NULL && err && strstr(err, "bad_args"), "bad config rejected");
    mc_string_free(err);

    McNode *a = mc_node_open("{\"listen_tcp\":\"127.0.0.1:0\"}", &err);
    McNode *b = mc_node_open(NULL, &err);
    CHECK(a && b, "open");
    if (!a || !b) return 1;

    char *r = call(b, "peer_id", NULL);
    char bpeer[80];
    CHECK(json_str(r, "peer_id", bpeer, sizeof bpeer), "peer_id");
    mc_string_free(r);

    r = call(a, "create_workspace", "{\"name\":\"c-test\"}");
    char ws[80];
    CHECK(json_str(r, "ws", ws, sizeof ws), "create_workspace");
    mc_string_free(r);

    char args[4096];
    snprintf(args, sizeof args, "{\"ws\":\"%s\",\"coll\":\"tasks\",\"id\":\"t1\",\"fields\":{\"title\":\"from C\"}}", ws);
    r = call(a, "put", args);
    CHECK(strstr(r, "\"result\"") != NULL, "put");
    mc_string_free(r);

    snprintf(args, sizeof args, "{\"ws\":\"%s\",\"peer\":\"%s\",\"role\":\"writer\"}", ws, bpeer);
    r = call(a, "invite", args);
    char ticket[1024];
    CHECK(json_str(r, "ticket", ticket, sizeof ticket), "invite");
    mc_string_free(r);

    snprintf(args, sizeof args, "{\"ticket\":\"%s\"}", ticket);
    r = call(b, "join", args);
    CHECK(strstr(r, "\"result\"") != NULL, "join");
    mc_string_free(r);

    int synced = 0;
    snprintf(args, sizeof args, "{\"ws\":\"%s\",\"coll\":\"tasks\",\"id\":\"t1\"}", ws);
    for (int i = 0; i < 200 && !synced; i++) {
        char *ev = mc_node_poll_event(b, 50);
        mc_string_free(ev);
        r = call(b, "get", args);
        synced = strstr(r, "from C") != NULL;
        mc_string_free(r);
    }
    CHECK(synced, "B received A's record over the network");

    r = call(b, "nonexistent_method", "{}");
    CHECK(strstr(r, "unknown_method") != NULL, "unknown method error");
    mc_string_free(r);
    r = call(b, "put", "{not json");
    CHECK(strstr(r, "bad_args") != NULL, "bad json error");
    mc_string_free(r);

    mc_node_close(a);
    mc_node_close(b);
    sleep_ms(10);
    if (failures) { fprintf(stderr, "%d failure(s)\n", failures); return 1; }
    printf("ffi_test: all checks passed\n");
    return 0;
}
