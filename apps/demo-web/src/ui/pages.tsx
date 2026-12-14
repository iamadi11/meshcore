import { useState } from 'preact/hooks';
import { asJson } from '../mesh.ts';
import { buildPageTree, COLL, descendants, newId, parsePage, TEXT, type Page, type PageNode } from '../model.ts';
import { CollabEditor, CommitInput, GuardedButton, useWs, type WsCtx } from './common.tsx';

const READER_REASON = 'Read-only: your role cannot change this workspace.';

export function listPages(ctx: WsCtx): Page[] {
  return ctx.node.list(ctx.ws, COLL.pages).map((r) => {
    const o = r as { id: string; fields: unknown };
    return parsePage(o.id, asJson(o.fields));
  });
}

async function createPage(ctx: WsCtx, parent: string | null): Promise<void> {
  const id = newId();
  const siblings = listPages(ctx).filter((p) => p.parent === parent);
  const order = siblings.reduce((m, p) => Math.max(m, p.order + 1), 0);
  const fields: Record<string, string | number> = { title: 'Untitled page', order, created_at: Date.now() };
  if (parent !== null) fields['parent'] = parent;
  if (await ctx.act('Creating page', () => ctx.node.put(ctx.ws, COLL.pages, id, fields), 'Page created')) ctx.nav({ page: id });
}

function Tree(props: { nodes: PageNode[]; level: number }): preact.JSX.Element {
  const ctx = useWs();
  return (
    <ul class={props.level === 0 ? 'pagetree' : undefined}>
      {props.nodes.map((n) => (
        <li key={n.page.id}>
          <button
            type="button"
            class="linkish"
            aria-current={ctx.route.page === n.page.id ? 'page' : undefined}
            data-testid="page-link"
            onClick={() => ctx.nav({ page: n.page.id })}
          >
            {n.page.title}
          </button>
          {n.children.length > 0 && <Tree nodes={n.children} level={props.level + 1} />}
        </li>
      ))}
    </ul>
  );
}

function breadcrumbs(pages: Page[], id: string): Page[] {
  const byId = new Map(pages.map((p) => [p.id, p]));
  const out: Page[] = [];
  const seen = new Set<string>();
  let cur = byId.get(id);
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    out.unshift(cur);
    cur = cur.parent !== null ? byId.get(cur.parent) : undefined;
  }
  return out;
}

export function Pages(): preact.JSX.Element {
  const ctx = useWs();
  const pages = listPages(ctx);
  const tree = buildPageTree(pages);
  const page = pages.find((p) => p.id === ctx.route.page);
  const [confirm, setConfirm] = useState(false);

  return (
    <div class="pages">
      <nav aria-label="Page tree" class="pagenav">
        <GuardedButton allowed={ctx.canWrite} reason={READER_REASON} onClick={() => void createPage(ctx, null)} testid="page-new">
          New page
        </GuardedButton>
        {tree.length === 0 ? <p class="hint">No pages yet.</p> : <Tree nodes={tree} level={0} />}
      </nav>
      <article class="pageview" aria-labelledby="page-title-h">
        {!page ? (
          <p class="hint" id="page-title-h">
            Select a page or create one.
          </p>
        ) : (
          <>
            <nav aria-label="Breadcrumb" class="crumbs">
              <ol>
                {breadcrumbs(pages, page.id).map((p) => (
                  <li key={p.id}>
                    <button type="button" class="linkish" onClick={() => ctx.nav({ page: p.id })}>
                      {p.title}
                    </button>
                  </li>
                ))}
              </ol>
            </nav>
            <h2 id="page-title-h">{page.title}</h2>
            <CommitInput
              key={page.id}
              label="Page title"
              value={page.title}
              readOnly={!ctx.canWrite}
              testid="page-title"
              onCommit={(v) => void ctx.act('Renaming page', () => ctx.node.put(ctx.ws, COLL.pages, page.id, { title: v }), 'Page renamed')}
            />
            <CollabEditor coll={COLL.pages} id={page.id} field={TEXT.pageBody} label="Page body" rows={16} testid="page-body" />
            <div class="row">
              <GuardedButton allowed={ctx.canWrite} reason={READER_REASON} onClick={() => void createPage(ctx, page.id)} testid="page-new-child">
                Add child page
              </GuardedButton>
              {!confirm ? (
                <GuardedButton allowed={ctx.canWrite} reason={READER_REASON} class="danger-btn" onClick={() => setConfirm(true)}>
                  Delete page
                </GuardedButton>
              ) : (
                <>
                  <span>Delete “{page.title}” and its {descendants(tree, page.id).length - 1} child page(s)?</span>
                  <button
                    type="button"
                    class="danger-btn"
                    onClick={async () => {
                      const ids = descendants(tree, page.id);
                      await ctx.act('Deleting page', async () => {
                        for (const id of ids.reverse()) await ctx.node.delete(ctx.ws, COLL.pages, id);
                      }, 'Page deleted');
                      setConfirm(false);
                      ctx.nav({ page: null });
                    }}
                  >
                    Yes, delete
                  </button>
                  <button type="button" onClick={() => setConfirm(false)}>
                    Cancel
                  </button>
                </>
              )}
            </div>
          </>
        )}
      </article>
    </div>
  );
}
