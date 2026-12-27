# HME Wallet — baseline application security and reliability audit, round 2

**Date:** 2026-12-27  
**Repository:** blockchainmint1/hme-wallet  
**Remediation branch:** `fix/baseline-audit`  
**Reviewed remediation:** `60aa12e9ab91465e7b0ccf312c214d046ecfb395`  
**Handoff-only commit:** `3aba15e1a73c7e5a197474846c6cff75bbcd07ef` — `docs/handoffs/Baseline-Audit-Remediation-2026-12-27.md`  
**Inspected tree:** `ddc794d26b0d2aaaf698817c3bea325332abb412` on `feat/nfc-cards-settings`, which contains `60aa12e`. CORE sources named below are identical at both SHAs.  
**Previous reviewed implementation:** `79712e4bab0ee6705237fb20d9f429616fc7e166` (main)  
**Verdict: Changes requested — not approved for release.**

[Exact remediation](https://github.com/blockchainmint1/hme-wallet/tree/60aa12e9ab91465e7b0ccf312c214d046ecfb395) · [Baseline vs remediation](https://github.com/blockchainmint1/hme-wallet/compare/79712e4bab0ee6705237fb20d9f429616fc7e166...60aa12e9ab91465e7b0ccf312c214d046ecfb395) · [Handoff](https://github.com/blockchainmint1/hme-wallet/blob/3aba15e1a73c7e5a197474846c6cff75bbcd07ef/docs/handoffs/Baseline-Audit-Remediation-2026-12-27.md) · [Round 1 report](hme-wallet_79712e4.md) · [NFC round 3](hme-wallet_ddc794d_r2.md)

## Scope and independence

This is the independent round-2 review of the baseline responses. Finding IDs and acceptance criteria are those of [`hme-wallet_79712e4.md`](hme-wallet_79712e4.md). The NFC feature remains a separate gate.

The reviewer of this report authored the later lint-gate follow-up `ddc794d` on the NFC branch. That follow-up is outside this baseline verdict except where it affects HME-CORE-013 (`lint:ci` now passes). This report does not independently re-approve `ddc794d`. The scoped review of that delta is [`hme-wallet_ddc794d.md`](hme-wallet_ddc794d.md).

## Executive summary

The remediation is substantial. The original profile-overwrite race in `saveWallet` is blocked: the target slot is captured before encryption, and a write refuses to replace an occupied slot unless the exact previous envelope text is named. LTC/DOGE WIF records now round-trip. Key-only upgrade stages envelope and WIF writes. Default-profile deletion purges the inventoried side keys, including unprefixed WIF. HD UTXO builders authenticate legacy prevouts and recompute the signed fee. EVM sends record signed bytes before broadcast. Nectar lock responses are runtime-checked. Tron rejects duplicate protobuf fields. Ordinary EVM send and Nectar show and enforce a maximum fee. Vault returns re-check session and pairing. Solana treats `value.err` as failure. The Android workflow now runs typecheck, tests and `lint:ci` before the web build.

The handoff’s “every HME-CORE finding → fixed” is not supported. Only HME-CORE-003 meets its original acceptance criteria at source level. The critical overwrite path is materially improved and remains partial because other envelope writers still resolve the mutable pointer, and several required lifecycle cases were not tested. Fund-preservation items 002, 004 and 005, and transaction items 006 and 007, still miss required criteria. New gaps introduced by the remediation: unlock can restore a session after lock; a swallowed journal roll-forward can expose a split envelope/WIF state; the Nectar journal can freeze a failed payment as sent; WIF LTC/DOGE sends became reachable without the new fee binding.

**Closure status:** 1 closed (003), 12 partial. 1 Critical remains partial; 9 High remain partial. No actual loss or compromise observed. The owner retains the release decision.

| ID | Severity | Round 2 disposition | Summary |
|---|---|---|---|
| HME-CORE-001 | Critical | Partial | `saveWallet` CAS landed; rename/`setStoredKind` still use the mutable pointer |
| HME-CORE-002 | High | Partial | Generation and live-signer exist; unlock can republish after lock; no tests |
| HME-CORE-003 | High | Closed (source) | LTC/DOGE and unknown WIF records survive mutation |
| HME-CORE-004 | High | Partial | Staged upgrade landed; failed roll-forward is swallowed on read |
| HME-CORE-005 | High | Partial | Inventoried keys purged; several profile stores still omitted |
| HME-CORE-006 | High | Partial | HD/Vault builders bind prevouts; WIF sends still trust explorer values |
| HME-CORE-007 | High | Partial | Bytes recorded before broadcast; `"absent"` still auto-signs a new nonce |
| HME-CORE-008 | High | Partial | Lock response validated; GET invoice still cast; re-read skips omitted fields |
| HME-CORE-009 | High | Partial | Duplicate protobuf fields rejected; JSON vs hex still not bound |
| HME-CORE-010 | High | Partial | Ordinary send and Nectar enforce a shown ceiling; other spend paths do not |
| HME-CORE-011 | Medium | Partial | Session/pairing re-check landed; ordinary UTXO returns still skip local signature verify |
| HME-CORE-012 | Medium | Partial | `value.err` is failure; required mocked send tests are absent |
| HME-CORE-013 | Medium | Partial | Typecheck/test/`lint:ci` now run and pass; extension build and APK provenance still missing |
| HME-CORE-014 | High | Open — newly identified | Unlock/switch can restore a session after lock |
| HME-CORE-015 | High | Open — newly identified | Upgrade journal read path can expose a split envelope/WIF state |
| HME-CORE-016 | Medium | Open — newly identified | Nectar journal can freeze a failed payment as “Payment sent” |
| HME-CORE-017 | Medium | Open — newly identified | Live-signer guard is a no-op until the provider arms it |
| HME-CORE-018 | High | Open — newly identified | WIF LTC/DOGE sends became reachable without prevout fee binding |

## Method and independent evidence

- Fetched `fix/baseline-audit`, `main` and `feat/nfc-cards-settings`. Verified `60aa12e` is an ancestor of `ddc794d`, and that the CORE files named in this report are unchanged between those SHAs. Reviewed the round-1 report, the baseline handoff, storage/session/WIF/UTXO/EVM/Nectar/Tron/Vault/Solana sources and the Android workflow. No application code was edited.
- Independently at the `ddc794d` tree: `bunx tsc --noEmit -p tsconfig.json` clean; `bun run lint:ci` clean; `bun run test` 119 files, 1171 tests passed. Grep of `*.test.*` finds no `sessionGeneration`, `assertLiveSigner` or `assertSessionGeneration` tests, and no Solana send tests.
- Source inspection of the remaining control flow. No browser, two-tab, Android, live node or Vault device run. Round 1’s four storage reproductions were not re-run as live browser races; the original `saveWallet` overwrite is blocked by inspection of the new CAS, and the remaining writers were read directly.

## Findings by ID

### HME-CORE-001 — Async wallet creation can overwrite a different profile (Critical) — Partial

**Improved:** `saveWallet` captures `profileId` before PBKDF2 and, under the store lock, writes only into an empty slot or over the exact envelope text passed as `replace` (`storage.ts:231–244`). `saveWalletToNewProfile` writes an unused id and moves the pointer only after the envelope exists. Registry and pointer writes throw and read back. First-run setup refuses a present or unreadable device. The original add-B / pointer-move reproduction is a unit test.

**Remaining:** `renameStoredWallet` and `setStoredKind` still re-read the mutable pointer at write time (`storage.ts:545–567`). `loadFromMemory` calls `setStoredKind("bip44")` on unlock (`wallet-context.tsx:107`). Across tabs, one tab can load wallet A and then write A’s envelope onto wallet B after the other tab moves the pointer. Saves do not bind session generation. `withWalletStoreLock` runs immediately when `navigator.locks` is missing. Extension setup still uses `hasWallet()`, which inspects only the active slot. Required regressions for lock/delete during encryption, two real tabs, and native lifecycle were not run.

### HME-CORE-002 — Profile/session/root isolation (High) — Partial

**Improved:** session generation; cached session carries `profileId`; `loadFromMemory` discards a stale derivation; HD builders call `assertLiveSigner`; ordinary EVM and Nectar assert generation around biometric; cross-tab `storage` changes lock; background resume uses wall-clock time.

**Remaining:** after `loadFromMemory`, `unlock` always `saveSession`s again (`wallet-context.tsx:144–150`). If `lock()` runs during derivation, `loadFromMemory` returns without publishing, then `saveSession` restores mnemonic and password. `switchProfile` has the same pattern. `loadFromMemory` itself `await saveSession`s after publishing with no second generation check (`134`). `assertSessionGeneration` does not require a live unlocked payload (`session-cache.ts:54–58`). WIF send signs with a captured root and never calls `assertLiveSigner` or `assertSessionGeneration`. There are no session/generation/lock tests. See also 014 and 017.

### HME-CORE-003 — WIF reader silently discards supported chains (High) — Closed at source level

`CHAINS` now includes `txc`, `isk`, `ltc` and `doge` (`wif/store.ts:37`). Unknown records are kept in `foreign` and written back. A damaged store refuses writes. `addWifWallet` captures the store key before encryption. Tests reproduce the original four-chain sequence, foreign-record survival, damaged-store refusal and a mid-import pointer move. Records already dropped by the old reader are not recovered; that is a migration note, not a reopen of the reader bug. Making LTC/DOGE reachable exposes 018.

### HME-CORE-004 — Key-only upgrade can strand imported private keys (High) — Partial

**Improved:** upgrade verifies the existing password, rewraps WIFs in memory, and commits envelope and WIF through `commitStagedWrites`. The journal is written first. `rewrapAllWifs` writes nothing.

**Remaining:** `loadEnvelope` swallows `completeStagedWrites` failure and then reads whatever is currently stored (`storage.ts:375–380`). The comment says those records are the pre-change ones. After a partial apply they are not: unlock can open the new seed envelope while WIFs are still wrapped under the old root. The quota-on-envelope test is a disjunction (“either nothing changed, or the journal finishes”). See 015.

### HME-CORE-005 — Default-profile deletion retains sensitive side records (High) — Partial

**Improved:** default deletion now purges `PROFILE_SIDE_KEYS`, including unprefixed `hme.wif.v1` and `hme.staged-writes.v1`. Tests cover WIF removal and re-import after default delete.

**Remaining:** original acceptance asked to purge all stores owned by the deleted profile. Still omitted: device-wide `hme:address-book:v1`; unprefixed `hme.display-index.<accountId>.<kind>`; new journals `hme:nectar-checkouts.v1`, `hme.solana-pending.v1`, `hme.evm-raw-tx.v1`; NFC journals `hme:card-removal:v3:<owner>`. `profile-side-keys.test.ts` only scans `scopedKey(` call sites, so a store that never calls `scopedKey` can be forgotten. `ProfileSwitcher` can call `deleteProfileWallet` without `clearWalletTraces()`.

### HME-CORE-006 — Legacy UTXO fee not bound to prevout (High) — Partial

**Improved:** HD builders for TXC, BTC, LTC, DOGE and ISK call `verifyInputs` and `checkSignedFee`. Vault `buildVaultPsbt` calls `verifyInputs`. Legacy verification requires raw prev tx hash, vout, script and exact value.

**Remaining:** original acceptance covered imports as well as HD and Vault. `buildAndSignWifTx` still sums explorer `u.value`, attaches `nonWitnessUtxoHex` with no value/script/txid check, and returns the planned `feeSats` (`wif/sign.ts:47–92`). Witness HD inputs check script equality and trust explorer value (`input-check.ts:52–56`). Tests cover TXC/BTC/DOGE HD understatement, not WIF, LTC, ISK, Vault understatement, send-all, batch or consolidate.

### HME-CORE-007 — Ambiguous EVM submission can create another payment (High) — Partial

**Improved:** signed bytes are written and read back before broadcast. Node reply hash must equal `keccak256(raw)`. Lookup failure throws and signs nothing more. Unresolved raw records no longer age out.

**Remaining:** original acceptance: on unknown outcome, re-submit only identical bytes; no automatic new-nonce re-sign of an unresolved intent. On nonce collision, if `resolveSigned` returns `"absent"` (`evm-send.ts:170, 306–314`), the helper marks the first bytes rejected and signs a different nonce. Propagation delay or an inconsistent node looks like `"absent"`. Pending nonce fetch failure is treated as `0`. Ordinary UI records pending only after the helper returns; user retry starts a new send. Tests endorse re-signing once the slot is taken; they do not test `"absent"` after a late-accepted first tx.

### HME-CORE-008 — Nectar quote not bound to invoice and asset (High) — Partial

**Improved:** lock responses are runtime-checked against invoice id, pending status, chosen chain/token, address shape, exact decimal, expiry and fiat drift. After biometric the route re-reads the invoice and sends through `sendEvmTransaction` with a fee ceiling and a pre-broadcast journal.

**Remaining:** `getInvoice` still casts JSON (`nectar/api.ts:83–89`). The pay route never checks `invoice.data.id === invoiceId`. Fresh re-read skips omitted address/chain/amount (`validate.ts:102–104`). See 016 for the journal success screen. Tests cover the validator, not the route or GET mismatch.

### HME-CORE-009 — Tron unsigned verifier accepts ambiguous serialization (High) — Partial

**Improved:** the decoder rejects duplicate singular fields, unknown tags, wrong wire types and truncated encodings. Tests refuse a last-wins duplicate recipient. Broadcast compares a returned `txid` when present.

**Remaining:** original acceptance required rejecting inconsistent JSON / raw hex / hash. `verifyUnsignedTronTx` inspects only `txID` and `raw_data_hex`. Broadcast sends the whole node object, including `raw_data` JSON (`tron/api.ts:245–251`). If `res.txid` is omitted, the helper returns the signed id. No test mutates JSON independently of hex. Live-node encoding was not checked.

### HME-CORE-010 — Ordinary EVM send has no approved maximum total fee (High) — Partial

**Improved:** ordinary send and Nectar estimate `gas × perGas`, show “Network fee: up to …”, refuse to send without an estimate, and pass `maxFeeWei`. The helper enforces the ceiling on every prepared attempt.

**Remaining:** the ceiling is optional. LI.FI, THORChain, Earn, desktop bulk and TSD mint still call `sendEvmTransaction` without `maxFeeWei`. There is no independent chain-aware absolute gas/price cap: a hostile RPC can propose a huge estimate, and if the member confirms the displayed figure the wallet will sign it. No tests for high tip, legacy gasPrice, chain change or depleted balance.

### HME-CORE-011 — Ordinary Vault returns omit final session/pairing checks (Medium) — Partial

**Improved:** `assertVaultSession` now runs for coin, EVM and TSD paths. Coin returns re-read UTXOs and fail if an input is gone. EVM return checks intent chain id against the selected network. Ordinary UTXO returns pass planned fee into `verifySignedAgainstPsbt`.

**Remaining:** ordinary UTXO returns still do not verify signatures/sighash locally; `verifySignedAgainstPsbt` checks field equality and nonempty script/witness. EVM Vault return does not re-check nonce, persist unknown-broadcast state, or compare the node’s returned hash to `keccak256(signed bytes)`. TSD return still uses `getOutspend` rather than the ordinary path’s full UTXO-set re-read. No dialog tests for delayed QR after lock/switch.

### HME-CORE-012 — Solana confirmation error ignored (Medium) — Partial

**Improved:** signature is recorded before `sendRawTransaction`. Returned signature must match. `confirmTransaction` errors become uncertain. `result.value.err` marks the pending record failed and throws (`solana/api.ts:198–229`). UI blocks send while unresolved.

**Remaining:** original acceptance required mocked success, execution error, dropped reply, blockhash expiry and retry/reload tests. None exist. `sendSol` persists the signature, not the signed bytes. Session is checked in the UI, not inside the helper. Cluster confirmation was not run. The original “failed instruction appears sent” bug is fixed in source; the acceptance tests are not.

### HME-CORE-013 — Android release build lacks explicit verification gate (Medium) — Partial

**Improved:** `.github/workflows/android-apk.yml` now runs `typecheck`, `test` and `lint:ci` before the web build. At `ddc794d` those three commands pass independently.

**Remaining:** original acceptance also required web/extension production build, signed-APK certificate/manifest/origin/hash tied to the commit, and a controlled failing regression that cannot publish. The extension production build is not in the workflow. `lint:ci` turns Prettier off. No APK provenance check after signing. No evidence a failing test blocks artifact upload. Branch protection is unknown. This is still the only workflow in `.github/workflows/`.

### HME-CORE-014 — Unlock/switch can restore a session after lock (High)

`unlock` and `switchProfile` call `saveSession` after `loadFromMemory` with no generation check (`wallet-context.tsx:144–150, 162–165`). `lock()` clears the session and bumps generation, but a later `saveSession` writes a new cache. Reload within five minutes can rehydrate a wallet the UI had locked. No tests.

**Acceptance:** `saveSession` must refuse to write unless the captured generation is still live; unlock/switch must not publish after a concurrent lock.

### HME-CORE-015 — Upgrade journal read path can expose a split state (High)

Staged writes are the CORE-004 fix. Swallowing roll-forward failure and then reading current records (`storage.ts:375–380`) can serve a new envelope with old WIF ciphertext if the envelope apply succeeded and the WIF apply failed. The comment claiming the records below are the pre-change ones is wrong after a partial apply.

**Acceptance:** a failed roll-forward must refuse to unlock, not open a mixed pair of records.

### HME-CORE-016 — Nectar journal can freeze a failed payment as sent (Medium)

Any stored hash for the invoice forces the success screen and blocks another pay (`pay.$invoiceId.tsx:163–167`), with no receipt or status check. A reverted or never-accepted payment cannot be retried on this device, and the UI claims success.

**Acceptance:** show the stored hash as unresolved until receipt/status is known; allow a reconciled retry only after definitive failure.

### HME-CORE-017 — Live-signer guard is a no-op until armed (Medium)

`assertLiveSigner` returns immediately when `armed` is false (`live-signer.ts:23–27`). Until `setLiveSigner` runs, every HD builder signs without the stale-root check. Tests explicitly disarm it. Production depends on provider mount order.

**Acceptance:** builders used by the app must fail closed when no live signer is registered, or the unarmed path must be unreachable from UI sends.

### HME-CORE-018 — WIF LTC/DOGE sends reachable without fee binding (High)

CORE-003 now keeps LTC/DOGE imports. Those spends still use `buildAndSignWifTx`, which trusts explorer values (`wif/sign.ts:47–92`, `wif/chain-io.ts`). Before the store fix this path was hard to reach. The store fix makes it usable.

**Acceptance:** WIF sends must use the same prevout and signed-fee checks as the HD builders.

## Handoff accuracy

| Handoff claim | Source |
|---|---|
| Every CORE finding fixed | Only CORE-003 meets its original acceptance criteria |
| CORE-002 unit-tested with deferred promises | No such tests in the tree |
| CORE-006 shared by all named builders and Vault | True for HD/Vault builders; false for WIF import sends |
| CORE-007 signs a fresh nonce only after resolve | True, but `"absent"` still auto-signs a new nonce |
| CORE-008 validates invoice and lock | Lock yes; GET invoice still cast |
| CORE-009 JSON/raw/hash consistency | Hex+txid only; broadcast still sends JSON `raw_data` |
| CORE-013 gate complete | Typecheck/test/`lint:ci` added and now pass; extension build, APK provenance and failing-CI proof missing |
| Inventory test prevents forgotten stores | Only `scopedKey(` sites |

## Release and re-review order

1. Prioritize 001 remaining writers, 014 session restore, 015 journal fail-closed, 004/005 fund preservation, 006/018 WIF fee binding, and 007 `"absent"` re-sign. Do not exercise these with real funds.
2. Submit an exact new SHA plus a handoff by ID, including the missing session, Solana, WIF-fee and Nectar-route tests.
3. Run full suite, typecheck, lint, web and extension production builds, and a signed APK with provenance on that SHA.
4. Device checks from round 1 remain: Android lifecycle, profile switch/delete, WIF all chains, upgrade fault recovery, Vault QR, checkout expiry, extension approval.
5. Re-review the exact candidate. NFC remains a separate gate. Release decision belongs to the owner. Until then this remediation is **Changes requested**.

**Limitations:** No browser/extension runtime isolation, native Android/iOS, Vault signer device, live nodes, or production storage. No source modifications or deployment by auditor.

**Publication scope:** this Markdown report and the audit-index update only on `auditor/reports`.
