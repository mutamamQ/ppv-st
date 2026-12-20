# ppv-st-addon

Stremio addon that lists live events from [ppv.st](https://ppv.st) as a catalog and plays them through a local HLS proxy (`/p`), which adds the headers the site's CDN requires and unwraps the WebP-wrapped TS segments. See `BRIEF.md` for the recon notes.

## Run

    npm install
    npm start            # http://127.0.0.1:7000
    npm test

Open `/` for the landing page with install links; `/healthz` for status.

## Install in Stremio

- App: open `stremio://<host>/manifest.json`
- Web: `https://web.stremio.com/#/addons?addon=<url-encoded https://<host>/manifest.json>`
- Or paste `http://127.0.0.1:7000/manifest.json` into the addon search box.

Stremio fetches streams itself, so the addon must be reachable from the device. For remote use, put it behind an HTTPS tunnel (Cloudflare Tunnel, ngrok, ...). Stremio Web requires HTTPS for non-localhost addons.

## StreamSports99

Second source from the public cdnlivetv API that streamsports99 runs on (`api.cdnlivetv.is`, fallback `.ru`, `?user=cdnlivetv&plan=free`). Two catalogs: events that have channels (12h before start to end) and online 24/7 channels. The player page hides the tokenised m3u8 as base64url pieces; `lib/ss99.js` decodes it and `/ss/...` proxies playlist + segments (no headers or wrapper needed).

## HUHU.TO Live TV

Third source: the public huhu.to mhub addon (`https://huhu.to/live`, ~10k channels, 17 countries). `lib/huhu.js` pages the whole catalog (300/page, cached 5 min, refreshed in the background) and groups variants of a channel (same country, name without the `(6)` source number and HD/FHD/HEVC/RAW suffixes) into one `tv` meta whose streams are the variants. The current/next EPG programme goes into `releaseInfo`/`description`.

- Catalogs: `HUHU Live TV` (`tv/huhu-live`, search + country genre; Turkey ranked first) and `HUHU Turkey` (`tv/huhu-tr`, trending order).
- Streams: `/hu/<huhu id>/index.m3u8`. The router resolves via `/live/resolve` (forwarding any returned headers), rewrites variants to `/hu/<id>/v/...` and segments to `/hu/<id>/s/...`, and streams segments through. Many upstreams are plain `http://109.205.187.150:8008`, so proxying is what makes them playable over HTTPS. A 4xx re-resolves once, since tokens expire.
- Some variants are dead upstream (502 or timeout from huhu's own hosts). Pick another source of the same channel.

## TimStreams

`lib/tim.js`, public JSON API at `https://tim-streams.com/api/{live-upcoming,channels}`. Two catalogs: `TimStreams Events` (shown from 6h before to 6h after start; API times are US Eastern) and `TimStreams Channels` (24/7). VIP streams are dropped. A stream id (`prodigyliquise.ddns.net/<id>`) resolves like the site's player: `/stream/<id>` has `<meta name="tk">`, `tims-001.servehttp.com/p/<tk>` returns a ticket where byte 0 is `r` and `url[i-1] = b[i] ^ tk[(i-1)%len] ^ ((r+i-1)&255)`. The m3u8 host needs Referer/Origin `https://tim-streams.com`. Proxied at `/tim/<b64 id>/index.m3u8`.

## NTV

`lib/ntv.js`, `https://ntv.st/api/get-matches?server=falcon&type=both`. Only the falcon server is used: its sources wrap a plain m3u8 as `livelive24.com/test.html?url=<m3u8>` (Referer `https://player.787200.com/` needed by some CDNs). Sources without a direct m3u8 (sportsframe iframes) are skipped. raptor (streamer.st = ppv.st CDN), titan (cdnlivetv, same outage as ss99) and phoenix (dlhd, Turnstile) do not play from the server. Catalog `NTV Events` (live first, e-sports last). Proxied at `/ntv/<b64 match~index>/index.m3u8`.

Both use `lib/hlsproxy.js`, a generic router: master -> `/v/` variants -> `/s/` segments through the shared segment cache, forwarding the source's headers, and only fetching origins it emitted itself.

Search: every catalog that can answer a name search declares `{ name: 'search' }`, so Stremio's global search hits ppv, ss99 and huhu together.

## Env vars

| var | default | meaning |
|---|---|---|
| `PORT` | `7000` | listen port |
| `BASE_URL` | derived from request `Host` / `X-Forwarded-*` | public origin used in stream URLs |
| `ENABLE_PPV` | unset | set to `1` to show the ppv.st catalogs (hidden by default: ppv.st's video CDN blocks this server's IP) |
| `STUB_RESOLVE` | unset | if set, resolver returns a fixed fake URL (smoke testing) |

## Known limitation

The resolver (`lib/resolve.js`) depends on the site's embed bridge (`taifood-blog.asia/fetch`, a protobuf endpoint). The wire format is reverse-engineered and may change; if it does, streams fail while the catalog keeps working. Without `lib/resolve.js` the server starts with a stub that throws `resolver not implemented`.
