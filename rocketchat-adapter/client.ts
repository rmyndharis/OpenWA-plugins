import type { PluginContext } from '../types/openwa';
import type { Config } from './config.ts';

export type NetFetch = PluginContext['net']['fetch'];

/** The refusals the relay handles in a way of their own. */
const REFUSALS = [
  'no-agent-online',
  'room-closed',
  'invalid-room',
  'invalid-token',
  'message-length-exceeds-character-limit',
] as const;

/** Rocket.Chat answered, and the answer is not a success. */
export class RocketError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly refusal?: (typeof REFUSALS)[number],
  ) {
    super(message);
  }
}

export class RocketClient {
  constructor(
    private readonly fetch: NetFetch,
    private readonly config: Config,
  ) {}

  private async request(path: string, data?: unknown): Promise<Record<string, unknown>> {
    const response = await this.fetch(`${this.config.baseUrl}/api/v1/${path}`, {
      method: data === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    });
    // Never include response bodies or query strings in exceptions: they can contain visitor credentials.
    if (!response.ok) {
      throw new RocketError(
        `Rocket.Chat request failed (HTTP ${response.status})`,
        response.status,
        REFUSALS.find((code) => response.body.includes(code)),
      );
    }
    let result: Record<string, unknown>;
    try {
      result = JSON.parse(response.body);
    } catch {
      throw new RocketError('Rocket.Chat returned invalid JSON', response.status);
    }
    if (!result || typeof result !== 'object' || Array.isArray(result) || result.success !== true) {
      throw new RocketError('Rocket.Chat rejected the request', response.status);
    }
    return result;
  }

  /**
   * Registers the visitor, or updates them. When Rocket.Chat knows the phone number already it answers with that
   * visitor and the visitor's own token, and only that token opens a room.
   */
  async visitor(token: string, name?: string, phone?: string): Promise<{ token: string; named: boolean }> {
    const result = await this.request('livechat/visitor', {
      visitor: {
        token,
        ...(name ? { name } : {}),
        ...(phone ? { phone } : {}),
        ...(this.config.department ? { department: this.config.department } : {}),
      },
    });
    const visitor = result.visitor as { token?: unknown; name?: unknown } | undefined;
    return {
      token: typeof visitor?.token === 'string' && visitor.token ? visitor.token : token,
      named: !visitor || Boolean(visitor.name),
    };
  }

  async room(token: string): Promise<string> {
    const result = await this.request(`livechat/room?${new URLSearchParams({ token })}`);
    const room = result.room as { _id?: unknown } | undefined;
    if (!room || typeof room._id !== 'string' || !room._id)
      throw new RocketError('Rocket.Chat returned no room', 200);
    return room._id;
  }

  async message(token: string, rid: string, id: string, text: string): Promise<void> {
    await this.request('livechat/message', { token, rid, _id: id, msg: text });
  }

  /** The most characters a visitor may write at once. A workspace has no such limit unless it sets one. */
  async textLimit(): Promise<number> {
    const { config } = (await this.request('livechat/config')) as { config?: { settings?: { limitTextLength?: unknown } } };
    const limit = parseInt(String(config?.settings?.limitTextLength), 10);
    return limit > 0 ? limit : Infinity;
  }

  async contains(token: string, rid: string, id: string): Promise<boolean> {
    const result = await this.request(
      `livechat/messages.history/${encodeURIComponent(rid)}?${new URLSearchParams({ token, limit: '100' })}`,
    );
    if (!Array.isArray(result.messages)) throw new RocketError('Rocket.Chat returned no message history', 200);
    return result.messages.some((message: unknown) =>
      Boolean(message && typeof message === 'object' && '_id' in message && message._id === id),
    );
  }
}
