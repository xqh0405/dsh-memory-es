# dsh-memory-es

**Current version: 0.8.3** · **DSH requirement: ≥ 0.3.0-rc.2** (`engines.dsh`; tested on **0.3.0-rc.5**) · **Elasticsearch: 8.19.23** (with the IK Chinese analyzer plugin)

[中文](README.md) | English

A memory plugin for DeepSeek Harness (DSH): an Elasticsearch-backed, two-layer memory system — **personal memory** ("I remember you") and **team knowledge** ("pitfalls we already hit") — with governed writes, retrieval, and review. Personal and team layers can be promoted across each other while staying isolated by index-level ACLs.

## What's new in 0.8.3

- **Search state**: `memory_search` returns `state` (`ok` / `empty` / `truncated` / `filtered`), and injection records store the same state without adding prompt noise.
- **Injection cache consistency**: status changes, distill, rollback, review, journal, and panel actions invalidate the injection result cache so stale text is not injected.
- **Write correctness**: `expected_revision` optimistic locking + `expected_status` conditions; version/state conflicts return structured receipts (`outcome` / `conflict_type` / `current_revision`); already-at-target states succeed idempotently; unknown write outcomes return `not_confirmed`.
- **Hot config reload**: read-only config fields use `.volatile()` (injection parameters, retrieval/ranking/admission, distill/journal timeouts, feature switches, etc.) and take effect on the next operation without rebuilding the plugin.
- **ES credential refs**: `identity.*Ref` entries (username/password/read-write/curation identities) are resolved per request, so credential rotation applies on the next request (credential refs can replace plaintext; plaintext config remains supported for compatibility); supported by both panel and CLI.
- **DSH compatibility**: panel routes use the route-level `auth` selector (no longer relying on `connection` / `connection.authentication`); automatic capture skips compaction checkpoints; per-agent state is cleaned up on `agent/disposed`.
- **Source-support validation**: `autoCapture` / `distill` support `sourceSupport` (`off` / `loose` / `strict`); candidates whose key values are absent from the source are dropped/rejected (only counts are logged, never raw content).
- **Evaluation and docs**: evaluation scripts support a control set (`controls.jsonl`), K curves, and stage counters; English README and a forget/reconstruction evaluation template were added.

## Features

**Memory write / read**

- `memory_save`: persist a fact; normalizes and deduplicates content, derives identity from configuration, and degrades to keyword-only search when embeddings are unavailable.
- Automatic recall (optional, off by default): on each user message, retrieves and injects up to 3 memories / 600 characters into the system prompt (requires top-1 vector score ≥ 0.76, 500 ms hard timeout); every attempt is logged as JSONL and visible in the panel.
- `memory_search`: hybrid retrieval — BM25 + kNN with per-index RRF fusion, cross-index weighting, and confidence tiers; low-confidence results are annotated rather than dropped. Returns `state` = `ok` / `empty` / `truncated` / `filtered` without adding prompt noise.
- `doc_search`: long-document retrieval (design docs, postmortems, dev docs) aggregated per document with section paths.
- `memory_update_status`: supersede / expire / archive / restore / mark private / pin / unpin — visibility changes only, never physical deletion. Supports `expected_revision` optimistic locking, `expected_status` conditions, structured conflict receipts (`conflict_type`, `current_revision`, `outcome`), idempotent no-op success, and distinguishes `not_saved` from `not_confirmed` (timeout/unknown).
- `memory_promote`: mark a personal memory as a team candidate.

**Curation and governance**

- `memory_distill`: background rewrite of a memory for better retrieval; rejects results that invent key values not present in the source (`sourceSupport`: `off` / `loose` / `strict`).
- `memory_review`: approval gate for candidates (approve / reject / anchor).
- `memory_history`: walk the `supersedes` chain and roll back.
- Consolidation jobs default to dry-run: dedupe, rewrite, conflict detection, team candidates.
- Automatic capture (off by default): extracts facts after a turn goes idle; facts whose key values cannot be found in the conversation are dropped and only counts are logged.
- Automatic capture skips compaction checkpoint messages when building the turn transcript, and drops per-agent state on `agent/disposed`.

**Retrieval quality**

- Ranking multipliers: importance, hit count, freshness, type-specific half-life, access reinforcement.
- Exact identifier matching (`content_exact`) prevents IK tokenization from splitting identifiers such as `lot.bd_write_sync`.
- Expired/superseded filtering; `identity` / `persona` / `journal` are excluded from ordinary search by default.
- Dual timeline: `recorded_at` plus optional `valid_from`; `memory_search(as_of=…)` asks what was considered true at a point in time (history remains queryable, not deleted).

**Persona and daily routines**

- Two-layer persona: deployment-authored `persona.seed` (prompt section) and learned surface entries (`memory_persona`, effective after review).
- Daily review `memory_journal` (default 23:30) and daily trait extraction (default 02:30, produces candidates for review).
- Sticker prompt section (definitions and images live outside the package).

**Panel**

Sidebar “Memory” page: overview / browse / search log / injection / star map / identity / persona / review desk / maintenance / config.
Delete, maintenance, config edits, and persona edits are gated by live ES privileges (`_has_privileges`), not configuration claims.
Panel routes use the DSH host authentication chain (fixed in 0.8.2): unauthenticated 401, cross-origin 403, authorization service unavailable 503 fail-closed; only GET requests for star-map assets are anonymous.
Volatile config fields take effect on the next operation without restarting the plugin; ES credentials can be referenced via `identity.*Ref` and are resolved per request (credential refs can replace plaintext, while plaintext config remains supported for compatibility).

**Isolation and identity**

One index per user (`personal_memory_<uid>`) with index-level ACLs; single-account mode (`mem-user-<uid>`) handles personal reads/writes while team access is role-based; tool parameters never accept `user_id` — the index is derived from `identity.userId`.

## Install

Download `dsh-memory-es-<version>.tar.gz` from [Releases](https://github.com/xqh0405/dsh-memory-es/releases/latest), unpack, and run the installer:

```bash
tar xzf dsh-memory-es-<version>.tar.gz
cd dsh-memory-es-<version>
./install.sh                        # local: DSH_HOME=~/.dsh, profile=web
./install.sh --dsh-home /data/dsh   # dsh inside a container (root: add --owner node)
```

Prerequisites: Linux + Docker (`docker compose` v2), ≥ 4 GB RAM, Node.js 24.22.3+ (24.x) or 26.13.1+, DSH ≥ 0.3.0-rc.2 (tested on 0.3.0-rc.5), Elasticsearch 8.19.23 (deployment image `docker.elastic.co/elasticsearch/elasticsearch:8.19.23`, with the IK Chinese analyzer plugin). Vector search additionally needs Ollama with `bge-m3` (otherwise keyword-only search remains available).

On a machine without Elasticsearch yet, run `./es/setup.sh` to start ES, create indices, roles/accounts, and generate the config snippet, then merge it into your profile's `cordis.patch.yml`.

> Do not forget `distill.provider` / `distill.model`: `traits` and `journal` are enabled by default and share this route even when `distill.enabled` is false. Leaving it empty fails silently (only a red startup line).

Run `./selfcheck.sh` after installation for seven PASS/FAIL checks (ES/CA, account, index, ACL, embedding, manifest, config).

The plugin auto-updates daily at 06:00 by checking GitHub Releases (can be disabled in the panel). Admin instances may enable `update.migrate: true` to add index fields before upgrading; member instances only swap code.

## Evaluation

Reproducible numbers only; no vendor-reported leaderboards. Current baseline (measured 2026-12-07, local ES) on `tests/eval/cjk-goldset.jsonl`: 81 Chinese queries (74 answerable / 7 abstain), R@5 = correct answer in top 5.

| Mode | R@5 | MRR | p50 | p95 |
|---|---|---|---|---|
| Keyword only (BM25; same code path as degraded vector) | 90.5% | 0.556 | 25 ms | 31 ms |
| Keyword + vector (RRF hybrid, production default) | 94.6% | 0.739 | 45 ms | 54 ms |

Rerun:

```bash
node scripts/eval-cjk-goldset.ts --config <your cordis.patch.yml> --json out.json
node scripts/eval-cjk-goldset.ts --config <your cordis.patch.yml> --limit 3,5,10 --controls tests/eval/controls.jsonl
```

Notes: latency is one end-to-end `memory_search` call (ES round trips included, no model call), not an SLA. The 7 abstain queries still produce false positives; this known gap is not hidden. The forget/reconstruction evaluation subset lives in `tests/eval/forget.jsonl` as a **template with synthetic ids** — replace target/sibling/related ids with real `memory_id`s from your index before running `node scripts/eval-forget.ts --config <path>`.

## Versioning

Version is `X.Y.Z` from `package.json`. Runtime checks: plugin log `ready: vX.Y.Z`, panel self-test `自检通过 vX.Y.Z`, panel footer version.

Installation, configuration, deployment, packaging, and release notes: see [开发文档](docs/开发文档.md) (Chinese).
