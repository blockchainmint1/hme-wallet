# Vault TSD gather groups: wallet half (19 Dec 2026)

Built on the reviewer's decision of 19 Dec: the pre-split route. Switched off. Not published.

## What it does

Desktop, Cold Storage, Consolidate TSD. A second button, "Consolidate in groups", appears only when the
paired Vault's pairing code lists the capability `tsd-gather-batch`. No released Vault lists it, so no
member sees it today.

1. **Plan.** For every address holding TSD with a confirmed TXC coin, decide whether its own TXC pays its
   gather fee. If yes it needs no address #0 coin. If not it needs exactly one confirmed #0 coin.
2. **Split (only when needed).** If #0 has fewer suitable confirmed coins than holders that need one, the
   wallet builds one ordinary TXC payment from #0 to #0: N equal fee coins plus the remainder as one coin.
   Every output carries #0's own key derivation, so Vault shows no outside recipient. Signed and checked
   like any gather step, sent, then the member waits for one confirmation. Unconfirmed coins are never used;
   if #0 has anything still confirming, no second split is prepared.
3. **Groups.** Items are unchanged `buildTsdGatherPsbt` requests (holder coins first, then at most one #0
   coin). They are added in address order until the next one would pass Vault's 32,768 characters or 20
   items, or the fee limits. Request: `{format:"hm-tsd-gather-batch",v:1,coin:"TXC",fp,items}`.
4. **Reply.** `hm-tsd-signed-batch` must have exactly `format,v,requestHash,items`; `requestHash` must equal
   SHA-256 of the exact request text shown; one `{txid,tx}` per item in order; each `tx` (base64) goes through
   `verifyTsdGatherSigned` against its own unsigned request (every non-signature byte, genuine SIGHASH_ALL
   signatures); the wallet's own computed id must equal Vault's. Any failure refuses the whole group.
5. **Sending.** One after another, in order. Before each: inputs still unspent, TSD balance unchanged,
   session and pairing unchanged. Each goes through the shared TXC broadcast, which writes the journal
   record before submission. A definite refusal releases that payment's coins; an unclear result keeps them
   reserved and shows Check again. Sending stops at the first payment that does not go through; the rest
   are not sent and are prepared fresh.

## Limits in code

- Vault's: 20 items, 32,768 characters, 10 inputs per item, index 1 to 999.
- Fee: 0.02 TXC per payment, 0.4 TXC per group (reviewer's figures), on top of the existing rate cap.
- Fee coins are sized for twice the current fee rate, minimum 10,000 base units.
- A holder with more than 9 coins that also needs a fee coin, or any item too large for a group on its own,
  is left for the existing one-by-one flow and listed on screen.

## Group size, as measured in the tests

Fee coins cut from one 46-output split each carry that whole previous transaction, so a group built from
them fits fewer than 20 items (the test asserts it). Small previous transactions reach 20. The screen
shows the number of QR parts for each group before signing.

## Files

- `src/lib/vault-link/tsd-gather-batch.ts` (new), `tsd-gather-batch.test.ts` (new, 10 tests)
- `src/components/desktop/VaultTsdGatherGroups.tsx` (new)
- `src/components/desktop/VaultTsdGather.tsx` (renders the group option; one-by-one flow unchanged)
- `src/lib/vault-link/tsd-gather.ts` (three helpers exported, no logic change)
- `src/lib/vault-link/pairing.ts` (`tsd-gather-batch` added to the known capabilities)

## Checks

Type-check clean, 959 tests pass. **Not exercised in a browser**: it needs a paired Vault that advertises
the capability and real TXC, which is the joint two-holder test.

## Needed from HME Vault before the switch can turn on

1. Add `"tsd-gather-batch"` to `caps` in the pairing code (today: `["native-disperse","sweep-batch"]`).
2. Fee limits filled in: 0.02 TXC per payment, twenty times that per group, pending the reviewer's
   confirmation against real gathers.
3. A measured 20-payment request scan with its frame count in the handoff.
4. Confirm an all-own-outputs TXC payment (the split) passes the ordinary review with no warning that
   would confuse the owner.
