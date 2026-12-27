# HME Wallet — NFC Tap to Pay audit, round 2

**Date:** 2026-12-27  
**Repository:** blockchainmint1/hme-wallet  
**Branch:** `feat/nfc-cards-settings`  
**Reviewed implementation:** `1a7b52f5461eddd02c3236ebeadef68f430d0e9b`  
**Handoff-only commit:** `9abda722afddfe44e736bb02d84d6165936e9135` — `docs/handoffs/NFC-Tap-To-Pay-Cards-Settings-2026-12-27-v2.md`  
**Base:** `79712e4bab0ee6705237fb20d9f429616fc7e166` (main)  
**Previous reviewed implementation:** `845da97b8f0145ba14afcc772e55b643632e2f0f`  
**Verdict: Changes requested. Do not activate this revision.**

[Exact implementation](https://github.com/blockchainmint1/hme-wallet/tree/1a7b52f5461eddd02c3236ebeadef68f430d0e9b) · [Round 1 to round 2 diff](https://github.com/blockchainmint1/hme-wallet/compare/845da97b8f0145ba14afcc772e55b643632e2f0f...1a7b52f5461eddd02c3236ebeadef68f430d0e9b) · [v2 handoff](https://github.com/blockchainmint1/hme-wallet/blob/9abda722afddfe44e736bb02d84d6165936e9135/docs/handoffs/NFC-Tap-To-Pay-Cards-Settings-2026-12-27-v2.md) · [Round 1 report](hme-wallet_845da97.md) · [Separate baseline audit](hme-wallet_79712e4.md)

## Executive summary

The developer made substantial, useful changes: replay identity is now the signed nonce, database pocket allocation is constrained and transactional, local removal journals write before submission, lifecycle deletion is checked, actual fees are independently computed from prevouts, and the UI distinguishes unknown token settlement. Those changes are real; they are not enough to close all original findings. The most serious remaining problem is that the ordinary removal path still has a way to delete evidence of a prior unsettled TSD transfer and then automatically remove the card. The TSD balance adapter also still applies integer parsing to a decimal RPC value. The merchant settlement verifier accepts a positive token verdict without verifying the intended recipient, token or amount.

**Closure status:** 2 of 12 original findings closed at source-review level, 10 partial (remain open as release conditions), 1 additional High finding (HME-NFC-013). **Remaining: 8 High and 3 Medium.** No claim of production compromise or actual fund loss. The separate baseline review is still Changes requested (including HME-CORE-001 critical); this NFC remediation does not fix it and is not approval to merge/release the app.

| ID | Severity | Round 2 disposition | Summary |
|---|---|---|---|
| HME-NFC-001 | High | Closed (source) | Required signed owner+nonce, unique DB primary key, legacy refused |
| HME-NFC-002 | High | Partial | Claim lacks fencing, disable/approval/kill not one lifecycle transaction |
| HME-NFC-003 | High | Partial — reproduced | Repeat removal can overwrite previous unsettled TSD record |
| HME-NFC-004 | High | Partial — reproduced | Invalid journal records silently removed, v1 ignored, no exact raw retry |
| HME-NFC-005 | High | Partial | Address verification improved; mismatched settings and no-sweep key check |
| HME-NFC-006 | High | Closed (source) | Unique historical pockets/live UID, atomic link, strict list reads |
| HME-NFC-007 | High | Partial | Fallback journal not reconciled on retry; concurrent fallback/enable |
| HME-NFC-008 | High | Partial | Actual fee checked, funding checks occur after signing and witness inputs refused |
| HME-NFC-009 | High | Partial — reproduced | Settlement ignores transaction intent; reserved balance counted as spendable |
| HME-NFC-010 | Medium | Partial | DB spend memory best-effort post-broadcast; no durable coin hold |
| HME-NFC-011 | Medium | Partial | Sweep signs before approval; stale sessions and NFC cancellation |
| HME-NFC-012 | Medium | Partial | Artifact checksum verified; staging, actual release gate and compatibility pending |
| HME-NFC-013 | High | Open — newly identified, inherited | Raw decimal Omni balance parsed as base-unit integer |

## Method and independent evidence

- Fetched named branch, main and reporting branch; verified full SHA/parent lineage. Implementation diff against c2c7060 (first handoff parent) contains 32 files; prior implementation comparison includes initial handoff and totals 33 files (+2653/-591). 9abda72 adds only v2 handoff. Reviewed affected migration, route handlers, payment and removal logic, wallet adapter/UI, NFC implementations, changed tests and build claims. Reviewed prior report and audit index as published. Base/current main unchanged; no code edits, commits to development branches, merges, deployments, live chain transactions, actual wallet data or production DB access.
- Developer reports 113 test files, 1085 passing tests, typecheck, changed-file lint (with prettier rule disabled), Vite and extension builds passing; 129 dependency advisories pre-existing, no NFC plugin advisories; not independently rerun. No Bun, node_modules, PostgreSQL or native devices in audit environment. Independently counted 113 `src/**/*.test.*` files; `git diff --check` clean across base and prior audited version. Independently verified extension archive integrity via unzip test and SHA256 `467a2a57c5274f44f7187be90dfe6353c379d5dfce1126c83d9b46597d2a315d` equals handoff. This verifies the committed bytes, not a reproducible build or dependency scan, signatures or binary-source equivalence.
- Offline Node v24.24.0 probes against actual `card-removal.ts` (type-only import, synthetic storage, mocked balance/status/sign/broadcast/kill callbacks) and actual `card.server.ts` functions (import stubs for unrelated crypto/sign/builder/ledger libs; synthetic fetch and fake DB responses). No real signatures or requests sent. Also evaluated the exact balance adapter BigInt expression on raw decimal fixtures (not a React runtime test). Observations included below. These reproduce specific control-flow failures in the reviewed implementation, not browser/production outcomes. SQL locking and hardware concerns are static and need actual staged tests.
- Findings retain earlier IDs and severities; "closed (source)" means original implementation issue is addressed by inspection, not that the staged deployment gate has passed. "Partial" means remediation exists but a material acceptance criterion remains unmet. Scope is Round 2 NFC delta and affected baseline dependencies, not a new full-app audit. Previously agreed card-pocket custody and Telegram model are retained.

## Findings by ID

### HME-NFC-001 — Replay identity (High) — Closed at source level

`card.server.ts:124–177` verifies action/time/object/UUID nonce/signature then consumes signed owner+nonce; `card.functions.ts:51–56` uniformly opens owner requests; `card/client.ts:64–76` supplies random UUID in signed body. `0005_card_audit_remediation.sql:20–29` uses PRIMARY KEY(owner, nonce); expiry is longer than signature window. Tests cover concurrent nonce replays and alternate signature encodings. Old untagged requests refused as specified, rather than permitting replay. No alternate source path found that bypasses nonce consumption. **Closure:** original replay identity bug closed by source. Stage actual concurrent insert/RLS, old-client rejection, clock/skew and migration sequencing; coordinate server downtime because old schema/server expectations differ and 0005 drops/recreates the ephemeral replay table. Do not deploy 0005 while old server still handles management requests.

### HME-NFC-002 — Disable/approval vs payment execution (High) — Partial

**Improved:** 0005 `card_claim_payment` checks active/enabled with row locks and stamps attempt time; decline unclaimed requests on off; `card_kill` refuses pending rows; Telegram checks enabled.

**Remaining evidence:** `0005:35–55` permits reclaim after 2 minutes but returns only text, not a fenced unique claim ID/version. `card.server.ts:597–612` releases from a previously read timestamp, filtering merely id/status/null txid and returns failed regardless of result, no expected attempt timestamp or checked affected row. Independent probe supplied DB error; actual function returned **failed** anyway. A fresh claim between stale read and write can be cancelled. `:685–735` loads key, fetches chain data and signs after claim; the before-broadcast write has no claim-version predicate. A paused worker can outlive the lease and still persist against another worker's newer pending attempt. Off path at `:657–670,687–695` can decline a claimed but not-yet-txid row, also without verifying attempt ownership. `card.functions.ts:152–182` writes enabled then cancels rows in separate queries (and reports error if cleanup fails); `telegram.webhook.ts:82–125` reads current approvers/status then transitions approval separately, no approval/lifecycle version. Off/on interleavings and revoked approvers are not fenced. `card-removal.ts:385–398` uses possibly stale `card.enabled`; device checks in-flight as a snapshot, not exclusive cross-device reservation. `card.functions.ts:221–278` turns off, then sweeps before atomic final kill with no durable removing claim blocking re-enable or competing sweep. `inFlightCount:59–68` omits old/unclaimed pending rows whereas kill rejects any pending, leading to stranded removals until queried. The claim locks a payment before card while creation/status guards involve card locks; verify deadlocks/retry behavior with real DB.

**Acceptance:** One DB-coordinated authoritative lifecycle/approval generation and fenced payment attempt token with checked CAS for release, sign authorization, journal, finalization and all retry/error paths. Disable atomically invalidates old approvals/reservations and prevents stale resumes; keep uncertain submitted attempts reserved; report actual authoritative state and in-flight count. Lock card/pocket for removal and fallback until final/recovery decision; no re-enable/new claims while removing. Stage deterministic two-worker barriers around PIN, approval, key read, lease expiration, disable/re-enable, before-broadcast, DB timeout and kill, including stale snapshot and webhook retry. Verify failed DB writes never report success/failure as though authoritative. Missing bot configuration must also fail webhook authentication closed (inherited `card.server.ts:551–555` derives a predictable secret when neither token configured); test absent configuration with previously linked approvers.

### HME-NFC-003 — TSD settlement and empty state (High) — Partial, reproduced

**Improved:** strict Omni details and `verdictFrom` compare sender/recipient/property/amount (`use-cards.ts:88–101,212–225`); `reconcile:406–447` blocks unknown/mismatch, contradiction, pending, dust and nonempty pockets. Good direct-path correction.

**Remaining evidence:** `card-removal.ts:279–334` calls `standing` for earlier transfer but, once confirmed, never inspects its TSD verdict before building another transfer; overwrites the only per-card record. `:385–398,451–454` invoke same path for repeat Lost/Remove or continue. Probe with earlier confirmed TSD transfer (verdict unknown) and residual TXC: normal `reconcile` returned **tsd-unverified**; repeated Lost/Remove returned **sent** and replaced old record with a TXC-only one; confirming new transfer with empty pocket produced **removed** and invoked kill, although earlier token settlement was never proven. Conditions can occur with partial sweeps or lagging token index; this was actual rule control flow with synthetic callbacks, not a network event. `inspect:217–224` checks stats vs UTXOs only for non-built plans, and only zero/nonzero equivalence, not actual complete totals. Balance adapter unit issue is separately HME-NFC-013.

**Acceptance:** All money-moving/reconcile/removal paths share one ledger of unresolved transfer proofs, not the last transfer only. No new batch may discard unknown/mismatched TSD verdict; rejected TSD must be explicitly reconciled to known remaining tokens and recovery intent. Exact totals and completeness compared for built and empty/dust plans, including reserved/pending. Add regression reproducing the above, repeated button/reload across multiple batches and mismatched amounts/addresses, with no normal kill until ALL TSD obligations verified and pocket confirmed empty.

### HME-NFC-004 — Durable exact removal attempts (High) — Partial, reproduced

**Improved:** `card-removal.ts:301–334,563–575` writes, reads back, preserves submitting record on uncertain broadcast and checks returned txid. Missing grace/outspent and Web Locks improve safety.

**Remaining evidence:** `:535–561` reads only v2 (v1 key was used by 845da97); valid JSON containing an invalid transfer silently drops that transfer even if corresponding removing flag survives. Actual storage probe showed v1 record present but v2 get/tracked empty; a malformed v2 entry with removing flag survived as a removal with no record; empty-reading `reconcile` invoked kill. Test at `card-removal.test.ts:393–401` explicitly expects malformed shape to be ignored. Original implementation not deployed according to handoff, but upgrade compatibility with any test/distributed builds still needs safe handling. `PendingTransfer:51–77` stores hash and inputs but not raw signed bytes; `sendBatch:284–319` rebuilds after missing-grace, not byte-for-byte replay of exact attempt, may use a different set of inputs, and replaces previous record. `CardDetail.tsx:49–57` explicitly runs without lock when Web Locks absent. The lock wraps `act` and `settle` (97–143), but not funding, settings, keep, or linking; per-card only, shared owner journal is read-modify-write. It is not cross-device. Session check compares only current profile/fingerprint and lacks generation/unmount guard (see 011 and HME-CORE-002). `outspent:227–234` converts all nontruthy `spent` to unspent; validate strictly.

**Acceptance:** Versioned fail-closed journal/migration preserving old or malformed active records in recoverable form, no silent skip; durable exact bytes/hash+immutable intent and multi-batch proof history, safely reconcile/rebroadcast identical raw tx or prove definitive nonacceptance before renewed intent. Strict input status; bind operation lifecycle/session generation. Ensure exclusive writes across same wallet/pocket/device and robust server-side cross-device removal coordination; enforce supported Web Locks or fail closed. Test quota, malformed valid JSON vs invalid syntax, v1 migration, lost reply, different hash, stale/invalid outspend, multi-tab and two-device restart. No send/deletion after uncertainty or failed journal persistence.

### HME-NFC-005 — Derived destinations and kill binding (High) — Partial

**Improved:** `use-cards.ts:58–79` derives pocket/return; `CardDetail` hides payment QR and blocks money controls on mismatch; `killCard:207–219` binds card/index/pocket/return and `sendFromPocket:373–374` verifies key-to-address before server sweep.

**Remaining:** `CardDetail.tsx:152–159,373–389,468–503+` does not enforce mismatch in change path, and enable switch only disabled for removing/busy. A mismatched card can be enabled, unlocked or have PIN/limits/approvers changed; this contradicts "only turn-off remains." Program flow not bound to session; load only checks pocket (not return record) at sign path, after earlier render mismatch gate. `card.functions.ts:233–245,276–278`: stored key is checked for read error but actual key-derived address check only occurs inside sweep send; normal no-sweep kill can delete an unrelated/mismatching stored key without checking it. An absent key is accepted as removed without explicitly diagnosing corruption. Signed intent compares stored return address on server, which cannot itself derive from full seed; this is an owner-authenticated binding, not cryptographic proof of seed derivation server-side.

**Acceptance:** Single immutable verified card context checked inside every privileged handler, not only buttons; mismatch permits only disable and safe diagnostic/recovery. Verify actual key-derived pocket/binding before any non-idempotent delete, distinguish missing/corrupt key from already-killed state; re-check tuple and state at final DB mutation. Tests inject wrong card ID/index/pocket/return/key, stale UI and direct callbacks for load/enable/settings/program/normal and override kill. No incorrect destination, action or key deletion.

### HME-NFC-006 — Pocket uniqueness and relink (High) — Closed at source level

`0005:61–103` provides historical owner/pocket and global address uniqueness, partial non-killed UID index, duplicate preflight and per-owner allocation advisory lock plus atomic card/key insert; `card.functions.ts:74–106,315–370` maps uniqueness and list errors. No remaining source gap in the original DB uniqueness/relink requirement found. Real two-connection allocation/relink and migration rollback/grants checks still mandatory. Minor compatibility issue: `CardsPage.tsx:84–112` uses max(local next index, server next) while RPC insists exact server max+1; if local counter is ahead, retry sends same invalid number. Test and provide safe recovery without reusing historical pocket keys in 012.

### HME-NFC-007 — Checked shutdown/fallback sweep (High) — Partial

**Improved:** `0005:111–150` atomic `card_kill` and no resurrection trigger; `card.functions.ts:231–278` records sweep before broadcast and retains key on explicit uncertainty, rejects unknown token balance. UI warns owner about leftover derivation path.

**Remaining evidence:** `card.functions.ts:237–275` inserts fallback record but no code reads/reconciles prior `nfc_card_sweeps` record before a later fallback or final kill. A retry after submitting/uncertain or loss of result can build a new sweep from a new balance/UTXO snapshot; non-sweep kill also ignores outstanding fallback journal. Status writes at 259/263/267 unchecked; duplicate insert accepted without validating/reusing exact durable record; generic crash leaves submitting record. A successful TXC broadcast sets sent then kills immediately, not positive token proof; explicit override may choose abandonment, but then must retain recoverable record and explicitly label unconfirmed outcome. Server cap takes at most 100 coins (`card.server.ts:393–394`), may leave remainder, and sends total TSD including reserved. `shutDown:360–362` forgets local record; `removedText:619–627` says service sent what was left, even if partial or not token-settled. `forceRemove:468–471` does not check local unresolved transfer state before override; warning is useful but uncertainty should be retained and tracked. No database cross-worker exclusive sweep claim as in 002. Source-confirmed gap, no real sweep performed.

**Acceptance:** Durable per-card removal/sweep state machine under same lifecycle fence as payment, query and reconcile prior exact signed bytes/inputs/token intent before any retry or deletion; block ambiguous or unchecked DB status writes, keep key and reservations until reconciled or explicit separate informed abandonment of *known* remaining amounts with persistent recovery record. Distinguish submitted/confirmed/settled/rejected/partial; don't claim all funds home when status is only sent. Handle >100 coins and reserved tokens, repeat override, crash before/after submit, concurrent remote enable/kill and stale client. No key deletion on uncertain outcome; verify no-resurrection and RPC permissions in staging.

### HME-NFC-008 — Actual fee integrity (High) — Partial

**Improved:** `prevout-check.ts:38–103` decodes txid/vout/script/value and recomputes signed input/output difference, rejects duplicate/unverified coins and fee above 0.01 TXC or excessive vsize/rate. Client sweep and server tap use verification before signing and signed fee check before submission (`pocket-sweep.ts:74–116,129+`; `card.server.ts:384–438`). Original legacy overfee path appears blocked at broadcast. Tests for raw mismatches, duplicates and pathological fees added; not independently run because dependencies missing.

**Remaining:** `fund.ts:117–151` calls shared `buildAndSignTx` before `verifyFundingFee`, not before signing as required. `scan.ts:274–297` obtains full prevout hex only for legacy; funding rejects witness coins rather than obtaining verified full prevouts or selecting only valid legacy inputs. A mixed wallet can unexpectedly fail even if usable funds exist. `CardDetail.tsx:201–202` displays planned fee, ignoring actual returned fee (dust bump). Server loop does not reject duplicate outpoint metadata until selected/signed actual fee; ensure only verified unique outpoints enter selection. The real broadcast safety ceiling is substantial improvement; residual issues concern pre-sign policy and compatible funding/accurate UI, not a demonstrated high-fee broadcast.

**Acceptance:** Verify all selected prevouts before sign with consistent immutable bytes and ownership, then repeat actual-fee and tx-intent check; include witness/mixed-wallet support or explicit tested safe restriction, owner-visible actual fee. Test wrong inputs, duplicated list including unselected duplicates, dust fee adjustment, witness paths, absurd fees and >100 inputs; no signer/broadcast invoked on invalid preconditions. Confirm synthetic signed fixtures in full suite.

### HME-NFC-009 — Token delivery proof and payment time (High) — Partial, reproduced

**Improved:** attempt time stamped instead of creation for recheck; fresh RPC balance read, new merchant settlement field; wallet status can distinguish TXC accepted vs settled.

**Remaining:** `card.server.ts:291–310,791–809` retrieves reference address/amount/property but `settlementOf` only checks `valid` and caches boolean. Does not compare source pocket, recipient, property 39, exact amount or confirmed tx identity against payment row. Offline actual function given a mocked confirmed valid RPC response with different property, destination and amount returned **tsd_settled**, wrote `tsd_valid:true`, even with supplied payment intent; DB mock write also returned an error and result remained claimed settled. Tests at `card-server-rules.test.ts:115–134` bless `valid:true` without intent fields. `tsdBalanceUnits:280–287` returns available+reserved; `sendFromPocket:375–378` uses this total as spendable. Probe with available zero and reserved 12 TSD returned 1,200,000,000 units, sufficient for an otherwise unavailable token send. This can lead to TXC fee spent for a token send that is rejected. `card.pay.ts:183–193` and Telegram webhook :125–131 still announce "paid" on TXC accepted; old contract remains, partner hasn't accepted settlement semantics according to handoff. Current invoice resolver (`card.server.ts:470–512`) validates amount but selected response type omits ID/status/chain/token/expiry and no freshness recheck at approval/claim; see related baseline HME-CORE-008. Do not infer an actual external exploit from mocked RPC.

**Acceptance:** Strict authenticated fresh Omni verdict bound to exact txid, card pocket sender, recipient, property and integer amount; missing/mismatch/unknown not settled, validate DB write/immutable intent association. Use available/spendable balance for payment, keep reserved distinct (and wait before sweep). Revalidate exact invoice identity/asset/expiry at execution including delayed Telegram approval. Coordinate merchant contract explicitly: no paid/delivery signal until verified TSD, TXC-only status clearly pending; migration/compatibility test old caller and new client. Tests include wrong receiver, property, amount, source, invalid/unknown verdict, reserved-only balance, expiry, failed verdict write, RPC lag/reorg, approval grace. See 002 for fencing.

### HME-NFC-010 — Independent taps and durable outpoint reservations (Medium) — Partial

**Improved:** `selectPaymentCoins:325–342` chooses smallest sufficient confirmed coin, bounded inputs and falls back when needed; durable DB table exists. `pocket-spends.server.ts:77–117` shares recorded effects across workers.

**Remaining:** `card.server.ts:439–452` writes spend ledger only after submit and swallows failures. Process crash after submit but before note / DB write failure means subsequent tap can select same stale explorer outpoint (pending row guards only until marked paid or reconciled; reconciliation doesn't populate ledger). Conflicts clear all ledger rows for the pocket (`pocket-spends.server.ts:94–120`); TTL expiry deletes even unresolved spends. `pocketCoins:217–224` includes any unconfirmed explorer coin, not just known own change, while `selectPaymentCoins` assumes false-confirmation coins are trusted fallback. No actual cross-worker durable outpoint reservation at sign boundary. Risk primarily conflicts/fee/availability, not an asserted double-spend of finalized coins.

**Acceptance:** Persist verified reservation and exact bytes before submission (atomically tied to fenced claim), reconcile not merely age-delete, release only established nonacceptance/spend evidence; skip unresolved inputs in all worker views. Do not discard other valid reservations on conflict. Explicitly restrict and test unconfirmed change policy, validate own chain of known outputs. Test 8-coin pocket, two workers, missed post-submit write, crash/restart, explorer lag >TTL, external unconfirmed/conflicting coins. Repeated taps select independent available coins or fail clearly.

### HME-NFC-011 — Authorization and NFC workflow (Medium) — Partial

**Improved:** native password fallback if no biometric, session comparison near send/kill, awaited listener and reader abort signal; Web NFC warning accurately admits write targets tag in range and verification cannot undo wrong write.

**Remaining:** `card-removal.ts:213,293–303` calls build before assertion/approval; `RemovalDeps.build:105` is explicitly build-and-sign, `use-cards.ts:189–208` calls `buildPocketSweep` which signs at `pocket-sweep.ts:114`. Auto-reconcile also calls inspect/build. Probe denied approval and observed build invoked once before approval (signer stub; actual signing follows source). `CardDetail.tsx:152–159,167–201,296–320` and `CardsPage.tsx:70–112` retain seed/root across approvals/network awaits without session generation recheck immediately at signatures; `use-cards:123–126,250–253` same-profile re-unlock or unmounted component may leave stale ref, no global generation (baseline 002). Web uses existing unlocked-session policy (`approval.ts:30–40`), not a fresh password check, accepted only if owner acknowledges that policy and lock boundary reliably enforced. `nfc.ts:69–111` timeout and abort listener start only after awaiting import/status/listener; awaits startScanning before result, so hung start/register cannot promptly abort. `nfc-routing.ts:88–139` internal timeout only; no route cancellation from CardDetail program call, late UID confirmation can run after route exit; before write check external lifecycle/abort. NFC read/write still device-only verification.

**Acceptance:** Separate unsigned inspection/plan from signing, assert fresh session generation and intended profile before every signer, after approval and awaited IO. Explicit policy for web/native unavailable/cancelled biometric. Never sign on reconcile or denied owner approval. Lifecycle cancellation during plugin import/status/register/start/write/verification; clean up late handles without stopping newer scan, check route/lock before write. Test deferred promises, unmount/relock/same-profile unlock and wrong tag swap; actual Android/Chrome tests.

### HME-NFC-012 — Release verification and compatibility (Medium) — Partial

Developer supplied handoff with legacy owner contract, MPL-2.0 license, audit advisory count and extension checksum; independently verified ZIP SHA256 and central-directory integrity. No independently reproduced build, dependency/secret scan, signed APK, real migrations or old client interop. Missing actual SQL concurrency tests is significant given 002/007. Funding mixed-wallet behavior and local index-ahead recovery (006) need compatibility coverage. Base 13 findings are separate blockers; Android workflow still lacks explicit full regression gate (CORE-013).

**Acceptance:** Staged DB 0004 then 0005 (or successor only after final fixes) on safe copy, stop/drain old API during incompatible schema transition, preflight existing duplicate and pending payment state, preserve keys and history; verify exact schema, grants/RLS, rollback compatibility and old/new clients including management rejection with clear update/recovery. Test old merchant contract and agree new settlement semantics. Actual independent full locked-deps suite/typecheck/lint/build, dependency audit triage (including transitive advisories), secret scan, signed APK certificate/permission/bundled origin, MV3 release contents/checksums/source provenance, phone and test-chain flows. Do not defer blocker verification to production.

### HME-NFC-013 — Raw decimal token balance parsed as base-unit integer (High) — Newly identified, inherited

**Evidence:** `src/lib/txc/tokens.functions.ts:63–66,123–141` returns raw Omni decimal balance/reserved strings for divisible token. `src/components/wallet/cards/use-cards.ts:180–186` calls `BigInt(tsd.balance) + BigInt(tsd.reserved ?? "0")` directly, unlike `tsdDecimalToUnits:82–86` in same file. Earlier 845da97 also used BigInt(balance); this revision adds reserved but retains wrong unit conversion. The exact adapter expression evaluated independently against normal raw fixtures "0.00000000" and "12.50000000" throws SyntaxError; "12" gives 12 base units rather than 1,200,000,000. Valid decimals fail closed as unknown via inspect, but members cannot reliably return funds or finish normal removal; integer formatting can severely undercount and sweep wrong amount. For raw RPC lacking balance `tokens.functions.ts:135` defaults to zero without strict shape validation, compounding incomplete-read risk. Reserve total must not be sent as available balance (009). Existing card-removal tests use already-converted mock bigint, so do not cover adapter.

**Acceptance:** Strict TSD-specific decimal conversion to integer atomic units with divisibility and exact precision, separate available/reserved, unknown missing/malformed vs explicitly legitimate zero, consistency with per-address totals and Omni verdict; never coerce missing or unreadable balance to empty nor send reserved funds. Integration tests spanning actual adapter/server response with decimal zero, fractional/whole, reserved-only, missing and invalid values; funded test pocket, sweep exact available units and retain card until reserved settles/all funds accounted. Re-run normal Lost/Remove and Move back on staged test wallet before activation.

## Release and re-review order

1. Fix partial/open IDs (prior 002–005, 007–012, new 013). Highest priorities 003/004/013 fund retention and 002/007/009 cross-worker lifecycle/token proof. Keep separate baseline blockers HME-CORE-001–013 in scope for any app release. No production funds/secret sharing or live migration for diagnostics.
2. Developer submits exact new implementation SHA plus handoff by ID, including integration tests for the reproduced regressions, DB fence/migration design, old-client journal compatibility and merchant settlement contract.
3. Stage migration 0004 then 0005 then any follow-up migration in order, under controlled maintenance; validate preflight/backup/rollback, grants, actual two-worker barriers, webhook config, payment idempotency and recovery. Do not apply only migration to production while old/new server mix is unresolved.
4. Verify full tests/typecheck/lint, production web/extension, signed bundled APK (artifact SHA, signing cert, permissions, native origin), dependency and secret scans; old APK/extension behavior, local data preservation, mixed wallets, Android NFC disabled/unavailable, lock/unlock/background/route exit, Android Chrome read/write/readback with spare/swapped tag, same-UID relink, funded test pocket (confirmed TXC, actual TSD settlement, reserved tokens, dust, >100 inputs), lost reply, exact retry, Telegram configured/unconfigured, Nectar merchant status. No production transaction needed for audit.
5. Re-review exact candidate and record closure of all prior IDs. Release decision belongs to owner. Until then this revision is **Changes requested**, even though two source findings closed.

**Limitations:** No real PostgreSQL, dependency runtime, signed APK, browser/phone, live RPC/merchant, live Telegram or deployed configuration tested. All offline probes used synthetic data and mocks. No actual member balance, secret, key or payment recorded. No source modifications or deployment by auditor.

## Changed-file inventory (implementation delta from c2c7060 to 1a7b52f)

```
M	AGENTS.md
A	drizzle/migrations/0005_card_audit_remediation.sql
M	drizzle/migrations/meta/_journal.json
M	public/hme-wallet-extension.zip
M	src/components/wallet/cards/CardDetail.tsx
M	src/components/wallet/cards/CardsPage.tsx
M	src/components/wallet/cards/use-cards.ts
M	src/integrations/supabase/types.ts
M	src/lib/card/AGENTS.md
M	src/lib/card/approval.ts
M	src/lib/card/card-removal.test.ts
M	src/lib/card/card-removal.ts
A	src/lib/card/card-server-rules.test.ts
M	src/lib/card/card.functions.ts
M	src/lib/card/card.server.ts
M	src/lib/card/fund.test.ts
M	src/lib/card/fund.ts
M	src/lib/card/owner-requests.test.ts
M	src/lib/card/payment-broadcast.test.ts
M	src/lib/card/pocket-spends.server.ts
M	src/lib/card/pocket-spends.test.ts
M	src/lib/card/pocket-sweep.test.ts
M	src/lib/card/pocket-sweep.ts
M	src/lib/native/nfc-routing.test.ts
M	src/lib/native/nfc-routing.ts
M	src/lib/native/nfc.test.ts
M	src/lib/native/nfc.ts
A	src/lib/txc/prevout-check.test.ts
A	src/lib/txc/prevout-check.ts
M	src/lib/txc/tokens.functions.ts
M	src/routes/api/public/card.pay.ts
M	src/routes/api/public/telegram.webhook.ts
```

Handoff 9abda72 adds only the v2 Markdown handoff.
