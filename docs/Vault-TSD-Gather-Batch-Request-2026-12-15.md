# Request to HME Vault: sign a group of "Gather TSD to #0" payments in one scan

From: Honest Money wallet (mobile.honest.money) · 2026-12-15 · read against HME Vault commit 48a41e02

## Why
A member with TSD on 46 receive addresses must do 46 scan → sign → scan-back rounds today. TSD (Omni property 39) takes its sender from a payment's first input, so each holder needs its own payment; that can't change. What can change is signing: one scan carries a group, Vault shows the whole list, the member approves once, and one code comes back. Vault already does this for Ethereum (`sweep-batch`, ≤25 items); this asks for the TXC/TSD counterpart.

## Proposed request (wallet → Vault), inside the usual HMQR2 framing
```json
{ "format": "hm-tsd-gather-batch", "v": 1, "coin": "TXC", "fp": "<8-hex fingerprint>",
  "items": ["<PSBT base64>", "..."] }
```
- 1 to 10 items; whole text capped (suggest 64 KB) so the animated code stays scannable.
- Every item is exactly today's single gather payment and must pass every existing `parsePsbt`/`reviewPsbt` rule unchanged (fee-rate ceiling, SIGHASH_ALL, full previous transactions).
- Extra rules per item, refuse the whole group if any fails:
  1. Input 0 belongs to this seed's own TXC receive address #1 or higher (the holder); the other inputs are holder coins first, then only coins from own address #0.
  2. Outputs are exactly: OP_RETURN Omni Simple Send of property 39, then own address #0, then optional change to own #0. No other destination.
  3. No two items spend the same coin; no two items have the same holder.
- Whole-group fee ceiling: 5 × the single-payment ceiling (same rule as `sweep-batch`).

## Review screen
One list: "#N address → TSD amount → fee", with totals (TSD moved, TXC fee) and the sentence "All of these go to your own address #0." One approval and password signs every item.

## Reply (Vault → wallet)
```json
{ "format": "hm-tsd-signed-batch", "v": 1, "items": [{ "hex": "...", "txid": "..." }] }
```
Same order as the request. The wallet re-checks every signed item against its own unsigned copy (existing `verifySignedAgainstPsbt` + TSD checks) and broadcasts only if all pass, in order, stopping at the first failure.

## A limit we found while writing this (important)
Items in one group can't pay their fees from each other's change. TXC is a legacy coin: Vault needs each spent coin's full previous transaction, and an unsigned payment has a different transaction id than the signed one, so a chained item can't be checked. So address #0 needs one separate confirmed coin per item. The wallet will handle this by offering a one-signature "prepare fee coins" step first (splits #0's TXC into N small coins at #0), then the batches. Vault needs nothing extra for that step; it's an ordinary send to itself.

## Release order
Vault ships and confirms the format in writing → wallet turns its side on (built behind a switch, off until then) → auditor reviews both → small real test (2 addresses, then a group of 10).

## Questions for Vault
1. Is 10 per group and a 64 KB cap right for your scanner, or do you want a different number?
2. Should the reply carry the txid, or should the wallet compute it only?
3. Any objection to the exact field names above?
