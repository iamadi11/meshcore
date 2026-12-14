/**
 * Binds a plain textarea to a MeshCore RGA text field.
 *
 * Invariant: `#base` is the last text the editor and the SDK agreed on. Every sync (after
 * local input or a remote op) does a three-way rebase: local edit = diff(base, editor),
 * remote edit = diff(base, sdk); the local edit is replayed onto the SDK text as minimal
 * text_delete / text_insert calls, then the editor is updated to the merged text with the
 * caret transformed through the change. Syncs are serialised so positions never race.
 *
 * Pure module (no DOM types): the editor and backend are small interfaces, so the
 * controller is unit-tested under node:test with fakes.
 */
import { cpToUtf16, rebaseOps, transformCaret, utf16ToCp, type TextOp } from './textdiff.ts';

export interface EditorLike {
  value: string;
  selectionStart: number | null;
  selectionEnd: number | null;
  setSelectionRange(start: number, end: number): void;
}

export interface TextBackend {
  /** Current SDK text ('' when the field has no text yet). */
  read(): string;
  apply(op: TextOp): Promise<void>;
}

export class CollabText {
  readonly #el: EditorLike;
  readonly #backend: TextBackend;
  #base: string;
  #queue: Promise<void> = Promise.resolve();
  #composing = false;
  #pending = 0;
  #disposed = false;
  #inflight = 0;
  onError: (e: unknown) => void = () => {};
  /** True while edits are queued or being written to the SDK (and its store). */
  onBusyChange: (busy: boolean) => void = () => {};

  constructor(el: EditorLike, backend: TextBackend) {
    this.#el = el;
    this.#backend = backend;
    this.#base = backend.read();
    el.value = this.#base;
  }

  /** Call on every `input` event of the editor. */
  input(): void {
    if (!this.#composing) this.#schedule();
  }
  /** IME composition: do not sync half-composed text. */
  compositionStart(): void {
    this.#composing = true;
  }
  compositionEnd(): void {
    this.#composing = false;
    this.#schedule();
  }
  /** Call when the SDK reports an op that may have changed this field. */
  remoteChanged(): void {
    if (!this.#composing) this.#schedule();
  }
  dispose(): void {
    this.#disposed = true;
  }
  get busy(): boolean {
    return this.#inflight > 0;
  }
  /** Resolves once all scheduled syncs are done (tests, e2e). */
  idle(): Promise<void> {
    return this.#queue;
  }

  #schedule(): void {
    // Coalesce: one queued sync picks up everything that happened before it runs.
    if (this.#pending > 0) return;
    this.#pending++;
    if (this.#inflight++ === 0) this.onBusyChange(true);
    this.#queue = this.#queue.then(async () => {
      this.#pending--;
      try {
        if (!this.#disposed) await this.#sync();
      } catch (e) {
        // Refused (e.g. not_authorized): fall back to the SDK's truth.
        const truth = this.#backend.read();
        this.#setEditor(truth);
        this.#base = truth;
        this.onError(e);
      } finally {
        if (--this.#inflight === 0) this.onBusyChange(false);
      }
    });
  }

  async #sync(): Promise<void> {
    const local = this.#el.value;
    const remote = this.#backend.read();
    if (local === this.#base && remote === this.#base) return;
    for (const op of rebaseOps(this.#base, local, remote)) await this.#backend.apply(op);
    const merged = this.#backend.read();
    if (this.#el.value === local) {
      this.#setEditor(merged);
      this.#base = merged;
    } else {
      // The user kept typing while we were applying: `local` is now the common ancestor of the
      // editor and of the SDK text (which contains it); rebase the newer keystrokes next.
      this.#base = local;
      this.#schedule();
    }
  }

  #setEditor(text: string): void {
    const el = this.#el;
    const old = el.value;
    if (old === text) return;
    const s = utf16ToCp(old, el.selectionStart ?? 0);
    const e = utf16ToCp(old, el.selectionEnd ?? 0);
    el.value = text;
    const ns = cpToUtf16(text, transformCaret(old, text, s));
    const ne = cpToUtf16(text, transformCaret(old, text, e));
    el.setSelectionRange(ns, Math.max(ns, ne));
  }
}
