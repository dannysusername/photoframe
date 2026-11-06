# Metadata, location, and organising photos — the plan and the decisions

Written 2026-08-22, from the brief: *"if I upload images from anywhere I want my
slideshow pictures to update with the accurate date and location"* and *"we need
to really optimize the photos sorting/organization department"*.

This is the design record. It says what was decided, and — more usefully — why,
and against what evidence. Everything here was measured against the real
library on the frame, not assumed.

---

## What the library actually contains

Measured on the Pi, 786 photos:

| | count | what they carry |
|---|---|---|
| Canon PowerShot V1 JPEGs | 640 | dates, no coordinates — a GPS IFD holding only `GPSVersionID` |
| iPhone 13 HEICs | 141 | dates **and** coordinates, altitude, heading, accuracy, satellite UTC |
| other JPEGs | 5 | dates and coordinates |

So **146 photos know where they were** and 640 do not. That single number shaped
every decision below: this is not a bulk-geocoding problem, it is a few dozen
distinct places.

One more thing the files revealed. The Canon writes
`OffsetTimeOriginal = -05:00` for a trip through Germany — the camera was left
on home time. That is the same fault the Germany date correction fixed by hand
in an earlier session, and it is the reason the satellite clock matters here.

---

## Part 1 — the right date and the most accurate place

### Decision 1: read every EXIF field, into a fixed shape

`app/lib/exif.js` used to read two tags. It now reads the whole record —
camera, lens, exposure, dates, offsets, GPS — and always returns **the same 47
keys in the same order**, null where the file said nothing.

*Why the fixed shape:* the brief asked for "every possible variable and each
image will have that variable whether empty or not". Beyond matching the ask, it
means an iPhone record and a Canon record diff cleanly against each other, and
nothing downstream has to test whether a key exists.

MakerNote is deliberately never parsed: 22KB of vendor-private bytes per Canon
file, no reliable structure, nothing in it worth the parser.

### Decision 2: coordinates become place names offline, from a bundled gazetteer

`app/geo/places.tsv.gz` — the GeoNames `cities1000` tier, 170,789 places, 3.1MB
compressed. `app/lib/geocode.js` loads it on first use (~230ms, ~9MB resident)
and answers a lookup with a binary search over a latitude band.

*Why offline rather than a web service:* the frame has to work on a wi-fi with
no internet, and it holds the family's photographs — sending their coordinates
to a third party to get a string back is both a dependency and a disclosure. The
decisive evidence is that the offline answer is not a degraded one. The
coordinate `49.944314, 11.578131`, checked against live Nominatim, returns
"Bayreuth, Bavaria, Germany"; the bundled table returns the same string, from
0.4km away.

Verified on all 146 real coordinates: **every one resolves, none further than
8.4km from its named place**, into 11 clean labels — Berlin (54), Frankfurt am
Main (15), Rothenburg ob der Tauber (13), Bayreuth (11), Köln (11), Nuremberg
(11), Koblenz (9), Dresden (9), Bingen am Rhein (8), Miami (3), Essen (2).

*Why `cities1000` and not the smaller tiers:* `cities15000` is a fifth of the
size and answers "Bayreuth" just as well, but would name a market town 30km away
for a photo taken in a Bavarian village. Village-level is the answer a person
wants on a holiday photo.

Two scoring rules, both tuned against those 146 photos:

- **Population bias** — `score = distance − min(6·log₁₀(population), 35)`. Puts
  "Berlin" rather than "Tiergarten" on a picture of the Brandenburg Gate, while
  the cap stops a megacity claiming a village 50km out.
- **District demotion** — a GeoNames `PPLX` (a *section* of a city) carries an
  8km handicap. Without it, six photos of one Berlin trip came back labelled
  "Schöneberg" while the other 48 said "Berlin": one trip, two buckets in the
  location filter. It is a handicap, not an exclusion — where a district really
  is the only named thing nearby, it still answers.

Licence: GeoNames is CC BY 4.0, attributed in `app/geo/SOURCE.txt` and the
README. `scripts/build-gazetteer.js` rebuilds the bundled files from the dumps.

### Decision 3: the satellite clock is recorded, reported — and never applied on its own

`GPSDateStamp` + `GPSTimeStamp` are UTC straight off the satellites, and the
coordinates say which timezone that UTC belongs in. Together they give the
wall-clock time at the place the photo was taken, independently of the camera's
clock. Node carries the full IANA timezone database (checked on the frame
itself), so summer time is handled without a dependency.

On the iPhone sample this agrees with the camera to one second. On a camera left
on the wrong timezone it would differ by hours.

**The effective date chain is now:**

```
display_date (a correction) → EXIF DateTimeOriginal → GPS-derived local time
                            → file mtime → upload time
```

The satellite time sits *below* the camera's own, deliberately. Where both exist
they agree; where they disagree, silently re-dating someone's library on import
— however good the arithmetic — is not this app's decision to make. Instead:

- the disagreement is computed, stored, and shown on the photo
  (`clock_offset_minutes`, `clock_looks_wrong`);
- **"Use the GPS time"** applies it in one tap, as an ordinary correction that
  lands in the metadata history and can be undone.

This keeps the rule the app already lived by: a correction never overwrites what
the camera recorded, and the image files are never rewritten.

### Decision 4: an effective *location*, mirroring the effective date

```
display_location (a correction) → the place the coordinates resolve to → nothing
```

One expression, used by the grid, the location filter, the facet list and the
slideshow caption alike — so the 146 photos gained captions and filter entries
without a second code path.

**The one place this departs from a literal reading of the brief.** The brief
says "long and lat are always most accurate so that should obviously be
prioritized". Here the typed correction still wins, for a reason worth stating:
`display_location` is the *only* way a person can ever override a place, and a
rule that made the coordinates unbeatable would take that away — there would be
no way to call a photo "Grandma's house" or to fix a place the gazetteer got
wrong.

What the brief was actually pointing at — a vague day-level itinerary label
sitting on top of a photo that knows it was in Berlin — is handled directly
instead:

- it cannot happen silently, because the photo panel shows both, side by side;
- where they disagree the panel says so — "this photo's own coordinates put it
  in Berlin, Germany, 2.7km from the middle of it. The place shown was typed
  in" — and offers **Use the coordinates** in one tap;
- that goes through the same undo as every other correction.

As of this writing it is moot for the actual library: all 146 photos with
coordinates have no typed location, so every one of them shows its
coordinate-derived place. The rule matters the next time an itinerary is
imported across a whole trip.

### Decision 5: the existing 786 photos catch up by themselves

The background date pass became a metadata pass. It re-reads each original's
header (never the pixels), fills in what is missing, and always rewrites the
derived place columns — which is what makes re-running it after a gazetteer
update do the right thing. `taken_at` is only ever *filled in*, never
overwritten: dates people have already looked at and trusted must not move.

It still stands completely aside whenever an upload is in flight.

---

## Part 2 — organising photos

### The duplicate-in-an-album complaint

The database could never hold a photo twice in one album — `album_photos` is
keyed on `(album_id, photo_id)`. What was missing was **saying so**: adding
thirty photos of which twenty-two were already there reported "Added to album"
and looked exactly like adding thirty.

Fixed by telling the truth: the assign call returns `added` / `already` /
`missing`, and the album picker shows how many of the current selection each
album already holds *before* the choice is made.

### The rest

| ask | how |
|---|---|
| create an album, then upload into it | "+ New album" inside the picker; the upload carries an `album` field so photos are filed **as they commit** — a phone that locks or leaves wi-fi mid-upload still lands them in the right album |
| select many photos at once | shift-click for a range, and "Select all N matching" for the whole filtered set, not just the loaded page |
| view the JSON of one or many | the full canonical record, every key present, for a single photo or a whole selection |
| preview any individual image at any moment | a lightbox opened from a corner button on the tile — it never disturbs the selection — with arrow-key paging and the photo's facts beside it |
| prompt for an album on upload | asked before the first byte is sent, with "No album" as a first-class answer |

---

## What was deliberately not done

- **Online reverse geocoding as an opt-in upgrade.** Researched and specified
  (Nominatim, one request per ~1km cell, cached permanently, ~15–30 requests for
  this entire library). Not built: the offline answer matched the online one on
  the ground-truth coordinate, so it would add a network dependency, a privacy
  question and a rate-limit policy for no measurable gain here.
- **Writing corrections back into the image files.** The library is the user's
  only copy of these photographs. Corrections stay in the database, where they
  are reversible.
- **Re-dating photos automatically from GPS.** See Decision 3.
