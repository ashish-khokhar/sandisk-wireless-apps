# The stick's HTTP API

Notes on how the SDWS4 (AirStash firmware 4.1.0) behaves, from a HAR capture of the stock web UI at
`http://172.25.63.1/myconnect/` and from poking at my own stick. No authentication. Plain HTTP, one request per
connection (`Connection: close`).

| Operation | Request | Success |
|---|---|---|
| list a folder | `GET /myconnect/<dir>/` returns HTML | 200 |
| read a file | `GET /myconnect/<file>` (listing links look like `/cache/<64 hex chars>/myconnect/<file>`) | 200, `Accept-Ranges: bytes`, ETag |
| write / overwrite | `PUT /myconnect/<file>` with a `Content-Type` | 204 |
| new folder | `MKCOL /myconnect/<dir>` | 201 (403 if it already exists) |
| rename / move | `MOVE /myconnect/<a>` with `Destination: http://<host>/myconnect/<b>` | 201 |
| delete | `DELETE /myconnect/<file>` | 204 |

The stock UI also sends an `X-AirStash-Date` header on writes (in an odd `+0-1030` style). It isn't required.

## Listings

Rows look like this:

    <tr size="4411614420" date="Tue, 08 Oct 2024 01:36:40 GMT"><td></td><td>
    <a href="/cache/7A32D9F9.../myconnect/ReadMe.txt" class="MedText DocumentLink">ReadMe.txt</a></td>...

`size="-1"` is a folder (relative link, e.g. `href="Series"`), `size="-2"` is the header row. The root page also has
`<span id="spaceStatus" free="..." total="..." block="512">`, counts of 512-byte blocks.

`.html` files are served as `text/html` and inline scripts run, which is what makes the whole thing work.

## Quirks I ran into

- `PUT` into a folder that doesn't exist answers 404. Create the parents first (the SDK does).
- `PUT` bodies of about 2 KB or more sent from Node's `fetch` get an immediate 500, while small ones are fine. Browser
  XHR uploads of any size work (the stock UI uploads gigabytes). I never found the cause; my guess is how the request is
  split into packets. That's why the installer runs in the browser (`dist/stickos-bootstrap.html`).
- **The stick can corrupt files it already holds.** In one capture, `launcher.js` as served began with the text of
  `registry.json`, i.e. a later small write landed on top of an older file. It happened right after reinstalling over an
  existing install. I don't know the exact trigger (overwriting, deleting or moving files all look suspicious), so the
  installer reads every file back after writing, rewrites anything that differs, and repeats the check because a
  rewrite can damage a neighbour (`verifyAndRepair` in `installer.js`).
- **Deleting can crash the stick's Wi-Fi**, especially a big delete (a whole folder) but sometimes a single file. A
  half-finished delete left a folder with an empty-name entry that crashes the stick when opened. StickOS does not
  use MOVE for saves or upgrades: apps are installed in place, and `writeAtomic` deletes the old file and then writes
  the new one (pass `{ safe: true }` for temp file + rename). Folder deletes (uninstall) go one file at a time with
  pauses in between.
- Every request is slow, roughly 150 ms to 2 s, so the SDK sends one at a time.
- Browsers treat the stick as an insecure origin: no `crypto.subtle`, no service workers, no PWA install.
  `crypto.getRandomValues`, IndexedDB and localStorage work.

## Still unchecked

Open `device/stickos/probe.html` on the stick to find out: whether direct `/myconnect/...` URLs work without the cache
token, content types for `.js`, `.wasm` and `.json`, whether MOVE overwrites, whether DELETE removes a non-empty
folder, Range support, dotfiles in listings, odd file names, case sensitivity, parallel requests and throughput.

## What the old Android app does (SanDisk Connect Drive 2.1.1)

Worked out by reading the app's decompiled network code, so these are its requests, not a spec.

- Files: `PROPFIND` (Depth 1) on `/files/<dir>/` for a listing, `MKCOL`, `MOVE` (rename and move), `DELETE`, `PUT`
  upload and `GET` with `Range` for downloads and streaming. Every request sends `Connection: close`. On this firmware
  the same tree is also served under `/myconnect/`, which is what StickOS uses.
- Thumbnails: none from the stick. The app downloaded the image and scaled it on the phone.
- Settings: `GET /settings.xml`, and a form `POST` to the same URL (`application/x-www-form-urlencoded`, with
  `restart=allowed` added when a restart is OK). Fields seen: `ssid`, `version`, `numericversion`, `serial`, `model`,
  `hostname`, `channel`, `timeout`, `security`, `auth`, `ap`, `sidelinken`, battery (`voltage`, …), `card`
  (`format`, `label`, `free`, `total`, `mounted`, `readonly`), and a `features` block.
- Password: HTTP Digest (`WWW-Authenticate: Digest`, MD5) once security is enabled.
- Renaming a file to `---AirStash…` triggered debug switches inside the old phone app (logging and so on). The stick
  itself treats it as an ordinary rename.
- The full list of settings and values is in [DEVICE.md](DEVICE.md).
- `/static/licenses.txt` holds the licence text. Firmware updates are uploaded as `/files/AIRST.DF2` or `wfd.df3`.
