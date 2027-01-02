# Changelog

All notable changes to this project are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

- The runner's dry-run-to-live gap (`DEFAULT_DRY_RUN_LIVE_GAP_MS`, `PLYTIX_DRY_RUN_LIVE_GAP_MS`)
  is 10 s instead of 12 s: one full 10 s window, measured from the end of the dry run, so no window
  holds a request from both the dry run and its live submit.
- **`products_batch_update_manifest` live submits are paced by the token bucket alone, too.**
  10 rows in flight, no fixed row gap, the same requests (one SKU search, one guard GET and one
  PATCH per row) and the same receipt. Simulated: a 10-row live submit takes ~2.2 s instead of
  ~7.3 s, a 19-row one ~3.9 s instead of ~12.4 s. A 20-row live submit is 41 requests, one more
  than a 10 s window admits, so it stays bounded by the bucket at ~11.2 s (was ~12.9 s).
  `PLYTIX_MANIFEST_LIVE_CONCURRENCY` and `PLYTIX_MANIFEST_LIVE_REQUEST_DELAY_MS` (`3` / `500`)
  restore the old live pacing without a rebuild; the dry-run pair is separate.
- **`products_batch_update_manifest` dry runs are paced by the token bucket alone.** A dry run
  makes only guard reads; it now keeps 10 rows in flight with no fixed 500 ms gap between row
  starts. The client's bucket (80 % of the JWT-advertised windows) still admits every request, so
  no 10 s window carries more than 40. Same requests (one SKU search, one guard GET per row) and
  the same result. Simulated against latencies fitted to the 2026-07..12 history: a 20-row dry
  run takes ~1.5 s instead of ~10.5 s, a 10-row dry run ~1.0 s instead of ~5.5 s.
  `PLYTIX_MANIFEST_DRY_RUN_CONCURRENCY` and `PLYTIX_MANIFEST_DRY_RUN_REQUEST_DELAY_MS` (`3` /
  `500`) restore the old dry-run pacing without a rebuild.
- **Batch rows retry one at a time.** When requests fail transiently (a 429, or a 5xx on a read),
  one row at a time runs its retries for the whole call; the others queue, and stop without
  another request once an exhausted 429 halts the batch. A 429 storm during a 20-row call now
  sends ~24 requests into the blown window at 3 rows in flight (live submits) and ~52 at 10
  (dry runs); without the lane those were 48 and 160. Rows stopped this way fail at `read` or
  `patch` with the 429 text and are listed in `unwritten`, as before. This applies to every batch
  tool, including inline `products_batch_update` on stdio and the Worker.
- A batch concurrency of 0 or NaN now runs one row at a time. Before, it started no rows and the
  runner reported every row as patched.

- `products_batch_update_manifest` receipts now always carry the per-product success rows. `return_successes` only decides whether the rows are also echoed in the response, so a submit without the flag no longer leaves a caller's ledger unable to reconcile a landed chunk.

## [0.7.0] - 2026-11-16

- Added 21 tools shared by stdio and the Worker for DAM uploads and categories, catalog definition administration, exact SKU and attribute reads, direct family association search, and guarded deletion.
- Added global and destination-only directed relationship traversal using bounded cursors. Added optional verified thumbnail linking on product creation.
- Added a [75-operation coverage table](docs/official-beta-parity.md) for the official beta, including field-level differences, native API dependencies and verification scope. This release exposes 88 stdio and 83 Worker tools.

## [0.6.0] - 2026-11-16

Added family level queries and verified edits, source/type-scoped directed link search, exact link retrieval, attribute-group reads, tool-effect annotations and opt-in labeled product search results on both transports.

## [0.5.0] - 2026-10-28

### Added
- **Attribute definitions.** `attributes_create` (every Plytix type; options, sorting, family
  links, completeness tracking), `attributes_update` (name, description, and incremental
  dropdown/multiselect option edits: `add_options`, `remove_options`, `renamed_options`, or a
  full `options` list) and `attributes_delete` (gated; surfaces Plytix's 409 usage report).
- **Category tree.** `categories_create` (root or subcategory), `categories_update` (rename,
  move with `parent_id`, reorder with `sort_children`), `categories_sort_root`, and
  `categories_delete` (gated; `move_children_to` moves the direct children out first so the
  subtree survives). Child lists are checked against the live tree before a sort is sent.
- **Product deletion.** `products_delete` (gated). The preview lists the variants Plytix would
  delete with the parent; `unlink_variants: true` unlinks them first so they remain as
  standalone products. One product per call: Plytix has no bulk delete.
- The delete gate now also refuses an execute call whose side-effect options differ from the
  dry run, or whose target's variants/children changed in between.
- All eight tools are shared between stdio and the Worker through `src/schema-write-ops.ts`;
  the Worker reads `PLYTIX_MCP_MAX_DELETES` from its `[vars]` binding.

### Changed
- zod 3 → 4 (GHSA-mrhx-c7xc-m3w5 flagged every 3.x); the MCP SDK already accepted both. The only
  source change is `z.record(value)` → `z.record(z.string(), value)`. Lockfile bumps for the
  body-parser and fast-uri advisories that appeared after 0.4.1.

### Fixed
- `variants_list`, `products_get_full` and the new `products_delete` read a parent's variants from
  `GET /api/v1/products/:id/variants`. The v2 path both clients used answers GET with 405, so
  `variants_list` had been failing against the live API.
- Both clients accept a 2xx response with an empty body (Plytix answers an attribute delete
  with 202 and nothing else); previously that threw a JSON parse error.

## [0.4.1] - 2026-10-15

### Changed
- **A partial landing says so.** A live batch where some rows were patched and some were not now
  returns `status: "partial"` instead of `"finished"`, plus `unwritten`: the rows that were never
  patched (a 429, a failed guard read, or a row never started) and are safe to resubmit
  unchanged. Other failures stay out of `unwritten`: a non-429 PATCH error may have applied, a
  conflict needs fresh guards, a not-found SKU needs a fix.
- **An exhausted 429 halts the batch.** Once a row's guard read or PATCH runs out of 429 retries,
  rows not yet started are reported as the new `stage: "deferred"` without making a request, on
  dry runs and live runs alike. Before, every remaining row fired into the blown window and failed
  on its own, landing an interleaved subset.
- **A dry run and its live submit are paced.** A live submit of items identical to a dry run made
  through the same client waits until 12 s have passed since that dry run (`paced_ms` reports the
  wait). The dry run's guard reads and the live run's reads plus PATCHes otherwise share one
  50 requests per 10 s window. Override with `PLYTIX_DRY_RUN_LIVE_GAP_MS` (stdio) or the runner's
  `dryRunLiveGapMs`.
- Dry runs report `would_patch` explicitly; `skipped` alone was being read as "nothing happened".
- `products_batch_update_manifest` writes its result next to the manifest as
  `<manifest>.receipt.<dry-run|live>.<time>.json` (schema `plytix-batch-receipt/1`, never
  overwritten; `write_receipt: false` turns it off) and reports `receipt_path`.
- The stdio server's version comes from `package.json`; the hand-edited constant had stayed at
  0.3.3 through 0.4.0.
- `npm run build` now stamps `dist/BUILD_INFO.json` (`postbuild`): the git tree hash of `src/` it
  was compiled from (`src_tree`), the commit, whether `src/` had uncommitted changes, and the
  version. A consumer proves the running build current by comparing `src_tree` with
  `git rev-parse HEAD:src`, without trusting file times.

### Note
- The stdio server runs from the gitignored `dist/`. A checkout updated without
  `npm run build` keeps serving the old code: in October 2026 every session was still running an
  8 August build without the 0.3.4 pacing and retry. Rebuild after every pull, then restart the
  MCP clients.

## [0.4.0] - 2026-09-15

### Added
- `products_bulk_update` and `products_bulk_status` on both surfaces, built on Plytix's async
  bulk job endpoint (`POST /api/v1/bulk/products`, `GET /api/v1/bulk/products/<job_id>`),
  confirmed first-party and verified by a controlled write (see
  `docs/features/batch-update/REST-EVIDENCE.md`). One call submits up to 1,000 updates as a
  single job and waits for it to settle; stdio also accepts a `manifest_path`. Shared core in
  `src/batch/bulk.ts`; client methods `submitBulkProductUpdate`, `getBulkProductJob`,
  `bulkUpdateProducts`, `getBulkUpdateStatus`.
- The job is reported settled only when `ok + error + cancelled` account for every submitted
  row — Plytix reports `"Finished"` before the summary is populated, and a naive
  poll-until-Finished sees `ok: 0` on a fully successful job. If the wait budget
  (`wait_timeout_ms`, default 45 s) runs out, the result is `status: "pending"` with the
  `job_id`; `products_bulk_status` with `expected_total` picks it up.
- Items carrying `expected_attributes` / `if_match` are rejected up front: the bulk endpoint
  has no optimistic-concurrency guard and silently stripping one would be the worst failure.
  `products_batch_update` remains the guarded path.
- `summary` counts rows and reconciles to `total` on a settled job; on a job that ends in a
  failure state, unprocessed rows count as failed. `failures[]` may carry uncounted
  diagnostic rows (`index: -1`). A submit that fails with a 5xx or transport error throws
  `BulkSubmitError` with `ambiguous: true` — the job may have been created — and the message
  says not to resubmit blindly; the Worker surfaces that guidance without the upstream body.
  Wait budget: default 45 s, hard cap 120 s (stdio) / 45 s (Worker); request body cap 8 MB.
- `BatchUpdateFailureStage` gains `'bulk'` for server-reported row errors.

## [0.3.5] - 2026-09-01

### Changed
- Attribute cache builds from paginated search rows instead of one GET per attribute
  (Plan 005). Plytix returns `label`, `name`, `type_class`, `options`, `groups` and
  `description` directly on `POST /api/v1/attributes/product/search` when they are requested,
  so a 215-attribute account now costs **3 requests / ~4.6 s** instead of 216 requests / ~55 s
  — measured live. `options` for dropdown/multiselect arrive on the search rows, so
  `attributes_get_options` no longer needs a per-id fetch either.
- New `searchAttributeDetails()` on both clients returns fully populated rows;
  `searchAttributeIds()` is now a thin wrapper over it, and `getAttributeById()` is unchanged
  and still available for callers that need the GET-only fields.
- The cache's 20 % failure threshold now counts rows that arrive **without a label** (the key
  the cache is built on) rather than failed per-id fetches; the error message changed to
  `N/M attributes returned without a label`.
- Two fields are deliberately not cached: `created` (search never returns it) and
  `filter_type` (search and the per-id GET disagree — see
  `docs/solutions/api-quirks/plytix-api.md` §14). No tool surfaced either.

### Fixed
- An option-typed attribute (`DropdownAttribute` / `MultiSelectAttribute`) that arrives without
  its `options` is now backfilled by a per-id GET before the cache is committed.
  `validateAttributeValue` reads "no options" as "no constraint", so an optionless dropdown in
  the cache would silently disable allowed-value checking on `products_set_attribute`. Live,
  all 42 option-typed attributes carry their options, so this fetches nothing in practice.
- The attribute search now refuses to return a truncated catalogue: if the endpoint reports a
  `count` higher than the rows collected before the `MAX_PAGES` cap, the build throws instead
  of caching a partial map in which real attributes look nonexistent. It also stops on that
  `count`, so a final page that is exactly full no longer costs an extra empty request.

## [0.3.4] - 2026-09-01

### Fixed
- 429 handling was dead code against the real API: Plytix sends no `x-ratelimit-*` headers, so
  both clients retried a rate-limited request instantly (stdio: once; Worker: effectively never
  backed off). Both now share `src/rate-limit.ts`: a per-client token bucket (40 req / 10 s by
  default, re-tuned to 80 % of *every* window advertised in the auth JWT — burst and hourly),
  body-aware backoff (1–2 s, 2–3 s, 4–5 s; `ttl` / `Retry-After` as a floor; 3 retries = 4
  attempts), a shared penalty so one 429 parks every request admitted after it, and fail-fast
  when the server asks for a wait over 15 s. On the Worker the bucket is shared per credential
  pair per isolate, like the token cache, so concurrent requests for one account pace together.
- 5xx responses are retried for reads (`GET`, `POST …/search`) but never for mutations — in the
  clients and in the batch runners (a PATCH that 5xxs is not replayed).
- The auth mint itself is retried on 429/5xx.
- Batch update: a guard read that fails at the transport level is now `stage: "read"` instead
  of `stage: "conflict"`, so a 429 can no longer be mistaken for drift; the dry-run path gets
  the same row-level handling instead of rejecting the whole batch.

### Changed
- `PlytixClientConfig.rateLimit` / `WorkerClientConfig.rateLimit` and the stdio env override
  `PLYTIX_RATE_LIMIT="limit/seconds"` set explicit pacing (explicit wins over the JWT).
- `PlytixClient.getRateLimits()` / `WorkerPlytixClient.getRateLimits()` expose the account
  windows read from the JWT.
- `PlytixError.rateLimitInfo` (always `undefined`) is replaced by `rateLimit?: RateLimitHit`.
- Batch runners: default inter-request delay 250 → 500 ms (a guarded row is two requests);
  row-level retries use the shared schedule (3 retries).
- Retries are logged as JSON lines: stdio → stderr, Worker → `console.warn`.

## [0.3.3] - 2026-06-09

### Changed
- Batch update guards: an expected `null` in `expected_attributes` / `if_match` now matches a live
  value that is `null` **or absent** (nullish equivalence). JSON cannot express `undefined`, so
  `null` is the only way a manifest can assert "this attribute is currently empty" — required for
  fill-in-the-blanks (gap-fill) callers. A present empty string still does not match `null`.

## [0.3.2] - 2026-06-09

### Added
- Added `products_batch_export` for capped inline product snapshots by search, SKU, or
  product ID, available on stdio and the Worker.
- Added stdio-only `products_batch_export_to_file` for larger JSONL/NDJSON exports under
  `PLYTIX_MCP_EXPORT_DIR`, with canonical hashes, preview rows, path guardrails, and
  per-row failures.

### Changed
- Documented the batch-export contract and Worker parity exception for local filesystem
  exports.

## [0.3.1] - 2026-06-09

### Added
- Added per-item optimistic-concurrency guards for batch updates via
  `expected_attributes` and `if_match`, returning `stage: "conflict"` when live data
  drifts before PATCH.
- Added opt-in batch-update success rows with `return_successes` for exact caller ledgers.

### Fixed
- Guarded batch rows now read live product data immediately before PATCH and skip drifted
  rows instead of applying stale read-modify-write updates.

## [0.3.0] - 2026-06-09

### Added
- Added `products_batch_update` so agents can apply small product-update batches through
  the documented product PATCH path, with dry-run validation and per-row failure reporting.
- Added stdio-only `products_batch_update_manifest` so large local JSON manifests can run
  without sending manifest bytes through the model context.
- Added shared batch-update guardrails for SKU resolution, `sku`/`product_id` verification,
  duplicate detection, request pacing, retry handling, manifest hashing, and separate
  stdio/Worker payload caps.

### Changed
- Documented the batch-update implementation plan, REST evidence gate, and Worker parity
  exception for the stdio-only manifest tool.

### Fixed
- SKU resolution now pages through all search result pages before verification, so duplicate
  SKU matches cannot hide behind page 1 during batch updates.

## [0.2.2] - 2026-05-31

Follow-up fixes from post-merge code review. No breaking changes.

### Security
- The Worker request-body cap now measures UTF-8 byte length and checks `Content-Length`
  up front, instead of `String.length` (UTF-16 code units). A multi-byte JSON payload could
  previously exceed 256 KB on the wire while passing the character-count check.
- The token-cache key now derives from `JSON.stringify([apiKey, apiPassword])` instead of
  `` `${apiKey}:${apiPassword}` ``. The delimiter form was ambiguous — pairs like
  `("a:b","c")` and `("a","b:c")` hashed identically, which could let one credential pair
  reuse a token minted for another and undo the v0.2.1 cache-key hardening.

## [0.2.1] - 2026-05-31

Security hardening, bug fixes, and public-readiness cleanup. No breaking changes.

### Security
- Worker token cache is now keyed by a SHA-256 digest of the API key **and** password,
  not the key alone. A request with a correct key but a wrong or rotated password can no
  longer be handed a cached token without re-validation. Concurrent auth requests for the
  same credentials are de-duplicated to avoid a cold-isolate request burst.
- The remote Worker caps request bodies (256 KB) and JSON-RPC batch length (50), and
  includes an optional rate-limit hook (no-op unless a Cloudflare rate-limit binding is
  configured).
- CORS now requires `https` and an exact `claude.ai` host (parsed with `URL()`), replacing
  a permissive suffix match that also accepted plaintext and look-alike origins.
- Client-facing errors return a generic, status-based message; full upstream Plytix error
  detail is logged server-side only instead of being reflected to the caller.

### Fixed
- `products_set_attribute` / `products_clear_attribute` (stdio) now confirm the API returned
  the updated product before reporting success, and reject an empty-string value (use
  `products_clear_attribute` to remove a value).
- `products_find` with no criteria no longer auto-selects an arbitrary product; it returns
  an unselected result set while still allowing a catalog browse.
- A numeric identifier that detects as a GTIN now also runs an exact SKU search, so numeric
  SKUs are no longer missed (stdio and Worker).
- Removed an unreachable MNO identifier-detection branch and corrected the docstring.
- `variants_create` (Worker) reports an error when the API returns no variant instead of
  claiming success.
- `categories_link` confirms the link took effect before reporting success.
- Relationship quantity is validated as a non-negative number (stdio schema and Worker
  handlers).
- Filter shorthand (`[field, operator, value]` tuples) is normalized consistently across
  `products_search`, `assets_search`, and the stdio path.

### Changed
- `products_assign_family` now carries an explicit data-loss warning in its tool description
  (a family reassignment can drop attribute values not present in the target family).
- Bumped `@modelcontextprotocol/sdk` to 1.29.0, clearing all `npm audit` advisories.
- The CLI now supports `--help` and `--version`, ships a `#!/usr/bin/env node` shebang, and
  builds on `prepack` so the published binary works.
- Renamed the deployment-specific tool stub to `src/extensions/` (`registerCustomTools`) and
  removed remaining deployment-specific branding from docs and tests.

### Removed
- Dropped a tracked `.DS_Store` and internal planning docs from the repository; added
  `.claude/*.local.json` to `.gitignore`.

## [0.2.0] - 2025-01-16

- Smart product lookup with automatic identifier detection (ID, SKU, MPN, GTIN, label).
- Family and inheritance tracking with `overwritten_attributes` support.
- Attribute metadata and filter discovery tools.
- Cloudflare Worker deployment with a bring-your-own-key (BYOK) model.
