# For Seeds: "Move this wallet's link to my account"

**Problem.** Members link Honest Money to a throwaway Seeds account, forget it, then can't link the same wallet to their real account. Seeds refuses at `POST /api/public/hme-link/submit` with 409 "wallet already linked to another Seeds account; revoke that link first". Members who lost the throwaway login and device are stuck.

**What Honest Money now does (preview, not released).** On that 409 it shows a red box: "This wallet is linked to a different Seeds account." The member ticks "I understand the other account loses access" and enters the wallet password. The wallet then sends the **same submit request again, with a fresh signature**, plus:

- body field `"move_link": true`
- one extra line in the signed message, after `Payload-SHA256:`:
  `Move-Link: End this wallet's link with any other account on this site and link it to this one.`

The signature is by the wallet's identity key (`m/44'/696969'/0'/0/0`, same as today), so it proves the member holds the seed.

**What Seeds needs to change (submit.ts):**
1. Only when `move_link === true` **and** the verified signed message contains that exact `Move-Link:` line, skip the "linked to another account" refusal. Without both, refuse exactly as today.
2. Before linking: end the old account's link (same as Account → Security revoke), **delete its stored copy of the keys**, cancel its pending trades / proposals.
3. Link the wallet to the signed-in account as normal (same pocket #1106, same token burn, same 2FA/withdrawal rules: a moved link counts as a link made now).
4. Email both accounts ("This wallet's link moved to another Seeds account" / "...moved to this account").
5. Your decision: if the old account still holds a balance inside Seeds, block the move or warn. Please tell us which; if you block, return 409 `{ "error": "old_account_has_balance" }` and we'll show a plain message.
6. Optional: return `{ "error": "wallet_linked_elsewhere" }` for the refusal (we also recognise today's text).

Until Seeds ships this, an old Seeds ignores `move_link` and refuses again; the wallet then tells the member to stop access from the other account. Nothing is shared on any refused attempt.

**Release order:** Seeds ships and confirms in writing → auditor reviews both → Honest Money publishes web, APK, extension.
