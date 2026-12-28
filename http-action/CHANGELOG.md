# Changelog

All notable changes to HTTP Action Bot are listed here. Versions follow [Semantic Versioning](https://semver.org/),
and the top entry's version must match `manifest.json`.

## [Unreleased]

## [0.2.33] - 2026-12-28

### Fixed

- Send the reply to a `POST` later also when OpenWA refused it because the session was stopped at that moment or another plugin made it unusable. The contact heard nothing.

### Changed

- Verify compatibility with OpenWA `0.42.1` and bump `testedOpenWAVersion`.

## [0.2.32] - 2026-12-25

### Changed

- Verify compatibility with OpenWA `0.42.0` and bump `testedOpenWAVersion`.

## [0.2.31] - 2026-12-24

### Fixed

- Send the reply to a `POST` later when OpenWA refused it, for example in quiet hours or while the session was not connected. The contact heard nothing, and sending the command again made the write twice.
- Tell the contact that the result is not confirmed when OpenWA stopped while the backend worked on a `POST`. The contact heard nothing.
- Answer every command of a backlog. OpenWA lets a plugin have 32 calls open, so after an outage most contacts heard nothing.
- Reply without the quote when the command was deleted meanwhile. The reply was lost.
- Stop inviting another try after a `POST` answered 502, 504, 520 or 524: a proxy got no answer from the backend, and the write may have happened.
- Invite another try after a `POST` that never left OpenWA, as when the host name cannot be resolved. The contact was sent to the operator.
- Ignore the file name of a document sent without a caption. whatsapp-web.js delivers it as the text, so a file named like a command ran the action.
- Run no action for a message of WhatsApp's own assistant.
- Cut phone numbers, and the path and query of a request, from logged errors.
- Refuse to start with a token that contains a line break, or with an invalid API key header name. No request got through with either, and such a token was written to the log with every command.
- Send a name or text with letters outside Latin-1 in a header. The request failed.
- Match a trigger whose first letter a Turkish keyboard capitalised, such as `İptal` for `iptal`.
- Keep an argument in curly quotes, as iPhones type them, together. It was split, and the backend got the wrong values.
- Accept dots in plain text in a path, such as `shoes...`.
- Keep all digits of a whole number above 2^53 in the backend's answer (Node.js 22 and later).
- Read a JSON answer that starts with a byte order mark.
- The `baseUrl` text in all 15 languages: without it the plugin does not start.
- README: which copies of a photo are skipped on which OpenWA version, which messages arrive as `unknown`, that OpenWA 0.32.0 cannot be used, that it follows no redirect, and that values in `request.query` are not masked.

### Changed

- Send header values as UTF-8. A backend that reads headers as Latin-1 now sees accented letters differently.
- Verify compatibility with OpenWA `0.41.5` and bump `testedOpenWAVersion`.

### Added

- README: what quiet hours and sending caps do to a reply, and how to exempt a session.

## [0.2.30] - 2026-12-21

### Fixed

- Reject `.` and assembled `.` or `..` path segments in `renderPath` and reject `?` in `request.path`.
- Ignore authorless group messages so group JIDs never populate `{{sender.id}}`.
- Cap outbound HTTP fetches at 8 concurrent requests across chats.
- Clear POST completion intents on host pre-flight rejections instead of marking them uncertain.

### Changed

- Verify compatibility with OpenWA `0.41.2` and bump `testedOpenWAVersion`.

## [0.2.29] - 2026-12-17

### Changed

- Verify compatibility with OpenWA `0.40.0` and bump `testedOpenWAVersion`.

## [0.2.28] - 2026-12-16

### Changed

- Verify compatibility with OpenWA `0.39.2` and bump `testedOpenWAVersion`.

## [0.2.27] - 2026-12-14

### Changed

- Verify compatibility with OpenWA `0.38.0` and bump `testedOpenWAVersion`.

## [0.2.26] - 2026-12-11

### Changed

- Verify compatibility with OpenWA `0.37.0` and bump `testedOpenWAVersion`.
- Document that from OpenWA `0.37.0` a Baileys reply cut short by a reconnect or stop before anything was written, or whose recipient lookup goes unanswered, reports that nothing was sent, so the chat's cooldown slot is given back.

## [0.2.25] - 2026-12-08

### Changed

- Verify compatibility with OpenWA `0.36.0` and bump `testedOpenWAVersion`.

## [0.2.24] - 2026-12-03

### Changed

- Verify compatibility with OpenWA `0.35.0` and bump `testedOpenWAVersion`.
- Translate config field descriptions in all 14 dashboard locales.
- Document in the README what the plugin stores and for how long.

### Fixed

- Give the chat's cooldown slot back when WhatsApp refuses the reply or the request intent cannot be stored, so a redelivered message is answered; a reply that may have gone out keeps it.
- Add English titles to the `authType`, `apiKeyHeader`, `respondInGroups`, `timeoutMs` and `cooldownSeconds` config fields, which showed their raw keys in the dashboard.
- Keep message ids, which carry the sender's number on whatsapp-web.js, out of log lines.
- Expire dedup records older than three days when the plugin is enabled and hourly after that, not only when a later command is written to the same bucket.

## [0.2.23] - 2026-12-01

### Fixed

- Skip Baileys HD dual-upload copies (`hdCopyOf`) so a captioned HD photo or video cannot fire a configured HTTP action twice.

### Changed

- Verify compatibility with OpenWA `0.34.0` and bump `testedOpenWAVersion`.

## [0.2.22] - 2026-11-29

### Changed

- Verify compatibility with OpenWA `0.33.0` and bump `testedOpenWAVersion`.

## [0.2.21] - 2026-11-24

### Changed

- Verify compatibility with OpenWA `0.32.1` and bump `testedOpenWAVersion`.

### Fixed

- Gate `message:received` handling on `h.source === "Engine"`.
- Clamp `timeoutMs` ceiling to 25000 ms and treat empty or null `cooldownSeconds` as the default 3 s instead of 0 s.
- Use completed-POST confirmation fallback when a 2xx POST template renders empty text.
- Skip legacy dedup key reads above 184 UTF-8 bytes and set `Authorization`, API key, and `Content-Type` headers case-insensitively.

## [0.2.20] - 2026-11-21

### Changed

- Align plugin metadata with OpenWA v0.31.0.

## [0.2.19] - 2026-11-12

### Fixed

- Render and validate outgoing request templates before persisting POST intent so local template errors reply with `errorTemplate` instead of recording an uncertain POST.
- Record completion for a POST that got a 2xx response whose body or `replyTemplate` could not be rendered, and answer with the confirm-before-retrying notice instead of `errorTemplate`, so the contact is never invited to repeat a write that happened.

## [0.2.18] - 2026-11-10

### Changed

- Align plugin metadata with OpenWA v0.30.0.

### Fixed

- Ignore forwarded messages and shared locations so neither triggers a configured HTTP action, and skip background dispatch when no action matches.

## [0.2.17] - 2026-11-08

### Changed

- Align plugin metadata with OpenWA v0.29.1.

## [0.2.16] - 2026-11-06

### Changed

- Align plugin metadata with OpenWA v0.29.0.

## [0.2.15] - 2026-10-31

### Fixed

- Retry saved POST replies without repeating completed backend writes, and serialize duplicate deliveries.
- Hold uncertain POST outcomes for operator confirmation and isolate saved replies from changed backend configuration.

## [0.2.14] - 2026-10-31

### Changed

- Align plugin metadata with OpenWA v0.27.0.

## [0.2.13] - 2026-10-28

### Changed

- Align plugin metadata with OpenWA v0.26.0.
- Document that a per-session override that points `baseUrl` at another origin must also set `authToken`, which OpenWA 0.26.0 no longer inherits.

## [0.2.12] - 2026-10-15

### Changed

- Align plugin metadata with OpenWA v0.25.0 and complete dashboard translations for all supported locales.

## [0.2.11] - 2026-09-24

### Added

- Hindi (`hi`) dashboard text: the plugin name, description and config field titles.

## [0.2.10] - 2026-09-24

### Fixed

- A `POST` command that arrives more than five minutes late, as queued messages do after a Baileys
  reconnect from OpenWA 0.23.6, is no longer run; the contact is asked to send it again.

## [0.2.9] - 2026-09-23

### Fixed

- A catalog order or a shared product card no longer triggers an action: from OpenWA 0.23.5 Baileys
  fills its body with the order note or product title.

### Changed

- **Verified against OpenWA v0.23.6** (testedOpenWAVersion 0.23.4 -> 0.23.6).

## [0.2.8] - 2026-09-05

### Fixed

- **A WhatsApp Channel or broadcast-list post can no longer fire a backend request.** The only
  chat-scope gate was the group flag, and a `@newsletter` post arrives flagged as a non-group chat, so
  a channel this account merely follows could match an action and perform a real, irreversible write
  on behalf of a sender the operator has no relationship with.
- The README described the handler as always returning `{ continue: true }`; it claims a message that
  matched an action, so a keyword bot or a flow does not answer the same command.

### Changed

- **Verified against OpenWA v0.23.4** (testedOpenWAVersion 0.23.3 -> 0.23.4).

## [0.2.7] - 2026-08-25

### Changed

- Dedup markers are stored in a fixed number of sharded keys rather than one key per answered message.
  The host re-measures its storage quota by stat-ing every key on every write, synchronously, on the
  gateway event loop, so a busy install (about 86,000 markers inside the 3-day window at 20 commands a
  minute) made every write in every plugin on the gateway stat that many files. Markers written before
  this are still honoured and are drained by the existing hourly sweep, so no command is re-fired.
- Enabling the plugin now warns when an action sets `request.headers`. Those values are returned
  unmasked by the plugins API: the host redacts config per schema field, and every action lives inside
  one `actions` field, so marking it secret would hide the action definitions themselves. Credentials
  belong in the Token / API key field.

### Fixed

- A poll or a shared contact card no longer triggers an action. OpenWA 0.23.2 fills the message body for
  both, so a poll titled with a configured prefix could fire a real request against the configured
  backend and claim the message. Business button and list replies still trigger actions.
- A whitespace-only body is ignored, matching the guard the other command plugins use.

### Changed

- **Verified against OpenWA v0.23.3** (testedOpenWAVersion 0.23.0 → 0.23.3).

## [0.2.6] - 2026-08-20

### Changed

- **Verified against OpenWA v0.23.0** (testedOpenWAVersion 0.22.0 → 0.23.0).

## [0.2.5] - 2026-08-19

### Changed

- **Verified against OpenWA v0.22.0** (testedOpenWAVersion 0.20.0 → 0.22.0).

## [0.2.4] - 2026-08-16

### Changed

- **Verified against OpenWA v0.20.0** (testedOpenWAVersion 0.19.0 → 0.20.0); the catalog download URL now pins #sha256= for production installs.

## [0.2.3] — 2026-08-15

### Fixed

- **The manifest's `sdkVersion` is a string again.** It had been changed to the number `1`, while the
  host types it as a string (`sdkVersion.split('.')` on hosts that read it). Harmless here only
  because this plugin declares no ingress route, so the host never reads the field today — but it was
  the same regression that broke loading for the ingress plugins, and a future host that reads
  `sdkVersion` unconditionally would fail this plugin at load too.

### Changed

- **Compatibility re-verified against OpenWA v0.19.0** (testedOpenWAVersion 0.14.0 → 0.19.0). The
  manifest passes the v0.19.0 host's load-time validation (manifest, ingress and main-entry
  checks) and the built bundle loads under the loader contract. No capability surface this plugin
  uses changed between 0.14 and 0.19; the v0.19 breaking changes are host-side (API key length,
  removed REST endpoints, the plain-http install pin) and do not touch this plugin.

## [0.2.2] — 2026-08-12

### Changed

- **Declared the `storage:use` permission.** Answered commands are recorded in plugin storage for
  three days, and that record is what makes a command idempotent: if the host redelivers a message,
  the marker is what stops the REST call being made a second time. OpenWA is moving `ctx.storage`
  behind a permission the manifest has to declare, and without it those markers cannot be written or
  read. This plugin's job is to cause side effects in someone else's system, so losing idempotency
  does not degrade the plugin — it means one WhatsApp command can create two orders, two tickets, or
  two charges. Declaring the permission changes nothing on the hosts you run today: an unrecognized
  permission is ignored, so 0.2.2 behaves exactly like 0.2.1.

## [0.2.1] — 2026-08-01

### Changed

- **Status promoted from `beta` to `stable`.** No behaviour changed in this release. A manual install
  smoke on a real OpenWA 0.12.1 host — the one check that cannot be automated — has now been run in
  full and passed: install from package, configure, and enable; a POST command with path and JSON-body
  templating (reply carried the templated body, the sender's phone number resolved correctly, the
  configured bearer credential reached the upstream); a command against an upstream 404 (the configured
  not-found template was used); a command against an upstream 500 (the configured error template was
  used); disable/re-enable (configuration survived, a command worked afterwards); and a host restart
  (the plugin came back enabled and a command was confirmed working afterwards). With another
  responder plugin installed alongside, commands were answered by this plugin and non-command messages
  went to the other plugin, confirming the co-installation ordering behaves as documented.

## [0.2.0] — 2026-07-31

### Fixed

- **A command could draw a reply from another auto-reply plugin too.** This plugin returns before its
  action finishes running, so it never claimed the message — meaning any co-installed bot behind it in
  the hook chain would also answer the same command. It now claims a message as soon as it matches one of
  the configured commands, so a command addressed to this plugin only ever gets this plugin's answer.
- **This plugin now registers first among responders.** A command prefix is the most specific trigger a
  responder can have, so it now runs ahead of keyword bots and flows, at an explicit priority instead of
  the registration-order default.

## [0.1.2] — 2026-07-30

### Fixed

- **`{{sender.phone}}` was empty for every sender.** It read `msg.senderPhone`, which the host assigns
  *after* the `message:received` chain has run — and then only for `@lid` senders — so a hook handler
  never observes it set. A template using it as a path segment requested an empty segment and got a 404,
  which surfaced as the `notFoundTemplate` with nothing logged. The number is now derived from the sender
  JID, whose user part *is* the MSISDN for a plain chat. A `@lid` sender still yields an empty value on
  purpose: a privacy id's numeric part is not a phone number, and sending it upstream as one would be
  worse than sending nothing.
- **Only a real user JID becomes a phone number.** The JID→digits helper first shipped in this
  release denylisted `@lid`, which is not enough: a group, channel or broadcast JID has a numeric
  local part too, so those were emitted as if they were phone numbers — worse than the empty value
  they replaced. It now allowlists `@c.us` / `@s.whatsapp.net` and strips the `:device` suffix
  Baileys can append. Caught in self-review before release.
- **`{{sender.id}}` was the group in group chats.** In a group `msg.from` is the group JID; `author` is
  the participant who actually sent the message. Every member therefore resolved to the same value, so a
  per-user lookup or an authorization check written against `sender.id` silently applied to the group.
- **A failed dedup read dropped the command without a trace.** The check is fail-closed by design, but a
  storage error was indistinguishable from a genuine duplicate: no reply, no error template, and no log
  line. It stays fail-closed and now says so.
- **An empty rendered reply was sent as an empty bubble.** A template referencing a field the response
  does not carry renders to an empty string, and the host coerces the envelope rather than rejecting it.
  The error template is now substituted, and the empty render is logged as the template bug it is.
- **The empty-reply fallback can no longer swallow the reply.** Rendering the error template can throw
  (a too-deep path, a prototype key, too many placeholders); outside a try/catch that rejected out of the
  handler, so the contact got nothing at all where previously an empty bubble was at least sent and the
  message marked seen. It degrades to the built-in default now.
- **An `exact` trigger missed a trailing space.** Mobile keyboards routinely append one after an
  autocorrected word, so `ping ` did not match a `ping` trigger. The `exact` comparison is now trimmed;
  the `prefix` arm still slices the original body, so argument positions are unchanged.
- **README claimed a 0.8.7 floor and a `development` status**, contradicting the manifest's 0.8.0 and
  `beta` on the same page. 0.8.0 is the correct floor — it is the release that introduced both
  `conversation:send` and `net.allowConfigHosts`.

## [0.1.1] — 2026-07-27

### Fixed
- **`minOpenWAVersion` corrected from 0.8.7 to 0.8.0.** Both capabilities http-action relies on — `conversation:send` and `net.allowConfigHosts` — shipped in OpenWA 0.8.0 (the Integration Fabric release). The 0.8.7 floor was overstated and refused an install on servers that would in fact run the plugin correctly.

## [0.1.0] — 2026-07-11

### Added
- Plugin scaffold: `manifest.json`, `IPlugin` lifecycle (`onEnable`, `healthCheck`), `message:received` hook with off-dispatch handling and inbound guards (`fromMe`, empty body, missing ids, group opt-in).
- Config layer (`config.ts`): fixed-https `baseUrl` (an `allowConfigHosts` key, required — no code-side default), server-relative path validation (rejects protocol-relative `//`, absolute URLs, fragments, control/null chars), dangerous-header blocklist (hop-by-hop + `x-forwarded-*`), CRLF injection rejection, `actions` JSON-string parsing, per-action structural validation, optional `bodyTemplate` for POST.
- Template engine (`url-template.ts`): prototype-safe dot-path access, `renderText` (replies), `renderPath` (URL-encoded segments), `renderJson` (JSON-safe body), bounded path depth + placeholder count.
- HTTP client (`client.ts`): fixed-origin URL build, encoded query, auth (none/bearer/apikey), rendered headers, `application/json` POST with re-parsed body, 256 KiB response cap, invalid-JSON guard. Mirrors `ctx.net.fetch(url, init)`.
- Matcher (`matcher.ts`): `exact`/`prefix` + case toggle + quoted-argument parsing, first-match-wins.
- Handler (`handleMessage`): match → fetch → status mapping (2xx/404/other) → render → `conversations.send` (quoted text reply), with default templates and a 4000-char reply cap.
- Reliability (`reliability.ts`): storage-backed idempotency (`claim`, fail-closed, 3-day TTL) + throttled `prune` so storage can't grow unbounded + in-memory per-chat `allowCooldown` (fail-open, LRU-capped).
- Test suites for every module (node:test); passes typecheck, `catalog:check`, build, and the loader contract. Order-status, stock-lookup, and ticket-creation use cases run end-to-end through the real message path.
