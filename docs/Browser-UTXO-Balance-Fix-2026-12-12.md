# Browser BTC/LTC/DOGE balance fix — auditor handoff

## Status
Prepared for independent review; not published. Review the named commit on blockchainmint1/hme-wallet. No database, secret, account, wallet-envelope, signing or release changes.

## Confirmed cause
On mobile.honest.money an ordinary browser GET with no Origin or Referer returned 403 Forbidden, while the same public Bitcoin lookup with an allowed Origin returned the balance. The published document sets Referrer-Policy: no-referrer. BTC/LTC/DOGE account scans swallowed discovery and coin-read failures and could produce false empty balances.

## Accepted fix
- Keep Referrer-Policy: no-referrer exactly unchanged.
- The UTXO route now calls a testable caller helper. Accept exact Sec-Fetch-Site: same-origin; otherwise retain the previous Origin/Referer checks, including native shells and extensions. Browser scripts cannot forge Sec-Fetch-* headers; non-browser callers can, so this is browser-origin protection, not account authentication. Only public chain data and existing broadcast functionality are exposed.
- Path restrictions, chain list, upstreams, redirects, request size bounds, timeouts and broadcast handling remain unchanged.
- BTC/LTC/DOGE discovery (normal, deep and hinted), UTXO collection and legacy transaction-byte reads reject failed reads instead of skipping them. Save discovery hints only after complete balance/signing-data reads. React Query retains the previous successful snapshot when a refresh fails.
- Phone coin tiles show Unavailable with no successful snapshot, not zero. Activity considers both account and history failures and shows a retry error. The shared scans also cover desktop, APK and extension code; packaged copies need their next rebuild.

## Rate-limit clarification
The current UTXO route contains no per-IP rate limiter. The EVM route has a separate one, unchanged. This fix neither removes a limiter nor adds a new one. Do not describe the UTXO route as already rate-limited based on this change.

## Verification
- Full Vitest suite: 100 files, 933 tests passed.
- New regression coverage: exact same-origin metadata; missing/same-site/cross-site/invalid metadata refusal; old native/extension Origin and same-host Referer paths; all three coins' failed normal/deep/hinted discovery, failed UTXO/legacy transaction reads, last-known snapshot preservation, complete empty/funded scans.
- Chromium at localhost:8080, 1280x1800. Applied the source-defined no-referrer document policy because development does not install production security headers. Ordinary browser BTC/LTC/DOGE address lookups returned 200 with no Origin/Referer manually added. Missing and foreign evidence remained 403; foreign POST was refused before forwarding; path restrictions remained active; external navigation carried no referrer.
- Disposable seed wallet with refused coin reads: all three labels showed Unavailable; BTC activity showed the retry error. After the mocked service recovered, Refresh produced a genuinely empty account and history. No real funds or broadcasts used.
- Platform typecheck: build OK. Functional changed-file lint: no errors, four existing hook warnings in unrelated EVM history code. Unmodified formatting conventions elsewhere in edited files still trigger Prettier lint; no broad formatting rewrite was made.

## Remaining release acceptance
Independent auditor approval, then web publication and a fresh affected member balance/history check. APK/extension rebuilds and physical device checks remain separate. Neither a real affected wallet nor Safari/iPhone was exercised here.
