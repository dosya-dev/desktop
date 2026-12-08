# Releasing the desktop app

One version, one workflow run, every channel. The run is
`.github/workflows/desktop-release.yml`; the record of what shipped where is
`channels` in `desktop-builds/latest.json` on R2 (served by
`GET /api/desktop/info`).

## Cut a release

```
node scripts/desktop-release.mjs 3.0.10          # bump + commit + tag
node scripts/desktop-release.mjs 3.0.10 --push   # and push, which starts the run
```

The script bumps `apps/desktop/package.json` and its lockfile, commits, and
tags `desktop-v3.0.10`. Pushing the tag triggers the workflow. The workflow
refuses a tag whose version differs from package.json, so do not tag by hand.

Versions must be `X.Y.Z` and strictly increasing: the Microsoft Store and the
Snap Store both reject a submission that does not go up.

## What the run does

| Job | Builds | Publishes |
| --- | --- | --- |
| build-mac | universal `.dmg` (download) + `.zip` (auto-update), signed, notarized, stapled | R2 |
| build-windows | NSIS `.exe` (download + auto-update), unsigned AppX (Store) | the `.exe` is **staged, not published** (run artifact `dosya-windows-unsigned-<version>`, 30 days) until it is signed by hand, see [Windows: sign by hand](#windows-sign-by-hand); AppX to R2 + Store submission via the Microsoft Store CLI |
| build-linux | `.AppImage` (download + auto-update), `.deb`, `.snap` | R2; `snapcraft upload --release=<channel>` |
| update-manifest | | merges `version`, `builds` and `channels` into `latest.json`; the Windows entry keeps its own `version` and stays on the last signed installer |

The AppX and the snap are always kept as run artifacts (14 days). They are the
manual fallback if a store step breaks: drag the AppX into Partner Center, or
`snapcraft upload --release=stable dosya_*.snap` locally.

Store steps skip themselves with a warning when their secrets are missing,
so the run still ships the direct download.

## Manual runs

Actions > Desktop Release > Run workflow:

- **version**: empty means package.json's version.
- **channels**: `direct,msstore,snap`, or any subset. Use a subset to re-publish
  one channel without touching the others (e.g. `snap` after fixing a snap-only
  problem; the direct feed keeps its current version).
- **snap_channel**: `candidate` (default) or `stable`.
- **dry_run**: builds everything, publishes nothing, keeps every artifact.
  This is how to test a packaging change before a real release.

## Channels

### Direct download

`latest.json` on R2 is the updater feed and what `/desktop` renders. Nothing
else to do for macOS and Linux. Windows needs the hand-signing step below.

### Windows: sign by hand

The Windows code-signing certificate (SSL.com OV, CN `DOSYA PTY LTD`) lives on
a YubiKey. A hardware token has no `.p12`, so CI cannot sign. CI builds the
installer unsigned and **does not publish it**. The live Windows feed stays
on the last signed installer. `builds.windows.version` pins that installer's
own version, and the API serves that version in `latest.yml`, so mac/Linux can
move ahead without the Windows feed pairing the new number with the old file.
Signing changes the file's bytes, so the SHA-512, size and Ed25519 update
signature are all computed after signing, by
`scripts/publish-signed-windows.ts`.

**Before the first release that stages Windows**, the API must already serve
`builds.windows.version` (`renderLatestYaml` in
`apps/api/src/lib/desktop-manifest.ts`). An older API pairs the release's new
version with the previous installer, and Windows clients then reinstall the
old build in a loop. The script needs Node 22.18 or newer (it runs TypeScript
directly).

(If a `.p12` certificate ever lands in `WIN_CERTIFICATE_P12`, CI signs and
publishes Windows itself as before. None of this section applies then.)

#### One-time setup (macOS)

The key is ECC P-384 (SSL.com requires P-384 or stronger for a customer-owned
YubiKey), generated on the token in PIV slot 9a and attested to SSL.com. The
certificate is valid until 2027-12-07; renew before then.

```sh
brew install awscli jsign osslsigncode yubico-piv-tool ykman
ykman piv info                                   # slot 9a: CN=DOSYA PTY LTD, ECCP384
mkdir -p ~/dosya-signing && cd ~/dosya-signing
ykman piv certificates export 9a dosya-codesign.pem
curl -sS http://cert.ssl.com/SSLcom-SubCA-codeSigning-ECC-384-R2.cer \
  | openssl x509 -inform DER -out sslcom-codesign-intermediate.pem
cat dosya-codesign.pem sslcom-codesign-intermediate.pem > chain.pem
```

Keep the Ed25519 update key (`dosya-update-signing.pem`, the same key as the
`DESKTOP_UPDATE_SIGNING_KEY` secret) outside the repository, e.g. in
`~/dosya-signing/`. The script refuses a key file inside the repo. You also
need R2 S3 credentials that can write `dosyadev-production/desktop-builds/`.

#### Release day

1. Push the release tag as usual and wait for the run to go green. Then fetch
   the unsigned installer:

   ```sh
   V=3.2.0
   RUN=$(gh run list --repo dosya-dev/dosya.dev --workflow desktop-release.yml --limit 1 --json databaseId -q '.[0].databaseId')
   gh run download "$RUN" --repo dosya-dev/dosya.dev -n "dosya-windows-unsigned-$V" -D ~/dosya-release/$V
   cd ~/dosya-release/$V && mkdir -p signed
   ```

2. Sign it with the YubiKey. Plug it in; you are asked for the PIV PIN.

   **macOS (jsign):** jsign signs in place, so copy first.

   ```sh
   cp "dosya-$V-x64.exe" "signed/dosya-$V-x64.exe"
   read -rs "PIN?YubiKey PIN: "; echo
   jsign --storetype YUBIKEY --storepass "$PIN" \
     --alias "X.509 Certificate for PIV Authentication" \
     --certfile ~/dosya-signing/chain.pem \
     --alg SHA-256 --name dosya --url https://dosya.dev \
     --tsaurl http://ts.ssl.com --tsmode RFC3161 \
     "signed/dosya-$V-x64.exe"
   unset PIN
   osslsigncode verify -in "signed/dosya-$V-x64.exe"   # expect "Signature verification: ok"
   ```

   - Touch the YubiKey when it blinks (touch policy: cached for 15 s).
   - The alias is slot 9a's certificate label in ykcs11; do not let a tool pick
     by "longest expiry", because the slot's attestation certificate (expiry
     9999) also has id 01.
   - Do not use osslsigncode to sign: with Homebrew's OpenSSL 4 there is no
     libp11 engine, and through the libp11 provider it fails on the ECC key
     ("expecting an rsa key"). It is still the verifier.
   - `--tsaurl` with RFC 3161 is required: an untimestamped signature stops
     verifying when the certificate expires, and the publish script refuses one.
   - Verify with the default trust store (or `-CAfile` of a full root bundle).
     `-CAfile` pointing at the intermediate alone fails with "unable to get
     issuer certificate", which is not a bad signature.

   **Windows (signtool):** install the YubiKey Smart Card Minidriver so the
   certificate shows up in the user's certificate store, then:

   ```bat
   signtool sign /fd sha256 /tr http://ts.ssl.com /td sha256 /n "DOSYA PTY LTD" /d dosya /du https://dosya.dev dosya-%V%-x64.exe
   signtool verify /pa /v dosya-%V%-x64.exe
   ```

3. Dry run, then publish. Run these from `apps/desktop` in the monorepo:

   ```sh
   export AWS_ACCESS_KEY_ID=... AWS_SECRET_ACCESS_KEY=...     # R2 S3 keys
   node scripts/publish-signed-windows.ts --exe ~/dosya-release/$V/signed/dosya-$V-x64.exe \
     --version $V --key-file ~/dosya-signing/dosya-update-signing.pem --dry-run
   node scripts/publish-signed-windows.ts --exe ~/dosya-release/$V/signed/dosya-$V-x64.exe \
     --version $V --key-file ~/dosya-signing/dosya-update-signing.pem
   ```

   The script verifies the Authenticode signature (osslsigncode on macOS,
   `Get-AuthenticodeSignature` on Windows). It requires a timestamp and the
   signer CN `DOSYA PTY LTD` (`--publisher` overrides that), and the signer
   must also be one of the `publisherName` values pinned in
   `electron-builder.yml`, which installed clients enforce. It then hashes
   and Ed25519-signs the signed bytes, uploads the exe to
   `desktop-builds/$V/` and checks the uploaded size. Finally it replaces
   only `builds.windows` in `latest.json`. It refuses to go backwards, to
   re-publish the same version (`--force`), or to publish a Windows version
   newer than the release in `latest.json`.

4. Check the feed. The API caches it for up to 5 minutes:
   `curl -s https://api.dosya.dev/api/desktop/latest.yml` should show
   `version: $V`, the new `sha512` and a `dosyaSignature`. The script prints a
   one-line rollback command that restores the previous `latest.json`.

#### The pinned publisher

`publisherName` is pinned to `DOSYA PTY LTD` at `PIN-PUBLISHER-NAME` in
`electron-builder.yml` (electron-builder never sees the token, so it cannot
fill the name in itself). Every build that carries the pin refuses any Windows
update that is not Authenticode-signed with that CN. Builds before the pin
(3.1.11 and earlier) check nothing, so the update that first brings them the
pin is itself unverified. After a build check that
`release/win-unpacked/resources/app-update.yml` contains `publisherName`.

Never publish a Windows installer signed with another CN, and never an
unsigned one: pinned clients would refuse it and stay on their version until
reinstalled by hand. To move to a certificate with a different CN, add the new
name to the list, ship that release signed with the old certificate, and only
then sign with the new one.

Hand signing covers the installer only. The `dosya.exe` it installs stays
unsigned. The updater checks only the installer, but signing the inner exe
too would need signing during the local build.

### Microsoft Store

`msstore publish` creates a submission from the last published one, uploads
the package and commits it to certification. Microsoft publishes it when
certification passes, typically within a day. Status: Partner Center, or
`msstore submission status 9P1Q4PM856ST` locally after `msstore reconfigure`.

The AppX is deliberately unsigned; Microsoft signs it. The identity block in
`electron-builder.yml` must match Partner Center's Product identity page
exactly, and the workflow asserts it does before submitting.

Secrets: `PARTNER_CENTER_TENANT_ID`, `PARTNER_CENTER_CLIENT_ID`,
`PARTNER_CENTER_CLIENT_SECRET` (an Entra application with the Manager role,
created under Partner Center > Account settings > User management),
`PARTNER_CENTER_SELLER_ID`. The Store ID is `MS_STORE_PRODUCT_ID` in the
workflow file.

### Snap Store

Strict confinement, base core22, built from electron-builder's Electron snap
template. Every release lands on `candidate`; promote when you have tried it:

```
sudo snap install dosya --candidate     # try it
snapcraft release dosya <revision> stable
```

or re-run the workflow with `channels=snap` and `snap_channel=stable`.

Two plugs are not auto-connected. Users who sync folders on other drives run
`sudo snap connect dosya:removable-media`; the keyring interface is
`dosya:password-manager-service`.

Secret: `SNAPCRAFT_STORE_CREDENTIALS`, from
`snapcraft export-login --snaps=dosya --channels=edge,beta,candidate,stable --acls=package_access,package_push,package_update,package_release -`.
Snapcraft tokens expire after a year; the upload step fails with an auth
error when that happens, and a fresh export is the fix.

### Mac App Store

Not shipped. `src/main/distribution.ts` already recognises a `mas` build so
the updater and the Settings copy need no change when it is; the packaging
(sandbox entitlements, security-scoped bookmarks for sync folders,
distribution profile, Transporter upload) is the outstanding work.

## How the app knows its channel

`src/main/distribution.ts` reads platform signals at runtime:
`process.windowsStore` (AppX container), `process.mas`, and snapd's
`SNAP`/`SNAP_NAME`. Any store build disables electron-updater and shows the
store's own update copy in Settings. Sentry events carry a `distribution` tag.
There is no build flag to keep in sync.
