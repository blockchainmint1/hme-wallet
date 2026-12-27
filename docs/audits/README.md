# HME Wallet audit index

Reports are immutable, commit-specific developer handoffs. This branch is for audit documentation only; do not merge it into application development.

| Change | Implementation SHA | Verdict | Outstanding conditions | Reports |
|---|---|---|---|---|
| NFC Tap to Pay cards in Settings (`feat/nfc-cards-settings`) | `1a7b52f5461eddd02c3236ebeadef68f430d0e9b` | **Changes requested** | Round 2: 001 and 006 closed at source level; 002–005, 007–012 partial; new 013 high. 8 high/3 medium remain; fix, stage DB/partner/phone/release checks. | [Round 1 — 845da97](hme-wallet_845da97.md) · [Round 2 — 1a7b52f](hme-wallet_1a7b52f.md) |
| Baseline wallet security/reliability (`main`) | `79712e4bab0ee6705237fb20d9f429616fc7e166` | **Changes requested** | HME-CORE-001 critical, 002–010 high, 011–013 medium. Four storage failures reproduced; fix fund preservation, signing/fee/retry controls and release gates, submit new SHA. Separate from NFC revision. | [2026-12-27 — 79712e4](hme-wallet_79712e4.md) |

Handoff-only commit: `c2c706086a64fbc5bc52086adaeff35bcec8dcf3`. No approval for this implementation or a production release.

NFC round 2 handoff-only commit: `9abda722afddfe44e736bb02d84d6165936e9135`. The separate baseline audit remains open; release is not approved.
