# Photo Frame

A digital photo frame for a Raspberry Pi 4B on a 1920×1080 HDMI monitor, with
no keyboard and no mouse attached to it. Everything is done from a phone or a
laptop on the same wi-fi, by opening the frame's address in a browser.

```
http://192.168.86.44/
```

The Pi shows the pictures. The same page, opened from a phone, manages them.

- **No internet is needed.** The frame serves the LAN with no router config, no
  DHCP lease and no cloud account. It comes up on its own after a power cut.
- **Your photo files are never modified.** Not on upload, not by a date
  correction, not ever. Originals are stored byte-for-byte as they arrived.
- **Nothing is destructive without saying so.** Deletes are confirmed, and every
  metadata correction can be undone.

---

## Contents

1. [Using the frame](#1-using-the-frame)
2. [Fixing dates and places](#2-fixing-dates-and-places) — the JSON round-trip
3. [How it is put together](#3-how-it-is-put-together)
4. [Deploying a change](#4-deploying-a-change)
5. [Every file this project installs](#5-every-file-this-project-installs)
6. [Troubleshooting](#6-troubleshooting)

Related documents: **docs/benchmarks.md** (why the image pipeline is built the way
it is, measured on the target device) and **docs/metadata/PLAN.md** (the design
record for the metadata and location work, with the measurements behind each
decision).

---

## 1. Using the frame

Open `http://192.168.86.44/` from anything on the same wi-fi.

### Adding photos

Drag them onto the Photos tab, or use **Choose photos** / **Choose a folder**.
HEIC from an iPhone works. Videos are skipped with a note rather than failing
the batch, and a duplicate is recognised by content, so re-uploading the same
folder adds nothing.

Every photo is stored three times: the **original** exactly as uploaded, a
**1920×1080 derivative** that is the only thing the slideshow ever loads, and a
**400×400 thumbnail** for the grid. A 40 MP JPEG would take Chromium down with
it, which is why the slideshow never touches originals.

Uploading is safe to leave running. Paging through the library with **Load more**
while photos are arriving cannot duplicate or skip a row: the grid pages by a
cursor naming the last photo actually seen, not by a row offset that every new
insert would shift. New photos announce themselves with a "N new photos" banner
rather than re-sorting the grid under your finger.

When you choose files, the frame asks whether they should go into an album
before anything is sent. The album travels with the upload, so each photo is
filed as it lands — a phone that locks, or walks out of wi-fi, halfway through
still leaves what arrived in the right place.

### Choosing photos, and looking at one

- **Tap** a photo to select it; **shift-tap** another to take everything between
  them. **Select all N** takes everything the current filter matches, not just
  the page on screen.
- The **⤢ corner button** on a tile opens the photo full size, with arrow keys to
  walk the grid. Opening never changes what is selected.
- The open photo lists what the frame knows: the date shown and which of the
  four possible sources it came from, the place, the coordinates and how far the
  named place is, the camera, the lens and the exposure.
- **Details** shows the whole record as JSON — for one photo or for a whole
  selection. Every field is present whether or not the file filled it in, so two
  photos from different cameras diff cleanly against each other.
- **Add to album** shows how many of the photos in hand each album *already*
  holds before you choose, and can create a new album on the spot. A photo can
  never be in one album twice; what changed is that the frame now says so —
  "8 photos added to Germany 2026 · 22 were already there".

### Filtering, and what plays

The filter panel on the Photos tab narrows by album, year and month, a date
range, place, and filename. Filters combine, the active ones are always shown
with a one-click **Clear all**, and the filter lives in the address bar so a
refresh comes back to the same view.

The important part: **the filter is also what plays.** Narrow to "Germany,
August 2026", press **Start Slideshow**, and that is the slideshow. The grid and
the playlist are built by the same query, so the two cannot disagree. The
selection is stored in the database, so it survives a reboot.

### The slideshow

Photos advance on a timer you set. **Shuffle is a permutation, not a dice roll** —
the whole set is shuffled into an order and played to the end, so every photo
appears exactly once before any appears twice. Photos added or deleted mid-cycle
are folded into the part of the order not yet reached, so integrating them
cannot cause a repeat either. **Previous** walks back through what was actually
shown, not to a fresh random photo.

Touch the screen (or use the on-screen controls from a phone) for previous,
pause, next, **Manage Photos**, and **Exit to Desktop**.

### Captions

The date and place of each photo appear in the bottom-left corner. A photo with
no place shows just the date; a photo with neither shows nothing at all — no
empty box.

Settings → Captions controls this:

| Setting | What it does |
|---|---|
| **Show captions** | Master switch. |
| **Show the date** / **Show the place** | Either can be shown on its own. |
| **Repeats, in date order** | How hard a caption is restated across photos from the same day and place. |

The last one has three modes, because a run of forty photos from one afternoon
does not need the same words shouted over each of them:

- **Full caption every time**
- **Full when it changes, small after** — the default. The first photo of a new
  day or place gets the full caption; the rest of that run get a smaller, dimmer
  one.
- **Only when it changes** — full caption on the change, nothing in between.

In **shuffled** playback the full caption is always shown, whatever this is set
to: consecutive photos are unrelated there, so "it has not changed" would be
meaningless.

Every one of these takes effect on the monitor immediately, without restarting
the slideshow.

---

## 2. Fixing dates and places

Camera clocks are wrong. A camera that was never moved off home time, or that
lost its clock when the battery came out, stamps every photo of a trip with a
date that is off by hours, days or months — and a photo frame that sorts by date
then plays them in the wrong order and captions them with a lie.

The **Metadata** tab fixes that without SSH, without editing files, and without
touching the images.

> **Corrections live in the database only.** `exiftool` is never run in write
> mode on your photos. The EXIF the camera recorded stays readable forever,
> which is what makes every correction reversible.

### How a date is chosen

One rule, used everywhere — for ordering, filtering and the caption alike:

```
display_date  (your correction)
  else  EXIF DateTimeOriginal   (what the camera recorded)
  else  the GPS clock           (satellite UTC, in the timezone of the place)
  else  file modification time  (from the device that uploaded it)
  else  upload time
```

Fix a date and the running order fixes itself. In the Photos grid, a photo whose
shown date is a correction carries a small **date fixed** badge, and its tooltip
names both the corrected date and what the camera said — so a wrong correction
is discoverable rather than invisible.

The GPS clock sits *below* the camera's own date on purpose. Where a photo
carries both they agree to the second; where they disagree the camera is what
the photographer set, and re-dating a library on import is not the frame's
decision to make. Instead the open photo says so in plain words — "the camera
clock was about 6 hours behind the satellite clock when this was taken" — and
offers **Use the GPS time**, which is recorded as an ordinary correction and
undone by the same Undo as any other.

### Where a photo was

A photo from a phone knows where it was taken. The frame reads those coordinates
and turns them into a place name — "Bayreuth, Bavaria, Germany" — using a
gazetteer bundled with the app. **Nothing is sent anywhere.** It works on a
wi-fi with no internet, and your photographs' coordinates never leave the frame.

Locations follow the same shape as dates:

```
display_location  (your correction)
  else  the place the coordinates resolve to
  else  nothing at all
```

That one rule drives the caption on the monitor, the location filter and the
list of places the filter offers, so a trip captions and filters itself with
nothing typed in.

A place you type by hand still wins over the coordinates — it is the only way to
override a place at all, and without that you could never call a photo
"Grandma's house". But it can never quietly bury what the photo knows: where the
two differ, the open photo shows both and says so — "this photo's own
coordinates put it in Berlin, Germany, 2.7km from the middle of it; the place
shown was typed in" — with **Use the coordinates** as a one-tap correction that
Undo takes back. That is the case to watch for after importing a day-level
itinerary across a whole trip.

Photos with no coordinates — most cameras, all screenshots and scans — simply
have no place until you give them one. In this library that is the 640 Canon
files; the 146 iPhone photos resolved themselves into eleven places.

The gazetteer is GeoNames' `cities1000` (every populated place over ~1000
people, plus every administrative seat): 170,789 places in 3.1 MB, in
`app/geo/`, licensed [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
`scripts/build-gazetteer.js` rebuilds it from the published dumps.

### The round trip

1. **Export.** The Metadata tab exports the library's metadata as JSON. It takes
   **the set the Photos tab is currently filtered to**, and says how many records
   that is, so one album can be corrected on its own. **Copy to clipboard** or
   **Download as .json** work straight from the count - the JSON itself is only
   put on screen if you press **View the JSON**, because 700 records is ~200KB of
   text and a textarea holding that visibly stalls the Pi's own browser.
2. **Correct it.** Hand the JSON to an AI along with where you actually went, and
   ask for the same JSON back with `display_date` and `display_location` filled
   in.
3. **Paste it back** into the Import box and press **See what would change**.
4. **Read the diff.** Nothing is written yet. You get the number of photos that
   would change with old → new for each field, the records that matched no photo,
   and the ones already correct.
5. **Apply** — and if it was wrong, **Undo** puts back exactly what it replaced.

### The JSON format

One record per photo. Exported pretty-printed and ordered by filename, so two
exports diff cleanly.

```json
[
  {
    "filename": "IMG_6212.JPG",
    "id": 412,
    "exif_date": "2026-06-11 02:10:00",
    "display_date": null,
    "display_location": null,
    "gps_date": null,
    "gps_place": null,
    "albums": ["Germany"]
  }
]
```

| Field | Meaning |
|---|---|
| `filename` | The original filename as uploaded. **This is the match key.** |
| `id` | The frame's internal id. Used only if `filename` is missing. |
| `exif_date` | What the camera recorded. Never modified, and ignored on import. |
| `display_date` | The correction in force, or `null` if there is none. |
| `display_location` | Where the photo was taken, or `null`. |
| `gps_date` | The time off the satellite clock, in the photo's own timezone. Context only; ignored on import. |
| `gps_place` | The place the coordinates resolve to. Context only; ignored on import. |
| `albums` | Album names, for context. Ignored on import. |

`gps_date` and `gps_place` are exported because they are exactly what a
correction is judged against: a Canon file stamped `-05:00` next to an iPhone
file from the same afternoon that knows it was in Bayreuth at 13:55.

A corrected file to paste back needs only what changed:

```json
[
  { "filename": "IMG_6212.JPG",
    "display_date": "2026-08-12 10:41:31",
    "display_location": "Rhineland -> Berlin" },

  { "filename": "IMG_6213.JPG",
    "display_date": "2026-08-12 10:42:00",
    "display_location": "Rhineland -> Berlin" }
]
```

**Rules the importer follows**

- **Matching is on `filename`, not `id`** — an id can be dropped or renumbered on
  the way through a chat window; a filename is what you recognise. Matching is
  case-insensitive and tolerates a missing extension, so `img_6212` finds
  `IMG_6212.JPG`. `id` is used only when there is no filename at all.
- **An absent field and a `null` mean different things.** Leaving a field out
  means *leave it alone*, so a record carrying only a filename and a date changes
  only the date. `null` means *remove the correction* and fall back to the EXIF
  date. (`""`, `"none"` and `"unknown"` are also read as "remove it", because a
  model asked to blank a field often writes the word.)
- **Unknown fields are ignored.** Extra keys — a confidence value, a tour day, a
  note — cost nothing.
- **Dates are wall-clock time where the photo was taken.** `YYYY-MM-DD HH:MM:SS`
  is the canonical form; `YYYY-MM-DD` and an ISO `T` separator are also accepted.
  A trailing `Z` or an offset is dropped rather than applied — shifting the time
  would push a late-evening photo onto the wrong day, which is the exact error
  this feature exists to repair.
- **The payload may be a bare array**, or an object with a `records`, `photos`,
  `items` or `data` key. A fenced ```` ```json ```` block pasted straight out of
  a chat window is unwrapped too.
- **Nothing is applied until all of it checks out.** One bad date, one photo
  named twice, one filename matching two photos — and the whole import is
  refused, naming the offending values. Records that match no photo are reported
  but do not block: exporting one album and pasting it back against the whole
  library is a normal thing to do.

**Undo.** Every import that changed something is recorded with the previous
values of every photo it touched. The last 10 are listed on the Metadata tab
with their times and can be undone individually. **Clear all corrections** puts
every photo back to its camera date, and is itself undoable the same way.

After an import, the grid, the filter values, the sort order and the running
slideshow all update immediately — including the caption on the photo currently
on screen.

### The Germany trip

The library's 640 photos went through exactly this path. The camera's clock was
59 days behind, had a 12-hour AM/PM error, and was never moved off Miami time,
so every photo claimed to be from June. All 640 now carry their real August
dates and a day-level place from the tour itinerary.

The full per-photo report and the imported payload are kept on the device and
are not part of this repository.

---

## 3. How it is put together

```
photoframe/
  app/
    server.js          Fastify server; serves the UI, the API and the images
    routes/api.js      every HTTP endpoint
    lib/
      db.js            schema, migrations, managed indexes
      query.js         ONE place deciding which photos, in what order, from where
      library.js       listing, albums, deletion, disk usage
      state.js         server-authoritative display state, the shuffle cycle
      captions.js      what the caption says and how loudly
      metadata.js      the JSON round-trip: export, validate, preview, apply, undo
      pipeline.js      upload ingest: stage, hash, decode, derive, thumbnail
      exif.js          the whole EXIF record, always the same fields
      geocode.js       coordinates to a place name, offline
      place.js         the place and the satellite-derived time, for one photo
      backfill.js      reads the metadata of photos imported before it could
      settings.js      every setting, with the validation that guards the display
      kiosk.js         start/stop/inspect the on-screen Chromium
    geo/               the bundled gazetteer (GeoNames cities1000, CC BY 4.0)
    public/            the single-page UI (no framework, no build step)
  data/                the library: originals, derived, thumbs, photoframe.db
  scripts/             deploy.sh, kiosk.sh, launchers
  systemd/             unit files, sudoers rule, log rotation
  test/                unit, integration and on-hardware tests
```

Three decisions shape most of the rest:

**The server owns the clock.** The Pi's browser is a follower: it is told which
photo is current and which is next, and it crossfades. That is why a "next"
tapped on a phone is the same state transition the display already reacts to,
instead of a second source of truth to reconcile.

**One query builder.** The admin grid and the slideshow playlist go through the
same code in `query.js`. "Filter to Germany and press Start" is correct by
construction rather than by keeping two query builders in step.

**Pagination is keyset, never OFFSET.** Photos arrive while you are paging, and
every insert shifts an offset. A cursor names the last row actually handed out,
so an insert anywhere else cannot move the window.

**Derived facts are recomputed; corrections are kept.** A photo's place and its
GPS-derived time are worked out from the file every time it is read, so
improving the gazetteer improves the whole library on the next pass. What you
typed is never recomputed, never overwritten, and always wins.

### Tests

```bash
cd app && npm test          # unit + integration, on a throwaway database
```

On-hardware tests drive the Pi's real Chromium over the DevTools protocol —
viewport, screenshots, real page script — with the port enabled only for the run:

```bash
./test/hardware/with-cdp.sh test/hardware/steps.json /tmp/shots
```

---

## 4. Deploying a change

Develop on the dev machine; **never run an agent or a build on the Pi**. Deploy
is an rsync push over SSH:

```bash
./scripts/deploy.sh              # code, system integration, restart
./scripts/deploy.sh --code       # code only, no apt/systemd/desktop work
./scripts/deploy.sh --no-restart # deploy without bouncing anything
```

The upload queue lives in the server's memory, so restarting mid-ingest would
lose whatever has not been committed. `deploy.sh` **waits for the frame to go
idle** — nothing arriving, nothing queued, no open batch, confirmed twice — before
it touches the service, and re-counts the library afterwards to prove nothing was
lost. `--force` skips the wait, and is almost never what you want.

---

## 5. Every file this project installs

Nothing is written outside these paths, `/home/dannibar/photoframe/`, and
`/home/dannibar/legacy/` (a pre-install audit kept on the device).

**System units and configuration**

| Path | Purpose |
|---|---|
| `/etc/systemd/system/photoframe-server.service` | the server, on port 80 via `CAP_NET_BIND_SERVICE` rather than as root |
| `/etc/systemd/system/photoframe-kiosk.service` | the on-screen Chromium |
| `/etc/sudoers.d/photoframe` | five exact `systemctl` commands on the kiosk unit, nothing else |
| `/etc/logrotate.d/photoframe` | rotation for `~/photoframe/logs` |
| `/etc/systemd/journald.conf.d/photoframe.conf` | caps journal growth on the SD card |

**Desktop integration**

| Path | Purpose |
|---|---|
| `~/Desktop/photoframe.desktop` | full-screen launcher |
| `~/Desktop/photoframe-window.desktop` | windowed launcher |
| `~/.local/share/applications/photoframe*.desktop` | the same, in the applications menu |
| `/usr/share/icons/hicolor/*/apps/photoframe.png` | icons, 16–256 px |
| `/usr/share/icons/hicolor/*/apps/photoframe-window.png` | icons, 16–256 px |

**The project itself**

`/home/dannibar/photoframe/` — `app/`, `data/`, `scripts/`, `systemd/`,
`desktop/`, `docs/`, `logs/`, and the markdown files at the top level.

**Pre-existing files this project edited** (originals in `~/legacy/backups/`,
full reasoning in the on-device audit): `/boot/firmware/cmdline.txt` and
`/etc/lightdm/lightdm.conf`, to reach 1920×1080, stop the screen blanking, and
give the "Exit to Desktop" button a desktop to return to.

---

## 6. Troubleshooting

**The monitor is blank or stuck.** Settings → *Restart the display*, or from the
frame's own screen. It restarts Chromium without touching the server, the
library, or an upload in flight.

```bash
sudo systemctl restart photoframe-kiosk.service
```

**The page will not load from a phone.** Check the server is up. The frame does
not need the internet, but the phone must be on the same wi-fi.

```bash
systemctl is-active photoframe-server.service
curl -s http://localhost/api/health
journalctl -u photoframe-server -n 50 --no-pager
```

`/api/health` reports the version, the photo count, the queue depth and whether
an upload is in flight — it is what `deploy.sh` waits on.

**"Load more" says the list changed.** The filter or sort moved under a page that
was already open, so the cursor no longer refers to the same set. Reload the
list; this is reported rather than silently paging the wrong photos.

**A date is wrong on the frame.** Metadata tab. If a previous import caused it,
undo it there; the last 10 imports are kept.

**The frame went back to the desktop.** Someone pressed *Exit to Desktop*.
Double-click the Photo Frame icon, or use *Restart the display* from a phone.
A deliberate exit stays exited — systemd does not restart a unit it stopped
itself — while a Chromium crash is put straight back on screen.
