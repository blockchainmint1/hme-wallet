# Handoff v4: NFC Tap to Pay cards — lint gate follow-up after `08bb4fb`

| | |
|---|---|
| Implementation SHA | `ddc794d26b0d2aaaf698817c3bea325332abb412` |
| Previous implementation SHA | `08bb4fb98b0119a47a890634c1a2e6716da4b36e` (v3 handoff `69b9cee`; not yet reviewed) |
| Last audited SHA | `1a7b52f5461eddd02c3236ebeadef68f430d0e9b` (`auditor/reports:docs/audits/hme-wallet_1a7b52f.md`, publication `63b8c78d`) |
| Branch | `feat/nfc-cards-settings` |
| Base | `main` at `79712e4`, plus `fix/baseline-audit` at `60aa12e` merged in at `7639d2e` |
| Repository | `blockchainmint1/hme-wallet` |
| Handoff written | 2026-12-27 |

This handoff supersedes `NFC-Tap-To-Pay-Cards-Settings-2026-12-27-v3.md` for the review candidate. The NFC finding responses remain those in v3 for `08bb4fb`. Commit `ddc794d` does not change card payment, removal, migration, or NFC source. It makes the repository pass `bun run lint:ci`, which `.github/workflows/android-apk.yml` now runs before any APK is packaged (HME-CORE-013).

The auditor has not yet reviewed `08bb4fb` or `60aa12e`. Please review `ddc794d` as the current NFC candidate. It contains the v3 NFC work, the merged baseline remediation, and this lint-gate follow-up.

## What `ddc794d` changed

`bun run lint:ci` on `08bb4fb` / `69b9cee` failed with 16 errors in files unchanged from `main`. Those errors blocked the new Android gate. This commit:

- Types the Chrome extension workers without `any` (`src/extension/chrome.ts` and the three callers).
- Moves `useCopyFeedback()` above the early return in `src/routes/wallet.wif.$id.receive.tsx`.
- Replaces the unused `window.open(...) || window.open(...)` expression in `UpdateCheckCard.tsx`.
- Types the entropy script and the optional Sentry loader without `any`.
- Rebuilds `public/hme-wallet-extension.zip`.
- Lets `scripts/build-extension.mjs` fall back to system `zip` when `nix` is missing, so a failed zip step cannot delete the committed archive and leave the tree without it.

No new packages. No migration. No change to saved wallets, card keys, or the merchant contract.

## Independent checks run on this machine

These are developer observations, not auditor findings.

| Check | Result |
|---|---|
| `bunx tsc --noEmit -p tsconfig.json` at `ddc794d` | clean |
| `bun run test` | 119 files, 1171 tests passed |
| `bun run lint:ci` | clean (whole repository) |
| `bunx vite build` at `69b9cee` | succeeded |
| `bun scripts/build-extension.mjs --skip-vite` | zip rebuilt; system `zip` used after `nix` was absent |
| Migrations `0000` → `0006` on disposable Postgres 17 | applied |
| `card_claim_payment` | jsonb `{result, token, lifecycle}`; second claim `busy` |
| Two concurrent claims on one pending row | one `ok`, one `busy` |
| `card_begin_removal` then `card_set_enabled(..., true)` | raised: card being removed cannot be turned on |
| `card_kill` with a wrong pocket address | raised: record does not match |
| `card_kill` while a payment is still `pending` | raised: tap still being sent |
| `card_kill` with the signed binding after the pending row was closed | killed; key row deleted |
| Direct `UPDATE` of a killed card to `enabled = true` | raised by `nfc_cards_no_resurrect` |
| `anon` calling `card_cancel_waiting` / `card_in_flight` | `permission denied` for `nfc_card_payments` |

`card_cancel_waiting` and `card_in_flight` are executable by `PUBLIC` because 0006 does not `REVOKE` them. On this disposable database `anon` still could not read or write the payments table. Staging should confirm the same grants.

## Responses by finding ID

NFC findings HME-NFC-001..013: unchanged from the v3 handoff for `08bb4fb`. This follow-up does not reopen or rewrite those responses.

Baseline findings HME-CORE-001..013: unchanged from `docs/handoffs/Baseline-Audit-Remediation-2026-12-27.md` for `60aa12e`, except:

### HME-CORE-013 — Android release build lacks verification gate (Medium)

v3 / baseline claimed the workflow gate. On `08bb4fb` that gate could not pass, because `lint:ci` failed on pre-existing errors. `ddc794d` makes `lint:ci` clean, so the workflow can reach the web build. A signed APK on this SHA is still unbuilt here.

## Unresolved checks

- Staging has not run migrations `0004` → `0005` → `0006`. Pause the card service while `0006` runs: the payment code requires the jsonb claim reply.
- No Android APK, phone, or physical tag on this SHA.
- No Telegram or Nectar staging call.
- No funded Lost/Remove or tap against the live TXC network.
- Full `bun run lint` with Prettier on was not run; CI uses `lint:ci`.
- Merchant contract: a tap reports `sending` until TSD settles, unless `CARD_PAID_ON_TXC_ACCEPT=1`.
- Baseline device checks listed in the baseline handoff remain open.

## Re-review request

Review `blockchainmint1/hme-wallet` at `ddc794d26b0d2aaaf698817c3bea325332abb412` on `feat/nfc-cards-settings`. The handoff is `docs/handoffs/NFC-Tap-To-Pay-Cards-Settings-2026-12-27-v4.md`. NFC finding responses for the card work itself are in `docs/handoffs/NFC-Tap-To-Pay-Cards-Settings-2026-12-27-v3.md` (`08bb4fb`). Baseline responses are in `docs/handoffs/Baseline-Audit-Remediation-2026-12-27.md` (`60aa12e`). Publish the report and update the index using the audit workflow.
