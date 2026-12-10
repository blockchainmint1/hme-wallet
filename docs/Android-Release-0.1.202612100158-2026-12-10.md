# Android release 0.1.202612100158

Distributed as a required Android update on December 10, 2026, at 02:04:48 UTC. This release registration changed no wallet logic or wallet records and required no website redeployment.

## Auditor reference

- Public repository: https://github.com/blockchainmint1/hme-wallet
- APK source commit: `af90d55ce913269e1cb7b53fc04136ff826d9d8c`.
- GitHub run: `48451882507`; artifact: `16357561680`.
- Included reviewed code: full-device start-over wipe (`f4877174`), private-key import adds rather than replaces (`be23a1bf`), TSD Bridge 10-minute order margin (`707fe070`).
- Source tests were not rerun for this binary-only distribution. The prior review reported 895 passing tests; this release's checks independently inspect the supplied APK and live downloads, not physical device behavior.

## Artifact verification

- Filename: `hme-wallet-0.1.202612100158-release.apk`.
- Package: `money.honest.txcwallet` — unchanged.
- Version code: `26121001`, greater than previous release `26120601`.
- APK size: `9,652,693` bytes.
- Archive SHA-256: `e5d1d0e8061475688f92d3d85a2b2196c4cf5262086ea952fddbf330c0329c48` — matches GitHub metadata.
- APK SHA-256: `ab177c791724833ab25c98b5e194b7370c22973a3fe1239155fe906bf7ef6f6f` — matches bundled SHA256SUMS, pinned download and live download.
- Signing certificate SHA-256: `1888dc6b206da4b77bf388fa74cae02892161c884fca1d9ae8d802a64d5efc2e` — valid APK v2 signature, identical to previous official APK.
- No added permissions; application is not debuggable.
- APK code inspection confirms the final erase sweep retains only `txc.theme`, `hm.view.phone`, `hme.staleBannerDismissedFor`; the warning requires five taps; import offers “Add key-only wallet”; TSD Review subtracts 600,000 milliseconds and states 10 minutes.

## Distribution verification

- Pinned CID: `QmYGs3oXQnuoZoPJAfGPex5cYPAtxuvvKc1MKoUbY8pgh7`.
- Release row: `fde23671-0901-4f3f-9011-c73e986d60ec`.
- Added one release row without altering earlier releases.
- Live feed: https://mobile.honest.money/api/public/latest-release?platform=android — reports this version and mandatory `true`.
- Download: https://mobile.honest.money/api/public/apk?v=0.1.202612100158
- Unversioned download also serves this exact APK: HTTP 200, Android package MIME type, correct attachment filename, Content-Length `9652693`, X-Release-Version `0.1.202612100158`.

## Still unverified / separate work

- Physical Android installation and real-wallet checks were not performed here.
- Fresh TSD code scan, small USDC → TSD purchase, Vault gather and two-batch Send to many still require the owner's device and unlocked wallet.
- Browser extension rebuild remains separate; this artifact contains the Android APK only.