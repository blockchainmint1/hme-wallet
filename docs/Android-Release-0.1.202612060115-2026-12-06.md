# Android release 0.1.202612060115

Distributed as a required Android update on December 6, 2026, at 01:22 UTC. No website redeployment or wallet logic changes were needed for distribution.

## Auditor reference

- Repository: https://github.com/blockchainmint1/hme-wallet
- APK source commit: `f373d0ec1ea17285daafc390492d1c3ffea4cbdf`.
- GitHub run: `47592072791`; artifact: `15962449149`.
- Approved source suite: 882 tests, as reported in the preceding review; not rerun for this binary-only distribution.
- Included TSD link fix independently verified inside the APK: sends exactly TXC and EVM watch-only account keys and refuses missing keys.

## Artifact verification

- Filename: `hme-wallet-0.1.202612060115-release.apk`.
- Package: `money.honest.txcwallet`.
- Version code: `26120601`, greater than the previous distributed release.
- APK size: `9,648,163` bytes.
- GitHub archive SHA-256: `7df600b23fb4483301011d52f6e3006aa0480254f594373106887546243c2ff9` — matches GitHub metadata.
- APK SHA-256: `73b870b76f4d9355be28a9d8039534a9f9b3ec3094fbf3bc547045499cb67e00` — matches bundled SHA256SUMS, pinned download, and live download.
- Signing certificate SHA-256: `1888dc6b206da4b77bf388fa74cae02892161c884fca1d9ae8d802a64d5efc2e` — valid signature and identical to distributed Android 0.1.202611250321.
- Same package; no added permissions; application is not debuggable.

## Distribution checks

- Pinned CID: `QmRxddpndBXGWQuKGLg6VJHgDxFr1omNr2doKe7Xex25fS`.
- Added one release row, without altering earlier releases or wallet records.
- Live key-free feed reports version `0.1.202612060115`, mandatory `true`.
- Download: https://mobile.honest.money/api/public/apk?v=0.1.202612060115
- Live response verified HTTP 200, Android package MIME type, attachment filename, exact Content-Length and X-Release-Version.

## Still unverified / separate work

- Physical Android installation and fresh TSD account-code scan with a real unlocked wallet have not been performed here.
- Browser extension rebuild is not part of this APK distribution and remains pending.