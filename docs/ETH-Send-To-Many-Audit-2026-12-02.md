# ETH Send to many (desktop) — auditor note, 2026-12-02

New **ETH** tab on desktop Send to many (key-holding wallets; Vault wallets unchanged). Ethereum mainnet only.

- Uses the same pinned Disperse contract as USDC (runtime code hash checked before the run): `disperseEther(recipients, values)` with `value` = exact batch total. No approval step.
- New reviewed surface `desktop-eth-disperse-ether` in `src/lib/security/execution-policy.ts`; `assertDisperseEtherRequest` (src/lib/chains/usdc-bulk.ts) refuses any request whose `to`, `data`, `value` or `chainId` differs from the reviewed list.
- Same parser as USDC (18 decimals): EIP-55 checksum on mixed case, no duplicates, own address, Disperse or USDC contracts; ≤100 recipients, 50 per payment.
- Same lookalike list check (blocks until acknowledged), biometric confirm, record-before-broadcast step journal (`hme.eth-bulk.v1:<fingerprint>:eth`), Check again via receipt then pending-or-dropped verdict, stop on any failed/unconfirmed payment.
- Start is refused unless ETH covers the list total plus a conservative fee budget for every payment (50k + 35k gas per recipient, covering new-account creation × maxFeePerGas); gate only.
- Known limit: a recipient contract that rejects ETH reverts the whole batch (message says so).
- Tests: `src/lib/chains/usdc-bulk.test.ts` (18-decimal parse; exact value/chain/target enforcement).
- Suggested live test: two recipients, tiny amounts, one batch.
