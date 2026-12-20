# Changelog

All notable changes to the **Rocket.Chat Adapter** plugin are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this plugin adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.10] - 2026-12-21

### Fixed

- Share an 8-request outbound fetch concurrency cap across all Rocket.Chat bridges.
- Evict retired per-session bridges on destination change or host scope refusal.
- Stamp `failedAt` on legacy dead letters during retention sweeps so inactive namespaces expire them after 7 days.

### Changed

- Verify compatibility with OpenWA `0.41.2`, bump `testedOpenWAVersion`, and clarify inline 5-second timeout replay behavior in README.

## [0.1.9] - 2026-12-17

### Changed

- Verify compatibility with OpenWA `0.40.0` and bump `testedOpenWAVersion`.

## [0.1.8] - 2026-12-16

### Changed

- Verify compatibility with OpenWA `0.39.2` and bump `testedOpenWAVersion`.

## [0.1.7] - 2026-12-14

### Changed

- Verify compatibility with OpenWA `0.38.0` and bump `testedOpenWAVersion`.

## [0.1.6] - 2026-12-08

### Changed

- Verify compatibility with OpenWA `0.36.0` and bump `testedOpenWAVersion`.

## [0.1.5] - 2026-12-03

### Changed

- Verify compatibility with OpenWA `0.35.0` and bump `testedOpenWAVersion`.
- Translate config field descriptions in all 14 dashboard locales.
- Document in the README what the plugin stores and for how long.
- Correct the README: there is no dead-letter export, and the base configuration's queue drains again as soon as the plugin is enabled.

### Fixed

- Delete dead letters older than seven days hourly, not only at the next change to the stored state.
- Delete queued messages, dead letters and delivery history nothing has written for 30 days, including those of a configuration no longer in use, instead of keeping them until uninstall. Chat mappings stay, so an agent can still answer an old room.
- Say in every dashboard locale that the plugin is a development preview for direct text messages, as the English description does.

## [0.1.4] - 2026-12-01

### Changed

- Verify compatibility with OpenWA `0.34.0` and bump `testedOpenWAVersion`.

## [0.1.3] - 2026-11-29

### Changed

- Verify compatibility with OpenWA `0.33.0` and bump `testedOpenWAVersion`.

## [0.1.2] - 2026-11-24

### Changed

- Verify compatibility with OpenWA `0.32.1` and bump `testedOpenWAVersion`.

### Fixed

- Pass `sessionId` to `ctx.net.fetch` so background pump retries resolve `allowConfigHosts` against the configured session.
- Register the bridge on enable and config change even when `deadLetterAction` is `"none"`.
- Strip trailing lone UTF-16 high surrogates when truncating visitor display names.
- Ignore malformed omnichannel webhook payloads without triggering ingress retries or failure counts.

## [0.1.1] - 2026-11-21

### Changed

- Align plugin metadata with OpenWA v0.31.0.
- Document delivery after an ambiguous send, the inline webhook budget with the host queue off, and the 503 preflight.

### Fixed

- Relay a text message whose id the engine could not read, under a stable id derived from its chat, send time and text.

## [0.1.0] - 2026-11-12

### Added

- Development preview of a text-only, one-to-one WhatsApp and Rocket.Chat Omnichannel adapter (`baseUrl` HTTPS origin, `sessionId`, optional `department`).
- Session and destination scoped visitor credentials and room mappings with LRU eviction of inactive contacts (`MAX_CHATS = 500`).
- Visitor phone enrichment from telephone JIDs and best-effort `@lid` canonical/contact resolution (`engine:read`, OpenWA 0.30.0+).
- Bounded persistent inbound retry queue drained per chat with up to 4 concurrent workers, deterministic Rocket.Chat message IDs, ambiguous-send history reconciliation, and independent dead-letter retention (100 entries, 7 days) with idempotent `replay` and `clear` controls.
- Host-verified shared-secret webhook ingress (`omnichannel`) with outbound reply deduplication and filtering of unrelated rooms, visitor echoes, transcripts, attachments, edits, and internal notes.
- Dashboard translations across all 14 supported non-English locales.
