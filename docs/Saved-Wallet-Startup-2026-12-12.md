# Saved-wallet startup check — auditor handoff

**Code commit:** `7a7ab269634ee215f022c92404c2d34a04a52d85` (reviewed commit `c77adf8b888d053f73889ee6ceeb788310151f6d` plus the requested follow-up)  
**Date:** 2026-12-12  
**Publication:** Approved for publication; requested with this handoff.

## Member-facing problem

The home page initially assumed that no wallet existed. Its saved-wallet lookup ran only after the first render, so a member with an existing wallet briefly saw **Import seed phrase** and **Create new wallet**, then the page switched to **Unlock your wallet**. A storage failure could also be mistaken for an empty device.

This was reproduced in Chromium with a saved wallet and delayed JavaScript: the fresh-setup choices were visible before hydration, then changed to the password screen.

## Fix

- `src/routes/index.tsx` starts in an explicit **checking** state. Its server-rendered and first client-rendered UI says “Checking for your wallet…” and contains no create/import choices.
- Setup choices appear only after the saved-wallet check returns **empty**.
- A found wallet goes directly from **checking** to the normal password screen.
- `readWalletStartupState()` in `src/lib/txc/storage.ts` distinguishes **empty**, **present**, and **unreadable**. A malformed saved-wallet record is not treated as an empty device. Storage access errors propagate to the home-page guard rather than becoming permission to set up.
- Unreadable storage shows a retry warning with no setup choices. If another part of the application rejects completely blocked browser storage first, the existing root error screen likewise offers retry and no setup choices.
- Auxiliary install/extension content is held back until the wallet check resolves.
- No wallet creation, import, deletion, encryption, profile, or session rules changed.

The change is in shared source used by the website, Android WebView, and browser extension. APK and extension binaries have not been rebuilt.

## Follow-up requested in review (included)

The startup check originally looked only at the active wallet's slot. If the active-wallet pointer ever named a removed wallet while another wallet still existed, the page would have offered setup. `readWalletStartupState()` now reports **present** when **any** registered profile holds an envelope: it checks the active slot first, then every other registered profile, and reports **unreadable** if a non-active profile's record exists but cannot be read. A genuinely empty device — an empty registry, or a registry whose profiles all have no envelope — still reports **empty**.

## Verification

- `src/lib/txc/startup-state.test.ts`: seven tests cover a genuinely empty device, an existing wallet, a malformed saved-wallet record, blocked storage access, a stale active pointer with a wallet in another profile, a registry of empty profiles, and a damaged envelope in a non-active profile.
- Full suite: **102 files / 949 tests passed**.
- Type-check passed; latest preview build is OK.
- Delayed-hydration Chromium checks:
  - saved wallet: checking screen, then password screen; setup never rendered;
  - clean device: checking screen, then normal setup choices;
  - malformed saved-wallet record: retry warning, no setup choices;
  - blocked storage: retry/error screen, no setup choices;
  - real encrypted disposable wallet: no setup flash, password unlock succeeded and reached `/wallet`.

## Remaining release steps

1. ~~Independent auditor review of commit `c77adf8b888d053f73889ee6ceeb788310151f6d`.~~ Approved, with the follow-up above included in `7a7ab269634ee215f022c92404c2d34a04a52d85`.
2. Publish the website after approval and ask affected members to reload.
3. Rebuild the Android APK and browser extension from the approved source; physical-device and installed-extension checks remain separate.
