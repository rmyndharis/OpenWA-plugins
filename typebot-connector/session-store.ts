import type { IncomingMessage, PluginStorage } from '../types/openwa';
import type { SessionState } from './typebot-types.ts';
import type { KeyedAsyncLock } from './chat-lock.ts';
import { boundStorageKey } from './storage-key.ts';

// How long a row is kept after its last turn. A longer idle time in the settings keeps its rows for that long.
export const KEEP_ROW_MS = 7 * 24 * 60 * 60 * 1000;

const MAX_REMEMBERED = 1000;

/** Sets an entry of a map that would grow with every chat, and drops its oldest one beyond the limit. */
export function remember<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > MAX_REMEMBERED) map.delete(map.keys().next().value!);
}

// Thin per-key wrapper over ctx.storage. One document per session key; the idle-timeout and start-vs-continue
// decisions live in turn.ts (they need the config clock).
export class SessionStore {
  /** Set when the plugin stops: nothing more is sent, and what is left stays in its row. */
  closed = false;
  /** The chats whose row holds unsent parts, with their WhatsApp session, in the order they are tried. */
  readonly waiting = new Map<string, string>();
  // When the present question of a chat went out, or its flow ended, by `performance.now()`: only a message that came
  // in before that and still waits for its turn is compared with it, so nothing has to outlive the process.
  private readonly asked = new Map<string, number>();
  /** The messages whose turn is over, `<session>:<message id>`. A flow that has ended has no row to note them in. */
  readonly handled = new Map<string, true>();
  /** The messages with a file that wait for their turn. */
  readonly files = new Set<{ key: string; msg: IncomingMessage }>();
  /** The number OpenWA last named for a privacy id, `<session>:<id>`. */
  readonly numbers = new Map<string, string>();
  /** The file that last answered or started something in a chat, with the time WhatsApp gave it in seconds. */
  readonly lastFile = new Map<string, { album?: string; at: number }>();
  // Rows whose last write failed (null: whose delete failed), as they should be. Without them a chat would go on from
  // the older row in the storage, and parts that are out already would be sent again.
  private readonly unwritten = new Map<string, SessionState | null>();

  constructor(
    private readonly storage: PluginStorage,
    private readonly lock?: KeyedAsyncLock,
  ) {}
  keyFor(key: string): string {
    return boundStorageKey(`sess:${key}`);
  }
  private k(key: string): string {
    return this.keyFor(key);
  }
  async get(key: string): Promise<SessionState | null> {
    const k = this.k(key);
    return this.unwritten.has(k) ? this.unwritten.get(k)! : this.storage.get<SessionState>(k);
  }
  set(key: string, state: SessionState): Promise<void> {
    return this.write(this.k(key), state, k => this.storage.set(k, state));
  }
  clear(key: string): Promise<void> {
    return this.write(this.k(key), null, k => this.storage.delete(k));
  }
  /** Puts a row under another key, unless the one that stands there was used later. */
  async move(from: string, to: string): Promise<void> {
    const [row, there] = await Promise.all([this.get(from), this.get(to)]);
    if (!row) return;
    const later = row.lastActivity > (there?.lastActivity ?? 0);
    if (later && row.unsent) this.waiting.set(to, row.unsent.sessionId);
    await Promise.allSettled([later && this.set(to, row), this.clear(from)]); // `unwritten` makes up for a failure
  }
  noteAsked(key: string, at: number): void {
    remember(this.asked, key, at);
  }
  /** Whether a message that came in at `arrived` was written before the chat's present question was out. */
  precedesQuestion(key: string, arrived: number): boolean {
    return arrived < (this.asked.get(key) ?? 0);
  }
  private async write(k: string, state: SessionState | null, run: (k: string) => Promise<void>): Promise<void> {
    this.unwritten.delete(k);
    try {
      await run(k);
    } catch (e) {
      remember(this.unwritten, k, state);
      throw e;
    }
  }

  /**
   * Removes the rows nobody has answered for as long as they are kept. A finished flow clears its own row and the
   * next message of a chat replaces an idle one, so only the row of a contact who walked away stays behind. It is
   * kept well past the idle time: a reply written during an outage still belongs to it, however late it arrives.
   * A row with unsent parts stays and is noted in `waiting`: a restart may have cut its turn short.
   */
  async prune(nowMs: number): Promise<number> {
    let pruned = 0;
    const prefix = this.k('');
    const keys = (await this.storage.list(prefix)).filter(k => k.startsWith(prefix));
    for (const key of keys) {
      const checkAndDelete = async (): Promise<boolean> => {
        const state = await this.storage.get<SessionState>(key);
        if (state?.unsent) {
          this.waiting.set(key.slice(prefix.length), state.unsent.sessionId);
          return false;
        }
        if (state && nowMs - state.lastActivity > (state.keepMs ?? KEEP_ROW_MS)) {
          await this.storage.delete(key);
          return true;
        }
        return false;
      };
      try {
        if (await (this.lock ? this.lock.run(key, checkAndDelete) : checkAndDelete())) pruned++;
      } catch {
        /* skip this row; the next sweep tries again */
      }
    }
    return pruned;
  }
}
