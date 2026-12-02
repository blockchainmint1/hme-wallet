# Seeds move-link — addendum (show both accounts)

Bobby approved "show both accounts" and the wording fix. He declined the 24-hour cancel hold; do not build it.

## What Seeds needs to add
1. **Link manifest:** add `account_label` = masked identifier of the signed-in Seeds account (e.g. `b***@gmail.com`). One line, printable ASCII, ≤64 chars.
2. **"Already linked to another Seeds account" 409 body:** add `linked_account` = masked identifier of the currently linked account, same format. Keep the existing `error` text.
3. **Signed message:** a move now carries a second line right after the Move-Link line:
   `Move-Link: End this wallet's link with any other account on this site and link it to this one.`
   `Move-To: <account_label exactly as sent in the manifest>`
   When issuing the challenge, store the exact `account_label` string you put in the manifest alongside the challenge. At verify time, rebuild `delegateMessage` with `Move-To: ${storedLabel}\n` after the Move-Link line, using that stored string. Do not recompute the mask at verify time: if the masking differed between the two moments, every valid move would fail. The signature then only verifies when the member saw the account they're moving to.
4. Keep the challenge valid after the 409 (it already is — only success consumes it).

The wallet refuses to move a link if `account_label` is missing, so moves stay off until Seeds ships this.
Wallet-side commit: see git log (USDC/move-link addendum).
