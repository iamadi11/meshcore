import { useId, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { asJson, errorCode } from '../mesh.ts';
import {
  COLL,
  columnTasks,
  formatSize,
  moveSideways,
  moveWithinColumn,
  newId,
  normaliseProjectKey,
  orderAtEnd,
  parseAttachment,
  parseComment,
  parseProject,
  parseTask,
  PRIORITIES,
  STATUS_LABEL,
  STATUSES,
  TEXT,
  type Attachment,
  type Project,
  type Status,
  type Task,
} from '../model.ts';
import { CollabEditor, CommitInput, fmtTime, GuardedButton, useWs, type WsCtx } from './common.tsx';

const READER_REASON = 'Read-only: your role cannot change this workspace.';

export function listProjects(ctx: WsCtx): Project[] {
  return ctx.node
    .list(ctx.ws, COLL.projects)
    .map((r) => {
      const o = r as { id: string; fields: unknown };
      return parseProject(o.id, asJson(o.fields));
    })
    .sort((a, b) => a.created_at - b.created_at || a.name.localeCompare(b.name));
}

export function listTasks(ctx: WsCtx): Task[] {
  return ctx.node.list(ctx.ws, COLL.tasks).map((r) => {
    const o = r as { id: string; fields: unknown };
    return parseTask(o.id, asJson(o.fields));
  });
}

function memberPeers(ctx: WsCtx): string[] {
  try {
    return Object.keys(ctx.node.members(ctx.ws));
  } catch {
    return [];
  }
}

/** Project picker + creation form; returns the selected project (if any). */
export function ProjectBar(): preact.JSX.Element {
  const ctx = useWs();
  const projects = listProjects(ctx);
  const selected = projects.find((p) => p.id === ctx.route.project) ?? projects[0];
  const [open, setOpen] = useState(projects.length === 0);
  const [name, setName] = useState('');
  const [key, setKey] = useState('');
  const [desc, setDesc] = useState('');
  const selId = useId();
  const nameId = useId();
  const keyId = useId();
  const descId = useId();

  const create = async (): Promise<void> => {
    if (name.trim() === '') {
      ctx.announce('Enter a project name');
      return;
    }
    const id = newId();
    const k = normaliseProjectKey(key, name);
    const ok = await ctx.act(
      'Creating project',
      () => ctx.node.put(ctx.ws, COLL.projects, id, { name: name.trim(), key: k, description: desc.trim(), created_at: Date.now() }),
      `Project ${name.trim()} created`,
    );
    if (ok) {
      setName('');
      setKey('');
      setDesc('');
      setOpen(false);
      ctx.nav({ project: id });
    }
  };

  return (
    <div class="projectbar">
      {projects.length > 0 && (
        <div class="field inline">
          <label for={selId}>Project</label>
          <select id={selId} data-testid="project-select" value={selected?.id} onChange={(e) => ctx.nav({ project: e.currentTarget.value, task: null })}>
            {projects.map((p) => (
              <option value={p.id} key={p.id}>
                {p.key} · {p.name}
              </option>
            ))}
          </select>
        </div>
      )}
      <button type="button" class="small" aria-expanded={open} onClick={() => setOpen(!open)} data-testid="new-project-toggle">
        New project
      </button>
      {open && (
        <form
          class="card form-grid"
          aria-label="Create project"
          onSubmit={(e) => {
            e.preventDefault();
            void create();
          }}
        >
          <div class="field">
            <label for={nameId}>Project name</label>
            <input id={nameId} value={name} maxLength={120} required data-testid="project-name" onInput={(e) => setName(e.currentTarget.value)} />
          </div>
          <div class="field">
            <label for={keyId}>Key (optional)</label>
            <input id={keyId} value={key} maxLength={10} placeholder={normaliseProjectKey('', name || 'Project')} onInput={(e) => setKey(e.currentTarget.value)} />
          </div>
          <div class="field wide">
            <label for={descId}>Description</label>
            <input id={descId} value={desc} maxLength={500} onInput={(e) => setDesc(e.currentTarget.value)} />
          </div>
          <GuardedButton type="submit" allowed={ctx.canWrite} reason={READER_REASON} onClick={() => void create()} testid="project-create">
            Create project
          </GuardedButton>
        </form>
      )}
      {selected?.description && <p class="hint">{selected.description}</p>}
    </div>
  );
}

function NewTaskForm(props: { project: Project }): preact.JSX.Element {
  const ctx = useWs();
  const [title, setTitle] = useState('');
  const id = useId();
  const create = async (): Promise<void> => {
    if (title.trim() === '') {
      ctx.announce('Enter a task title');
      return;
    }
    const text = title.trim();
    setTitle(''); // clear now: text typed while the save runs must not be wiped afterwards
    const tasks = listTasks(ctx).filter((t) => t.project === props.project.id);
    const fields = {
      project: props.project.id,
      title: text,
      status: 'todo',
      priority: 'medium',
      order: orderAtEnd(tasks, 'todo'),
      created_at: Date.now(),
      assignee: '',
    };
    const ok = await ctx.act('Creating task', () => ctx.node.put(ctx.ws, COLL.tasks, newId(), fields), `Task “${text}” created`);
    if (!ok) setTitle((cur) => (cur === '' ? text : cur));
  };
  return (
    <form
      class="newtask"
      aria-label="Create task"
      onSubmit={(e) => {
        e.preventDefault();
        void create();
      }}
    >
      <label for={id}>New task in {props.project.key}</label>
      <input id={id} value={title} maxLength={200} data-testid="task-title-new" onInput={(e) => setTitle(e.currentTarget.value)} />
      <GuardedButton type="submit" allowed={ctx.canWrite} reason={READER_REASON} onClick={() => void create()} testid="task-create">
        Add task
      </GuardedButton>
    </form>
  );
}

async function moveTask(ctx: WsCtx, all: Task[], task: Task, status: Status): Promise<void> {
  if (task.status === status) return;
  await ctx.act(
    `Moving “${task.title}”`,
    () => ctx.node.put(ctx.ws, COLL.tasks, task.id, { status, order: orderAtEnd(all, status) }),
    `Moved “${task.title}” to ${STATUS_LABEL[status]}`,
  );
}

function TaskCard(props: { task: Task; all: Task[]; project: Project }): preact.JSX.Element {
  const ctx = useWs();
  const { task, all } = props;
  const left = moveSideways(all, task, -1);
  const right = moveSideways(all, task, 1);
  const up = moveWithinColumn(all, task, -1);
  const down = moveWithinColumn(all, task, 1);
  const sideways = (dir: -1 | 1): void => {
    const m = dir === -1 ? left : right;
    if (!m) return;
    void ctx.act(`Moving “${task.title}”`, () => ctx.node.put(ctx.ws, COLL.tasks, task.id, m), `Moved “${task.title}” to ${STATUS_LABEL[m.status]}`);
  };
  const vertical = (ups: { id: string; order: number }[], what: string): void => {
    void ctx.act(`Reordering “${task.title}”`, async () => {
      for (const u of ups) await ctx.node.put(ctx.ws, COLL.tasks, u.id, { order: u.order });
    }, `Moved “${task.title}” ${what}`);
  };
  return (
    <li
      class={`taskcard prio-${task.priority}`}
      draggable={ctx.canWrite}
      data-testid="task-card"
      data-task-id={task.id}
      data-title={task.title}
      onDragStart={(e) => {
        e.dataTransfer?.setData('text/plain', task.id);
        if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
      }}
    >
      <button type="button" class="linkish cardtitle" onClick={() => ctx.nav({ task: task.id })} aria-label={`Open task ${task.title}`}>
        {task.title}
      </button>
      <div class="meta">
        <span class="key">{`${props.project.key}-${task.id.slice(0, 4).toUpperCase()}`}</span>
        <span class={`badge prio-${task.priority}`}>{task.priority}</span>
        {task.assignee && <span class="assignee">@{ctx.nameOf(task.assignee)}</span>}
      </div>
      <div class="movers" role="group" aria-label={`Move ${task.title}`}>
        <GuardedButton class="small" allowed={ctx.canWrite && left !== null} reason={left ? READER_REASON : 'Already in the first column'} label={left ? `Move ${task.title} to ${STATUS_LABEL[left.status]}` : `Move ${task.title} left`} onClick={() => sideways(-1)} testid="move-left">
          ←
        </GuardedButton>
        <GuardedButton class="small" allowed={ctx.canWrite && up.length > 0} reason={up.length ? READER_REASON : 'Already at the top'} label={`Move ${task.title} up`} onClick={() => up.length && vertical(up, 'up')} testid="move-up">
          ↑
        </GuardedButton>
        <GuardedButton class="small" allowed={ctx.canWrite && down.length > 0} reason={down.length ? READER_REASON : 'Already at the bottom'} label={`Move ${task.title} down`} onClick={() => down.length && vertical(down, 'down')} testid="move-down">
          ↓
        </GuardedButton>
        <GuardedButton class="small" allowed={ctx.canWrite && right !== null} reason={right ? READER_REASON : 'Already in the last column'} label={right ? `Move ${task.title} to ${STATUS_LABEL[right.status]}` : `Move ${task.title} right`} onClick={() => sideways(1)} testid="move-right">
          →
        </GuardedButton>
      </div>
    </li>
  );
}

export function Board(): preact.JSX.Element {
  const ctx = useWs();
  const projects = listProjects(ctx);
  const project = projects.find((p) => p.id === ctx.route.project) ?? projects[0];
  const [over, setOver] = useState<Status | null>(null);
  if (!project) return <ProjectBar />;
  const tasks = listTasks(ctx).filter((t) => t.project === project.id);
  return (
    <>
      <ProjectBar />
      <NewTaskForm project={project} />
      <div class="board" data-testid="board">
        {STATUSES.map((s) => {
          const col = columnTasks(tasks, s);
          return (
            <section
              key={s}
              class={`column${over === s ? ' dragover' : ''}`}
              aria-labelledby={`col-${s}`}
              data-testid={`column-${s}`}
              onDragOver={(e) => {
                if (!ctx.canWrite) return;
                e.preventDefault();
                setOver(s);
              }}
              onDragLeave={() => setOver(null)}
              onDrop={(e) => {
                e.preventDefault();
                setOver(null);
                const id = e.dataTransfer?.getData('text/plain');
                const t = tasks.find((x) => x.id === id);
                if (t) void moveTask(ctx, tasks, t, s);
              }}
            >
              <h3 id={`col-${s}`}>
                {STATUS_LABEL[s]} <span class="count">{col.length}</span>
              </h3>
              <ul>
                {col.map((t) => (
                  <TaskCard key={t.id} task={t} all={tasks} project={project} />
                ))}
              </ul>
            </section>
          );
        })}
      </div>
    </>
  );
}

export function TaskList(): preact.JSX.Element {
  const ctx = useWs();
  const projects = listProjects(ctx);
  const project = projects.find((p) => p.id === ctx.route.project) ?? projects[0];
  if (!project) return <ProjectBar />;
  const tasks = listTasks(ctx)
    .filter((t) => t.project === project.id)
    .sort((a, b) => STATUSES.indexOf(a.status) - STATUSES.indexOf(b.status) || a.order - b.order);
  return (
    <>
      <ProjectBar />
      <NewTaskForm project={project} />
      <table class="tasktable" data-testid="task-table">
        <caption class="sr-only">Tasks of {project.name}</caption>
        <thead>
          <tr>
            <th scope="col">Key</th>
            <th scope="col">Title</th>
            <th scope="col">Status</th>
            <th scope="col">Priority</th>
            <th scope="col">Assignee</th>
            <th scope="col">Created</th>
          </tr>
        </thead>
        <tbody>
          {tasks.map((t) => (
            <tr key={t.id}>
              <td class="key">{`${project.key}-${t.id.slice(0, 4).toUpperCase()}`}</td>
              <td>
                <button type="button" class="linkish" onClick={() => ctx.nav({ task: t.id })}>
                  {t.title}
                </button>
              </td>
              <td>
                <select
                  aria-label={`Status of ${t.title}`}
                  value={t.status}
                  disabled={!ctx.canWrite}
                  onChange={(e) => void moveTask(ctx, tasks, t, e.currentTarget.value as Status)}
                >
                  {STATUSES.map((s) => (
                    <option key={s} value={s}>
                      {STATUS_LABEL[s]}
                    </option>
                  ))}
                </select>
              </td>
              <td>
                <span class={`badge prio-${t.priority}`}>{t.priority}</span>
              </td>
              <td>{t.assignee ? ctx.nameOf(t.assignee) : '—'}</td>
              <td>{fmtTime(t.created_at)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {tasks.length === 0 && <p class="hint">No tasks yet.</p>}
    </>
  );
}

/** Side panel with the task's fields, collaborative description, attachments and comments. */
export function TaskDetail(props: { id: string }): preact.JSX.Element {
  const ctx = useWs();
  const headRef = useRef<HTMLHeadingElement>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  // Move focus to the panel heading when a task opens (synchronously after render, and never
  // stealing focus the user already placed inside the panel).
  useLayoutEffect(() => {
    const h = headRef.current;
    if (h && !h.closest('aside')?.contains(document.activeElement)) h.focus();
  }, [props.id]);
  const raw = ctx.node.get(ctx.ws, COLL.tasks, props.id);
  const close = (): void => ctx.nav({ task: null });
  if (raw === null) {
    return (
      <aside class="detail" aria-label="Task">
        <p>This task no longer exists (deleted, or not synced yet).</p>
        <button type="button" onClick={close}>
          Close
        </button>
      </aside>
    );
  }
  const task = parseTask(props.id, asJson(raw.fields));
  const project = listProjects(ctx).find((p) => p.id === task.project);
  const put = (label: string, fields: Record<string, string | number>): void => {
    void ctx.act(label, () => ctx.node.put(ctx.ws, COLL.tasks, task.id, fields), `${label}: saved`);
  };
  const peers = memberPeers(ctx);
  return (
    <aside
      class="detail"
      aria-labelledby="task-detail-title"
      data-testid="task-detail"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && (e.target as HTMLElement).tagName !== 'TEXTAREA') close();
      }}
    >
      <div class="detail-head">
        <h2 id="task-detail-title" tabIndex={-1} ref={headRef}>
          <span class="key">{project ? `${project.key}-${task.id.slice(0, 4).toUpperCase()}` : ''}</span> {task.title}
        </h2>
        <button type="button" class="small" onClick={close} aria-label="Close task details">
          Close
        </button>
      </div>
      <CommitInput key={task.id} label="Title" value={task.title} readOnly={!ctx.canWrite} testid="task-title" onCommit={(v) => put('Renaming task', { title: v })} />
      <div class="form-grid">
        <div class="field">
          <label for="task-status">Status</label>
          <select id="task-status" value={task.status} disabled={!ctx.canWrite} data-testid="task-status" onChange={(e) => put('Changing status', { status: e.currentTarget.value })}>
            {STATUSES.map((s) => (
              <option key={s} value={s}>
                {STATUS_LABEL[s]}
              </option>
            ))}
          </select>
        </div>
        <div class="field">
          <label for="task-priority">Priority</label>
          <select id="task-priority" value={task.priority} disabled={!ctx.canWrite} onChange={(e) => put('Changing priority', { priority: e.currentTarget.value })}>
            {PRIORITIES.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </select>
        </div>
        <div class="field">
          <label for="task-assignee">Assignee</label>
          <select id="task-assignee" value={task.assignee ?? ''} disabled={!ctx.canWrite} onChange={(e) => put('Changing assignee', { assignee: e.currentTarget.value })}>
            <option value="">Unassigned</option>
            {peers.map((p) => (
              <option key={p} value={p}>
                {ctx.nameOf(p)}
              </option>
            ))}
          </select>
        </div>
      </div>
      <CollabEditor coll={COLL.tasks} id={task.id} field={TEXT.taskDescription} label="Description" testid="task-description" />
      <Attachments task={task} />
      <Comments task={task} />
      <div class="danger">
        {!confirmDelete ? (
          <GuardedButton allowed={ctx.canWrite} reason={READER_REASON} onClick={() => setConfirmDelete(true)} class="danger-btn">
            Delete task
          </GuardedButton>
        ) : (
          <>
            <span>Delete “{task.title}” for everyone?</span>
            <button
              type="button"
              class="danger-btn"
              data-testid="confirm-delete"
              onClick={async () => {
                if (await ctx.act('Deleting task', () => ctx.node.delete(ctx.ws, COLL.tasks, task.id), `Task “${task.title}” deleted`)) close();
                setConfirmDelete(false);
              }}
            >
              Yes, delete
            </button>
            <button type="button" onClick={() => setConfirmDelete(false)}>
              Cancel
            </button>
          </>
        )}
      </div>
    </aside>
  );
}

function Comments(props: { task: Task }): preact.JSX.Element {
  const ctx = useWs();
  const [body, setBody] = useState('');
  const id = useId();
  const comments = ctx.node
    .list(ctx.ws, COLL.comments)
    .map((r) => {
      const o = r as { id: string; fields: unknown };
      return parseComment(o.id, asJson(o.fields));
    })
    .filter((c) => c.task === props.task.id)
    .sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : 1));
  const add = async (): Promise<void> => {
    const text = body.trim();
    if (text === '') return;
    setBody('');
    const ok = await ctx.act(
      'Adding comment',
      () => ctx.node.put(ctx.ws, COLL.comments, newId(), { task: props.task.id, author: ctx.node.peerIdHex, created_at: Date.now(), body: text }),
      'Comment added',
    );
    if (!ok) setBody((cur) => (cur === '' ? text : cur));
  };
  return (
    <section aria-labelledby="comments-h" class="comments">
      <h3 id="comments-h">Comments ({comments.length})</h3>
      <ol data-testid="comments">
        {comments.map((c) => (
          <li key={c.id} class="comment">
            <div class="meta">
              <strong>{ctx.nameOf(c.author)}</strong> · <time>{fmtTime(c.created_at)}</time>
              {c.author === ctx.node.peerIdHex && (
                <GuardedButton class="small linkish" allowed={ctx.canWrite} reason={READER_REASON} label="Delete comment" onClick={() => void ctx.act('Deleting comment', () => ctx.node.delete(ctx.ws, COLL.comments, c.id), 'Comment deleted')}>
                  delete
                </GuardedButton>
              )}
            </div>
            <p class="body">{c.body}</p>
          </li>
        ))}
      </ol>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void add();
        }}
      >
        <label for={id}>Add a comment</label>
        <textarea id={id} rows={2} value={body} maxLength={5000} data-testid="comment-input" onInput={(e) => setBody(e.currentTarget.value)} />
        <GuardedButton type="submit" allowed={ctx.canWrite} reason={READER_REASON} onClick={() => void add()} testid="comment-add">
          Comment
        </GuardedButton>
      </form>
    </section>
  );
}

function Attachments(props: { task: Task }): preact.JSX.Element {
  const ctx = useWs();
  const inputId = useId();
  const [busy, setBusy] = useState<string | null>(null);
  const atts = ctx.node
    .list(ctx.ws, COLL.attachments)
    .map((r) => {
      const o = r as { id: string; fields: unknown };
      return parseAttachment(o.id, asJson(o.fields));
    })
    .filter((a): a is Attachment => a !== null && a.task === props.task.id)
    .sort((a, b) => a.created_at - b.created_at);

  const upload = async (files: FileList | null): Promise<void> => {
    if (!files) return;
    for (const f of Array.from(files)) {
      if (f.size > ctx.node.maxBlobSize) {
        ctx.reportError(new Error(`“${f.name}” is ${formatSize(f.size)}; the maximum blob size is ${formatSize(ctx.node.maxBlobSize)}`), 'Uploading');
        continue;
      }
      setBusy(`Uploading ${f.name}…`);
      await ctx.act(
        `Uploading “${f.name}”`,
        async () => {
          const data = new Uint8Array(await f.arrayBuffer());
          const { hash, size } = await ctx.node.blobPut(ctx.ws, data);
          await ctx.node.put(ctx.ws, COLL.attachments, newId(), {
            task: props.task.id,
            hash,
            size,
            name: f.name.slice(0, 200) || 'file',
            mime: (f.type || 'application/octet-stream').slice(0, 100),
            author: ctx.node.peerIdHex,
            created_at: Date.now(),
          });
        },
        `Attached “${f.name}”`,
      );
    }
    setBusy(null);
  };

  const download = async (a: Attachment): Promise<void> => {
    setBusy(`Downloading ${a.name}…`);
    await ctx.act(`Downloading “${a.name}”`, async () => {
      let data = await ctx.node.blobGet(ctx.ws, a.hash);
      if (data === null) {
        try {
          await ctx.node.blobFetch(ctx.ws, a.hash);
        } catch (e) {
          if (errorCode(e) === 'not_found') {
            throw Object.assign(
              new Error('no connected peer has this file. Blobs are fetched on demand from connected members: connect to a peer that holds it (e.g. the uploader, or a relay that fetched it).'),
              { code: 'not_found' },
            );
          }
          throw e;
        }
        data = await ctx.node.blobGet(ctx.ws, a.hash);
      }
      if (data === null) throw new Error('blob missing after fetch');
      const url = URL.createObjectURL(new Blob([data as Uint8Array<ArrayBuffer>], { type: a.mime }));
      const link = document.createElement('a');
      link.href = url;
      link.download = a.name;
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    }, `Downloaded “${a.name}”`);
    setBusy(null);
  };

  return (
    <section aria-labelledby="att-h" class="attachments">
      <h3 id="att-h">Attachments ({atts.length})</h3>
      <ul data-testid="attachments">
        {atts.map((a) => (
          <li key={a.id} data-hash={a.hash} data-testid="attachment">
            <span class="fname">{a.name}</span> <span class="hint">{formatSize(a.size)}</span>
            <button type="button" class="small" onClick={() => void download(a)} aria-label={`Download ${a.name}`} data-testid="attachment-download">
              Download
            </button>
            <GuardedButton class="small" allowed={ctx.canWrite} reason={READER_REASON} label={`Remove attachment ${a.name}`} onClick={() => void ctx.act('Removing attachment', () => ctx.node.delete(ctx.ws, COLL.attachments, a.id), `Removed “${a.name}”`)}>
              Remove
            </GuardedButton>
          </li>
        ))}
      </ul>
      <label for={inputId}>Attach files (max {formatSize(ctx.node.maxBlobSize)} each)</label>
      <input id={inputId} type="file" multiple disabled={!ctx.canWrite} data-testid="attachment-input" onChange={(e) => {
        const input = e.currentTarget;
        void upload(input.files).then(() => {
          input.value = '';
        });
      }} />
      {busy && (
        <p class="hint" role="status">
          {busy}
        </p>
      )}
    </section>
  );
}
