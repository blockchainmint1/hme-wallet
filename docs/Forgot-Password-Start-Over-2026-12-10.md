# Forgotten password: "Start over" (2026-12-10)

**Problem.** A member who forgets the password and tries to import gets "A wallet already exists" with no way forward.

**Change.**
- `eraseAllWalletsOnDevice()` (src/lib/txc/storage.ts) removes every wallet envelope: each registered profile via `deleteProfileWallet`, then any `p:<id>:txc.wallet.v1` envelope the profile list lost track of. Resets the active profile to default.
- `eraseAll()` in the wallet session also clears the session cache, persisted wallet traces, in-memory seed and fingerprint unlock.
- `StartOverDialog` (src/components/wallet/StartOverDialog.tsx): step 1 warns that every wallet shares one password and lists them by name; step 2 needs three ticks (seed phrases for every wallet, all wallets erased, no undo) and typing `ERASE ALL`.
- Offered on the unlock screen and next to the first-time "wallet already exists" error on Import and Create. Same code ships to web, APK and extension.

**Not changed.** No funds move; nothing is sent to any server. The extension popup's own "wallet already exists" message still points to the full wallet.

**Test.** src/lib/txc/erase-all.test.ts — two wallets plus profile data are all erased. Checked in preview end-to-end.
