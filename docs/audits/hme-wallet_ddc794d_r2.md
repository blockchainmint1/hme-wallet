# HME Wallet — NFC Tap to Pay audit, round 3

**Date:** 2026-12-27  
**Repository:** blockchainmint1/hme-wallet  
**Branch:** `feat/nfc-cards-settings`  
**Reviewed implementation:** `ddc794d26b0d2aaaf698817c3bea325332abb412`  
**NFC implementation delta:** `08bb4fb98b0119a47a890634c1a2e6716da4b36e` (v3 handoff `69b9cee2a1acbf186e11b68f345bd805eaaacee0`)  
**Handoff-only commit:** `c3ad4b1fd993c0f4c3d08a91ff534541ea06c3cd` — `docs/handoffs/NFC-Tap-To-Pay-Cards-Settings-2026-12-27-v4.md`  
**Previous reviewed implementation:** `1a7b52f5461eddd02c3236ebeadef68f430d0e9b`  
**Base:** `79712e4bab0ee6705237fb20d9f429616fc7e166` (main), plus baseline remediation `60aa12e9ab91465e7b0ccf312c214d046ecfb395` merged at `7639d2e`  
**Verdict: Changes requested. Do not activate this revision.**

[Exact implementation](https://github.com/blockchainmint1/hme-wallet/tree/ddc794d26b0d2aaaf698817c3bea325332abb412) · [Round 2 to round 3 NFC diff](https://github.com/blockchainmint1/hme-wallet/compare/1a7b52f5461eddd02c3236ebeadef68f430d0e9b...08bb4fb98b0119a47a890634c1a2e6716da4b36e) · [v3 handoff](https://github.com/blockchainmint1/hme-wallet/blob/69b9cee2a1acbf186e11b68f345bd805eaaacee0/docs/handoffs/NFC-Tap-To-Pay-Cards-Settings-2026-12-27-v3.md) · [v4 handoff](https://github.com/blockchainmint1/hme-wallet/blob/c3ad4b1fd993c0f4c3d08a91ff534541ea06c3cd/docs/handoffs/NFC-Tap-To-Pay-Cards-Settings-2026-12-27-v4.md) · [Round 2 report](hme-wallet_1a7b52f.md) · [Scoped lint-gate review](hme-wallet_ddc794d.md) · [Baseline round 2](hme-wallet_60aa12e.md)

## Scope and independence

This is the independent round-3 review of the NFC responses in the v3 handoff. `ddc794d` does not change card payment, removal, migration or NFC source relative to `08bb4fb`; `c3ad4b1` adds only the v4 handoff. Finding IDs and acceptance criteria are those of round 2. The v3 handoff remaps HME-NFC-012 onto page-level guards; this review keeps round 2’s definition (release verification and compatibility).

The reviewer of this report authored the lint-gate follow-up `ddc794d`. That delta was already reviewed, by a different reviewer, as [`hme-wallet_ddc794d.md`](hme-wallet_ddc794d.md) (Accepted for scope; HME-GATE-001..003 Low). This report does not re-open or independently re-approve that lint-gate delta. It reviews the NFC source at `ddc794d`, which is the `08bb4fb` card work.

The separate baseline round 2 is [`hme-wallet_60aa12e.md`](hme-wallet_60aa12e.md). NFC closure is not approval to merge or release the app.

## Executive summary

Round 3 is a real improvement. The round-2 overwrite of an unsettled TSD transfer is gone: every money-moving path accounts for the whole transfer list first, and a repeated Lost/Remove cannot discard an unknown verdict. Funding now verifies prevouts before signing, including witness coins. Device TSD parsing uses decimal conversion. Payment claims return a fenced token. Merchant `paid` waits for a bound Omni verdict unless an explicit escape hatch is set. Those changes close the original bugs in HME-NFC-003, 008 and 013 at source level, and 001 and 006 stay closed.

They are not enough. Turning a card off, or starting removal, still leaves a live unsubmitted claim able to finish. Fallback kill still deletes the service key once a sweep is merely `sent`. The device TSD adapter still turns a missing Omni `balance` into `"0"`. Authentic round-1 journals cannot migrate. Two devices can still both sign pocket sweeps. Release checks remain incomplete.

**Closure status:** 5 of 13 prior findings closed at source level (001, 003, 006, 008, 013 parser), 8 partial. Five new findings: two High (014, 016), one High residual of cross-device removal (017), one Medium (015), one Low (018, same observation as HME-GATE-003). **Remaining High/Medium: 002, 004, 005, 007, 009, 010, 011, 012, 014, 015, 016, 017.** No claim of production compromise or actual fund loss.

| ID | Severity | Round 3 disposition | Summary |
|---|---|---|---|
| HME-NFC-001 | High | Closed (source) | Signed owner+nonce replay identity unchanged |
| HME-NFC-002 | High | Partial — reproduced | Fenced claim token landed; disable/removal still leave a live claim |
| HME-NFC-003 | High | Closed (source) | Repeat removal no longer overwrites an unsettled TSD record |
| HME-NFC-004 | High | Partial | v3 journal, hex resubmit, damaged quarantine; authentic v1 cannot migrate |
| HME-NFC-005 | High | Partial | Kill binding improved; settings still writable on a mismatched card |
| HME-NFC-006 | High | Closed (source) | Pocket uniqueness unchanged; local-index retry now recovers |
| HME-NFC-007 | High | Partial — reproduced | Prior sweeps are reconciled; kill still proceeds on `sent` |
| HME-NFC-008 | High | Closed (source) | Funding verifies prevouts before sign; UI shows actual fee |
| HME-NFC-009 | High | Partial | Verdict is bound on first write; cached `tsd_valid` is not re-bound |
| HME-NFC-010 | Medium | Partial | Reservation before submit; live two-worker Postgres proof still missing |
| HME-NFC-011 | Medium | Partial | Inspect no longer signs; hung NFC start and web approval policy remain |
| HME-NFC-012 | Medium | Partial | Independent suite/lint passed; staging, APK, phone, merchant still open |
| HME-NFC-013 | High | Closed (source, parser) | Device path no longer `BigInt`s a decimal Omni balance |
| HME-NFC-014 | High | Open — newly identified | Device adapter still coerces a missing Omni balance to `"0"` |
| HME-NFC-015 | Medium | Open — newly identified | Authentic v1 journals are quarantined; the migration test is not v1 |
| HME-NFC-016 | High | Open — residual of 007 | `card_kill` succeeds while a fallback sweep is only `sent` |
| HME-NFC-017 | High | Open — residual of 004/007 | Two devices can both sign a pocket sweep |
| HME-NFC-018 | Low | Open | `card_cancel_waiting` and `card_in_flight` remain executable by `PUBLIC` |

## Method and independent evidence

- Fetched `feat/nfc-cards-settings`, `main`, `fix/baseline-audit` and `auditor/reports`. Verified `c3ad4b1` → `ddc794d` → `69b9cee` → `08bb4fb` lineage, and that `ddc794d` and `c3ad4b1` differ only by the v4 handoff. Reviewed prior round-2 report, v3/v4 handoffs, migration `0006`, card server/functions, removal journal, funding, NFC helpers, merchant route and related tests. No application code was edited. `auditor/reports` was not merged into any development branch.
- Independently at `ddc794d` / working tree source-identical to it: `bunx tsc --noEmit -p tsconfig.json` clean; `bun run lint:ci` clean; `bun run test` 119 files, 1171 tests passed.
- Independently applied migrations `0000`→`0006` on disposable PostgreSQL 18.4 with stub `anon` / `authenticated` / `service_role` roles. Observed:
  - `card_claim_payment` returns jsonb `{result, token, lifecycle}`; a second claim on the same row returns `busy`.
  - Two concurrent claims on one pending row: one `ok`, one `busy`.
  - `card_set_enabled(..., false)` while a claim is live: card `enabled=false`, payment still `pending` with its `attempt_token`.
  - `card_begin_removal` while a claim is live: `removing_since` set, payment still `pending` with its token; `card_set_enabled(..., true)` then raises.
  - `card_kill` while that payment is still `pending`: raises `A tap on this card is still being sent`.
  - After the pending row is closed, a sweep row with status `sent` does **not** block kill: `card_kill` returns true and the key row is deleted.
  - `anon` calling `card_in_flight` / `card_cancel_waiting`: both functions execute far enough to hit `permission denied for table nfc_card_payments`. Table grants, not function grants, are what stop `anon`.
- Source inspection of the remaining control flow. No live TXC, Telegram, Nectar, phone or NFC tag. Payment and removal unit tests mock the database and chain. Staging grants on the real project were not inspected.

## Findings by ID

### HME-NFC-001 — Replay identity (High) — Closed at source level

Unchanged from round 2. `verifyOwner` still requires a UUID nonce; `burnEnvelope` still inserts `(owner, nonce)`. `0005` primary key is unchanged. Staging of the 0005 drop/recreate remains a deploy condition, not a source reopen.

### HME-NFC-002 — Disable/approval vs payment execution (High) — Partial, reproduced

**Improved:** `0006` locks the card then the payment and returns a jsonb attempt token. `fencedUpdate` (`card.server.ts:710–723`) requires exactly one changed row and names the token. Telegram approve/decline go through locked RPCs. Webhook secret fails closed if unset (`card.server.ts:659–664`). Independent SQL: claim is exclusive; a second worker is `busy`.

**Remaining:** `lifecycle_version` is stored on the payment and never used as a TypeScript write fence. `card_cancel_waiting` declines a pending row only when it has no txid and the claim is missing or older than two minutes (`0006:61–63`). Independent SQL: turn-off and `card_begin_removal` both leave a live claimed payment `pending`. A tap claimed while the card was on can still sign after the owner turns it off, until the lease expires. `updateCard` still patches PIN, limits, unlock, Telegram code and approvers with a plain `UPDATE` (`card.functions.ts:160–187`). `card_check_pin` / `card_payment_guard` still key off `enabled = false`. Payment tests mock SQL.

**Acceptance not met:** disable must atomically invalidate a live unsubmitted claim, or the signer must refuse a claim whose lifecycle is stale. Stage two-worker barriers around disable, lease expiry and before-broadcast.

### HME-NFC-003 — TSD settlement and empty state (High) — Closed at source level

The round-2 overwrite is gone. `sendBatch` calls `accountForAll` first; an open transfer blocks a new send; a confirmed TSD transfer with an unknown verdict returns `tsd-unverified` (`card-removal.ts:339–356, 372–373`). `reconcile` removes only after every recorded transfer is settled and the pocket is empty (`517–550`). The round-2 reproduction is now a unit test (`card-removal.test.ts`). Coin total vs balance is checked for planned and empty plans. Residual cross-device ledger is 017, not this overwrite.

### HME-NFC-004 — Durable exact removal attempts (High) — Partial

**Improved:** v3 journal, read-back, quota fail-closed. Malformed entries go to `damaged` and that card throws (`card-removal.ts:765–768`). A missing transfer with `hex` is resubmitted byte-for-byte after approval (`374–380`). `outspent` requires a boolean. Web Locks fail closed (`exclusive.ts:8–11`).

**Remaining:** authentic v1 records cannot migrate (015). v2 records have no `hex`; after grace they are marked `rejected` and a new tx is built (`382–385`). The journal lock is per card (`exclusive.ts:15`) while the store is per wallet, so two tabs on two cards of the same wallet can read-modify-write `hme:card-removal:v3:<owner>`. There is still no server journal of device transfers (017). `program()` is not under `exclusively`. Damaged-card recovery is an error message, not a repair path.

### HME-NFC-005 — Derived destinations and kill binding (High) — Partial

**Improved:** `verifiedPocket` checks pocket and return address. `killCard` checks `keyDerivesPocket` when a key exists. SQL `card_kill` re-checks pocket account/address/return (`0006:235–237`). Independent SQL: a pending tap blocks kill.

**Remaining:** server `updateCard` still accepts settings for a card whose stored pocket does not match the seed; the server cannot derive the seed, and a crafted owner client bypasses UI gates. Mismatch UI still shows PIN, limits, Telegram and Program. Signed kill binding is owner-authenticated equality with the stored row, not a server-side seed proof. No tests inject a wrong card ID/index/pocket/return/key through `killCard` or `updateCard`.

### HME-NFC-006 — Pocket uniqueness and relink (High) — Closed at source level

`card_link` and unique indexes unchanged. Local-index retry now re-reads the server list (`CardsPage.tsx:114–121`). Two-connection allocation still needs staging. No dedicated unit test for `pocket_index_stale` recovery.

### HME-NFC-007 — Checked shutdown/fallback sweep (High) — Partial, reproduced

**Improved:** `reconcileSweeps` walks `nfc_card_sweeps` before a new sweep or kill. Sweep journals `inputs` and `hex` before broadcast. `remainingInputs > 0` refuses kill. Reserved TSD refuses sweep. `removedText` no longer claims funds are home for a service sweep. `forceRemove` accounts for open device transfers first.

**Remaining:** after broadcast, status is set to `sent` and `card_kill` runs immediately (`card.functions.ts:360–403`). SQL blocks only `submitting`/`uncertain` (`0006:242–243`). Independent SQL: a `sent` sweep does not block kill, and the key row is deleted. Sweep TSD is never bound with `omni_gettransaction`. `sendFromPocketDetailed` skips the available-TSD check when `sweepAll` is set (`card.server.ts:433–436`). Uncertain status write is unchecked. Duplicate sweep insert treats `23505` as success without comparing hex. `tsd_units: Number(tsd.available)` truncates above `2^53`. No `killCard` / `reconcileSweeps` server tests.

### HME-NFC-008 — Actual fee integrity (High) — Closed at source level

`verifyFundingInputs` fetches missing prevout hex, then `sendFunding` verifies, signs, recomputes the fee and checks outputs (`fund.ts:137–206`). `CardDetail` shows the returned fee. Witness coins are no longer refused for lack of scan hex. Mixed-wallet live funding is still untested on device.

### HME-NFC-009 — Token delivery proof and payment time (High) — Partial

**Improved:** `verdictMismatch` checks txid, sender, recipient, property 39 and amount (`card.server.ts:917–932`). A failed verdict write returns `txc_accepted`. Payment uses `available`. Invoice is re-read before sign. Merchant route reports `sending` until `tsd_settled` (`card.pay.ts:36–41`).

**Remaining:** cached `tsd_valid === true` returns settled with no re-bind (`card.server.ts:948`). `CARD_PAID_ON_TXC_ACCEPT=1` restores paid-on-TXC. Invoice re-read does not re-bind pay address, crypto amount or expiry timestamp. `omniVerdict` skips txid compare when the node omits `txid`. Telegram still says “Sent …” on TXC `paid`. No merchant-contract tests.

### HME-NFC-010 — Independent taps and durable outpoint reservations (Medium) — Partial

**Improved:** `reserve` before broadcast; a failed insert submits nothing. Unresolved inputs stay held; change is used only after accept. Age does not release `reserving`. Unconfirmed explorer coins spend only if this service made them.

**Remaining:** `submitted()` is best-effort. `setStatus` does not check affected rows. Insert `23505` is success even if the existing row is a different status. No unique constraint on inputs. Tests use a memory/mock store. Live 8-coin / two-worker / explorer-lag proof on Postgres was not run.

### HME-NFC-011 — Authorization and NFC workflow (Medium) — Partial

**Improved:** inspect uses `planPocketSweep`; sign happens only after approve and `assertSession`. Session generation, profile and fingerprint are checked. Native abort listener is registered first. Program checks abort after server confirm, before write.

**Remaining:** web/extension `approveCardAction` still returns `true` with no password (`approval.ts:30–31`); round 2 allowed this only if the owner accepts unlocked-session policy. `startScanning` is not raced against abort. `program()` is not under the card Web Lock. Device NFC read/write still unverified on hardware.

### HME-NFC-012 — Release verification and compatibility (Medium) — Partial

Independent this round: typecheck, 1171 tests, `lint:ci`, and disposable Postgres apply of `0000`→`0006` with the SQL cases above. Still missing: staging migration on a copy of real data, old/new client interop, merchant-contract agreement, signed APK, dependency/secret scan, phone/NFC, Telegram and Nectar. The v3 remapping of 012 onto page guards does not close this ID. Android `lint:ci` passing is a CORE-013 follow-up, not NFC-012 closure.

### HME-NFC-013 — Raw decimal token balance parsed as base-unit integer (High) — Closed at source level for the parser

`readPocketTsd` now uses `tsdDecimalToUnits` and throws on a non-decimal (`use-cards.ts:110–116`). Tests cover `"12.5"`, fractions, reserved split, and refusal of non-decimals. Server `tsdPocketBalance` requires string fields (`card.server.ts:302–308`). The remaining missing-field zeroing is 014: round 2 already named that adapter default as compounding this finding.

### HME-NFC-014 — Device TSD read still zeros missing Omni fields (High)

`use-cards.ts` reads TSD through `getTxcTokenBalance`. That handler still returns `{ balance: bal.balance ?? "0", reserved: bal.reserved ?? "0" }` (`tokens.functions.ts:134–135`). `readPocketTsd` then sees a legitimate-looking `"0"`. A malformed node reply can make inspect treat TSD as empty, sweep TXC only, and strand tokens. The server payment path is stricter; removal uses the device adapter. Tests never call `getTxcTokenBalance`.

**Acceptance:** pass the raw RPC shape through; missing `balance`/`reserved` must throw; integration test with decimal zero, missing, reserved-only and invalid values.

### HME-NFC-015 — Authentic v1 journals are quarantined (Medium)

Round-1 `PendingTransfer` at `845da97` had no `inputs`, `to` or `state`. v3 `isPending` requires all three (`card-removal.ts:621–644`). `absorb` therefore quarantines every authentic v1 record as damaged, and that card refuses every operation. The carry-over test writes a synthetic object that already has the v2/v3 fields (`card-removal.test.ts:436–437`). Fail-closed is safer than silent skip, but it is not preservation of old records in recoverable form, and there is no repair UI. If v1 was never shipped, say so with evidence; otherwise migrate the real shape.

### HME-NFC-016 — Fallback kill deletes the service key on `sent` (High)

`card_kill` allows kill while a sweep is `sent` (`0006:242–243`). `killCard` sets `sent` then kills (`card.functions.ts:360–403`). Independent SQL confirmed kill succeeds and the key row is deleted. Broadcast is not confirmation, and TSD is not judged. The device can still derive the pocket; the service copy is gone.

**Acceptance:** do not `card_kill` until the sweep is confirmed and the TSD verdict is bound, or keep the key and a recoverable record and label the outcome unconfirmed.

### HME-NFC-017 — Two devices can both sign pocket sweeps (High)

`removing_since` blocks taps and re-enable. It does not serialize on-device `signPocketSweep`. Journals are localStorage. Two unlocked devices with the same seed can Lost/Remove the same pocket. Round 2 asked for server-side cross-device removal coordination.

### HME-NFC-018 — 0006 helper functions executable by PUBLIC (Low)

Same observation as HME-GATE-003. Independent grant check: `card_cancel_waiting` and `card_in_flight` have empty ACLs (PUBLIC execute). `anon` still cannot read or write `nfc_card_payments` on this disposable database. Revoke anyway so a future table grant cannot expose a bulk decline.

## Handoff accuracy

The v3 “fixed” table is not closure. Real source improvements listed above check out. Overclaims: every ID fixed; NFC-005 tests passing the binding through `kill` (that is the client callback, not `killCard`); NFC-012 remapped away from release verification; v1 carry-over test using a non-v1 fixture. v4 correctly states that `ddc794d` does not change card source, and correctly lists unresolved staging/APK/phone checks. v4’s disposable-Postgres table is consistent with what this review independently reproduced for claim, busy, concurrent claim, removal lock, kill-while-pending and no-resurrect; this review additionally reproduced disable-during-claim and kill-on-`sent`.

## Release and re-review order

1. Fix remaining High/Medium IDs. Highest priorities: 014 (device TSD adapter), 016/007 (no key deletion on `sent`), 002 (disable vs live claim), 004/015/017 (journal compatibility and cross-device sweeps), 009 (cached verdict and merchant contract). Keep baseline blockers in [`hme-wallet_60aa12e.md`](hme-wallet_60aa12e.md) in scope for any app release.
2. Submit an exact new implementation SHA plus a handoff by ID, including the SQL cases this review reproduced.
3. Stage `0004` → `0005` → `0006` on a copy, with the card service paused. Confirm grants, two-worker disable/claim, and kill-after-confirmed-sweep.
4. Signed APK through the passing gate; phone/NFC; Telegram; Nectar; funded test pocket. No production transaction needed for audit.
5. Re-review the exact candidate. Release decision belongs to the owner. Until then this revision is **Changes requested**.

**Limitations:** No staging database, signed APK, browser/phone, live RPC/merchant, live Telegram or production grants. SQL probes used synthetic rows on a disposable cluster. No source modifications or deployment by auditor.

**Publication scope:** this Markdown report and the audit-index update only on `auditor/reports`.
