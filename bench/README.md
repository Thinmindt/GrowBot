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

### AR beside the front camera: `/ar-camera.html`

Can Chrome on the phone run an `immersive-ar` session (which tracks with the back camera) while the
page keeps the front camera open, and stay visible and on pace? The page copies what the GrowBot
app does to keep a walk alive: the front camera at about 320x240 with both of the app's reads of
it, `devicemotion` with the walk's finite check, the walk's 40 ms deadline loop, a
`requestAnimationFrame` loop and a wake lock (`?ear=1` adds the microphone and its tap, for a robot
that walks with the ear on). It connects to no robot.

1. Hold the phone out of the case, screen toward you, back camera on a room with some texture
   (AR needs something to track). Keep the page in front the whole time.
2. Open `https://<machine>.<tailnet>.ts.net/ar-camera.html` in Chrome. The top line shows the
   version and whether `immersive-ar` is supported.
3. Tap **Start**, allow the camera, then tap once for each run when the page asks. About 11
   minutes of runs: a warm-up with AR, five AR runs alternating with five without (25 s each),
   two runs without AR that load the page on purpose (a 30 ms stall every 210 ms, a 60 ms stall
   every 500 ms), and one 5-minute AR run. If AR will not start beside the front camera, the page
   asks for one more tap and tries the other order: camera off, AR, then the camera.
4. Each run's row is saved on the phone (it survives a reload) and sent to the results folder; the
   rows list shows the server's answer per row. **Copy rows** copies them all, for any row the
   server did not save. **Start over** clears the phone's rows; the server's files stay.
5. At the end the page shows the verdict: (b) passes; fails on the camera; a setup failure (the
   overlay was not granted); a rerun of the AR runs with a lighter XR callback, which the page
   then asks for; or rows to send to Fathom, with the reason.

Two options, for reruns the verdict asks for: `?secs=` sets the run length (25 s unless given,
for example `?secs=40`), and `?stall=` the light stall (30 ms unless given, for example
`?stall=35`; keep it under 40 ms). The verdict names the value to beat. Open the address with the
option, tap **Start over**, and run the series again: the page never reruns a run whose row it
already holds.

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
