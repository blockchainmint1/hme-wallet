# Handoff: NFC Tap to Pay cards in Settings

| | |
|---|---|
| Implementation SHA | `845da97b8f0145ba14afcc772e55b643632e2f0f` |
| Branch | `feat/nfc-cards-settings` |
| Base | `main` at `79712e4` (Call Telegram directly when TELEGRAM_BOT_TOKEN is set) |
| Repository | `blockchainmint1/hme-wallet` |
| Handoff written | 2026-12-27 |

## Scope

Bring the tap-to-pay card feature up to the standard of pop-wallet / give-wallet and put it in Settings, for web, the Android APK and the Chrome extension.

What a member sees:

1. Settings → **NFC Tap to Pay** (a row under "Wallet settings", shown for seed wallets; hidden for key-only and Vault wallets) opens `/wallet/cards`.
2. **Link a card** by holding it to the phone (Android app, or Chrome on Android), or by scanning a QR of its ID, or typing it. Name, PIN (4–8 digits, asked on every tap), instant limit per tap, daily cap. Fingerprint / Face ID confirmation in the app.
3. Each card has its own page `/wallet/cards/<id>`: TSD and fee-TXC balances, on/off switch, PIN change, Telegram limits editor, Telegram approver link (HME's per-card code, up to three approvers, unchanged), **Load** (TSD plus fee TXC from the main wallet in one transaction, TXC as several coins), "send from another wallet" QR with the pocket's derivation path, **Card web address** (write `https://mobile.honest.money/wallet/cards/<id>` to the tag from Android Chrome after an owner-signed ID check), **Move back**, **Lost / Remove**, spends list.
4. The Shared wallets page keeps a short pointer to the new page. The desktop Settings page gets a row linking there.

Out of scope and unchanged: the NectarPay pay endpoint's contract, the Telegram webhook, the key branch (1107'), the envelope prefix (`hm-card|`), PIN hashing, card key encryption, release delivery.

## What changed and why

### Client

| File | Change |
|---|---|
| `src/lib/native/nfc.ts` (new) | `nfcReadAvailable()`, `readCardId()`: native plugin in the app (lazy import, so web and extension bundles never load it), Web NFC in Android Chrome. Handlers are attached before `scan()` starts. Only the ID is read. |
| `src/lib/native/nfc-routing.ts` (new) | `cardRoutingUrl(id)` is fixed to the wallet origin; `programCardRouting()` reads the card, asks the server (owner-signed) whether the ID matches, writes one URL record with overwrite, reads back and checks ID and URL. Never locks the tag, never writes keys or the ID. |
| `src/lib/card/client.ts` | `normalizeUid`, `cardPocketPath`, `cardPocketNode`; `signEnvelope` adds a random tag `n` to every body (single-use requests). Branch and prefix unchanged. |
| `src/lib/card/pocket-sweep.ts` (new) | On-device build and sign of the transfer that empties a pocket: biggest 100 coins, Omni simple send of all TSD with the wallet as reference output, fee from `txcVsizeFor` with the same floor-bump cap as `buildAndSignTx`, refuses ≥ 5,000 sat/vB, checks every input belongs to the pocket and the paid output is the wallet. |
| `src/lib/card/card-removal.ts` (new) | Ported rules: a card leaves the list only after its transfer is confirmed and a fresh read shows the pocket empty; pending transfers are never duplicated; a missing transfer waits 20 minutes before "Send again"; TSD refused by the token layer stays and asks for fee TXC; per-device record in localStorage `hme:card-removal:v1:<wallet>` (txids and public amounts only). `forceRemove` ("Remove anyway") kills with `sweep: true`. |
| `src/lib/card/fund.ts`, `txc-parts.ts` (new) | Loading a card: TXC delivered as 2–8 coins of ≥ 0.001 TXC; when TSD is included the first input is a coin of the address holding the TSD and change returns there. Signed with `buildAndSignTx`, broadcast through the TXC journal, inputs reserved. |
| `src/lib/card/approval.ts` (new) | `approveCardAction` = `confirmWithBiometric` (native biometric; the unlocked wallet is the gate on web, as for every Send). |
| `src/components/wallet/cards/*` (new) | `use-cards.ts` (list, balances, removal dependencies; `verifiedPocketAddress` derives the pocket from the seed and refuses a server address that disagrees; sweeps always go to the wallet's own first receive address), `CardsPage.tsx`, `CardDetail.tsx`, `LimitsEditor.tsx`. |
| `src/routes/wallet.cards.tsx`, `wallet.cards_.$cardId.tsx` (new) | Routes. `routeTree.gen.ts` regenerated. |
| `src/routes/wallet.settings.tsx`, `desktop.settings.tsx`, `SharedWalletsForm.tsx` | Entry points. `TapCardCard.tsx` deleted. |
| `src/lib/txc/mempool.ts` | `getTxStatus(txid)`: 404 is "missing", other failures throw. |
| `scripts/patch-android-manifest.mjs`, `ANDROID.md` | `android.permission.NFC` and `uses-feature android.hardware.nfc required="false"`. |
| `package.json`, `bun.lock` | `@capgo/capacitor-nfc` 8.3.12 (MPL-2.0, peer `@capacitor/core >= 8`; our Capacitor is 8.4.3). `cap sync` in the APK workflow registers it. |
| `public/hme-wallet-extension.zip` | Rebuilt from this SHA with `bun scripts/build-extension.mjs`, as earlier feature commits did. |

### Server and database

| File | Change |
|---|---|
| `src/lib/card/card.server.ts` | `burnEnvelope()`: records sha256(owner, action, ts, sig) in `nfc_owner_requests`; a duplicate is refused, so a captured request cannot be replayed inside the 5-minute window. `pocketCoins()`: explorer UTXOs minus coins this server just spent, plus the change it made (10-minute memory). `sendFromPocket` notes each broadcast and forgets on a coin conflict. `executePayment` reads `enabled` and runs the send inside `pocketSpends.run(pocket_address)` so two taps never pick the same coin. |
| `src/lib/card/pocket-spends.server.ts` (new) | The in-memory ledger and per-address queue. |
| `src/lib/card/card.functions.ts` | Every handler verifies then burns the envelope. `linkCard` stores `uid_hint` (last 4) and `enabled`. `updateCard` accepts `enabled`. `killCard` takes `sweep` (default true for old callers; the wallet passes false after its own confirmed sweep, true only for "Remove anyway"), declines waiting approvals. New `checkCardUid`. `listCards` returns `enabled`, `uidHint`, `returnAddress`, `wrongPins`, `usedIndices` (killed cards included, so a pocket is never reused), and no longer makes one RPC per card for TSD (the client reads balances). |
| `src/routes/api/public/card.pay.ts` | A card that is turned off is declined before the PIN step. |
| `drizzle/migrations/0004_card_enabled_hint_single_use_requests.sql` | `nfc_cards.enabled boolean not null default true`, `nfc_cards.uid_hint text`, table `nfc_owner_requests`, and `card_check_pin` / `card_payment_guard` redefined to refuse a disabled card. Journal entry added. `src/integrations/supabase/types.ts` updated by hand to match. |

## Dependencies

- New npm package `@capgo/capacitor-nfc@8.3.12` (pinned).
- No new secrets, no environment variable changes.
- **Deploy order matters:** run the migration before starting the new build (`bin/migrate hme-wallet ~/src/hme-wallet`, then `bin/up hme-wallet`). Until the `nfc_owner_requests` table exists, every owner action (list, link, update, kill) fails with "Couldn't record this request".
- APK: trigger the Android workflow after merge; the manifest patch adds the NFC permission and `cap sync` registers the plugin.

## Test results (at the implementation SHA)

```
bunx tsc --noEmit -p tsconfig.json          clean
bunx vitest run                              111 files, 1035 tests, all passing
bunx eslint --rule 'prettier/prettier: off' --quiet <changed files>   clean
bunx vite build                              OK (route tree regenerated)
bun scripts/build-extension.mjs --skip-vite  OK
```

New tests (63 of the 1035):

- `src/lib/native/nfc.test.ts`: web and native readers with fakes (normalisation, timeout, read error, empty ID, NFC off / missing, start failure, listener and scan cleanup).
- `src/lib/native/nfc-routing.test.ts`: URL fixed to the wallet origin; no write without a positive owner check or with an empty ID; read-back must show the same ID and URL.
- `src/lib/card/pocket-sweep.test.ts`: real signing with a synthetic key; TXC-only and TSD transfers, batches above 100 coins, empty and needs-fee cases, foreign coin refused, absurd fee rate refused.
- `src/lib/card/card-removal.test.ts`: 22 scenarios of Lost/Remove, Move back, Keep card, Remove anyway, duplicates, dropped transfers, device record, token-layer refusal.
- `src/lib/card/fund.test.ts`: output split, Omni ordering, failure messages.
- `src/lib/card/pocket-spends.test.ts`: exclusions, known change, TTL, per-address serialisation.
- `src/lib/card/owner-requests.test.ts`: what the wallet signs is what the server verifies; replay refused; fail closed when the record cannot be written.
- `src/lib/card/txc-parts.test.ts`.

## Unresolved checks (cannot be done from this environment)

1. A real tap on an Android phone with the APK built from this branch, and in Chrome on Android (Web NFC). The reader is tested only with fakes.
2. Writing the web address to a real tag (NTAG-type) and reading it back.
3. The migration against the live database (`bin/migrate`), including that existing cards show `enabled = true` and that `card_check_pin` / `card_payment_guard` were replaced.
4. A full Lost/Remove on a funded test card against the live TXC network (sweep confirms, card disappears, TSD arrives at the wallet's first receive address).
5. The Telegram approver flow is unchanged in code but was not exercised here.

## Points for the auditor's attention

- Money destinations are derived on the device: the sweep target is `returnAddress(seed)` and the pocket address is re-derived from the seed and compared to the server's copy (`verifiedPocketAddress`). A server that lies about a pocket or return address is refused.
- The service's key copy is used only by NectarPay taps and by the explicit "Remove anyway" override. Every other movement of pocket funds is signed on the device.
- The single-use request table grows by one row per owner action and is pruned on each call (rows older than 15 minutes). No pg_cron job needed.
- `pocketSpends` is per server process. With one container this is exact; with several it degrades to today's behaviour (explorer view only).
- Turning a card **off** needs no biometric confirmation (it only ever makes the card safer); turning it on, changing the PIN or limits, loading, moving back and programming do.
- The donor apps' one-chat-per-wallet Telegram model was not adopted; HME's per-card approvers stay, as agreed.
