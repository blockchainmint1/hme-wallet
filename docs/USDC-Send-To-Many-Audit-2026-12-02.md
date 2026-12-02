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
