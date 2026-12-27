# HME Wallet — NFC Tap to Pay independent audit

**Verdict: Changes requested — do not merge or release this implementation.**

| Item | Reviewed value |
|---|---|
| Repository | [blockchainmint1/hme-wallet](https://github.com/blockchainmint1/hme-wallet) |
| Feature branch | `feat/nfc-cards-settings` |
| Implementation | [845da97b8f0145ba14afcc772e55b643632e2f0f](https://github.com/blockchainmint1/hme-wallet/commit/845da97b8f0145ba14afcc772e55b643632e2f0f) |
| Base | `79712e4bab0ee6705237fb20d9f429616fc7e166` (verified direct parent and main at audit time) |
| Handoff revision | `c2c706086a64fbc5bc52086adaeff35bcec8dcf3` (only adds handoff document) |
| Comparison | [base…implementation](https://github.com/blockchainmint1/hme-wallet/compare/79712e4bab0ee6705237fb20d9f429616fc7e166...845da97b8f0145ba14afcc772e55b643632e2f0f) |
| Handoff | [NFC-Tap-To-Pay-Cards-Settings-2026-12-27.md](https://github.com/blockchainmint1/hme-wallet/blob/c2c706086a64fbc5bc52086adaeff35bcec8dcf3/docs/handoffs/NFC-Tap-To-Pay-Cards-Settings-2026-12-27.md) |
| Audit date | 2026-12-27 |
| Prior audit index | No auditor/reports branch or docs/audits on base found when review began; first report for this change. |

## Scope and method

Reviewed the feature's 43 implementation-file changes, associated card payment, TXC signing/broadcast, wallet profile and Telegram paths, DB migrations, NFC readers/programming, UI state, tests and extension packaging. The subsequent handoff is a 44th changed file, not part of the implementation. The comparison is pinned, not the moving branch head. Project AGENTS.md, card/TXC/security rules and historical SECURITY-AUDIT.md were consulted. This is a focused change audit, not a fresh audit of every wallet chain or deployed service. No real cards, keys, live payments, production DB, deployments or source edits were used.

Positive observations: the Settings routes and dedicated page are implemented; seed-only eligibility, explicit on-device pocket derivation for the internal Load and signed pocket sweep, fixed routing origin, DB enabled checks, signed request intent, and reuse of the TXC journal are good directions. The intended Telegram-per-card model and branch 1107' are preserved. The PIN and payment guard functions take row locks, and the new request table enables RLS. They do not, however, close the following gaps. Backend custody of the individual pocket key is an intentional design decision, not a new finding. Retain that boundary.

## Findings summary

| ID | Severity | Status | Summary |
|---|---|---|---|
| HME-NFC-001 | High | Open | Replay identity is not bound to the canonical signed request |
| HME-NFC-002 | High | Open | Card disable/remove is not atomic with payment broadcast |
| HME-NFC-003 | High | Open | Removal acknowledges TSD without a positive Omni verdict |
| HME-NFC-004 | High | Open | Pending withdrawal evidence is lost on uncertain broadcast or storage failure |
| HME-NFC-005 | High | Open | External funding QR and empty-pocket removal bypass derivation checks |
| HME-NFC-006 | High | Open | Pocket uniqueness is not enforced; killed UID cannot be relinked |
| HME-NFC-007 | High | Open | Removal can report success despite failed DB writes; fallback sweep may strand tokens |
| HME-NFC-008 | High | Open | Sweep fee uses unverified explorer values instead of actual previous outputs |
| HME-NFC-009 | High | Open (inherited) | Card payment treats TXC acceptance as successful token delivery; attempt age uses invoice creation |
| HME-NFC-010 | Medium | Open | Claimed independent fee coins are all spent together |
| HME-NFC-011 | Medium | Open | Native authorization and NFC tag programming have gaps |
| HME-NFC-012 | Medium | Open | Old clients/new DB and extension release evidence require explicit acceptance |

### HME-NFC-001 — Replay identity is not canonical (High; new)

**Evidence:** `src/lib/card/card.server.ts:123-154`, `src/lib/txc/message-sign.ts:118-139`, `src/lib/card/card.functions.ts:10-16,41-45`, and `src/lib/card/owner-requests.test.ts:40-55`. The signed body contains a random nonce, but the recorded identity is a digest of the *text* signature, not the nonce or canonical authenticated message. Verification trims signature text and the envelope validator accepts an allowed length range. Equivalent encodings therefore verify unchanged but can have different recorded identity. The verifier also accepts multiple compact header forms for the same recovered compressed address. An independent offline text-normalization/hash probe confirmed that equal trimmed signature text can yield distinct replay digest values; no live request was attempted.

**Impact:** A previously authorized owner action captured within the acceptance window can be replayed despite the new table; restoring earlier enabled state, PIN, limits, or approver changes conflicts with single-use owner intent.

**Acceptance:** Authenticate a required, bounded nonce and canonical owner/action/message; atomically consume a unique owner+nonce (or canonical signed message hash) independent of signature representation. Reject noncanonical inputs; do not depend on signature uniqueness. Test equivalent accepted encodings and concurrent replays, mutation and timestamp boundaries. Decide how to safely handle legacy clients lacking a nonce (do not silently permit replay).

### HME-NFC-002 — Disable/removal is not atomic with payment execution (High; new integration)

**Evidence:** `drizzle/migrations/0004_card_enabled_hint_single_use_requests.sql:19-51` checks enabled at PIN and pending transition. `src/lib/card/card.server.ts:482-540` reads enabled before entering a process-local queue; the queued job reads keys and proceeds to create/record a tx without atomically rechecking enabled/current authorization at its actual submission boundary. `src/lib/card/card.functions.ts:107-130,148-174` mutates/removes outside this queue. `src/lib/card/card-removal.ts:268-278` disables, then starts spending on-device without checking unresolved server payments. A pending row where the subsequent enabled check fails returns declined without changing row state (server lines 487-488); GET status interprets such a row as sending, and DB pending guard can block later taps indefinitely. The webhook remains a separate path (`src/routes/api/public/telegram.webhook.ts:94-132`).

**Impact:** A tap already claimed may continue after a lost-card shutdown or race an owner's sweep. Old approvals may survive an off/on cycle. A card may also be left with a permanent pending reservation. Memory queue does not protect against different workers, restarts, or the owner's signing device. Do not promise "taps stop immediately" without explicitly handling already submitted actions.

**Acceptance:** Add durable database-serialized per-pocket authorization/reservations with enabled/status and current key/approval checks at the execution boundary; turn-off cancels unclaimed approvals and pending-without-attempt rows safely, never discards uncertain tx reservations, and reports remaining in-flight txs. Remove waits for these to settle, or shows explicit bounded recovery state. Test pause after PIN, reservation, key read, queue wait, attempt persistence, and submit; disable from another device/worker at each point, then re-enable. Verify no post-disable new authorization and no zombie pending rows. Coordinate Telegram approval and card lifecycle transactionally.

### HME-NFC-003 — Token settlement and empty state can be falsely reported (High; new)

**Evidence:** `src/components/wallet/cards/use-cards.ts:117-153` maps Omni RPC failure/unknown to null. `src/lib/card/card-removal.ts:168-193,286-312` only uses omniValid to label residual balances and otherwise calls shutdown/returns done even for a confirmed native tx with false or unknown token verdict. `inspect` (135-161) treats a nonzero reading with a builder result of empty as settled empty. `src/lib/card/pocket-sweep.ts:59-75,97-99` returns empty for zero selected coins or insufficient TXC including dust. `getTxcTokenBalance` defaults absent balance to zero (tokens.functions.ts:128-141); the removal client disregards reserved token balance.

**Independent result:** Imported the actual pure removal module with Node and synthetic dependencies: with a recorded positive TSD transfer, confirmed native tx, an empty settled reading, and each of omniValid=null and false, reconcile returned removed and invoked kill once. A nonzero TXC reading with builder empty also invoked kill. These observations are not chain tests.

**Impact:** The UI can claim tokens came home and delete the card before token acceptance is proven. Dust/temporarily incomplete UTXO data, stale or malformed upstream reads, or reserved TSD can cause false empty. This breaks the central removal promise.

**Acceptance:** For each recorded TSD transfer, require positive authenticated/fresh Omni validity and the exact intended recipient/property/amount before saying delivered. Unknown waits, false explicitly reports rejection even when a balance reads zero. Validate finite, nonnegative, complete TXC and Omni balances (including reserved amounts); reconcile actual available outputs against stats rather than calling nonzero "empty." Dust may be explicitly disclosed and abandoned only through a separate informed override. Tests reproduce all four verdict states, contradictory stats/UTXOs, reserved tokens, and stale reads. No normal kill on insufficient evidence.

### HME-NFC-004 — Removal record is not durable at submit boundary (High; new)

**Evidence:** `src/lib/card/card-removal.ts:200-228,390-454` writes the card-specific transfer only after awaiting broadcast; storage read/write errors silently become empty/no-op. `src/lib/txc/mempool.ts:194-232` correctly records a generic input journal before POST but clears it when acceptance is confirmed, and it does not preserve card removal intent/recipient/TSD details. Card flow permits the next send after a missing tx age (card-removal.ts:187-192) without a card-specific exact-input recheck. `CardDetail.tsx:87-133` auto-reconcile has a separate guard and can run in parallel with user actions, with no session/profile generation check.

**Independent result:** Synthetic quota-failure storage returned "sent" from moveBack while the device pending record was null. This is a direct execution of the actual removal module, not a live transfer.

**Impact:** A closed tab, full storage, lost response, or concurrent action can lose what was actually attempted; when an accepted tx later vanishes from view or another device tops up, the next UI action cannot account for the original transfer. Missing alone is not proof of non-broadcast; generic journal cannot reconstruct the removal state. A lost card may later disappear after an empty reading without the promised receipt.

**Acceptance:** Persist exact signed txid, immutable inputs, destination, amount, fee, attempt time and removal intent before broadcast, with storage errors blocking submit. Preserve record on uncertainty, and reconcile the same exact tx and reserved inputs with shared TXC recheck policy; use exact bytes and Omni verification. Distinguish never sent, unknown, accepted, token-valid and rejected. Add crash/quota/lost reply/reload/multi-tab race tests. Use an exclusive cross-context workflow or durable state for the same wallet/pocket. Compare captured session/profile/operation generation at every signing and destructive boundary.

### HME-NFC-005 — Some destinations and destructive checks trust server fields (High; new)

**Evidence:** Internal load checks `verifiedPocketAddress` (`CardDetail.tsx:168-184`); external funding QR/text (`CardDetail.tsx:398-404`) renders the raw server pocket address instead. `use-cards.ts:76-92,117-126,154-158` refreshes remote card addresses and checks derived identity only inside the sweep builder. `card-removal.ts:135-158,268-278,309-310` can take empty/kill paths without ever calling that builder. Force remove sends only cardId/sweep; `card.functions.ts:148-168` uses persisted server return_address and key without the client verifying the returned address or binding it to the signed removal request. 

**Impact:** The claimed "every address money goes to is derived on the phone" does not cover external deposits or service fallback. A compromised or incorrect card record can misdirect funds or cause a real pocket to be treated as empty. Backend custody is accepted, but do not add new UI trust of remote address strings.

**Acceptance:** Resolve a validated immutable card identity for all data/QR/copy/funding, status, disable and removal paths at the device. Derive the public pocket and return address, compare both to the server copy before any action, bind them and the expected card/pocket index into the signed kill intent. Server checks stored key derives the expected pocket and destination (and never sweeps an arbitrary return address). No display of a mismatched payment QR. Test replaced address, wrong index, wrong return address, mismatch with zero balance, and force-remove.

### HME-NFC-006 — No database uniqueness for pocket assignment; relinking fails (High; new feature guarantee)

**Evidence:** `CardsPage.tsx:63-98` uses max of local counter and cached usedIndices to choose the next index. `card.functions.ts:48-89,198-244` inserts caller-selected pocket_account and reports used indices, ignoring errors on list/used query. `drizzle/migrations/0000_migration.sql:1-22` uniquely constrains only uid_hash; migration 0004 does not add unique owner+index or pocket_address. Concurrent different-UID links may both choose the same pocket. Conversely killed rows retain globally unique uid_hash (`card.functions.ts:148-174`), yet UI promises relinking the same card (`CardDetail.tsx:220-224`).

**Impact:** Two cards can share one signing key and funds, with separate per-card limits and removal states. This breaks isolation and the promise never to reuse a service-exposed key. A successfully removed card cannot be linked again under the documented schema.

**Acceptance:** Backfill/detect duplicate pockets; enforce DB uniqueness for all historical owner+index and pocket addresses (not merely currently active). Allocate transactionally or reject conflicting insert and require freshly derived next index/retry. Keep permanent index history while permitting one live registration per UID, with safe uniqueness migration and atomic card+key creation. Fail closed on list/used read failures. Test two devices concurrently linking distinct cards, conflicts, killed-index nonreuse, relink same UID, and injected DB rollback.

### HME-NFC-007 — Shutdown writes are unchecked; fallback can abandon TSD (High; changed path with inherited sweep issues)

**Evidence:** `src/lib/card/card.functions.ts:148-175` ignores Supabase errors/results from status update, pending approval decline, key lookup and deletion, and returns success. `card-removal.ts:232-245,333-336` clears state on any resolved kill. `card.server.ts:253-259,266-299` fallback balance converts any Omni RPC failure to 0, so sweepAll may move all fee TXC without TSD. Service force removal then deletes the server key even on sweep failure/uncertainty, without a durable attempt journal for the fallback. `updateCard` read-then-write (107-130) also lacks a status/owner predicate on the actual write.

**Impact:** "Removed" can mean neither status change nor key deletion succeeded. Conversely a service sweep can drain TXC needed to recover still-present TSD. Removal and older client kill behavior require coordinated handling, not a best-effort success toast.

**Acceptance:** Require transactional and checked lifecycle transitions with evidence of disabled/killed state and key deletion; fail visibly on any indeterminate result. Explicit override must retain a recovery record and verified derivation path, distinguish broadcast vs confirmed; on unknown TSD balance never sign TXC-only sweep. Persist fallback attempts before broadcast, do not clear uncertainty on missing reply. Test failures for each DB write/delete, token RPC outage, uncertain broadcast, simultaneous enable/kill and older client kill. A killed state cannot be resurrected. No false “funds returned” status.

### HME-NFC-008 — Actual transaction fee is not verified (High; new sweep builder)

**Evidence:** `src/lib/card/pocket-sweep.ts:59-91,97-124` sums UTXO list values and checks feeSats/realVsize, but previous raw transaction validation checks only ownership script, not exact txid/value consistency against supplied metadata. `psbt.extractTransaction()` has maximumFeeRate 10,000,000, much higher than the shared safety cap. `card.server.ts:277-295` has the same value-trust problem and no equivalent shared post-sign fee ceiling. The shared funding path `txc/wallet.ts:235-339` also computes nominal fee from supplied legacy UTXO metadata (inherited). 

**Impact:** If explorer metadata understates the real previous output value, the actual difference between inputs and outputs becomes excess miner fee, while the nominal fee cap and displayed fee pass. Malformed/oversized estimates can also make positive holdings look uneconomic. This is a defensive source-review finding, not a demonstrated live exploit.

**Acceptance:** Decode each previous tx, verify its txid/vout, script and exact amount before selection/signing. Compute actual input minus output money using bigint from authenticated prevouts; compare to intended fee, explicit maximum absolute fee and vsize ceiling, and show actual signed fee. Reject mismatch, duplicates, absurd fee rates, inconsistent lists or unsigned ownership. Test real synthetic prevout metadata mismatch, extreme fee estimates, and largest batches; ensure zero broadcasts.

### HME-NFC-009 — Card payment confirmation does not prove TSD delivery (High; inherited; release-critical when expanding card adoption)

**Evidence:** `src/lib/card/card.server.ts:439-480,516-547` converts exact TXC acceptance/lookup to paid without validating the token transfer. The card API (`src/routes/api/public/card.pay.ts:46-61,173-183`) returns paid to merchant. Payment status recheck uses payment.created_at at server line 465, not recorded broadcast attempt time (an approval can sit for minutes before actual submission). `src/lib/txc/broadcast-recheck.ts:26-45` requires two minutes from attempt time but can receive the wrong timestamp.

**Impact:** The merchant may be told paid when an Omni transfer is rejected (e.g., token balance insufficient); the payment record can release on a fresh attempt because the invoice is old. Existing implementation had these issues; do not describe them as newly introduced by migration 0004.

**Acceptance:** Check fresh holder spendable token balance and token intent before signing; merchant/UI status distinguishes TXC accepted/pending from TSD settled; validate Omni property, recipient, amount and validity before paid. Persist attempt timestamps in the same atomic reservation; enforce grace from that timestamp and exact-input checks. Test confirmed TXC with invalid or unknown Omni, approval after several minutes and lagging explorer. Coordinate contract semantics with NectarPay before activation.

### HME-NFC-010 — Split coins don't give independent taps (Medium; new parity gap)

**Evidence:** `src/lib/card/txc-parts.ts:3-23`, `fund.ts:37-43` split funding outputs. `card.server.ts:277-301` takes **all** pocket UTXOs for every tap and creates at most one change coin; `pocket-spends.server.ts:39-70` remembers change for subsequent chained payment. The first tap spends all the split coins rather than one selected confirmed fee coin. It also scales signing/bytes with all pocket UTXOs.

**Impact:** The stated independent/back-to-back tap behavior is not delivered; later taps depend on change. Process-local TTL cannot establish correctness across workers, restarts or long outages.

**Acceptance:** Select only enough verified confirmed pocket inputs to fund a tap and fee, with bounded input count and correct Omni sender; prefer independent confirmed coins. Durable per-pocket reservation independent of process; use unconfirmed change only as explicitly supported policy. Test 8-coin pocket and sequential/concurrent taps, worker-restart/failover, expiry and conflicting chain data. If independent taps are deliberately not supported, change UI/handoff and get owner acceptance.

### HME-NFC-011 — Authorization and NFC workflow gaps (Medium; new)

**Evidence:** `CardDetail.tsx:215-235,255-268`: direct Move back has biometric gate, but Lost/Remove, continuation and force remove call signing or fallback path without that gate. `src/lib/card/approval.ts:13-15`, `native/biometric.ts:120-135` always decline on native biometric failure/unavailability, no password fallback. `src/lib/native/nfc.ts:67-85` registers async listener without awaiting its handle before start and does not handle registration rejection or late handle cleanup. `nfc-routing.ts:91-125` scans then stops, performs untargeted overwrite, only afterwards verifies the serial. Swapping tags between read and write can overwrite the wrong tag; read-back cannot undo that. Tests cover a different verification UID but not proving correct target before write.

**Impact:** Sensitive operations have inconsistent native gates; users without enrolled biometrics may be unable to manage cards. Early native events or listener failure can leave scanner in incorrect state. Wrong physical tag contents can be erased.

**Acceptance:** Allow immediate disabling with no fresh biometric, but gate actual new signing and destructive override consistently, with secure password fallback where policy requires; revalidate session after prompt/await. Await listener setup, handle errors, cancel/clean up on route exit and late handles. Do not claim Web NFC write is UID-bound; use explicit same-tag UX and post-write mismatch warning, or a supported UID-bound native write path. Test delayed registration, failure, timeout, route/foreground lifecycle, wrong card swap, NFC unavailable and no enrolled biometric. Real phone validation required.

### HME-NFC-012 — Release compatibility and tests not yet demonstrated (Medium; release gate)

**Evidence:** `0004_card_enabled_hint_single_use_requests.sql` requires schema before new backend. `burnEnvelope` handles legacy bodies with no nonce; `listCards` no longer supplies old balance field, and kill defaults sweep=true for old callers. The previous APK/extension may continue calling a shared backend. New extension ZIP is tracked and archive integrity passes; not independently rebuilt or matched byte-for-byte to a reproducible build. New dependency pinned `@capgo/capacitor-nfc@8.3.12`; lockfile records it. No independent dependency/advisory scan was run.

**Acceptance:** Document supported previous version contract, replay handling, disabled/killed state, old balance field and fallback kill behavior. Verify old APK/extension with new schema/server in staging and new clients with intended server. Rebuild signed bundled APK and MV3 ZIP from remediated pinned SHA; prove release contents and secret-scan, run dependency audit, full typecheck/lint/test and reproducible build. Do not deploy a migration in isolation if compatibility hasn't been tested. Record package license and release artifact checksums.

## Verification

| Check | Independent result |
|---|---|
| Base and commit chain | Verified direct parent = main SHA; handoff commit changes only handoff document |
| Git diff whitespace | `git diff --check base implementation`: clean |
| Test inventory | 111 tracked `*.test.ts`/`*.test.tsx` files, eight more than base |
| Focused offline probes | Actual removal module: false/null Omni verdict and nonzero empty contradiction each yielded removed; quota failure gave sent with no record. Canonicalization/hash probe: equivalent trimmed signature text gives distinct replay identity. |
| Tracked extension ZIP | ZIP integrity test passed; 351 archive entries; no runtime acceptance performed |
| Developer tests | Handoff reports 1,035 tests in 111 files passing, typecheck clean, Vite + extension build OK, changed-files ESLint with Prettier rule disabled. These are developer-reported, not independently rerun. |
| Independent full tests/build | Not run: Bun and project node_modules unavailable in audit environment; no unpinned dependency installation attempted. Default static review plus isolated synthetic Node v24 probes. |
| Backend/real devices | Not tested: no database mutation, card reading/writing, payment, production or hardware access. |

No Critical finding assigned on the evidence to date. High findings are blockers; medium items must be closed or explicitly accepted by the owner with a recorded release boundary. The eight new test files provide useful unit coverage but not enough adversarial or integration coverage of the above cases.

## Remediation / release order

1. Developer fixes findings on development branch; submit new immutable implementation SHA and finding-ID responses. No release of current SHA.
2. Stage database changes ahead of the revised service. Test existing cards default enabled, grants and RLS (anon/authenticated denied, service role only), unique constraints/history, race scenarios, migration idempotence/rollback and old/new client compatibility. Migration 0004 as submitted does not settle all findings; include any follow-up migration in handoff. Preserve existing encrypted card keys and owner derivation.
3. Build and test backend against staged migrated DB. Verify PIN lockout, disabled/locked/killed/approval transitions, replay resistance, exact token/payment confirmation, pending and recovery behavior across multiple workers. Test Telegram with real configured bot (private test chats), limit and owner flow, revocations, no credential logging.
4. Build web, extension, Android APK from exact remediated revision. Verify extension ZIP, native permissions, launch offline/bundled and preserved storage origin, update-over existing APK, settings routing and profile preservation; test retained old clients before deploy.
5. Exercise hardware/network gates below using funded test-only pockets and explicit owner authorization. Capture non-sensitive evidence and rerun full checks. Submit for re-review. Owner decides merge/deploy only after acceptance. Planned deployment sequence is compatible migration -> revised backend -> clients/release publication; verify health and rollback strategy before each.

## Device/production acceptance checklist (outstanding)

- Android APK: real NFC tap, reader status with NFC off/unsupported, cancellation, multiple taps, screen/route/background lifecycle, no biometric enrolled and locked session; verify the same UID format as NectarPay scanner and Android Chrome.
- Android Chrome: tag read, permission grant/denial, write and exact read-back with an expendable tag, wrong/different tag and tag removed during check, other handset opening the correct page; confirm no full UID/private secret is written. QR/manual fallback on non-NFC devices.
- Real payment test: load using both TSD and TXC, correct Omni validity and actual outputs, fee split and fee safety, two rapid independent taps, wrong PIN lockout, disable during payment, old approval after re-enable, Telegram approval/decline/timeout, network/node failure.
- Move back and Lost/Remove: real funded pocket, pending/confirmed/invalid/unknown TSD, verification of exact recipient and balance, fee-short/dust/many-coin and uncertain/restart recovery; cross-device state; re-link old card using fresh pocket. Remove anyway with RPC unavailable must not misstate result or strand funds silently.
- Live migration and release only after re-review: verify all actual DB functions/constraints, existing data, backup and rollback, correct linked-service bot and approvers, and an updated APK/extension on test devices. Do not use a production-funded member's wallet for these tests.

## Changed-file inventory

The following inventory is generated from the actual base-to-implementation diff (A added, M modified, D deleted). The handoff itself is added only by the later documentation commit.

```text
M	AGENTS.md
M	ANDROID.md
M	bun.lock
A	drizzle/migrations/0004_card_enabled_hint_single_use_requests.sql
M	drizzle/migrations/meta/_journal.json
M	package.json
M	public/hme-wallet-extension.zip
M	scripts/patch-android-manifest.mjs
D	src/components/wallet/TapCardCard.tsx
A	src/components/wallet/cards/CardDetail.tsx
A	src/components/wallet/cards/CardsPage.tsx
A	src/components/wallet/cards/LimitsEditor.tsx
A	src/components/wallet/cards/use-cards.ts
M	src/components/wallet/management/SharedWalletsForm.tsx
M	src/integrations/supabase/types.ts
M	src/lib/card/AGENTS.md
A	src/lib/card/approval.ts
A	src/lib/card/card-removal.test.ts
A	src/lib/card/card-removal.ts
M	src/lib/card/card.functions.ts
M	src/lib/card/card.server.ts
M	src/lib/card/client.ts
A	src/lib/card/fund.test.ts
A	src/lib/card/fund.ts
A	src/lib/card/owner-requests.test.ts
M	src/lib/card/payment-broadcast.test.ts
A	src/lib/card/pocket-spends.server.ts
A	src/lib/card/pocket-spends.test.ts
A	src/lib/card/pocket-sweep.test.ts
A	src/lib/card/pocket-sweep.ts
A	src/lib/card/txc-parts.test.ts
A	src/lib/card/txc-parts.ts
A	src/lib/native/nfc-routing.test.ts
A	src/lib/native/nfc-routing.ts
A	src/lib/native/nfc.test.ts
A	src/lib/native/nfc.ts
M	src/lib/txc/mempool.ts
M	src/routeTree.gen.ts
M	src/routes/api/public/card.pay.ts
M	src/routes/desktop.settings.tsx
A	src/routes/wallet.cards.tsx
A	src/routes/wallet.cards_.$cardId.tsx
M	src/routes/wallet.settings.tsx
```

No application files, development/default branches, or live services changed by this audit. Review approval is commit-specific.
