import { render } from 'preact';
import { acquireTabLock, dbName, openNode } from './mesh.ts';
import { App } from './ui/app.tsx';

async function main(): Promise<void> {
  const root = document.getElementById('app');
  if (!root) return;
  root.textContent = ''; // drop the static loading placeholder
  const db = dbName();
  if (!(await acquireTabLock(db))) {
    render(
      <main class="blocked">
        <h1>MeshCore Teamspace is already open in another tab</h1>
        <p>
          One identity can only run in one tab at a time (two tabs would sign conflicting operations). Close the other tab, or open a separate identity
          with <code>?db=second</code> in the address.
        </p>
      </main>,
      root,
    );
    return;
  }
  try {
    const node = await openNode(db);
    root.removeAttribute('aria-busy');
    render(<App node={node} db={db} />, root);
  } catch (e) {
    render(
      <main class="blocked">
        <h1>Could not start</h1>
        <p role="alert">{e instanceof Error ? e.message : String(e)}</p>
      </main>,
      root,
    );
  }
}

void main();
