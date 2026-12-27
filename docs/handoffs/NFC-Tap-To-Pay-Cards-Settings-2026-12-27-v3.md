# Handoff v3: NFC Tap to Pay cards in Settings — response to audit of `1a7b52f`

| | |
|---|---|
| Implementation SHA | `08bb4fb98b0119a47a890634c1a2e6716da4b36e` |
| Previous implementation SHA | `1a7b52f5461eddd02c3236ebeadef68f430d0e9b` (audited; `auditor/reports:docs/audits/hme-wallet_1a7b52f.md`, publication `63b8c78d`) |
| Branch | `feat/nfc-cards-settings` |
| Base | `main` at `79712e4`, plus `fix/baseline-audit` at `60aa12e` merged in at `7639d2e` (baseline remediation, handed off separately in `Baseline-Audit-Remediation-2026-12-27.md`) |
| Repository | `blockchainmint1/hme-wallet` |
| Handoff written | 2026-12-27 |

This handoff supersedes `NFC-Tap-To-Pay-Cards-Settings-2026-12-27-v2.md`. The feature scope is unchanged. Every change in commit `08bb4fb` is a response to a round-2 finding. Diff of the round-3 commit alone (`7639d2e..08bb4fb`): 27 files, +2,646 / −802. Diff from the audited SHA including the merged baseline work: 67 files, +5,249 / −1,100.

Audit round 2 closed HME-NFC-001 and HME-NFC-006. Those are not touched again, except that NFC-006's `card_link` RPC is unchanged and the pocket-number retry on the page now uses the server's own `max(used)+1` (see 002/004 below).

## Database migration order

Migrations must run in order on the self-hosted Supabase: `0004` → `0005` → `0006_card_lifecycle_fence`. Migration 0006 is additive (new columns with defaults, new functions, one dropped function `card_kill(uuid, text)` replaced by a five-argument version). It should run in a short maintenance window with the card service paused, because the payment code of `08bb4fb` requires the jsonb reply of the new `card_claim_payment`: against the old function every tap reports `sending` and signs nothing (fail closed, see 002). No data is rewritten; no envelope, profile or wallet storage is touched.

## Responses by finding ID

### HME-NFC-002 — Disable/removal racing a payment (High) → fixed

What round 2 found: the turn-off and kill paths read state outside the claim transaction, the Telegram approve path re-read `enabled` without a lock, a worker could lose its claim and still write, and the webhook had a weak secret fallback.

- **One lifecycle lock.** Migration 0006 adds `nfc_cards.lifecycle_version` and `removing_since`. `card_begin_removal(card, owner)` locks the card, sets `enabled = false` and `removing_since = now()`, bumps `lifecycle_version`, declines waiting approvals and unclaimed pending rows, and returns `{ok, in_flight, lifecycle, removing_since}`. It is idempotent. `card_keep` clears the lock (the card stays off). `card_set_enabled` refuses `enabled = true` while `removing_since` is set or no PIN is on file. The `nfc_cards_no_resurrect` trigger now also refuses `enabled = true` while `removing_since` is set, so no code path (including a direct write) can turn a card on during removal.
- **Claim with a token.** `card_claim_payment` locks the card FOR UPDATE first, then the row, and returns jsonb `{result: ok|card_off|busy|not_pending, token, lifecycle}`. `card_off` is decided inside the transaction and declines the unclaimed row there. The token is a fresh UUID written to `nfc_card_payments.attempt_token`.
- **Fenced writes.** `sendPayment` performs every write to the row through `fencedUpdate(db, patch, {id, token, status:'pending', txidIs, attemptAt})`, which appends `.select("id")` and treats anything but exactly one changed row as not done. The attempt save (txid, inputs, attempt_at) is fenced; if it does not land, `PaymentAttemptLostError` stops the worker before broadcast and the pocket reservation is released. `paid`, `failed` and `declined` are fenced the same way; a write that does not land reports `sending`, never `paid`. `releaseStalePending` is a compare-and-swap on `attempt_at` and `attempt_token` and returns null when it changed no row.
- **Approve and decline on Telegram** go through `card_approve_payment(payment, chat_id, ttl)` and `card_decline_payment(payment, chat_id)`, which lock the card and check approver, status, expiry and `enabled`/`removing_since` in one transaction; linking an approver is `card_link_approver` (max three, lock held). The webhook no longer reads `enabled` on its own.
- **Webhook secret.** `telegramWebhookSecret()` returns `TELEGRAM_WEBHOOK_SECRET` (≥16 chars), else a SHA-256 derivation of the bot token, else `null`; with `null` the route answers 401 to every call. The `TELEGRAM_API_KEY` fallback is gone.
- **Legacy claim.** A claim reply that is not jsonb with a string `result` (and a `token` when `ok`) makes the worker return `sending` with "The card service is being updated" and sign nothing.
- Tests: `payment-broadcast.test.ts` (fenced attempt save refused → nothing submitted and the reservation released; another worker's token → nothing written; card off or `removing_since` → declined inside the claim; legacy string claim → nothing signed; paid write refused → `sending`), `card-server-rules.test.ts` (CAS release filters; zero rows changed → null; webhook secret null/derived/explicit).

### HME-NFC-003 — False "removed" on TSD/empty (High) → fixed

What round 2 reproduced: a second press of Lost/Remove overwrote the only transfer record and could remove a card whose TSD transfer had not been verified.

- **Every transfer stays on record.** `PendingStore` now keeps a list per card (`list(cardId)`), `get` returns the latest open one, and `set` upserts by txid. `PendingTransfer.state` is `submitting | sent | settled | rejected` with a `verdict` (`none | settled | rejected`) once settled. `sendBatch` first runs `accountForAll`: every open transfer is checked; a pending, unknown-status or TSD-unverified transfer blocks any new send, a mismatched verdict blocks everything with `unknown`. Only transfers that are confirmed with a bound verdict are marked `settled`, and the record is kept, not replaced.
- **Removal needs the whole history settled.** `reconcile` removes the card only when every recorded transfer is settled, no transfer is missing, no TSD verdict is rejected without a later settled TSD transfer, and the pocket reads empty with no mempool activity. `beginRemoval` with transfers on record delegates to `reconcile`; it never shuts the card down itself.
- **Reserved TSD** (`PocketReading.tsdReservedUnits`) makes the pocket `busy`; nothing is sent while the token layer holds any of it.
- Tests (`card-removal.test.ts`): the auditor's reproduction (confirmed TSD transfer, verdict unknown, 150 coins; three repeated Lost/Remove and Continue presses send nothing and remove nothing; after the verdict settles the second transfer is sent, both stay on record, removal happens only after both confirm), mismatch blocks every path including Remove anyway, coin total must equal balance for planned and empty plans, reserved TSD is busy.

### HME-NFC-004 — Removal record durability (High) → fixed

What round 2 found: malformed journal entries were skipped silently, the key changed without migration, a not-found transfer was rebuilt rather than resubmitted, and "Send again" could sign a new transaction.

- **Versioned journal.** `hme:card-removal:v3:<owner>` stores `{v:3, transfers: Record<cardId, PendingTransfer[]>, removing: string[], damaged: Record<cardId, unknown[]>}`. On first read, `v1` and `v2` journals are merged in full and then removed. Any entry that does not pass `isPending` (which now also validates `hex`, `state`, `verdict` and outpoint shapes) is kept verbatim under `damaged`, and every operation on that card throws "record … is damaged" until a person has looked; other cards of the wallet are unaffected. `set` validates before writing. Read-back after write and fail-closed on missing storage are unchanged from v2.
- **Identical resubmission.** `PendingTransfer.hex` holds the signed bytes. A transfer the network has had no record of past the grace period, with every input proven unspent, is resubmitted byte for byte after the owner's fresh approval; nothing new is signed. Only a definite node rejection (`TxcBroadcastRejectedError`) marks it `rejected`; a record from an older build with no bytes is closed as rejected only once proven absent with unspent coins, and only then is a new transfer built.
- **Server lock is always taken.** `beginRemoval` calls `deps.lock(cardId)` (→ `updateCard({removing:true})` → `card_begin_removal`) regardless of what the page believes about `enabled`, and `keepCard` calls `unlock`. Both are new `RemovalDeps` members; `disable` is gone.
- **Multi-tab.** `exclusive.ts` throws when Web Locks are unavailable instead of running unguarded. Every privileged page action (load, settings change, keep, program, link, remove, reconcile) runs under the card's or the owner's lock.
- Tests: v1/v2 carry-over then removal of the old keys; damaged entry quarantined, card refuses `get/removing/setRemoving/forget`, sibling card unaffected; identical bytes resubmitted with no new signature, grace restarting after each resend; older record without bytes closed as rejected before a new build; write of a malformed record refused.

### HME-NFC-005 — Server-trusted destinations and kill binding (High) → fixed

What round 2 found: `killCard` compared the key to the stored pocket only when a sweep happened, the fallback sweep had no reconciliation, and the two-argument `card_kill` did not re-check the binding.

- `killCard` now: checks the signed binding against the row; takes `card_begin_removal` (in-flight must be 0); reads the key; a missing key is recorded in the note; a key present that does not derive the pocket throws "does not derive this card's pocket … contact support" and changes nothing; `reconcileSweeps` walks `nfc_card_sweeps` oldest first (sent/confirmed → done; submitting/uncertain → `findBroadcastTx`, else `recheckTxcAttempt`: not-sent → resubmit the exact journaled `hex`, rejected → mark rejected, otherwise return `{killed:false}` with the open sweep's txid); a new sweep uses `tsdPocketBalance` and refuses while `reserved > 0`, records `inputs` before broadcast and returns `killed:false` while coins remain; finally `card_kill(card, owner, pocket_account, pocket_address, return_address)` re-checks the binding in SQL and raises while a tap is pending or a sweep is unresolved.
- Tests: `card-removal.test.ts` passes the binding through `kill`; the SQL function is covered by the migration's own guards (no live Postgres here, see unresolved checks).

### HME-NFC-007 — Removal wording claims funds are home (Medium) → fixed

- `removedText` says "is back in your wallet" only for a transfer whose state is `settled`; a service sweep is reported as "submitted a transfer … not confirmed yet: check your wallet's history", and a sweep that moved nothing says so. `forceRemove` first accounts for every recorded transfer (a transfer on its way yields `waiting`, an unverified TSD transfer `tsd-unverified`) and never abandons one. Telegram and merchant replies say "sent … settles once the network confirms it" instead of "Paid".
- Tests: `removedText` wording; Remove anyway waits for the transfer and refuses while a TSD verdict is unknown.

### HME-NFC-008 — Funding transaction input verification (Medium) → fixed

- `fund.ts`: `verifyFundingInputs` fetches the raw transaction for any coin without `nonWitnessUtxoHex` (`getTxHexCached`), refuses duplicates and unfetchable coins, and verifies every prevout against txid, output, script and value before `buildAndSignTx`. After signing, `verifyFundingFee` recomputes the fee from the verified prevouts and `sendFunding` checks that the signed outputs are exactly the planned ones plus change to the planned change address. The returned `feeSats` is the fee actually paid and is what the page shows. `planFunding` refuses a snapshot that lists a coin twice.
- Tests: `fund.test.ts` — witness coin fetched and verified; fetch failure, overstated value and duplicate refused; verify-then-sign order and reported fee.

### HME-NFC-009 — Settlement reporting and TSD balance (Medium) → fixed

- `settlementOf(p, db, pocketAddress?)` binds the node's verdict to the intent: `verdictMismatch` compares txid, `sendingaddress` (the pocket), `referenceaddress` (`pay_to`), `propertyid` 39 and the exact `amount` in units; a valid verdict for a different transfer is recorded as `tsd_valid = false` with the reason. The write is `WHERE id AND status='paid' AND txid AND tsd_valid IS NULL … RETURNING id`; a write that did not land is reported as `txc_accepted`, never settled.
- **Merchant contract.** `card.pay.ts` reports `status: "sending"` with `settlement: "txc_accepted"` until TSD is settled, `paid` only on `tsd_settled`, and `failed` on `tsd_rejected`. `CARD_PAID_ON_TXC_ACCEPT=1` restores the previous contract (`paid` on TXC acceptance) for merchants that depend on it; the header of the route documents both.
- **Available only.** `tsdPocketBalance` returns `{available, reserved}`; the payment check uses `available`; a reply of unexpected shape throws; an unknown address is zero. The device-side `readPocketTsd` does the same (see 013).
- **Invoice re-read** right before signing (`assertInvoiceStillPayable`): pending, USD, same amount within 0.005, TSD option present; `invoice_nonce` is stored on the row for that read.
- Tests: `card-server-rules.test.ts` — five mismatch cases recorded as rejected; pocket address given vs read; zero rows changed → `txc_accepted`; balance shape refusals; `payment-broadcast.test.ts` — invoice expired/changed/EUR/non-TSD declined without signing.

### HME-NFC-010 — Pocket spend reservation (Medium) → fixed

- `pocket-spends.server.ts`: `reserve(address, hex)` inserts the row with `status='reserving'` and `inputs` BEFORE the broadcast (a failed insert means nothing is submitted); `submitted(txid)` marks it; `release(txid)` marks it `rejected`. `view()` excludes the inputs of every unreleased row; change is spendable only from rows the network accepted. A `reserving` row older than the TTL is probed with `recheckTxcAttempt`: `not-sent` releases it, `sent` upgrades it, `unknown` keeps the hold. Age alone never releases; accepted rows are purged after six TTLs. A coin conflict or node rejection releases only that txid.
- Tests: `pocket-spends.test.ts` — hold from reservation, change known only after acceptance, probe outcomes, single release; `payment-broadcast.test.ts` — reservation recorded with inputs before the 503, released on rejection.

### HME-NFC-011 — Signing without fresh approval / NFC cancellation (Medium) → fixed

- `pocket-sweep.ts` is split: `planPocketSweep` verifies coins and sizes the fee with no key; `signPocketSweep` re-verifies and signs. `RemovalDeps.plan` / `sign` replace `build`; `sign` is called only after `approve` and a session assertion, and `reconcile` never calls it (tested: five reconciles, zero signatures, zero approvals).
- `use-cards.ts` captures `sessionGeneration()` and the profile at hook creation; `assertSession` checks generation, profile and root fingerprint; the page's `sessionCheck()` is asserted after every approval and right before `buildAndSignTx`, the server check in programming, and the link call.
- `nfc.ts` registers the abort listener before awaiting the plugin import, status and listener registration, races each step against cancellation, and removes a listener that registers after a cancel. `programCardRouting` takes an external `AbortSignal`, refuses when already aborted, and checks it after the server confirmation and before the write.
- Tests: `nfc.test.ts` (cancel during listener registration never starts the scanner; pre-cancelled read), `nfc-routing.test.ts` (cancel during server confirmation writes nothing; pre-cancelled call asks nothing).

### HME-NFC-012 — Page-level guards (Low) → fixed

- `CardDetail.change()` starts from `verifiedPocket` and refuses every patch except `{enabled:false}` on a mismatched card; `load()` and `program()` build the verified context first; `keep()` awaits the server unlock under the lock; programming is aborted on unmount; the page shows "being removed from another of your devices" when the server lock is held elsewhere and disables the toggle. `CardsPage.link()` runs under the owner's link lock and, on `pocket_index_stale`, uses the server's `max(usedIndices)+1` from a fresh list, ignoring the local counter.

### HME-NFC-013 — TSD balance read as integer units (High, new) → fixed

- `use-cards.ts` no longer does `BigInt(tsd.balance)`. `readPocketTsd(reply)` parses `balance` and `reserved` with `tsdDecimalToUnits` (decimal string → units, up to eight places) and throws on anything else, so the removal rules see `unknown` rather than a wrong number; available and reserved are returned apart (`tsdUnits`, `tsdReservedUnits`). The list view parses the per-address integer reply with `tsdUnitsFrom` and shows unknown, not zero, on anything else.
- Tests: `use-cards.test.ts` — exact decimal parsing, refusal of non-decimal values, separate available/reserved, per-address integers; `verdictFrom` matching.

## Dependencies

No new packages. Migration 0006 depends on 0005. Environment: `TELEGRAM_WEBHOOK_SECRET` or `TELEGRAM_BOT_TOKEN` must be set for the webhook to accept any call (names only; values are not in this repository). `CARD_PAID_ON_TXC_ACCEPT` is optional.

## Test results at `08bb4fb`

| Check | Result |
|---|---|
| `bunx tsc --noEmit -p tsconfig.json` | clean |
| `bunx vitest run` | 119 files, 1171 tests passed |
| `bunx eslint --rule 'prettier/prettier: off' --quiet <23 changed .ts/.tsx files>` | clean |
| `bunx vite build` | succeeded |
| `bun scripts/build-extension.mjs --skip-vite` | `public/hme-wallet-extension.zip` rebuilt and committed |

## Unresolved checks

- No live Postgres in this environment: migration 0006 and the SQL functions (`card_claim_payment` jsonb reply, `card_begin_removal`, `card_kill` five-argument binding and its raises, the extended no-resurrect trigger) are verified by reading and by the TypeScript mocks that mirror their contracts, not by execution. Please run the migration on staging before review of the SQL.
- `bunx eslint .` over the whole repository was not run (previously >25 minutes here); only the changed files were linted.
- No Android APK built in this environment; no physical NFC tag or phone; no Telegram or Nectar staging call. The webhook and invoice re-read are covered by unit tests with mocked HTTP only.
- The merchant contract change (`sending` until TSD settles) is a behavioural change for any merchant integration that treated `paid` as final on TXC acceptance; `CARD_PAID_ON_TXC_ACCEPT=1` is the escape hatch and should be reviewed as such.
