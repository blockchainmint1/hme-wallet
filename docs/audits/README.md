# HME Wallet audit index

Reports are immutable, commit-specific developer handoffs. This branch is for audit documentation only; do not merge it into application development.

| Change | Implementation SHA | Verdict | Outstanding conditions | Reports |
|---|---|---|---|---|
| NFC Tap to Pay cards in Settings (`feat/nfc-cards-settings`) | `845da97b8f0145ba14afcc772e55b643632e2f0f` | **Changes requested** | HME-NFC-001–009 high; 010–012 medium. Fix and submit new SHA, verify migration/legacy clients, signed builds, phone/real-tag and funded test-card flows. | [2026-12-27 — 845da97](hme-wallet_845da97.md) |
| Baseline wallet security/reliability (`main`) | `79712e4bab0ee6705237fb20d9f429616fc7e166` | **Changes requested** | HME-CORE-001 critical, 002–010 high, 011–013 medium. Four storage failures reproduced; fix fund preservation, signing/fee/retry controls and release gates, submit new SHA. Separate from NFC revision. | [2026-12-27 — 79712e4](hme-wallet_79712e4.md) |

Handoff-only commit: `c2c706086a64fbc5bc52086adaeff35bcec8dcf3`. No approval for this implementation or a production release.
