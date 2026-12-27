<!-- LOVABLE:BEGIN -->
> [!IMPORTANT]
> This project is connected to [Lovable](https://lovable.dev). Avoid rewriting
> published git history — force pushing, or rebasing/amending/squashing commits
> that are already pushed — as it rewrites history on Lovable's side and the
> user will likely lose their project history.
>
> Commits you push to the connected branch sync back to Lovable and show up in
> the editor, so keep the branch in a working state.
<!-- LOVABLE:END -->

## Desktop workspace
- Desktop overview refresh uses an explicit balance/price query allowlist; privacy hides funded allocation rankings and counts, and Tron/Solana display retains address-only results. Why: viewing must not refresh spending quotes, disclose allocation, or retain unnecessary signing material.
- Desktop management stays under /desktop with inline unlock, header picker and wallet library; shared forms retain phone defaults. Create/import use managed-seed-save: immutable add intent, fresh session checks at submission/save, initial setup refuses existing envelopes. Why: expired sessions cannot replace wallets.
- Charts use deletable profile/fingerprint history; portfolio requires coverage. Changed totals record immediately; unchanged throttle. After 24h thin by coverage to real five-minute samples, cap 2000. Explicit time/value bounds. Why: bounded history without invention.
- Desktop Earn stays paused; shared UTXO swap entry blocks Vault mode before quotes/orders/signing on all builds. Why: phone cannot bypass independent acceptance.
- Direct Earn shares Ethereum-only fixed ABIs, public-address reads and an unconditional execution gate. Sky conversion estimates are bigint-only, distinguishing USDC, USDS and shares; intermediate-asset bounds never authorize final-share promises. Why: official contracts and previews do not enforce user minimums or attest upgrade safety.
- Desktop features are profile-scoped, chains device-wide, separate from phone; token controls/catalogs are shared. Portfolio EVM customs use contract keys, no assumed peg; desktop custom sends reuse the shared EVM send, selected by exact contract (never symbol). Why: preserve storage, valuation and signing boundaries.

## Shared platform capabilities and layout
- Wide fine-pointer web browsers land on /desktop from /wallet unless "Phone view" was chosen (src/lib/desktop-pref.ts); APK and extension never redirect. Why: desktop default must never alter phone/APK/extension behavior.
- Desktop's locked state stays at /desktop and unlocks inline via the shared WalletProvider. Why: hard navigation loses the ephemeral session key and must not bounce users into the mobile workspace.
- Capability helpers stay unrestricted across builds; callers share features.
- QR: local JS/media, one close, progress, stop on completion; 240-char Vault frames, frame-independent hash, bound unique chunks; desktop codes grow, never phone/APK/extension. Why: safe decoding.
- Public footer stays inside the content scroller. Why: legal links must not pin over or reduce readable homepage content.
- Keep wallet Send/Receive outside the home content scroller; safe-area spacing applies once; hidden footers take no space. Why: phone actions stay at the bottom without an extra gap.

## Release delivery is database-driven

`/api/public/apk` serves the newest `app_releases` row's CID/version (or `?v=`), falling back to baked-in bytes only if lookup fails. Pin then record its endpoint download URL; never hardcode the live CID. Why: releases need no website redeploy.

## Chrome extension

The extension packages the full web app: `bun scripts/build-extension.mjs` runs `vite build`, renders the SPA shell into `extension/popup.html`/`index.html` with inline scripts externalised (MV3 CSP), and `server-fn-bridge` forwards `/_serverFn`+`/api` to mobile.honest.money when `isExtension()`. `src/extension/popup.tsx` is only the approval window (`approve.html`). Why: one app, every fix ships to web, APK and extension.

- Extension web provider: `src/extension/inpage.ts` (EIP-6963 + `window.honestMoney`, `window.ethereum` only if free) → `content.ts` → `background.ts`; keys stay in approval popup. Why: sites never touch keys and signatures need approval.
- Popup theme follows system; light/dark override stays in extension localStorage. Why: don't change web/mobile settings or wallet data.

## Trusted ecosystem sites come from honest.money
Registry/Hub use ecosystem-credential.server (current per-site HME convention); do not migrate partner signing implicitly. Spending requires fresh exact registry membership. Why: site recognition cannot authenticate payments.

## Trading links (hm-link-delegate)
- Trading links get only the branch(es) and modes the fresh signed honest.money registry reserves for that exact `delegate: true` site; a per-wallet branch book (src/lib/xpub-link/branches.ts) never gives a branch to another site (a revoked branch only returns to its own site, access only). Why: HME alone decides who may spend, and a shared key can't be taken back.
- The top camera routes safe bare HTTPS ecosystem manifests through the same link approval page as Settings, after payment and sign-in recognition; recognition never grants trust or shares keys. Why: Seeds uses bare manifest URLs and must not require a different scanner.

## Tap card (NFC) service
- Partners pay via `/api/public/card/pay` signed with `HME_ECOSYSTEM`; over-limit taps go to Telegram approvers via `/api/public/telegram/webhook`. Owner actions are wallet-signed envelopes, never accounts. Why: no extra service and no email logins.
- Settings → NFC Tap to Pay (`/wallet/cards`, `/wallet/cards/$cardId`): the card ID is read by holding the card to the phone (native `@capgo/capacitor-nfc` in the APK, Web NFC in Android Chrome, both lazy-loaded in `src/lib/native/nfc.ts`; reads are abortable and the native listener is registered before scanning starts), else scanned from a QR or typed. Move back and Lost/Remove build and sign the pocket sweep on-device (`src/lib/card/pocket-sweep.ts`) under the rules in `src/lib/card/card-removal.ts`: the owner check happens right before signing, the transfer is on record (`hme:card-removal:v2:<wallet>`, read back after write) before it is broadcast, and a card leaves the list only after its transfer is confirmed, any TSD it carried has a positive `omni_gettransaction` verdict for the right recipient, token and amount, and the balance and coin list agree the pocket is empty. Dust, a contradiction between balance and coins, or an unreadable verdict never remove a card; "Remove anyway" is the only override and asks the service to sweep what it still finds. Loading a card sends TSD plus fee TXC as several coins in one transaction (`src/lib/card/fund.ts`, `txc-parts.ts`) and checks the real fee of the signed bytes. One card action runs at a time across tabs (Web Locks). The server rules are in `src/lib/card/AGENTS.md`. Why: a broadcast is not proof funds arrived, quick taps must not pick the same coin, and a captured request must not be replayable.

## Vault wallets (offline signing via HME Vault)
- Read `src/lib/vault-link/AGENTS.md`: TSD is token-aware; THORChain Vault preparation never broadcasts. Cold Storage reads explicit profiles without switching and rejects failed scans. Why: protect wallets.
- Swap history retains key/profile ownership (legacy: payout address). Review records instant orders opened/not-sent with expiry; broadcast upgrades matching profile/provider/order; only txid rows poll. Why: no invented payments or cross-wallet records.
- Vault Send to many reuses VaultTsdGather in an exclusive in-page consolidation view, preserves the recipient list, and refreshes the sending balance on broadcast/return. Why: avoid concurrent spending flows and duplicate signing logic.
- Vault Consolidate all queues one existing gather per holder; advances only after verified broadcast, reserves attempted inputs locally, and uses fresh confirmed fee coins without chaining pending outputs. Why: avoid duplicate spends and stop visibly when remaining confirmed fee money is insufficient.
- TXC bulk attempts persist local txid and input reservations before submission; uncertain sends/reloads block new runs and clear only on an exact fresh transaction lookup, never absence. Vault gather queues only holders with confirmed TXC and lists skipped holders. Why: lost replies must not cause duplicate payments or hide unfinished consolidation.
- All browser TXC broadcasts use a persistent input journal and shared exact-tx transport; card payments claim the row in the database (`card_claim_payment`), then persist txid, inputs and attempt time before submission, and retain pending reservations on uncertainty; the two-minute recheck grace runs from the attempt, not the invoice. Why: retries must not replace an unresolved payment or release its invoice/daily-limit reservation.
- TXC refusals/Check again: see src/lib/txc/AGENTS.md.
- Vault EVM round-up continuation reads the next 20 addresses regardless of gaps, appends only complete pages, and refreshes the expanded range within the paired index limit. Why: sparse holdings must stay discoverable without changing signing rules.

## Security boundaries
- LI.FI shares immutable intent/bytes and session/deployment/server signing checks; nested semantic review is mandatory, no fallback. Single-block hop allowlisting adds compatibility only; distinct spenders use the approval-only sentinel. Omit integrator config; remain paused until independent route/release/device acceptance. Why: permitted entrypoints cannot authorize opaque instructions.
- Swap choices never silently fall back; returned orders must match the requested provider. FixedFloat HTML 403 means refusal; no alternate-host retries or body exposure. Why: honor payment intent, avoid duplicate orders and leaks.
- THORChain quotes and order refreshes use liquidity_tolerance_bps against expected after-fee output, never feeless tolerance_bps; why: liquidity fees must not consume price protection or reject valid streaming quotes.
- Read nested AGENTS.md in security, chains, vault-link, thorchain, card and txc before edits; shared rules cover all builds.
- Card PIN verification and payment reservation run atomically in the database; why: concurrent taps cannot race limits or lockout.

## Wallet storage and signing boundaries (baseline audit 2026-12-27)
- saveWallet captures its target profile before any await and, under the `hme:wallet-store` Web Lock, writes only into an empty slot or over the exact envelope text passed as `replace`; registry and pointer writes throw and verify, and a new profile's pointer moves only after its envelope exists. Why: an async save once overwrote a different wallet's envelope.
- Key-only → seed upgrade encrypts the new envelope and re-wraps every WIF in memory, then commits both through the staged-write journal (`hme.staged-writes.v1`, rolled forward on next read); the WIF store keeps records for every supported chain and any it does not understand, and refuses to write a damaged store. Deleting a profile, default included, purges the inventory in PROFILE_SIDE_KEYS/PREFIXES (enforced by profile-side-keys.test.ts). Why: imported keys must never be stranded or left behind.
- The session has a generation counter and a profile binding; lock, switch, delete and cross-tab storage changes invalidate it, and `assertLiveSigner(root)` in every HD builder plus `assertSessionGeneration` before EVM, Tron, Solana and checkout signing stop stale closures from signing. Background lock uses wall-clock time on resume. Why: no old-profile key may sign after a lock or switch.
- Every UTXO builder (TXC, BTC, LTC, DOGE, ISK, Vault PSBT) verifies each coin against its own script and, for legacy coins, the raw previous transaction (`src/lib/utxo/input-check.ts`), then recomputes the signed fee from those values and requires it to equal the plan and stay under the chain's absolute and per-vbyte ceilings. Why: an explorer's number must never become miner fee.
- EVM sends record signed bytes before broadcast and fail closed if the record cannot be written; a nonce rejection resolves the signed attempt (receipt, mempool, nonce slot) before any new nonce is signed, and a network that cannot be asked stops everything; the ordinary send and Nectar checkout show "Network fee: up to …" and pass it as `maxFeeWei`, which the helper enforces on every prepared request. Why: at most one payment per intent, at a fee the member saw.
- Nectar lock responses are validated against the invoice shown and the option chosen (id, chain, asset, address, exact decimal amount, status, expiry, total), the invoice is re-read after biometric, and one signed payment per invoice is journalled before broadcast. Tron's protobuf reader rejects duplicate singular fields, unknown tags and wrong wire types, and the broadcast reply must carry the signed txID. Solana records the signature before sending and treats `value.err` as failure, timeouts as uncertain. Vault returns re-check session, pairing, planned fee and unspent inputs before broadcast. Why: counterparties and nodes are not trusted to describe what was signed.
- The Android workflow runs typecheck, tests and lint:ci before building. Why: no signed artifact from failing source.

## Forgotten password
- Start over erases all wallets, then every key but ERASE_KEEP_KEYS; 5 taps, 3 ticks, ERASE ALL. Why: unprefixed first-wallet data (Vault pairing) leaks.

## Settings scope (app-wide vs per-wallet)
- Chains, EVM token catalog and token-spam visibility are device-wide; migrate copy-only, never touching profiles/envelopes. Why: choices follow wallets safely.
- Key-tied features, address prefs, watch-only, WIF, delegate/Seeds, card, Vault and labels remain profile-scoped. Why: key-bound settings cannot leak across wallets.
- TSD cash-out key rules: src/lib/cashout/AGENTS.md.
- Settings page is grouped "This device" (app-wide) vs "This wallet — <label>" (per-wallet). Why: users must see which scope they're editing.
- Activity filtering is independent, device-wide and recoverable; counterfeit contracts override claimed direction; pending tracking uses raw history. Why: logs cannot prove signatures.

## UTXO history
- BTC/LTC/DOGE broadcasts use blockbookBroadcast: GET short/POST long hex, local txid, "already known" = success, failures txid-checked; the proxy re-sends long GET sendtx as POST for older builds. Why: long URLs 520; failures don't prove absence.
- Per-address history fetches merge through fetchMergedAddressTxs (src/lib/address-txs.ts); when every address fetch fails it throws so React Query keeps the last-known list. Why: an indexer outage must never overwrite good cached history with an empty list.
- Address-poisoning checks (src/lib/address-lookalike.ts, RecipientSafety) trust only destinations the member's key signed (native or verified-contract sends) plus contacts; history load failures show "couldn't compare", never safe. Why: fake Transfer events can claim any sender/recipient.
- Custom token lists save through safeSetItem (src/lib/storage/safe-set.ts), which trims only desktop chart history on a full-storage error; chart samples store a short coverage id, not the full asset list. Why: chart history once filled browser storage and silently blocked adding tokens.
