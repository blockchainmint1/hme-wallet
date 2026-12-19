# Roadmap

## Vault TSD gather groups (Dec 19)
- [x] Wallet half built on the pre-split route, switched off behind the "tsd-gather-batch" pairing capability (10 new tests, 959 suite).
- [x] Auditor reviewed Vault e7b0b949 directly from its public repository and reported the signer sound and both formats matching; wallet aabd20b6 previously reviewed.
- [x] Verified Vault 09e8cd82 enforces 0.02 TXC/payment and 0.4 TXC/group, with pinned boundary tests. Its 1.0.7 APK is built; public distribution still waits on installed Pixel checks.
- [ ] Measure a realistic grouped scan and frame count; phone-check the ordinary #0-to-#0 fee-split review with many own outputs. Waits on Vault/device checks.
- [x] Bobby authorized activation: Wallet recognizes Vault's "tsd-gather" capability in shared pairing and grouped UI; request/reply formats and all payment checks unchanged. Re-scan the same updated Vault pairing directly in Consolidate TSD to add the capability without replacing a wallet.
- [x] Answered Bobby's testing blocker: enabled in preview, with an existing-pairing update on Consolidate TSD. Browser verified same-Vault capability update and different-Vault refusal without submitting a payment; 960 tests pass.
- [ ] Publish Wallet activation and rebuild APK/extension only after independent activation review and the joint two-holder test. No publication or packaged release this turn.
- [ ] Fresh confirmed funding/fee-coin check, joint two-holder test, then the 46-address run. Waits on Bobby and the preceding release/device checks.

## Saved-wallet startup check (Dec 12)
- [x] Reproduced the first-load fresh-setup flash with a saved wallet: the home page initially assumed no wallet, then corrected itself after hydration.
- [x] Create/import now wait for a proven empty device; unreadable/damaged storage offers retry instead. Four regression tests plus delayed-hydration browser checks cover saved, empty, damaged and blocked storage, and a real encrypted disposable wallet still unlocks. 946 tests pass.
- [x] Auditor approved `c77adf8b` and asked for one follow-up: the startup check now treats the device as holding a wallet when ANY registered profile has an envelope, not just the active slot. Seven tests, 949 in the suite; browser checks re-run and pass.
- [x] Independent auditor approval, then publication; APK/extension rebuilds follow the same shared source.
- [x] Published to mobile.honest.money and verified in the served build: a stale wallet pointer with a wallet in another profile goes to the password screen, an empty device still offers setup.
- [ ] Rebuild the Android APK and browser extension from this source; affected members reload and report.

## Browser BTC/LTC/DOGE balance refusals (Dec 12)
- [x] Auditor revision: accept exact Sec-Fetch-Site: same-origin; retain no-referrer and existing native/extension Origin checks. No limiter removed (UTXO route has none; EVM limiter remains untouched).
- [x] Reject incomplete coin scans; missing phone balances show Unavailable, and account/history failures show a retry message.
- [x] Cross-screen follow-up: wallet details, watch-only/key views, Send/Swap labels and independent Vault snapshot completeness; 942 tests pass, browser Send BTC and no-referrer lookup checks pass; auditor handoff updated.
- [x] Initial accepted fix: 933 tests pass; browser no-referrer BTC/LTC/DOGE reads return 200, foreign callers remain 403, incomplete balances show Unavailable, and Refresh recovers. Auditor handoff committed.
- [ ] Independent auditor approval, then publication; APK/extension rebuilds and affected member check follow.

## Android release 0.1.202612100158 (Dec 10)
- [x] Download and unpack GitHub run 48451882507 / artifact 16357561680; archive and APK checksums match. Source af90d55ce913269e1cb7b53fc04136ff826d9d8c; valid unchanged signing identity, unchanged package/permissions, increasing version code, not debuggable.
- [x] Verify the full-device erase, five-tap warning, add-not-replace private-key import and 10-minute TSD order margin inside the APK. Pin and register as the required Android update; live feed and download verified byte-identical at 02:04 UTC.
- [ ] Physical Android installation and real-wallet checks — waits on Bobby's device and unlocked wallet.

## TSD order window, start-over wipe, private-key import (Dec 8–10)
- [x] TSD order window: 10-minute margin per TSD Bridge's written reply; constant comment, refusal wording, tests (9 vs 11 minutes) and cash-out AGENTS.md all state the rule in force. Live at 707fe070.
- [x] Start over: bold red five-tap link, then the erase. The wipe now removes every stored key except theme, phone view and the stale-build banner, so an unprefixed first wallet's Vault pairing can no longer reach the next Cold Storage wallet. 892 tests; f4877174.
- [x] Private-key import adds a new wallet beside the existing one instead of replacing it; a wrong password writes nothing. 895 tests; be23a1bf plus auditor note 25e7784b.
- [x] Published and verified live at 25e7784b: served code carries the erase sweep with its three kept settings, the "ERASE ALL" dialog, and the "Add key-only wallet" wording. Deep security scan finished with no critical findings, only the two known warnings.
- [x] Android rebuilt and distributed as required update 0.1.202612100158 with the Dec 8–10 fixes.
- [ ] Browser extension rebuild with the Dec 8–10 fixes — remains separate from this APK distribution.
- [ ] Real-wallet checks: one small USDC → TSD buy under the 10-minute margin, a fresh TSD code scan, and a tiny Vault gather plus two-batch Send to many — waits on Bobby's unlocked wallet.

## Android release 0.1.202612060115 (Dec 6)
- [x] Download GitHub artifact 15962449149 from run 47592072791; verify archive/APK checksums, source f373d0ec, unchanged signing certificate/package/permissions, increasing version code, and bundled TSD two-key fix.
- [x] Register pinned CID QmRxddpndBXGWQuKGLg6VJHgDxFr1omNr2doKe7Xex25fS as the required Android update; live feed and installable download verified byte-identical on Dec 6 at 01:22 UTC. Source f373d0ec; extension rebuild and real TSD account scan remain separate pending work.

## TSD link test fix and publication (Dec 6)
- [x] Update the cash-out test derivation fixture to include TXC and EVM watch-only account keys.
- [x] Full suite: 95 files / 882 tests pass; Seeds access-only settings verified through the wallet's signed registry lookup; basic security checks passed; publication requested for mobile.honest.money.
- [ ] Scan a fresh TSD code against a real unlocked wallet — waits on Bobby's fresh code and wallet access.

## Seeds "move the link to this account" override (Dec 2)
- [x] Wallet side: red box on Seeds' "linked to another account" refusal, tick + password, signed move request; relay allows it; tests pass. Seeds handoff: docs/Seeds-Move-Link-Handoff-2026-12-02.md.
- [ ] Seeds builds its side and answers the leftover-balance question — waits on Seeds.
- [ ] Auditor review, then publish web/APK/extension — waits on Seeds/auditor/Bobby.

## NectarPay TSD deep-rescan recovery (Dec 2)
- [x] Stop failed TXC address/UTXO lookups and Omni RPC errors from being reported as empty balances; bound request concurrency, show TSD in the rescan result, and cover every token-total/per-address path with regression tests. 864 tests pass; disposable phone-view browser checks verify failed and complete scans.
- [ ] Real unlocked NectarPay-linked wallet rescan finds the expected TSD — waits on Bobby.
- [ ] Auditor review before publish and APK/extension rebuilds — waits on auditor/Bobby.

## Approved Vault audit fixes (Nov 28)
- [x] Read sibling TXC sends, consolidation/migration, WIF, Seeds, automatic top-up, cash-out and card/Telegram paths; shared transport/journal protects browser TXC sends, card uncertainty retains its existing reservation. Settled records/settings/permissions untouched.
- [x] Persist uncertain bulk sends before broadcast, reserve inputs, verify local txid, and block retries across reloads until exact lookup succeeds.
- [x] Use shared TXC fee rules for Vault bulk sending/gathering, single Vault sends, WIF sends and Seeds TXC sweeps.
- [x] Queue only holders with confirmed TXC; visibly list skipped holders.
- [x] Show minimum HME Vault 1.0.5 requirement.
- [x] Changed backend URLs return identical latest public release rows to the configured backend; server/browser values match. Managed environment untouched; historical intent cannot be proven.
- [x] 852 regression tests pass; type-check and changed-file lint clean; disposable unlocked Vault signs genuine test transactions through QR callbacks, lost response/reload blocks retry, exact readback + Omni validity settles without a second POST.
- [x] Auditor rejection follow-ups signed off at c8eac06; required two-minute minimum age added to every Check again/card release path, including legacy-record waits.
- [ ] Tiny real Vault device test (one gather and one two-batch Send to many), then APK and extension rebuilds — waits on Bobby.

## Vault round-up extended address search (Nov 28)
- [x] Add Check another 20 below the list, retain earlier results and the expanded range on refresh; 30 tests pass, unlocked synthetic Vault browser check finds Ethereum #67 and safely retries a failed page without signing/broadcast.
- [ ] Auditor review before publishing — waits on auditor/Bobby.

## Vault Send to many consolidation (Nov 28)
- [x] Add Consolidate all with sequential Vault signings, progress, stopping on failure, and no reuse of spent fee coins; 160 Vault tests pass and synthetic funded browser flows verify completion, stopping and failed next preparation; auditor handoff prepared.
- [x] Add Consolidate TSD beside the available balance, using the existing Vault QR gather flow; preserve the recipient list and refresh balance on return.
- [x] Verified in an unlocked disposable paired Vault: button opens gather view, Back preserves CSV, no page errors; 7 Vault gather/bulk tests pass, preview build clean.
- [ ] Auditor review and tiny real Vault consolidation before release — waits on auditor/Bobby.

## Seeds re-link error (Nov 18 evening)
- [x] "hasn't approved Seeds" was a slow honest.money answer (timed out 20:32 BA), not the existing link; wallet now retries and says "couldn't reach honest.money" (5 tests, 726 total, browser-checked phone + desktop)
- [ ] Publish the fix (web + extension; next phone build for the message) — waits on Bobby / auditor

## Seeds coin list + Monero (Nov 18)
- [x] Wallet already reads Seeds' coin list right before linking; hands over every listed coin it can make keys for, skips the rest
- [x] Checked Bobby's 17-chain list: all covered except Maya (uses the same key as RUNE, no change needed)
- [x] Monero (XMR) keys added (Trezor method, independent reference values); 38 link tests pass
- [x] Bobby's rule: no automatic/generic chains; each chain is built and tested on purpose here before its keys go to Seeds (generic option dropped)
- [x] Seeds' reply: Monero fixed to Trezor's exact method (Trezor + Seeds test addresses), exact `format` check, relink updates one link (691 tests, browser-checked)
- [x] Seeds lists all 11 with formats and confirmed Cardano + Monero (built in their preview)
- [x] Seeds built "Add new coins", never-drop-a-coin and different-pocket refusal (in their preview); live Seeds sends `format` for all 11
- [x] Seeds reminder: revoking an older record can't retire the live pocket — covered by test (one record per site + pocket)
- [x] Bobby chose to publish the wallet ahead of Seeds withdraw-all (Nov 18): web published, extension 0.5.4 rebuilt with Monero handoff
- [x] Phone app 0.1.202611182136 released to everyone (required update) with the Monero handoff
- [ ] Joint test with Seeds once the wallet update is live: 5 → 16 coins on 1106, old-build re-link refused
- [ ] Auditor review of the Monero addition, then publish + extension + APK (waits on auditor)

## Full swap history on desktop Swap (Nov 15)
- [x] One "Swap history" list under the Swap page: THORChain, SideShift/FixedFloat, TSD buys, TSD cash-outs (670 tests pass, browser-checked with sample records)
- [x] TSD cash-outs now saved per wallet after sending (web, APK, extension share the Send screen)
- [x] Bobby's 40,000 test was USDC → TSD: already saved; live site only showed it inside the Buy TSD panel. New list shows it; amounts now comma-grouped
- [x] Auditor review (Nov 15 night): no cash-out ran (it was a buy); one-time fix live since Nov 12; disclosed list already live in the 21:46 build
- [x] Cash-outs saved as "sending" before broadcast, "sent" after; failed broadcast leaves "Not confirmed — check the explorer" row (4 new tests, 674 total)
- [x] Full source export + reply for auditor; draft note asking TSD Bridge for a key-scoped list-orders endpoint
- [x] Auditor sign-off (Nov 15 night); already live via owner publish 22:24 UTC (build 1794780623429 = 209cf7d); extension 0.5.3 published (build 1794782149589 = ad8fb99)
- [ ] Bobby sends TSD Bridge the list-orders request + the 40,000 purchase order id (waits on Bobby)
- [ ] Next APK build so the phone carries the merged history + "sending" records (Bobby runs GitHub Actions)

## Post-sign-off follow-ups (Nov 15 night)
- [x] Cash-out key conflict case: legacy key deleted + one-time notice, 3 tests (677 pass) — awaiting auditor review, not published
- [x] Branch-book design note (seed-keyed ledger + claim-time chain check) — awaiting auditor + Bobby's privacy choice
- [x] .env rename: skipped (platform-owned file); allowlist test added instead (src/lib/env-allowlist.test.ts)

## TSD Bridge routes on desktop Swap (Nov 15)
- [x] Buy TSD with USDC/USDT/PYUSD on Ethereum and USDC/USDT on Base (TSD Bridge mint orders), verified + re-polled + exact-transfer guard; 27 tests; 646 total pass
- [x] Sell TSD → USDC on Ethereum from the Swap page hands off to the audited Send cash-out
- [x] Auditor review received; applied: pinned contracts + refuse-on-mismatch, local record at Review, reuse/abandon, refuse reused deposit address, receipt wait, gas check, custody line, execution-policy entry (663 tests)
- [x] Bobby kept paste-any-T… recipient (warning + required tick) instead of auditor's own-only rule
- [x] Written request to TSD Bridge: confirm 5 contracts, publish depositTokenContracts, echo fields on orders, late-deposit policy
- [x] Auditor code review (Nov 15 pm): runtime gate on writtenConfirmation, server reads inbox itself, exact string amount, unconditional chain id, full-source export
- [x] TSD Bridge written contract confirmation (+ late-deposit sentence) filled in; mint margin 2h; mintFeeBps only (reply 2026-11-15)
- [x] Auditor sign-off on the confirmation diff (Nov 15 evening); live feed matches all five pins
- [x] Fresh security scan clean; 666 tests pass; extension rebuilt 0.5.2; publish requested
- [ ] New APK build (Bobby runs GitHub Actions → Android APK, then send the zip)
- [ ] 10 USDC on Base → wallet's own TSD address; send order id to TSD Bridge (Bobby, after publish)
- [ ] Leftovers: see "Post-sign-off follow-ups" below

## Per-site Trading branches from honest.money (Nov 14)
- [x] Wallet reads delegate_modes/delegate_branches; per-wallet branch book; 619 tests pass
- [x] honest.money reserves HME Chat branch 1108 (access only); spare branch suggested
- [x] Website already live with per-site branches; APK 0.1.202611142323 released to everyone as required update (Nov 15)
- [ ] Auditor review of per-site branch note (Bobby shipped ahead of it)
- [x] Rebuild Chrome extension with per-site branches (0.5.2, Nov 15)

## USDC THORChain send error (Oct 28)
- [x] Wait for successful approval confirmations and verify exact allowance before preparing the deposit; 72 targeted tests pass, build OK, auditor note delivered
- [x] Approve first, then refresh quote before deposit; deposit confirmation shown honestly (76 swap checks pass)
- [ ] Auditor review of export, publish, ~20 USDC test (exercises reset), then 10,000 USDC

## Vault THORChain signing preparation (Oct 28)
- [x] Compare HME Vault commit 5b3dde71: THORChain memos and EVM approvals/deposits explicitly unsupported
- [x] Wire paired-address desktop quotes, unsigned UTXO requests and proposed EVM review protocol; signed-result verification; no broadcast
- [x] 486 regression tests, build OK, browser live quote + mocked-RPC unsigned QR preparation, zero broadcasts; auditor handoff prepared
- [ ] Independent coordinated Vault review and tiny funded device tests before enabling broadcast

## Done: Full THORChain integration on desktop swap page (Oct 28)
- [x] Route catalog: 11 assets / 110 routes (BTC, DOGE, LTC, ETH, Base ETH, BNB, USDC/USDT on ETH/Base/BSC); TXC excluded (no THORChain pool), XRP excluded (no XRP support in wallet)
- [x] Desktop swap page rebuilt: source/destination pickers, auto-filled payout address, live quotes, min receive, fees, ETA, recent-swap tracking
- [x] Sending: UTXO via audited builders + OP_RETURN memo; EVM via quote-rebuilt calldata with beforeSign guard; exact-amount ERC-20 approvals; LI.FI gate untouched; Vault swaps stay blocked
- [x] 477 tests, typecheck, build, browser verification (live USDC→BTC and BTC→USDC quotes, zero broadcasts)
- [ ] Auditor review of Honest-Money-THORChain-Catalog-Audit.zip, then tiny funded device test per source kind, then publish

## Publish + build (Nov 12)
- [x] Full suite 588 tests pass (vitest), build clean
- [x] Fresh security scan: no critical findings, one info (app_releases readable — intentional key-free release feed)
- [x] Publish requested and confirmed live at https://mobile.honest.money (site 200; extension zip now 0.5.1 with cash-out code)
- [x] Chrome extension rebuilt 0.5.1 from current source, verified served from the live site
- [x] APK release 0.1.202611122035 built, verified (same signing key, no new permissions) and released to everyone as a required update (Nov 12)
- [ ] Auditor sign-off on cash-out v2 note (saved-address pre-send re-check), the 3 confirm points, and the two leftover decisions
- [ ] After publish: rotate the TSD Swap cash-out key and put it on the one wallet that should have it
- [ ] Tell TSD Bridge the wallet fix is live so they watch the first small cash-out to a non-saved address
- [ ] One small real cash-out to a non-saved address (Bobby, after the new APK/extension)
- [ ] Publish pending desktop changes (chart, holdings sort, Vault QR size, TSD receive/signing, swap provider fixes) after audit sign-off
- [ ] Physical device tests: Vault QR signing, TSD send, NFC card payment
- [ ] Android backup protection, old APK rotation, extension rebuild

- [ ] Desktop Send to many: tiny real TXC + TSD test, auditor review, publish

## Stale code incidents (Nov 8)
- [x] Publish proxy rescue for old clients' long GET broadcasts; live probes reach node at 16k/27.5k/40k hex
- [x] Stale-tab "new version available" bar (web only), 5 tests, browser checked
- [x] Rebuild extension zip 0.5.0 from current source
- [x] Auditor OK, then publish banner + extension zip (published Nov 12; extension rebuilt as 0.5.1)
- [ ] Retry 31,000 DOGE send from a fresh desktop tab (consider splitting into 2–3 sends)

## Per-wallet TSD cash-out key (Nov 11)
- [x] Confirm cause: cash-out key stored per install; all other ecosystem links per wallet
- [x] Auditor plan: /mnt/documents/Honest-Money-Per-Wallet-TSD-Cashout-Key-Plan-2026-11-11.md
- [x] Auditor answers received; implemented per-wallet key, fingerprints, one-time migration, unlink dialog, submission binding, first-wallet removal; 20 tests, preview checked
- [x] Inventory of first-wallet leftovers + implementation note for auditor
- [ ] Auditor sign-off on 3 confirm points, then publish; rebuild APK/extension; Bobby rotates key at TSD Swap
- [ ] Decide: clear other first-wallet leftovers, swap-history order tokens, keep pocket counters across wallet removal

## TSD one-time cash-out address (Nov 11, TSD Bridge handoff v1+v2)
- [x] Different payout address → one-time order (`/cashout/orders`), send to its own deposit address; never change saved address to redirect one cash-out
- [x] Separate "change my saved address" action; show "Check your email to confirm…" on pending_confirmation
- [x] Confirm screen shows bridge's payoutAddress + payoutAmount and says "this cash-out only" vs saved; source "HME Wallet"
- [x] Check bridge developer page (tsd.honest.money/api); tests; auditor note + note for the bridge team
- [x] Auditor + bridge answers (Nov 11): refund = address the TSD leaves from; 1-hour margin (bridge ≥1h, auditor ≥30m); re-poll order before signing; refuse wallet-owned deposit, exact decimal amounts, mismatched account inbox; skip deposit notice for one-time orders; saved-address re-check before signing
- [x] Bridge: one-time orders for every cash-out not needed — saved-address path stays
- [ ] Auditor reads v2 note + source export, runs tests (waits on auditor); a real small one-time cash-out to a non-saved address (waits on Bobby, after publish)
- [x] Publish + APK/extension rebuild after audit; tell bridge team when live (published Nov 12; APK rebuild runs in GitHub Actions)

## Seeds extra coin keys (Nov 17)
- [x] Trading-branch spend keys for DOGE, BCH, DASH, TRX, SOL, ZEC, XRP, ATOM, RUNE, ADA in access links (687 tests, browser-checked with mocked Seeds)
- [x] Auditor note: Honest-Money-Seeds-Extra-Coin-Keys-Audit-2026-11-17.md
- [ ] Auditor review, then publish + extension rebuild + next APK (waits on auditor/Bobby)
- [ ] Seeds lists + accepts DASH, ATOM, RUNE, ADA; confirms Cardano Icarus method (waits on Seeds)
- [x] Auditor opinion (Nov 18): Bobby declined wallet-side balances/key export/sweep/registry coin list; Seeds covers the exit. Reply: Honest-Money-Seeds-Extra-Coins-Reply-2026-11-18.md
- [ ] Seeds builds withdraw-all, balances and per-coin notes (waits on Seeds)
- [ ] Auditor accepts on that basis + reviews derivations from the export before publish (waits on auditor)
- [x] Seeds code review 18 Nov: wallet refuses updates that drop a coin; revoke uses an in-app dialog with a required tick when extra coins are shared
- [x] Auditor sign-off on the wallet side (18 Nov, relay-shapes sign-off): relay fix + every relay shape tested end-to-end; wallet approved on export hme-wallet-export-2026-11-18d
- [x] Checked Seeds' own code (their commit 65bbdc0a): refuses a different pocket while a link is active, refuses a link that drops a coin, submit accepts all 16 coins, Cardano = CIP-1852 Icarus and Monero = Trezor method written in their docs + tests, balances readable for 10 of 11 extra coins
- [x] Checked Seeds' live site build: all 16 coin definitions published, deposit screen carries the "HME Wallet can't hold this coin" notes, "Add new coins" button present
- [ ] Seeds still owes: a withdraw-all / send-out button per extra coin (live withdraw page only sends PulseChain out for the member), and Monero balances (needs a view-key scan server)
- [ ] Publish wallet after Seeds-side conditions are live and auditor checks Seeds (waits on Seeds + auditor); then rebuild extension and APK
- [x] Address-poisoning protection (member feedback): send-screen lookalike stop + recent-payment note on every send screen incl. Send to many and imported keys; red flagged rows phone+desktop; token lookalike rule (trusted = signed sends); explorer handoffs (TXC Tokens, TXC mempool)
- [ ] Auditor review, then publish + extension + APK (waits on auditor/Bobby); test against the member's watch-only payout wallet (waits on member's address)
- [ ] TXC Tokens + TXC mempool build their handoffs (open those projects)
- [ ] Seeds Pocket view for desktop Cold Storage (Vault) wallets — Bobby: not needed for now (19 Nov). Regular-wallet desktop Seeds Pocket page stays (commit 257cfdf), unpublished
- [x] Desktop finds a Seeds pocket linked on another device (activity on registry-reserved branch 1106) and shows Seeds Pocket view + Move back; Revoke needs relinking from desktop — unpublished
- [x] Seeds Pocket (desktop): show address #0, balance and explorer link for Seeds' extra coins (view only; no keys, no sending) — Bobby 19 Nov
- [x] Re-link a revoked Trading pocket on the same branch (same site only, Give access only) — Bobby 21 Nov; unpublished, needs new APK after publish
- [x] Desktop Seeds Pocket: "Move TSD back" button (TSD + the TXC paying its fee go to main #0) — Bobby 21 Nov; unpublished
- [x] Extra-passphrase safeguards: no autofill, confirm-or-clear on import/add-seed, backup page shows it — Bobby 21 Nov (Cory's different address); unpublished
- [x] Auditor bundle for 19–21 Nov changes approved; published web, extension 0.5.6, APK 0.1.202611232135
- [x] TXC fee follows live network rate (1 sat/vB today), 10 only when the estimate is unavailable — Bobby 23 Nov; unpublished
- [x] Auditor review 23 Nov: all six approved. Done: fee cap on pocket Move back, 20/min limit on extra-coin balance lookup, full export hme-wallet-export-2026-11-23 (commit 5ece8b8, incl. fee change)
- [x] Auditor ran the 23 Nov export (766 pass) and approved the fee change
- [ ] After publish: small real "Move TSD back" test (Bobby); real-phone password-manager tests for passphrase field (Bobby/Cory)
- [x] honest.money reserving 2–3 Seeds pockets — Bobby: no, keep one pocket (23 Nov)
- [x] Auditor 23 Nov: export 5ece8b8 approved for publishing; stale dust comment fixed
- [x] Publish web + rebuild extension and APK (23 Nov)
- [ ] Public GitHub repo: history scanned 23 Nov (2,075 commits, 16 hits all false positives: token contracts + storage names); old "Generate keystore" Actions runs must be deleted before any flip; choose clean public copy vs flipping; LICENSE + SECURITY.md (contact) — waits on Bobby

## Go live + public code (23 Nov)
- [x] Publish website with audit-approved bundle (5ef93bf)
- [x] Chrome extension 0.5.6 rebuilt
- [x] MIT LICENSE, SECURITY.md (help@honest.money), README license note
- [x] Phone app 0.1.202611232135 released to everyone (required update): same signing key, no new permissions, live download byte-identical (23 Nov)
- [ ] Before flipping repo public: Bobby deletes old "Generate keystore" Actions runs and artifacts, then flips visibility on GitHub
- [ ] Real-device tests after APK: small Move TSD back, password-manager passphrase checks (Bobby/Cory)

## Vault Buy TSD (23 Nov)
- [x] Desktop Vault round-up built: deep scan of Vault Ethereum/Base addresses (incl. NectarPay sale addresses), fee top-up, Vault batch sweep to #0, Buy TSD from #0; TXC TSD gather scan widened past #30 (preview only)
- [x] Auditor review of the round-up received (OK as preview, 6 small fixes, 3 design notes)
- [x] Apply all 6 small round-up audit fixes (Bobby chose these; Check further/dust note/stuck message not chosen)
- [x] HME Vault handoff note written: label own addresses "Your own address #n" and flag strangers in red on bulk payments, never refuse (Bobby chose; change is built in the HME Vault project)
- [ ] Bobby: re-pair Vault (needs HME Vault with batch sweep) and run one tiny real round-up
- [x] Auditor sign-off on round-up follow-up fixes (Nov 24): all six correct, wallet side OK to publish as preview
- [x] HME Vault handoff v2: required "I meant to pay K addresses that aren't mine" tap + index-1000 test
- [x] Publish web + extension 0.5.8 with the round-up (24 Nov, Bobby's go)
- [x] APK 0.1.202611240105 released (24 Nov): same signing cert, no new permissions, pinned QmS8MsMPfp6koes3HpEHYXJM37kYwcuerp9vaTMWPtSnFC, live download byte-verified
- [x] HME Vault labels verified live in HME Vault 1.0.2 (commit 093102d2): "Your own address #n", red stranger warning, index-1000 test
- [ ] HME Vault still missing the required "I meant to pay K addresses that aren't mine" tap before signing stranger payments (handoff v2; Bobby to build in HME Vault project)
- [ ] First real Base round-up: only do the fee top-up when Vault shows 1–2 recipients and they match the wallet's list
- [x] Fix desktop Add custom token button doing nothing
- [x] Custom token: auto-lookup symbol/decimals from contract address
