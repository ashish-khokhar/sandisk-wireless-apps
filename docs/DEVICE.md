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

## Passwords are never sent as typed

Confirmed from the old app's code (`Device.addHomeNetwork`, `Device.enableSecurity`, `PBKDF2`, `SecurityModel`) and
from a real stick, which answers `<status>bad</status>` to a typed password:

- **WPA password** (home network or the stick's own Wi-Fi): the form carries the 32-byte WPA key,
  `PBKDF2-HMAC-SHA1(passphrase, salt = network name, 4096 rounds)`, as raw bytes (each byte %-encoded). The app only
  allows passphrases of 8 to 63 printable ASCII characters.
- **WEP key**: the raw key bytes (10 or 26 hex digits decoded, or the 5/13 characters as is).
- **Network names**: UTF-8 bytes.
- `<wpapsk hash="md5">` in settings.xml = MD5 of the stick's WPA key, and `<authhash hash="md5">` =
  MD5(`owner:<stick Wi-Fi name>:<password>`) (HTTP Digest HA1 for user `owner`). Both let an app check a password
  before changing anything, and both are readable by anyone who can reach the stick.
- Both include the stick's Wi-Fi **name**, so renaming the stick must re-send `security=wpa&password=<key for the new
  name>` and `auth=all&authowner=owner&authhash=<hash for the new name>`. Renaming without them leaves a key that no
  longer matches your password. Stick Manager checks your current password against `wpapsk`/`authhash` first.

## What a real stick returns

Captured from an SDWS4 on firmware 4.1.0 (2050):

    <settings><model>A03S</model><hostname>sandiskXXXXXX.local</hostname><ssid>…</ssid><ap enabled="true" clients="0"/>
    <sidelink enabled="true"/><version>4.1.0</version><buildmodel>A03E</buildmodel><numericversion>2050</numericversion>
    <storederror description="LMW_PLATFORM" file="lwh " line="666" version="2050" address="0" pc="138e97" timestamp="<unix time>"/>
    <battery status="med" voltage="3861"/><bitrate warn="5000" critical="8000"/><appversion><ios>2.2.3</ios><android>2.2.5</android></appversion>
    <serial>D0:E4:0B:…</serial><security>wpa</security><wpapsk hash="md5">…</wpapsk><auth>all</auth><authhash hash="md5">…</authhash>
    <authowner>owner</authowner><channel>11</channel><timeout>30</timeout>
    <cards><card status="mounted" format="exfat" serial="…" path="/myconnect/" label="…" free="…" total="…" blocksize="512"/></cards>
    <pendingfirmware build=""/><features><exfat version="1">1</exfat>…<coex version="1">1</coex>…</features></settings>

- `?group=saved` answers `<ssidlist>…</ssidlist>`, empty when nothing is saved.
- There is no `<client>` element while the stick isn't on a home network.
- `hostname` ends in `.local`, so computers on the home network can usually reach it by name.

## Changing things (POST /settings.xml)

| Fields | Effect |
|---|---|
| `ssid=<name>` | Rename the Wi-Fi (restart) |
| `security=wpa&password=<32-byte key>` / `security=wep&password=<key bytes>` / `security=none` | Own Wi-Fi password (the old app also re-sent `auth`/`authhash` to keep the web login on the same password) |
| `auth=all&authowner=<user>&authhash=<HA1>` / `auth=none` | Web login (HTTP Digest). HA1 = MD5(`user:SSID:password`): the realm is the stick's Wi-Fi name, so renaming the Wi-Fi has to re-send it. Asked for only through the home network, never on the stick's own Wi-Fi |
| `timeout=<minutes>` | Power-save timer |
| `channel=<n>` | Wi-Fi channel |
| `ap=true\|false` | Own Wi-Fi on/off. Stick Manager only allows "off" while the home network is connected |
| `sidelinken=true\|false` | Home-network mode on/off |
| `group=scan` | Start a Wi-Fi scan. Poll `GET ?group=scan` until it stops saying `<status>scanning</status>` |
| `group=saved&action=save&ssid=…&security=none\|wep\|wpa&password=<key bytes>` | Save a home network (see "Passwords are never sent as typed"). Hidden networks work too, by typing the name |
| `group=saved&action=delete&ssid=…` | Forget one |
| `group=saved&action=connect&ssid=…` | Join one now |

Replies: `<status>ok</status>`, `<status restart="pending">ok</status>`, `duplicate`, `full` (the saved list is
full), `notfound`, `locked` (busy, try again), `scanning`, `none`.

## Home network: what to expect

- With the web login on, everything over the home network asks for it (HTTP Digest, `qop="auth"`, realm = the
  stick's Wi-Fi name), `/settings.xml` included. On its own Wi-Fi nothing asks.
- Updating over the home network has been refused with 403. Updates and installs now check that the stick takes a
  write first, and every file replacement writes the new copy under a temporary name before touching the old one, so
  a refusal never leaves a file missing.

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
