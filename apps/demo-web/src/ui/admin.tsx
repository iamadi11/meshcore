import { useId, useState } from 'preact/hooks';
import { asJson, connections, relayTicket, type MeshEvent } from '../mesh.ts';
import {
  assignableRoles,
  COLL,
  describeHistory,
  opTimeMs,
  parseHistory,
  parseRole,
  parseTask,
  search,
  shortPeer,
  TEXT,
  type Role,
  type SearchDoc,
} from '../model.ts';
import { listPages } from './pages.tsx';
import { listTasks } from './board.tsx';
import { CopyButton, fmtTime, GuardedButton, useApp, useWs } from './common.tsx';

const HEX64 = /^[0-9a-f]{64}$/;

export function Members(): preact.JSX.Element {
  const ctx = useWs();
  let members: [string, Role][] = [];
  try {
    members = Object.entries(ctx.node.members(ctx.ws)).map(([p, r]) => [p, parseRole(r)] as [string, Role]);
  } catch {
    /* not synced */
  }
  const rank: Record<Role, number> = { owner: 0, admin: 1, writer: 2, reader: 3, none: 4 };
  members.sort((a, b) => rank[a[1]] - rank[b[1]] || a[0].localeCompare(b[0]));
  const manage = ctx.role === 'owner' || ctx.role === 'admin';
  return (
    <div class="members">
      <h2>Members</h2>
      <p class="hint">
        Your role: <strong data-testid="my-role">{ctx.role}</strong>. Owners can assign any role; admins can manage writers and readers. Every peer
        verifies these rules on every operation.
      </p>
      <table data-testid="members-table">
        <thead>
          <tr>
            <th scope="col">Member</th>
            <th scope="col">Peer id</th>
            <th scope="col">Role</th>
            <th scope="col">Change role</th>
          </tr>
        </thead>
        <tbody>
          {members.map(([peer, role]) => (
            <MemberRow key={peer} peer={peer} role={role} />
          ))}
        </tbody>
      </table>
      {manage ? <Invite /> : <p class="hint">Only owners and admins can invite members.</p>}
    </div>
  );
}

function MemberRow(props: { peer: string; role: Role }): preact.JSX.Element {
  const ctx = useWs();
  const options = assignableRoles(ctx.role, props.role).filter((r) => r !== props.role);
  const [sel, setSel] = useState<string>(options[0] ?? '');
  const selId = useId();
  return (
    <tr data-peer={props.peer}>
      <td>{ctx.nameOf(props.peer)}</td>
      <td>
        <code title={props.peer}>{shortPeer(props.peer)}</code>
      </td>
      <td>{props.role}</td>
      <td>
        {options.length === 0 ? (
          <span class="hint">—</span>
        ) : (
          <span class="row">
            <label for={selId} class="sr-only">
              New role for {ctx.nameOf(props.peer)}
            </label>
            <select id={selId} value={sel} onChange={(e) => setSel(e.currentTarget.value)}>
              {options.map((r) => (
                <option key={r} value={r}>
                  {r === 'none' ? 'remove (none)' : r}
                </option>
              ))}
            </select>
            <button
              type="button"
              class="small"
              onClick={() => void ctx.act(`Changing role of ${ctx.nameOf(props.peer)}`, () => ctx.node.setRole(ctx.ws, props.peer, sel), `Role of ${ctx.nameOf(props.peer)} set to ${sel}`)}
            >
              Apply
            </button>
          </span>
        )}
      </td>
    </tr>
  );
}

function Invite(): preact.JSX.Element {
  const ctx = useWs();
  const roles = assignableRoles(ctx.role, 'none').filter((r) => r !== 'none');
  const [peer, setPeer] = useState('');
  const [role, setRole] = useState<string>(roles.includes('writer') ? 'writer' : (roles[0] ?? 'reader'));
  const conns = connections(ctx.node).filter((c) => c.state === 'connected' && c.peer !== null && c.addr.startsWith('ws'));
  let members: Record<string, unknown> = {};
  try {
    members = ctx.node.members(ctx.ws);
  } catch {
    /* ignore */
  }
  const relays = conns.filter((c) => members[c.peer!] !== undefined && members[c.peer!] !== 'none');
  const [via, setVia] = useState<string>('auto');
  const [ticket, setTicket] = useState<string | null>(null);
  const peerId = useId();
  const roleId = useId();
  const viaId = useId();
  const ticketId = useId();

  const submit = async (): Promise<void> => {
    const p = peer.trim().toLowerCase();
    if (!HEX64.test(p)) {
      ctx.reportError(new Error('a peer id is 64 lowercase hex characters (the invitee finds it under “Your identity”)'), 'Inviting');
      return;
    }
    let t: string | null = null;
    const ok = await ctx.act(
      `Inviting ${shortPeer(p)}`,
      async () => {
        const r = await ctx.node.invite(ctx.ws, p, role);
        const relay = via === 'auto' ? relays[0] : via === 'self' ? undefined : relays.find((c) => c.addr === via);
        t = relay ? relayTicket(ctx.ws, relay.peer!, relay.addr) : r.ticket;
      },
      `Invited ${shortPeer(p)} as ${role}`,
    );
    if (ok) setTicket(t);
  };

  return (
    <form
      class="card form-grid"
      aria-label="Invite a peer"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <h3 class="wide">Invite a peer</h3>
      <div class="field wide">
        <label for={peerId}>Peer id of the invitee</label>
        <input id={peerId} value={peer} maxLength={64} spellcheck={false} data-testid="invite-peer" onInput={(e) => setPeer(e.currentTarget.value)} />
      </div>
      <div class="field">
        <label for={roleId}>Role</label>
        <select id={roleId} value={role} data-testid="invite-role" onChange={(e) => setRole(e.currentTarget.value)}>
          {roles.map((r) => (
            <option key={r} value={r}>
              {r}
            </option>
          ))}
        </select>
      </div>
      <div class="field">
        <label for={viaId}>Ticket points to</label>
        <select id={viaId} value={via} onChange={(e) => setVia(e.currentTarget.value)}>
          <option value="auto">{relays.length ? `Relay ${shortPeer(relays[0]!.peer!)} (recommended)` : 'This browser (no address)'}</option>
          {relays.map((c) => (
            <option key={c.addr} value={c.addr}>
              Relay {shortPeer(c.peer!)} at {c.addr}
            </option>
          ))}
          <option value="self">This browser (invitee must already be connected to it)</option>
        </select>
      </div>
      <p class="hint wide">
        Browsers cannot accept connections. To share a workspace created here, invite a native peer (<code>meshcore run</code>) as a member, connect to
        it, and let tickets point to that relay.
      </p>
      <button type="submit" data-testid="invite-submit">
        Create invite ticket
      </button>
      {ticket && (
        <div class="field wide">
          <label for={ticketId}>Ticket (send it to the invitee)</label>
          <textarea id={ticketId} readOnly rows={3} value={ticket} data-testid="invite-ticket" onFocus={(e) => e.currentTarget.select()} />
          <CopyButton text={ticket} label="ticket" />
        </div>
      )}
    </form>
  );
}

export function Connections(props: { log: (MeshEvent & { at: number })[] }): preact.JSX.Element {
  const app = useApp();
  const conns = connections(app.node);
  const [addr, setAddr] = useState('ws://127.0.0.1:7401');
  const addrId = useId();
  return (
    <div class="connections">
      <h2>Connections</h2>
      <p class="hint">
        Browsers only dial out. Connect to a native peer (<code>meshcore --ws-listen 127.0.0.1:7401 run</code>). Workspaces joined by ticket reconnect
        automatically.
      </p>
      <form
        class="row"
        onSubmit={(e) => {
          e.preventDefault();
          const a = addr.trim();
          void app.act(`Connecting to ${a}`, async () => {
            const r = await app.node.connect(a);
            rememberAddr(a);
            app.announce(`Connected to ${shortPeer(r.peer)}`);
          });
        }}
      >
        <label for={addrId}>Peer address</label>
        <input id={addrId} value={addr} data-testid="connect-addr" onInput={(e) => setAddr(e.currentTarget.value)} />
        <button type="submit" data-testid="connect-submit">
          Connect
        </button>
      </form>
      <h3>Live sessions ({conns.length})</h3>
      <table data-testid="conn-table">
        <thead>
          <tr>
            <th scope="col">Peer</th>
            <th scope="col">Address</th>
            <th scope="col">Direction</th>
            <th scope="col">State</th>
          </tr>
        </thead>
        <tbody>
          {conns.map((c, i) => (
            <tr key={i} data-state={c.state}>
              <td>
                <code>{c.peer ? shortPeer(c.peer) : '…'}</code>
              </td>
              <td>{c.addr}</td>
              <td>{c.dir}</td>
              <td>
                {c.state}
                {c.error ? ` (${c.error})` : ''}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {conns.length === 0 && <p>Offline: no peers connected. Edits are stored locally and sync when a peer is reachable.</p>}
      <h3>Recent network events</h3>
      <ol class="eventlog" data-testid="event-log">
        {[...props.log].reverse().map((e, i) => (
          <li key={i}>
            <time>{new Date(e.at).toLocaleTimeString()}</time> {describeEvent(e)}
          </li>
        ))}
      </ol>
    </div>
  );
}

export function describeEvent(e: MeshEvent): string {
  switch (e.type) {
    case 'peer':
      return `${shortPeer(e.peer)} ${e.state} (${e.addr})${e.error ? `: ${e.error}` : ''}`;
    case 'synced':
      return `synced workspace ${e.ws.slice(0, 8)} with ${shortPeer(e.peer)}`;
    case 'rejected':
      return `rejected an op from ${shortPeer(e.peer)} in ${e.ws.slice(0, 8)}: ${e.error}`;
    case 'op':
      return `op ${e.kind}`;
  }
}

const ADDRS_KEY = 'meshcore-demo:addrs';
export function savedAddrs(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(ADDRS_KEY) ?? '[]') as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && /^wss?:\/\//.test(x)).slice(0, 8) : [];
  } catch {
    return [];
  }
}
function rememberAddr(a: string): void {
  const l = [a, ...savedAddrs().filter((x) => x !== a)].slice(0, 8);
  localStorage.setItem(ADDRS_KEY, JSON.stringify(l));
}

export function Activity(): preact.JSX.Element {
  const ctx = useWs();
  let entries = parseHistory(asJson(ctx.node.history(ctx.ws, 200)));
  const titleOf = (coll: string, id: string): string | null => {
    const r = ctx.node.get(ctx.ws, coll, id);
    if (r === null) return null;
    const f = r.fields as Record<string, unknown>;
    const t = f['title'] ?? f['name'];
    if (typeof t === 'string') return t.slice(0, 80);
    if (coll === COLL.comments || coll === COLL.attachments) {
      const task = typeof f['task'] === 'string' ? ctx.node.get(ctx.ws, COLL.tasks, f['task']) : null;
      if (task) return `on ${parseTask('', asJson(task.fields)).title}`;
    }
    return null;
  };
  // Collapse runs of keystrokes by the same author on the same field into one line.
  const collapsed: (typeof entries[number] & { n: number })[] = [];
  for (const e of entries) {
    const prev = collapsed[collapsed.length - 1];
    if (prev && prev.kind === e.kind && prev.author === e.author && prev.coll === e.coll && prev.id === e.id && e.kind.startsWith('text.')) prev.n++;
    else collapsed.push({ ...e, n: 1 });
  }
  entries = collapsed;
  return (
    <div class="activity">
      <h2>Activity</h2>
      <p class="hint">The signed operation log of this workspace (newest first), from every peer.</p>
      <ol data-testid="activity">
        {collapsed.map((e) => (
          <li key={e.op}>
            <time>{fmtTime(opTimeMs(e.ts))}</time> <strong>{ctx.nameOf(e.author)}</strong> {describeHistory(e, titleOf)}
            {e.n > 1 ? ` (${e.n} edits)` : ''}
          </li>
        ))}
      </ol>
    </div>
  );
}

export function SearchView(): preact.JSX.Element {
  const ctx = useWs();
  const docs: SearchDoc[] = [
    ...listTasks(ctx).map((t) => ({ kind: 'task' as const, id: t.id, title: t.title, body: ctx.node.text(ctx.ws, COLL.tasks, t.id, TEXT.taskDescription).text ?? '' })),
    ...listPages(ctx).map((p) => ({ kind: 'page' as const, id: p.id, title: p.title, body: ctx.node.text(ctx.ws, COLL.pages, p.id, TEXT.pageBody).text ?? '' })),
  ];
  const hits = search(docs, ctx.route.q);
  return (
    <div class="search">
      <h2>
        Search results for “{ctx.route.q}” ({hits.length})
      </h2>
      <ul data-testid="search-results">
        {hits.map((h) => {
          const task = h.kind === 'task' ? listTasks(ctx).find((t) => t.id === h.id) : undefined;
          return (
            <li key={`${h.kind}:${h.id}`}>
              <span class="badge">{h.kind}</span>{' '}
              <button
                type="button"
                class="linkish"
                onClick={() => (h.kind === 'task' ? ctx.nav({ view: 'board', project: task?.project ?? null, task: h.id }) : ctx.nav({ view: 'pages', page: h.id }))}
              >
                {h.title}
              </button>
              {h.snippet && <p class="hint">{h.snippet}</p>}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
