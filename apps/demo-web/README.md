# MeshCore Teamspace — demo web app

A Jira/Confluence-style team space (projects, kanban board, tasks, comments, attachments,
nested wiki pages, search, activity, members) that runs entirely in the browser on the public
MeshCore TypeScript SDK. There is no backend: every edit is a signed MeshCore operation stored
in IndexedDB and merged with other peers when a connection exists.

## Run it

```sh
cd apps/demo-web
npm ci
npm run build          # → dist/ (index.html, app.js, styles.css): static, serve with anything
npm run serve          # tiny static server: http://127.0.0.1:8080/  (or any static file server)
npm run dev            # watch + serve on http://127.0.0.1:5173/
```

Multi-peer use needs a native peer, because browsers cannot accept connections:

```sh
cargo build -p meshcore-cli
target/debug/meshcore --data /tmp/relay --ws-listen 127.0.0.1:7401 run
# REPL on stdin, e.g.: {"id":1,"method":"create_workspace","args":{"name":"Team"}}
#                      {"id":2,"method":"invite","args":{"ws":"<ws>","peer":"<browser peer id>","role":"writer"}}
```

Paste the returned ticket into “Join with a ticket” in each browser. The ticket contains the
native peer's `ws://` address; the SDK dials it and reconnects automatically. To use two
identities in one browser profile, open the second tab with `?db=second` (one tab per identity
is enforced with a Web Lock, since two tabs signing with the same key would equivocate).

**Sharing a workspace created in a browser.** Invite the native peer's id (Members → Invite,
role reader or higher), give it the ticket (`{"method":"join","args":{"ticket":"..."}}` on its
REPL) while the browser is connected to it (Connections → Connect `ws://127.0.0.1:7401`).
From then on invites default to “Ticket points to: Relay …”, which lets other browsers join and
sync through that native peer (covered by the e2e test).

## Features (all through the SDK)

| Area | What | SDK calls |
|---|---|---|
| Identity | peer id with copy button, display name, persistence in IndexedDB, works offline | `IndexedDBStore.open`, `MeshNode.create`, `peerIdHex` |
| Workspaces | create, list, switch, join by ticket, invite with role → ticket | `createWorkspace`, `workspaces`, `join`, `invite`, `encodeTicket` (relay tickets) |
| Connections | connect to `ws://host:port`, live sessions, peer/synced/rejected event log, online/offline badge; manually added addresses are redialled every 4 s | `connect`, `status`, `on` |
| Projects & tasks | create projects; tasks create/edit/delete; kanban (drag-and-drop **and** ←/↑/↓/→ buttons); list view with status selects; assignee, priority | `put`, `delete`, `list`, `get` |
| Task description | collaborative plain-text editing on an RGA text field | `textInsert`, `textDelete`, `text` |
| Comments | per task, delete own | `put`, `delete`, `list` |
| Attachments | upload (max `node.maxBlobSize`, 64 MiB), list, download; missing blobs are fetched from connected members | `blobPut`, `blobGet`, `blobFetch` |
| Pages | nested page tree, child pages, breadcrumbs, collaborative body, cascading delete | `put`, `delete`, text calls |
| Search | client-side over task titles/descriptions and page titles/bodies | `list`, `text` |
| Activity | signed op log, newest first, keystroke runs collapsed | `history` |
| Members | list with roles; owners/admins change roles (options follow the protocol rule) | `members`, `setRole` |
| Live updates | every SDK event re-renders (coalesced 30 ms); open editors merge remote edits | `on` |

**Permissions.** The SDK (on every peer) enforces roles; the UI only reflects them. Actions the
local role cannot perform are rendered `aria-disabled` (still focusable, with the reason as
description), text fields become read-only, cards stop being draggable. Activating a disabled
action anyway sends it to the SDK, which refuses it; the refusal is shown in an alert banner
with the error code, e.g. *“Moving “X” refused (not_authorized): your role in this workspace is
“reader” …”*. The same banner reports every other SDK error with its code.

**Accessibility.** Every control has a label; keyboard-only operation works (skip link, board
move buttons, Enter/Escape on title fields, Escape closes the task panel); visible
`:focus-visible` outline; `role="status"` live region for confirmations and connection changes,
`role="alert"` for errors; focus moves to the task panel heading when a task opens.

## Data model

One MeshCore workspace = one team space. Records are LWW per field (`put` merges fields);
`delete` is permanent, so all ids are random 64-bit hex (`newId`). Every reader of peer data
is defensive (`src/model.ts`: wrong types fall back to defaults, strings are length-bounded,
page parent cycles/orphans become roots).

| Collection | Id | Fields | Text fields (RGA) |
|---|---|---|---|
| `projects` | random | `name`, `key` (2–10 A–Z0–9), `description`, `created_at` | – |
| `tasks` | random | `project`, `title`, `status` (`todo`/`in_progress`/`review`/`done`), `assignee` (peer id or `""`), `priority` (`low`/`medium`/`high`/`urgent`), `order` (int, step 1024), `created_at`, `parent?` | `description` |
| `comments` | random | `task`, `author` (peer id), `created_at`, `body` | – |
| `pages` | random | `title`, `parent?` (page id), `order`, `created_at` | `body` |
| `attachments` | random | `task`, `hash` (BLAKE3 hex of the blob), `size`, `name`, `mime`, `author`, `created_at` | – |
| `profiles` | peer id | `name` (display name, written by the peer itself when it is a writer) | – |

Membership and roles are MeshCore's own (`members`, `set_role`, `invite`); the activity feed is
`history`. Times are client wall-clock milliseconds (`history` timestamps are ms × 1024).

### Collaborative text editing

`src/textdiff.ts` + `src/collab.ts`. Positions are Unicode scalar values (`[...str]`), never
UTF-16 units; DOM selections are converted. Each sync is a three-way rebase: `base` is the text
the textarea and the SDK last agreed on, `local` the textarea, `remote` the SDK text after
remote ops. The local change (single prefix/suffix region) is replayed onto the SDK text as at
most two `text_delete` and one `text_insert` calls (a typed character is one insert), skipping
characters a remote edit already deleted. The textarea is then set to the merged text with the
caret mapped through the change. Syncs are serialised; keystrokes that arrive while a sync runs
are rebased by the next one; IME composition is held until it ends. A refused edit (e.g.
`not_authorized`) reverts the textarea to the SDK text. The hint under the editor shows
“Saving…” until edits are in the local store, and the page warns on unload meanwhile.

## Architecture and dependencies

- `src/mesh.ts` is the SDK adapter; it imports only `@meshcore/sdk`, which the build
  (`build.mjs`, esbuild alias) and `tsconfig.json` (`paths`) map to
  `sdks/typescript/src/index.ts`. The SDK's `@noble/*` dependencies are pinned here at the same
  exact versions and resolved from this package (`nodePaths`), so the SDK needs no install.
- **Preact 11.3.0** (a few KiB minified) is the only runtime dependency besides the SDK's. Justified
  because SDK events re-render the whole screen many times per second while the user is typing
  in inputs; keyed virtual-DOM reconciliation keeps focus, selection and half-typed form values,
  which a hand-rolled “re-render everything” approach would destroy. The collaborative
  textareas are uncontrolled and driven by `CollabText`.
- Dev dependencies: `esbuild` 0.28.2 (same as the SDK), `typescript` 7.0.2, `@types/node`.
  All versions are exact; `package-lock.json` is committed.
- No network use other than WebSocket sessions to MeshCore peers: no CDN, fonts or analytics;
  a CSP in `index.html` (`default-src 'none'; script-src 'self'; connect-src 'self' ws: wss:` …)
  enforces it.

## Tests

```sh
npm run typecheck   # tsc --noEmit, strict (+ noUncheckedIndexedAccess, exactness flags of the SDK)
npm test            # node:test: text diff/rebase incl. emoji/ZWJ/astral, caret mapping,
                    # CollabText with fakes (remote edits, typing during in-flight writes, refusals),
                    # data-model helpers (parsing, board moves, page tree, search, roles, history)
npm run e2e         # real Chromium (Playwright) + real native peer; needs `npm run build` first
```

`e2e/e2e.mjs` resolves `playwright` (falling back to `/opt/node-tools/node_modules/playwright`),
builds `meshcore-cli` with cargo (or uses `MESHCORE_BIN`), serves `dist/` with `serve.mjs`, and
fails with a non-zero exit if anything is missing. Scenario: a native peer (fixed port, `--data`
dir) creates a workspace and invites two isolated browser contexts A and B (peer ids read from
the UI); both join by pasting tickets; A creates a project and three tasks, B sees them; B
moves a task with the button and by drag-and-drop, A sees it in Done; A and B type into the
same description concurrently (two rounds, emoji included) and A, B and the native peer
converge to identical text; comments sync; A uploads a 300 KiB file, B's download first fails
with a clear `not_found` (no connected member holds the blob), then the native peer pulls the
blob (`blob_fetch`) and B downloads identical bytes; nested pages, page body, search and
activity; the native owner downgrades B to reader — B's UI turns read-only and B's attempted
move is refused with a `not_authorized` alert; the native peer stops, A edits offline, reloads
(IndexedDB keeps the edits), the native peer restarts on the same data dir/port and A's offline
edits reach B; finally a workspace created in browser A is shared with B through the native
peer using a relay ticket. Screenshots: `e2e/screenshots/board.png`, `page.png`,
`reader-refused.png` (1280×800, device scale factor 1).

## Limitations

- **Browsers cannot listen.** Two browsers never connect directly; multi-device sync needs a
  native peer (`meshcore run --ws-listen …`) reachable by all of them. A browser's own
  `invite()` ticket names the browser and has no address, so it is only useful for a peer the
  browser is already connected to; use relay tickets (see above).
- **Blobs are pull-only.** A download works only if a currently connected member has the
  bytes. Native peers do not fetch attachment blobs on their own; to make attachments available
  while the uploader is offline, run `blob_fetch` on the native peer (the e2e does this).
- **`ws://` only from `http://` pages or to localhost.** Pages served over `https://` must use
  `wss://` peers (mixed content); this demo does not provide TLS for native peers.
- **IndexedDB can be evicted** by the browser under storage pressure or when site data is
  cleared — that deletes the identity key and every local replica. Keep a native peer with
  `--data` as a durable replica. The app does not request persistent storage.
- Plain-text editing only (no rich text); concurrent edits merge per character, which can
  interleave words typed at exactly the same spot. Ordering within a column uses integer
  `order` values; concurrent reorders resolve by LWW and may tie (ties sort by creation/id).
- Display names are self-asserted (`profiles`), only for convenience; identities are peer ids.
- Manually added peer addresses (Connections) are redialled by the app every 4 s; ticket
  addresses are redialled by the SDK (backoff 0.5 s → 3 s, configured in `src/mesh.ts`).
