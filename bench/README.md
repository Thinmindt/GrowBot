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
   which Windows may resolve to `::1`. To stop serving: `tailscale serve --https=443 off`.
   (`tailscale serve reset` would clear every other serve rule on the computer too.)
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

## The watch filter

[watch-filter.mjs](watch-filter.mjs) is a script of its own, run once a day. It takes
Sprout's walk recordings, which the creature origin puts in its raw folder ([Walk
recordings](#walk-recordings)), and what else the page downloads on the phone, and writes a cut-down
copy for an agent seat that learns from Sprout's play:

- **In (the raw folder):** walk files (one `imu-walk-<n>-<time>.json` per walk or spin), soul snapshots (`growbot-soul-snapshot.json`, from the MIND tab), and journal rows (a JSON
  array of the page's `{t, e, ...}` rows, for a journal feed that does not exist yet). Files are told
  apart by what is in them, not by name. `?imulog=act` and `?imulog=still` files are refused whole.
  A walk that is there twice, as a stored file and a download, counts once, by its number and start time.
  The raw folder holds the person's words in clear (the snapshot keeps the last exchanges and a day
  log), so it must sit where no seat can mount it.
- **Out (the output folder):** one `session-<n>.jsonl` per page load, `unanchored.jsonl`, and
  `runs.jsonl`, one summary line per run. Every string in them is a word from the script's own
  tables and every number passed a range check; nothing is copied from the input. These come out
  `other` when the tables have no word for them: a walk file's `gait` and `end_why`; on journal rows,
  `gait`, `kind`, `post`, `adapter`, `reason`, `walk`, `why` (except on `ladder_drop`), and `r` on a
  `move_end` of kind `recover`. Any other value outside its list, range or shape, `ladder_drop`'s
  `why` and an `r` on any other move included, is dropped and counted, as is any key the script does
  not keep. Three are not counted: a `dir` outside the fold comes out `""`, a plan whose `for` matches
  no want gives `wi` -1, and a walk header's `walk`, `gain`, `wheels`, `dropped_imu` or `dropped_pose`
  that the page leaves `null` is left out.
- **Times** are seconds from the session's start. A session is one page load: a walk file's load is
  its anchor's wall time less its page time, and its samples are already timed from the load. A
  snapshot or journal row goes to the latest load with a walk file before it, within 14 days. That may
  be an earlier load than its own, since a load with no walk file
  leaves no trace, so a large `t_s` on a snapshot can mean a later visit. With no such load, a row goes
  to `unanchored.jsonl` with no time. No wall-clock time is written. Session numbers are kept across
  runs in `.watch-filter-state.json` in the raw folder; a run stops if that file is there and
  unreadable. Deleting it numbers sessions from 1 again, over the old files, so move those aside first.
- **Raw files are deleted after 14 days**, by their file times, at the end of the next run that
  succeeds. Until one of a session's raw files is that old, each run rewrites the session's file from
  its raw files, so a fix to the tables is applied by running it again. The run that finds one that old
  writes the session's file for the last time, with all its raw files still there, and keeps it as it
  is after. `late_rows` counts the rows of such sessions that a run reads again, written before or
  not, on every run until their raw files are gone. A snapshot written to a session before its own
  load's walk file arrived stays there once that session is kept. It shows again in its own session
  only if its raw file is still there when that walk file arrives.
  `unanchored.jsonl` is rewritten on every run, so its rows go when their raw files do. A folder or
  link in the raw folder is counted as an `unknown` file on every run and left as it is: nothing in
  it is read or deleted, so it is removed by hand.

What each row holds:

| `type` | Fields |
|---|---|
| `session` | `session`, `tables` (a label for the page files the tables were read from, below), `walk_files`, `walk_first`, `walk_last`, `walk_gaps` (walk numbers below the last with no file) |
| `walk` | `walk` (its number in the load), `gait` (`forward`, `spin_left`, `spin_right`, `screen_backward`, else `other`; a saved walk is `forward`), `end_why`, `gain`, `wheels`, `cal`, `dropped_imu`, `dropped_pose`, `imu` and `pose` as rows of `imu_fields` and `pose_fields` |
| `snapshot` | `wi` (which want the plan serves, by index, -1 if none), `steps` (`family` by the page's keyword lists, `done`, and for a done step `proof`: `sensor` or `claim`), `longing`, `fun` |
| journal rows | `move_end`, `walk_start`, `walk_end`, `gait_abort`, `custom_walk_fallback`, `ladder_set`, `rung`, `rung_no`, `ladder_drop`, `goal_self`, `goal_swap`, `think` (`gd` only), `reflex_fire`, `recover_end`, `recover_auto_outcome`, each with the fields in `ROWS`. Every `dir` is folded to `fwd`, `back`, `left`, `right` or `""`; a walk's id is never written, only `walk` from its sha (a stock walk's name, else `custom_walk` or `other`) |

The summary line counts files by kind, refused files, rows written and late rows. It counts rows
dropped by row type, with `unknown` for any type the tables do not name, and values dropped
(`dropped_values`) or written as `other` by row type (`walk` and `snapshot` for the files) and field.
Dropped keys are counted by place: a journal row's type, or where the key sits in a walk file (`walk`
beside the header, `walk_header`, `walk_anchor`, `walk_cal`) or a snapshot (`snapshot` at the top,
`snapshot_goals`, `snapshot_ladder`, `snapshot_rung`, `snapshot_fun` for a `funLog` entry).
`dropped_listed` names each dropped key that is exactly one on the script's key list for its place
(`KEY_LIST`), with its count; `dropped_unlisted` counts every other dropped key by place, never by
name. The list holds the keys the page writes and the script drops, read from the page's code, each
citing the line that writes it: the walk header's eight and the snapshot's at each level. Journal rows
have no list yet, so all their dropped keys are unlisted. A rise in a place's unlisted count says the
page writes a key nobody has decided on.

The tables and the key list were read from six files, so a code the page adds later shows up as a rise in
`other`. The script stores each file's git content id as it was then (`FROM_FILES`). A test compares those
ids with the files at HEAD and names each file that differs (`visual-memory.js` is on the list for its
compare function, which picks the model that picture compares run on). To see what changed in a file since,
run `git diff <content id> HEAD:<file>`. Then read the tables and the key list again, and only after that
store the new id, from `git rev-parse HEAD:<file>`.

`tables`, in the summary and on each session row, is a short label worked out from the six ids: `t` and
eight hex digits. It changes when any id does, so rows with the same label were made with tables read from
the same files. Rows from before the label hold a commit id there instead, eight hex digits with no `t`:
the lines already in `runs.jsonl`, and the sessions already written for the last time. Every other session
is rewritten on each run, so it gets the label on the first one.

The fork has no CI, so the test catches a change only when someone runs it; the pull request template asks
for it on any change to `app/` or `policies/index.json`. The phone runs the
deployed page, not this fork, so on the live feed the unlisted counts by place are the only sign that
the page writes something new. A failed run prints only `watch filter failed`, since an error message
can quote a raw file. Raw files are deleted last, after the session files, the state and the summary line are
written: a run that fails before then deletes none, and one that fails partway through deleting
keeps what it wrote, and the files it had already deleted stay gone.

Make the output folder first; the script will not make it, so a wrong path fails. Run it once a day
at a set hour, not when files arrive: the output files' times are visible wherever the folder is
mounted, and a run on arrival would show when someone was playing. A daily run still shows which
day a session's file first appeared.

```bash
node bench/watch-filter.mjs <raw folder> <output folder>
```

## The creature origin

[origin-server.mjs](origin-server.mjs) serves GrowBot's page, `app/` unchanged, from an origin the
operator holds instead of growbot.dev, and answers the page's `/api` calls on this computer. Like the
bench server it has no dependencies, listens on 127.0.0.1 only, and sits behind Tailscale Serve,
on its own HTTPS port. Never Funnel.

**The origin rule.** The page turns redaction off when its host name is `localhost`, `127.0.0.1` or
ends in `.local` (`app/v3/next.html:690`). So the server will not start unless `ORIGIN_URL` is https
and its host name is none of those. Never open the page on the computer at a localhost address,
either: the server refuses that Host anyway. A tailnet name with a port keeps redaction on.

**Run it.** The brain runs on the operator's own OpenRouter API key, with credits on the account and
a spend limit set on the key itself, which is one of the few bounds on what the brain can spend. The
key lives outside the repository. It goes to the server's environment alone, as `OPENROUTER_API_KEY`,
never into a plain file or the shell's exported environment. By hand, read it into a plain shell
variable, hand it to the one command, and unset it after; as a service, it is sealed in a systemd
encrypted credential ([Always on](#always-on), below). Without it the server will not start (the old
`MAMMOUTH_KEY` is not read).

```bash
read -rs k
OPENROUTER_API_KEY="$k" ORIGIN_URL=https://<machine>.<tailnet>.ts.net:8443 ORIGIN_PORT=8791 ORIGIN_STORE_DIR=~/growbot-origin-store \
WHISPER_URL=http://127.0.0.1:8178/inference node bench/origin-server.mjs
unset k
```

Optional: `ORIGIN_APP_DIR` (default `app/`), `ORIGIN_THIRD_PARTY_DIR` (default `bench/third-party/`,
git-ignored), `ORIGIN_BRAIN_MAP` (default [origin-brain-map.json](origin-brain-map.json), the brain's
list of slugs, below), `DREAM_ART_PAINTER` (the dream painter when none is picked, below),
`ORIGIN_WALK_DIR` (where walk recordings go; unset, none are made, [below](#walk-recordings)). Then, on the
computer that runs Tailscale, next to the bench's mapping on 443:

```bash
tailscale serve --bg --https=8443 http://127.0.0.1:8791
tailscale serve status
```

The page needs `/` and `/move` at the root, which is why it has a port of its own. Storage is per
origin, so the address is the creature's home: changing the name or the port later means copying the
creature again.

**The ear** at `WHISPER_URL` is [whisper.cpp](https://github.com/ggml-org/whisper.cpp)'s server at commit
`c331e9ca30b539cb5104150cabd654b6d6cd011c`, built with CUDA and run on the GPU with `ggml-large-v3-turbo.bin`
and Silero voice detection (`--vad`). Under WSL the CUDA toolkit comes from NVIDIA's WSL-Ubuntu repository
(toolkit 13.3 here), with no Linux display driver: the card is reached through the Windows driver.
Installed as user units, it starts on the first hearing call and stops after 10 idle minutes
([The ear on demand](#the-ear-on-demand), below).

The detector cuts silence and noise out before whisper sees the clip. Without it, turbo heard a clip of digital
silence as " Thank you."; with it, silence and each of twelve synthetic noise clips (room tone, fan, breath, taps,
cough, mains hum) come back as empty text with no segments. On sixty LibriSpeech test-other clips (1,064 words) it
got 41 words wrong clean and 111 under synthetic fan noise at 5 dB, against medium.en's 49 and 123, too few clips
to call either better; it answered in about 0.2 s through the origin on an RTX 4070 Ti, holding about 3 GB of the
card. The detector runs at whisper.cpp's defaults (threshold 0.5, 250 ms of speech at least). On twenty generated
one-word clips turned down 20 dB, 5 came back wrong with it (1 empty, 4 another word, such as "job" for "Stop")
against 1 with turbo alone; turned down 30 dB, 9 (5 empty, 4 another word) against 1. An empty answer is not
heard (see below); a wrong word reaches the creature as speech. How often either happens with a real microphone has not been
measured. An empty answer has no `no_speech_prob` for the page's
silence gate to read (`app/v3/next.html:3163-3165`, which lets it through), so the page shows its "…didn't
catch that" for it (`:3309`). At this commit the segments carry `no_speech_prob`, `avg_logprob`, `start` and
`end`, but no `compression_ratio`, so the page logs `cr` as null.

```bash
git clone https://github.com/ggml-org/whisper.cpp && cd whisper.cpp
git checkout c331e9ca30b539cb5104150cabd654b6d6cd011c
bash models/download-ggml-model.sh large-v3-turbo
bash models/download-vad-model.sh silero-v6.2.0
cmake -B build-cuda -DGGML_CUDA=1 -DCMAKE_CUDA_ARCHITECTURES=89
cmake --build build-cuda -j --config Release --target whisper-server
env OMP_THREAD_LIMIT=1 build-cuda/bin/whisper-server -m models/ggml-large-v3-turbo.bin --vad -vm models/ggml-silero-v6.2.0.bin \
  --host 127.0.0.1 --port 8178 -t 8 -fa
```

Without `OMP_THREAD_LIMIT=1`, whisper's voice detection slows by about 0.75 s a clip within its first 20 or so
calls, until whisper restarts. Leave it off the CPU build below: with it, an 11 s clip took 14 s instead of 3 to 4 s.

Two ways back, each a one-line command that replaces the two-line `whisper-server` command above. `medium.en` on the GPU (download it the same way) answers
silence with `[BLANK_AUDIO]` and a `no_speech_prob` above the page's 0.6 gate:
`build-cuda/bin/whisper-server -m models/ggml-medium.en.bin --host 127.0.0.1 --port 8178 -t 8 -fa`. The CPU
build, built the same way without `-DGGML_CUDA=1` into `build/`, with `small.en` (about 3 s a clip on 8 CPU
threads): `build/bin/whisper-server -m models/ggml-small.en.bin --host 127.0.0.1 --port 8178 -t 8 -fa`. Leave
`--convert` off: it writes each clip to a temporary file.

**What it serves.** `/` and `/move` are `app/v3/next.html`. Any other path is looked up, query
dropped, in `app/` and then in the third-party folder, laid out by site path (`v3/mespeak.js`,
`v2/en-us.json`, `vendor/mediapipe/...`, `fonts/departure-mono.woff2`, and for the on-phone speech
judge `ml/ort.min.js` with its wasm files and `ml/silero_vad.onnx`; see `app/README.md` for each
file's source and licence). Everything else is a 404: start with the folder empty and the log lists
what the page asks for. Every file it serves carries `Content-Security-Policy: script-src 'self'
'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' blob:; worker-src 'self' blob:`, which keeps the page's
own scripts and blocks the third-party tracker it loads (`app/v3/next.html:20`), and
`Referrer-Policy: same-origin`. Fonts, styles, fetches, the relay socket, camera and microphone are
not limited. No build id is sent, so the page never reloads itself for one.

**The guard**, before any routing: the Host must be the one in `ORIGIN_URL`, port included; every
request other than GET or HEAD must carry `ORIGIN_URL`'s origin as `Origin` (none, or `null`, is
refused); and a GET that names an Origin must name that one.

**What it answers under `/api`.**

| Path | Answer |
|---|---|
| `GET /api/config` | `{ok, fast, active, dream, fallback, fe: 2, da, painter, walklog, vmcompare, updatedAt}`, every lane `google/gemini-3.8-flash`, `fe` 2 the page's fast ear, which sends your words to whisper about 0.8 s early, in the pause that ends a sentence (off for every phone with `fe: 0`, from its next load; for one phone with `?fastear=0` in the address, which a Home Screen app has no bar for), `da` 1 while there is a dream painter and 0 when it is off, `painter` the dream painter and the painters a pick may name, for the phone's settings screen ([The painter dial](#the-painter-dial)), `walklog` 1 while `ORIGIN_WALK_DIR` is set and 0 when it is not ([Walk recordings](#walk-recordings)), `vmcompare` `same`, which keeps picture compares on the waking model, `updatedAt` the server's start. Never `raw`, `bld`, `wall`, `fishwa` or `fellBack`. |
| `POST /api/device` | a new random token and device id; nothing checks them later |
| `GET /api/device` | `{ok: true, hasPass: true}`, and no money fields |
| `/api/hit`, `/api/ev` | 204, nothing kept |
| `/api/journal`, `/api/episodes` | the store, below |
| `POST /api/llm?target=groq-audio` | the page's form, passed to `WHISPER_URL` with only its Content-Type, and dropped when the phone gives up; any failure is 503 `{"error":"ear_down"}` |
| `POST /api/llm?target=openrouter`, `POST /api/llm-stream?target=openrouter` | the brain, below |
| `/api/models` | the brain dial's list of models, below |
| `POST /api/dream-art` | dream pictures, below |
| `POST /api/painter` | the dream painter pick from the phone's settings screen ([The painter dial](#the-painter-dial)) |
| `POST /api/walk` | one walk recording, only while `ORIGIN_WALK_DIR` is set ([Walk recordings](#walk-recordings)) |
| anything else | 501 `{"error":"not_here"}`: the backup ears, fish voice, gallery, redeem, transfer, feedback |

Those are the test's `NOT_HERE` list ([origin-server.test.mjs](origin-server.test.mjs)). The test
asks the origin, with GET and POST, for every `/api` path quoted in `app/`'s code, and fails when the
routes that get a 501 to both differ from that list: a route the origin dropped, or a listed one the
page no longer calls or the origin now answers. Run it after changing `app/` too: a new call the origin
does not serve fails it until the origin serves it or the list names it.

Bodies are capped as they arrive: the journal at 81,920 bytes (the page's own figure), episodes 1 MiB,
the brain 8 MiB, hearing 10 MiB, dream pictures 16 KiB, a painter pick 1 KiB, a walk
recording 10 MiB; past the cap the answer is 413.

**The store** ([origin-store.mjs](origin-store.mjs)) keeps everything under `ORIGIN_STORE_DIR` (mode
700), which must be outside the repository and where no agent seat can mount it: the rows are
redacted, but the creature's own replies are kept as written. Each creature key becomes a folder
named by an HMAC of it under a random salt, so the key is never written.

- A journal post whose `redacted` is not `true` is refused (422) and nothing is written. One with no
  key is 400; a watch-link registration is a JSON 400, which ends the page's retries.
- Every post replaces `live.json`. A `chunk` or `dream` post also appends its rows to
  `archive.ndjson`, each exact row once, and, when it carried rows, a line to `posts.ndjson` (time,
  reason, rows sent and appended, `redacted`, the boot header). Only then does it answer
  `archived: true`, which is what lets the page drop those rows. An append that fails is taken back
  before the 500, so the page's retry writes and syncs the rows again. One cut short by a power cut
  leaves a line that does not parse; the next append starts on a fresh line, and a forget passes over it.
- Episode lines are kept when they parse, have `t` and `kind`, and their `prov.redacted` is `true`.
  A refused episodes post is silent on the phone, so check the store and the log.
- `DELETE /api/journal?sid=` and `DELETE /api/episodes?sid=` first write `fence.json`, the latest of
  the server's time, the creature's newest row and any earlier fence, then remove its other files; rows
  and lines at or before the fence are dropped from then on, so an older tab cannot write them back. A
  fence never moves back: one set by a phone clock far ahead drops every row stamped before it until
  that creature's `fence.json` is removed by hand. A forget answers
  `{ok: true}`, also for a key the store never saw. A dream checkpoint after a forget writes a new
  `live.json` and nothing else (the pane's "a short checkpoint when he dreams").
- One write at a time per creature, and the whole folder is capped at 500 MiB (507).
- A backup of this folder is a copy no forget reaches.

**The brain** ([origin-brain.mjs](origin-brain.mjs)) sends the page's brain calls to OpenRouter's
chat completions as the page wrote them. The address, `https://openrouter.ai/api/v1`, is fixed in the
code, so the key can go nowhere else. Three limits:

- **Only listed slugs.** [origin-brain-map.json](origin-brain-map.json) is the list, and any other slug
  is 500 `brain_setup`, so a `?model=` in the page's address cannot spend the key on a model nobody
  chose. For a model it does not seed (the `_seed` list and the GLM default, `app/v3/next.html:6971`),
  the page asks for reasoning off on every think and every dream, and a model that cannot turn
  reasoning off answers 400, which reaches the page as `brain_refused`, so it never learns. A slug goes
  on the list only if one of these holds:
  - the page seeds it;
  - a call answered 200 with reasoning off: `{"recorded": {"status": 200, "reasoning": {"enabled":
    false}, "date": "YYYY-MM-DD"}}`, which the probe writes with `"hand": true` ([The brain
    dial](#the-brain-dial));
  - OpenRouter's catalogue said on that date that its reasoning is optional: `{"catalogue":
    {"reasoning": "optional", "date": "YYYY-MM-DD"}}`, a weaker word than a recorded call;
  - the entry names an effort the origin sends in place of reasoning off: `{"effort": "low"}` (not
    `"none"`, which is off under another name). An effort the page names itself goes up unchanged.

  The tests check the shipped list; a list named by `ORIGIN_BRAIN_MAP` takes the same shape and is not
  checked. To try a model, put it on the list (the probe does) and pick it on the brain dial.

  The shipped list. Prices are OpenRouter's per million tokens in and out, read from its catalogue on
  2026-12-15. None has been called from here yet.

  | Slug | Entry | In / out | Why |
  |------|-------|----------|-----|
  | `google/gemini-3.8-flash` | seeded | $0.83 / $4.13 | the page's default |
  | `google/gemini-3.7-flash` | seeded | $0.75 / $3.75 | the page's ears ask for it by name |
  | `z-ai/glm-5.3-flash` | seeded | $0.07 / $0.24 | the page's other known brain, the cheapest |
  | `anthropic/claude-haiku-5.5` | catalogue | $0.10 / $0.50 | small, quick and cheap |
  | `openai/gpt-5.4-mini` | catalogue | $0.75 / $4.50 | OpenAI's small model |
  | `openai/gpt-6.1-terra` | catalogue | $1 / $5 | a step up: OpenAI's middle model |
  | `z-ai/glm-5.4` | `low` | $1.40 / $4.40 | a step up from GLM 5.3 Flash |
  | `google/gemini-4-hydrogen` | `low` | $1.50 / $7.50 | a step up: Gemini 4, below Neon |
  | `anthropic/claude-sonnet-5` | catalogue | $2 / $10 | a step up: Claude's middle model |
  | `google/gemma-4-31b-it` | catalogue | $0.20 / $0.40 | for fun: an open-weights model |
  | `deepseek/deepseek-v4-flash-vision-exp` | catalogue | $0.22 / $0.65 | for fun: an experimental vision model |
  | `moonshotai/kimi-k2.6` | catalogue | $0.65 / $3.41 | for fun: a voice of its own, but blind here (below) |
  | `x-ai/grok-4.20` | catalogue | $1.25 / $2.50 | for fun: a different personality |
  | `mistralai/mistral-medium-3-5` | catalogue | $1.50 / $7.50 | for fun: served by Mistral's own zero-retention endpoint |
  | `openai/gpt-6.2-sol` | `low` | $2 / $10 | for fun |
  | `google/gemini-4-neon` | `low` | $3 / $15 | for fun |
  | `anthropic/claude-opus-5.5` | `low` | $4 / $20 | for fun |
  | `openai/gpt-6.3-astra` | `low` | $8 / $40 | for fun: the splurge |

  Each takes pictures and has a zero-retention provider. Kimi K2.6 still sees no pictures here: the page
  pins its picture turns to Moonshot AI with no fallback (`app/v3/next.html:6597`), Moonshot AI has no
  zero-retention endpoint, so such a turn is expected to be refused and retried without the picture
  (untried). The models with `low` cannot turn reasoning off, so every think and dream on them goes up
  at effort low. At the catalogue's listed price, against the default's price per token, the step-up models cost
  about one to two and a half times as much, Sol, Neon and Opus two to five times, and Astra about ten
  times. Several also list a pricier priority tier, but OpenRouter's priority tiers are opt-in and the
  origin does not opt in. The catalogue lists no reasoning efforts for Gemma 4, Kimi
  K2.6 or Grok 4.20; the page's reasoning off goes up to them as sent.
- **Only listed body keys.** `model`, `max_tokens`, `messages`, `reasoning`, `response_format`,
  `provider` and `stream` go up, as sent; any other key the page sends stays here.
- **No training, no retention.** Every call carries `provider.data_collection: "deny"` and
  `provider.zdr: true`, set over whatever the page sent; its `order`, `allow_fallbacks`, `ignore` and
  `require_parameters` are kept. A `provider` that is not an object is 500 `brain_setup`. With zero
  retention, OpenRouter's list (read 2026-12-15) has only Google Vertex for the Gemini slugs. A slug no
  such provider serves is expected to answer 404 (untried), which the page would see as 502 and the log
  as `up: 404`.

The request carries only that body, the key and the content type, so none of the page's headers
leave the computer, and the call is dropped when the phone gives up. Replies and streams pass through
as they come. An error never carries OpenRouter's wording, only a fixed tag:

| OpenRouter | The page gets | What the page does |
|---|---|---|
| unlisted slug, no key, a body that is not JSON, a `provider` that is not an object | 500 `brain_setup` | "brain error"; the stream lane retries buffered once |
| 400, 404, 422 | 502 `brain_refused` | on a turn with a picture, retries once without it |
| 429 | 429 `brain_busy` | eases off for 15 s |
| 401 (the key), 402 (no credits), 403 (the key's spend limit), anything else, or no answer | 500 `brain_down` | the same |

Never 400, 401, 402 or 403: the page reads those as its own gates, the credit screen or a refusal at
the door. The tests run every tag through the page's own error patterns.

**The ear and picture memory.** The page names sounds with `google/gemini-3.7-flash`, sending the clip
as an `input_audio` part, and that slug is on the list, so the call goes up as sent. A refused call
that carries a clip (a slug not on the list, or `brain_refused`) is a plain-text 503 instead of the
table's JSON: the page reads a JSON error as an empty name and stays deaf with no sign, while a body
that is not JSON counts as a strike and logs a `listen` row with `skip: "err"` (`app/v3/next.html:8729`,
`:8732`). Two strikes turn the ear off until the page reloads (`:8714`), so `brain_busy` and
`brain_down`, which clear on their own, stay JSON. Picture memory compares on
`google/gemini-2.5-flash`, which OpenRouter no longer serves and which is not on the list, so compares
would answer 500 `brain_setup` and the page would call picture memory unavailable. So the config says
`vmcompare: "same"`, which keeps compares on the waking model with nothing in the address
(`app/v3/visual-memory.js:393-394`). A `?vmcompare=` in the address wins over it.

### Walk recordings

With `ORIGIN_WALK_DIR` set to the watch filter's raw folder, the page records every walk and spin by itself
(the config's `walklog`, read at each walk's start) and posts the file here once nothing is moving. A small
red square shows at the top right while one is being recorded. Make the folder first (mode 700): the origin
will not make it. The service's unit sets it to `~/growbot-raw`. Without the setting there is no route and the
page records only when its address asks, as a download. To turn it off with the unit in place, set it empty,
`Environment=ORIGIN_WALK_DIR=`, in a drop-in ("Optional settings" under [Always on](#always-on)) and restart.
On or off, a page that is already open keeps what it loaded with: close it and open it again.

| Address, with the setting on | Recorded |
|---|---|
| nothing added, or any `imulog` value not named here | every walk and spin, sent here |
| `?imulog=1` | the same |
| `?imulog=0` | nothing; open a test creature this way |
| `?imulog=act`, `?imulog=still` | as before: a gesture session, or stillness, as a download |
| any, with cloud notes off | nothing (`act` and `still` still record) |

- **On the phone.** A file is built and sent only while no walk, spin or stock get-up runs (the `?getup=lab` one
  is not waited for). One that gets no `200` is tried again a minute later, while the others go on; after five
  tries it becomes the download it used to be, for the raw folder by hand. A page closed before then loses it,
  and a page closed mid-walk loses that walk.
- **Here** ([origin-walks.mjs](origin-walks.mjs)), only a walk file is taken (400 otherwise). The server names
  it from the walk's number and start time. A walk already there is answered `ok` and left as it was. A file is
  written beside the folder and moved in whole, so the filter never reads half of one; a power cut can leave a
  `growbot-raw-imu-walk-….part` there, safe to remove.
- **Room.** The folder is capped at 200 MiB, about 25 ten-minute recordings or 1,600 of ten seconds. Full, it
  answers 507 and deletes nothing: only the filter deletes, after 14 days.
- **Delete does not reach them.** The page's cloud notes text says so. To remove one sooner, delete its file here
  before the next filter run. After a run the walk is also in the output folder, in one `session-<n>.jsonl`. Find
  that file first: its `walk` row has the recording's `header.walk`, and a `t_s` that is `header.anchor.perf_ms`
  rounded to a whole millisecond, in seconds. Then delete both files. The session file also holds that page
  load's other walks.

**The contract.** One run of the capture records a buffered and a streamed answer from OpenRouter,
sent as the origin sends a spoken turn, and the ear's answer to one second of a tone, each with its
status (three short calls), in
`fixtures/openrouter/capture.json` with the day's date. Run it in a feature-branch worktree on the
computer that holds the key, handing the key over as above, and commit the file there; never in the
live checkout the origin runs from, where the deploy ([Always on](#always-on)) refuses a file git does
not track.

```bash
read -rs k
OPENROUTER_API_KEY="$k" node bench/openrouter-capture.mjs
unset k
```

The tests then pin what the page reads of those answers: all three answered 200; `content`, not
empty, `finish_reason` and `usage` (`cost` and the token counts); for the stream the `data:` lines,
`delta.content` and the `[DONE]` marker; and for the ear a name, not empty, and its cost. A capture that fails them is not committed. Until one is
committed that test is skipped. A recording cannot see OpenRouter change later: run the capture again
when the brain stops answering as it did.

**What it logs.** One JSON line per request: method, path (never the query, which carries the pairing
code and the journal key), the `target` on `/api/llm`, status, Host, Origin, milliseconds, for the
brain and dream pictures OpenRouter's status as `up`, `hand: true` for a brain call on a model added
by hand, for dream pictures the model as `art`, the
shape, the number of sentences, the prompt's version as `prompt` and its hash as `promptHash`, and the
cost, and `cut: true` when the answer was cut off (the phone
gave up, a stream broke); a request cut off before its answer began has status `null`. No other header
values, no bodies and none of the dream's words.

### The brain dial

The page already has a brain dial, in Settings under the "brain" row: a slider over the models that
`/api/models` lists, read by [app/brain-dial.js](../app/brain-dial.js). The origin answers that route
from the brain's list itself, in the list's order, so the dial offers exactly the slugs the brain will
call. A pick drives every brain call except dreams, which keep the config's model,
`google/gemini-3.8-flash` (`app/v3/next.html:7027`). The dial's "reset to default" goes back to it.

Each model carries what its list entry says of `name`, `intel`, `reasoning`, `mandatory` and
`efforts`. The shipped entries say none of these, so the dial shows each slug. There are no prices:
the list records none, and a guessed one would show as "about $X per reply", so the dial says
"credits", which here means the key's. There is never a `callEst` or a `:free` slug either, since the
page takes either for its free brain (`app/v3/next.html:6998`).

A slug taken off the list, or one that loses its zero-retention provider, fails every turn on a phone
that saved it, as a broken brain. In the log the first has no `up` (the origin sent nothing) and the
second is expected to show `up: 404` (untried). "Reset to default" is the way back.

**Adding a model by hand.** [origin-probe.mjs](origin-probe.mjs) makes one small call, the page's think
with reasoning off, sent as the origin sends it (only the listed body keys, and the provider block
above), and puts the slug on the list only if it answers. Run it where the brain's capture runs, in a
feature-branch worktree on the computer that holds the key, never in the live checkout; commit the
list there, and the model reaches the dial when that commit is deployed.

```bash
read -rs k
OPENROUTER_API_KEY="$k" node bench/origin-probe.mjs <slug>
unset k
```

| OpenRouter answers | The probe |
|---|---|
| 200 | adds `"<slug>": {"hand": true, "recorded": {"status": 200, "reasoning": {"enabled": false}, "date": "YYYY-MM-DD"}}` |
| 400 | asks once more at effort low; on a 200 it adds the same entry with `{"effort": "low"}` as the reasoning, and `"effort": "low", "mandatory": true, "efforts": ["low"]`, so both the origin and the page send effort low in place of off |
| anything else, or 400 again | adds nothing, and prints the status and OpenRouter's answer |

A `:free` slug, or one on the list already, is refused before any call. On the dial a model added by
hand reads "hand: <slug>", and its brain calls' log lines carry `hand: true` beside `up`, so a failure
reads as that model's.

### Dream pictures

[origin-dream-art.mjs](origin-dream-art.mjs) stands in for growbot.dev's `/api/dream-art`. When the
config says `da: 1`, the page loads its dream stage on the next load (so pictures start on the
second), and each dream asks for one picture: up to six sentences, up to four scene words and one of
eight shapes. The route puts those words into its prompt (below) and paints on OpenRouter's Images API with
the same key as the brain. The dream's words go to OpenRouter and the provider it routes to, never to
the log. Nothing is stored.

**The painter.** The operator's pick from the painter list ([The painter dial](#the-painter-dial),
below) when there is one. With no pick, `DREAM_ART_PAINTER` names an OpenRouter image model; unset, it
is Nano Banana 2, `google/gemini-3.1-flash-image`, about 7 cents a picture ($0.067 on the recorded
call). It must be a painter on the list, probed or not: one that is not means no pictures. `off` turns
pictures off, whatever the pick. The painter is read on every call, by the route and by the config's
`da`, so `off` and `da: 0` always agree; a page that already had pictures loads its dream stage once
more, and from the next load is told the dream the old way. With `off` the server still starts, and its
first lines name the painter, or `off` and its cause, as in `off (not_listed: x/model)`. A pick takes effect at the next call; a running server's
environment does not change, so changing `DREAM_ART_PAINTER` means a restart.

**The prompt.** Its words are one text file, [origin-dream-prompt.txt](origin-dream-prompt.txt), used
as written, line breaks included. The server reads it once, when it starts. These slots are filled in
for each dream, and a line whose slot is empty is left out:

| Slot | What it becomes |
|---|---|
| `{sentences}` | every sentence, numbered: `(1) ... (2) ...` |
| `{sentence_1}` to `{sentence_6}` | that sentence alone; empty when the dream is shorter |
| `{count}` | how many sentences |
| `{scene_words}` | the scene words, with commas; empty when there are none |
| `{shape}` | the page's shape, as in `9:16` |

To change the words, edit the file and raise `PROMPT_VERSION` in `origin-dream-art.mjs`, in one pull
request. A file that can't be used never stops the server or the pictures. It falls back to version 1,
the older words kept in the code, and says why on stderr, without any of the file's words: `dream prompt:
version 1 is used, because origin-dream-prompt.txt has an unknown slot`. The other reasons are a file
that is missing, empty or over 4,000 characters, a stray brace, and a dream of 1 to 6 sentences that
wouldn't show them all. That last one catches a line that holds a sentence beside a slot that can be
empty. Each picture's log line has the version in `prompt` and the first 8 characters of the file's
SHA-256 in `promptHash` (of version 1's code, when that is used).

**What goes up.** `POST https://openrouter.ai/api/v1/images` with the key, the content type and
`{model, prompt, aspect_ratio, quality, n: 1, response_format: "b64_json", provider: {data_collection:
"deny", zdr: true}}`: the painter's `aspect_ratio` for the page's shape (from its list entry; the page's
shape as it is for `DREAM_ART_PAINTER`'s painter), its `quality` only when its entry has one, the
picture's bytes inline rather than a stored copy behind a link, and the brain's no-training,
zero-retention routing (no training only for a trial painter: see "Trial painters" below). Whether the Images API honours that routing
is what the day-1 call below checks. The answer's `data[0].b64_json` and `media_type` (PNG, JPEG or
WebP) become the page's `dataUrl`, with the model and `usage.cost` when OpenRouter gives one. An answer
with a `url` in place of the bytes is refused rather than fetched from a second host.

**The runaway guard.** It counts calls sent, not pictures delivered, since a call the phone gave up on
can still be billed:

- one call at a time: another while one is out is 429 `art_busy`;
- 90 s between the starts of two calls: sooner is 429 `art_soon`;
- the tenth call in any hour trips a fuse, and so does OpenRouter answering 402 (the credits are gone).
  Pictures then stay off until the server restarts: 503 `art_hold`, and one line on stderr.

The page asks for at most about six pictures an hour, so only the moon button pressed again and again,
or a bug, reaches the fuse. The fuse counts calls, not money: a trip, ten calls, costs about 14 cents
on FLUX.2 Klein, 70 cents on Nano Banana 2 and $2.10 on GPT Image 2 at high quality, by the painter
(OpenRouter's own per-picture tests of 2026-09, untried here). Changing the pick never clears it; only a
restart does. A refused call's log line carries the guard's tag in `refused`. The
page's own breaker stops a phone asking for the rest of the UTC day after three dreams in a row with no
picture.

**What the page gets.**

| Case | Answer |
|---|---|
| a picture | 200 `{dataUrl: "data:image/png;base64,...", model, usage: {cost}}`, or JPEG or WebP as OpenRouter sent it |
| a person's own OpenRouter key (`x-openrouter-key`, with `imageModel`) | 501 `no_own_key`; the key is not read |
| JSON not in the page's shape | 400 `bad_request` |
| pictures off: `DREAM_ART_PAINTER=off`, or the pick is `off`, is not on the painter list with a passed probe, or its entry changed since its probe, or with no pick, `DREAM_ART_PAINTER` is not on the painter list | 503 `art_off` |
| the guard | 429 `art_busy`, 429 `art_soon`, 503 `art_hold` |
| OpenRouter fails, refuses, answers with a link, or takes over 25 s (the page gives up at 30) | 502 `art_down` |
| a body that is not JSON (the page always sends JSON) | the server's generic 500 `{ok: false, error: "failed"}` |

Every error but the last is a bare tag of the route's own, and none is OpenRouter's wording, which can
echo the prompt. The call is dropped
when the phone gives up. A test cuts the page's request code (`DreamHooks._paint`,
`app/v3/dream-stage.js`) out of the page and compares the headers it sends and the fields it sends and
reads with the route's own list, so a change to the page fails it.

**The day-1 call.** One run of the image capture asks for one two-sentence dream at 21:9, as the route
asks, and records the answer in `fixtures/openrouter/image-capture.json` with the date, the time it
took, the provider OpenRouter names (its `X-Provider-Name` header) and the generation id. The
picture's bytes are cut to their first 64 characters, with their full length kept; an answer that is
not JSON is kept as its first 500 characters. Run it the way the brain's capture runs, in a
feature-branch worktree, and commit the file there:

```bash
read -rs k
OPENROUTER_API_KEY="$k" node bench/openrouter-image-capture.mjs
unset k
```

The tests then pin that the answer was a 200 inside 25 s with the picture where the route reads it.
Until it is committed, that test is skipped. On OpenRouter's activity page, the call's row should show
a zero-retention provider (Google Vertex for Nano Banana 2); keep what it shows with the recording. A
row showing any other provider means the Images API did not honour the routing. Pictures are on by
default, so run this before the origin restarts on a version that has them, and until the row shows
a zero-retention provider, start the origin with `DREAM_ART_PAINTER=off` (for the service, see
[Always on](#always-on)).

### The painter dial

The painter is picked on this computer with `use`, or on the phone's settings screen. Either way the
pick is one for the whole box: every device and the computer get the same painter, from the next
picture call. The phone's pick goes to `POST /api/painter`, and the Origin check (the guard above) is
the only thing in front of it. That check stops only other sites' pages in a browser: any device on
the tailnet, or any program on this computer, that sends the origin's own Origin header (the page does,
and so can curl) can change the pick, without opening the page. The
page sends no painter with a picture call (the house picks its own). Three pieces:

- **The painter list**, [origin-painters.json](origin-painters.json), apart from the brain's. Each
  entry maps the page's eight shapes to the `aspect_ratio` that painter is asked for, and may carry a
  `quality`. It ships with Nano Banana 2, Nano Banana 2 Flash-Lite
  (`google/gemini-3.1-flash-lite-image`, about 3 cents a picture) and Nano Banana 3
  (`google/gemini-nano-banana-3`, about 4 cents), each taking the page's shapes as they are, and the
  two trial painters below.
- **The probe**, `origin-probe.mjs --painter <slug>`: two pictures, at 21:9 and 9:16, asked as the route
  asks them. It records its result on the painter's entry only if the painter passes.
- **The pick**, `bench/origin-painter-pick`, beside the list, written by `use` (`origin-use.mjs <painter>`,
  run in the live checkout) or by the origin for the phone. Both check a pick and write it with one
  function (`pickPainter`). The origin reads the file on every call, so no restart. It is written to a
  temp file beside it and renamed over it, so a call that reads it mid-write finds the old pick or the
  new one. The file and its temp file (`origin-painter-pick.<pid>.tmp`, left over only if a write dies
  before its rename) are git-ignored, so the deploy still finds the live tree clean.

**Probing a painter.** Run it where the brain's probe runs, in a feature-branch worktree on the computer
that holds the key, never in the live checkout; commit the list there. The painter can be picked once
that commit is deployed. A probe costs two pictures: about 13 cents on Nano Banana 2.

```bash
read -rs k
OPENROUTER_API_KEY="$k" node bench/origin-probe.mjs --painter google/gemini-3.1-flash-lite-image
unset k
```

Each call sends a fixed neutral prompt, the entry's shape for the page's 21:9 or 9:16, its quality if
any, `response_format: "b64_json"` and the route's provider block. A pass needs, on both calls:

- a 200 within 20 s, which leaves room under the route's 25 s;
- `data[0].b64_json` that decodes to a PNG, JPEG or WebP picture within a tenth of the shape asked
  (width over height);
- OpenRouter's activity record of the call (`GET /api/v1/generation?id=<X-Generation-Id>`, asked five
  times at most, 10 s apart, while it is not there yet) naming a provider that OpenRouter's zero-retention list
  (`GET /api/v1/endpoints/zdr`) has for that painter. This shows, per call, whether the Images API kept
  to the provider block.

The first failure stops the probe and the list is left as it was:

| What happens | The probe |
|---|---|
| both calls pass | adds `"probed": {date, quality, shapes, trial, calls: [{shape, ms, bytes, type, width, height, cost, generation, provider}, ...]}` to the entry; `cost` only when the answer has one, `trial` only on a trial painter |
| OpenRouter's zero-retention list cannot be read | adds nothing, before any picture is bought |
| a painter not on the list | is tried at the page's shapes as they are, and on a pass goes on marked `"hand": true` |
| OpenRouter answers anything but 200 (a 404 is expected when no endpoint meets the provider block; untried) | adds nothing, and prints the status and OpenRouter's answer |
| no answer within 20 s, not a picture, or not the shape asked | adds nothing, and prints which |
| a link in place of the bytes | refuses the painter: fetching it would mean a second host |
| the activity record shows a provider not on the zero-retention list for that painter, or no record | refuses the painter, and prints the provider; not asked of a trial painter (below) |

On the zero-retention list as read on 2026-12-19, the painters with an entry were Google's (on
Vertex, `provider_name` "Google") and Microsoft's (on Azure); FLUX.2 Klein and GPT Image 2 had none, so
the probe would refuse them.

**Trial painters.** An entry marked `"trial": true` is a painter the operator chose to try without a
zero-retention provider. Its calls, from the probe and the route, ask only for no training
(`provider: {data_collection: "deny"}`), so the dream's words may be kept by whoever paints them, under
that provider's own terms. The probe does not hold its provider to the zero-retention list, but still
records who painted each call, and its line says `(trial: no zero retention)`. The mark is part of the
probe's record, so adding or removing it needs a new probe. A painter named by `DREAM_ART_PAINTER` is
never a trial painter. The list ships two: Seedream 5.0 Flash (`bytedance-seed/seedream-5-0-flash`)
and FLUX.2 Klein 4B (`black-forest-labs/flux.2-klein-4b`). Both passed a probe on 2026-12-20 under
no-training alone, painted by ByteDance's Seed and by Black Forest Labs; their entries keep the times
and costs.

**Picking.** In the live checkout:

```bash
node bench/origin-use.mjs google/gemini-3.1-flash-lite-image   # a painter with a passed probe
node bench/origin-use.mjs off                                  # no pictures, no restart
rm bench/origin-painter-pick                                   # back to DREAM_ART_PAINTER
```

`use` refuses a painter that is not on the list with a passed probe, or whose entry's quality, shapes
or trial mark were changed after it; such a change needs a new probe. A pick file that names one anyway (by hand, or a
painter later taken off the list) is answered 503 `art_off`. `use` prints the file it wrote, so a pick
made in another checkout, such as the probe's worktree, shows; the origin reads its own checkout's
pick. `DREAM_ART_PAINTER=off` still turns pictures off whatever the pick. The origin's log line for
each picture names the painter in `art`. The page keeps the `model` the origin answered with in its
record of the last picture (`app/v3/dream-stage.js:1609`), in memory; it is not shown on screen.

**On the phone.** The settings screen (the 🧠 panel's Settings tab) has a "dream painter" row under "the
brain dial", from the config's `painter` as it stood when the page loaded, or from the answer to the
phone's last pick. Its second line says the pick is one for every device, unlike the brain dial, which
each phone keeps for itself:

| `painter` | The row |
|---|---|
| `{source: "picked", slug}` | `<slug>, picked`, or `<slug> (trial), picked` for a trial painter |
| `{source: "default", slug}` | `<slug>: the fallback, because nothing is picked` |
| `{source: "none", cause: "env_off"}` | `no dream pictures: DREAM_ART_PAINTER is off` |
| `{source: "none", cause: "pick_off"}` | `no dream pictures: the pick is off` |
| `{source: "none", cause: "not_probed", slug}` | `no dream pictures: the pick, <slug>, has no passing probe` |
| `{source: "none", cause: "not_listed", slug}` | `no dream pictures: <slug> is not on the painter list` |

Tapping the row opens it, the way the brain dial's row opens, into one button per painter in
`painter.choices`: every painter on the list the origin holds with a passed probe, in the list's
order, a trial painter marked `· trial`. The painter picked now is lit. A tap on any other painter
picks it. A trial painter takes two taps, as resetting the brain does: the first says the dream's
words may be kept by whoever paints them and shows a red "yes, paint with it" and "cancel"; the
second, on the red button, picks it. One pick is on its way at a time: a tap while one is waiting for
its answer does nothing. A pick with no answer after 20 s is dropped and the row says "couldn't save
that"; the origin may still have written it, so the row shows the pick as of the origin's last answer
until the page loads again. There is no `off`
and no "back to default" here: on the phone,
the "Dream pictures" row turns pictures off for that phone.

`POST /api/painter` takes `{"slug": "<painter>"}`, checks it against the painter list the origin
read at its start (not a fresh read of the file), so a pick it takes is one it will paint with, and
writes it. It answers 200 with the config's `painter` as it is after the write, and the row redraws
from that answer; other open pages show the pick on their next load. With `DREAM_ART_PAINTER=off`
the pick is saved and the row says pictures are off.

| The request | The answer; the pick file |
|---|---|
| a painter on the list, with a passed probe | 200 `{source, slug, choices}` as the config would answer now; written |
| any other slug: not on the list, no passing probe, `off`, an empty one, `constructor`, `__proto__`, or none | 400 `not_a_painter`; unchanged |
| a body that is not JSON, or empty | 400 `not_json`; unchanged |
| a body over 1 KiB | 413 `too_big`; unchanged |
| no `Origin`, or another one | 403, by the guard; unchanged |

An origin that sends no `painter`, such as growbot.dev, shows no row. The row, its picker and their
line in the panel's click handler are the fork's own change to the upstream author's page; a test in
`origin-server.test.mjs` fails if a later copy of the page drops any of them.

**What a pick costs the phone.** A painter that passes the probe can still fail dreams: the probe's
prompt is neutral, painters filter content differently, and a slow one's speed varies. Three dreams in a
row with no picture stop the phone asking until the next UTC day, and picking another painter does not
undo that. Picking `off` mid-session behaves as `DREAM_ART_PAINTER=off` does: the page keeps asking
until it reloads, gets `art_off`, and its breaker trips after three.

### Always on

[growbot-origin@.service](growbot-origin@.service) runs the origin as a system service, as the user
named after the `@` (`growbot-origin@<user>.service`), from `~/growbot-bench`. `ORIGIN_URL` is the
bench's `BENCH_ORIGIN` (from `~/.config/growbot-bench.env`, with no trailing slash) on port 8443, with
the ports and folders of the command above, `~/growbot-raw` for walk recordings and the shipped brain map.
It starts when the system starts
and starts again whenever the process ends (`Restart=always`). The origin's output and systemd's own
lines (starts, exits, restarts) go to the journal: `journalctl -u growbot-origin@<user>`. Root opens no
file in the user's home for it: a shell in the unit reads the env file as the user. It is a system
unit because a user unit on systemd 255 (Ubuntu 24.04) cannot read the root-only host key that
decrypts the credential; per-user credentials come with systemd 256 (from systemd's notes, not tried
here).

On WSL, "when the system starts" means when the distro starts. Windows does not start a distro by
itself; something has to, such as a scheduled task that runs at Windows startup and every 5 minutes.
After `wsl --shutdown` the origin stays down until that task's next tick.

- **The key.** Root seals it into `/etc/credstore.encrypted/growbot-origin-openrouter-key` with
  `systemd-creds encrypt` (below). At each start systemd decrypts it into a file only the service can
  read, and a shell in the unit hands it to node as `OPENROUTER_API_KEY`. It is never in the unit, the
  repository or the journal. It is protected at rest only: with no TPM, as in WSL, the host key sits
  on disk under `/var/lib/systemd/`, so root can decrypt it, and the service's user can read it in the
  running origin's environment, as with a start by hand.
- **A missing credential.** If the file is missing or does not decrypt, the unit fails before node
  runs (`status=243/CREDENTIALS` in `systemctl status`), and systemd tries again up to its start limit
  (five starts in ten seconds), then leaves the unit failed. The origin's own refusal covers only an
  empty key.
- **After a reinstall** the host key is new and the old file no longer decrypts: seal the key again.
- **Optional settings** such as `DREAM_ART_PAINTER=off` or `ORIGIN_BRAIN_MAP` do not reach the
  service from `~/.config/growbot-bench.env`, which the unit reads without exporting. Root sets them in
  a drop-in: `systemctl edit growbot-origin@<user>.service`, then under `[Service]` a line such as
  `Environment=DREAM_ART_PAINTER=off`, then restart the service (from systemd's documentation, not
  tried here). To turn pictures off with no root and no restart, `node bench/origin-use.mjs off`
  ([The painter dial](#the-painter-dial)).

To install, as root. Copy the unit, never link it: the checkout is the user's to edit, and whoever
can edit a unit file chooses what systemd runs as root. Stop an origin started by hand first: while
it holds port 8791 the service cannot listen, runs into its start limit and stays failed.

```bash
ss -ltn 'sport = :8791'      # nothing listed: no origin is running
runuser -u <user> -- git -C /home/<user>/growbot-bench fetch --quiet origin    # main as the deploy will see it
runuser -u <user> -- git -C /home/<user>/growbot-bench show origin/main:bench/growbot-origin@.service > /etc/systemd/system/growbot-origin@.service
runuser -u <user> -- mkdir -p -m 700 /home/<user>/growbot-raw    # walk recordings; the origin does not make it
mkdir -p -m 700 /etc/credstore.encrypted
read -rs k; printf '%s' "$k" | systemd-creds encrypt --with-key=host --name=openrouter-key - /etc/credstore.encrypted/growbot-origin-openrouter-key; unset k
f=$(mktemp); printf '%s\n' '<user> ALL=(root) NOPASSWD: /usr/bin/systemctl restart growbot-origin@<user>.service' > "$f"
visudo -cf "$f" && install -m 440 "$f" /etc/sudoers.d/growbot-origin; rm "$f"    # the deploy's restart, and nothing wider
systemctl daemon-reload
systemctl enable --now growbot-origin@<user>.service
systemctl is-active growbot-origin@<user>.service     # active
curl -s -H 'Host: <machine>.<tailnet>.ts.net:8443' http://127.0.0.1:8791/api/config
```

A commit that changes the unit file needs root to install it again from `origin/main` (the three
`runuser` lines above) and run `systemctl daemon-reload` before the next restart. The deploy does not
check this.

**Deploy.** [deploy-origin.mjs](deploy-origin.mjs) (Node 22, no dependencies) moves the service to
`main` as its `origin` remote has it. Run it as the service's user, from the live checkout:

```bash
cd ~/growbot-bench && node bench/deploy-origin.mjs
```

The first time, the live tree is older than the script: run the copy on `origin/main`, still from the
live checkout, so the tree moves only after the tests:

```bash
cd ~/growbot-bench && git fetch origin && git show origin/main:bench/deploy-origin.mjs > /tmp/deploy-origin.mjs && node /tmp/deploy-origin.mjs
```

It refuses a tree with uncommitted changes, before it fetches `origin` and again after the tests. It refuses a live tree with commits
that are not on `origin/main`. It runs `node --test bench/*.test.mjs` on `origin/main` in a separate worktree, because the origin
serves the page from the live tree on every request. Only if they pass does it fast-forward the live
tree, restart the service and ask the origin for `/api/config` with the origin's own Host for up to
10 s, counting only an answer from a process started after the restart. A failed test leaves the live
tree and the service as they were, and the deploy names the tests that failed. Every outcome but a
git failure ends with one line that names the service; when the tree has moved and the service did
not come back, that line also says how to go back. The exit code is 0 only when the restarted origin
answered. A git failure (a fetch that fails, or a commit made in the live tree while the tests ran,
which stops the fast-forward) stops it with git's error and moves nothing. The restart runs `sudo -n systemctl restart growbot-origin@<user>.service`, which the one sudoers
line the install puts in `/etc/sudoers.d/growbot-origin` allows, and nothing wider. Without that line
the tree moves and the restart is refused; the outcome line says how to go back. The deploy is for the
service only.

**Back to starting it by hand:** as root, `systemctl disable --now growbot-origin@<user>.service` and
remove `/etc/sudoers.d/growbot-origin`: a disabled unit still starts on `systemctl restart`, so with the
line in place a deploy would bring the service back. Then "Run it" above. To remove the service too,
also remove the unit file, its drop-in folder `/etc/systemd/system/growbot-origin@<user>.service.d`
if "Optional settings" made one, and the credential file, then run `systemctl daemon-reload`.

### The ear on demand

Three user units, run as the bench's user, start the ear on Sprout's first hearing call and stop it
after 10 minutes with no call:

- [growbot-whisper.socket](growbot-whisper.socket) listens on `127.0.0.1:8178`, the origin's
  `WHISPER_URL`, from the time the distro starts (the user's linger starts the user's units then). The
  address is named: a bare port would listen on every address. WSL still forwards `127.0.0.1` to
  Windows' own loopback, so programs on the Windows side reach the ear too.
- The first connection starts [growbot-whisper-proxy.service](growbot-whisper-proxy.service),
  `systemd-socket-proxyd`, which starts [growbot-whisper.service](growbot-whisper.service) and passes
  each call to it on `127.0.0.1:8179`. The proxy exits after 10 minutes with no connection open; whisper,
  needed by nothing then, stops, and the card's memory is free again.
- growbot-whisper.service runs the launch line above, on port 8179:
  `/usr/bin/env OMP_THREAD_LIMIT=1 ~/whisper.cpp/build-cuda/bin/whisper-server -m ~/whisper.cpp/models/ggml-large-v3-turbo.bin --vad -vm ~/whisper.cpp/models/ggml-silero-v6.2.0.bin --host 127.0.0.1 --port 8179 -t 8 -fa`.
  whisper opens its port once the model is loaded, and the unit counts as started only when the port
  answers, so the first call waits in the proxy instead of failing. That first call after a stop is a
  cold call: an 11 s clip through the origin took 2.6 s with the card free and 5.8 s with a GPU run
  filling it (2026-12-20). The page waits 8 s for a hearing call when the origin is its main hearing
  lane and 12 s when it is the backup (`_lease` in [app/v3/next.html](../app/v3/next.html)). Each heard
  line starts the 10 minutes again. A kill of any kind starts whisper again (`Restart=always`); the proxy's
  `Restart=on-failure` lets its idle exit stand.

**The GPU hold.** While whisper is up, the seats' GPU runs give way to it. Whisper's unit sets
NanoClaw's operator hold ([whisper-hold.mjs](whisper-hold.mjs) `take`, which runs
`pnpm exec tsx scripts/playground-gpu-hold.ts on` in `~/nanoclaw`): a new `--gpu` run is refused, and a
run already going stops at the end of its grace (300 s unless NanoClaw sets another). So any wake,
however short, ends a running GPU job, since lifting the hold does not cancel a stop time already set;
and anything that can make the origin hear (any device on the tailnet) or reach port 8178 (any program
on the Windows side) can take the card from the seats.

- **Ownership.** The hold is one file, `~/nanoclaw/data/playground-gpu-hold`, which the operator also
  sets by hand, and NanoClaw's `on` overwrites it. So the ear sets it only if no hold is on, keeps a copy
  of the file it set in `~/.local/state/growbot-whisper-gpu-hold`, and lifts it (`release`, in
  `ExecStopPost`, which runs after a crash too) only while the file still matches the copy. A hold set
  by hand before the ear woke, or set again while it was up, stays on.
- **At boot** the socket runs `release` once before it listens: the hold outlasts a restart, and a
  distro stop can skip whisper's `ExecStopPost`. systemd starts the socket only while the proxy is
  down, so this never lifts the hold of an ear that is up.
- A failure to set the hold is logged and whisper starts anyway.
- The hold is NanoClaw's interface, not this repository's. The live test that showed it working
  (growbot-40) is its pin: run it again when NanoClaw changes the hold.

Each start, stop, restart and hold line is in the journal:
`journalctl --user -u growbot-whisper.socket -u growbot-whisper-proxy -u growbot-whisper`. whisper's own
lines reach it late, in blocks; each hearing call is in the origin's journal as it happens.

To install, as the bench's user. The `pkill` line stops a whisper started by hand. For up to a minute
after it stops, the connections it closed still hold port 8178, and nothing can listen there until they
are gone; the `while` line waits for that.

```bash
cd ~/growbot-bench
pkill -f 'whisper-server .*--port 8178' || true
cp bench/growbot-whisper.socket bench/growbot-whisper-proxy.service bench/growbot-whisper.service ~/.config/systemd/user/
systemctl --user daemon-reload
while ss -tan '( sport = :8178 )' | grep -q 8178; do sleep 1; done
systemctl --user enable --now growbot-whisper.socket
systemctl --user is-active growbot-whisper.socket     # active
```

They are copies, like the origin's unit: a change to one takes effect after it is copied again,
`systemctl --user daemon-reload` runs, and the ear is stopped with `systemctl --user stop
growbot-whisper-proxy.service` (the next call starts the new one). After a change to the socket, stop
both at once, then start the socket: `systemctl --user stop growbot-whisper.socket
growbot-whisper-proxy.service`, then `systemctl --user start growbot-whisper.socket`. systemd refuses to
start the socket while the proxy is up and leaves it inactive, so a call between stopping the proxy alone
and restarting the socket would leave nothing listening once the proxy idles out.

The deploy asks `systemctl --user is-active growbot-whisper.socket` before anything else and, when it is
not active, says so in one line and goes on; it never connects to the port, since a connection wakes
whisper.

To change the model, put the new launch line (either way back above, on port 8179) in a drop-in, which
a new copy of the unit leaves in place: `~/.config/systemd/user/growbot-whisper.service.d/model.conf`
holding `[Service]`, an empty `ExecStart=`, then `ExecStart=<the new line>`. Then `systemctl --user
daemon-reload` and stop the proxy as above.

**Back to starting it by hand:** `systemctl --user disable --now growbot-whisper.socket` and
`systemctl --user stop growbot-whisper-proxy.service growbot-whisper.service` (whisper's stop lifts the
hold if it is the ear's), wait for port 8178 as in the install (`while ss -tan '( sport = :8178 )' | grep -q
8178; do sleep 1; done`), then start it on port 8178 as above, kept running after the shell ends:
`setsid -f bash -c 'exec <the launch line> >> ~/growbot-whisper.log 2>&1'`. Started by hand it does not
set the hold, and after each restart of Windows or the distro it has to be started again. To remove the
units too, delete the three files from `~/.config/systemd/user/` and run `systemctl --user daemon-reload`.

### The move

[move/](move/) takes the creature from growbot.dev to this origin once, whole: the page's stored keys, and picture
memory with its rows. Two snippets, pasted into the phone's browser console over USB, do it: the export saves one
file on growbot.dev and the import writes that file here. Each first prints what it would do, and does it on `go()`.
Both ran in a desktop browser with a made-up creature. Nothing below has been tried on a phone.

**What crosses.** Only keys that [allowlist.json](move/allowlist.json) names, a list
[allowlist.mjs](move/allowlist.mjs) makes from every file in `app/`. The export prints each key's length, hash and
class, never a value, and shows the part of a name that can hold a code or an id as a short hash. The earlier
journal stays on the author's server.

| Class | In the file |
|---|---|
| allowed; reported (switches worth a look before `go()`) | yes |
| credential, redeem code, watch link, credits lane, this address (`HELD` in [rules.mjs](move/rules.mjs)) | no, neither name nor value |
| unknown: a key `app/` does not name, from a newer growbot.dev build | no |
| pending erase (`pb2_erase`) | no |

Two of these are missed here. The saved travel cards hold the password of the body's own setup network, so the page
here does not offer "robot somewhere new?". A saved voice pick that holds a Fish Audio key stays behind with the key.

**The steps.** Nothing is deployed to this origin until step 10 has passed or the move is rolled back: the list must
match the page it serves.

1. Make a checkout of `main` apart from the live one, on the same computer. In it, `diff -r app ~/growbot-bench/app`
   prints nothing and `node --test bench/move.test.mjs` passes. If the diff prints anything, check out the merge
   commit of pull request 23 instead, which `git log --merges --oneline --grep '#23 '` prints; do not deploy. The
   commit that merged the move itself lacks that pull request's checks.
2. With the creature open, tap Chrome's address bar and read the whole address: Chrome may hide a `www.` until then (not
   checked on a phone; if in doubt, inspect that tab as in step 3 and type `location.host`). It must be `growbot.dev`.
   `www.growbot.dev` keeps a storage of its own, so if it says that, stop and ask. Write down:
   - on growbot.dev, "brain now" and "use default" from Settings → brain;
   - there too, whether cloud notes are on or off, from Settings → Advanced;
   - the dream painter, `cat ~/growbot-bench/bench/origin-painter-pick`;
   - whisper's model, the `-m` in `systemctl --user cat growbot-whisper.service`;
   - how many creatures the store holds, `ls ~/growbot-origin-store/journal | wc -l`.

   Then close every growbot.dev tab.
3. Plug the phone in with USB debugging on, and on the phone open `https://growbot.dev/v3/soul.js`, which shows a
   script and starts nothing. On the computer open `chrome://inspect` and inspect that tab.
4. Paste what `node bench/move/paste.mjs export ~/growbot-bench` prints into the console. (Chrome may ask for
   `allow pasting` first.) It stops, and there is no `go()`, if picture memory is not as `app/` makes it, if a picture's
   row holds a value the file would change (binary data, a date), or if a key that crosses repeats a credential or a
   code; the creature then stays on growbot.dev until the tools change. Read:
   - under `refs`, a line marked `(Sprout)`. Without one the creature has no picture of its own, and the import refuses
     the file: have it remember a face on growbot.dev, close its tabs, and start again from step 3;
   - the build and the bookmark's ending;
   - last, the unknown keys, which stay behind: if a name looks like something the creature learned, stop and ask.
5. If it says `DECIDE FIRST`, there is no `go()` and no file. Open growbot.dev, settle it as below, close its tabs, and
   start again from step 3.
   - A local brain: Brain → Settings → "your own key" → "open the key panel", then ✕ CLEAR on the "your own server"
     card. "use GrowBot's brain for now" is not enough: it keeps the server's address.
   - An earlier creature's pictures: opening growbot.dev normally finishes deleting them. Look in Brain → My thoughts →
     "Visual memories". Press "Forget all" there only while it says "Previous creature's references are held": after
     that it deletes this creature's own.

   If it does not say `DECIDE FIRST`, type `go()`. The file, `sprout-move-<date>.json`, is in the phone's Downloads.
6. **The fence.** In the phone's Chrome, Settings → Site settings → JavaScript, block `growbot.dev`, the address read in
   step 2. Close every growbot.dev tab: one already open keeps running behind the block. Then open
   `https://growbot.dev/`: it must be a dark screen with empty boxes and no creature. If the creature shows, it ran and
   the file is out of date: export again. Close that tab too. Remove growbot.dev's home-screen icon, and never clear its
   data, even if removing the icon offers to: that copy is the rollback.
7. Close every tab of this origin and clear its site data in Chrome's site settings: only the address that ends in
   `:8443`. Look at what Chrome lists before clearing: it may group that address with the other pages on this host, and
   clear them together (not checked on a phone). If `:8443` is not listed alone, clear nothing there. Open
   `https://<machine>.<tailnet>.ts.net:8443/v3/soul.js`, never `/` or `/move`, which start a creature, and inspect it.
   If nothing was cleared, paste this into its console. It empties the address that ends in `:8443`. On any other it
   erases nothing and answers `STOP: this is` with the address: close that inspector and inspect the right tab.

   ```js
   location.port === '8443' ? (localStorage.clear(), indexedDB.deleteDatabase('gb_vismem')) : `STOP: this is ${location.host}`
   ```
8. Paste what `node bench/move/paste.mjs import ~/growbot-bench` prints. Tap the file button on the phone and pick
   the file. It stops if the address does not end in `:8443` or is not empty, the file does not match its own hashes,
   or no picture is under the creature's own tag. Read when the file was made, what it will write, what it holds back
   and the brain pick, which it keeps only when `origin-brain-map.json` lists it. Type `go()`. Every line must say
   `ok`.
9. Close that tab and open the bookmark: this origin's address with the ending from step 4. Do not press pair.
10. Check, and go back (below) if one fails and cannot be put right here:
    - the model row shows Gemini 3.8 Flash, or the brain pick that was kept;
    - Settings → brain lists this origin's models, and "use default" reads Gemini 3.8 Flash (look, don't pick);
    - the same soul and name, a spoken turn, the sound ear, hearing, and a face the creature knew;
    - the body connects without pairing;
    - the store holds exactly one creature more than in step 2 (on a second move, the same number if the first move
      already made its folder), and its folder grows on later turns; if cloud notes were off in step 2, no new folder
      appears until the first dream, and only dreams write to it;
    - add the home-screen icon from the bookmark, open the creature from it, and have it know a face again: that
      shows picture memory works from the icon.
11. Move the file off the phone (below).

**To export again,** close every growbot.dev tab, so that no creature runs while the export reads. Delete the earlier
file from the phone, its trash included: it would still import with every line `ok`. Allow JavaScript for
`growbot.dev` again, since the export hangs behind the block. Then start from step 3, and do step 6 in full.

**The file** holds the creature's soul, its pictures and its journal key, so it is kept like a key: moved off the
phone, its trash included, to a folder on this computer that no agent seat mounts, such as `ORIGIN_STORE_DIR`. It
never goes into a chat or a backup that leaves the house. Neither do the export's printed lines: a short code can be
guessed from its hash. Delete the file 14 days after the move; until then it is a second copy, in case the phone's
browser drops growbot.dev's.

**The rollback.** Close every tab of this origin and block JavaScript for its address, only the one that ends in
`:8443` (look at what Chrome lists first, as in step 7; if it is not listed alone, stop and ask, with growbot.dev still
blocked). Open it once: no creature may show. Then allow growbot.dev
again and open it. The creature is back as it was at the export. Everything it learned here since stays behind: faces,
pictures, the soul's growth, calibration. Never allow both at once: two pages with one body id both drive the body.
Move the file off the phone now, its trash included (above): a second move would import it with every line `ok`. A
second move starts from step 1, and allows this origin again only once growbot.dev is blocked.

**Retired on day 14**, with the file: delete `bench/move/`, `bench/move.test.mjs`, their paragraph under
[Tests](#tests), and this section except the fence and the rollback, which hold for as long as growbot.dev's copy is
on the phone. Until then a change to `app/` that adds or drops a key fails the test that pins the list, and the deploy
refuses. Decide whether the new key belongs in `HELD`, then run `node bench/move/allowlist.mjs`.

## Tests

```bash
node --test bench/*.test.mjs
```

The ear's hold step is tested on a hold file in a temporary folder, with a stand-in for NanoClaw's hold
script, and once against a missing install, where the step must fail and name the cause; the units
themselves were tested live (growbot-40).

The watch filter's tests use only the made-up files in `bench/fixtures/watch/`, in the page's own
shapes. The planted-string test adds sentences, zero-width and Unicode tag characters and emoji to
every field and key, except the ones that say what a file or row is (`format`, `soul_format`, `e`,
`t`, `anchor`), and checks that none reaches the output. It also adds near misses of every listed key
(a case variant, a trailing space, a zero-width character inside), which are counted, never named.

The creature origin's tests stand in for OpenRouter and whisper with servers on 127.0.0.1 and write
only to temporary folders, so they need no network and no key. The two that read OpenRouter's
recorded answers read the committed captures, above.

The move's tests run both snippets as they are pasted, on a made-up creature in stand-ins for localStorage and
IndexedDB. The stand-ins prove nothing about a real browser; the rehearsal in a desktop browser did that.
