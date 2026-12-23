import { ConfigStore, GroupState } from './core/ports';
import type { PluginStorage } from '../types/openwa';
import { boundStorageKey } from './storage-key.ts';
import { limitHostCalls } from './host-calls.ts';

// The host takes 32 calls of one plugin at a time and refuses the others, and one moment can bring a message for every
// group. Four are enough for calls this short, and leave the rest to the sends and the backend.
const inStorage = limitHostCalls((call: () => Promise<unknown>) => call(), 4);

// A member's learned language and display name are personal data held for a feature, not a record: they go
// after this long without a message from that member. A choice someone made with a command (a pinned
// language, an ignored member) stays until it is changed, or an opted-out member would be translated again.
const PARTICIPANT_TTL_MS = 90 * 24 * 60 * 60 * 1000;

/** Apply the expiry to one group, in place. Returns whether anything changed. */
function expireParticipants(state: GroupState, nowMs: number): boolean {
  let changed = false;
  for (const [wid, p] of Object.entries(state.participants ?? {})) {
    if (p.source === 'pinned' || !p.enabled) continue;
    if (p.seenAt === undefined) {
      // Stored before entries carried seenAt: the 90 days start now rather than from an unknown date.
      p.seenAt = new Date(nowMs).toISOString();
      changed = true;
    } else if (!(nowMs - Date.parse(p.seenAt) <= PARTICIPANT_TTL_MS)) {
      delete state.participants[wid];
      changed = true;
    }
  }
  return changed;
}

/**
 * ConfigStore backed by the plugin's KV storage (`ctx.storage`). Persists one GroupState
 * JSON document per (sessionId, chatId) and returns a default inactive state for groups the
 * bot hasn't met yet. Replaces the TypeORM entity/migration the core-module version used —
 * a plugin owns its own state via the capability surface.
 */
export class PluginConfigStore implements ConfigStore {
  constructor(private readonly storage: PluginStorage) {}

  private run<T>(call: (storage: PluginStorage) => Promise<T>): Promise<T> {
    return inStorage(() => call(this.storage)) as Promise<T>;
  }

  private key(sessionId: string, chatId: string): string {
    return boundStorageKey(`group:${sessionId}:${chatId}`);
  }

  async load(sessionId: string, chatId: string): Promise<GroupState> {
    const stored = await this.run(storage => storage.get<GroupState>(this.key(sessionId, chatId)));
    return (
      stored ?? {
        sessionId,
        chatId,
        active: false,
        participants: {},
        delegatedControllers: [],
        announced: false,
      }
    );
  }

  async save(state: GroupState): Promise<void> {
    expireParticipants(state, Date.now());
    await this.run(storage => storage.set(this.key(state.sessionId, state.chatId), state));
  }

  /** Apply the expiry to every stored group, so a group nobody writes in is not kept as it is forever. */
  async sweep(
    nowMs = Date.now(),
    // Runs each group's read-modify-write under the lock that group's messages take, `<sessionId>:<chatId>`,
    // so a sweep while the plugin runs cannot undo a save.
    locked: (groupKey: string, fn: () => Promise<void>) => Promise<void> = (_key, fn) => fn(),
  ): Promise<void> {
    for (const key of await this.run(storage => storage.list('group:'))) {
      const peek = await this.run(storage => storage.get<GroupState>(key));
      if (!peek) continue;
      await locked(`${peek.sessionId}:${peek.chatId}`, async () => {
        const state = await this.run(storage => storage.get<GroupState>(key));
        if (state && expireParticipants(state, nowMs)) await this.run(storage => storage.set(key, state));
      });
    }
  }
}
