# Benchmarks

All numbers measured on the target device: Raspberry Pi 4B, 4 GB, aarch64,
Raspberry Pi OS Bookworm, Node v22.22.2, `sharp.concurrency(2)`, idle machine.
Each figure is the median of 10 runs after one warm-up run.

Raw benchmark scripts: `docs/bench/bench2.js` (kept for re-running).

## 1. Which sharp / libvips combination

The recommended stack says "sharp for image processing. Verify arm64 prebuilds
install cleanly; fall back to apt `libvips-dev` if needed. Install libheif so
HEIC works."

The prebuilds **do** install cleanly (5 s, 17 MB) — but they cannot decode HEIC:

```
sharp 0.33.5 / bundled libvips 8.15.3
  sharp('landscape.heic').metadata()  -> OK   (heif 1600x1200)
  sharp('landscape.heic').toBuffer()  -> FAIL
     heif: Error while loading plugin: No decoding plugin installed
           for this compression format (11.6003)
```

Same failure with sharp 0.32.6 and its bundled libvips 8.14.5. HEVC decoding is
excluded from sharp's prebuilt libvips for patent reasons. Since HEIC is a hard
requirement (every iPhone photo), the "if needed" fallback condition is met.

Debian's own libvips **can** decode HEIC, because Debian links it against
`libheif1` + `libde265-0`, both already installed:

```
$ vips copy landscape.heic out.jpg
real 0m0.394s
```

### The three candidate routes

| | Route A | Route B | Route C |
|---|---|---|---|
| sharp | 0.33.5 | 0.32.6 | **0.31.3** |
| libvips | bundled 8.15.3 | bundled 8.14.5 | **Debian 8.14.1** |
| install | prebuilt, 5 s, 17 MB | prebuilt, 17 MB | from source, 51 s, 35 MB |
| HEIC | ✗ (needs `heif-convert` shim) | ✗ | **✓ native** |

Route B is dominated by A (same failure, older sharp) and was dropped.
sharp 0.32.0 needs libvips ≥ 8.14.2 and 0.33.x needs ≥ 8.15.3, so **0.31.3
(needs ≥ 8.13.3) is the newest sharp that accepts Debian's 8.14.1**.
`bookworm-backports` was checked and carries no newer libvips.

### Measured throughput, identical encoder settings

`mozjpeg: false` on both sides, so the two produce byte-for-byte comparable
output sizes — this is a like-for-like comparison, not a quality trade.

| workload | Route A (prebuilt 8.15.3) | Route C (Debian 8.14.1) | speed-up | output |
|---|---|---|---|---|
| 12 MP JPEG → 1920×1080 + thumb | 416 ms | **151 ms** | 2.75× | 44 KB both |
| 24 MP JPEG → 1920×1080 + thumb | 280 ms | **120 ms** | 2.33× | 48 KB both |
| HEIC → 1920×1080 + thumb | 488 ms (via `heif-convert` subprocess) | **394 ms** (native) | 1.24× | 43 KB both |

The gap is almost certainly aarch64 SIMD: Debian builds libjpeg-turbo with NEON
for this architecture, while sharp's prebuilt libvips ships a portable build.

### Security note, which points the same way

Route C's decoders (libvips, libheif, libde265, libjpeg-turbo) are Debian
packages on `bookworm-security` — the installed `libvips 8.14.1-3+deb12u3` is
itself a security update. They get patched by the machine's normal apt updates.
Route A's libvips is frozen inside an npm tarball and only changes when sharp
publishes a release, which nothing on this device does automatically.

### Decision

**Route C.** It is the fallback the specification named, it is the only option
that decodes HEIC without a subprocess shim, it is 2.3–2.75× faster on the
JPEG path that dominates real use, and its image decoders stay patched.

The cost is that sharp is pinned to 0.31.3 (2022) and the Pi must keep
`build-essential` + `libvips-dev` so `npm rebuild sharp` works. Both are
recorded in README.md under "Recovery".

## 2. mozjpeg on or off

Measured on a realistic 12 MP photograph (smooth gradients + film-grain noise,
5.5 MB source) rather than the flat synthetic fixtures, because JPEG entropy
coding behaves completely differently on the two.

| setting | median time | derived size |
|---|---|---|
| `mozjpeg: false` | **156 ms** | 139 KB |
| `mozjpeg: true` | 203 ms | 138 KB |

+30 % CPU for a 0.7 % size saving. Debian's libvips links libjpeg-turbo, not
mozjpeg, so the flag only enables the subset libjpeg-turbo implements and the
trellis quantisation that makes mozjpeg worthwhile is simply absent.

**Decision: `mozjpeg: false`.**

## 3. Ingest queue concurrency

See TESTING.md ("Upload while the slideshow is running") for the frame-timing
measurement that fixes the queue at concurrency 1 with `sharp.concurrency(2)`.
