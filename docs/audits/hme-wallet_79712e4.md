# HME Wallet — baseline application security and reliability audit

**Date:** 2026-12-27  
**Repository:** blockchainmint1/hme-wallet  
**Source:** `main`  
**Reviewed implementation:** `79712e4bab0ee6705237fb20d9f429616fc7e166`  
**Verdict: Changes requested — not approved for release.**

[Exact source snapshot](https://github.com/blockchainmint1/hme-wallet/tree/79712e4bab0ee6705237fb20d9f429616fc7e166) · [Baseline vs NFC implementation](https://github.com/blockchainmint1/hme-wallet/compare/79712e4bab0ee6705237fb20d9f429616fc7e166...845da97b8f0145ba14afcc772e55b643632e2f0f) · [Separate NFC audit](hme-wallet_845da97.md)

## Scope and evidence

At the owner's request, this is a risk-prioritized baseline review while the developer revises NFC cards. Reviewed the existing wallet/profile creation, storage and recovery, key-only and WIF imports, lock and cached sessions, multi-chain send/fee/broadcast integrity, Nectar invoice checkout, Vault pairing/signing boundaries, extension entry points, and Android release workflow. Reviewed relevant tests, repository security decisions and the previous audit. This is not an exhaustive line-by-line or deployed-system penetration test. The prior NFC feature findings remain separate and open; this report is not a re-review of their fixes and does not assert the state of any later feature SHA. No baseline-specific developer handoff was supplied.

All findings reference paths/lines in the exact reviewed source. **Reproduced** means a targeted offline probe exercising repository implementation, not a production exploit or full integration run. **Static** means a source-confirmed control gap with the described consequence dependent on conditions, not a demonstrated loss. Severity reflects potential impact, reachability and prerequisites.

### Independent verification

- Git checkout inspected at the full SHA above. Source checkout clean; no edits to application code, no merges, network transactions, deployments or live wallet access.
- Inspected approximately 744 tracked files by inventory and selected high-risk source/tests; not every file read. Baseline has 103 files matching `src/**/*.test.*`. Bun, installed package dependencies, native SDK and test devices were unavailable; no full test, lint, typecheck, build, dependency vulnerability scan, migration run, or APK/extension runtime validation was performed. Feature handoff's test claims belong to its own SHA, not this baseline.
- Ran isolated Node 24.24.0 probes against the real `txc/storage.ts`, `profiles.ts`, `storage/safe-set.ts` and `wif/store.ts` with real WebCrypto, an in-memory localStorage substitute, deterministic synthetic roots/placeholder key material, and stubs for unrelated HD derivation, history and cash-out/network imports. No real seed, WIF, funds or credentials; no RPC. Synthetic root/seed stubs isolate storage and encryption behavior; probes do not validate chain key derivation or browser/Android scheduling.
- Four detrimental behaviors independently reproduced: profile overwrite race; LTC/DOGE entry loss; upgrade quota failure leaving WIF ciphertext unreadable by former root; default deletion/recreation leaving a stale WIF duplicate. Exact observations are below. Other findings are static, with explicit regression criteria.
- Positive observations: wallet envelopes use randomized salt/IV and authenticated encryption with stronger PBKDF2 cost; ordinary Vault signed EVM field comparison constrains intent; TXC has a fee-rate ceiling and nominal dust handling; TSD Vault flow performs a just-in-time session/outspend guard; RX flows have more robust exact-transaction handling; recipient safety/address poisoning checks exist. Respect previously documented decisions regarding Android signing key, server pocket custody, paused LI.FI/Earn routes, typed-data signing, CSP tradeoffs and iOS status. No new finding is based solely on those accepted tradeoffs.

## Finding summary

| ID | Severity | Title | Evidence |
|---|---|---|---|
| HME-CORE-001 | Critical | Async profile save can overwrite another wallet envelope | Reproduced |
| HME-CORE-002 | High | Active profile, root and lock state are not one atomic security context | Static |
| HME-CORE-003 | High | LTC/DOGE WIF imports become invisible and are discarded on mutation | Reproduced |
| HME-CORE-004 | High | Key-only upgrade replaces encrypted WIFs before committing new root | Reproduced |
| HME-CORE-005 | High | Deleting default profile leaves old key records behind | Reproduced |
| HME-CORE-006 | High | Legacy UTXO actual fee is not bound to the authenticated prevout amount | Static |
| HME-CORE-007 | High | EVM ambiguous broadcast and automatic nonce retries can duplicate intent | Static |
| HME-CORE-008 | High | Nectar checkout does not bind locked quote to selected invoice/asset | Static |
| HME-CORE-009 | High | Tron unsigned verifier accepts ambiguous duplicate fields | Static |
| HME-CORE-010 | High | Ordinary EVM send has no wallet-enforced approved maximum total fee | Static |
| HME-CORE-011 | Medium | Ordinary Vault return path omits TSD's fresh session guard | Static |
| HME-CORE-012 | Medium | Solana confirmation error discarded; ambiguous send recovery missing | Static |
| HME-CORE-013 | Medium | Android artifact workflow lacks explicit regression gate | Static |

**Total: 13 (1 Critical, 9 High, 3 Medium), all open.** Critical/High findings are release blockers pending corrections and evidence. No actual loss or compromise observed. The owner retains the release decision.

## Critical

### HME-CORE-001 — Async wallet creation can overwrite a different profile

**Impact:** Potential irreversible local seed-envelope destruction if that wallet lacks an independent recovery backup. A normal asynchronous operation can target the wrong wallet; malicious storage modification is not required.

**Evidence:** `src/lib/txc/storage.ts:147–185` determines `walletKey()` at commit time after PBKDF2 and encryption awaits, not when the operation begins. `:549–563` registers a new profile, changes the shared active pointer and awaits that save. `:295–345` can also re-encrypt an old KDF envelope through the same mutable active pointer. `src/lib/profiles.ts:53–60,89–128` swallows registry/pointer write errors and falls back to default for an unknown active ID. `src/lib/txc/managed-seed-save.ts:8–24` only tests the current parseable envelope to decide whether initial setup may save; it is not a device-wide or compare-and-set guard.

**Reproduction:** Save synthetic wallet A in default. Start adding B via actual `saveWalletToNewProfile`. Change active pointer to default before its encryption finishes (models another concurrent profile operation/tab). Result: `original overwritten true; new slot exists false; default label B`. The original exact serialized envelope was replaced. Separate setup/KDF and registry-error routes are static variants, not individually reproduced. UI cross-tab timing has not been tested.

**Acceptance criteria:**
- Every encryption/read/write operation captures immutable profile ID, expected envelope/version, and operation authorization before waiting. All writes use that target, not a mutable pointer. New IDs cannot collide/overwrite; KDF upgrade may only replace the exact envelope it decrypted.
- Profile creation, registry/pointer updates and failure rollback are coordinated (cross-tab serialization/transaction or equivalent recoverable CAS); registry/pointer errors cannot silently redirect writes. First-run guard rejects any existing/orphaned/unreadable wallet record and offers explicit recovery instead of automatic replacement.
- Regression: concurrent adds, switch during save or KDF upgrade, lock/delete during encryption, storage quota and stale/unreadable registry, two tabs, extension setup with pre-existing data. Assert exact original envelope bytes preserved, correct target or clean failure, no resurrected removed wallet, reachable newly committed profiles. Include real browser and native lifecycle cases.

## High

### HME-CORE-002 — Profile/session/root isolation and lock boundary are not atomic

**Evidence:** `src/lib/txc/storage.ts:567–578` moves active profile before decrypting. `src/lib/txc/wallet-context.tsx:75–151` refreshes a mutable global profile ID separately from root/seed/wallet, then awaits derivation and publishes unlocked state. `:160–185,210–219` lock/delete clear state without a generation check in in-flight unlock/load; session rehydration cancellation does not cancel running derivation. `src/lib/txc/session-cache.ts:21–36,81–104,130–180` carries wallet/password/timestamp but no explicit profile ID or envelope generation. `src/lib/wif/store.ts:103–135` reads before asynchronous encryption but chooses scoped store at persist time. Ordinary EVM send keeps captured account across biometric and RPC awaits (`src/components/wallet/shared/evm-send.tsx:253–281`). Provider profile events are local, not a cross-tab storage invalidation listener. Background grace timer is cancelled and activity reset on resume (`wallet-context.tsx:225–292`), without checking elapsed wall-clock time; suspended timers need device testing.

**Impact:** Wrong-profile displays, side-store mutation/wrapping under the wrong root, stale operations republishing a locked wallet, or delayed signing continuing after a lock/switch/erase. No real transaction or React race was executed.

**Acceptance:** Couple profile ID, envelope/root identity and monotonically invalidated session generation to operations; publish active profile and decrypted root as a unit. Invalidate cached session and pending writes/signing on lock, switch, deletion and cross-tab changes. Recheck after biometric/IO and immediately before signing/submitting; prevent stale state writes. Enforce wall-clock inactivity/background timeout on resume. Regression with deferred promises, overlapping switches/failed unlock, multi-tabs, suspended WebView and lock/delete during send/import; prove no old-profile key signs or writes after invalidation.

### HME-CORE-003 — WIF reader silently discards supported chains

**Evidence:** `src/lib/wif/decode.ts:18,56–70` recognizes LTC/DOGE alongside TXC/ISK; `src/components/wallet/management/PrivateKeyForm.tsx:122–145,168–178` supports imported keys. Yet `src/lib/wif/store.ts:69–95` filters to TXC/ISK only. `:103–136,183–188` subsequently write the filtered list. Imported keys are individually encrypted; deleting a stored entry can destroy the only locally usable copy.

**Reproduction:** Actual store with synthetic inputs and real AES-GCM: after TXC+ISK imports, both list. Import LTC: raw store TXC,ISK,LTC; visible TXC,ISK. Import DOGE: raw store TXC,ISK,DOGE (LTC removed); visible TXC,ISK. The reader, not chain derivation, causes this loss.

**Acceptance:** All supported chains round-trip through consistent schema; unknown/malformed records are quarantined or preserved rather than silently removed during mutation. Test supported chains through import/restart/reveal/rename/remove/add/upgrade and concurrent imports. Recovery/migration preserves surviving unread records and never invents missing keys. Until fixed, do not recommend importing LTC/DOGE or mutating affected stores; users retain their own independent securely stored key backups.

### HME-CORE-004 — Key-only upgrade can strand imported private keys

**Evidence:** `src/lib/txc/storage.ts:255–276` derives a new root, calls `reencryptAllWifs`, then saves the replacement wallet envelope. `src/lib/wif/store.ts:157–180` already persists new ciphertext independently. `src/components/wallet/AddSeedCard.tsx:93–107` also merits shared-password consistency verification: its password is used to save the upgraded envelope, whereas `wallet-context.tsx:121,133,146` and `session-cache.ts:81–87` otherwise rely on one cached password. The non-atomic replacement is the independently reproduced blocker.

**Reproduction:** Synthetic anchor wallet and TXC WIF wrapped under fixture root. Inject a quota exception only when writing the new wallet envelope. Actual upgrade throws; exact old envelope unchanged; WIF store changed; old root cannot decrypt it; synthetic new root can. Abrupt process death between these writes has the same split-state concern by inspection. No real key was used.

**Acceptance:** Stage and verify new envelope and all rewrapped records, commit as recoverable unit, keep original safely recoverable until complete; never report success if any write fails. Bind operation to profile/session and ensure documented shared password remains valid or a coordinated password change is performed. Test failures after each individual storage write, reload/crash recovery, concurrent changes, all WIF chains and old/new root readback. Failed upgrade leaves exact old records usable, success leaves all records readable by only intended new root.

### HME-CORE-005 — Default-profile deletion retains sensitive side records

**Evidence:** `src/lib/txc/storage.ts:364–402` explicitly purges only non-default side storage, except balance history and cash-out key for default. `src/lib/profiles.ts:137–146+` keeps unprefixed legacy storage for default and excludes it from generic purge. `src/lib/wif/store.ts:30–34,114–116,139–149` stores default WIF records unprefixed; duplicate address/chain returns previous encrypted entry without verifying wrapping root. Other default profile-scoped settings may remain; verified directly for WIF, not every side store. This is single-profile removal/forget, not the separate full-device Start Over sweep.

**Reproduction:** Save A, add synthetic WIF under root A, delete default, save B, re-import same address+chain under root B. Existing record was returned (`same ID true`); root B could not decrypt it. Default removal retained private-key ciphertext and address metadata and prevented replacement with a valid reimport.

**Acceptance:** Inventory and purge all stores owned by deleted profile, including encrypted WIFs, watch/delegation/pairing/address/contact metadata and profile-specific secrets/session/operation state, without erasing other profiles or intentional device-global settings. Prompt explicitly about independently backed-up imported keys; no plaintext logging. Test default vs non-default deletion, reopen/recreate/import same key, concurrent operation/delete, shared device and extension. No remnants/duplicate of deleted profile are exposed or reused; other wallets remain intact.

### HME-CORE-006 — Legacy UTXO fee can differ from displayed/enforced fee

**Evidence:** `src/lib/txc/wallet.ts:228–250,253–278,287–339` computes total inputs/change/returned fee from explorer `u.value`; legacy inputs include a separately supplied raw `nonWitnessUtxoHex` without explicit value equality checks. TXC's stricter fee safety check uses the computed nominal `feeSats`, while its PSBT limit is set to 10,000,000. Same accounting pattern on BTC (`src/lib/btc/wallet.ts:104–145`), LTC (`src/lib/ltc/wallet.ts:104–145`), DOGE (`src/lib/doge/wallet.ts:84–114`), ISK (`src/lib/isk/wallet.ts:109–155`); BTC/LTC retain library defaults, so exact library thresholds differ. `src/lib/vault-link/psbt-build.ts:98–174` likewise merits independent prevout checking; offline signer implementation is not part of this audit. The prior NFC report has a related card-specific fee issue; this finding is the baseline general send path.

**Impact:** If an explorer reports a legacy prevout's value inaccurately, change can be calculated from a lower amount while the valid legacy signature spends the actual output; the difference becomes miner fee. Library txid/script checks or broad fee-rate ceilings do not establish the app's declared actual fee. Requires inconsistent upstream data and a signable legacy spend; no transaction constructed/broadcast or installed library tested here. Witness inputs have a different amount-commitment model; do not infer identical exploitability.

**Acceptance:** Validate prevout txid, vout, script ownership, integer amounts and exact value against authenticated previous transaction/appropriate chain evidence before coin selection and signing; compare actual input sum minus exact serialized output sum and actual virtual size against the approved absolute fee and rate policy. Cover legacy and witness, normal/send-all/batch/consolidate, imports and Vault; adversarial offline fixtures with conflicting metadata, wrong script, duplicate outpoint, malformed/out-of-range values, dust and very high actual fees. Nothing signs/broadcasts on mismatch; UI/returned actual fee agrees with authenticated amounts.

### HME-CORE-007 — Ambiguous EVM submission can create another payment

**Evidence:** `src/lib/chains/evm-send.ts:57–72` retries store writes best-effort and drops raw records after 24h; `:125–184` signs, saves raw bytes, attempts broadcast, then on matching nonce-collision error picks another nonce (even guesses +1 if fresh request fails), without establishing what happened to exact prior hash. Successful RPC response hash isn't compared; a missing lookup followed by failed retry still returns local hash. `:198–212` maps lookup failure to absent and mined nonce advancement to dropped, without verifying whether original tx mined or checking stored chain against requested chain. Ordinary caller `src/components/wallet/shared/evm-send.tsx:265–299` only records visible pending transaction after the helper returns, and `:341–345` incorrectly calls a locally computed hash proof of broadcast.

**Impact:** Lost/ambiguous reply, node inconsistency or concurrent sends can lead to another signed transaction for the same intent using a different nonce, or a false drop/success indication. No real duplicate payment demonstrated.

**Acceptance:** Mandatory durable intent, signed bytes/hash, source chain/account/profile and nonce record before any broadcast; fail closed if storage can't persist. On unknown outcome, re-submit only identical bytes; reconcile hash/receipt/status and nonce history, never assume a lookup error means dropped; no automatic new-nonce re-sign of an unresolved intent. A definitive conflict needs clear new approval. Validate response hash, chain and receipt; distinguish signed, submission unknown, observed, confirmed/reverted, replaced. Tests: accepted-but-timeout, nonce-too-low after acceptance, mismatched hash, offline lookup, quota, reload, cross-tab concurrency; at most one payment per intent.

### HME-CORE-008 — Nectar quote is not bound to the reviewed invoice and asset

**Evidence:** `src/lib/nectar/api.ts:25–53,71–80` defines selected id/status/chain/token/address/amount/currency/expiry but casts JSON to its type. `src/routes/pay.$invoiceId.tsx:162–224` sends selection key, accepts lock response, validates USD/approximate total and balance on response chain; no equality validation of returned invoice ID, selected option chain/token, status or expiry; no just-in-time fresh unpaid-state check after biometric before signing. `:265–275` only renders cached invoice status; `:337–355` displays selected asset alongside separately supplied locked amount/address. Positive: full recipient address shown and supported-token validation exists. `:219–226` directly calls wallet client, bypassing the reusable raw-intent journal; in-memory sent state is not reload-safe.

**Impact:** Stale/mismatched merchant response may make a member pay using a different selected asset or an expired/already-paid invoice; lost reply/reload permits duplicate attempts. No merchant/protocol compromise or duplicate charge demonstrated.

**Acceptance:** Runtime-validate invoice and lock; immutable link invoice ID/nonce, selected option, canonical chain/token/contract, recipient, exact amount, fiat currency/total, merchant and expiration. Verify locked fields match selected fields and show the exact immutable payment; reject mismatches/expired/cancelled/paid state at sign/submit. Durable per-invoice intent with exact signed transaction recovery and status reconciliation across reload. Mock wrong invoice/chain/token/amount, expiry during confirmation, unexpected statuses, malformed responses, dropped reply and repeat attempt; no signature for invalid quote and no duplicate payment.

### HME-CORE-009 — Tron unsigned verification fails to reject ambiguous serialization

**Evidence:** `src/lib/tron/verify-unsigned.ts:45–66,95–147` decodes fields with repeated tags allowed and chooses the first for type, parameters, owner, recipient, amount, calldata and fee limit; allowed-tag filter is not a cardinality check. Standard Protocol Buffers singular scalar behavior is last-one-wins and embedded messages may merge ([encoding guide](https://protobuf.dev/programming-guides/encoding/#last-one-wins)). `src/lib/tron/api.ts:245–288` verifies raw hex hash, then signs and sends the original transaction object; response txid is not compared. The verifier claims exact intent but does not establish unambiguous canonical decoding or agreement of the JSON/body representations.

**Impact:** Signing boundary accepts ambiguous, noncanonical messages. A downstream parser may interpret them differently; whether a deployed Tron node accepts the divergent body/signature depends on its serialization/canonicalization. No practical redirected transfer claimed or tried.

**Acceptance:** Strict bounded canonical parser/schema; reject duplicate singular fields at all levels, unexpected tags/wire types, malformed lengths/varints and inconsistent JSON/raw hex/hash; compare verified intent against canonical signed form and returned txid. Offline tests for duplicate scalar and embedded fields, malformed encodings, mismatched representations and oversized fee limits; reject before any call to signer or network. Confirm against actual node encoding in controlled test environment.

### HME-CORE-010 — Ordinary EVM send has no explicit approved maximum total fee

**Evidence:** `src/lib/chains/evm-send.ts:91–104,137–153` derives maxFeePerGas and priority fee from RPC, then prepares gas/fee fields and signs; optional `beforeSign` guard isn't passed by ordinary native/ERC-20 route (`src/components/wallet/shared/evm-send.tsx:235–281`). Biometric prompt confirms symbol, not exact maximum network charge. Nectar similarly calls wallet-client send directly (`src/routes/pay.$invoiceId.tsx:201–224`). Vault EVM has stronger field binding (`src/lib/vault-link/evm-send.ts:46–67`) but is a different flow.

**Impact:** Misconfigured or untrusted RPC fee estimates can produce an unexpectedly expensive transaction; fee limit/priority or gas estimate may be unreasonably large, subject to chain acceptance and available balances. No actual fee loss tested; no assertion that all library/consensus validation is absent.

**Acceptance:** Present exact maximum network fee per intent, enforce chain-aware sane gas/price/absolute limits including L2-specific costs where applicable, verify prepared transaction fields against the approved fee limit immediately before each signature, never silently increase on retry. Explicit renewed approval for increased limits, reject invalid/absurd RPC estimates. Tests with high gas, high tip, legacy gas price, changed fields/chain and depleted balance; no high-fee signing without approved policy.

## Medium

### HME-CORE-011 — Ordinary Vault returns omit final session/pairing checks

**Evidence:** `src/components/wallet/VaultSendDialog.tsx:100–118,281–334` has a session/profile/pairing guard and fresh UTXO/balance checks for TSD only. Ordinary UTXO/EVM branches verify intended transaction fields but proceed to broadcast without equivalent session/expiry/fresh-input/nonce revalidation. `src/lib/vault-link/psbt-build.ts:25–43` checks matching non-signature fields and nonempty witness/script, not actual signatures/sighash locally. Offline Vault application is out of scope; underlying nodes enforce signature validity, so this is not evidence of arbitrary fund redirection.

**Impact:** Stale Vault return can be submitted after wallet lock, switch, pairing change or spending-state change; misleading success/failure from invalid or stale QR. Defensive consistency matters in an air-gapped workflow.

**Acceptance:** Extend TSD guard to all Vault flows including shared EVM UI; bind signed return to current session, pairing, chain, exact frozen intent and validity period; verify supported signatures/sighash, inputs or nonce, compare txid/hash on submit; durable unknown-broadcast state. Test delayed QR return after switch/lock, pairing changes, invalid signatures and spent/replaced inputs. No network submission when invalid/stale.

### HME-CORE-012 — Solana confirmation error ignored

**Evidence:** `src/lib/solana/api.ts:102–129` signs native transfer, sends raw bytes, awaits `confirmTransaction` but discards returned result, then returns signature. `src/components/wallet/shared/solana-send.tsx:48+` takes return as successful send. A returned confirmation result can contain execution error in `value.err`; thrown timeout also loses visible signature/pending state.

**Impact:** Failed instruction may appear sent; uncertain confirmation can invite retry. This is source inspection only; no dependency runtime/cluster test.

**Acceptance:** Persist exact signed tx/signature and blockhash validity before submission; verify returned signature and confirmation `value.err`, distinguish failed/unknown/confirmed, reconcile existing signature on timeout before generating another tx. Mock successful, execution error, dropped reply, blockhash expiry and retry/reload cases. Never represent a failed confirmation as successful.

### HME-CORE-013 — Android release build lacks explicit verification gate

**Evidence:** The only tracked GitHub Actions workflow, `.github/workflows/android-apk.yml:40–57,59–72,223–245`, checks out, installs locked dependencies, builds web, syncs/patches native platform, builds/signs and collects APK/sha256. It contains no explicit full test, typecheck or lint gate before signing/artifact/release. Pinned action SHAs, frozen lockfile and artifact checksum are positives. External CI/branch rules are not visible and may provide separate gates; release configuration was not changed or inspected live.

**Impact:** Regression can produce and publish a signed artifact even when unit/security tests would fail. Artifact checksums alone do not establish tested source provenance.

**Acceptance:** Require security regression suite, full tests, typecheck/lint and web/extension production build on exact candidate SHA before artifact promotion, with failures blocking release. Verify signed APK certificate, manifest permissions, bundled trusted origin and artifact hash, tie artifact to immutable commit. Record branch protection/external equivalent if present. Test a failing regression in controlled CI to show release cannot publish. No production deployment needed.

## Release order / developer handoff

1. **Containment:** Prioritize fund-preservation issues 001–005. Avoid encouraging affected import/upgrade/removal operations until verified; do not send real funds to exercise defects. Keep independent recovery backups under user's control; never ask users to share seed/private keys. Plan a non-destructive recovery path for already-affected stores (overwritten envelopes/keys cannot be promised recoverable).
2. Submit fixed baseline (or a clearly identified combined branch) with exact implementation SHA and a `docs/handoffs/` handoff mapping each HME-CORE ID to changes and regression evidence. Any migrations must preserve and verify existing storage/side records, handle faults and be tested on copies. Do not deploy or auto-migrate data pending review.
3. Close transaction/signature/fee/retry controls 006–012 with mocked adversarial tests and controlled test-network runs; prove release gates 013. Run full test suite, typecheck, lint, web/extension build and signed Android artifact on exact reviewed SHA. Audit dependency risk with locked versions. Re-review exact SHA and previous findings; prior NFC report remains a separate release gate.
4. On disposable test wallet/device only: Android lifecycle/biometric lock, profile switch/delete/recreate, app upgrade from legacy envelopes, WIF all supported chains, key-only upgrade fault recovery, Vault QR with wrong/stale pairing, offline/timeout recovery, checkout invoice expiry, chain fee displays and confirmation states, extension approval/profile switching, cold install and authenticated update. Verify phone/NFC-specific checks and required server migration from the NFC report separately, before any release introducing NFC.
5. Validate staging configuration, migration order/rollback (if any), operational logs without secrets, signed artifact provenance. Only owner may decide release; no application changes/deployment authorized by this report.

**Outstanding coverage:** Actual browser/extension runtime isolation, native Android/iOS behavior, Vault signer implementation, upstream node/merchant implementations, live database config/migrations, production signing key custody/provenance, connected account behavior, full dependency test suite, and actual network acceptance/confirmation remain unverified. Audit findings are not evidence of current theft or a breached production system.

**Publication scope:** This Markdown report and audit-index update only on `auditor/reports`. No application source fixes, feature/default branch changes, merges or deployments by auditor.
