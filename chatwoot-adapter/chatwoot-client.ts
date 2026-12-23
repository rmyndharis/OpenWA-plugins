import { randomBytes } from 'node:crypto';
import { buildMultipartBody } from './multipart.ts';

/**
 * A request URL with its query string dropped. These errors surface in `healthCheck`, which the
 * dashboard renders — and the contact-search URL carries the customer's phone number in `?q=`. The path
 * is all a diagnostic needs: it says which endpoint failed.
 */
function redactUrl(url: string): string {
  const q = url.indexOf('?');
  return q === -1 ? url : `${url.slice(0, q)}?…`;
}

function scrubQueryStrings(text: string): string {
  return text.replace(/https?:\/\/[^\s?]+(?:\?[^\s]*)/g, match => redactUrl(match));
}

/** A request that did not succeed. */
export interface RequestError extends Error {
  /** The HTTP status, 0 when no answer came. */
  status: number;
  /** Chatwoot itself answered that there is no such record. A proxy in front of it answers 404 as well while Chatwoot restarts. */
  gone?: boolean;
  /** Chatwoot has answered the request before this one, so it is not away. */
  reachable?: boolean;
}

// Chatwoot's own 404 is `{"error":"Resource could not be found"}`; a proxy answers with a page or a text.
function namesError(body: string): boolean {
  try {
    return typeof (JSON.parse(body) as { error?: unknown } | null)?.error === 'string';
  } catch {
    return false;
  }
}

export interface ChatwootConfig {
  baseUrl: string;
  apiToken: string;
  accountId: number;
  inboxId: number;
}

// Threading metadata for a relayed message. `sourceId` is the WhatsApp message id (so later replies can
// reference it); `inReplyToExternalId` is the quoted message's WA id when this message is a reply.
export interface MessagePostOptions {
  sourceId?: string;
  inReplyToExternalId?: string;
  // Chatwoot direction. Live inbound is always 'incoming'; history backfill posts business-side
  // (fromMe) messages as 'outgoing' so the reconstructed thread reads correctly. Default 'incoming'.
  messageType?: 'incoming' | 'outgoing';
}

// The slice of ctx.net.fetch this client needs (host-proxied, SSRF-guarded). Injectable for tests.
export type NetFetch = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string | Uint8Array; timeoutMs?: number },
) => Promise<{ ok: boolean; status: number; body: string }>;

// How many messages Chatwoot lists at once, the oldest first, and how many such lists are read: enough for the longest
// import (100) and for a full retry queue (80).
const PAGE = 20;
const MAX_PAGES = 5;

// The longest the host lets one request take (its default is 15 s), for a file on a slow line.
const UPLOAD_TIMEOUT_MS = 30_000;

// Chatwoot Application API client. Contacts are keyed on the WhatsApp JID (`identifier`), not phone, so
// matching is stable across WhatsApp's @lid migration; a 422 on create degrades to find-existing.
export class ChatwootClient {
  /** Whether the last request got its answer. */
  private answered = false;

  constructor(
    private readonly fetch: NetFetch,
    private readonly cfg: ChatwootConfig,
  ) {}

  private base(): string {
    return `${this.cfg.baseUrl.replace(/\/$/, '')}/api/v1/accounts/${this.cfg.accountId}`;
  }
  private headers(extra?: Record<string, string>): Record<string, string> {
    return { api_access_token: this.cfg.apiToken, ...extra };
  }
  private failed(message: string, status: number, gone = false): RequestError {
    const reachable = this.answered;
    this.answered = false;
    return Object.assign(new Error(message), { status, ...(gone ? { gone } : {}), ...(reachable ? { reachable } : {}) });
  }
  private async request<T>(url: string, init: NonNullable<Parameters<NetFetch>[1]> = {}): Promise<T> {
    let res: { ok: boolean; status: number; body: string };
    try {
      res = await this.fetch(url, { ...init, headers: this.headers({ 'Content-Type': 'application/json', ...init.headers }) });
    } catch (err) {
      throw this.failed(scrubQueryStrings(err instanceof Error ? err.message : String(err)), 0);
    }
    const what = `Chatwoot ${init.method ?? 'GET'} ${redactUrl(url)} -> ${res.status}`;
    if (!res.ok) throw this.failed(what, res.status, res.status === 404 && namesError(res.body));
    try {
      const data = JSON.parse(res.body || '{}') as T;
      this.answered = true;
      return data;
    } catch {
      throw this.failed(`${what}, but not with JSON`, res.status); // the page of a proxy or a login wall
    }
  }

  async searchContact(identifier: string): Promise<{ id: number; sourceId?: string } | null> {
    const data = await this.request<{
      payload?: Array<{ id: number; identifier?: string; contact_inboxes?: Array<{ inbox?: { id?: number }; source_id?: string }> }>;
    }>(`${this.base()}/contacts/search?q=${encodeURIComponent(identifier)}`);
    const hit = (data.payload ?? []).find(c => c.identifier === identifier);
    if (!hit) return null;
    return { id: hit.id, sourceId: hit.contact_inboxes?.find(ci => ci.inbox?.id === this.cfg.inboxId)?.source_id };
  }

  async createContact(identifier: string, name: string, phone?: string): Promise<{ id: number; sourceId: string }> {
    try {
      const data = await this.request<{
        payload?: { contact?: { id: number; contact_inboxes?: Array<{ inbox?: { id?: number }; source_id?: string }> } };
      }>(`${this.base()}/contacts`, {
        method: 'POST',
        body: JSON.stringify({ inbox_id: this.cfg.inboxId, identifier, name, ...(phone ? { phone_number: phone } : {}) }),
      });
      const contact = data.payload?.contact;
      if (!contact) throw new Error('Chatwoot createContact: no contact in response');
      const src = contact.contact_inboxes?.find(ci => ci.inbox?.id === this.cfg.inboxId)?.source_id;
      return { id: contact.id, sourceId: src ?? (await this.ensureContactInbox(contact.id)) };
    } catch (err) {
      // 422 "already exists": Chatwoot enforces uniqueness on BOTH identifier and phone_number, account-wide.
      // Try the identifier first (the key this adapter owns), then the phone.
      if ((err as { status?: number }).status === 422) {
        const found = await this.searchContact(identifier);
        if (found) return { id: found.id, sourceId: found.sourceId ?? (await this.ensureContactInbox(found.id)) };
        // Identifier free, yet create still 422s: the phone belongs to a contact keyed under a DIFFERENT
        // identifier — created by hand, by another integration, or before this adapter took over the inbox.
        // Without this fallback the identifier search misses it on every delivery and each message from
        // the chat burns its whole retry budget into the dead-letter queue. Adopt that contact instead.
        const adopted = phone ? await this.adoptContactByPhone(phone, identifier) : null;
        if (adopted) return { id: adopted.id, sourceId: adopted.sourceId ?? (await this.ensureContactInbox(adopted.id)) };
      }
      throw err;
    }
  }

  // Find the contact that owns `phone`, and give it our JID as `identifier` when it has none, so every future
  // searchContact() resolves it directly. That write is best-effort: if it fails (e.g. a conflicting
  // identifier elsewhere), the phone match alone still threads this message.
  private async adoptContactByPhone(phone: string, identifier: string): Promise<{ id: number; sourceId?: string } | null> {
    const data = await this.request<{
      payload?: Array<{
        id: number;
        identifier?: string;
        phone_number?: string;
        contact_inboxes?: Array<{ inbox?: { id?: number }; source_id?: string }>;
      }>;
    }>(`${this.base()}/contacts/search?q=${encodeURIComponent(phone)}`);
    const hit = (data.payload ?? []).find(c => c.phone_number === phone);
    if (!hit) return null;
    // An identifier that is there stays. It is the contact's other WhatsApp id, or the id a shop or a CRM knows
    // the customer by: replaced, that system no longer finds the contact and makes a second one.
    if (!hit.identifier) {
      try {
        await this.request(`${this.base()}/contacts/${hit.id}`, { method: 'PUT', body: JSON.stringify({ identifier }) });
      } catch {
        // Keep the match — adoption is an optimization, not a requirement for delivering this message.
      }
    }
    return { id: hit.id, sourceId: hit.contact_inboxes?.find(ci => ci.inbox?.id === this.cfg.inboxId)?.source_id };
  }

  async ensureContactInbox(contactId: number): Promise<string> {
    const data = await this.request<{ payload?: { source_id?: string }; source_id?: string }>(
      `${this.base()}/contacts/${contactId}/contact_inboxes`,
      { method: 'POST', body: JSON.stringify({ inbox_id: this.cfg.inboxId }) },
    );
    const src = data.source_id ?? data.payload?.source_id;
    if (!src) throw new Error('Chatwoot ensureContactInbox: no source_id');
    return src;
  }

  // `name` stays first and positional so existing callers are unchanged. Chatwoot accepts both keys on
  // one PUT and ignores absent ones, so a name-only body cannot clear `phone_number` and a phone-only
  // body cannot clear the name (verified against Chatwoot 4.16.0).
  async updateContact(contactId: number, name?: string, phone?: string): Promise<void> {
    await this.request(`${this.base()}/contacts/${contactId}`, {
      method: 'PUT',
      body: JSON.stringify({ ...(name ? { name } : {}), ...(phone ? { phone_number: phone } : {}) }),
    });
  }

  async findOpenConversation(contactId: number, except: number[] = []): Promise<number | null> {
    const data = await this.request<{ payload?: Array<{ id: number; inbox_id?: number; status?: string }> }>(
      `${this.base()}/contacts/${contactId}/conversations`,
    );
    const c = (data.payload ?? []).find(
      x => x.inbox_id === this.cfg.inboxId && (x.status === 'open' || x.status === 'pending') && !except.includes(x.id),
    );
    return c ? c.id : null;
  }

  /** Whether a person, not a bot, is assigned to a conversation. */
  async hasAgent(conversationId: number): Promise<boolean> {
    const data = await this.request<{ meta?: { assignee_type?: string } }>(`${this.base()}/conversations/${conversationId}`);
    return data.meta?.assignee_type === 'User';
  }

  async createConversation(contactId: number, sourceId: string): Promise<number> {
    const data = await this.request<{ id: number }>(`${this.base()}/conversations`, {
      method: 'POST',
      body: JSON.stringify({ source_id: sourceId, inbox_id: this.cfg.inboxId, contact_id: contactId, status: 'open' }),
    });
    return data.id;
  }

  async postText(conversationId: number, content: string, opts: MessagePostOptions = {}): Promise<{ id: number }> {
    const payload: Record<string, unknown> = { content, message_type: opts.messageType ?? 'incoming', private: false };
    if (opts.sourceId) payload.source_id = opts.sourceId;
    if (opts.inReplyToExternalId) payload.content_attributes = { in_reply_to_external_id: opts.inReplyToExternalId };
    return this.request<{ id: number }>(`${this.base()}/conversations/${conversationId}/messages`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  /**
   * The `source_id` of each of the newest messages of a conversation that has one. `enough` ends the search: it gets
   * those found so far and the time of the oldest message read, in seconds. Null when Chatwoot fails to list them (500):
   * the conversation can still take a message then.
   */
  async sourceIds(conversationId: number, enough: (ids: string[], since: number) => boolean = () => false): Promise<string[] | null> {
    const ids: string[] = [];
    let before = '';
    try {
      for (let page = 1; ; page++) {
        const { payload = [] } = await this.request<{ payload?: Array<{ id: number; source_id?: string | null; created_at?: number }> }>(
          `${this.base()}/conversations/${conversationId}/messages${before}`,
        );
        ids.push(...payload.flatMap(m => m.source_id ?? []));
        if (payload.length < PAGE || page === MAX_PAGES || enough(ids, payload[0].created_at ?? 0)) return ids;
        before = `?before=${payload[0].id}`;
      }
    } catch (err) {
      if ((err as RequestError).status === 500) return null;
      throw err;
    }
  }

  /** Shows on an agent's message what became of it at WhatsApp. Chatwoot allows this for an API inbox only. */
  async setMessageStatus(conversationId: number, messageId: string, status: 'sent' | 'failed', error?: string): Promise<void> {
    await this.request(`${this.base()}/conversations/${conversationId}/messages/${messageId}`, {
      method: 'PATCH',
      body: JSON.stringify({ status, ...(error ? { external_error: error } : {}) }),
    });
  }

  async postMedia(
    conversationId: number,
    content: string,
    file: { filename: string; contentType: string; data: Uint8Array },
    opts: MessagePostOptions & { isVoiceMessage?: boolean } = {},
  ): Promise<{ id: number }> {
    // Random, not derived: the media bytes are attacker-controlled, and a boundary they can predict is a
    // boundary they can embed to forge extra parts. Matches typebot-connector's producer.
    const boundary = `----cw${randomBytes(16).toString('hex')}`;
    const fields = [
      { name: 'content', value: content },
      { name: 'message_type', value: opts.messageType ?? 'incoming' },
    ];
    // Rails parses bracket notation into nested params; source_id + in_reply_to_external_id give Chatwoot
    // the threading it uses for the native WhatsApp integration, is_voice_message renders a voice bubble.
    if (opts.sourceId) fields.push({ name: 'source_id', value: opts.sourceId });
    if (opts.inReplyToExternalId)
      fields.push({ name: 'content_attributes[in_reply_to_external_id]', value: opts.inReplyToExternalId });
    if (opts.isVoiceMessage) fields.push({ name: 'is_voice_message', value: 'true' });
    const body = buildMultipartBody(
      boundary,
      fields,
      [{ name: 'attachments[]', filename: file.filename, contentType: file.contentType, data: file.data }],
    );
    return this.request<{ id: number }>(`${this.base()}/conversations/${conversationId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
      body,
      timeoutMs: UPLOAD_TIMEOUT_MS,
    });
  }
}
