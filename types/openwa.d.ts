// Vendored OpenWA plugin contract. There is no published @openwa SDK package; keep this in sync
// with the OpenWA version you target. All imports of this module must be `import type`.
//
// Last aligned against OpenWA core v0.42.1, verified
// field-by-field against src/core/plugins/plugin.interfaces.ts, src/core/hooks/{hook.interfaces,hook-results}.ts,
// plugin-net.ts, plugin-capability-context.ts, conversation-send-facade.ts, plugin-manifest.ts,
// plugin-storage.service.ts, plugin-lifecycle.ts, sandbox/{plugin-worker-host,protocol,worker-bootstrap,
// worker-capability,worker-hooks,worker-log-limiter,worker-webhooks,capability-router,worker-thread-channel}.ts and
// src/engine/interfaces/whatsapp-engine.interface.ts, with behavior the interfaces do not show read from
// hook-manager.service.ts, plugin-sandbox-bridge.ts, sending-gate.ts,
// src/modules/plugins/plugin-installer.ts, src/modules/search/providers/plugin-search-provider.ts,
// src/modules/message/{message-send,send-pacing}.service.ts,
// src/modules/webhook/utils/delivery-preflight.ts, src/modules/automation/automation-rules.service.ts,
// both engines' message mappers and media paths, and
// src/modules/integration/{ingress.controller,ingress.service,ingress-ack,ingress-preflight,ingress-signature,
// ingress-enqueue.service,ingress-reconciler.service,conversation-mapping.service,integration-retention.service,
// plugin-instance.service,redrive.service}.ts. Where this file narrows the
// host on purpose it says so; where the host is stricter than this file, the comment names the runtime
// consequence.
// Since 0.24.0: minOpenWAVersion is enforced at install and load, and config-derived network grants pin
// the HTTPS origin including its port. Since 0.25.0: IncomingMessage includes poll details and
// ChatSummary includes lastMessageType. Hook names and capability signatures used by these plugins
// remain compatible.
// 0.42.0 -> 0.42.1: src/core/plugins/sandbox, src/modules/plugins and src/modules/integration are unchanged,
// `ChatSummary` gains the optional `lastMessageFromMe` and `IncomingMessage` the optional `isAiGenerated`. Host
// behavior a plugin can observe:
//   1. A text, a reply, an edit or a text status that a `message:sending` handler leaves without its text is refused
//      with "A message:sending handler left the send without its text" ("its body" for an edit). It went out empty.
//   2. A message that a `message:sent` handler sends runs no `message:sent` handler itself, however late the engine
//      hands it over. The mark that says so expired after five minutes, which a slow WhatsApp Web page could outlast.
//   3. `engine.getGroupInfo` resolves `null` for an id that is no well-formed group id. On Baileys it waited 30 s for
//      WhatsApp, on whatsapp-web.js it rejected.
//   4. whatsapp-web.js: `engine.getChatHistory` returns as many messages as `limit` asks for, looking back over up to
//      500 more entries of the chat, keeps the order WhatsApp Web holds those of one second in, and with `includeMedia`
//      inlines the newest media first. While the page reloads it rejects with "WhatsApp Web is reloading its page",
//      where the list could come empty or short.
//   5. whatsapp-web.js: a business message with buttons or rows is a `text` with the text above them, as on Baileys,
//      and can have `media` as well. It was `unknown`, its `body` often empty or the bytes of its picture.
//   6. The text written with a live location, or with an invite to a group or a channel, is the `body`; the types stay
//      `location` and `unknown`. A whatsapp-web.js location without a text still has its map picture there.
//   7. whatsapp-web.js: the `body` of an order is its note, else its title, and that of a product card its text, else
//      its title, as on Baileys. A photo, video or document the page holds no file of keeps its caption there, where
//      the bytes of its preview picture could stand.
//   8. Baileys: a photo or video that disappears after a day arrives as `image` or `video` with its caption and file.
//      It was `unknown`, with neither.
//   9. whatsapp-web.js: `message:sent` carries `quotedMessage`, `location` and `call`, as `message:received` does.
//  10. A post the account makes in a channel on another of its devices runs `message:sent` with the channel as its
//      `chatId`. On Baileys it ran `message:received`, on whatsapp-web.js its `chatId` was the account's own.
//  11. `message:ack` runs after the `message:sent` of its message. On Baileys it reports no status below the stored
//      one, no receipt of the account's own devices, and no `failed` for a copy refused to one device while others can
//      still have the message.
//  12. Baileys: a message that arrives together with its own edit has the time it was sent as its `timestamp`. It had
//      that of the edit.
//  13. whatsapp-web.js: `from`, `to` and `author` name the account where they could name one of its devices
//      (`<lid>:<n>@lid`). A message comes without `contact` and `quotedMessage` when the page does not answer for them
//      within MEDIA_DOWNLOAD_TIMEOUT_MS.
//  14. Baileys: a send to a malformed id is refused at once with nothing sent, as on whatsapp-web.js ("... is not an id
//      WhatsApp accepts ...").
//  15. whatsapp-web.js: the log of a call in a group has the group as its `chatId`. It had the chat with the caller.
//      `message:ack` for a message from before WhatsApp renamed its chat to the contact's lid names the chat by the
//      lid, as the message does. It named the phone number.
//  16. `message:persisted` of a message the database took only on a later try has the row as it stands by then. An edit
//      or a deletion that came in between had been told already, and the text from before it was told last.
//  17. Baileys: the picture, video or document above the text of a business message is its `media`, and a place there
//      its `location`. The type stays `text`. A product card has its picture as `media`, as on whatsapp-web.js. Both
//      came with their text alone.
//  18. An announcement of WhatsApp itself has its picture or video in `media`, which it came without. A `location`
//      message that carries no coordinates has no `location`. On Baileys it was a place at 0, 0.
// 0.41.5 -> 0.42.0: src/core/plugins and src/modules/plugins are unchanged, and no interface member changed. Host
// behavior a plugin can observe:
//   1. whatsapp-web.js: a send that WhatsApp refuses in a channel rejects, where `messages.sendText` and
//      `messages.reply` resolved with nothing published. The plugin gets a plain `Error` with a text only.
//   2. An edit or another change of a message that WhatsApp refuses is no longer stored, nor announced to
//      webhooks and plugins: on Baileys any such change, on whatsapp-web.js an edit that could not be sent.
//   3. whatsapp-web.js: `engine.getChatHistory` of a phone number the session has no chat with, such as one
//      that is not on WhatsApp, resolves `[]`. It rejected.
//   4. whatsapp-web.js: `isReadOnly` of `engine.getGroupInfo` is `true` once the group no longer exists on
//      WhatsApp or the account has left it. It was `false` unless the group was announce-only.
// 0.41.4 -> 0.41.5: src/core/plugins and src/modules/plugins are unchanged, and no interface member changed. Host
// behavior a plugin can observe, on whatsapp-web.js where it names no engine:
//   1. A business message withheld from linked devices, such as a one-time passcode, arrives as `masked` with an
//      empty body, as on Baileys. It was dropped.
//   2. A round video note arrives as `video`, an instant photo or video as `image` or `video`, and the answer to a
//      native-flow prompt and the greeting of a Click-to-WhatsApp ad as `text`. All of them were `unknown`.
//   3. Both engines: the answer to a business's request to call is no longer delivered. It was a `text` on Baileys.
//   4. `businessOwnerJid` of a shared product ends in `@c.us`, and `mentionedIds` of `getChatHistory` holds ids. They
//      ended in `@s.whatsapp.net` and held objects of the library.
// 0.41.3 -> 0.41.4: no interface member changed. Host behavior a plugin can observe:
//   1. `storage.get` and `storage.list` reject a read that failed, as `set` and `delete` do, where they answered
//      `null` and `[]`. A stored value that is not valid JSON still reads as `null`.
//   2. Baileys names a document sent by URL after the last part of the URL's path, as whatsapp-web.js does,
//      where every one a plugin sent arrived as `file`.
//   3. Send pacing: an answer to someone who wrote first is no longer counted as a new conversation, nor refused
//      by `SEND_PACING_COLD_DAILY_CAP`, when a plugin sends it before the message it answers is stored.
//   4. An ingress route with the `standard-webhooks` scheme accepts every signature of a list joined with a comma
//      and a space, as Supabase Auth sends it while its hook secret is rotated; before, only the last of them.
//   5. whatsapp-web.js: a send whose session disconnected before its second attempt answers that the message "may
//      or may not have been sent", where it said only that the session is not connected.
// 0.41.2 -> 0.41.3: src/core/plugins and src/modules/plugins are unchanged, and no interface member changed
// for extension plugins. Host behavior a plugin can observe:
//   1. Quiet hours: `SEND_QUIET_HOURS` (zone in `SEND_QUIET_HOURS_TZ`, UTC by default) or a session's
//      `config.quietHours` refuses every send inside the window, a plugin's own included, also with
//      `SEND_PACING_ENABLED` off. The plugin gets a plain `Error` with a text only, "Sends are paused during
//      quiet hours (22:00-7:00 UTC)": the 429, its code and `retryAfterSeconds` do not cross the sandbox.
//      Nothing was sent, and neither `message:sending` nor `message:failed` fires. The rules of
//      `SEND_PACING_ENABLED` have refused a plugin's send in the same way since 0.14.0: "Daily send allowance
//      of N reached ...", "Daily allowance of N new conversation(s) reached ...", "Sends are paused after a
//      run of consecutive send failures".
//   2. `hdCopyOf` is set on both engines and for every kind of copy (HD, another encoding, the original
//      quality), where it was Baileys only and HD only. Both engines drop the copy of a status, so a status
//      video sent in two encodings is announced once.
//   3. Message kinds: Baileys delivers spoiler, group mention, question, question reply and bot messages,
//      animated stickers, channel posts that were scheduled or show their admin, and polls of the newest kind
//      as what they hold instead of as 'unknown'; a scheduled message arrives at its scheduled time. Key
//      traffic, a chat's sharing setting, an option added to a poll, the notice that a status was shared and a
//      group call no longer arrive as empty 'unknown' messages, nor count in `unreadCount` of `getChats`. On
//      whatsapp-web.js a message that WhatsApp Web cannot read and hides no longer arrives as one.
//   4. Call events (webhook events, seen through `webhook:*`): on Baileys a group call is reported by
//      `call.received` alone, `from` is the phone number when WhatsApp has reported it to the session, else an
//      `@lid`, and an outcome carries the `from` of its `call.received`.
//   5. Conversation mappings of a deleted session or plugin instance are kept for `INGRESS_RETENTION_DAYS` from
//      the deletion, where one that had not changed for that long went with the next daily prune.
//   6. A force-kill, a reconnect or an engine failure waits up to 3 s for the messages the engine had already
//      handed over, where it dropped them. An automation rule answers a photo that arrives with an HD copy once.
//      Forwarding a message Baileys holds no readable content of answers 400, not 500.
// 0.40.0 -> 0.41.2 (spanning 0.41.0 to 0.41.2): no interface member in plugin.interfaces.ts or
// whatsapp-engine.interface.ts changed for extension plugins. Host runtime behavior a plugin can observe:
//   1. `PluginCapabilityContext`: concrete-scoped enabled `PluginInstance` rows on global
//      (`sessionScoped: false`) plugins now admit `net.allowConfigHosts` for active sessions (respecting
//      `manifest.sessions` and preserving off-dispatch wildcard isolation).
//   2. Handover and conversation mappings: `AutomationRulesService` suppresses built-in auto-replies
//      (without consuming cooldown) on chats whose handover state is `'human'` or `'closed'` for any
//      installed plugin; `inheritedHandover` enforces explicit `human > closed > bot` precedence across
//      sibling aliases and `chatIdAliases` unifies `@c.us` and `@s.whatsapp.net` even without
//      `lidMappingStore`; `IntegrationRetentionService` runs
//      `ConversationMappingService.cleanupDeletedTargets({ olderThan: failuresCutoff })` at startup and
//      daily (when `INGRESS_RETENTION_DAYS > 0`, default 90 days) to prune stale mappings for deleted
//      sessions and removed/unbound instances while keeping recent mappings for re-pair rebinding.
//   3. Ingress verification, queueing, DLQ, and instance mutations: timestamp headers (`webhook-timestamp`
//      on `standard-webhooks`, `timestampHeader` on `hmac-sha256`/`shared-secret`) must strictly match
//      `/^\d+$/` and `Number.isSafeInteger`; `IngressProcessor` busy conversation-lane deferrals back off
//      exponentially with jitter from 250 ms (up to 16 s base / 32 s with jitter) and retire open
//      unclaimed DLQ rows on settlement; `UQ_integration_delivery_failures_open_delivery` deduplicates
//      open unclaimed DLQ rows across concurrent replicas (refreshing payload/error/attempts on conflict),
//      `IngressReconcilerService` snapshots pre-lookup DLQ rows and (0.41.2) filters `claimedAt` in
//      `ensureDeadLetterRow()` so actively claimed redrive rows never suppress a replacement dead letter,
//      and `PluginInstanceService.regenerateSecret()` is serialized on the per-plugin mutation chain (0.41.2).
//   4. Sandbox and storage isolation: `WorkerThreadChannel` defaults `execArgv` to `[]` and strips
//      `NODE_OPTIONS` so sandbox workers never inherit host preloads or debug flags; `PluginWorkerHost`
//      guards terminated/dead workers before `v8.deserialize()` on paced dispatches; `PluginStorageService`
//      schema-qualifies PostgreSQL `plugin_registry`/`plugin_kv` queries with schema-scoped advisory locks.
//   5. `PluginSearchProvider` (unvendored): `SearchService` intersects `query.sessionId` with caller
//      session scope and sets host-internal `callerScoped`; `PluginSearchProvider` strips `callerScoped`
//      before plugin IPC and, on session-scoped queries, clamps `total` to `inScopeCount` (0) on
//      anomalous zero-hit responses where `limit > 0 && offset < total`.
//   6. Engine and message hooks: Baileys unwraps `audioStickerMessage` envelopes to `type: 'sticker'` with
//      media/context, downloads keyless `@newsletter` channel media over HTTPS with `fileSha256`
//      verification, and moves `inboundLimiter` inside media download so non-media `message:received` hooks
//      are not head-of-line blocked; `MessageSendService` emits `message:persisted` only for surviving rows
//      and `message:deleted` only when echo-twin deletion affected a row.
// 0.39.2 -> 0.40.0: no interface member in plugin.interfaces.ts or whatsapp-engine.interface.ts
// changed for extension plugins (`EngineEventCallbacks.onInboundUnreadable` gained optional internal
// `account` and `teardown` fields for Baileys teardown recovery). Host runtime behavior a plugin can
// observe:
//   1. `ctx.storage.set` expanded argument node budget widened from 50,000 (`MAX_CAP_ARGS_NODES`) to
//      100,000 (`MAX_STORAGE_SET_ARGS_NODES`), keeping depth 32 and `PLUGIN_STORAGE_MAX_BYTES` while
//      all other capability verbs stay at 50,000 nodes.
//   2. `webhook-result` off-shape field handling: an ingress handler returning an out-of-range or
//      non-integer `status` (defaults to 200), non-string-record or over-budget `headers` (omitted),
//      or non-string / >4 MiB `body` (omitted) no longer fails an already-handled delivery with 502;
//      only a throw, timeout, or worker crash fails the delivery.
// 0.38.0 -> 0.39.2 (spanning 0.39.0 to 0.39.2): no interface member in plugin.interfaces.ts or
// whatsapp-engine.interface.ts changed. Host runtime, IPC, capability, registry, search, and webhook
// behavior a plugin can observe:
//   1. PostgreSQL HA registry & storage: `PLUGIN_REGISTRY_RESYNC_INTERVAL_MS` (`plugins.registryResyncIntervalMs`,
//      default 15000 ms, positive int <= 2147483647) drives periodic registry resync diffing (`hasPeriodicSyncDelta`);
//      config and per-session `sessionConfig` writes use row-locked `SELECT ... FOR UPDATE` transactions,
//      preserving built-in base config, comparing JSONB independent of key order, and preserving
//      `sessionConfig` / rethrowing validation errors (`CallbackRejectedError`). `PluginLoaderService` and
//      `EngineFactory` await `PluginStorageService.whenHydrated()` before boot scan/reconciliation.
//   2. NUL-byte (`U+0000`) rejection: `validatePluginManifest` rejects NUL characters in `manifest.json`,
//      `parsePluginPackage` rejects NUL bytes in archive entry paths, and `PluginStorageService` rejects
//      NUL bytes in all PostgreSQL `plugin_registry` writes (`PluginRegistryNulError`) before mutating
//      in-memory state (legacy `registry.json` import skips NUL-containing entries with a warning).
//   3. Strict capability authorization and argument validation: `CapabilityDispatcher.assertAuthorized`
//      checks `CAPABILITY_VERB_PERMISSION` on the manifest synchronously before send dedup or digesting;
//      `capability-router.ts` and capability facades reject non-string defined `storage.list` `prefix`,
//      invalid `net.fetch` URL/init (`validatePluginNetInit`: plain object, string `method`, plain
//      string-record `headers`, string or `Uint8Array` `body`, string `sessionId`), invalid
//      `conversation.send` envelopes (`validateConversationSendEnvelope`: plain object, required non-empty
//      string `sessionId`, string optional fields, plain object `source` with optional string
//      `provider`/`externalConversationId`), and non-plain `mappingKey` objects.
//   4. Per-plugin `net.fetch` concurrency cap: `MAX_INFLIGHT_FETCHES_PER_PLUGIN = 8` within the global
//      `MAX_INFLIGHT_FETCHES = 16` cap. Exceeding the per-plugin limit throws
//      `too many concurrent net.fetch calls for plugin <id> (max 8); retry shortly`.
//   5. `ctx.storage.set` pre-check: `serializePluginStorageValue` / `estimateMinJsonBytesOrThrow`
//      rejects binary values (`Buffer`, `ArrayBuffer`, `TypedArray`, `SharedArrayBuffer`, `DataView`) and
//      boxed primitives (`String`, `Number`, `Boolean`, `BigInt` objects) upfront, separates omitted-property
//      caps from real JSON bytes, and accounts compact JSON (`JSON.stringify(value)`) bytes against
//      `PLUGIN_STORAGE_MAX_BYTES`.
//   6. Sandbox IPC & lifecycle hardening: `PluginWorkerHost` enforces visited-node (50,000, counting each
//      primitive/array/object with object keys free and shared references counted on each visit), depth
//      (32), and expanded-byte (4 MiB general; 128 MiB for `net.fetch` and `conversation.send`; `Infinity`
//      bytes with the 50,000-node and depth-32 bounds for `storage.set`; `max(4 MiB, dispatchedBytes + 4 MiB)`
//      for `hook-result`)
//      limits on `cap`, `hook-result`, `search-result`, and `webhook-result` headers (counting extra array
//      properties and `ArrayBuffer` slices). Streaming `computeSendArgsDigest` (10,000 nodes, 32 depth)
//      bounds webhook send dedup hashing. `worker-hooks.ts` drops `hookOriginStore` (`originHook` on `cap`
//      is a legacy ignored wire field) and omits `data` from `hook-result` unless a handler returned
//      non-undefined `data` that modified it. `webhook-result` requires integer `status` in 100..599,
//      plain string-record `headers`, and string `body` <= 4 MiB (invalid replies resolve
//      `{ ok: false, status: 502, error: 'malformed webhook-result: ...' }`). Webhook dispatch deadlines use
//      monotonic `performance.now()`; `dispatchHook` fails fast (`{ continue: true }`) when dead or
//      terminated; `terminate()`/`handleExit()` drain parked `pacedRoomWaiters` and `pacedTurns`; and
//      `PluginLifecycle.notifyConfigChange` catches and logs `onConfigChange` rejections.
//   7. `PluginSearchProvider` and `DeliveryPreflight`: `PluginSearchProvider` bounds raw hits scanned
//      (`limit` unscoped, `max(limit * 10, 1000)` when `sessionIds` scoped) and whitelists only documented
//      `SearchResults` / `SearchHit` fields (`pickSearchHit`); `DeliveryPreflight` checks expanded JSON
//      bounds (`checkExpandedJsonBounds`) before `JSON.stringify`, retrying `shedInlineMedia(..., 0)` if
//      over `webhook.maxPayloadBytes`.
// 0.37.0 -> 0.38.0: `IncomingMessage` adds optional `adReferral?: AdReferral` (Baileys only),
// `plugin-manifest.ts` caps `manifest.id` at 120 characters, `plugin-net.ts` matches `net.allow`
// entries case-insensitively, and Baileys moves from 7.1.1 to 7.2.0. Hook names, capability
// signatures, sandbox protocol messages and the 15 dashboard i18n locales are unchanged. Host
// behavior a plugin can observe:
//   1. `IncomingMessage.adReferral?: AdReferral` (Baileys only): set on a message sent by tapping a
//      Meta Click-to-WhatsApp ad or promoted Facebook post (`sourceType` tells `ad` from `post`).
//      Sender-supplied and unverified; carried on own-sends written from an ad too (read with
//      `fromMe`), and stripped on revoked messages.
//   2. `manifest.id` is rejected above 120 characters (`MAX_PLUGIN_ID_LENGTH = 120`, matching the
//      `varchar(120)` column in `plugin_registry` and `plugin_kv`).
//   3. `PluginStorageService` and `PluginWorkerHost`: local KV writes run on a per-plugin async
//      `fs.promises` queue that drains on teardown/uninstall and enforces symlink/realpath
//      containment; opt-in `MAIN_DATABASE_TYPE=postgres` stores `plugin_registry` and `plugin_kv`
//      in PostgreSQL with Redis pub/sub HA sync. Worker `storage.*` calls arriving while active
//      capability calls are at `maxInFlightCaps` (32) queue FIFO up to `maxInFlightCaps * 2` (64
//      total active + unsettled + queued) instead of throwing immediately, and queued `storage.*`
//      calls belonging to a timed-out webhook dispatch are evicted with the timeout error.
//   4. Webhook retry send dedup (`sendSeqByHash`) keys per-delivery send sequence by deterministic
//      payload hash and coalesces concurrent callers waiting on the same in-flight send without
//      bypassing TTL.
//   5. Wildcard (`*`) integration instances: when any enabled wildcard instance exists, base
//      `plugin.config` is withheld from concrete instances (and from wildcard instances when more
//      than one enabled wildcard exists) during ingress dispatch and `ctx.net.fetch`
//      `allowConfigHosts` resolution; disabling, deleting, editing or narrowing a wildcard instance
//      retracts both secret and non-secret projected keys from base `plugin.config`.
//   6. Baileys outbound image guard: `conversations.send` with `type: 'image'` (and REST image,
//      product, album and image-status sends) rejects SVGs and images over 50M pixels with `400`
//      before writing to the socket. Baileys 7.2.0 also preserves `429` throttling errors on sends.
// 0.36.0 -> 0.37.0: no interface member this file tracks, hook name, sandbox protocol, manifest, plugin
// loader, ingress dispatch, or i18n change: src/core, src/modules/plugins and src/modules/integration are
// unchanged, and the engine interface adds only `ChatUpdateEvent` and engine-internal callbacks. Baileys
// moves from 7.0.0-rc14 to 7.1.1. Host behavior a plugin can observe:
//   1. Baileys sends (`messages.sendText`, `messages.reply`, `conversations.send`): one whose recipient
//      lookup WhatsApp never answers fails within a minute with a 503 saying nothing was sent ("WhatsApp did
//      not answer a lookup of the recipient the send depends on"). One a reconnect or stop cut short before
//      anything was written answers its own not-sent error ("The WhatsApp connection closed before the
//      message was sent", that lookup error, or the 429 throttle 503), where it answered the 409 saying the
//      message "may or may not have been sent"; one cut short once the write may have started still answers
//      that 409. `message:failed` carries the same text in `error`.
//   2. Baileys inbound media: 7.1.1 refuses a file that fails its MAC check or is cut short, and a download
//      redirected off WhatsApp's media hosts, so such a message arrives with the `omitted` marker (the
//      failed-download cause on `media.omitted`), where its bytes could be delivered before.
//   3. `engine.getChats`: whatsapp-web.js no longer lists a chat deleted on the phone or through the API as
//      an empty chat, Baileys keeps one deleted while unlinked out of the list after a relink or a restart,
//      and Baileys lists a chat with the mute, pin and archive a newly linked account syncs for it.
//      `ChatSummary` is unchanged.
//   4. `chat.update` (a chat's mute and archive state) is a new webhook and WebSocket event on both engines,
//      delivered to `*` webhooks too, so a `webhook:before` handler and the later `webhook:*` hooks of its
//      deliveries can see that event name. It is not a hook.
// 0.35.0 -> 0.36.0: no interface member, hook name, sandbox protocol, manifest, ingress dispatch, or i18n
// change. Host behavior a plugin can observe:
//   1. `message:sending`, `message:persisted` and `message:failed` carry a send's chat id as it is filed
//      (trimmed, lower-cased, without a `:` or `.0` suffix, a hosted id as its account's `@c.us` or
//      `@lid`), where they carried it as the request wrote it. A failed forward's `input` names its chats
//      `fromChatId` and `toChatId`, as before. `message:received` and `message:sent` are still built from
//      the engine's own events.
//   2. A phone id with a `.` or `_` in its user part besides the `.0` agent suffix names no number, and
//      `checkNumberExists` answers false for a group, channel or privacy id without asking WhatsApp.
//   3. Uninstalling a plugin deletes its conversation mappings with its storage.
//   4. A session-scoped plugin that stops running on a session where none of its instances (enabled or
//      not) is bound has its `human` and `closed` takeovers there set back to `bot`, at the change and at
//      each start, and they stay so when it returns (a session another node holds on a live lease is
//      left alone). A takeover keeps other plugins from a chat only while the plugin holding it is
//      installed.
// 0.34.0 -> 0.35.0 (through 0.34.1): no interface member, hook, sandbox, manifest, ingress, or i18n
// change. Engine behavior a plugin can observe:
//   1. Media by URL (`conversations.send` with `mediaUrl`) follows up to five redirects from 0.34.1, each
//      hop checked by the SSRF guard as the first URL is; a longer chain, an https to http hop (unless
//      PLUGIN_DOWNLOAD_ALLOW_INSECURE_REDIRECTS=true) or a Location carrying credentials is refused with a
//      fixed 400. Every earlier host refused any redirect, so an attachment link that redirects (Chatwoot's
//      Active Storage links do) never sent. `net.fetch` still refuses every redirect.
//   2. whatsapp-web.js refuses, with a 400 and nothing sent, an id its page could not build, including a
//      phone id whose digits can be no number with its country code (a leading 0 or 10, fewer than 5 or
//      more than 20 digits); ids handed to it are trimmed and lower-cased, and `checkNumberExists` asks
//      about a number's digits only. Baileys still asks WhatsApp about such digits but no longer waits on a
//      LID lookup first, so a send to one that holds no account fails at once.
// 0.33.0 -> 0.34.0: no plugin runtime, sandbox, manifest, ingress, or i18n change. Two optional fields
// added on `IncomingMessage` (Baileys only) plus album-send hook behavior:
//   1. `IncomingMessage.album?: { id: string; index?: number }`: set on Baileys for photos/videos in a
//      WhatsApp album (MEDIA_ALBUM). `id` is the album header's message id (the header carries no content
//      and is neither stored nor announced); `index` (0-based) is set only on photos of an album sent by
//      this gateway. Stored in `metadata.album` on the persisted DB row (`message:persisted`).
//   2. `IncomingMessage.hdCopyOf?: string`: set on Baileys on an HD dual-upload copy of a photo or video
//      (HD_IMAGE_DUAL_UPLOAD / HD_VIDEO_DUAL_UPLOAD), holding the id of the message it copies, which arrives
//      under its own id. Carried on `message:received`, `message:sent`, and
//      persisted in `metadata.hdCopyOf`. A consumer that wants each picture or video once skips any
//      message carrying `hdCopyOf` (deduping on `msg.id` alone does not suppress it). Copies of other kinds,
//      and all copies on whatsapp-web.js, arrive unmarked until 0.41.3.
//   3. Album sends (`POST /api/sessions/:sessionId/messages/send-album`, Baileys only): `message:sending`
//      runs once per photo with `type: 'image'` and a single send-image input before anything goes out
//      (a veto blocks the whole album with HTTP 400); `message:failed` fires once with `type: 'album'`
//      and `input: { chatId, items }` when the engine fails before any photo starts, or with
//      `type: 'image'` and that photo's input when a photo fails after the header went out; each sent
//      photo emits both `message:sent` (`album: { id, index }`) and `message:persisted` (`metadata.album`
//      with `{ id, index }`). Inbound and linked-phone albums carry `album: { id }` without `index`.
//   4. Sending-gate rule (documented in 0.34.0, enforced since 0.32.0): a `message:sending` handler can
//      rewrite content but cannot retarget a send (caller `chatId`, `toChatId`, `fromChatId`,
//      `quotedMessageId`, `messageId`, and status `options.recipients` are restored or stripped).
//   5. Host/engine-internal only (not on the sandbox capability router): `IWhatsAppEngine.sendAlbumMessage`,
//      5 s paged group-list cache, `watchdog_probe_slow` liveness warning, and Puppeteer 25.19.0 / Chrome 158.
// 0.32.1 -> 0.33.0: NO interface member changed — the whole delta is runtime behavior. Three changes a
// plugin can observe:
//   1. `message:persisted` and `message:deleted` are now PACED events for a sandboxed plugin: the host
//      dispatches them at most 16 at a time (half the 32-capability-call bound), those naming the same
//      stored row in the order they were fired, and does NOT hold the hook chain for the result — the
//      chain always sees {continue:true}, so a returned `data` or `continue:false` on these two events
//      is dropped by the bridge. Up to 10,000 dispatches or 64 MiB of serialized payloads may wait per
//      event tally; past that a `message:persisted` is refused and lands on the plugin's health surface
//      as "hook dispatch refused". A plugin that mirrors each persisted message through capability
//      calls no longer loses most events of a reconnect backlog or a cleared chat — that is the fix —
//      but a handler doing more than ~2 concurrent capability calls can still hit the inflight bound.
//   2. When an ingress webhook dispatch hits its timeout, the host now rejects the handler's in-flight
//      capability calls with the dispatch timeout instead of leaving them unanswered; previously 64
//      such abandoned calls wedged the worker's unanswered-call bound and every later call was held.
//   3. Sends and message targeting now follow the engine's RESOLVED chat id: a send to a number
//      WhatsApp holds under other digits (e.g. a Brazilian mobile with or without its ninth digit) or
//      under an @lid is stored under the resolved id, so a `message:sent` row's `chatId` may differ
//      from the chatId the caller named. Revokes, edits, reactions, receipts and history tombstones
//      also reach a row a `message:received`/`message:sent` handler refiled under another chat — and
//      such a row that was deleted is re-delivered to the hook as an empty `revoked` placeholder.
// 0.31.0 -> 0.32.1 (spanning 0.32.0 and 0.32.1):
//   1. Pre-egress hooks (HOOK_PRE_EGRESS_FAIL_CLOSED) can run fail-closed, `sending-gate.ts` pins egress
//      routing to the session chosen before send, and HookManager suppresses message:sent echoes
//      asynchronously across worker hops.
//   2. Inbound webhook dispatches clamp capability deadlines to INGRESS_DISPATCH_TIMEOUT_MS (5 s) and
//      deduplicate send calls per delivery across ingress retries.
//   3. Capability calls support host-side AbortSignal cancellation, workers answer a 30 s idle liveness
//      probe (ping/pong), plugin ZIP upload caps multipart parts at 1, and configUi CSP uses
//      `script-src 'unsafe-inline'` (no external scripts).
//   4. PluginNetRequestInit adds optional `sessionId` for off-dispatch background timers to resolve
//      `allowConfigHosts` against an active concrete session (ignored during active hook/webhook
//      dispatches). Floated promises started inside a concrete-session hook retain host-scoped
//      `netScopeId` for `net.fetch`, while worker `dispatchId`/`inFlight` clear synchronously before
//      `hook-result` / `webhook-result` is posted. Both came with 0.32.1: on 0.32.0 the work a handler leaves
//      running when it returns can be refused: a capability call made just as it returns ("unknown or expired
//      dispatch context") and every later fetch to a configured host ("may not fetch").
// 0.30.0 -> 0.31.0 (spanning 0.30.1, 0.30.2, 0.30.3 and 0.31.0):
//   1. ChatSummary (ctx.engine.getChats): `name` is '' for a Baileys chat held under a privacy id (@lid) that has
//      no saved, verified or push name (0.31.0; it was the id's own digits before), every Baileys chat name is
//      trimmed, and a new optional `phone` carries the number's digits when the session can map the id (Baileys
//      only). Title such a chat by `phone`, else by `id`. A Baileys contact whose only name is its privacy id's
//      digits no longer reports them as pushName or name either, so those can now be absent where they were digits.
//   2. ctx.mappings.get / getByProvider return the handover the plugin instance holds for the chat across its @lid
//      and phone rows (0.30.2): 'human' outranks 'closed', which outranks 'bot'. providerConversationId, sessionId
//      and chatId are those of the row that was asked for.
//   3. ctx.engine.getChatHistory reports a message deleted for everyone ('revoked') under the id of its stored row,
//      the id the plugin was handed live (0.30.3), where it carried the id of the delete notice.
//   4. ConversationSendEnvelope.linkPreview: left out, or anything but a boolean, takes the session's `linkPreview`
//      config default when one is set (0.30.3).
//   5. ctx.storage refuses a key that holds a lone UTF-16 surrogate (half an emoji left by `slice`): `set` and
//      `delete` reject it as an unsafe key and `get` answers null (0.31.0). A plugin's own manifest.json and
//      package.json are no longer reachable through the keys './manifest', './package' or a spelling the
//      filesystem folds to them.
//   6. Install and update run the ingress manifest checks (0.31.0): `ingress` must be a list, an hmac-sha256
//      `contentTemplate` a string, and `header`, `timestampHeader` (hmac-sha256 and shared-secret routes),
//      `dedupHeader` and `conversationId.header` strings. The boot scan refuses the same manifests, and an update
//      the host refuses is answered 400 before the running plugin is stopped.
//   7. Worker bounds (0.31.0): `ctx.logger` lines are limited to 198 per 10 s (the rest are dropped inside the
//      worker), at most 64 capability calls are unanswered at once (a call past that is held in the worker, and
//      refused only when 10000 are held), and a send (`ctx.messages.sendText`, `ctx.messages.reply`,
//      `ctx.conversations.send`) still held after the hook handler that made it has returned is refused. The host's
//      own bound of 32 concurrent calls is unchanged.
//   8. Sends (0.31.0): a send whose first attempt had already run can answer a 409 without a code that says the
//      message "may or may not have been sent", where every such 409 used to read as safe to retry. A
//      whatsapp-web.js page reload answers 409 with code ENGINE_PAGE_RELOADING and retryAfterSeconds, and its text
//      changed to "Retry every few seconds: this can last a few minutes.". A plugin sees only the message text of
//      either, never the code.
//   9. Messages: a whatsapp-web.js message that shares several contacts carries their vCards, newline-joined, in
//      `body` where it arrived empty (the type stays 'contact'). Entries WhatsApp Web keeps in a chat that nobody
//      sent (group notices, album headers) are no longer announced as empty 'unknown' messages on whatsapp-web.js,
//      nor a partly decrypted message with no content on Baileys. With STORE_EPHEMERAL_MESSAGES=false (default
//      true) a message of a disappearing-messages chat is never persisted and never reaches message:received.
//  10. Host-internal, not on the sandbox capability router or plugin hooks: the SSRF guard also refuses the
//      documentation and benchmarking address ranges for ctx.net.fetch, a media, plugin or webhook url that carries
//      credentials is refused, and Baileys reports `poll.vote` (a webhook event, not a hook).
// 0.29.1 -> 0.30.0:
//   1. Baileys inbound media stream fix (#2034): `scripts/patch-baileys-media-stream.js` wraps Axios's
//      response stream in `getHttpStream` so Baileys v7 decrypts inbound media instead of failing every
//      download and falling back to `media.omitted: true`.
//   2. Engine-internal additions (not on the sandbox capability router or plugin hooks):
//      `AccountRestriction.kind` gained `'passkey_required'`, and `onReconnecting` /
//      `session.reconnect_loop` gained `ReconnectContext` (`stage?: ConnectionCloseStage`,
//      `reason?: string`).
// 0.29.0 -> 0.29.1:
//   1. IncomingMessage gained `isForwarded?: boolean` and `forwardingScore?: number` (#2029): set on
//      `message:received` and `message:sent` by both engines and on `getChatHistory` by whatsapp-web.js
//      when the sender forwarded the message (`isForwarded: true`; `forwardingScore` only when `> 0`,
//      absent otherwise). Both fields are stripped by `deletedPlaceholder` when a message arrives already
//      deleted (`type: 'revoked'`).
//   2. Engine startup fixes: whatsapp-web.js pins the next settled WhatsApp Web build from the same
//      registry read when a build serves the logged-out landing page (#1997); Baileys seeks stored chat
//      names by chat rather than scanning every incoming message of the session on startup.
// 0.27.0 -> 0.29.0 (spanning 0.27.1, 0.28.0 and 0.29.0):
//   1. PluginIngressRoute gained `dedupBodyMismatchAsNew?: boolean` (0.28.0, validated as boolean at
//      manifest load). When true, a delivery whose deliveryId matches a stored event with a different
//      payloadHash is persisted under `${deliveryId}:${payloadHash}` as a new event while
//      `req.deliveryId` passed to the handler remains the original `providerDeliveryId`.
//   2. Query-borne ingress `verified` verdict (0.27.1): no signature scheme signs the query string or
//      HTTP method, so on `hmac-sha256` and `standard-webhooks` an empty body with a non-empty query
//      reaches the handler with `req.verified === false` (even when replaying a stored event recorded as
//      verified by an earlier release).
//   3. Queued ingress webhook dispatch timeout (0.28.0): inline dispatch stays at 5 s
//      (`INGRESS_DISPATCH_TIMEOUT_MS`), while queued dispatch via `IngressProcessor` gets
//      `Math.min(25000, simulateTypingMaxMs + 5000)` (10 s by default, capped at 25 s).
//   4. PluginStorage 184 UTF-8 byte key limit (0.28.0): `ctx.storage.set` rejects keys exceeding 184
//      UTF-8 bytes (`Plugin storage key exceeds 184 UTF-8 bytes`) so the base64url-encoded `key-*.json`
//      filename stays within 255 bytes.
//   5. Sandbox host & manifest hardening (0.28.0): `healthCheck` requires `healthy === true`;
//      `dropMalformedDisplayFields` strips non-string `description`, `author`, `provides` items and
//      `i18n` text fields at load; `isPluginActiveForSession` checks `sessionScoped === false`
//      explicitly; search-provider registration is capped at one declaration per worker; and the
//      production Docker image drops `typescript` and `ts-node` at runtime.
//   6. Engine & message behavior (0.28.0 / 0.29.0): whatsapp-web.js no longer emits system notices
//      (`E2E_NOTIFICATION`, `NOTIFICATION_TEMPLATE`, `NOTIFICATION`, `BROADCAST_NOTIFICATION`,
//      `GROUP_NOTIFICATION`, `PROTOCOL`, `DEBUG`) as `unknown` messages on `message:received`,
//      `message:sent`, or `message:ack`; Baileys emits `delivered` and `read` on `message:ack` for
//      outbound group messages once all members receive/read them; Baileys `getChats` after restart
//      includes chats from stored messages with group timestamps and contact pushnames; Engine-only
//      additions (`getMessageReceipts` in 0.27.1, `getContactLid` and `deleteMessage` resolved id in
//      0.28.0) are host-internal and not on the 19-verb sandbox capability router.
// Unlike the ranges below, 0.23.4 → 0.23.6 moves the plugin runtime itself. 0.23.5 changed only message
// content and one ingress redaction; the rest is 0.23.6. Each item is recorded below where it belongs:
//   1. Hook results: from 0.23.6 message:received / message:sent adopt only a plain object with string
//      id and chatId, and webhook:before only a plain-object payload; anything else, null included, is
//      skipped. See HookResult.data.
//   2. Hook order: from 0.23.6 a sandboxed plugin's handlers for one event run as one host-side chain at
//      the lowest priority any of them asked for, and a non-finite priority counts as 100. See
//      PluginContext.registerHook.
//   3. Ingress: 0.23.6 refuses more manifests at load, honors a declared ack Content-Type of
//      application/json or text/plain, answers a re-delivery with the route's ack, adds Retry-After on
//      the preflight 503, reads `dedupOn` and flattens repeated query values. 0.23.5 redacts a
//      shared-secret route's credential header. See PluginManifest.ingress, IngressResponseContract,
//      PluginIngressRoute and WebhookRequest.
//   4. Messages: 'order' / 'product' types with their `order` / `product` fields (0.23.5, both engines;
//      Baileys also fills `body`), `button` / `buttons` with Baileys button, template and list replies
//      typed 'text' (0.23.6, Baileys only), Baileys delivering after reconnect what WhatsApp queued
//      during a disconnect (0.23.6) and dropping an inbound re-delivery before message:received (0.23.6),
//      and the Baileys streaming-abort `sizeBytes` (0.23.5). See IncomingMessage.
//   5. session:created: from 0.23.6 the payload is the session as the REST API returns it, without the
//      stored proxyUrl or config blob. This file does not type that payload.
// The sandbox protocol gained an `inFlight` event list that the worker runtime fills itself. What a
// plugin sees is narrower re-entrancy: from 0.23.6 only a capability call made from inside a hook
// dispatch is guarded, so a send from an ingress handler or a timer runs every plugin's hooks even while
// one of this plugin's dispatches is pending. From 0.26.0 the guard also ends with the dispatch, so a send
// a handler schedules from a timer or a detached promise after it returned runs every plugin's hooks;
// only a dispatch that overran the 5 s budget stays guarded until the worker answers it or exits (the 32
// newest such claims per worker).
// 0.26.0 -> 0.27.0 did not add or remove any interface member: plugin.interfaces.ts updated the dedupOn
// comment (empty-body deliveries with query parameters hash req.method and the sorted query), while
// hook.interfaces.ts, hook-results.ts, sandbox/protocol.ts and the worker files are unchanged. Behavioral
// and payload-content changes:
//   1. message:ack fires only for outbound messages (fromMe) on both engines, and Baileys drops receipts
//      whose chat does not match the stored message's chat.
//   2. message:persisted fires again when an edit changes a stored message's text.
//   3. message:sending and message:failed report bulk voice notes (audio with ptt: true) as type 'voice'
//      instead of 'audio', matching single voice sends.
//   4. IncomingMessage.quotedMessage.body on Baileys unwraps disappearing, view-once, edited and
//      document-with-caption envelopes and extracts native-flow reply labels, matching live messages.
//   5. Config saved while onLoad/onEnable is running is pushed to the worker via onConfigChange as soon
//      as onEnable finishes, and non-object configSchema.properties/items entries are stripped at load.
// 0.25.0 → 0.26.0 did not move the plugin contract: plugin.interfaces.ts changed one comment (a secret is
// removed by `null`), worker-hooks.ts gained an internal `error` field, and hook.interfaces.ts,
// hook-results.ts, sandbox/protocol.ts and the other worker files are unchanged. What the engine interface
// gained is left out ON PURPOSE because no hook or capability carries it: PollVoteEvent / onPollVote and
// MessageReceiptEvent / onMessageReceipt feed the `poll.vote` and `message.receipt` webhook and socket events
// (a `webhook:before` handler now sees those two event names), `IncomingMessage.originalBody` is removed
// before the hooks run, and the `authors` argument of `sendSeen` and `contactPhoneLookupPersistence` are
// engine internals. What changed in CONTENT: a message delivered already deleted reaches
// `message:received` and `message:sent` as an empty `revoked` placeholder (see IncomingMessage).
// The 0.23.3 → 0.23.4 diff over src/core/plugins/ and src/core/hooks/ is EMPTY, file for file, so the
// contract itself did not move; the whole delta lives in the engine interface and reaches a plugin as
// payload CONTENT. Two items, both recorded below where they belong rather than only here:
//   1. ChatSummary gained archived/pinned/muted (REQUIRED host-side) and muteExpiration (optional).
//      They ride out of `engine.getChats` unreshaped. See ChatSummary for why this file keeps all four
//      optional while the host makes three of them required.
//   2. A FAILED inbound media download now emits the `omitted` marker on BOTH engines instead of
//      dropping the `media` field. Nothing in this file changed shape for it, but the cause list on
//      `IncomingMessage.media.omitted` did, and a plugin that reads a present `media` as "there was
//      media" now takes that branch for one more reason. See that note.
// The 0.20.0 → 0.23.3 diff over the four plugin-runtime sources is EMPTY. The engine interface gained
// only optional trailing parameters (mentions on replyToMessage/editMessage, messageIds on sendSeen),
// none of them reachable from a plugin: the sandbox capability router is a 19-verb allowlist carrying
// neither verb. The one plugin-visible change in that range is BEHAVIORAL and lives in the engine
// adapter rather than the contract. 0.23.2 made the Baileys body extractor fill `body` for polls,
// shared events, business button replies and contact cards, matching what whatsapp-web.js has always
// returned. See the `IncomingMessage.body` note below: it invalidated the guard this file used to
// recommend, and five shipped plugins had followed that recommendation.
// The 0.23.3 alignment also closed nine SILENT OMISSIONS in PluginManifest, every one of them typed by
// the host and riding the index signature below as an unknown extra: description, author, homepage,
// repository, license, dependencies, peerDependencies, provides and requires. Most are set by every
// manifest in this repo, and the host returns description, author and provides on GET /plugins, so a
// typo in one of those blanks a dashboard card and nothing complains.
// The 0.19.0 → 0.20.0 diff over those files was empty too; 0.20.0's plugin-facing changes lived
// elsewhere (the production #sha256 pin on URL installs in plugin-download.ts, ingress text/plain
// reflections, credential-dir modes) and none of them altered a member this file tracks. The 0.14.5 → 0.19.0 diff
// over those files changes no member this file tracks either: the one behavioral
// addition in that range — the "storage:use" gate on ctx.storage — was already vendored above. That
// alignment also fixed two SILENT OMISSIONS that had survived every earlier pass: `manifest.sdkVersion`
// and the typed `manifest.ingress` route (with IngressSignatureSpec / IngressResponseContract), both
// shipped by the host since 0.7.18. A manifest field this file doesn't type is a field nothing checks —
// which is how a numeric sdkVersion ("1" → 1) reached main and crashed the host's load-time validation.
//
// ⚠️ "verified field-by-field" is a HAND check, and nothing enforces it — this repo ships separately
// and cannot import from core. It has been wrong before: the v0.14.0 alignment silently omitted six
// host fields, four of which predated it by several minor versions, and every one of them was an
// unannounced gap rather than a deliberate narrowing. When re-aligning, diff MEMBER BY MEMBER against
// the files named above and annotate anything left out, so a future reader can tell an omission
// from a decision.
//
// v0.7 surface: `ctx.net.fetch` (host-proxied, SSRF-guarded outbound HTTP — gated by the
// "net:fetch" permission + manifest `net.allow` host allowlist), and the manifest fields
// `sessionScoped` (per-session activation; ctx.config is the resolved per-session slice), `net`, and
// `configUi` (a sandboxed-iframe config editor). The richer `configSchema` field set (textarea + enum
// select, array/items, object/properties, min/max/pattern — see PluginConfigField) is plain manifest
// JSON — the plugin still reads `ctx.config` as `Record<string, unknown>` and validates defensively.
//
// Host bounds a plugin cannot see from the types (host-side, re-checked at v0.31.0; the log and pending-call
// bounds are applied inside the worker first):
//   30 s per lifecycle phase (onLoad/onEnable/onDisable/onUnload) and per capability call, except
//   the send verbs (ctx.messages.sendText / ctx.messages.reply / ctx.conversations.send) at 120 s;
//   5 s per hook dispatch (overrun -> the host fails OPEN with {continue:true} and drops your result,
//   except on pre-egress events `message:sending` / `webhook:before` when `HOOK_PRE_EGRESS_FAIL_CLOSED=true`);
//   5 s per inline ingress webhook dispatch, or Math.min(25000, simulateTypingMaxMs + 5000) (default
//   10 s, max 25 s) for queued ingress webhook dispatch (0.28.0+); 5 s for healthCheck (an overrun is
//   reported unhealthy, not hung);
//   32 concurrent capability calls per plugin (the 33rd throws, except `storage.*` calls which from 0.38.0
//   queue FIFO up to 64 total active + unsettled + queued and are evicted on webhook dispatch timeout),
//   and at most 64 unanswered ones per worker (the worker holds the rest, up to 10000, and refuses a send
//   still held after its hook handler returned);
//   8 concurrent net.fetch calls per plugin within the global cap of 16 shared across all plugins and workers;
//   50 MiB total ctx.storage per plugin, and 184 UTF-8 bytes max per storage key on set() (0.28.0+);
//   10 MiB net.fetch response body;
//   256 MB worker heap, while the `media.data` of one inbound file can be 67 MiB of base64 (the default inbound
//   cap of 50 MiB), so a plugin that keeps messages while it works has to bound them;
//   198 log lines / 10 s (the worker drops the rest), 8 KiB per line.

export type HookEvent =
  | 'session:created' | 'session:starting' | 'session:ready' | 'session:qr'
  | 'session:disconnected' | 'session:error' | 'session:deleted'
  // From host 0.27.0, message:ack fires only for outbound messages (both engines) and drops foreign-chat
  // receipts on Baileys (and from 0.28.0 Baileys emits delivered/read for outbound group messages once
  // all members receive/read them); message:persisted also re-fires when an edit changes a stored
  // message's text; message:sending / message:failed report bulk voice notes (audio with ptt: true) as
  // type 'voice'; from 0.28.0 whatsapp-web.js no longer emits system notices as 'unknown' messages; and
  // from 0.34.0 a Baileys send-album failure before the first photo starts emits message:failed once with
  // type 'album' and input { chatId, items } (after the header goes out, a failing photo emits type 'image').
  | 'message:received' | 'message:sending' | 'message:sent' | 'message:failed' | 'message:ack' | 'message:persisted'
  // v0.11.0: emitted when the host deletes a redundant echo row during send reconciliation. The payload
  // is `{ sessionId, message }` where `message` is the host's persisted DB row — NOT an IncomingMessage.
  // v0.33.0: `message:persisted` and `message:deleted` are PACED for a sandboxed plugin — dispatched at
  // most 16 at a time, in order per stored row, and the hook chain does not wait for the result, so a
  // returned `continue:false` or modified `data` on these two events is ignored. Past 10,000 queued
  // dispatches or 64 MiB of queued payloads per event, a dispatch is refused and recorded on the
  // plugin's health surface.
  | 'message:deleted'
  | 'webhook:before' | 'webhook:queued' | 'webhook:delivered' | 'webhook:after' | 'webhook:error'
  | 'ingress:error';

export interface HookContext<T = unknown> {
  event: HookEvent;
  data: T;
  sessionId?: string;
  timestamp: Date;
  source: string;
}

export interface HookResult<T = unknown> {
  /**
   * `false` stops the remaining handler chain — nothing more.
   *
   * On a NOTIFICATION event (`message:received`, `message:sent`, `session:*`, …) that means you claim
   * the event against sibling plugins only: the host still persists the message, still dispatches it
   * to webhooks, and still pushes it over the websocket. Use it for "I answered this, don't let
   * another bot answer too" — never to hide an event.
   *
   * It is a real VETO only on the two pre-action events: `message:sending` (blocks the send; the API
   * caller gets HTTP 400 "Message sending blocked by plugin") and `webhook:before` (cancels that one
   * webhook delivery).
   */
  continue: boolean;
  /**
   * Modified data, threaded to the next handler and applied by the host. Omit it to leave the payload
   * alone. From host 0.23.6 a result is adopted only when the event can use it: on `message:received` /
   * `message:sent` a plain object with string `id` and `chatId`, on `webhook:before` an object whose
   * `payload` is a plain object. Anything else, `null` included, is skipped and the chain keeps the last
   * usable value, between plugins and between one sandboxed plugin's own handlers alike. Hosts up to
   * 0.23.5 adopted any non-undefined value, `null` included, and a `null` on `message:received` /
   * `message:sent` lost that message from history, webhooks and the websocket.
   */
  data?: T;
  /**
   * A returned Error is serialized and recorded on the plugin's health surface whether `continue` is
   * `true` or `false` (`worker-hooks.ts` reads `error` before stopping on `continue: false`).
   * A thrown error is also recorded; the host keeps the remaining hook chain running unless
   * `HOOK_PRE_EGRESS_FAIL_CLOSED=true` is set on `message:sending` or `webhook:before`.
   */
  error?: Error;
}

// Returning a plain (non-promise) result is accepted — the worker awaits either form.
export type HookHandler<T = unknown> = (ctx: HookContext<T>) => Promise<HookResult<T>> | HookResult<T>;

export interface PluginLogger {
  log(message: string, meta?: Record<string, unknown>): void;
  debug(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, error?: unknown, meta?: Record<string, unknown>): void;
}

/**
 * Per-plugin key/value storage. Needs the "storage:use" permission — all four verbs assert it, so an
 * undeclared plugin is denied at the first call rather than at load. It was ungated until OpenWA gated
 * it (core `plugin-capability-context.ts` `buildStorageCapability`); declaring it is inert on an older
 * host, which is why a plugin should declare it now rather than when its host is upgraded.
 *
 * One JSON file per key under `<dataDir>/plugins/<pluginId>/`, so key COUNT is a real cost, not just
 * key size:
 *
 * - `set` REJECTS once the plugin's directory would exceed 50 MiB ("storage quota exceeded"), and from
 *   host 0.28.0 also rejects any key longer than 184 UTF-8 bytes ("Plugin storage key exceeds 184 UTF-8
 *   bytes") so the base64url-encoded `key-*.json` filename fits within 255 bytes. Up to
 *   0.25.x the quota was measured by a synchronous readdir + stat of every key on EVERY write, so a
 *   plugin that wrote one key per message paid O(keys) syscalls per message, on the host's event loop;
 *   0.26.0 keeps a running total (one scan to seed it, one stat per write). Hosts below 0.26.0 stay
 *   supported, so prefer bucketed keys (one key per session per hour holding a map) over one key per message, and
 *   always handle a rejected `set` — dropping it silently turns a full quota into lost data.
 * - A key that holds a lone UTF-16 surrogate (half an emoji, left by cutting text with `slice`) is refused as an
 *   unsafe key from host 0.31.0: `set` and `delete` reject it and `get` answers null. Cut by UTF-8 bytes, and
 *   drop a trailing high surrogate, as the key helpers in this repo do.
 * - Hosts up to 0.41.3 answer `null` from `get` and `[]` from `list` when the file or the database could not be
 *   read; from 0.41.4 both reject, as `set` and `delete` do (a stored value that is not valid JSON still reads as
 *   `null`). So before you write back a map that was read, do not take `null` for "empty" on a key that is known
 *   to exist, and catch a rejected read in a timer or in a call nobody awaits.
 * - `list()` with no prefix returns every key in the directory. Package files can lie in it too (the default
 *   layout from host 0.13.0), so below host 0.24.0 that includes the JSON files in the root of the package
 *   (`manifest` and `package` below 0.23.7 only); pass a prefix (the host filters for you) or re-filter. From host 0.39.2 a non-string defined `prefix` rejects (`Capability storage.list:
 *   argument 0 must be a string when provided`).
 * - From host 0.39.2 `set` is also bounded by the sandbox IPC argument check: at most 50,000 expanded
 *   values on 0.39.2 (widened to 100,000 expanded values from host 0.40.0) and nesting depth 32,
 *   counting every primitive, array, or object as one value (object keys are free, and a shared
 *   reference counts each time it is visited; exceeding the limit rejects with
 *   `capability arguments rejected: ...`). Store bulk tabular data such as buffered rows as JSON-encoded
 *   strings rather than nested arrays of cells so large backlogs stay well inside both limits.
 */
export interface PluginStorage {
  get<T = unknown>(key: string): Promise<T | null>;
  set<T = unknown>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<void>;
  list(prefix?: string): Promise<string[]>;
}

export interface MessageResponseDto {
  messageId: string;
  timestamp: number;
}

export interface PluginMessagingCapability {
  sendText(sessionId: string, chatId: string, text: string): Promise<MessageResponseDto>;
  reply(sessionId: string, chatId: string, quotedMessageId: string, text: string): Promise<MessageResponseDto>;
}

export interface ChatSummary {
  id: string;
  /**
   * `''` for a Baileys chat held under a privacy id (`@lid`) that has no saved, verified or push name (0.31.0;
   * it was the id's own digits before, and every Baileys chat name is now trimmed). Title such a chat by `phone`,
   * else by `id`.
   */
  name: string;
  /**
   * Baileys only, host 0.31.0+: the phone digits of a 1:1 chat WhatsApp holds under a privacy id (`@lid`), when
   * this session can map the id. Absent for a phone-keyed chat (the number is the id), when the mapping is unknown
   * and always on whatsapp-web.js, which lists a chat its page gives no title under its own id as `name`. The digits
   * are not a display name: an unnamed chat is titled from them, and a saved name still wins.
   */
  phone?: string;
  isGroup: boolean;
  /** User-facing chat kind, from host 0.10.8. `isGroup` is retained for back-compat; `kind` is the full
   *  discriminator. */
  kind?: ChatKind;
  unreadCount: number;
  timestamp: number;
  lastMessage?: string;
  /** Engine-neutral last-message type, when available on host 0.25.0+. */
  lastMessageType?: string;
  /**
   * Whether the account sent the message `lastMessage` was built from, on any of its devices (host 0.42.1+). Absent
   * when the chat has no such message or the engine cannot tell: unknown, not `false`.
   */
  lastMessageFromMe?: boolean;
  /**
   * Archived / pinned / muted state. Host 0.23.4+ only, and REQUIRED on the host's own ChatSummary.
   * Deliberately optional here: the catalogue advertises minOpenWAVersion floors down to 0.7.0, and on
   * every host below 0.23.4 these three are simply absent from the wire payload, so typing them
   * required would declare `undefined` as `boolean` for most of the supported range.
   */
  archived?: boolean;
  pinned?: boolean;
  /**
   * NOT normalized across engines, so do not read it as one verdict. Baileys computes
   * `muteEndTime > now`, so a lapsed mute reads false. whatsapp-web.js copies the library's own
   * `Chat.isMuted`, which compares nothing against now, so a lapsed or absent page-side mute record
   * can still read true.
   */
  muted?: boolean;
  /**
   * Epoch MILLISECONDS the mute ends, present only when `muted`. `0` means muted INDEFINITELY, not
   * epoch zero: special-case it before any comparison, or an indefinite mute reads as long expired.
   * Baileys emits `0` too from host 0.23.7. Only whatsapp-web.js can report an instant already in the past;
   * on Baileys any other value is still in the future.
   */
  muteExpiration?: number;
}

export interface PluginEngineReadCapability {
  /** From host 0.42.1 `null` at once for an id that is no well-formed group id. */
  getGroupInfo(sessionId: string, groupId: string): Promise<unknown>;
  getContacts(sessionId: string): Promise<unknown>;
  getContactById(sessionId: string, contactId: string): Promise<unknown>;
  checkNumberExists(sessionId: string, phone: string): Promise<unknown>;
  /** Each entry is a {@link ChatSummary}: from host 0.31.0 a Baileys privacy-id chat with no name lists `name`
   *  '' and, when the session can map it, `phone`; title it by `phone`, else by `id`. */
  getChats(sessionId: string): Promise<unknown>;
  /** Recent messages for a chat, both directions. whatsapp-web.js only: on a Baileys session every call rejects
   *  with "Operation not supported by the active engine: getChatHistory". The host clamps `limit` (max 100).
   *  Available to a SANDBOXED plugin from v0.8.6: 0.8.5 added the capability in-process, 0.8.6 bridged it to the
   *  worker.
   *  From host 0.30.3 a message deleted for everyone ('revoked') is reported under the id of its stored row,
   *  the id the plugin was handed live, not the id of the delete notice.
   *  Up to host 0.42.0 the list can be shorter than `limit` though the chat holds more, or empty while the page
   *  reloads. From 0.42.1 it is filled, and rejects with "WhatsApp Web is reloading its page" meanwhile. */
  getChatHistory(sessionId: string, chatId: string, limit?: number, includeMedia?: boolean): Promise<IncomingMessage[]>;
  /**
   * Canonical (neutral) form of a chat id: resolves a `@lid` privacy id to its stable `<phone>@c.us` when
   * the mapping is known, else returns the id unchanged. Lets a plugin key a chat by one identity across
   * WhatsApp's `@lid` migration (best-effort). Available on OpenWA 0.8.7+.
   */
  canonicalChatId(sessionId: string, chatId: string): Promise<string>;
}

// ── v0.7: host-proxied, SSRF-guarded outbound HTTP ──────────────────────────────────────────────
// Gated by the "net:fetch" permission + manifest `net.allow` (host allowlist, port optional; deny by default).
// Use this for ALL outbound HTTP — the raw worker `fetch` is unguarded and discouraged.
export interface PluginNetRequestInit {
  method?: string;
  headers?: Record<string, string>;
  // The sandbox bridges the request to the host via structuredClone, which preserves typed arrays, so
  // a binary body (e.g. an assembled multipart/form-data upload) is sent intact. A string body is
  // UTF-8 encoded by the host fetch, so binary MUST be passed as Uint8Array/Buffer, not a string.
  body?: string | Uint8Array;
  // Host default 15 s, host maximum 30 s; a value <= 0 is clamped to 1 ms (every request then aborts).
  // Inside an ingress webhook dispatch the host also clamps the deadline to the remaining dispatch budget
  // (0.32.0+). A call made in a hook or a timer is not clamped: it runs to its own `timeoutMs` within the outer
  // 30 s capability-call budget, also after the 5 s of the hook are over and the message went on without its
  // result.
  timeoutMs?: number;
  // Concrete active session id for background work (e.g. retry timers) outside an active dispatch.
  // Ignored inside a hook or webhook dispatch, where the host pins scope from the dispatch context.
  sessionId?: string;
}

/**
 * The whole response object, exactly as it crosses the worker boundary. There are no `text()`/`json()`/
 * `arrayBuffer()` methods — functions cannot survive structuredClone. Parse with `JSON.parse(res.body)`.
 */
export interface PluginNetResponse {
  ok: boolean;
  status: number;
  statusText: string;
  headers: Record<string, string>;
  // The response body, read host-side (capped at 10 MiB) and handed back as a UTF-8 string.
  body: string;
}

export interface PluginNetCapability {
  // A redirect is refused, not followed: a backend that answers 301 or 302 fails the call. Every rejection is a
  // plain `Error`, and its text can hold the whole URL.
  // Optional 3rd `signal` parameter exists on the host-side interface (0.32.0+); AbortSignal is not
  // cloneable across sandbox IPC, so worker plugins rely on `init.timeoutMs`.
  fetch(url: string, init?: PluginNetRequestInit, signal?: AbortSignal): Promise<PluginNetResponse>;
}

export interface PluginManifest {
  id: string;
  name: string;
  version: string;
  /** Deliberate narrowing of the host's PluginType enum: INSTALLABLE_TYPES is {'extension'}, so a
   *  manifest declaring engine/storage/queue/auth is rejected at load (install: HTTP 400; boot: the
   *  directory is skipped, the plugin is missing from the list and only the log says why, under
   *  `plugin_load_failed`). The other tiers are built-ins. */
  type: 'extension';
  main: string;
  /** Dashboard-facing metadata, all typed by the host and all set by every manifest here. The host
   *  returns `description` and `author` on GET /plugins (with `provides` below), so a misspelled key
   *  blanks the dashboard card rather than failing anything: the index signature at the bottom of this
   *  interface accepts it as an unknown extra and nothing else checks the name. `homepage`,
   *  `repository` and `license` are typed by the host but read only by this repo's catalog. */
  description?: string;
  author?: string;
  homepage?: string;
  repository?: string;
  license?: string;
  permissions?: string[];
  sessions?: string[];
  hooks?: HookEvent[];
  /** Feature names this plugin advertises. Returned by the host on GET /plugins (absent reads as []). */
  provides?: string[];
  /** Feature names this plugin expects from other plugins. Typed by the host, read by nothing in it. */
  requires?: string[];
  /** npm-style dependency maps. Typed by the host, read by nothing in it: there is no install-time
   *  `npm install`, so a plugin bundles its dependencies into `main` and these stay documentation. */
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  /** Integration SDK major.minor the plugin was authored against (e.g. '1' or '1.2'). STRING — the
   *  host's ingress validation calls sdkVersion.split('.'), so a JSON number (1, not "1") throws and the
   *  host refuses the whole plugin. Only the major is enforced; absent = treated as '1'. */
  sdkVersion?: string;
  /** Oldest supported host. Since 0.24.0, install and load reject an older host or a malformed floor. */
  minOpenWAVersion?: string | null;
  /** Inbound webhook routes this plugin claims (needs the "webhook:ingress" permission). Validated by
   *  the host at load, and any failure takes the WHOLE plugin down, not just the route (install: HTTP
   *  400; boot: skipped and missing from the list, as for a wrong `type`): SDK-major match,
   *  the permission, unique non-empty routes, toleranceSec > 0, no scheme:'none' route unless the
   *  operator opted in (ALLOW_UNSIGNED_INGRESS), response.ack.status an integer in 100..599, and every
   *  response.ack header name an RFC 7230 token whose value carries no CR/LF. Host 0.23.6 tightens
   *  these: each route must be ONE URL path segment (no '/', '\', '?', '#', '%' or control character,
   *  and not '.' or '..'), toleranceSec a finite number > 0 (a numeric string such as "300" still
   *  loads), dedupOn 'header' or 'body', ack status 200..599 (a 1xx is refused), ack body a string, and
   *  every ack header value a string Node can write (tab, printable ASCII and 0x80-0xFF only).
   *  Host 0.24.0 also rejects unknown signature schemes and HMAC encodings other than hex/base64.
   *  Host 0.31.0 runs these checks at install and update too (before anything is written, and before an update
   *  stops the running plugin), and adds: `ingress` must be a list, an hmac-sha256 `contentTemplate` a string,
   *  and `header`, `timestampHeader` (hmac-sha256 and shared-secret routes), `dedupHeader` and
   *  `conversationId.header` strings. */
  ingress?: PluginIngressRoute[];
  /** v0.7: per-session activation (default true). The platform owns which sessions a plugin runs for. */
  sessionScoped?: boolean;
  /** v0.7: outbound HTTP host allowlist for ctx.net.fetch — "host" or "host:port"; deny by default.
   *  The catalogue uses both forms: a bare host matches any port, which is what most entries rely on.
   *  `allowConfigHosts` admits only the HTTPS origin, including its port, of each named config key.
   *  Non-HTTPS URLs and URLs with embedded credentials do not add a grant. From host 0.41.0, concrete-scoped
   *  enabled `PluginInstance` rows on `sessionScoped: false` plugins also admit `allowConfigHosts` for active
   *  sessions (respecting `manifest.sessions` and preserving off-dispatch wildcard isolation). */
  net?: { allow?: string[]; allowConfigHosts?: string[] };
  /** v0.7: a sandboxed-iframe config editor served by the host. */
  configUi?: { entry: string; height?: number };
  /** Declarative config schema (rendered by the host into an authenticated form). */
  configSchema?: PluginConfigSchema;
  /** Localization strings for the dashboard, keyed by BCP-47 locale tag: the Catalog tab, the installed list, the
   *  settings form and the schema handed to a `configUi` editor. */
  i18n?: PluginI18n;
  [key: string]: unknown;
}

/**
 * v0.7 declarative config schema — the host renders it into an authenticated form. Recursive: an
 * `object` field nests `properties`; an `array` field describes its element via `items` (an
 * array-of-rows when `items.type === 'object'`). The plugin still reads `ctx.config` as
 * `Record<string, unknown>` and validates defensively — the schema only drives the host's form.
 */
export interface PluginConfigField {
  /** 'textarea' is a multi-line string; a field with `enum` renders as a <select>. */
  type: 'string' | 'number' | 'boolean' | 'array' | 'object' | 'textarea';
  title?: string;
  description?: string;
  default?: unknown;
  enum?: unknown[];
  required?: boolean;
  /** Sensitive value (API key, token): masked on read, preserved on an unchanged write, at any depth. An
   *  explicit `null` in a write removes it (host 0.26.0); the mask and an empty string keep it. A per-session
   *  override or instance that points a `net.allowConfigHosts` key at another origin than the layer beneath
   *  does not inherit that layer's secrets (host 0.26.0) and must bring its own. */
  secret?: boolean;
  /** Validation hints surfaced as HTML input attributes (advisory; not hard-enforced by the host). */
  min?: number; // number: value bound; string/textarea: minLength; array: min rows
  max?: number; // number: value bound; string/textarea: maxLength; array: max rows
  pattern?: string; // string/textarea: HTML validation regex
  items?: PluginConfigField; // array element schema; array-of-rows when items.type === 'object'
  properties?: Record<string, PluginConfigField>; // nested-object fields (type: 'object')
}

export interface PluginConfigSchema {
  type: 'object';
  properties: Record<string, PluginConfigField>;
}

/** Localized display text for a plugin or one of its config fields. */
export interface PluginI18nText {
  title?: string;
  description?: string;
}

/** Translations for a single BCP-47 locale (e.g. "es", "zh-CN"). */
export interface PluginI18nLocale {
  name?: string;
  description?: string;
  config?: Record<string, PluginI18nText>;
}

/** Map of BCP-47 locale tag → locale translations. Set as `manifest.i18n`. */
export type PluginI18n = Record<string, PluginI18nLocale>;

// ── Integration SDK v1: inbound webhook ingress (manifest side) ────────────────────────────────
export interface IngressSignatureSpec {
  /**
   * - `hmac-sha256`: HMAC over `contentTemplate` (tokens `{rawBody}`/`{timestamp}`/`{id}`).
   * - `shared-secret`: constant-time compare of a header value against `instance.secret`.
   * - `standard-webhooks`: host-side Standard Webhooks verify (headers `webhook-id`/`webhook-timestamp`/
   *   `webhook-signature`, signed content `${webhook-id}.${webhook-timestamp}.${rawBody}`, base64
   *   HMAC-SHA256 with the base64-decoded Svix key, `v1,` prefix). The wire format is fixed by the
   *   spec, so `header`/`contentTemplate`/`encoding`/`prefix`/`timestampHeader` are IGNORED — only
   *   `toleranceSec` and `dedupHeader` apply. The operator pastes the Svix secret as `instance.secret`.
   *   `webhook-signature` may hold several signatures separated by a space or, from host 0.41.4, by a comma and
   *   a space (before, only the last of such a list counts).
   * - `none`: fully unauthenticated public endpoint — rejected at load unless the operator set
   *   ALLOW_UNSIGNED_INGRESS=true.
   */
  scheme: 'hmac-sha256' | 'shared-secret' | 'standard-webhooks' | 'none';
  header?: string;
  contentTemplate?: string;
  encoding?: 'hex' | 'base64';
  prefix?: string;
  timestampHeader?: string;
  /** Replay window for timestampHeader (and `webhook-timestamp` on `standard-webhooks`); must be a finite
   *  number > 0 when present (finite enforced from host 0.23.6; host default 300 applies when absent).
   *  From host 0.41.0, timestamp header values must strictly match `/^\d+$/` and `Number.isSafeInteger`
   *  (non-numeric or whitespace-padded timestamps are rejected). */
  toleranceSec?: number;
  dedupHeader?: string;
}

export interface IngressResponseContract {
  /** Host-side preflight gates run before the delivery is accepted. A failed `session-alive` answers 503
   *  and persists nothing, so the provider's retry counts as a new delivery; from host 0.23.6 that 503
   *  carries `Retry-After`, which some providers require before they retry at all. */
  preflight?: Array<{ type: 'session-alive' }>;
  /** The synchronous reply the host sends instead of default-202. `body` may template
   *  `{rawBody}`/`{timestamp}`/`{id}`. A WebhookResponse returned from the handler is ignored —
   *  this ack is the only synchronous reply.
   *
   *  From host 0.23.6 a declared `Content-Type` is honored when its media type is application/json or
   *  text/plain (sent without parameters); any other type goes out as text/plain, and 0.20.0 through
   *  0.23.5 always send text/plain. 0.23.6 also drops declared framing and browser-protection headers
   *  (Content-Length, Transfer-Encoding, Content-Encoding, Trailer, Set-Cookie, Content-Security-Policy,
   *  Strict-Transport-Security, X-Frame-Options, X-Content-Type-Options, Referrer-Policy,
   *  Access-Control-Allow-Origin, Access-Control-Allow-Credentials), and answers a re-delivery with this
   *  same ack, its body rendered from the retry (hosts up to 0.23.5 answered `200 duplicate`). */
  ack?: { status?: number; body?: string; headers?: Record<string, string> };
  deadlineMs?: number; // documented provider ack budget (advisory; not enforced)
}

export interface PluginIngressRoute {
  route: string; // ONE URL path segment (refused at load otherwise from 0.23.6); host prefixes it; no port
  /** 'sync-reply' is inert dead code — the pipeline is always async + fast-ack; declare synchronous
   *  behavior via `response` instead. Kept in the union for SDK v1 additive-only compatibility. */
  mode: 'async' | 'sync-reply';
  signature: IngressSignatureSpec;
  challenge?: { method: 'GET'; tokenParam: string; echoParam: string };
  /** Authenticity is verified by the host per `signature`; the worker does no extra 'self' pass. */
  verify: 'core' | 'self';
  maxBodyBytes: number;
  /** Where the provider's conversation id lives, so the host can compute a per-conversation ordering
   *  key. Absent ⇒ per-instance serialization. */
  conversationId?: { header?: string; jsonPointer?: string };
  /** What identifies a retry of the same delivery. `header` (the default) trusts the dedup header
   *  whenever the provider sends one and hashes the raw body only when it is absent; `body` keys every
   *  delivery on that hash whatever the header says, for a provider that mints a fresh delivery id on
   *  each retry attempt. On a body-keyed route the persisted delivery id and the `{id}` ack token become
   *  that content hash, and byte-identical bodies collapse within the host's
   *  INGRESS_DEDUP_RETENTION_DAYS. A provider whose retries legitimately differ in the signed body (a
   *  fresh timestamp or nonce inside the signed payload) keeps the default, since `body` would dedup
   *  nothing for it. Any other value is refused at manifest load. IGNORED by hosts up to 0.23.5, which
   *  key on the header regardless; the floor is 0.23.6. From 0.23.6 a dedup header that is present but
   *  blank counts as absent (body hash); earlier hosts keyed all such deliveries on the empty string and
   *  dropped every one after the first while still acking it. From 0.27.0, when rawBody is empty and no
   *  dedup header is used, the fallback hash also covers req.method and the code-point-sorted req.query
   *  entries when query is non-empty, so query-borne deliveries stay distinct; deliveries with neither
   *  body nor query still share one id per route. No scheme signs the query, so on hmac-sha256 and
   *  standard-webhooks a query-borne delivery reaches the handler unverified (0.27.1+). */
  dedupOn?: 'header' | 'body';
  /** Treat different bytes under one delivery id as new (0.28.0+; must be a boolean when present).
   *  Enable only for byte-identical provider retries; when true, a mismatched payload is stored under
   *  `${deliveryId}:${payloadHash}` while `req.deliveryId` remains the original provider delivery id. */
  dedupBodyMismatchAsNew?: boolean;
  response?: IngressResponseContract;
}

/**
 * What a SANDBOXED plugin receives. There is no `manifest` and no `hookManager` on the sandbox context
 * (see core `sandbox/worker-bootstrap.ts`) — reading `ctx.manifest.version` would typecheck against an
 * older copy of this file and throw at runtime, so both are omitted here.
 *
 * One member is deliberately NOT vendored: `registerSearchProvider`, which the host does provide. No
 * plugin here is a search backend, and typing it would mean hand-copying the host's SearchQuery /
 * SearchResults shapes with nothing to keep them honest. Adding it needs the `search:provide`
 * permission in the manifest (required since core 0.12.2 — the host denies the registration outright
 * without it), and under the default SEARCH_PROVIDER=auto a plugin that registers becomes the
 * gateway's ACTIVE search backend, superseding builtin-fts — worth knowing before adding it.
 */
export interface PluginContext {
  pluginId: string;
  /** The RESOLVED config for `sessionId` (the per-session slice merged over the "*" defaults). */
  config: Record<string, unknown>;
  logger: PluginLogger;
  /** Per-plugin key/value store (needs the "storage:use" permission — see PluginStorage). */
  storage: PluginStorage;
  /**
   * `priority` sorts ascending (default 100). From host 0.23.6 a non-finite or non-numeric value counts
   * as 100; older hosts sorted on the raw value, so one NaN left the whole event's order undefined. The
   * host runs all of this plugin's handlers for one event as a single chain (in their own priority
   * order) placed at the LOWEST priority any of them asked for; up to 0.23.5 that chain stayed at the
   * first-registered handler's priority, so a later, lower one did not move it ahead of other plugins.
   */
  registerHook(event: HookEvent, handler: HookHandler, priority?: number): void;
  messages: PluginMessagingCapability;
  engine: PluginEngineReadCapability;
  /** v0.7: host-proxied, SSRF-guarded outbound HTTP (needs the "net:fetch" permission + manifest net.allow). */
  net: PluginNetCapability;
  /** v1: claim an inbound ingress webhook route (needs the "webhook:ingress" permission). */
  registerWebhook(route: string, handler: WebhookHandler): void;
  /** v1: normalized outbound send, translated host-side to MessageService (needs "conversation:send"). */
  conversations: PluginConversationsCapability;
  /** v1: flip a mapped conversation's bot/human/closed handover state (needs "conversation:send"). */
  handover: PluginHandoverCapability;
  /** v1: create/read the WA-chat <-> provider-conversation mapping (needs "conversation:send"). */
  mappings: PluginMappingsCapability;
}

// ── Integration SDK v1: inbound webhook ingress, normalized send, handover, conversation mapping ────
export interface WebhookRequest {
  instanceId: string;
  method: string;
  /** Provider headers, names lowercased, a repeated header comma-joined. Credentials arrive as
   *  '[redacted]': authorization, proxy-authorization, cookie, x-hub-signature, x-hub-signature-256,
   *  x-signature, x-signature-ed25519 and x-webhook-signature since host 0.20.0, webhook-signature since host
   *  0.26.0, and the route's own declared `signature.header`, on a shared-secret route since 0.23.5 and on an
   *  hmac-sha256 route since 0.24.0. The host verified the request before it was
   *  stored, so a handler has nothing to re-verify from them. */
  headers: Record<string, string>;
  /** From host 0.23.6 a repeated key carries its FIRST value (`?a=1&a=2` reads '1'); earlier hosts
   *  passed Express's array through despite this type. */
  query: Record<string, string>;
  body: string;
  rawBody: string;
  /** True when the route's signature check passed, and false for `scheme: 'none'`. From host 0.27.1,
   *  also false on `hmac-sha256` and `standard-webhooks` when `rawBody` is empty and `query` is
   *  non-empty, since no scheme signs the query string or HTTP method. */
  verified: boolean;
  /** Provider delivery id (or content hash when no header id is used). When `dedupBodyMismatchAsNew`
   *  stores a mismatched retry under `${deliveryId}:${payloadHash}`, this remains the original
   *  `providerDeliveryId` (host 0.28.0+). */
  deliveryId: string;
  sessionId?: string;
}
/**
 * IGNORED by the host: the ingress pipeline reads only whether your handler resolved or threw. The
 * provider's synchronous reply is computed host-side from `manifest.ingress[].response.ack` (default
 * 202). On host 0.39.2 the worker bridge rejected off-shape `webhook-result` fields with 502; from
 * host 0.40.0 off-shape `status`, `headers`, or `body` values are ignored (defaulting `status` to 200
 * and omitting invalid `headers` or `body`) so an already-handled delivery does not fail. Kept on the
 * signature so existing handlers still typecheck; do not design against it.
 */
export type WebhookResponse = { status?: number; headers?: Record<string, string>; body?: string };
/**
 * A handler that throws or overruns fails the delivery, and the host runs it again: by default three times in
 * all with `QUEUE_ENABLED=true`, 5 s and 10 s apart, and five times without the queue, the first at once and the
 * others about a minute apart (hosts below 0.11.0: once).
 */
export type WebhookHandler = (req: WebhookRequest) => Promise<WebhookResponse | void> | WebhookResponse | void;

export type HandoverState = 'bot' | 'human' | 'closed';

/**
 * Per-type behavior of the host facade — the type union alone does not tell you which combinations
 * throw. Each rejection below reaches the plugin as a plain `Error`: only the text crosses the sandbox, not the
 * class, a code or the HTTP status.
 *
 * - `text`: sent as text; with `replyTo` it becomes a quote-reply.
 * - media (`image`/`file`/`audio`/`video`/`voice`) WITH `mediaUrl`: native media, `text` is the
 *   caption. Setting `replyTo` on a media part THROWS — the engine media path cannot quote.
 *   A `file` takes no name: it is called after the last part of the URL's path, on Baileys from host 0.41.4 (up to
 *   0.41.3 that engine sends every one as `file`).
 * - media WITHOUT `mediaUrl`: silently falls through to a text send, so an unset `text` delivers an
 *   EMPTY message. Put the URL in `text` if that is your fallback.
 * - `location`: needs `latitude`/`longitude`, else it THROWS (it no longer degrades to a text link).
 *   `replyTo` on a location also THROWS. `text` doubles as the location description.
 */
export interface ConversationSendEnvelope {
  /** Optional in the host's own type, but a send without it rejects ("conversation.send: sessionId is required"). */
  sessionId?: string;
  instanceId?: string;
  chatId?: string;
  type: 'text' | 'image' | 'file' | 'audio' | 'video' | 'voice' | 'location';
  text?: string;
  mediaUrl?: string;
  replyTo?: string;
  /**
   * Ask the engine for a link preview on a plain text send. Baileys generates one only when this is
   * `true`, so a plugin relaying a URL gets a bare link without it; whatsapp-web.js previews by
   * default and takes `false` to suppress. Left out, or given as anything but a boolean, the send takes the
   * session's `linkPreview` config default when one is set (host 0.30.3+). Ignored on media, location and quoted
   * sends, which route through engine paths that take no preview option.
   */
  linkPreview?: boolean;
  /** WGS84, required for `type: 'location'` (-90..90 / -180..180), ignored otherwise. */
  latitude?: number;
  longitude?: number;
  source?: { provider: string; externalConversationId: string };
}
export interface PluginConversationsCapability {
  send(env: ConversationSendEnvelope): Promise<unknown>;
}
export interface PluginHandoverCapability {
  // From host 0.41.0, `'human'` and `'closed'` also suppress built-in AutomationRulesService auto-replies
  // (without consuming cooldown) until returned to `'bot'`.
  set(key: { sessionId: string; chatId: string; instanceId: string }, state: HandoverState): Promise<unknown>;
}
export interface PluginMappingsCapability {
  upsert(key: { sessionId: string; chatId: string; instanceId: string }, providerConversationId: string): Promise<void>;
  // From host 0.30.2 `handoverState` of both reads is the handover this instance holds for the chat across its
  // @lid and phone rows in the session ('human' outranks 'closed', which outranks 'bot'), not only the asked row's.
  // From host 0.41.0, inherited handover explicitly enforces `human > closed > bot` across `@c.us`/`@s.whatsapp.net`
  // aliases even without `lidMappingStore`, and `IntegrationRetentionService` prunes stale mappings older than
  // `INGRESS_RETENTION_DAYS` (default 90 days) for deleted sessions and removed/unbound instances, from 0.41.3
  // counted from the deletion of the session or instance.
  get(
    key: { sessionId: string; chatId: string; instanceId: string },
  ): Promise<{ providerConversationId: string; handoverState: HandoverState } | null>;
  getByProvider(
    instanceId: string,
    providerConversationId: string,
  ): Promise<{ sessionId: string; chatId: string; handoverState: HandoverState } | null>;
}

export interface IPlugin {
  onLoad?(context: PluginContext): Promise<void>;
  onEnable?(context: PluginContext): Promise<void>;
  onDisable?(context: PluginContext): Promise<void>;
  onUnload?(context: PluginContext): Promise<void>;
  onConfigChange?(context: PluginContext, newConfig: Record<string, unknown>): Promise<void>;
  healthCheck?(): Promise<{ healthy: boolean; message?: string }>;
}

/** User-facing chat kind, derived from `chatId` host-side. `@lid` folds into 'individual'. */
export type ChatKind = 'individual' | 'group' | 'channel' | 'status' | 'broadcast' | 'unknown';

export interface PollDetails {
  name: string;
  options: string[];
  allowMultipleAnswers: boolean;
}

export interface IncomingMessage {
  id: string;
  from: string;
  to: string;
  chatId: string;
  /**
   * Empty for sticker, voice, image/video without a caption, call, revoked and masked. A document without a
   * caption is empty on Baileys, while whatsapp-web.js gives it its file name (the same text as
   * `media.filename`), which nobody typed.
   * NOT empty for every other non-text type: a poll carries its question, a shared event its name, a
   * tapped business button its label, and a shared contact card its vCard (several cards arrive
   * newline-joined). whatsapp-web.js has always populated these, except that a multi-contact share arrived with an
   * empty body until host 0.31.0; Baileys matched it in host 0.23.2.
   * On Baileys since 0.23.5 an 'order' carries its note (else its title) and a 'product' card its text
   * (else the product title); before that both arrived there as 'unknown' with an empty body.
   * whatsapp-web.js does the same from 0.42.1; until then it gave only the text of a product card, or a picture.
   * A 'location' has the text written with it (from 0.42.1). Without one it is empty on Baileys, and on
   * whatsapp-web.js the base64 bytes of its map picture. Up to 0.42.0 a photo, video, document or business prompt
   * whatsapp-web.js holds no file of can have the bytes of its preview picture there.
   *
   * So `!body.trim()` is NOT a test for "a human typed this". A matcher that treats the body as a
   * command, a menu key or prose to forward must gate on `type` too, denying 'contact', 'poll', 'order',
   * 'product' and 'location' (hosts below 0.23.5 never emit 'order' and 'product', so denying them there is a no-op).
   * Button, template and list replies are real user input. They are typed 'text' from host 0.23.6 on Baileys
   * (the tapped label in `body`, its id in `button`) and from 0.23.7 on whatsapp-web.js; older hosts type them
   * 'unknown', and whatsapp-web.js does so with the answer to a native-flow prompt up to 0.41.4. So do not deny
   * 'unknown', though some of what arrives so with a `body` is not a person's typed text: a shared event (its
   * name), on Baileys a whole-catalog share (the catalog title), on whatsapp-web.js up to 0.42.0 for example the
   * `hsm` and `interactive` prompts of a business. From 0.42.1 an invite to a group or a channel has the text its
   * sender wrote.
   * Do NOT allowlist 'text': media captions arrive in `body` under their own media type.
   */
  body: string;
  /** Host `MessageType`: text|image|video|audio|voice|document|sticker|location|contact|poll|call|
   *  revoked|order|product|masked|unknown ('order' and 'product' from host 0.23.5). Kept as `string`
   *  here so a new host type never breaks a typecheck. A message delivered already deleted arrives as
   *  `revoked` with an empty `body` and no media, quote, card or forwarded fields (host 0.26.0;
   *  `isForwarded` and `forwardingScore` stripped from host 0.29.1). */
  type: string;
  /**
   * Unix SECONDS, the original send time. From host 0.23.6 a Baileys session delivers after reconnect
   * what WhatsApp queued while it was disconnected (inbound messages on `message:received`, and on
   * `message:sent` what the account typed on its phone meanwhile), each carrying its original
   * `timestamp`; up to 0.23.5 they were dropped. Time-sensitive logic (business hours, cooldowns,
   * staleness) must read this, not the processing time. 0.23.6 Baileys also drops a re-delivery of a
   * message it already stored, before either hook fires (best effort), so a duplicate is rarer but
   * still possible: keep deduping on `id`.
   */
  timestamp: number;
  fromMe: boolean;
  isGroup: boolean;
  /** Required on the host payload; optional here because plugins only ever read it. */
  kind?: ChatKind;
  /** Sender in a group, status or broadcast-list message when `from` names the shared chat. */
  author?: string;
  /** The sender is identified by a privacy id (`@lid`) rather than a phone number. */
  isLidSender?: boolean;
  /** A status/story broadcast rather than a real conversation. */
  isStatusBroadcast?: boolean;
  /**
   * Best-effort sender MSISDN, and only for `@lid` senders with RESOLVE_LID_TO_PHONE enabled. The host
   * assigns it AFTER the `message:received` hook chain has run, so a hook handler always observes
   * `undefined`.
   *
   * To get digits at hook time, take the local part of the sender JID — but ONLY when the JID is a real
   * user, on an ALLOWLIST, never a denylist: `@lid` (privacy id), `@g.us` (group), `@newsletter`
   * (channel) and `@broadcast` all have numeric local parts too, and passing one of those on as a phone
   * number is worse than passing nothing (it silently keys a CRM lookup or an authorization check to a
   * number belonging to nobody). Also strip the multi-device suffix Baileys can append:
   *
   *   const jid = msg.author ?? msg.from;                    // in a group, `from` is the GROUP
   *   const at = jid.lastIndexOf('@');
   *   const dom = at < 0 ? '' : jid.slice(at + 1).toLowerCase();
   *   const user = at < 0 ? '' : jid.slice(0, at).split(':')[0];   // 628123:12@s.whatsapp.net
   *   const phone = (dom === 'c.us' || dom === 's.whatsapp.net') && /^\d+$/.test(user) ? user : '';
   */
  senderPhone?: string | null;
  mentionedIds?: string[];
  /** True when the sender forwarded this message rather than writing it (host 0.29.1+, both engines on
   *  `message:received` and `message:sent`, and whatsapp-web.js on `getChatHistory`). Absent (never
   *  `false`) for a message that was not forwarded, and stripped when delivered already deleted. */
  isForwarded?: boolean;
  /** How many times the message has been forwarded (WhatsApp flags a widely forwarded message at 5 or
   *  more). Set only with `isForwarded: true` and only when `> 0` (host 0.29.1+). */
  forwardingScore?: number;
  contact?: MessageContact;
  /** Choices and selection mode, without vote counts, on host 0.25.0+. */
  poll?: PollDetails;
  // Inbound media, materialized by the adapter before the hook fires (both engines). `data` is base64
  // and ABSENT when `omitted` is true (`sizeBytes` is still set). For a voice note `type` is `'voice'`
  // and `mimetype` is typically `'audio/ogg; codecs=opus'`.
  media?: {
    mimetype: string;
    filename?: string;
    data?: string;
    /** True when the blob was dropped for ANY of: the inbound size cap (declared-size pre-gate or the
     *  streaming abort), a download timeout (which is also how download-concurrency saturation
     *  surfaces, since the limiter queue is unbounded and never rejects), a host-wide disabled
     *  download (MEDIA_DOWNLOAD_ENABLED=false), a FAILED download (host 0.23.4+ on both engines;
     *  before that a failure dropped the whole `media` field instead), the own-send echo on
     *  `message:sent` (the adapter skips the download outright, since the API caller already holds the
     *  bytes), and on getChatHistory a spent CHAT_HISTORY_MEDIA_BUDGET_BYTES. Do NOT tell the user "that file was too large": size is one
     *  cause of several, and the others are worth a retry. */
    omitted?: boolean;
    /** Byte size, but NOT a trustworthy one when `omitted` is true: it is the SENDER-DECLARED size on
     *  the pre-gate, disabled-download, timeout and failed-download exits (`0` when the sender declared
     *  nothing), and on the Baileys streaming abort the bytes received when the cap tripped, a lower
     *  bound rather than the real size (host 0.23.5+; up to 0.23.4 Baileys reported the CAP itself on
     *  both the abort and a timeout). */
    sizeBytes?: number;
  };
  // The message this one replies to (swipe-to-reply / quote), when present. `id` is the quoted WhatsApp
  // message id; `body` is its text. Carried on both hook payloads for reply-threading relays, on `message:sent`
  // of whatsapp-web.js from host 0.42.1.
  // Since host 0.23.2 the quote runs through the SAME extractor as the live message, so a quoted poll
  // or contact card carries its text here rather than an empty string; from host 0.27.0 on Baileys it
  // also unwraps disappearing, view-once, edited and document-with-caption envelopes and extracts
  // native-flow reply labels. Same caveat as `body` above.
  quotedMessage?: { id: string; body: string };
  // Shared location (`type: 'location'`), when present: on `message:sent` of whatsapp-web.js from host 0.42.1. There
  // `description` is the name and the address of the place, a line each.
  location?: { latitude: number; longitude: number; description?: string; address?: string; url?: string };
  /** WhatsApp disappearing-messages timer in seconds, per chat, on every message. 0 or absent = no
   *  timer. Known values: 86400 (24h), 604800 (7d), 7776000 (90d). */
  ephemeralDuration?: number;
  /** Set for `call` (call_log) messages: video vs voice, and whether an incoming call went
   *  unanswered. On `message:sent` of whatsapp-web.js from host 0.42.1. */
  call?: { video: boolean; missed: boolean };
  /** Set on 'order' (host 0.23.5+, both engines, only when the order id is present). No line items.
   *  `token` is a single-order CREDENTIAL: pass it through unchanged and never log it. */
  order?: { orderId: string; token?: string };
  /** Set on 'product' (host 0.23.5+, both engines, only when the product id is present); the other
   *  fields are best-effort. */
  product?: { productId: string; title?: string; description?: string; businessOwnerJid?: string };
  /** Set when the sender tapped a business button, template quick-reply, list row or native-flow
   *  control (host 0.23.6+, Baileys only). `id` is the business-defined handle; `text` the visible
   *  label, also in `body`. */
  button?: { id: string; text?: string };
  /** The choices an inbound business prompt offers, URL/call CTAs omitted (host 0.23.6+, Baileys only).
   *  Set on the prompt itself; a tap sets `button` instead. */
  buttons?: Array<{ id: string; text: string }>;
  /** Styling of a text status/story: background as `#RRGGBB`. Only set by engines that expose it. */
  backgroundColor?: string;
  /** Styling of a text status/story: the WhatsApp font index. Only set by engines that expose it. */
  font?: number;
  /**
   * The WhatsApp album a photo or video belongs to (host 0.34.0+, Baileys only). `id` is the album
   * header's message id (the header carries no content and is neither stored nor announced). `index`
   * (0-based) is set only on photos of an album sent by this gateway.
   */
  album?: { id: string; index?: number };
  /**
   * Set on a second copy of a photo or video that a phone sends beside the first: the id of the message it
   * copies, which arrives under its own id. Baileys marks the HD copy from host 0.34.0; from 0.41.3 both engines
   * mark every copy (HD, another encoding, the original quality) and drop the copy of a status. On an older host
   * the other copies arrive unmarked. A consumer that wants each picture or video once skips any message
   * carrying this field.
   */
  hdCopyOf?: string;
  /**
   * Set on the message a contact sends by tapping a Meta Click-to-WhatsApp ad (Facebook or Instagram)
   * or the Send-message button of a promoted Facebook post (host 0.38.0+, Baileys only). Sender-supplied
   * and unverified; carried on own-sends written from an ad too (read with `fromMe`), and stripped when
   * delivered already deleted.
   */
  adReferral?: AdReferral;
  /** Written by the AI agent of a WhatsApp Business account, which WhatsApp labels "AI"; never `false` (host 0.42.1+). */
  isAiGenerated?: boolean;
}

/**
 * Click-to-WhatsApp ad attribution carried on `IncomingMessage.adReferral` (host 0.38.0+, Baileys only).
 * Every member is optional and holds what the sender's client wrote, unverified.
 */
export interface AdReferral {
  sourceType?: string;
  sourceId?: string;
  sourceUrl?: string;
  sourceApp?: string;
  title?: string;
  body?: string;
  mediaType?: 'image' | 'video';
  thumbnailUrl?: string;
  ctwaClid?: string;
  greetingMessageBody?: string;
  automatedGreetingMessageShown?: boolean;
  showAdAttribution?: boolean;
  conversionSource?: string;
  entryPointConversionSource?: string;
  entryPointConversionApp?: string;
  entryPointConversionExternalSource?: string;
  entryPointConversionExternalMedium?: string;
}

/**
 * Sender contact info on `IncomingMessage.contact` — synchronous cache fields only (the host omits the
 * async getters that would hit WhatsApp per message). Every field is optional: Baileys sets `pushName` only,
 * whatsapp-web.js `name` as well, and all of them when the operator set `WEBHOOK_CONTACT_DETAILS=true`.
 */
export interface MessageContact {
  /** Sender JID (`…@c.us` or a `…@lid` privacy id). */
  id?: string;
  /** Phone digits, best-effort, never set by Baileys. For `@lid` senders this holds the lid's own digits (not a
   *  phone number); `IncomingMessage.senderPhone` (or an `@c.us`/`@s.whatsapp.net` domain check on the JID) is
   *  authoritative. */
  number?: string;
  name?: string;
  pushName?: string;
  shortName?: string;
  type?: string;
  isMyContact?: boolean;
  isWAContact?: boolean;
  isBusiness?: boolean;
  isEnterprise?: boolean;
  verifiedName?: string;
  verifiedLevel?: number;
  isBlocked?: boolean;
  /** Label IDs (CRM). Names are not resolved — that would need a network call. */
  labels?: string[];
}
