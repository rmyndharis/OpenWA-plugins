import type { IncomingMessage, WebhookRequest } from '../types/openwa';

/**
 * What the bridge needs of a Rocket.Chat 8.0.1 workspace: one visitor per token and per phone number, one open room
 * per visitor, the default rate limit (5 calls a minute for visitor and room, 10 for the other routes) and the
 * answers it gives when it refuses.
 */
export class Workspace {
  now = 1_000_000;
  limited = false;
  agentsOnline = true;
  /** The most a visitor may write at once, when the workspace has set such a limit. */
  characterLimit: number | undefined;
  /** The text of a network failure while the workspace is down. */
  down: string | undefined;
  visitors: Array<{ token: string; name?: string; phone?: string }> = [];
  rooms: Array<{ _id: string; visitor: object; open: boolean }> = [];
  messages: Array<{ _id: string; rid: string; msg: string }> = [];
  calls: string[] = [];
  private readonly windows = new Map<string, { since: number; count: number }>();

  private overLimit(route: string): boolean {
    let window = this.windows.get(route);
    if (!window || this.now - window.since > 60_000) this.windows.set(route, (window = { since: this.now, count: 0 }));
    return ++window.count > (route === 'visitor' || route === 'room' ? 5 : 10);
  }

  fetch = async (url: string, init?: { body?: unknown }) => {
    if (this.down) throw new Error(this.down);
    const address = new URL(url);
    const route = address.pathname.replace('/api/v1/livechat/', '').split('/')[0];
    this.calls.push(route);
    const answer = (status: number, body: object) => ({
      ok: status < 300,
      status,
      statusText: '',
      headers: {},
      body: JSON.stringify({ success: status < 300, ...body }),
    });
    if (this.limited && this.overLimit(route)) {
      return answer(429, { error: 'Error, too many requests. Please slow down. [error-too-many-requests]' });
    }
    const data = init?.body ? JSON.parse(String(init.body)) : {};
    if (route === 'visitor') {
      const { token, name, phone } = data.visitor;
      let visitor = this.visitors.find((v) => v.token === token) ?? this.visitors.find((v) => phone && v.phone === phone);
      if (!visitor) this.visitors.push((visitor = { token }));
      if (name) visitor.name = name;
      if (phone) visitor.phone = phone;
      return answer(200, { visitor: { ...visitor } });
    }
    if (route === 'config') return answer(200, { config: { settings: { limitTextLength: this.characterLimit ?? false } } });
    const visitor = this.visitors.find((v) => v.token === (data.token ?? address.searchParams.get('token')));
    if (!visitor) return answer(400, { error: 'invalid-token' });
    if (route === 'room') {
      let room = this.rooms.find((r) => r.open && r.visitor === visitor);
      if (!room && !this.agentsOnline) {
        return answer(400, { error: 'Sorry, no online agents [no-agent-online]', errorType: 'no-agent-online' });
      }
      if (!room) this.rooms.push((room = { _id: `room-${this.rooms.length + 1}`, visitor, open: true }));
      return answer(200, { room: { _id: room._id } });
    }
    const rid = data.rid ?? decodeURIComponent(address.pathname.split('/').pop()!);
    const room = this.rooms.find((r) => r._id === rid && r.visitor === visitor);
    if (!room) return answer(400, { error: 'invalid-room' });
    if (route === 'messages.history') return answer(200, { messages: this.messages.filter((m) => m.rid === rid) });
    if (!room.open) return answer(400, { error: 'room-closed' });
    if (data.msg.length > (this.characterLimit ?? Infinity)) return answer(400, { error: 'message-length-exceeds-character-limit' });
    this.messages.push({ _id: data._id, rid, msg: data.msg });
    return answer(200, {});
  };
}

export const BUDI = '6281000000001@c.us';

export const text = (id: string, body: string, over: Partial<IncomingMessage> = {}): IncomingMessage =>
  ({
    id,
    chatId: BUDI,
    from: BUDI,
    to: 'me',
    body,
    type: 'text',
    fromMe: false,
    isGroup: false,
    timestamp: 1,
    contact: { pushName: 'Budi' },
    ...over,
  }) as IncomingMessage;

export const agentReply = (roomId: string, token: string, id: string, msg: string): WebhookRequest => ({
  verified: true,
  sessionId: 'session-a',
  instanceId: 'support',
  method: 'POST',
  headers: {},
  query: {},
  rawBody: '',
  deliveryId: id,
  body: JSON.stringify({ type: 'Message', _id: roomId, visitor: { token }, messages: [{ _id: id, agentId: 'agent', msg }] }),
});
