# StickOS phone app

An Android app (iOS project included) that finds your SanDisk Connect stick and opens StickOS: Stick Manager, Vault,
Notes and any app from the catalog.

## What it does

When you open the app:

1. **Already on the stick's Wi-Fi?** It connects straight away.
2. **On your home Wi-Fi?** It looks for the stick there:
   - first at its last known address,
   - then by name (mDNS `_airstash._tcp`, as the old SanDisk app did),
   - then by checking every address on your network. This takes a few seconds.
3. **Not found?** It asks the phone to join the stick's own Wi-Fi.
   - **Android 10 and newer:** you get a one-tap "Connect" sheet. It lists only that stick, or on first setup only
     SanDisk sticks, recognised by their hardware address. The connection is just for the app, so your phone keeps
     mobile data for everything else. Android remembers your approval, so later joins usually need no tap at all.
   - **iPhone:** iOS asks "Join <stick>?" once. The phone leaves the stick's Wi-Fi again when you close the app.

**Web login.** If you turned on the stick's web login (Stick Manager → Device → Web login), the stick asks for it when
it's reached through your home network. The app asks you once, keeps it encrypted on the phone and logs in for you
from then on. Until you save one it tries user "owner" with the stick's Wi-Fi password, which is what the old SanDisk
app set up. You can change it under Settings in the app.

If the stick disappears (Wi-Fi drops, you walk out of range), the app notices and reconnects.

## Why it's safer than opening StickOS in a browser

The app runs a small web server on the phone itself (127.0.0.1). The launcher and the built-in apps are **served from
inside the app**, signed with the app. Only your data (files, app data, settings) comes from the stick. Nobody on
the stick's Wi-Fi or your home network can swap Vault's code to steal your master password, which was the main risk in
the [security notes](../README.md).

- Apps installed directly on the stick (not from the catalog) are blocked unless you turn on
  "Allow apps installed on the stick" in Settings.
- Requests need a secret cookie, and only the app's own address is accepted.
- Service workers are disabled.
- Updates to the built-in apps come from `dist/catalog.json` in this repo over HTTPS, and each package is checked
  against its SHA-256 before it's used.
- The stick's Wi-Fi password is stored encrypted with a key held in Android's keystore (on iPhone, in the keychain).

## Install (Android)

Download `StickOS-<version>.apk` from the repo's **Releases** page on your phone and open it. Android asks once to allow
installs from your browser. Each family member installs it the same way. **Settings → Updates** in the app tells you
when a new version is out.

## Build

    node tools/build-mobile.mjs                 # web bundle -> mobile/android/app/src/main/assets/www
    gradle -p mobile/android assembleRelease    # needs the Android SDK; CI does this

`mobile/version.properties` holds the version. Bump `versionName` and `versionCode` and push: the `android` workflow
builds a signed APK and publishes a release named `app-v<version>`.

### One-time setup: signing key

Android only installs an update if it's signed with the same key as the version already on the phone. The key lives in
three repository secrets (GitHub → Settings → Secrets and variables → Actions → New repository secret):

| Secret | Value |
|---|---|
| `STICKOS_KEYSTORE_BASE64` | the keystore file, base64-encoded |
| `STICKOS_KEYSTORE_PASSWORD` | its password |
| `STICKOS_KEY_ALIAS` | `stickos` |

Until they're set, CI still builds an APK, signed with a throwaway key and named `-test`, but publishes no release. Keep
a backup of the keystore: if it's lost, phones have to uninstall the app before they can install a new one.

### iOS

`mobile/ios` is an XcodeGen project (`brew install xcodegen && xcodegen`). It compiles in CI, unsigned. To run it on an
iPhone you need a paid Apple Developer account: joining a Wi-Fi network from an app needs Apple's Hotspot Configuration
permission. Open the generated project in Xcode, pick your team, and run.

## Tests

`mobile/test/ServerTests.java` checks the local server's rules with plain Java (`javac` + `java`, no Android needed):

- the cookie and host checks,
- that code is never served from the stick,
- that unknown apps are blocked,
- that uploads (including chunked ones) arrive intact,
- that MOVE is rewritten to the stick's address,
- that `settings.xml` is parsed correctly.

CI runs these before every APK build.
