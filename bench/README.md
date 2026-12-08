# Bench server

A small server for bench pages: test pages the robot's phone opens over HTTPS on your own
network, whose results land straight in a folder on your computer. [server.mjs](server.mjs) has no
dependencies (Node 18+).

- It serves the files in `bench/pages/` (`/` is `index.html`). The page there sends one test
  row and shows the server's answer. The bench pages are listed under [Bench pages](#bench-pages).
- It takes one write: `POST /results` with a run's rows as JSON. Each write becomes a new file in
  the results folder, named by the server (`<time>-<random>.json`), written under a temporary
  name and then renamed.
- Everything else is refused: any other path or method, `OPTIONS`, a Content-Type other than
  exactly `application/json`, an Origin other than the bench's own (or none), a body over 256 KiB
  or with no Content-Length, and any write that would take the folder past 50 MiB (move old files
  out of the results folder to make room; no restart needed). Nothing in the results folder is
  ever served.
- It listens on 127.0.0.1 only. HTTPS comes from [Tailscale Serve](https://tailscale.com/kb/1242/tailscale-serve),
  which only devices on your tailnet can reach. Never use Funnel, which is public.

## Run it

1. Install Tailscale on the computer and the phone, and in the admin console turn on MagicDNS and
   HTTPS Certificates. The computer's name goes into the public Certificate Transparency log, so
   pick one that says nothing about you.
2. Start the server, with the address the phone will open as its origin:

   ```bash
   BENCH_ORIGIN=https://<machine>.<tailnet>.ts.net BENCH_PORT=8790 BENCH_RESULTS_DIR=~/bench-results node bench/server.mjs
   ```

   `BENCH_DIR` (default `bench/pages`) is optional.
3. On the computer that runs Tailscale:

   ```bash
   tailscale serve --bg http://127.0.0.1:8790
   tailscale serve status      # shows https://<machine>.<tailnet>.ts.net -> the bench; no Funnel
   ```

   If the server runs in WSL2 (NAT mode) and Tailscale on Windows, this still works: WSL forwards
   a port it listens on at 127.0.0.1 to Windows' 127.0.0.1. Use `127.0.0.1`, not `localhost`,
   which Windows may resolve to `::1`. To stop serving: `tailscale serve reset`.
4. On the phone, with Tailscale on, open `https://<machine>.<tailnet>.ts.net/` and tap the button.
   A `Saved, 201` line means the row is in the results folder.

To keep it running on Linux, a systemd user unit:

```ini
[Unit]
Description=GrowBot bench server (behind tailscale serve)

[Service]
Environment=BENCH_ORIGIN=https://<machine>.<tailnet>.ts.net
Environment=BENCH_PORT=8790
Environment=BENCH_RESULTS_DIR=%h/bench-results
ExecStart=/usr/bin/node %h/GrowBot/bench/server.mjs
Restart=on-failure

[Install]
WantedBy=default.target
```

## What it logs

One JSON line per request: method, URL, status, the Host and Origin it arrived with, and
`forwardedFor`, the `X-Forwarded-For` header. Serve is expected to put the caller's tailnet address
there (check it on the first real request). It is a claim, not proof: a process on the computer
that reaches the port directly can send any value. Nothing from the body is logged. A page that
fails to read logs a `read failed:` line instead. If the first request through Tailscale is refused as
`Forbidden host`, the logged `host` shows what Serve passed on.

## Bench pages

### The camera read while AR has no pose: `/ar-camera.html`

The first version of this page (`8f7ec35ebadd`, at commit `ba2e836`) showed that Chrome on the
phone runs an `immersive-ar` session (which tracks with the back camera) beside the page's own
front camera, on pace while AR tracks. While AR had no pose, the page's 2.5 s camera read stalled
the walk's tick. This version finds which step of the read stalls, and whether skipping a read
removes the stall.

The page copies what the GrowBot app does to keep a walk alive: the front camera at about 320x240
with both of the app's reads of it (a 48x36 read every 250 ms, a 320-wide JPEG every 2.5 s),
`devicemotion` with the walk's finite check, the walk's 40 ms deadline loop, a
`requestAnimationFrame` loop and a wake lock (`?ear=1` adds the microphone and its tap, for a robot
that walks with the ear on). It connects to no robot. Each row also logs:

- each read's start and step times: canvas reset, `drawImage` and `toDataURL` for the JPEG;
  `drawImage`, `getImageData` and the `FaceDetector` call (null where the browser has none) for
  the small read, with its brightness;
- the hold: the run's peak rotation rate, how far gravity's direction moved, and the dimmest small
  read. A row past a threshold (5 deg/s, 3 degrees, brightness under 20 of 255; on screen, and set
  in the module before the series) is flagged, kept ungraded and run once more. A rerun flagged
  too ends the series: the setup is off;
- real and emulated poses counted apart, and the time of each pose lost and regained.

The series, about 17 minutes, one tap a run, the phone on a mount in one spot with the room lamps on:

1. **nudge**, 20 s, no AR: nudge the phone once, about 10 s after the tap. Ungraded; it must be
   flagged for motion, or the thresholds would miss handling.
2. Four AR runs with the back lens capped, 60 s each: both reads on (the positive control), the
   JPEG read off, the small read off, both off.
3. **textured-off**, 60 s: AR with the back lens uncapped, facing a textured scene, both reads off
   (tracked AR's own baseline, logged, not graded).
4. Five runs without AR (60 s each), the controls; then the two stall runs without AR that show the
   bench catches a known load (25 s each: a 30 ms stall every 210 ms, a 60 ms stall every 500 ms).
5. **long**, 5 minutes: AR uncapped, facing the textured scene, both reads on.

Open `https://<machine>.<tailnet>.ts.net/ar-camera.html` in Chrome. The top line shows the version,
whether `immersive-ar` is supported, and the hold thresholds. Tap **Start**, allow the camera, then
tap once for each run; the status line names the next run and how to set up for it. Each run's row
is saved on the phone (it survives a reload; each version keeps its own rows) and sent to the
results folder; the rows list shows the server's answer per row and any flag. **Copy rows** copies
them all, for any row the server did not save. **Start over** clears the rows of every version of
this page on the phone; the server's files stay. growbot-13's rows, saved under the key with no
version, are not touched. The page shows and copies only its own version's rows, so before a new
version is served, check that every row says the server saved it, or tap **Copy rows**: a later
Start over clears an older version's unsaved rows with the rest.

The results folder holds every version's rows, growbot-13's (`8f7ec35ebadd`) among them, and some
ids repeat across versions. Select a series by `version` and grade each run by `key`: a flagged
first try keeps its `id`, and its graded rerun is saved under `<id>-rerun`.

The verdict, in this order:

- To Fathom, with the reason, when the bench cannot decide: a run flagged twice; a nudge not
  flagged for motion; an AR run whose front camera stopped or was not back, whose motion was not
  back 5 s after AR ended, whose overlay was not granted, that hid, or whose session ended early; a
  tracked run with no real pose within 5 s, or none in its graded window; the
  controls failing their same-arm check; a stall run the pace rules missed; a pose of any kind with
  the lens capped; a covered run with both reads on that did not stall at every JPEG read (a tick
  more than 20 ms late within 150 ms of the read's start) or did not fail pace.
- **(b) fails** when none of the covered runs with a read off keeps pace against the controls.
- **(b) passes** when one does, stated with its cost: the eye's reads skipped while AR has no pose.
  Unless the 5-minute run's time with a real pose fails pace against the controls, which goes to
  Fathom. A pose lost in the 5-minute run is listed as a finding for growbot-8, not a fail.

Two options, for reruns the verdict asks for: `?secs=` sets the 60 s run length (for example
`?secs=90`), and `?stall=` the light stall (30 ms unless given, for example `?stall=35`; keep it
under 40 ms). The verdict names the value to beat. Open the address with the option, tap **Start
over**, and run the series again: the page never reruns a run whose row it already holds.

How the runs are judged is in [ar-camera.mjs](pages/ar-camera.mjs), with no I/O; the page does
the camera, sensors, AR session and storage. Every window starts 5 s after the AR session starts,
or 5 s after the tap without AR. The version on screen and in each row is the start of the
SHA-256 of the page and the module:

```bash
cat bench/pages/ar-camera.html bench/pages/ar-camera.mjs | sha256sum | cut -c1-12
```

## Tests

```bash
node --test bench/*.test.mjs
```
