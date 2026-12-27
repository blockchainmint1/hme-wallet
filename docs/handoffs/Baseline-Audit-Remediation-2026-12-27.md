# Handoff: baseline audit remediation — response to audit of `79712e4`

| | |
|---|---|
| Implementation SHA | `60aa12e9ab91465e7b0ccf312c214d046ecfb395` |
| Audited SHA | `79712e4bab0ee6705237fb20d9f429616fc7e166` (`main`; report `auditor/reports:docs/audits/hme-wallet_79712e4.md`, publication `d287b81`) |
| Branch | `fix/baseline-audit` |
| Base | `main` at `79712e4` |
| Repository | `blockchainmint1/hme-wallet` |
| Handoff written | 2026-12-27 |

Scope: every HME-CORE finding (001–013). No feature work. The NFC cards branch (`feat/nfc-cards-settings`) is separate; it will be rebased by merge onto this branch and handed off with its own SHA. Diff from the audited SHA: 40 files, +2,514 / −296. No migrations, no server or database changes, no changes to saved wallets, envelopes, profile lists, storage origins, Android application ID or signing certificate. Existing stores are read as they are; the only new storage keys are `hme.staged-writes.v1` (upgrade journal), `hme:nectar-checkouts.v1` and `hme.solana-pending.v1` (pre-broadcast records).

## Test results (on `60aa12e`)

| Check | Result |
|---|---|
| `bunx tsc --noEmit -p tsconfig.json` | clean |
| `bunx vitest run` | 109 files, 1,028 tests passed (103 files / 937 tests at the audited SHA) |
| `bunx eslint --rule 'prettier/prettier: off' --quiet <changed files>` | clean |
| `bunx vite build` | built |
| `bun scripts/build-extension.mjs --skip-vite` | built, `public/hme-wallet-extension.zip` updated |
| `bun run lint` (full, formatting on) | not completed locally: the full run exceeded the container's time limit; CI runs `lint:ci` (formatting rule off, `--quiet`) |
| Android APK | not built here (no SDK in the audit container); the workflow now gates on typecheck, tests and lint |

New or extended tests: `src/lib/txc/wallet-store-integrity.test.ts` (26), `src/lib/profile-side-keys.test.ts` (1, source-scanning), `src/lib/txc/managed-seed-save.test.ts` (+1), `src/lib/utxo/input-check.test.ts` (7), `src/lib/txc/prevout-check.test.ts` (ported, 6), `src/lib/chains/evm-send-safety.test.ts` (9), `src/lib/security/lifi-sender.test.ts` (adjusted to the resolve-before-resign rule), `src/lib/nectar/validate.test.ts` (8), `src/lib/tron/verify-unsigned.test.ts` (+6).

## Responses by finding ID

### HME-CORE-001 — Async wallet creation can overwrite a different profile (Critical) → fixed

- **Immutable target.** `saveWallet(unlocked, password, { profileId?, replace? })` (`src/lib/txc/storage.ts`) resolves its storage key from `profileId ?? activeProfileId()` **before** the PBKDF2/AES awaits and never re-reads the pointer. `unlockWallet(password, profileId?)` and `upgradeKeyOnlyToSeed(…, profileId)` capture the target the same way.
- **Compare-and-set.** Under the Web Lock `hme:wallet-store` (`withWalletStoreLock`), a save requires the slot to be empty unless `replace` equals the current envelope text byte for byte; otherwise `WalletExistsError` / `WalletChangedError`. The KDF upgrade on unlock passes the exact text it decrypted as `replace`. The write is read back and compared.
- **Coordinated registry/pointer.** `profiles.ts` `writeList` and `setActiveProfileId` now throw on failure and verify by read-back. `saveWallet` registers the profile after the envelope write and undoes **its own** write if registration fails. `saveWalletToNewProfile` picks an unused id (retries on collision), saves with `{ profileId: id }`, and only then moves the pointer; a pointer failure reports "saved and is in your wallet list, but could not be made active" rather than redirecting anything. `unlockProfile` unlocks the target first and moves the pointer only on success.
- **No silent fallback.** `activeProfileId()` returns the pointer's id when the registry knows it **or** an envelope exists at `p:<id>:txc.wallet.v1`; it falls back to default only when neither holds, so a damaged registry cannot redirect writes onto another wallet.
- **First-run guard.** `managed-seed-save.ts` uses `readWalletStartupState()`: "present" (any registered or orphan `p:*:txc.wallet.v1` envelope) → `WALLET_EXISTS_MESSAGE`; "unreadable" → `WALLET_UNREADABLE_MESSAGE` (retry/recovery, never replacement). `readWalletStartupState` also scans orphan envelopes.
- Tests (`wallet-store-integrity.test.ts`): the audit's reproduction (add B while the pointer moves back to default) leaves A byte-identical and B in its own slot; plain save refuses an occupied slot; `replace` must match exactly; `unlockProfile` never touches the default slot; a failed unlock never moves the pointer; registry write failure undoes the envelope write; a stale pointer with a damaged registry stays on the member's own wallet; explicit-profile unlock. `managed-seed-save.test.ts`: present and unreadable both refuse.
- Not covered here: real-browser two-tab and native lifecycle runs (listed under unresolved checks).

### HME-CORE-002 — Profile/session/root isolation and lock boundary (High) → fixed

- **Session generation.** `session-cache.ts` keeps a monotonically increasing `generation`; `clearSession()` bumps it; `assertSessionGeneration(expected, profileId?)` throws `SessionChangedError` on a bumped generation, a different active profile, or an expired inactivity window. The cached session carries `profileId`; `loadSession` rejects and clears a cache whose profile is not the active one.
- **Published as a unit.** `wallet-context.tsx` `loadFromMemory` captures generation and profile before derivation and discards the result (zeroing the seed) if either changed; root, seed and wallet are published together in one `flushSync`. `unlock` and `switchProfile` bump the generation after `unlockWallet(password, profileId)` / `unlockProfile`.
- **Live signer.** `src/lib/txc/live-signer.ts`: the context registers the unlocked root (`setLiveSigner`), and every HD builder (`txc/btc/ltc/doge/isk wallet.ts buildAndSignTx`) calls `assertLiveSigner(root)` first, so a closure holding an old root cannot sign after lock, switch, forget or erase.
- **Before signing/submitting.** Ordinary EVM send and Nectar checkout capture the generation before the biometric prompt and assert it after the prompt and inside `beforeSign` on every prepared request; Tron `sendTrx/sendTrc20` take a `beforeSign` hook the send screen uses for the same check; Solana asserts before `sendSol`.
- **Cross-tab and wall clock.** A `storage` listener locks the wallet when the active pointer, the profile list or any wallet envelope key changes in another tab (and on a storage clear). Background lock records `hiddenAt` and locks immediately on resume if more than 15 s elapsed, used by both the visibility listener and the Capacitor `appStateChange` path.
- Not covered here: suspended-WebView device runs.

### HME-CORE-003 — WIF reader silently discards supported chains (High) → fixed

- `wif/store.ts`: `CHAINS` is `txc|isk|ltc|doge`; `readWifStore` returns `{ entries, foreign }` where `foreign` holds any record it does not understand, and every mutation (`persist`) writes `[...entries, ...foreign]` with read-back, so unknown records are preserved rather than dropped. Invalid JSON or a non-array is `WifStoreDamagedError`: listing returns empty and **every write is refused** (`wifStoreDamaged()` for the UI).
- `addWifWallet` captures the store key before encryption, re-reads before persisting and throws if the store changed meanwhile.
- Tests: four chains round-trip; a foreign record survives add/rename/remove; a damaged store lists empty and refuses writes; an import is written to the profile captured at start.

### HME-CORE-004 — Key-only upgrade can strand imported private keys (High) → fixed

- `upgradeKeyOnlyToSeed(mnemonic, passphrase, password, oldRoot, profileId)` verifies the envelope is key-only, verifies the typed password against the **existing** envelope (`verifyWalletPassword`; "Use the password that unlocks this wallet."), computes `rewrapAllWifs(oldRoot, newRoot)` purely in memory, encrypts the new envelope, then under the store lock checks that neither the envelope nor the raw WIF store changed and commits both through `commitStagedWrites` (`src/lib/txc/upgrade-journal.ts`): the journal `hme.staged-writes.v1` is written first, each write is applied with read-back, then the journal is removed. `loadEnvelope` and `listWifWallets` call `completeStagedWrites` first, so a crash between the two writes rolls forward on the next read; an unreadable journal is kept and reported, never discarded.
- Tests: quota on the envelope write leaves both records exactly as they were and readable by the old root; a failure after the envelope write is rolled forward on the next read and then readable only by the new root; wrong password refused; success reads under the new root only.

### HME-CORE-005 — Default-profile deletion retains sensitive side records (High) → fixed

- `profiles.ts` now owns the inventory: `PROFILE_SIDE_KEYS` (WIF, watch-only, Vault pairing, chain labels, rotation policy, features, desktop features, TSD cash-out key/orders/mint orders/account link, Nectar links, delegate links, trading branches/pocket, Seeds pocket, card pocket counter, staged-writes journal), `PROFILE_SIDE_PREFIXES` (balance history) and `DEVICE_WIDE_ADOPTED_KEYS` (chain order/enabled, custom and hidden tokens, which stay). `purgeProfileStorage(id)` removes the inventory for the default profile by exact base and prefix, skipping `p:` keys, and `deleteProfileWallet` applies it to default and non-default alike.
- `profile-side-keys.test.ts` walks every `scopedKey(` call in `src/**` and fails if a base is not in the inventory, so a new per-wallet store cannot be forgotten.
- `addWifWallet` replaces a duplicate address+chain whose wrapping fingerprint differs (same id, label kept) instead of returning the stale record.
- Tests: default delete removes inventory keys and keeps theme, chain order and the other profile; re-import after delete is usable; stale-fingerprint record replaced.

### HME-CORE-006 — Legacy UTXO fee not bound to the authenticated prevout (High) → fixed

- `src/lib/utxo/input-check.ts` (shared by TXC, BTC, LTC, DOGE, ISK and Vault): `verifyInputs` derives each input's key, builds the expected script for its type, and for legacy inputs calls `verifyPrevout(txid, vout, nonWitnessUtxoHex, { script, value })` (ported from the NFC branch to `src/lib/txc/prevout-check.ts`): the raw previous transaction must hash to the txid, contain the vout, pay the expected script and carry exactly the declared value. Witness inputs must carry the derived script. Duplicate outpoints and non-integer/non-positive values are refused. This runs **before** coin accounting.
- After signing, `checkSignedFee(hex, prevouts, intendedFee, caps)` recomputes the fee from the verified values and the serialized outputs, and requires equality with the plan plus absolute and per-vbyte ceilings: TXC 0.05 TXC / 5,000 sat/vB, BTC 500,000 sat / 1,000 sat/vB, LTC 0.05 LTC / 5,000, DOGE 50 DOGE / 500,000, ISK 0.1 ISK / 5,000. BTC/LTC `Psbt` now also get `maximumFeeRate: 10_000_000` so the explicit checks are the ones that decide.
- Vault: `buildVaultPsbt` verifies every input the same way before building; `psbtFeeSats(psbt)` and `verifySignedAgainstPsbt(hex, psbt, context, expectedFeeSats)` bind the returned transaction to the planned fee from the PSBT's own authenticated input records; `VaultSendDialog` passes the planned fee.
- Tests (`input-check.test.ts`): understated legacy coin refused on TXC, BTC and DOGE; foreign-key coin, wrong txid, duplicate coin, witness script of another key, and an absurd planned fee all refused; a consistent coin signs and pays exactly the planned fee.

### HME-CORE-007 — Ambiguous EVM submission can create another payment (High) → fixed

- `src/lib/chains/evm-send.ts`: the signed bytes, hash, chain, nonce and sender are written to `hme.evm-raw-tx.v1` **and read back** before broadcast; a write that fails or does not read back throws `EvmRecordError` and nothing is sent. Unresolved records no longer age out (only settled ones do); `unresolvedRawTxs()` exposes them.
- On a nonce rejection the helper first resolves the attempt it just signed (`resolveSigned`: receipt → mempool → nonce slot). "seen" returns that hash with no second signature; "slot taken"/"absent" marks the record `rejected` (never re-broadcast) and only then signs a fresh nonce; any lookup failure throws `EvmNetworkUnknownError` and signs nothing more. The `+1` guess is gone: a pending-count failure is also `EvmNetworkUnknownError`.
- The node's returned hash must equal `keccak256(raw)`; otherwise the record is kept and the error names the hash to track.
- `checkPendingEvmTx` returns `pending | dropped | mined | unknown`: "dropped" only when the nonce slot was provably used by something else **and** there is no receipt; lookup failures are "unknown"; `pending-tx.ts` only marks dropped on "dropped" and keeps unresolved entries past 24 h.
- Tests (`evm-send-safety.test.ts`): record failure blocks broadcast; mismatched reply hash keeps the record; nonce-too-low after acceptance returns the first hash without re-signing; slot-taken re-signs once and the refused bytes are never re-broadcast; offline lookup stops after one signature; pending check reports unknown on failures and mined when a receipt exists. `lifi-sender.test.ts` "nonce retry re-runs the guard" was updated to the new rule.

### HME-CORE-008 — Nectar quote not bound to the reviewed invoice and asset (High) → fixed

- `src/lib/nectar/validate.ts` `validateLockedOption` checks the lock response at runtime: `id === invoiceId`, `status === "pending"`, chain equals the chosen option's chain, token equals the chosen option's token (null vs symbol), EVM address shape, exact decimal amount (string or safely-stringified number; scientific notation refused), parseable future expiry, currency equal to the invoice's, total within 2 % of the invoice. `exactDecimal` keeps the string; no float round-trip.
- `assertInvoiceStillPayable(locked, fresh)` runs on a **fresh `getInvoice` after biometric**: same id, still pending, not expired, and address/chain/amount unchanged when the read includes them.
- The route now builds the exact `EvmTxRequest` from the validated lock, shows "Network fee: up to …", and sends through `sendEvmTransaction` with `beforeSign` (session generation, sender, chainId, to, data, value) and `maxFeeWei`. `onSigned` writes `hme:nectar-checkouts.v1` (one record per invoice, verified) and the pending list **before** broadcast; a prior record for the invoice is shown as "Payment sent" on reload and blocks a second payment.
- Tests (`validate.test.ts`): mismatched id/chain/asset/status, bad address/amount/expiry/total/currency, fresh re-read changes (paid, expired, address, amount), journal record and record-failure refusal.

### HME-CORE-009 — Tron unsigned verification accepts ambiguous serialization (High) → fixed

- `verify-unsigned.ts` reads every message through a strict `Message` class: a field number outside the message's definition, a singular field that appears twice, or a wrong wire type is a refusal at every level (transaction, contract, Any, parameter). Field 0, truncated varints/lengths and odd-length hex are refused. Required fields (expiration, block reference, parameter, parameter value) must be present; the Any type URL must equal `type.googleapis.com/protocol.<Type>` exactly; addresses must be 21 bytes.
- `api.ts broadcast` returns the signed `txID` and throws if the node reports a different id (message names the id to check).
- Tests: hand-built protobuf layouts with a duplicated recipient whose first copy matches (last-wins attack), duplicated amount/owner/parameter, undefined fields at each level, wrong wire types, short addresses, a second contract and a missing expiration are all refused; the real TronGrid fixture still passes.
- Not covered here: encoding check against a live Tron node (unresolved check).

### HME-CORE-010 — Ordinary EVM send has no approved maximum fee (High) → fixed

- `estimateEvmSendCost(chain, from, tx)` returns `gas × perGas` from the same fee fields the send uses (gas estimate +20 %). The send screen shows "Network fee: up to X <native>" in the form and in the confirm dialog, disables Send until it exists, and passes it as `maxFeeWei`. `sendEvmTransaction` estimates gas up front when a ceiling is given and refuses, before signing, any prepared request whose `gas × (maxFeePerGas|gasPrice)` exceeds it, on every attempt; nothing is raised on retry. The `beforeSign` guard also binds sender, chainId, to, data and value.
- Tests: prepared fee above the ceiling signs nothing; within the ceiling signs.

### HME-CORE-011 — Ordinary Vault returns omit final session/pairing checks (Medium) → fixed

- `VaultSendDialog`: the TSD guard is now `assertVaultSession` (session mode vault, same profile, same pairing JSON) and runs at the end of `buildUtxo`/`buildEvm` and before broadcast in the coin and EVM return paths. Coin returns also verify the planned fee (`verifySignedAgainstPsbt(..., feeSats)`) and that **every input is still unspent** by re-reading the UTXO set of each input's own address (`assertInputsStillUnspent`), failing closed on lookup errors; the EVM return also checks the intent's chainId against the selected network.

### HME-CORE-012 — Solana confirmation error ignored (Medium) → fixed

- `sendSol` encodes the signature locally after signing and records `{ signature, from, to, lamports, lastValidBlockHeight }` in `hme.solana-pending.v1` (verified) **before** `sendRawTransaction`; a record failure sends nothing. The returned signature must equal the local one. `confirmTransaction`'s `value.err` marks the record failed and throws; a thrown confirmation (timeout, blockhash expiry) throws `SolanaSendUncertainError` carrying the signature. `resolveSolanaSends` settles records from `getSignatureStatuses` (err → failed, confirmed/finalized → confirmed, far past validity with no trace → expired).
- The send screen shows the uncertain signature with an explorer link, polls unresolved records, and disables Send while any earlier send from the wallet is unresolved.
- Not covered here: cluster run (unresolved check).

### HME-CORE-013 — Android release build lacks verification gate (Medium) → fixed

- `.github/workflows/android-apk.yml` runs `bun run typecheck`, `bun run test` and `bun run lint:ci` after install and before the web build; any failure stops the job before Capacitor sync, signing or artifact upload. `package.json` gains `typecheck`, `test` and `lint:ci` scripts. Branch protection is not visible from the repository and is not claimed.

## Unresolved checks (for the owner / auditor)

1. Real-browser two-tab runs for CORE-001/002 (concurrent add, switch during save, lock during send) and Android lifecycle (suspended WebView, biometric prompt across lock) on a disposable device: the logic is unit-tested with deferred promises and an in-memory store; no device run was possible here.
2. Full `bun run lint` with formatting rules on was not completed in the audit container (time limit). CI runs `lint:ci` (formatting off).
3. Signed Android artifact on this SHA: not built here; the gate is in the workflow but a controlled failing run in CI has not been exercised.
4. Tron strict parser against a live node's encoding, and Solana send on a test cluster: offline fixtures only.
5. Controlled test-network sends for the UTXO fee binding (TXC, BTC, LTC, DOGE, ISK, Vault) and EVM resolve-before-resign: adversarial behaviour is covered by offline tests; no network transactions were made.
6. Members with already-affected stores (CORE-003/005 at the audited SHA): the new reader surfaces LTC/DOGE records that are still in storage and preserves unknown records; records that an earlier mutation already dropped cannot be recovered by code and are not claimed recoverable.
