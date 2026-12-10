# Private-key import: adds a wallet, never replaces one

Date: 2026-12-10
Code commit: `be23a1bfba43ca2517a2988a9e21e5e5c90dc56a`
Previous delivery commit (already published): `f48771745424c397282aa9120a33311ad678047d`

## What changed

`/import-key` used to call `createKeyOnlyWallet(password, label)`, which encrypted and
**saved over whichever wallet slot was active**. A device that already held a wallet
showed a warning and then replaced it anyway — against the standing rule that an import
must never overwrite an existing wallet.

Now:

- `src/lib/txc/storage.ts`
  - `createKeyOnlyWallet` is gone. `buildKeyOnlyWallet(label)` only **builds** an
    `UnlockedWallet` (random 32-byte anchor, `mode: "keyonly"`) and writes nothing, so no
    factory can save into the active profile. This matches the Vault rule already in
    `src/lib/vault-link/AGENTS.md`.
  - `addKeyOnlyWalletAlongside(wallet, password)` is the only path for a device that
    already holds a wallet. It (1) refuses if no envelope is present, (2) calls
    `unlockWallet(password)` so the typed password must actually decrypt the existing
    envelope, and (3) only then calls `saveWalletToNewProfile`, which registers a new
    profile id, points the active profile at it, and writes the new envelope into that
    profile's own key. On a save failure it unregisters the profile and restores the
    previous active pointer. A wrong password therefore writes nothing at all.
- `src/routes/import-key.tsx`
  - Whether a wallet exists is read from live storage (`listWalletProfiles()`) both after
    hydration (for the UI) and again at submit time (for the decision), never from
    form-mount state.
  - Existing wallet: the page says the key will be added as a **new wallet next to it**,
    shows one password field ("Your wallet password") with no confirm field, and submits
    through `addKeyOnlyWalletAlongside`. The password is verified against the stored
    envelope, so the new wallet necessarily uses the same password as the rest of the
    device.
  - Clean device: unchanged behaviour — password + confirm, strength gate, saved through
    `saveManagedSeedWallet(wallet, false, false, password)`, which still refuses if an
    envelope appeared in the meantime.
  - The old destructive "There is already a wallet on this device. Continuing replaces
    it." block is deleted.

## Why the session is not used as the credential

The first cut of this change required an unlocked in-memory session (the
`managedSeedPassword` add path). Measured in the preview, that flag is not available on
this page in practice: the session cache keeps its AES key in memory only
(`src/lib/txc/session-cache.ts`), and the app hard-navigates after unlock, so
`/import-key` can be reached with a valid password but no session. Verifying the typed
password against the envelope is strictly stronger than trusting that flag and works in
every build (web, APK, extension).

## Tests and verification

- New `src/lib/txc/import-key-add.test.ts` (3 tests, real storage over a memory
  localStorage): a wrong password throws and leaves the first envelope's bytes and the
  profile count untouched; the right password adds a second profile with the first
  envelope's bytes unchanged and makes the new profile active; a clean device still
  stores the first key-only wallet under the typed password.
- Full suite: 895 tests, 98 files, all passing. Build clean.
- Live preview run (Playwright, fresh context): created a key-only wallet on a clean
  device, reloaded `/import-key`, confirmed add mode (notice + "Your wallet password",
  no confirm field, no "replaces it" wording), pasted a second key, submitted a wrong
  password (refused with "That password doesn't match the wallet already on this
  device.", one profile still, first envelope bytes identical), then the right password
  (two profiles, first envelope bytes identical, new profile owns its own
  `p:<id>:hme.wif.v1` store).

## Scope notes

- No key material is logged, returned or sent; the password is used only for PBKDF2
  key derivation and the `unlockWallet` check.
- The imported WIF is wrapped with the new wallet's own anchor root and stored in the new
  profile's scoped key, so it is not visible to the pre-existing wallet.
- Website only until the next APK and extension rebuild, per the usual release flow.
- Not published at the time of this note.
