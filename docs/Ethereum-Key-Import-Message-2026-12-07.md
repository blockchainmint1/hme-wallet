# Ethereum private-key import message — auditor note (2026-12-07)

## What changed

Pasting an Ethereum private key into Honest Money's private-key import used to fail
with "Not a valid WIF (bad base58check checksum)", which reads as if the user's key
were broken. The import path now recognises that shape and answers with a plain
explanation plus a pointer to the sibling app that handles Ethereum keys.

- `src/lib/wif/decode.ts`
  - `looksLikeEthereumKey(value)` — true for 63–64 hex characters, optionally
    `0x`-prefixed, whitespace tolerated. A WIF is base58 and 51–52 characters, so
    this shape can never be a real WIF; the check runs before base58 decoding.
  - `EVM_WALLET_URL` / `EVM_WALLET_LABEL` / `EVM_WALLET_HOST` — one place for the
    EVM Wallet address (`https://evm.honest.money`), used in copy and in the link.
  - Every refusal message was rewritten in plain words. No message still leaks
    internal jargon (`base58check`, "unexpected length", "compression flag").
- `src/components/wallet/management/PrivateKeyForm.tsx` (phone `/wallet/wif-add` and
  desktop `/desktop/private-key`) and `src/routes/import-key.tsx` (first-run
  `/import-key`) both render the message and, when the paste looks like an Ethereum
  key, an "Open EVM Wallet" link to `https://evm.honest.money`
  (`target="_blank"`, `rel="noreferrer"`). The card description now names the four
  supported coins and links to EVM Wallet for Ethereum.
- The old prefix hint ("Starts with K/L/5 for TXC · K/L/5 for ISK") was wrong —
  K/L/5 are Bitcoin prefixes. The new text names the coins instead; the base58
  failure message carries the real ranges (51–52 characters, starting V, 7, S, 6,
  T or Q).

## What did not change

- No new import capability. Ethereum / EVM private keys are still not importable
  here; the message only redirects. No key material is parsed, stored, logged or
  transmitted by the new check — it is a length/character-class test on the pasted
  string before any decoding.
- Decoding, address derivation, encryption at rest, the store, and signing are
  untouched. A valid TEXITcoin / IskanderCoin / Litecoin / Dogecoin WIF still
  decodes exactly as before (covered by test).
- The unsupported-coin refusal deliberately does **not** mention EVM Wallet: a
  valid WIF with an unknown version byte is a different coin, not an Ethereum key.

## Builds affected

Shared app code, so web, Android APK and the Chrome extension all pick this up on
their next build; no build-specific branch was added.

## Verification

- `src/lib/wif/decode.test.ts` (new, 6 tests): Ethereum key with and without `0x`,
  a key missing its leading zero byte, and padded whitespace all name EVM Wallet;
  a real TEXITcoin WIF still imports; a Bitcoin WIF is refused without an EVM
  Wallet mention; an unrecognisable paste mentions the supported coins and not
  `base58check`; short/odd hex is not mistaken for an Ethereum key.
- Live preview at `/import-key`: pasting a 64-hex Ethereum key shows the new
  sentence and one link whose href is `https://evm.honest.money`; pasting junk
  shows the plain-language message with no `base58` wording.
- `https://evm.honest.money` returns HTTP 200.
- Full suite and type-check: see the commit below.

## Commit

Code, tests and this note: `6a26b1eceeb0b2bc7d30141a814e31d9d9b45dea`
(`git show 6a26b1eceeb0b2bc7d30141a814e31d9d9b45dea`). Full suite green at that
commit: 96 files, 888 tests, no failures; type-check and build clean.
