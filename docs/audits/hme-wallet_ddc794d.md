# HME Wallet — lint-gate follow-up review at ddc794d

**Date:** 2026-12-27  
**Repository:** blockchainmint1/hme-wallet  
**Branch:** `feat/nfc-cards-settings`  
**Reviewed implementation:** `ddc794d26b0d2aaaf698817c3bea325332abb412`  
**Handoff-only commit:** `c3ad4b1fd993c0f4c3d08a91ff534541ea06c3cd` — `docs/handoffs/NFC-Tap-To-Pay-Cards-Settings-2026-12-27-v4.md`  
**Parent of the reviewed delta:** `69b9cee2a1acbf186e11b68f345bd805eaaacee0` (v3 handoff commit on top of implementation `08bb4fb98b0119a47a890634c1a2e6716da4b36e`)  
**Base:** `79712e4bab0ee6705237fb20d9f429616fc7e166` (main) plus `fix/baseline-audit` at `60aa12e9ab91465e7b0ccf312c214d046ecfb395`, merged at `7639d2e`  
**Verdict: Accepted for its own scope (the lint-gate follow-up). This is not an approval of `08bb4fb`, `60aa12e`, or a release.**

[Exact implementation](https://github.com/blockchainmint1/hme-wallet/tree/ddc794d26b0d2aaaf698817c3bea325332abb412) · [Reviewed delta](https://github.com/blockchainmint1/hme-wallet/compare/69b9cee2a1acbf186e11b68f345bd805eaaacee0...ddc794d26b0d2aaaf698817c3bea325332abb412) · [v4 handoff](https://github.com/blockchainmint1/hme-wallet/blob/c3ad4b1fd993c0f4c3d08a91ff534541ea06c3cd/docs/handoffs/NFC-Tap-To-Pay-Cards-Settings-2026-12-27-v4.md) · [Round 2 report](hme-wallet_1a7b52f.md) · [Baseline report](hme-wallet_79712e4.md)

## Scope and independence

The v4 handoff asks for `ddc794d` to be reviewed as the whole NFC candidate: the round-3 NFC work (`08bb4fb`), the merged baseline remediation (`60aa12e`) and the lint-gate follow-up (`ddc794d`). This report covers **only the lint-gate follow-up**, the delta `69b9cee..ddc794d`, and the accuracy of the v4 handoff.

The reviewer writing this report authored `08bb4fb` and `60aa12e` in the developer role. A review of one's own remediation is not an independent review, so **no verdict is given here on HME-NFC-002..013 or HME-CORE-001..013**. Those responses (v3 handoff `69b9cee`, baseline handoff `3aba15e`) still need the independent auditor's round 3 and baseline round 2. The candidate SHA for that review is `ddc794d` (source identical to `c3ad4b1`; `c3ad4b1` adds only the v4 handoff).

## Executive summary

Commit `ddc794d` does what its message says. The repository-wide lint gate that `.github/workflows/android-apk.yml` runs before any APK build failed at `69b9cee` with 16 errors in 7 files, all pre-existing on `main` and none in card code. At `ddc794d` the gate passes. The fixes are made in the code, not in the gate: no rule is disabled, no file is ignored, no `eslint-disable` or `@ts-ignore` is added, and `eslint.config`, `package.json`, `tsconfig` and the workflow are untouched. The one behavioural bug among the 16 (a React hook called after an early return in the WIF receive page) is fixed the right way. Card payment, removal, migration and NFC sources are untouched, as the handoff states.

Three Low observations, none blocking: the committed extension archive was built from an unclean output directory and carries 12 stale prerendered pages; the new zip fallback can append to a half-written archive; and two SQL helpers in migration 0006 are not revoked from `PUBLIC` (observed by the developer, confirmed, harmless under current table grants).

| ID | Severity | Disposition | Summary |
|---|---|---|---|
| HME-GATE-001 | Low | Open | `public/hme-wallet-extension.zip` contains 12 prerendered HTML files a clean build at this SHA does not produce; archive not built from clean output |
| HME-GATE-002 | Low | Open | `scripts/build-extension.mjs` fallback can append to a partial archive left by a failed `nix` attempt |
| HME-GATE-003 | Low | Open | `card_cancel_waiting` and `card_in_flight` (migration 0006) are executable by `PUBLIC`; both are `SECURITY INVOKER`, so table grants still deny `anon` |

## Method and independent evidence

- Fetched `feat/nfc-cards-settings` and `auditor/reports`; verified `c3ad4b1` → `ddc794d` → `69b9cee` lineage and that `ddc794d` and `c3ad4b1` are source-identical outside `docs/`. The reviewed delta is 10 files, +100 / −30, of which one is the binary archive and one (`src/extension/chrome.ts`) is new.
- Ran the lint gate on both sides: at `69b9cee`, `bun run lint:ci` exits 1 with 16 errors (`scripts/verify-entropy.ts` 4, `src/extension/background.ts` 3, `src/extension/popup.tsx` 2, `src/extension/content.ts` 1, `src/lib/native/observability.ts` 1, `src/components/wallet/UpdateCheckCard.tsx` 1, `src/routes/wallet.wif.$id.receive.tsx` 1). At `c3ad4b1` it exits 0 with no output.
- At `c3ad4b1`: `bunx tsc --noEmit -p tsconfig.json` clean; `bunx vitest run` 119 files, 1171 tests passed; `bunx vite build` succeeded.
- Searched the delta for gate weakening: no change to `eslint.config.*`, `.eslintignore`, `package.json`, `tsconfig*.json` or `.github/`; no `eslint-disable`, `@ts-ignore`, `@ts-expect-error` or `as any` added. The only `as unknown as` is the typed `globalThis.chrome` accessor.
- Read every source hunk. Runtime behaviour is unchanged in all of them: `any` becomes `unknown` plus narrow casts at the same call sites; the `||` short-circuit in `openDownload` becomes an equivalent `if`; the hook moves above the early return with no other change to the page; the Sentry loader passes the same `react.init` through a typed alias.
- Extension archive: extracted the committed zip and a fresh `bun scripts/build-extension.mjs --skip-vite` at the same SHA. `manifest.json` and the four extension bundles (`dist/background.js`, `dist/content.js`, `dist/inpage.js`, `dist/popup.js`) are byte-identical. The web-app chunks differ only in content-hash file names and the SSR render timestamp in `app-boot/s3.js`; normalising hash names leaves no content difference. The committed archive additionally contains `create/`, `import/`, `legal/{terms,privacy}/`, `manifesto/` and seven `wallet/**` prerendered `index.html` files (12 in all) that a clean build does not emit (`vite.config.ts` has `prerender: { enabled: false }`). These are leftovers in the developer's `.output/public` from an earlier build; they are inert in the extension but mean the archive is not reproducible from this SHA.
- Migration 0006: grep of `REVOKE`/`GRANT` confirms eight functions are revoked from `PUBLIC, anon, authenticated` and granted to `service_role`; `card_cancel_waiting` and `card_in_flight` are not, and neither is `SECURITY DEFINER`.
- Not run here: any Postgres (the handoff's disposable-database table is the developer's own record and is not independently verified), Android build, phone, NFC tag, Telegram or Nectar call. No code was changed on any development branch; nothing was deployed.

## Findings

### HME-GATE-001 — Extension archive built from unclean output (Low)

`public/hme-wallet-extension.zip` at `ddc794d` is 50,836 bytes larger than the previous commit's and contains 12 prerendered HTML pages under `create/`, `import/`, `legal/`, `manifesto/` and `wallet/` that `bunx vite build` at this SHA does not produce. The extension scripts and every JavaScript chunk match a clean build, so the archive is functionally equivalent, but it is not reproducible from the SHA, and a reviewer cannot tell from the bytes alone that nothing else was carried over.

**Fix:** delete `.output` and `dist` before building the archive, or have `scripts/build-extension.mjs` copy only the asset directories it needs rather than the whole client output. Rebuild and commit the archive once.

### HME-GATE-002 — Zip fallback can append to a partial archive (Low)

The new fallback in `scripts/build-extension.mjs` runs `zip -qr` into the same path if `nix run nixpkgs#zip` throws. `zip` adds to an existing archive. If the `nix` attempt wrote a partial file before failing, the fallback produces an archive with a corrupt central directory or duplicated entries. The `rmSync` before the block does not cover this case.

**Fix:** `rmSync(zipOut, { force: true })` at the top of the `catch` before the fallback runs. Consider using the system `zip` first and `nix` only when it is absent; the `nix` path downloads the nixpkgs channel on first use and is slower in CI.

### HME-GATE-003 — Two 0006 helpers executable by PUBLIC (Low)

Migration `0006_card_lifecycle_fence.sql` revokes eight functions from `PUBLIC, anon, authenticated`, but not `card_cancel_waiting(uuid, text)` and `card_in_flight(uuid)`. Both are `SECURITY INVOKER`, so a caller needs its own rights on `nfc_card_payments`; the handoff reports `permission denied` for `anon` on a disposable database, and the production grants are expected to match. The omission is a consistency gap, not a privilege escalation, but it should be closed so that a future grant on the table cannot expose a bulk decline.

**Fix:** in the next migration, `REVOKE ALL ON FUNCTION public.card_cancel_waiting(uuid, text) FROM PUBLIC, anon, authenticated;` and the same for `card_in_flight(uuid)`, with `GRANT EXECUTE ... TO service_role`.

## Handoff accuracy

Every verifiable claim in the v4 handoff checks out: the lint gate failure and its cause, the list of files, the absence of changes to card, migration and NFC source, type check, test count, lint gate, web build, and the archive rebuild. The handoff's disposable-Postgres results are plausible and address the "no live Postgres" item left open by the v3 handoff, but they are the developer's own record. The handoff correctly says a signed APK on this SHA is still unbuilt.

One correction to how the handoff frames the request: it presents `ddc794d` as superseding v3 "for the review candidate" and asks for the whole candidate to be reviewed. That is right for the independent auditor. This report does not do that, for the reason in *Scope and independence*.

## Conditions

- Independent round 3 of the NFC responses and round 2 of the baseline responses at `ddc794d`, by the auditor who published rounds 1 and 2. Until then every open High and Medium in [`hme-wallet_1a7b52f.md`](hme-wallet_1a7b52f.md) and [`hme-wallet_79712e4.md`](hme-wallet_79712e4.md) remains open.
- HME-GATE-001..003 fixed in a later commit; none of them blocks the independent review.
- Staging migration run `0004 → 0005 → 0006` with the card service paused; signed APK through the now-passing gate; device and partner checks as listed in the v3 and v4 handoffs.
