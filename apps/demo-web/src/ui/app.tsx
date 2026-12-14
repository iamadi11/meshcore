import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'preact/hooks';
import { connections, describeError, isSynced, roleOf, type MeshEvent, type MeshNode } from '../mesh.ts';
import { canWrite, COLL, shortPeer, type Role } from '../model.ts';
import { Activity, Connections, describeEvent, Members, savedAddrs, SearchView } from './admin.tsx';
import { Board, TaskDetail, TaskList } from './board.tsx';
import { AppContext, CopyButton, Ctx, useApp, VIEWS, type AppCtx, type Route, type View, type WsCtx } from './common.tsx';
import { Pages } from './pages.tsx';

const VIEW_IDS = new Set<string>(['board', 'list', 'pages', 'search', 'activity', 'members', 'connections']);
const HEX64 = /^[0-9a-f]{64}$/;
const ID = /^[0-9a-f]{1,64}$/;

function parseRoute(): Route {
  const h = new URLSearchParams(location.hash.replace(/^#/, ''));
  const v = h.get('view') ?? 'board';
  const ws = h.get('ws');
  const opt = (k: string): string | null => {
    const x = h.get(k);
    return x !== null && ID.test(x) ? x : null;
  };
  return {
    ws: ws !== null && HEX64.test(ws) ? ws : null,
    view: (VIEW_IDS.has(v) ? v : 'board') as View,
    project: opt('project'),
    task: opt('task'),
    page: opt('page'),
    q: (h.get('q') ?? '').slice(0, 200),
  };
}

function routeHash(r: Route): string {
  const h = new URLSearchParams();
  if (r.ws) h.set('ws', r.ws);
  h.set('view', r.view);
  if (r.project) h.set('project', r.project);
  if (r.task) h.set('task', r.task);
  if (r.page) h.set('page', r.page);
  if (r.q) h.set('q', r.q);
  return `#${h.toString()}`;
}

interface Message {
  id: number;
  text: string;
  code: string | null;
}

export function App(props: { node: MeshNode; db: string }): preact.JSX.Element {
  const { node } = props;
  const [route, setRoute] = useState<Route>(parseRoute);
  const [version, setVersion] = useState(0);
  const [errors, setErrors] = useState<Message[]>([]);
  const [live, setLive] = useState('');
  const log = useRef<(MeshEvent & { at: number })[]>([]);
  const nameKey = `meshcore-demo:name:${props.db}`;
  const [myName, setMyName] = useState(() => localStorage.getItem(nameKey) ?? '');

  // Live updates: every SDK event re-renders (coalesced); peer events also go to the log.
  useEffect(() => {
    let t: ReturnType<typeof setTimeout> | null = null;
    const off = node.on((ev) => {
      if (ev.type !== 'op') {
        log.current.push({ ...ev, at: Date.now() });
        if (log.current.length > 50) log.current.shift();
      }
      if (ev.type === 'peer') setLive(describeEvent(ev));
      if (ev.type === 'rejected') setLive(`Rejected an operation from ${shortPeer(ev.peer)}: ${ev.error}`);
      if (t === null) {
        t = setTimeout(() => {
          t = null;
          setVersion((v) => v + 1);
        }, 30);
      }
    });
    return () => {
      off();
      if (t) clearTimeout(t);
    };
  }, [node]);

  // Redial addresses connected manually in earlier sessions (ticket addresses are redialled by the SDK).
  useEffect(() => {
    let busy = false;
    const tick = async (): Promise<void> => {
      if (busy) return;
      busy = true;
      try {
        const have = new Set(connections(node).map((c) => c.addr));
        for (const a of savedAddrs()) {
          if (have.has(a)) continue;
          try {
            await node.connect(a);
          } catch {
            /* still offline; retry later */
          }
        }
      } finally {
        busy = false;
      }
    };
    void tick();
    const i = setInterval(() => void tick(), 4000);
    return () => clearInterval(i);
  }, [node]);

  useEffect(() => {
    const f = (): void => setRoute(parseRoute());
    window.addEventListener('hashchange', f);
    return () => window.removeEventListener('hashchange', f);
  }, []);

  const nav = useCallback((patch: Partial<Route>) => {
    setRoute((r) => {
      const n = { ...r, ...patch };
      const h = routeHash(n);
      if (h !== location.hash) history.replaceState(null, '', h);
      return n;
    });
  }, []);

  const ws = route.ws;
  const known = node.workspaces().map((w) => w as { ws: string; name: string | null; role: string; owner: string | null });
  const current = ws !== null ? known.find((w) => w.ws === ws) : undefined;
  const role: Role = current ? roleOf(node, current.ws) : 'none';

  const reportError = useCallback(
    (e: unknown, label: string) => {
      const text = describeError(e, label, role);
      const code = (e as { code?: unknown } | null)?.code;
      setErrors((l) => [...l.slice(-2), { id: Date.now() + Math.random(), text, code: typeof code === 'string' ? code : null }]);
    },
    [role],
  );
  const announce = useCallback((m: string) => setLive(m), []);
  const act = useCallback(
    async (label: string, fn: () => Promise<unknown>, success?: string): Promise<boolean> => {
      try {
        await fn();
        if (success) setLive(success);
        setVersion((v) => v + 1);
        return true;
      } catch (e) {
        reportError(e, label);
        return false;
      }
    },
    [reportError],
  );

  const nameOf = useCallback(
    (peer: string): string => {
      let n: string | null = null;
      if (ws !== null && current?.owner) {
        const r = node.get(ws, COLL.profiles, peer);
        const v = r ? (r.fields as Record<string, unknown>)['name'] : undefined;
        if (typeof v === 'string' && v.trim() !== '') n = v.slice(0, 60);
      }
      const base = n ?? shortPeer(peer);
      return peer === node.peerIdHex ? `${base} (you)` : base;
    },
    [node, ws, current?.owner, version],
  );

  const appCtx: AppCtx = { node, route, version, nav, act, reportError, announce, nameOf };
  const synced = ws !== null && current !== undefined && isSynced(node, ws);
  const wsCtx: WsCtx | null = ws !== null && current ? { ...appCtx, ws, role, canWrite: canWrite(role), synced } : null;

  // Publish our display name into the workspace profile (writers only).
  useEffect(() => {
    if (!wsCtx || !wsCtx.synced || !wsCtx.canWrite || myName.trim() === '') return;
    const r = node.get(wsCtx.ws, COLL.profiles, node.peerIdHex);
    const cur = r ? (r.fields as Record<string, unknown>)['name'] : undefined;
    if (cur !== myName.trim()) void node.put(wsCtx.ws, COLL.profiles, node.peerIdHex, { name: myName.trim() }).catch(() => {});
  }, [ws, synced, role, myName]);

  const conns = connections(node).filter((c) => c.state === 'connected');

  return (
    <AppContext.Provider value={appCtx}>
      <a href="#main" class="skip" onClick={(e) => {
        e.preventDefault();
        document.getElementById('main')?.focus();
      }}>
        Skip to content
      </a>
      <header class="topbar">
        <h1>MeshCore Teamspace</h1>
        <span class="ws-name">{current ? (current.name ?? 'Syncing workspace…') : ''}</span>
        {current && (
          <span class={`role role-${role}`} data-testid="role-badge" title="Your role in this workspace">
            {role}
          </span>
        )}
        {wsCtx && <SearchBox />}
        <span class={`netstatus ${conns.length ? 'online' : 'offline'}`} data-testid="conn-status">
          {conns.length ? `${conns.length} peer${conns.length > 1 ? 's' : ''} connected` : 'Offline (local only)'}
        </span>
      </header>
      <div role="status" aria-live="polite" class="live" data-testid="live">
        {live}
      </div>
      {errors.length > 0 && (
        <div role="alert" class="alerts" data-testid="alerts">
          {errors.map((m) => (
            <p key={m.id} class={`alert${m.code === 'not_authorized' ? ' not-authorized' : ''}`} data-code={m.code ?? ''}>
              {m.text}
              <button type="button" class="small" onClick={() => setErrors((l) => l.filter((x) => x.id !== m.id))} aria-label="Dismiss message">
                Dismiss
              </button>
            </p>
          ))}
        </div>
      )}
      <div class="layout">
        <aside class="sidebar" aria-label="Workspaces and identity">
          <Identity name={myName} setName={(n) => {
            localStorage.setItem(nameKey, n);
            setMyName(n);
          }} />
          <Workspaces known={known} />
          {current && (
            <nav aria-label="Workspace sections">
              <ul class="nav">
                {VIEWS.map((v) => (
                  <li key={v.id}>
                    <button type="button" aria-current={route.view === v.id ? 'page' : undefined} data-testid={`nav-${v.id}`} onClick={() => nav({ view: v.id, task: null })}>
                      {v.label}
                    </button>
                  </li>
                ))}
              </ul>
            </nav>
          )}
          {!current && (
            <button type="button" class="linkish" data-testid="nav-connections" onClick={() => nav({ view: 'connections' })}>
              Connections
            </button>
          )}
        </aside>
        <main id="main" tabIndex={-1}>
          {route.view === 'connections' ? (
            <Connections log={log.current} />
          ) : !wsCtx ? (
            <Welcome />
          ) : !wsCtx.synced ? (
            <p data-testid="waiting-sync">
              Waiting for this workspace to sync from the peer that invited you. Check the Connections panel: the ticket’s peer (or a relay that is a
              member) must be reachable.
            </p>
          ) : (
            <Ctx.Provider value={wsCtx}>
              {/* keyed by workspace: no form state or drafts leak between workspaces */}
              <div key={wsCtx.ws} class={route.task ? 'with-detail' : ''}>
                <section class="content" aria-label={VIEWS.find((v) => v.id === route.view)?.label ?? 'Search'}>
                  {route.view === 'board' && <Board />}
                  {route.view === 'list' && <TaskList />}
                  {route.view === 'pages' && <Pages />}
                  {route.view === 'search' && <SearchView />}
                  {route.view === 'activity' && <Activity />}
                  {route.view === 'members' && <Members />}
                </section>
                {route.task && (route.view === 'board' || route.view === 'list') && <TaskDetail id={route.task} />}
              </div>
            </Ctx.Provider>
          )}
        </main>
      </div>
    </AppContext.Provider>
  );
}

function SearchBox(): preact.JSX.Element {
  const app = useApp();
  const id = useId();
  return (
    <form
      role="search"
      class="searchbox"
      onSubmit={(e) => {
        e.preventDefault();
      }}
    >
      <label for={id} class="sr-only">
        Search tasks and pages
      </label>
      <input
        id={id}
        type="search"
        placeholder="Search tasks and pages"
        value={app.route.q}
        data-testid="search"
        onInput={(e) => {
          const q = e.currentTarget.value;
          app.nav(q.trim() ? { q, view: 'search', task: null } : { q, view: 'board' });
        }}
      />
    </form>
  );
}

function Identity(props: { name: string; setName: (n: string) => void }): preact.JSX.Element {
  const app = useApp();
  const [draft, setDraft] = useState(props.name);
  const pid = useId();
  const nid = useId();
  return (
    <section aria-labelledby="ident-h" class="identity">
      <h2 id="ident-h">Your identity</h2>
      <label for={pid}>Peer id (share it to get invited)</label>
      <input id={pid} readOnly value={app.node.peerIdHex} data-testid="peer-id" spellcheck={false} onFocus={(e) => e.currentTarget.select()} />
      <CopyButton text={app.node.peerIdHex} label="peer id" />
      <form
        onSubmit={(e) => {
          e.preventDefault();
          props.setName(draft.trim().slice(0, 60));
          app.announce('Display name saved');
        }}
      >
        <label for={nid}>Display name</label>
        <input id={nid} value={draft} maxLength={60} onInput={(e) => setDraft(e.currentTarget.value)} />
        <button type="submit" class="small">
          Save name
        </button>
      </form>
      <p class="hint">Stored only in this browser (IndexedDB). Clearing site data deletes your identity and local replicas.</p>
    </section>
  );
}

function Workspaces(props: { known: { ws: string; name: string | null; role: string }[] }): preact.JSX.Element {
  const app = useApp();
  const [name, setName] = useState('');
  const [ticket, setTicket] = useState('');
  const nameId = useId();
  const ticketId = useId();
  const list = useMemo(() => [...props.known].sort((a, b) => (a.name ?? '').localeCompare(b.name ?? '')), [props.known]);
  return (
    <section aria-labelledby="ws-h" class="workspaces">
      <h2 id="ws-h">Workspaces</h2>
      <ul data-testid="ws-list">
        {list.map((w) => (
          <li key={w.ws}>
            <button
              type="button"
              aria-current={app.route.ws === w.ws ? 'true' : undefined}
              data-testid="ws-item"
              data-ws={w.ws}
              onClick={() => app.nav({ ws: w.ws, view: app.route.view === 'connections' ? 'board' : app.route.view, task: null, page: null, project: null })}
            >
              {w.name ?? `(syncing ${w.ws.slice(0, 6)}…)`} <span class="hint">{w.role}</span>
            </button>
          </li>
        ))}
      </ul>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const n = name.trim();
          if (!n) return;
          setName('');
          void app.act('Creating workspace', async () => {
            const r = await app.node.createWorkspace(n);
            app.nav({ ws: r.ws, view: 'board', project: null, task: null, page: null });
          }, `Workspace ${n} created`);
        }}
      >
        <label for={nameId}>New workspace name</label>
        <input id={nameId} value={name} maxLength={100} data-testid="ws-name" onInput={(e) => setName(e.currentTarget.value)} />
        <button type="submit" class="small" data-testid="ws-create">
          Create
        </button>
      </form>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const t = ticket.trim();
          if (!t) return;
          void app.act('Joining workspace', async () => {
            const r = await app.node.join(t);
            setTicket((cur) => (cur.trim() === t ? '' : cur));
            app.nav({ ws: r.ws, view: 'board', project: null, task: null, page: null });
          }, 'Joined: syncing from the inviting peer');
        }}
      >
        <label for={ticketId}>Join with a ticket</label>
        <textarea id={ticketId} rows={2} value={ticket} spellcheck={false} data-testid="join-ticket" onInput={(e) => setTicket(e.currentTarget.value)} />
        <button type="submit" class="small" data-testid="join-submit">
          Join
        </button>
      </form>
    </section>
  );
}

function Welcome(): preact.JSX.Element {
  return (
    <div class="welcome">
      <h2>Offline-first team space, no server</h2>
      <p>
        Every edit is a signed operation stored in this browser and merged with other peers when you connect. Create a workspace, or ask a teammate to
        invite your peer id and paste their ticket.
      </p>
    </div>
  );
}
