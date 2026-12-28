# web2rtsp

Turns web pages into RTSP and ONVIF cameras. Node 26 ES modules, no build step, one container for Unraid, Docker and Proxmox. Read README.md for what it does.

## Map

- `server/manager.js` owns all streams and keeps RTSP, ONVIF and network addresses in step with the settings
- `server/stream.js` is the life cycle of one stream: find a direct feed, else capture the page
- `server/browser.js` is one Chromium on its own virtual screen. `pagescripts.js` holds the functions that run inside pages, `clicks.js` decides which of the user's clicks are worth repeating
- `server/feeds.js` recognises and checks feeds, `relay.js` lets one play on while its address is renewed, `pipeline.js` builds and watches ffmpeg, `encoder.js` picks GPU or CPU
- `server/tuner.js` lists and checks the TV channels of an HDHomeRun. `public/js/tv.js` recognises their addresses and `youtube.js` those of YouTube, for the page and the server
- `server/mediamtx.js` runs the RTSP server, `onvif.js` and `discovery.js` are the ONVIF side, `network.js` gives streams their own addresses
- `server/backups.js` saves and restores the settings, `pictures.js` keeps the pictures of clicks, `folders.js` deletes the browser profiles
- `docker/entrypoint.sh` starts it all. `$container` is `lxc` on Proxmox, where it does what Docker does by its settings, and `server/console.js` runs the app
- `public/` is plain HTML, CSS and JS modules

## Working here

- Branches: work on `dev`, then fast-forward `main`. CI builds `:dev` and `:latest`.
- Check with `npm test` (needs `npm ci` once), then `docker build -t web2rtsp:test .` and `node test/e2e/run.js [scenario]`.
- `web2rtsp.xml` and `docker-compose.yml` must offer the same settings and hardening.
- This repository is public. Use made-up sites, stations and places in tests, comments and commit messages. `docs/screenshots` shows drawn cameras for the same reason.
- Community Applications reads a copy of `web2rtsp.xml` in the repository `unraid-ca`, so change it there too. Renaming either repository can get web2rtsp removed there.
- Try the commands of `docs/proxmox.md` on a real Proxmox after changing them.

## Things that look odd but are needed

- A stream's `id` and `onvifPort` never change after creation, and its `path` only when the user changes it in the editor or restores a backup. Recorders have them saved.
- Nothing waits for the files of a deleted stream. A browser profile has thousands, which takes minutes on the slow disk of a real server.
- `sliced-threads=0`, no B-frames, one keyframe a second, AAC at 16 kHz mono: UniFi Protect shows green, silent or missing video otherwise.
- Unknown ONVIF requests get an empty answer and not an error, because Synology 9.3 drops the camera on an error. `GET /` works without a login because Blue Iris asks for it.
- Children start through `setpriv` so that only `network.js` ever holds NET_ADMIN.
- Never start two browsers on one profile folder. `Stream.#change` makes opening and closing take turns.
- A player's own button is pressed before `video.play()` is tried. Some players hang on a black picture the other way round.
- Only a few streams that had a direct feed are captured at the same time (`MAX_STAND_INS`), and a page that did not load is not captured at all. Otherwise a short outage of one site turns all its cameras into browsers and encoders, and the server never recovers.
- `browser.js` goes through the frames of a page only with `framesOf`. Puppeteer throws at once for a frame that is gone, such as an advert. That once made the server lose track of freshly loaded pages, which then played on unseen until the computer was full.
- The `select` filters in `pipeline.js` stop ffmpeg from making thousands of copies after a wrong time in a TV channel or a standstill of the computer.
- The Unraid template has `/dev/dri` as a Path because an empty Device field stops the container from starting.

## AI Architectural & Pragmatism Rules

1. **YAGNI (You Aren't Gonna Need It):** Build ONLY the requested features. Do
   not add unused abstraction layers, speculative hooks, unused helper
   parameters, or future-proofing logic — unless omitting it would break
   upgrades or persisted data (schema migrations, cache-busting and similar
   plumbing are load-bearing, not speculative).
2. **KISS (Keep It Simple):** Use native browser APIs before reaching for
   libraries. Prefer flat, readable code with early returns over deeply nested
   logic.
3. **DRY Pragmatism:** Abstract logic when exact repetition occurs, but avoid
   hasty abstractions for mildly similar UI components.
4. **Single Responsibility:** Keep rendering/presentation separate from data
   fetching, complex state, and heavy calculations — following the separation
   pattern the codebase already uses (components + hooks in React; helper
   functions/modules in vanilla JS or Python).
5. **No Unused Code:** Do not output dead functions, unused variables, empty
   handlers, or unreferenced imports.
