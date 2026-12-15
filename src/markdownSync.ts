import { createHash } from 'crypto';

export type MarkdownSyncTarget = {
  readDocument(): string;
  writeDocument(content: string): Promise<unknown>;
  emitUpdate(content: string): void;
  delayMs?: number;
};

/**
 * Serializes webview saves into VS Code document edits and separates our own change events
 * from external edits. Without the serialization, a slow applyEdit for an older save can
 * finish after a newer save was already sent; its echo then looks like an external edit and
 * can restore characters the user just deleted.
 */
export class MarkdownDocumentSync {
  private content: string;
  private pendingContent: string | undefined;
  private syncTimer: NodeJS.Timer | undefined;
  private flushQueue: Promise<void> = Promise.resolve();
  private readonly selfWritten = new Set<string>();
  private readonly delayMs: number;

  constructor(
    private readonly target: MarkdownSyncTarget,
    initialContent?: string
  ) {
    this.content =
      initialContent === undefined ? target.readDocument() : initialContent;
    this.delayMs = target.delayMs === undefined ? 150 : target.delayMs;
  }

  public get currentContent(): string {
    return this.content;
  }

  public schedule(nextContent: string): void {
    this.pendingContent = nextContent;
    this.content = nextContent;
    if (this.syncTimer) {
      clearTimeout(this.syncTimer);
    }
    this.syncTimer = setTimeout(() => {
      void this.flush();
    }, this.delayMs);
  }

  public flush(): Promise<void> {
    if (this.syncTimer) {
      clearTimeout(this.syncTimer);
      this.syncTimer = undefined;
    }
    const run = (): Promise<void> => this.drainPending();
    this.flushQueue = this.flushQueue.then(run, run);
    return this.flushQueue;
  }

  /** Handles a VS Code document-change event for the same document. */
  public onDocumentChanged(nextText: string): void {
    const comparableNext = this.comparableText(nextText);
    if (comparableNext === this.comparableText(this.content)) {
      // Echo of the latest content we already know about.
      this.selfWritten.delete(this.contentHash(nextText));
      return;
    }
    if (this.selfWritten.delete(this.contentHash(nextText))) {
      // Echo of an older write; `content` may already be newer, so this is not an external edit.
      return;
    }
    this.content = nextText;
    this.target.emitUpdate(nextText);
  }

  private comparableText(text: string): string {
    return text.replace(/\r/g, '');
  }

  private contentHash(text: string): string {
    return createHash('sha1').update(this.comparableText(text)).digest('hex');
  }

  private rememberSelfWrite(text: string): void {
    this.selfWritten.add(this.contentHash(text));
    while (this.selfWritten.size > 8) {
      const oldest = this.selfWritten.values().next().value;
      if (oldest === undefined) {
        break;
      }
      this.selfWritten.delete(oldest);
    }
  }

  private async drainPending(): Promise<void> {
    while (this.pendingContent !== undefined) {
      const nextContent = this.pendingContent;
      this.pendingContent = undefined;
      this.content = nextContent;
      // Only writes that actually change the document produce a change event to suppress.
      if (
        this.comparableText(this.target.readDocument()) !==
        this.comparableText(nextContent)
      ) {
        this.rememberSelfWrite(nextContent);
      }
      await this.target.writeDocument(nextContent);
    }
  }
}
