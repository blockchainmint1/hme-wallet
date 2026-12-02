# Desktop Send to many: USDC on Ethereum/Base (2026-12-02)

Scope: regular (key-holding) wallets on /desktop/bulk-send. Vault wallets unchanged. TXC/TSD flow unchanged (already supported).

- Service: Disperse.app at 0xD152f549545093347A162Dce210e7293f1452150 (same as EVM Wallet `src/lib/wallet/disperse.ts`), runtime code hash checked against the existing pinned hashes before sending.
- Calls allowed (src/lib/chains/usdc-bulk.ts, new reviewed surface `desktop-usdc-disperse-token` in execution-policy.ts):
  1. `approve(Disperse, exact total)` on canonical USDC only when allowance is short; waits for a successful receipt and re-reads the allowance.
  2. `disperseToken(USDC, recipients, values)` per batch of ≤50; value 0; calldata rebuilt and compared byte-exact in the `beforeSign` guard on every attempt.
- List rules: ≤100 recipients, distinct, >0, ≤6 decimals, not own address, not Disperse/USDC contracts; balance checked before sending.
- Stops at the first failed or unconfirmed payment; progress saved per wallet fingerprint/chain; "Check again" waits for receipts; new runs blocked while one is unconfirmed.
- Difference vs EVM Wallet: exact approval instead of unlimited.
- Tests: src/lib/chains/usdc-bulk.test.ts, execution-policy.test.ts.

## Follow-ups from the 2 Dec review (all five done)
1. Lookalike check: `useRecipientListSafety({family:"evm"})` over the parsed list; notice + acknowledgement blocks Send, as on the TXC page.
2. Record before broadcast: `sendEvmTransaction` gained an optional `onSigned(hash)` called after signing and before `sendRawTransaction`; the raw-tx store is also written before broadcast (applies to every EVM send; behaviour otherwise unchanged). The USDC page saves the step as "sent" with that hash, so a lost reply blocks re-runs. Check again: receipt → confirmed/failed; otherwise `checkPendingEvmTx` → "dropped" frees the run, "pending" keeps it blocked.
3. EIP-55: mixed-case addresses must pass the checksum; all-lowercase accepted.
4. Fee estimate shown; Send refused (UI and again at start) when ETH < approval (if needed) + first payment, using fixed gas budgets 70k approval, 60k + 40k/recipient per payment × live max fee.
5. Revert message names Circle's USDC blocklist as a possible cause.
Tests: usdc-bulk.test.ts (checksum, start-fee rule), evm-send.test.ts (hash recorded before broadcast, survives a lost reply). Full suite 94 files / 877 tests pass.
