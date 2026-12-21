# Everything the stick can do (SanDisk Connect Wireless Stick / AirStash)

Pulled out of the last official Android app, SanDisk Connect Drive 2.1.1 (`com.sandisk.connect`, built on Wearable Inc.'s
"AirStash" SDK). These are the requests that app made and the values it understood. Where I'm guessing, it says so.
Run **Stick Manager → Device → Collect diagnostics** on your stick to see what yours actually returns. Please share that file
if anything here turns out wrong.

## Hardware family

| Model code | What it is |
|---|---|
| A01, A02, A02S, A02SX, A02E | AirStash originals (Wearable Inc.) |
| A03S, A03SE, A03E | SanDisk Connect Wireless Stick / Media Drive generation. "S" ones are the sticks |
| WFD / WMD | Internal names: Wireless Flash Drive / Wireless Media Drive |

- MAC addresses start `D0:E4:0B` or `D2:E4:0B`. The app used one prefix for the stick's own Wi-Fi and the other for its
  home-network side.
- Firmware the final app shipped: `wfd1105.df2` / `wfd1105e.df2` (version 3.4.2, older models) and `wfd2050s.df3` /
  `wfd2050e.df3` (4.1.0). **4.1.0 (2050S) is the newest firmware for your stick.** Nothing newer was ever released.

## Endpoints

| Request | What it does |
|---|---|
| `GET /myconnect/<path>/` | HTML folder listing (what StickOS uses). The header `<span id="spaceStatus" free total block>` gives free/total in blocks |
| `PROPFIND /files/<path>/` (Depth 1) | WebDAV listing, XML (`href`, `getcontentlength`, `getcontenttype`, `getlastmodified`, `creationdate`) |
| `GET /files/<path>` with `Range` | Download / stream. `/cache/<token>/…` is the same file with a cache-busting token |
| `PUT`, `MKCOL`, `MOVE` (`Destination`), `DELETE` | Write, new folder, rename/move, delete |
| `GET /settings.xml` | All settings and status (below) |
| `POST /settings.xml` | Change settings: form-encoded, text in ISO-8859-1/15. Add `restart=allowed` to let it restart Wi-Fi |
| `GET /settings.xml?group=scan` / `?group=saved` | Wi-Fi scan results / saved home networks |
| `PUT /settings.xml?group=firmware` | Firmware upload (newer method). Older method: put `AIRST.DF2` or `wfd.df3` in the card's root and power-cycle |
| `GET /static/licenses.txt` | Open-source licence text |
| mDNS `_airstash._tcp.local.` | How the app found the stick on a home network |

Headers: the app sent `X-Airstash-Date: yyyy-MM-dd HH:mm:ss+hhmm` (sets the file date on upload) and `Connection: close`.
With a web password on, the stick asks for HTTP **Digest** (MD5, qop=auth), user name `owner`.

## settings.xml fields

| Field | Meaning / values |
|---|---|
| `ssid` | The stick's Wi-Fi name, 1 to 32 characters |
| `version`, `numericversion` | Firmware, e.g. `4.1.0 (2050S)` |
| `serial` | Actually the MAC address |
| `model`, `buildmodel` | See the table above |
| `hostname` | Network name |
| `security` | Own Wi-Fi: `none`, `wep`, `wpa`/`wpa2` |
| `wpapsk` | A hash of the Wi-Fi password (MD5), so the app could check a typed password. Not the password |
| `auth` | Web password: `none` or `all` (everyone must log in) |
| `authhash` | MD5 of `owner:<realm>:<password>` (the Digest "HA1") |
| `channel` | Wi-Fi channel. Stick Manager offers 1 to 11. Australia also allows 12 and 13, but I don't know if the stick accepts them |
| `timeout` | Power-save timer, minutes. The app offered 0 (never), 15, 30, 60 |
| `sidelink/enabled` | Home-network mode ("SideLink") on or off |
| `ap/enabled`, `ap/clients` | Own Wi-Fi on or off, and how many devices are on it |
| `client` (attributes `ssid`, `status`, `ip`) | Home-network link: `connecting`, `connected`, `failed`, plus the address the router gave it |
| `battery` (`status`, `voltage`) | `charging`, `charged`, `high`, `med`, `low`, `critical`. Voltage in mV |
| `bitrate` (`warn`, `critical`) | Video bitrates above which the app warned that streaming would stutter |
| `pendingfirmware/build` | Firmware uploaded and waiting for a power cycle |
| `storederror` (`description`, `file`, `line`, `version`, `address`, `pc`, `timestamp`) | The last firmware crash. Worth reading if your Wi-Fi keeps dropping |
| `card` (`format`, `label`, `serial`, `path`, `free`, `total`, `blocksize`, `mounted`, `readonly`, `protected`) | SD card state. Status values: `mounted`, `unformatted`, `fserror`, `carderror`. Formats: fat16, fat32, exfat, ntfs, hfs |
| `appversion/android` | The app version the firmware expected |
| `features` (`exfat`, `security`, `cachent`, `firmwareupdate`, `restart`, …) | Feature versions the firmware supports |
| USB mode | The app showed "Wireless Stick in USB mode" while plugged into a computer. Wi-Fi file access stops then |

## Changing things (POST /settings.xml)

| Fields | Effect |
|---|---|
| `ssid=<name>` | Rename the Wi-Fi (restart) |
| `security=wpa&password=<8–63 chars>` / `security=wep&password=…` / `security=none` | Own Wi-Fi password |
| `auth=all&authowner=owner&authhash=<HA1>` / `auth=none` | Web password (Digest). **Not in Stick Manager yet**, because I can't confirm the realm the hash uses |
| `timeout=<minutes>` | Power-save timer |
| `channel=<n>` | Wi-Fi channel |
| `ap=true\|false` | Own Wi-Fi on/off. Stick Manager only allows "off" while the home network is connected |
| `sidelinken=true\|false` | Home-network mode on/off |
| `group=scan` | Start a Wi-Fi scan. Poll `GET ?group=scan` until it stops saying `<status>scanning</status>` |
| `group=saved&action=save&ssid=…&security=none\|wep\|wpa&password=…` | Save a home network. Hidden networks work too, by typing the name |
| `group=saved&action=delete&ssid=…` | Forget one |
| `group=saved&action=connect&ssid=…` | Join one now |

Replies: `<status>ok</status>`, `<status restart="pending">ok</status>`, `duplicate`, `full` (the saved list is
full), `notfound`, `locked` (busy, try again), `scanning`, `none`.

## Home network: what to expect

- Once a network is saved, the stick joins it on its own whenever it's in range. The LED blinks twice when it connects.
- Your phone has to be on the stick's own Wi-Fi to change these settings. The app refused to change them over the home
  network.
- Give the stick a fixed (reserved) address in your router, then bookmark `http://<address>/myconnect/stickos/launcher.html`
  on every family device.
- Browsers can't do mDNS discovery, so StickOS can't find the stick by name. A reserved address is the reliable way.
- Leave the power-save timer at "never" while it's plugged in, or it sleeps and drops off the home network.

## What the old app did on the phone (not the stick)

- Auto-backup of the gallery. It queued uploads in a background service, paused when the stick's battery dropped below
  20%, and checked it was still the same stick and card before each file. It never overwrote a file: name clashes got a `_` suffix.
- Contact backup to `Backup_<yyyy-MM-dd_HH-mm-ss>.vcf`, and restore that skipped duplicates.
- Chromecast and Fire TV casting from the stick. The phone handed the cast device a direct URL to the file.
- Thumbnails and audio tags were made on the phone.
