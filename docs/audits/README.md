# HME Wallet audit index

Reports are immutable, commit-specific developer handoffs. This branch is for audit documentation only; do not merge it into application development.

| Change | Implementation SHA | Verdict | Outstanding conditions | Reports |
|---|---|---|---|---|
| NFC Tap to Pay cards in Settings (`feat/nfc-cards-settings`) | `1a7b52f5461eddd02c3236ebeadef68f430d0e9b` | **Changes requested** | Round 2: 001 and 006 closed at source level; 002–005, 007–012 partial; new 013 high. 8 high/3 medium remain; fix, stage DB/partner/phone/release checks. Developer has since submitted `08bb4fb` (v3 handoff `69b9cee`) and `ddc794d` (v4 handoff `c3ad4b1`); independent round 3 at `ddc794d` is pending. | [Round 1 — 845da97](hme-wallet_845da97.md) · [Round 2 — 1a7b52f](hme-wallet_1a7b52f.md) |
| Lint-gate follow-up on the NFC branch (`feat/nfc-cards-settings`) | `ddc794d26b0d2aaaf698817c3bea325332abb412` | **Accepted for scope** | Scope is the delta `69b9cee..ddc794d` only: lint gate fixed in code, not weakened; no card, migration or NFC source touched. Three Low (archive reproducibility, zip fallback, two un-revoked SQL helpers). Not an independent review of `08bb4fb`/`60aa12e`: the reviewer authored those. | [2026-12-27 — ddc794d](hme-wallet_ddc794d.md) |
| Baseline wallet security/reliability (`main`) | `79712e4bab0ee6705237fb20d9f429616fc7e166` | **Changes requested** | HME-CORE-001 critical, 002–010 high, 011–013 medium. Four storage failures reproduced; fix fund preservation, signing/fee/retry controls and release gates, submit new SHA. Separate from NFC revision. Developer has since submitted `fix/baseline-audit` at `60aa12e` (handoff `3aba15e`); independent round 2 is pending. | [2026-12-27 — 79712e4](hme-wallet_79712e4.md) |

Handoff-only commit: `c2c706086a64fbc5bc52086adaeff35bcec8dcf3`. No approval for this implementation or a production release.

NFC round 2 handoff-only commit: `9abda722afddfe44e736bb02d84d6165936e9135`. The separate baseline audit remains open; release is not approved.

Lint-gate follow-up handoff-only commit: `c3ad4b1fd993c0f4c3d08a91ff534541ea06c3cd`. The follow-up review is scoped to its own delta and grants no approval for the NFC revision, the baseline remediation or a production release.
