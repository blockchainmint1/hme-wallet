# Auditor's forgotten-password plan — what it means for us

**Path A — restore one wallet from its seed phrase (new).** Good idea, and the key fact checks out: keys imported into a seed wallet are locked with that seed, not the password. So restoring from the seed keeps them, plus links, history and the cash-out key. One gap the auditor missed: a wallet made **only** from imported keys (no seed phrase) can't be restored this way. Its keys are locked inside the password-protected file, so a forgotten password still means it's gone. Path A would have to say so.

**Path B — erase everything (what I just built), with changes:**
- Take it **off** the Import and Create error message and keep it only under "Forgot your password?". Today's version shows it in both places.
- Add a "what's on this device" screen: imported key count, site links (Seeds, NectarPay, TSD Swap), unfinished payments and open Buy TSD orders.
- One tick per wallet, and type "ERASE 3" (the real count) instead of "ERASE ALL".
- Also wipe the unfinished-payment records. Today's wipe leaves a few device-wide records behind.

**Does it break anything?** No. Path B stays something anyone with the phone could already do by clearing the browser. Path A changes only the one wallet the member picks. The one rule change: "never touch saved wallets" gets an exception for these two flows, which only the member can start.
