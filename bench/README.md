# Bench server

A small server for bench pages: test pages the robot's phone opens over HTTPS on your own
network, whose results land straight in a folder on your computer. [server.mjs](server.mjs) has no
dependencies (Node 18+).

- It serves the files in `bench/pages/` (`/` is `index.html`). The page there now sends one test
  row and shows the server's answer.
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

## Tests

```bash
node --test bench/server.test.mjs
```
