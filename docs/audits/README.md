# HME Wallet audit index

Reports are immutable, commit-specific developer handoffs. This branch is for audit documentation only; do not merge it into application development.

| Change | Implementation SHA | Verdict | Outstanding conditions | Reports |
|---|---|---|---|---|
| NFC Tap to Pay cards in Settings (`feat/nfc-cards-settings`) | `ddc794d26b0d2aaaf698817c3bea325332abb412` | **Changes requested** | Round 3: 001, 003, 006, 008 and 013 (parser) closed at source level; 002, 004, 005, 007, 009–012 partial; new 014 and 016 High, 015 Medium, 017 High, 018 Low. Disable still leaves a live claim; fallback kill still proceeds on `sent`; device TSD adapter still zeros a missing Omni balance. Fix, stage DB/partner/phone/release checks. | [Round 1 — 845da97](hme-wallet_845da97.md) · [Round 2 — 1a7b52f](hme-wallet_1a7b52f.md) · [Round 3 — ddc794d](hme-wallet_ddc794d_r2.md) |
| Lint-gate follow-up on the NFC branch (`feat/nfc-cards-settings`) | `ddc794d26b0d2aaaf698817c3bea325332abb412` | **Accepted for scope** | Scope is the delta `69b9cee..ddc794d` only: lint gate fixed in code, not weakened; no card, migration or NFC source touched. Three Low (archive reproducibility, zip fallback, two un-revoked SQL helpers). Not an independent review of `08bb4fb`/`60aa12e`. Round 3 of the NFC candidate is the separate `ddc794d_r2` report. | [2026-12-27 — ddc794d](hme-wallet_ddc794d.md) |
| Baseline wallet security/reliability (`fix/baseline-audit`, inspected in the NFC tree at `ddc794d`) | `60aa12e9ab91465e7b0ccf312c214d046ecfb395` | **Changes requested** | Round 2: CORE-003 closed at source level; 001 critical and 002, 004–013 partial. New 014, 015 and 018 High; 016 and 017 Medium. `saveWallet` overwrite blocked; unlock can restore a session after lock; WIF sends still unbound to prevouts; EVM `"absent"` still auto-signs a new nonce. | [Round 1 — 79712e4](hme-wallet_79712e4.md) · [Round 2 — 60aa12e](hme-wallet_60aa12e.md) |

Handoff-only commit: `c2c706086a64fbc5bc52086adaeff35bcec8dcf3`. No approval for this implementation or a production release.

NFC round 2 handoff-only commit: `9abda722afddfe44e736bb02d84d6165936e9135`.

NFC round 3 handoff-only commit: `c3ad4b1fd993c0f4c3d08a91ff534541ea06c3cd`. The lint-gate follow-up review is scoped to its own delta. Independent round 3 of the NFC candidate and round 2 of the baseline remediation are Changes requested. Release is not approved.

Baseline round 2 handoff-only commit: `3aba15e1a73c7e5a197474846c6cff75bbcd07ef`.
