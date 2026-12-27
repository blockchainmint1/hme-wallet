# Handoff v2: NFC Tap to Pay cards in Settings — response to audit of `845da97`

| | |
|---|---|
| Implementation SHA | `1a7b52f5461eddd02c3236ebeadef68f430d0e9b` |
| Previous implementation SHA | `845da97b8f0145ba14afcc772e55b643632e2f0f` (audited; `auditor/reports:docs/audits/hme-wallet_845da97.md`) |
| Branch | `feat/nfc-cards-settings` |
| Base | `main` at `79712e4` (unchanged) |
| Repository | `blockchainmint1/hme-wallet` |
| Handoff written | 2026-12-27 |

This handoff supersedes `NFC-Tap-To-Pay-Cards-Settings-2026-12-27.md`. The feature scope is unchanged; every change in this revision is a response to a finding. Diff from the audited SHA: 32 files, +2,555 / −591.

## Responses by finding ID

### HME-NFC-001 — Replay identity (High) → fixed

- Identity is now the signed `(owner, nonce)` pair. `nfc_owner_requests` was recreated as `(owner text, nonce text, seen_at, PRIMARY KEY (owner, nonce))` in migration 0005. `burnEnvelope` inserts the pair; a unique violation is "This request was already used".
- `verifyOwner` (`src/lib/card/card.server.ts`) checks in order: `ts` is an integer; `body` is a plain object; `body.n` is a UUID (`requestNonce`); then the signature. The nonce is inside the signed canonical message, so it cannot be changed without invalidating the signature.
- Legacy clients whose bodies carry no `n` are refused with "Update HME Wallet to manage cards — this request is missing its single-use tag" before any signature check. Card taps do not use owner envelopes and are unaffected.
- Tests: `owner-requests.test.ts` — replay refused with padded/re-encoded signature text; same nonce from a different owner is a different request; five concurrent identical requests admit exactly one; untagged, short-tagged, null and array bodies refused; fail closed when the record cannot be written.

### HME-NFC-002 — Disable/removal racing a payment (High) → fixed

- **Claim at the execution boundary.** `card_claim_payment(p_payment_id)` (migration 0005) locks the payment and card rows `FOR UPDATE`, requires `status = 'active' AND enabled`, refuses if another pending row on the card has a txid or an `attempt_at` within two minutes, stamps `attempt_at`, and returns `ok | card_off | not_pending | busy`. `sendPayment` calls it immediately before building and signing; `card_off` declines the row, `busy` and RPC errors return `sending` without signing. The existing `card_payment_guard` (one pending per card) remains.
- **Turn-off cancels what is unclaimed.** `updateCard({enabled:false})` declines waiting approvals and pending rows with `txid IS NULL AND attempt_at IS NULL` ("Card turned off"), and returns `{ ok, inFlight }` where `inFlight` counts claimed attempts. `executePayment` also declines a pending row whose card is off when it is revisited.
- **Removal waits.** `killCard` refuses while `inFlightCount > 0` ("A tap on this card is still being sent — try again in a minute"); `card_kill` raises if any pending payment exists. The client rules (`card-removal.ts`) call `deps.inFlight(cardId)` before building, before resending, and before the final shutdown; any nonzero count yields `busy`.
- **Zombie rows.** `releaseStalePending` (server) marks a pending row with no txid as failed only after the two-minute attempt window; the pay endpoint GET calls it. Pending rows with a txid are rechecked by exact readback as before.
- **Webhook.** `telegram.webhook.ts` selects `enabled` and refuses to execute an approval when the card is off.
- Tests: `payment-broadcast.test.ts` (claim before sign; `card_off` declines; `busy` does not sign; pending row with card off is declined), `card-removal.test.ts` (in-flight taps block before and after turn-off and the final step), `card-server-rules.test.ts` (stale-attempt release predicates).

### HME-NFC-003 — False "removed" on TSD/empty (High) → fixed

- `TsdVerdict` is now `none | unknown | settled | rejected | mismatch`. `reconcile` removes a card only when the transfer is confirmed **and** its TSD verdict is `settled`; `unknown` → new outcome `tsd-unverified` ("Check again"), `mismatch` → `unknown`, `rejected` with an empty-reading pocket → `unknown` (contradiction). Never a kill on those paths.
- The verdict comes from a new strict server function `getOmniTxDetails` (`src/lib/txc/tokens.functions.ts`: valid only when confirmed and the node states a boolean) matched on-device by `verdictFrom(details, {from, to, tsdUnits})` against the derived wallet address, property 39 and the exact amount.
- Balance reads count `reserved` (`omni_getbalance` balance + reserved), on the server and the client.
- `inspect` requires the balance and the coin list to agree: nonzero TXC with no coins, or coins with zero TXC, is `unknown`. Coins that cannot pay their own fee are `dust` (new outcome) with Keep / Remove anyway; `buildPocketSweep` returns `{ kind: "empty" | "needs-fee", coins, totalSats }` so the caller can tell true-empty from dust.
- Tests: `card-removal.test.ts` — null verdict never removes; rejected + empty is a contradiction; mismatch; dust; stats/UTXO contradiction both ways; nonsensical balances.

### HME-NFC-004 — Removal record durability (High) → fixed

- `sendBatch` order is now: `assertSession()` → owner approval → `store.set({ state: "submitting", txid, inputs, to, … })` → broadcast → txid must equal the built txid → `store.set({ state: "sent" })`. A definite node rejection (`TxcBroadcastRejectedError`) clears the record; any other failure keeps it as `submitting`, and a later `reconcile` checks the network for it.
- `devicePendingStore` writes then reads back and throws when the value did not persist ("did not save"), throws on `setItem` failure ("storage full or blocked"), throws on damaged JSON, and throws when no storage exists at all — so nothing is broadcast without a record. Key moved to `hme:card-removal:v2:<owner>`.
- `resendable` checks `outspent(inputs)` before offering "Send again": any spent input → `unknown`.
- Session binding: `assertSession` compares `${activeProfileId}:${rootFingerprintHex(root)}` captured at hook mount with the value at sign time and at kill time.
- Multi-tab: `CardDetail` wraps every action and reconcile in `navigator.locks.request("hme:card:<cardId>", { ifAvailable: true })`; a second tab gets "Another window is working on this card".
- Tests: `card-removal.test.ts` — lost reply keeps a `submitting` record and blocks resends; unsavable record sends nothing; different txid stops; session change blocks signing and removal; quota failure and no-storage block the send; spent input blocks "Send again".

### HME-NFC-005 — Server-trusted destinations and kill binding (High) → fixed

- `verifiedPocket(seed, card)` (`use-cards.ts`) re-derives the pocket from the seed and throws on mismatch; `useCards` exposes `mismatches`. `CardDetail` shows a mismatch banner and disables Load, Move back, Lost/Remove and the funding QR (only turn-off remains). The QR and text for "send from another wallet" show the derived address only.
- `killCard` now takes a `binding { cardId, pocketIndex, pocketAddress, returnAddress }` signed inside the envelope; the server decrypts the key, derives its P2PKH address and refuses if it differs from `pocketAddress` or from the stored `pocket_address`, and sweeps only to the bound `returnAddress` (the wallet's own first receive address, derived on-device). `sendFromPocket` additionally checks `expectFrom` against the key for every send.
- Tests: `card-removal.test.ts` passes the bound address through `kill(card, sweep)`; `payment-broadcast.test.ts` exercises `expectFrom`.

### HME-NFC-006 — Pocket uniqueness and relink (High) → fixed

- Migration 0005: unique `nfc_cards_owner_pocket_once(owner_address, pocket_account)`, unique `nfc_cards_pocket_address_once(pocket_address)`; the old `nfc_cards_uid_hash_key` is dropped and replaced by the partial unique `nfc_cards_live_uid_once(uid_hash) WHERE status <> 'killed'`, so a killed card's tag can be linked again. A `DO` block raises if existing data would violate the new indexes (migration stops, nothing is changed).
- `card_link(...)` RPC takes a per-owner advisory lock, requires `p_pocket_account = max(pocket_account) + 1` for that owner (else `pocket_index_stale`), and inserts the card and its key in one transaction. `linkCard` maps errors to "Pocket number out of date — try again", "That card is already linked", "That pocket is already in use — try again"; `CardsPage` refreshes `usedIndices` and retries once on a "try again" error.
- `listCards` now throws on any read error (cards, keys, payments, used indices); the page fails closed instead of showing a partial list.

### HME-NFC-007 — Unchecked shutdown writes / abandoned TSD (High) → fixed

- `card_kill(p_card_id, p_owner)` is one transaction: raises while pending payments exist; sets `status = 'killed', enabled = false, telegram_code = null`, declines approvals, deletes the key, returns whether a row changed. Trigger `nfc_cards_no_resurrect` refuses any update that moves a card out of `killed`.
- `updateCard` writes with `.eq(owner).neq(status, 'killed').select('id')` and requires a returned row; `killCard` turns the card off (checked) before anything else.
- The fallback sweep uses the strict balance (`tsdBalanceUnits` throws on RPC failure; 0 only for address-not-found) and journals the sweep in `nfc_card_sweeps` before broadcast. An uncertain broadcast returns `{ killed: false, txid, note }` and **keeps the key**; the client shows `remove-uncertain` and the card stays until a later check. `killCard` default `sweep` is now `false`.
- Tests: `card-removal.test.ts` — disable failure stops everything; kill failure retries; uncertain sweep leaves the card and record; "Remove anyway" needs fresh approval. `card-server-rules.test.ts` covers the strict balance path indirectly via `payment-broadcast.test.ts` (node failure fails the tap).

### HME-NFC-008 — Actual fee not verified (High) → fixed

- New `src/lib/txc/prevout-check.ts`: `verifyPrevout(txid, vout, rawHex, {script, value})` (tx id must equal the hash of the raw hex; output must exist; script must equal the pocket's; value must equal the explorer's claim), `actualFee(signedHex, prevouts)` (every input must map to exactly one verified prevout; fee as bigint), `assertSaneFee` (fee must equal the planned fee, ≤ `MAX_CARD_FEE_SATS` = 0.01 TXC, vsize ≤ 20,000, rate < `TXC_MAX_FEE_RATE`).
- Applied in `pocket-sweep.ts` (device sweep), `card.server.ts` `sendFromPocket` (taps and fallback sweep) and `fund.ts` `verifyFundingFee` (loading a card; refuses inputs without `nonWitnessUtxoHex`). The PSBT library cap is set out of the way so these explicit checks produce the reason.
- Tests: `prevout-check.test.ts` (wrong id, missing output, foreign script, understated value, unverified/left-out/duplicate inputs, planned-fee mismatch, cap, rate, negative fee), `pocket-sweep.test.ts` (understated value, wrong id, wrong vout, duplicate coin, inputs/to reported, 100-coin batch under caps), `fund.test.ts`, `payment-broadcast.test.ts` (understated coin value fails the tap without a POST).

### HME-NFC-009 — Paid without TSD proof (High, inherited) → fixed

- Pre-sign: `sendFromPocket` reads `omni_getbalance` (balance + reserved) for TSD payments and refuses "The card does not hold enough TSD" or fails the tap when the balance cannot be read.
- Settlement: `nfc_card_payments.tsd_valid boolean` and `attempt_at timestamptz` added. `settlementOf(row)` answers `tsd_settled | tsd_rejected` from the row, otherwise queries `omni_gettransaction`; a confirmed boolean verdict is stored with the node's `invalidreason`. The pay endpoint GET returns `settlement: "txc_accepted" | "tsd_settled" | "tsd_rejected"` alongside the unchanged `status`; the card page shows "paid, TSD settling" / "paid" / "TSD refused".
- Recheck: the two-minute grace now runs from `attempt_at ?? created_at`, never from the invoice time alone.
- Old-client contract: `status` semantics are unchanged (`paid` = TXC network accepted the transaction, as before). `settlement` is additive. Moving NectarPay to treat only `tsd_settled` as final is a partner coordination item, not a code change here.
- Tests: `payment-broadcast.test.ts` (insufficient TSD and unreadable balance refuse before POST; attempt-based grace), `card-server-rules.test.ts` (settlement from row, unconfirmed/undecided stays `txc_accepted`, confirmed verdict stored, unreachable node).

### HME-NFC-010 — Spending every coin per tap (Medium) → fixed

- `selectPaymentCoins` (`card.server.ts`, `MAX_PAYMENT_INPUTS = 20`): the smallest single confirmed coin that covers the need; else confirmed coins largest-first; the service's own unconfirmed change only when confirmed coins cannot pay. Other coins stay free for the next tap.
- Spend memory moved from process memory to `nfc_pocket_spends` (`dbSpendStore`, 10-minute TTL, pruned on insert) so every worker excludes the same just-spent coins and sees the same change; uncertain broadcasts are remembered too.
- Tests: `card-server-rules.test.ts` (selection rules), `pocket-spends.test.ts` (shared store across ledgers, TTL, failing store), `payment-broadcast.test.ts` (spend recorded).

### HME-NFC-011 — Authorisation and NFC workflow gaps (Medium) → fixed

- The owner check is now inside the rules, immediately before signing (`deps.approve`) for Move back, Lost/Remove, Continue and Remove anyway; the UI no longer pre-approves and then signs later. `approveCardAction` falls back to a password prompt verified with `unlockWallet` when no biometric is enrolled; web keeps the unlocked wallet as the gate.
- `readCardId` awaits `addListener` before `startScanning`, handles registration failure, removes the handle and stops the scanner in `finally`, and takes an `AbortSignal`; `CardsPage` aborts the read on unmount.
- Web NFC programming writes inside the `onreading` handler while the tag that was just read is still in the field, then verifies by read-back; a different serial on read-back is reported as "A different card was read back…". The header and the confirm dialog state plainly that Web NFC cannot bind a write to a serial, so the owner must keep a single card in range.
- Tests: `nfc.test.ts` (listener awaited, listener failure, abort native and web), `nfc-routing.test.ts` (write during reading, write failure, swapped tag caught, wrong read-back URL), `card-removal.test.ts` (not-approved paths).

### HME-NFC-012 — Release compatibility, dependencies, reproducibility (Medium) → addressed as far as this environment allows

- **Old-client contract.** Clients built before this revision sign owner bodies without `n` and call `killCard` without a binding. The server refuses both with an "Update HME Wallet" message; card taps and the NectarPay endpoint are unaffected, so a member with an old build can still pay and can still manage cards after updating. Migration 0005 has no data changes other than recreating the (ephemeral, 15-minute) `nfc_owner_requests` table.
- **Dependency audit.** `bun audit` at this SHA: 129 advisories, all in pre-existing dependencies (vite dev server, ws, zod, Capacitor core 8.4.1 via two `@aparajita` plugins, xmldom, brace-expansion); none in `@capgo/capacitor-nfc` or anything this branch added. Updating them is outside this change and is listed under unresolved checks.
- **Licence.** `@capgo/capacitor-nfc@8.3.12` — MPL-2.0 (LICENSE file present in the package); lock integrity `sha512-kqjS3w56wJUxxVmr/MzdBbY1ZZt6kQgC0PzvzhMLnLSh07Ryx/+HeisUec3lan1S4dE6Rk6KmkEHg6bFBjdTfQ==`.
- **Extension ZIP.** Rebuilt from this SHA with `bun scripts/build-extension.mjs --skip-vite` after `bunx vite build`: `sha256 467a2a57c5274f44f7187be90dfe6353c379d5dfce1126c83d9b46597d2a315d  public/hme-wallet-extension.zip`. The build is not byte-reproducible across machines (Vite hashes embed build-time paths); the auditor can rebuild from the SHA and compare file lists.
- **APK.** Built by the Android workflow after merge, as before. Not built here.

## Database changes (migration `0005_card_audit_remediation.sql`)

Apply **before** the new build, after 0004 (both together on a database still at 0003 is fine; `bin/migrate hme-wallet ~/src/hme-wallet` records each file once in journal order). The migration:

1. drops and recreates `nfc_owner_requests` as `(owner, nonce, seen_at)` with PK `(owner, nonce)`;
2. adds `nfc_card_payments.attempt_at`, `nfc_card_payments.tsd_valid`;
3. creates `card_claim_payment`, `card_link`, `card_kill` (SECURITY DEFINER, EXECUTE revoked from PUBLIC/anon/authenticated, granted to service_role);
4. raises if existing cards violate the new uniqueness, then creates the unique indexes and the partial live-UID index, drops `nfc_cards_uid_hash_key`;
5. adds trigger `nfc_cards_no_resurrect`;
6. creates `nfc_card_sweeps` and `nfc_pocket_spends` (RLS enabled, service_role only).

`src/integrations/supabase/types.ts` is updated by hand to match. No new secrets or environment variables. Existing encrypted card keys and the owner derivation are untouched.

## Test results (at `1a7b52f`)

```
bunx tsc --noEmit -p tsconfig.json                                   clean
bunx vitest run                                                      113 files, 1085 tests, all passing
bunx eslint --rule 'prettier/prettier: off' --quiet <changed files>  clean
bunx vite build                                                      OK (route tree regenerated)
bun scripts/build-extension.mjs --skip-vite                          OK
git diff --check 79712e4 1a7b52f                                     clean
```

Card and NFC test cases by file: `card-removal` 36, `payment-broadcast` 14, `nfc` 12, `pocket-sweep` 11, `card-server-rules` 11 (new), `fund` 9, `nfc-routing` 8, `owner-requests` 7, `pocket-spends` 6, `payment-policy` 5, `prevout-check` 5 (new), `txc-parts` 2.

## Unresolved checks (cannot be done from this environment)

1. Migration 0004 + 0005 against a staged copy of the live database: existing cards still active and enabled, new indexes created without the `DO` block raising, grants and RLS as stated, `card_claim_payment` / `card_link` / `card_kill` callable by the service role only.
2. Two workers against the staged database: two rapid taps on one card (one must get `busy`), turn-off during a claimed attempt (attempt completes or fails; nothing new is signed), old approval after re-enable (refused by the webhook).
3. Real hardware: Android APK tap, NFC off / unsupported, cancellation; Android Chrome read, write and read-back with an expendable tag, including a swapped tag.
4. A full Lost/Remove and a Move back on a funded test pocket (TSD + TXC) against the live network, including the `tsd-unverified` wait and the dust case; a re-link of the same tag after kill.
5. Telegram approver flow with a configured test bot.
6. Dependency updates for the pre-existing `bun audit` advisories (separate change).

## Points for the auditor's attention

- Legacy owner requests are refused, not accepted with reduced protection. The only members affected are those managing cards from a build older than this SHA; they see "Update HME Wallet". Taps are unaffected.
- `paid` keeps its previous meaning on the NectarPay endpoint; the new `settlement` field is the proof-of-TSD signal. Changing what NectarPay treats as final is a coordination item with that partner.
- `pocketSpends` is now database-backed; the in-process `run` queue remains as a fast path and the database claim (`card_claim_payment` + `card_payment_guard`) is the cross-process guarantee.
- Dust left in a pocket after "Remove anyway" stays at the pocket path, which the wallet can always re-derive; the UI says so before the owner confirms.
