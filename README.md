# 🛰 HAM: High-Apogee Monitor

An interactive 3D globe that plots live satellites in orbit using the [n2yo API](https://www.n2yo.com/api/). Search for a satellite, jump to it, and follow it while its orbit path is drawn in real time — on a desktop browser or on your phone.

HAM is meant to run on your own network, for yourself or your household. It's not built to be a shared, multi-user, or public-facing service.

## Features

- **A detailed globe.** NASA satellite imagery that sharpens as you zoom, down to about 500 m per pixel, with real day and night, city lights, sunlight on the sea, an atmosphere, and the actual stars. Only the part you're looking at is ever loaded, and the graphics card does the moving, so it stays smooth with thousands of satellites.
- **Three globe styles.** The layers button switches between satellite imagery, a map with country outlines, and flat land and ocean colors. Day and night, country borders and a slow spin can each be turned on or off.
- **What's above you, live.** Every satellite over your location, updated continuously: they appear as they rise and go as they set. Low, medium, fixed (geostationary) and long orbits each have their own color and can be hidden, along with whole groups such as Starlink. Filter by category, or by how high in the sky to look.
- **Sky chart.** Your sky as seen from the ground, with straight up in the middle and the horizon round the edge. Satellites far out in space, like GPS, show up here even when the globe is zoomed in past them. For a satellite you're following it draws the path of the pass, with times.
- **Search everything.** Finds any object in orbit by catalogue name, common name ("Hubble"), amateur radio name ("AO-91") or catalogue number, whether or not it's above you.
- **Follow mode.** Click a satellite, on the globe, the sky chart or a list, to lock the camera onto it. You get where to look, its next passes, its orbit, the area that can see it, and optionally its path over the ground.
- **Radio frequencies with Doppler.** Lists the satellite's transmitters (downlink, uplink and beacon, plus mode), corrected for Doppler while it's above your horizon. They're merged from two keyless sources and labelled by origin. One is the [SatNOGS DB](https://db.satnogs.org/), resolved by the satellite's `sat_id` rather than its NORAD id, which is more complete and also reaches entries SatNOGS stores without a NORAD id. The other is the [JE9PEL amateur-satellite list](https://www.ne.jp/asahi/hamradio/je9pel/). Not every satellite turns up in either. The browser remembers what it last saw, so a satellite you've opened before shows its frequencies right away and updates in the background.
- **About this satellite.** The catalogue entry for whatever you're tracking: when it launched, who owns it, where it went up from, what sort of object it is, its orbit and roughly how big it is. That comes from [CelesTrak's satellite catalogue](https://celestrak.org/), which has a row for every tracked object. A few thousand satellites also have a Wikipedia article, looked up by catalogue number from a table baked into the repo so it can't wander onto a different satellite.
- **Next passes and the closest one.** Lists the next few passes with their direction, length and height, and finds the closest pass within a window you choose, up to 28 days ahead.
- **Favorites and pass reminders.** Star a satellite and pick how many minutes of notice you want, and your browser will notify you shortly before it rises over you. The rise time is worked out on your own device from the orbital elements, and your favorites and reminders live only in your browser's local storage.
- **Works on phones.** On small screens the sidebar becomes a bottom sheet. Swipe or tap the top of it to expand it. Follow a satellite and its details lead the sheet automatically. Drag with one finger to rotate the globe, pinch with two to zoom, and the rotation speed eases off as you zoom in so it stays controllable instead of racing.
- **n2yo proxy.** A tiny, zero-dependency Node server proxies every n2yo call, so your API key stays off the frontend and CORS is handled for you. Responses are cached briefly to stay within n2yo's rate limits. No `npm install` needed.

## Setup

### With Docker (recommended)

You only need Docker installed, not Node.

1. **Get a free n2yo API key.**
   Register at <https://www.n2yo.com/api/>. Once you sign in, your API key is shown in your account.

2. **Add your key.**
   Copy the example env file and paste your key in:
   ```bash
   cp .env.example .env
   ```
   Then edit `.env` and set `N2YO_API_KEY=...`

3. **Start it.**
   ```bash
   docker compose up -d
   ```
   This pulls the published image from GitHub's container registry and runs it. No build step, no Dockerfile needed on your machine.

4. **Open** <http://localhost:10489> in your browser, or `http://<your machine's LAN IP>:10489` from another device on your network.
   Allow location access when prompted so the overhead view is centered on you. Browsers only show that prompt on HTTPS or on localhost, so on another device over plain HTTP (the normal case on a LAN) type your latitude and longitude, or pick your spot on the globe. If you choose "Remember", you only have to do it once.

If you'd rather skip compose, this is the same thing by hand:
```bash
docker pull ghcr.io/shaunhanrahan/ham:latest
docker run -d --name ham -p 10489:10489 --env-file .env ghcr.io/shaunhanrahan/ham:latest
```

If you change `PORT` in `.env`, update the port mapping (`10489:10489` above) to match.

If you've cloned this repo and want to run your own changes instead of the published image, build and tag it yourself first, and compose will use that instead of pulling:
```bash
docker build -t ghcr.io/shaunhanrahan/ham:latest .
docker compose up -d
```
If the globe or textures ever look wrong in your own build, rebuild without the cache to force a clean re-download: `docker build --no-cache -t ghcr.io/shaunhanrahan/ham:latest .`

### Without Docker

All you need is Node 18 or newer.

1. Get a key and set up your `.env` file the same way as steps 1 and 2 above.
2. Run it:
   ```bash
   npm start
   ```
   (or just `node server.js`)

   On the first start, the server downloads its front-end libraries, font, star list and globe textures into `public/vendor/` and serves them from there afterwards, so the browser never depends on a CDN. Close-up imagery is fetched from NASA by the server the first time somebody zooms into an area, then kept in `public/vendor/tiles` (up to 500 MB; set `TILE_CACHE_MB` in `.env` to change it, oldest files go first). Without internet you still get the whole globe, just not new close-ups. So the first run needs internet, which it already does for the satellite data anyway.
3. Open <http://localhost:10489> in your browser and allow location access when prompted, same as above.

Either way you run it, the security posture is the same: no built-in auth on the `/api/*` proxy, so keep it on a network you trust rather than exposing it to the wider internet (more on that in Security & deployment below).

### Pointing HAM at your own API server

HAM gets its satellite data from n2yo.com by default, but the backend URL is configurable. If you run an n2yo-compatible server of your own — one that serves the same REST paths and JSON shapes, such as SatTrackAPI, which computes everything locally from CelesTrak orbital data — point HAM at it in your `.env`:

```
N2YO_BASE=http://sattrackapi:8000/rest/v1/satellite
```

With your own backend there's no key to register and no rate limits to budget for, so `N2YO_API_KEY` can be left unset. Everything else works exactly as before: frequencies still come from SatNOGS and JE9PEL, summaries from Wikipedia.

If both run under Docker, put them on the same compose network and keep the API container unpublished — HAM reaches it by service name, and nothing else can:

```yaml
services:
  ham:
    image: ghcr.io/shaunhanrahan/ham:latest
    ports:
      - "10489:10489"
    environment:
      N2YO_BASE: "http://sattrackapi:8000/rest/v1/satellite"
    restart: unless-stopped

  sattrackapi:
    build: ./sattrackapi
    volumes:
      - ./sattrackapi-data:/data   # orbital-element cache, survives restarts
    restart: unless-stopped
    # no ports: -- only reachable from other containers, like ham above
```

## How it works

```
browser (three.js + satellite.js)
        │  /api/above, /api/tles, /api/search, /api/frequencies/:id, /tiles
        ▼
  Node proxy (server.js)  ──►  api.n2yo.com      (positions, TLEs; adds your API key)
                          ├──►  db.satnogs.org    (transmitter frequencies; no key)
                          └──►  gibs.earthdata.nasa.gov  (close-up imagery; no key)
```

(The first arrow goes to whatever `N2YO_BASE` points at — n2yo.com unless you've configured your own server.)

- The overhead view comes from n2yo's `/above` endpoint, where one call returns many satellites.
- For each of those the app fetches the TLE (orbital elements) once, then works out its position in your browser with [satellite.js](https://github.com/shashwatak/satellite-js) about once a second. The graphics card fills in the motion between, so it's smooth without hammering the API.
- The front end is plain JavaScript modules in `public/js`, with no build step: `orbit.js` (the maths), `sats.js` (which satellites are above you), `earth.js` and `globe.js` (the 3D view), `skyplot.js` and `app.js` (the page). `npm test` checks the maths against satellite.js, once `npm start` has downloaded it.

## Notes on rate limits

n2yo enforces hourly limits per endpoint: above 100/hr, tle 1000/hr, positions 1000/hr, passes 100/hr. HAM only uses the first two:

- `/above` is called every 5 minutes to discover what has come over the horizon (roughly 12 an hour per open page). The server shares each answer for 2 minutes.
- TLEs are kept in the browser for 12 hours and on the server for 6, so everyone in the house shares them. The server counts what it has spent and stops loading them in bulk at 900 in an hour, keeping the last 100 for satellites you open yourself.
- Each refresh loads orbits for at most 60 new low satellites and 90 high ones, highest in your sky first, so a new location fills in over the first few refreshes rather than using up the hour at once. The page says how many aren't shown yet.

None of this applies if HAM is pointed at your own API server (see "Pointing HAM at your own API server" above) — there are no quotas to manage then.

## Customizing

- **Default category and part of the sky.** Edit the `category` and `radius` `<select>`s in `public/index.html`.
- **Refresh rate.** The end of `discover()` in `public/js/app.js` sets how often `/above` is asked: 5 minutes on n2yo, 1 minute on your own server.
- **Colors.** The interface colors are at the top of `public/app.css`; the orbit colors are `BAND_COLORS` in `public/js/globe.js`.
- **Refreshing the baked data.** `data/norad-wiki.json` (catalogue number to Wikipedia article) and `data/satcat-codes.json` (owner and launch-site codes) are built by `node scripts/build-data.mjs`. Both change slowly, so re-running it every few months is plenty. The catalogue itself re-downloads on its own once the local copy is a week old.

## Security & deployment

- **Run it behind your own auth, or on a trusted network.** The `/api/*` proxy has no built-in authentication or rate-limiting; it just forwards requests to n2yo using your API key. Exposed raw to the internet, it becomes an open proxy that anyone could use to burn through your n2yo quota, so don't deploy it publicly without an auth layer in front.
- **Keep your key out of git.** Your n2yo key lives only in `.env`, which is already in `.gitignore`, so never commit it. `.env.example` holds a placeholder and nothing else. If your key is ever exposed, rotate it in your [n2yo account](https://www.n2yo.com/api/).
- Untrusted catalog text (satellite names, transmitter descriptions) is only ever inserted as text, never as HTML. The proxy also constrains the upstream parameters (NORAD ids must be numbers; names are sent only as URL-encoded query values) and pins every upstream (n2yo, SatNOGS, JE9PEL, NASA GIBS, Wikipedia/Wikidata) to a fixed host, so there's no injection or SSRF surface.

### Checking your key hasn't leaked into git

If you've forked or cloned this repo and are pushing your own changes, it's worth a quick check before each push that your key is still only in `.env`:

```bash
# 1. Confirm .env is ignored (should print: .env)
git check-ignore .env

# 2. Make sure the key isn't staged or committed anywhere (should print nothing)
git grep -nI "$(grep -E '^N2YO_API_KEY=' .env | cut -d= -f2-)" 2>/dev/null

# 3. Review exactly what you're about to commit
git status
```

If `.env` ever shows up as tracked, remove it (`git rm --cached .env`) and rotate the key at n2yo. Once a secret has been pushed, treat it as compromised even if you delete it afterwards.

## Credits

Earth imagery is Blue Marble and Black Marble from [NASA's Global Imagery Browse Services (GIBS)](https://earthdata.nasa.gov/gibs), part of NASA's Earth Science Data and Information System. Stars come from [d3-celestial](https://github.com/ofrohn/d3-celestial), borders from [Natural Earth](https://www.naturalearthdata.com/), and the typeface is [B612](https://github.com/polarsys/b612), drawn for aircraft cockpit screens.
