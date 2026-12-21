# Ideas: what else the stick could do

Roughly ordered by how much I think you'd get out of each one. "Easy" means a StickOS app like Notes. "Needs a
phone app" means a web page served over plain HTTP can't do it.

## Apps

1. **Family drop box** (easy). A folder per person plus a shared one. Anyone at home drops a file from their phone and
   it shows up for the others, like AirDrop for every phone and laptop at once. It works because everyone reaches the
   stick through the home network.
2. **House manual** (easy). A Markdown wiki for the home: appliance manuals (PDF), warranties, receipts, paint colours,
   circuit-breaker map, guest Wi-Fi details, and Home Assistant notes and recovery steps. It's still readable when
   the internet or Home Assistant is down, which is when you need it.
3. **Document and receipt scanner** (easy). Use the phone camera through `<input capture>` (this works over HTTP),
   crop and straighten the shot, save it as a PDF in the house manual, and tag it with a date and an amount.
4. **Photo frame** (easy). Full-screen slideshow for an old tablet or phone on the wall. It reads the Photos library,
   keeps the screen awake and shows a clock.
5. **Kids' travel kit** (easy). Offline movies, an e-book reader (EPUB) and a few games, using the stick's own Wi-Fi in
   the car with no internet.
6. **Encrypted locker** (medium). Encrypt any file on the card with a password, reusing Vault's crypto. For ID scans and
   tax papers that shouldn't sit on the card in plain sight.
7. **Storage analyzer and duplicate finder** (medium). A map of what's filling the 1 TB card, plus duplicate photos
   found by size and then hash.
8. **Shared lists and calendar** (easy). Shopping list, chores, and an `.ics` family calendar that other calendar apps
   can subscribe to while on the home network.
9. **ESP32 data logger** (fits your work). ESPHome or ESP32 devices `PUT` a CSV line to the stick every few minutes
   (temperature, power, door events), and a StickOS app charts it. That gives you local, offline history with no cloud
   and no SD card on each device.

## Bigger developments

1. **Phone app: built** (see [mobile/README.md](../mobile/README.md)). Still to add: true background auto-backup of
   the gallery, and Chromecast. The original idea was a small Android app, the real replacement for what SanDisk shipped,
   because it can do the things a web page can't:
   - true background auto-backup of the gallery
   - finding the stick on the home network by mDNS (`_airstash._tcp`)
   - Chromecast casting (Cast needs a secure page)
   - the web password (Digest)
   - a home-screen shortcut that works on either network
2. **Use the stick as a WebDAV drive for other tools.** rclone, Windows "map network drive" and Home Assistant's WebDAV
   backup location may all work, because the firmware speaks PROPFIND/PUT/MKCOL/MOVE. Worth one evening of testing:
   Home Assistant backups landing on the stick would be handy.
3. **Web password support.** Once your diagnostics file shows the Digest realm, Stick Manager can set a password for the web
   pages, not just the Wi-Fi. That matters if the stick sits on your home network.
4. **Offline launcher cache.** Keep app files in the phone's IndexedDB so the launcher opens instantly and doesn't hit the
   stick for every page. This helps with its Wi-Fi drops.
5. **Card search.** Reuse the library scan to index every file name, so you can search the whole card in a second.
6. **Firmware research (long shot).** `wfd2050s.df3` is the last firmware. Working out its format would show what
   else the web server accepts, and maybe fix the delete crash. It's risky and needs a spare stick.
7. **Public catalog.** Let other owners of these sticks submit apps to your catalog through pull requests.
