import { createContext, type ComponentChildren } from 'preact';
import { useContext, useEffect, useId, useRef, useState } from 'preact/hooks';
import { CollabText } from '../collab.ts';
import { applyTextOp, readText, type MeshNode } from '../mesh.ts';
import type { Role } from '../model.ts';

export type View = 'board' | 'list' | 'pages' | 'search' | 'activity' | 'members' | 'connections';
export const VIEWS: { id: View; label: string }[] = [
  { id: 'board', label: 'Board' },
  { id: 'list', label: 'Tasks' },
  { id: 'pages', label: 'Pages' },
  { id: 'activity', label: 'Activity' },
  { id: 'members', label: 'Members' },
  { id: 'connections', label: 'Connections' },
];

export interface Route {
  ws: string | null;
  view: View;
  project: string | null;
  task: string | null;
  page: string | null;
  q: string;
}

export interface AppCtx {
  node: MeshNode;
  route: Route;
  /** Bumped on every SDK event; consumers re-read SDK state synchronously. */
  version: number;
  nav(patch: Partial<Route>): void;
  /** Run a mutation; errors (e.g. not_authorized) go to the alert banner. */
  act(label: string, fn: () => Promise<unknown>, success?: string): Promise<boolean>;
  reportError(e: unknown, label: string): void;
  announce(msg: string): void;
  nameOf(peer: string): string;
}

export interface WsCtx extends AppCtx {
  ws: string;
  role: Role;
  canWrite: boolean;
  synced: boolean;
}

export const Ctx = createContext<WsCtx | null>(null);
export const AppContext = createContext<AppCtx | null>(null);

export function useApp(): AppCtx {
  const c = useContext(AppContext);
  if (!c) throw new Error('AppContext missing');
  return c;
}
export function useWs(): WsCtx {
  const c = useContext(Ctx);
  if (!c) throw new Error('workspace context missing');
  return c;
}

/**
 * A button for an action the local role may not be allowed to perform. When not allowed it
 * is marked aria-disabled (still focusable and discoverable, with the reason as its
 * description); activating it anyway sends the request to the SDK, which refuses it with
 * not_authorized — the UI never pretends to be the enforcement point.
 */
export function GuardedButton(props: {
  allowed: boolean;
  reason?: string;
  onClick: () => void;
  children: ComponentChildren;
  label?: string;
  class?: string;
  testid?: string;
  type?: 'button' | 'submit';
}): preact.JSX.Element {
  const id = useId();
  return (
    <>
      <button
        type={props.type ?? 'button'}
        class={`${props.class ?? ''}${props.allowed ? '' : ' is-disabled'}`}
        aria-disabled={props.allowed ? undefined : 'true'}
        aria-label={props.label}
        aria-describedby={props.allowed ? undefined : id}
        data-testid={props.testid}
        onClick={(e) => {
          if (props.type === 'submit') e.preventDefault();
          props.onClick();
        }}
      >
        {props.children}
      </button>
      {!props.allowed && (
        <span id={id} class="sr-only">
          {props.reason ?? 'Your role does not allow this action.'}
        </span>
      )}
    </>
  );
}

export function CopyButton(props: { text: string; label: string; testid?: string }): preact.JSX.Element {
  const [done, setDone] = useState(false);
  const app = useApp();
  return (
    <button
      type="button"
      class="small"
      data-testid={props.testid}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(props.text);
          setDone(true);
          app.announce(`${props.label} copied to the clipboard`);
          setTimeout(() => setDone(false), 1500);
        } catch {
          app.announce('Copy failed: select the text and copy it manually');
        }
      }}
    >
      {done ? 'Copied' : `Copy ${props.label}`}
    </button>
  );
}

/** Editors with edits not yet written to the local store (guards against closing the tab mid-write). */
const busyEditors = new Set<object>();
if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', (e) => {
    if (busyEditors.size > 0) e.preventDefault();
  });
}

/** Collaborative textarea bound to an RGA text field (see src/collab.ts). */
export function CollabEditor(props: {
  coll: string;
  id: string;
  field: string;
  label: string;
  rows?: number;
  testid?: string;
}): preact.JSX.Element {
  const ctx = useWs();
  const ctxRef = useRef(ctx);
  ctxRef.current = ctx;
  const ref = useRef<HTMLTextAreaElement>(null);
  const ctrl = useRef<CollabText | null>(null);
  const inputId = useId();
  const noteId = useId();
  const [busy, setBusy] = useState(false);
  const { node, ws } = ctx;
  const { coll, id, field, label } = props;

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const c = new CollabText(el, {
      read: () => readText(node, ws, coll, id, field),
      apply: async (op) => {
        await applyTextOp(node, ws, coll, id, field, op);
      },
    });
    c.onError = (e) => ctxRef.current.reportError(e, `Editing ${label}`);
    const token = {};
    c.onBusyChange = (b) => {
      el.dataset['sync'] = b ? 'pending' : 'idle';
      if (b) busyEditors.add(token);
      else busyEditors.delete(token);
      setBusy(b);
    };
    el.dataset['sync'] = 'idle';
    ctrl.current = c;
    const off = node.on((ev) => {
      if ((ev.type === 'op' && ev.ws === ws && !ev.local) || (ev.type === 'synced' && ev.ws === ws)) c.remoteChanged();
    });
    return () => {
      off();
      c.dispose();
      busyEditors.delete(token);
      ctrl.current = null;
    };
  }, [node, ws, coll, id, field, label]);

  return (
    <div class="editor">
      <label for={inputId}>{label}</label>
      <textarea
        ref={ref}
        id={inputId}
        rows={props.rows ?? 8}
        readOnly={!ctx.canWrite}
        aria-describedby={noteId}
        data-testid={props.testid}
        spellcheck={true}
        onInput={() => ctrl.current?.input()}
        onCompositionStart={() => ctrl.current?.compositionStart()}
        onCompositionEnd={() => ctrl.current?.compositionEnd()}
      />
      <p id={noteId} class="hint">
        {ctx.canWrite
          ? `${busy ? 'Saving…' : 'Saved locally.'} Collaborative: edits merge character by character with other peers, also offline.`
          : `Read-only: your role is “${ctx.role}”.`}
      </p>
    </div>
  );
}

/** Text input that commits on Enter / blur (LWW record field). */
export function CommitInput(props: {
  value: string;
  label: string;
  onCommit: (v: string) => void;
  readOnly?: boolean;
  testid?: string;
  maxLength?: number;
}): preact.JSX.Element {
  const [draft, setDraft] = useState<string | null>(null);
  const id = useId();
  const commit = (): void => {
    if (draft !== null && draft.trim() !== '' && draft !== props.value) props.onCommit(draft.trim());
    setDraft(null);
  };
  return (
    <div class="field">
      <label for={id}>{props.label}</label>
      <input
        id={id}
        value={draft ?? props.value}
        readOnly={props.readOnly}
        maxLength={props.maxLength ?? 200}
        data-testid={props.testid}
        onInput={(e) => setDraft(e.currentTarget.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') commit();
          if (e.key === 'Escape') setDraft(null);
        }}
      />
    </div>
  );
}

export function fmtTime(ms: number): string {
  if (!ms) return '';
  return new Date(ms).toLocaleString();
}
