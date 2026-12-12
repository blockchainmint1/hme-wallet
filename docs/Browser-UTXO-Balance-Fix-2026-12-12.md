# Browser BTC/LTC/DOGE balance fix — auditor handoff

## Status
Prepared for independent review; not published. Review the named commit on blockchainmint1/hme-wallet. No database, secret, account, wallet-envelope, signing or release changes. Initial accepted fix commit: 0643f5b891cfd4df15d39df5aface7a132a945aa; the follow-up commit adds cross-screen consistency checks.

## Confirmed cause
On mobile.honest.money an ordinary browser GET with no Origin or Referer returned 403 Forbidden, while the same public Bitcoin lookup with an allowed Origin returned the balance. The published document sets Referrer-Policy: no-referrer. BTC/LTC/DOGE account scans swallowed discovery and coin-read failures and could produce false empty balances.

## Accepted fix
- Keep Referrer-Policy: no-referrer exactly unchanged.
- The UTXO route now calls a testable caller helper. Accept exact Sec-Fetch-Site: same-origin; otherwise retain the previous Origin/Referer checks, including native shells and extensions. Browser scripts cannot forge Sec-Fetch-* headers; non-browser callers can, so this is browser-origin protection, not account authentication. Only public chain data and existing broadcast functionality are exposed.
- Path restrictions, chain list, upstreams, redirects, request size bounds, timeouts and broadcast handling remain unchanged.
- BTC/LTC/DOGE discovery (normal, deep and hinted), UTXO collection and legacy transaction-byte reads reject failed reads instead of skipping them. Save discovery hints only after complete balance/signing-data reads. React Query retains the previous successful snapshot when a refresh fails.
- Phone coin tiles, wallet-detail sheets, watch-only/key tiles and Send/Swap available-funds labels show Unavailable with no successful snapshot, not zero. Activity considers both account and history failures and shows a retry error. The shared scans also cover desktop, APK and extension code; packaged copies need their next rebuild.

## Rate-limit clarification
The current UTXO route contains no per-IP rate limiter. The EVM route has a separate one, unchanged. This fix neither removes a limiter nor adds a new one. Do not describe the UTXO route as already rate-limited based on this change.

## Verification
- Full Vitest suite: 101 files, 942 tests passed.
- New regression coverage: exact same-origin metadata; missing/same-site/cross-site/invalid metadata refusal; old native/extension Origin and same-host Referer paths; all three coins' failed normal/deep/hinted discovery, failed UTXO/legacy transaction reads, last-known snapshot preservation, complete empty/funded scans.
- Chromium at localhost:8080, 1280x1800. Applied the source-defined no-referrer document policy because development does not install production security headers. Ordinary browser BTC/LTC/DOGE address lookups returned 200 with no Origin/Referer manually added. Missing and foreign evidence remained 403; foreign POST was refused before forwarding; path restrictions remained active; external navigation carried no referrer.
- Disposable seed wallet with refused coin reads: all three labels showed Unavailable; BTC activity showed the retry error. After the mocked service recovered, Refresh produced a genuinely empty account and history. No real funds or broadcasts used.
- Platform typecheck: build OK. Functional changed-file lint: no errors, four existing hook warnings in unrelated EVM history code. Unmodified formatting conventions elsewhere in edited files still trigger Prettier lint; no broad formatting rewrite was made.

## Remaining release acceptance
Independent auditor approval, then web publication and a fresh affected member balance/history check. APK/extension rebuilds and physical device checks remain separate. Neither a real affected wallet nor Safari/iPhone was exercised here.

## Cross-screen rule and checked paths
Rule: “Couldn’t check my coins” must never mean “I have zero coins”; an incomplete refresh must keep the last successful answer and show the read failure.
- Phone home / activity / wallet details: shared BTC/LTC/DOGE scans reject incomplete reads; missing home/detail balances no longer format zero; account and history failures reach the retry message.
- Desktop Portfolio / currency / charts: read DesktopData, CurrencyPage and ColdStoragePreview. Missing balances remain null/Unavailable and chart observations pause without a value. Regular wallets use the fixed shared scans.
- Send BTC/LTC/DOGE: read all three shared screens; they use the fixed scans and now label missing funds unavailable, not zero. Signing and fee rules unchanged.
- Receive BTC/LTC/DOGE: read all three shared screens; they use the fixed scans and derive addresses belonging to the member, not displayed balances. No receive derivation changes.
- LTC/DOGE Swap: read UtxoSwap and its configuration; shared scans propagate errors; missing available-funds labels corrected. Existing explicit failed-funds warning remains.
- Watch-only and imported-key phone tiles: read their chain adapters and home displays. Direct reads already throw; missing-stat fallback labels/fiat totals corrected. Desktop watch preview already labels missing/failed reads unavailable.
- Vault home / desktop: read scan.ts and snapshot.ts. Low-level scans retain complete:false on failures; BTC/LTC/DOGE display snapshots now reject incomplete/missing paired branches rather than converting them into totals. Nine new tests pin complete-empty versus failed/missing results.
- Vault THORChain / Cold Storage: read existing sumVaultUtxos and previewVaultBalance checks; they already reject incomplete scans. No spending changes.
- APK/extension: shared source, no independent balance implementation changed; physical packages not rebuilt/tested here.
- No background job, database function or settled payment record was modified; this correction is in on-demand browser/server lookups and their display consumers.
Browser coverage additionally verifies the Send BTC unavailable label. Other listed paths were code-read and covered by shared logic tests, not individually exercised in a browser.
