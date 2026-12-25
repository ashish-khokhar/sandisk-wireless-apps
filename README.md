# StickOS

I have a SanDisk Connect Wireless Stick (SDWS4) that SanDisk stopped caring about years ago. It turns out the stick
will happily serve any HTML file you put on it, and its file API (a WebDAV-ish thing under `/myconnect/`) lets a page
read and write files too. So: web apps that live on the stick, open from any phone or laptop on its Wi-Fi, and keep
their data as plain files on the SD card. No firmware changes.

This repo has the small framework that makes that practical (launcher, installer, SDK), an app catalog (a JSON file in this
repo), and three apps: **Stick Manager** (a replacement for the discontinued SanDisk Connect Drive app), **Vault**, a
KeePass-compatible password manager, and **Notes**.

Everything ends up under one folder on the stick:

    /myconnect/stickos/
      launcher.html, sdk/, lib/     the launcher and SDK
      registry.json                 what's installed
      apps/<id>/                    the apps
      appdata/<id>/                 each app's data (Vault's .kdbx files live here)

## Install it

The stick's own web UI can't upload folders, and uploading from scripts has a catch (see [docs/API.md](docs/API.md)),
so the easy route is a single HTML file that installs everything from your browser:

1. Join the stick's Wi-Fi.
2. Upload `dist/stickos-bootstrap.html` with the stock web UI at `http://172.25.63.1/myconnect/`.
3. Open it and press Install.
4. Go to `http://172.25.63.1/myconnect/stickos/launcher.html`.

You can also run `node tools/deploy.mjs http://172.25.63.1 --app apps/notes --app apps/vault` from a computer on the
stick's Wi-Fi. That worked against my mock but not against my real stick (it rejects larger uploads from Node), so
treat it as best effort.

The installer reads every file back after writing and repairs any the stick damaged (it has been seen to put one
file's bytes on top of another). If a page is ever blank, run the bootstrap again.

Deleting a big folder has crashed this stick's Wi-Fi, and a half-finished delete can leave a folder that crashes it when
opened. So there's no folder swapping or renaming: installs and upgrades write into the app's folder in place, and
file saves delete the old file and write the new one. Avoid big deletes in the stock UI.

If you change the code, rebuild the bootstrap with `node tools/make-bootstrap.mjs`.

The stick is easily overwhelmed (it closes every connection after one request and chokes on bursts), so what gets
installed is a staged build: `tools/stage.mjs` bundles each page into one HTML file with its CSS inlined and one JS
file. Vault loads in two requests instead of about fifteen.

If you installed an early version that put `apps/` and `appdata/` at the drive root, open
`launcher.html?migrate` once to move them into `/stickos`.

## Phone app

`mobile/` has an Android app (and an iOS project) that finds the stick on your home Wi-Fi, or joins the stick's own
Wi-Fi when it isn't there, and opens StickOS. It serves the built-in apps from inside the app, so nobody on the network
can tamper with them. Install the APK from this repo's Releases page. See [mobile/README.md](mobile/README.md).

## Stick Manager

Folder `apps/stick-manager`. It replaces the earlier "Drive" app (id `drive`): installing it removes Drive automatically.

SanDisk dropped the Connect Drive app, so this stands in for it. It runs from the stick, so there is nothing to
install on your phone. Open it from the launcher.

- **Files**: browse, upload (also drag and drop), new folder, rename, move, delete, download, edit text files.
- **Photos / Videos**: a grid by month with thumbnails, a full-screen viewer with swipe and a slideshow. Phone JPEGs are
  thumbnailed from the small preview inside the file, so a big library doesn't mean downloading every photo.
- **Music**: a player with queue, shuffle, cover art and tags (ID3). It keeps playing while you browse.
- **Backup**: copy photos and videos from your phone to the stick (already-copied ones are skipped), and keep contact
  files (`.vcf`). A web page can't run in the background, so it's a button you press, not an automatic backup.
- **Device**: everything the stick reports (firmware, battery, card, home-network link, its last firmware crash) and
  every setting the old app had: Wi-Fi name and password, power-save timer, channel, turning its own Wi-Fi off (only
  while it's on your home network). **Collect diagnostics** saves a text dump of what your stick returns.
- **Home Wi-Fi**: scan for your router, save it with its password and connect. The stick then also joins your home
  network, so everyone at home can use it without switching Wi-Fi. It keeps its own Wi-Fi as well, so you can always
  get back in. The Device tab shows the stick's address on your home network once it's connected.
- **Battery**: level, an estimated percentage and charging, refreshed every few seconds. The launcher's top bar shows
  it too, around every app.
- **Web login**: a user name and password the stick asks for when it's opened through your home network (it never asks
  on its own Wi-Fi, so you can't lock yourself out). Turn it on, change it or turn it off in the Device tab. The phone
  app remembers it and logs in for you.

The stick has no media index, so the first visit to Photos, Videos or Music walks the folders once (slow on a big
card) and remembers the result. Press Rescan after adding files.

How it was built: I read the old Android app (`com.sandisk.connect` 2.1.1) to see which requests it makes: the WebDAV
verbs for files, and `/settings.xml` for the device settings. No code from it is used. [docs/DEVICE.md](docs/DEVICE.md)
lists every setting and value I found, and [docs/IDEAS.md](docs/IDEAS.md) has what could come next.

## Vault

A password manager that stores a normal KDBX file at `/stickos/appdata/vault/<name>.kdbx`. The same file opens in
KeePassXC, KeePassDX, Strongbox and so on, so you can copy it off the stick or sync it however you like.

What it does:

- Reads KDBX 3.1 and 4.x (AES-KDF or Argon2, AES-256 or ChaCha20) and saves as KDBX 4. Twofish databases aren't supported.
- Password and/or key file.
- Groups, tags, custom and hidden fields, attachments, expiry dates, entry history with restore, recycle bin, search.
- TOTP codes, a password/passphrase generator, and a health report (weak, reused, expired, old).
- CSV import and export, changing the password/key file/KDF.
- Careful saving: write the file, read it back and compare, and keep a `.bak`. There's an optional safe-save mode (temp file + rename), off by default. If another device changed the
  file in the meantime, the two versions are merged by entry UUID and modification time instead of one overwriting the other.
- Auto-lock, clipboard clearing, auto-save.

Things to know:

- The stick serves plain HTTP, so browsers don't give pages `crypto.subtle`. All the crypto is pure JavaScript
  ([noble](https://github.com/paulmillr/noble-hashes) libraries), and Argon2 is noticeably slower than in native apps.
  Use the Balanced or Fast key derivation on an older phone. Settings has a benchmark button.
- Anyone on the stick's Wi-Fi can download the encrypted file. Set a WPA password on the stick and use a long master password.
- I checked it against KeePass databases written by other software (the pykeepass test files) and the other way round,
  but it's new code. Keep a backup of anything you care about. It keeps one `.bak` copy per session next to the database.

## Writing an app

An app is a folder with a `manifest.json` and whatever HTML/JS/CSS it needs:

```json
{ "id": "notes", "name": "Notes", "version": "1.0.0", "entry": "index.html", "icon": "icon.svg", "permissions": ["storage"] }
```

```js
import { appStorage } from '/myconnect/stickos/sdk/stick.js';
const fs = appStorage('notes');                 // limited to /stickos/appdata/notes
await fs.writeJSONAtomic('/todo.json', { items: [] });
const todo = await fs.readJSON('/todo.json', { items: [] });
```

`node tools/pack.mjs apps/notes` builds `dist/notes-1.0.0.stickapp` (a renamed zip). In the launcher choose
**+ Install** and pick the file.

## Updates and the app catalog

You only need the bootstrap page once. After that the launcher checks the catalog (at most once an hour, when it opens)
and shows a banner when there are updates or new apps. **Update all** installs new app versions and updates the
launcher itself. The **↻** button at the top checks right away.

No internet on the phone? Download `dist/stickos-core-<version>.zip` (and any `.stickapp`) on another device, then on
the stick open **+ Install → Update StickOS → Update StickOS from a file**. The same panel has **Reinstall StickOS from
the catalog**, which rewrites every launcher file. Use it if the launcher acts strangely after a bad write.

The catalog is `dist/catalog.json` in this repo, read straight from GitHub
(`https://raw.githubusercontent.com/ashish-khokhar/sandisk-wireless-apps/main/dist/catalog.json`), with the packages
next to it. No GitHub Pages needed. Downloads are checked against the SHA-256 in the catalog. Your phone needs
internet while it does this, so turn on the stick's pass-through mode. If it can't reach the catalog, nothing happens.

To publish a change: bump the version (an app's `manifest.json`, or `version` in `package.json` for the launcher),
run `node tools/build-catalog.mjs dist` and push. The GitHub workflow does the same on every push and commits `dist/`.
To use your own fork, change `DEFAULT_CATALOG` in `device/stickos/launcher.js` or paste another URL in the install dialog.

## Security, plainly

- No accounts, no HTTPS. Anyone on the stick's Wi-Fi can read, replace or delete any file. Set a WPA password.
- All apps share one origin, so they are not isolated from each other. `permissions` in the manifest is just a label. Only install apps you trust.
- Someone on the Wi-Fi could also overwrite an app's JavaScript. For anything sensitive, a native app that carries its
  own code and uses the stick only as encrypted storage is the safer design.

## Card test

`tools/card-test.html` checks that the stick saves files over Wi-Fi without damaging them, like H2testw does over
USB. Copy it to the card, open `http://172.25.63.1/myconnect/card-test.html`, and it writes numbered test files, reads
them all back, and checks that a sample of your own files didn't change meanwhile. If a block comes back wrong, it
says whose data it holds. I wrote it after my stick, with a 1 TB card, started saving new files over old ones. Back
the card up before running it.

## Development

    npm install
    npm test                  # end-to-end checks against a fake stick, plus the Vault tests
    npm run mock              # fake stick on http://localhost:8080/myconnect/
    npm run build:vault       # rebuild apps/vault/lib/crypto.js from build/vault-crypto

`tools/mock-stick.mjs` imitates the stick, including its quirks. The Vault tests use the pykeepass sample databases if
you fetch them with `tools/fetch-fixtures.sh` (they're GPL data, so they aren't in this repo) and skip them otherwise.

`device/stickos/probe.html` is a page you can open on a real stick to check how it behaves (content types, MOVE
semantics, speed). `tools/diagnose*.mjs` are the scripts I used to work out the upload problem.

## License

MIT, see [LICENSE](LICENSE).
