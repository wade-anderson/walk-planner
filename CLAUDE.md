# Walk Planner

A PWA that says whether it's a good time for each saved walk, from Open-Meteo weather
(feels-like temperature, wind, rain) and, for beach walks, the Marine API tide trend. It's
served on the home server at `/walks/` by `../caddy-config` (see that repo's README and
CLAUDE.md for routing, deploys and data). `README.md` covers the features;
`architecture.txt` is the design record, so update it when the design changes.

## Branches

- `main` is the deployed version (`../caddy-config/scripts/deploy.py walk-planner` builds it from committed code).
- Browser-only mode (no server) is still supported; see below.

## Two storage modes

- **Server mode** (Docker / `npm start`): `server.js` injects `window.SERVER_STORAGE = true`
  into `index.html`, and `app.js` routes walks and settings through `api/walks` and
  `api/settings`, kept in `$DATA_DIR/data.json` (previous version in `data.prev.json`,
  written atomically by rename). Live data: `~/srv/home-site/data/walk-planner/` (the home server's live folder).
- **Browser mode** (no flag: jest tests, opening `index.html` directly): IndexedDB and
  localStorage, as before. Keep both modes working.

## Server forecast cache (keep these limits)

In server mode phones never call Open-Meteo; they read `api/weather` and `api/tide` from the
server's cache. `server.js` serves only the locations of saved walks (anything else is 404),
refreshes weather after 30 min and tide after 6 h, backs off 1 min after a failure (10 min
after HTTP 429), and stops upstream calls at 1,000/hour or 4,000/day. These exist to stay
within Open-Meteo's free-use limits; don't loosen them without asking.

## Conventions

- `server.js` has zero runtime dependencies (Node 22, `http` module). Keep it that way.
- All URLs are relative, since the app runs under `/walks/`.
- `ALLOWED_HOSTS` (comma-separated) lists the hostnames the app may be browsed at; other
  `Host` headers are refused. `localhost`, `127.0.0.1` and `[::1]` are added only outside
  production: the image sets `NODE_ENV=production`, so the container refuses loopback names,
  while `npm start` still serves `127.0.0.1:8080`.
- The service worker never caches `/api/`. When `app.js`, `style.css` or `index.html`
  change, bump `CACHE_NAME` in `sw.js` so installed phones pick up the update.
- `index.html` has a Content-Security-Policy; a new external source (CDN, API) must be
  added there.

## Tests

```bash
npm test     # jest: tests/app.test.js (jsdom, browser mode) and tests/server.test.js (node)
npm start    # local server on 127.0.0.1:8080, data in ./data (gitignored)
```

Test against a local server or the jest suite, never by sending writes to the live
`/walks/` app.

Deploy: commit, then `scripts/deploy.py walk-planner` from `../caddy-config` (never
`docker compose up`/`build` from a repo).

## Every change: tests and docs

This rule comes from `../caddy-config/CLAUDE.md` and applies to every repo the home site is
deployed from. Follow it before committing any change.

- **Tests:** write or update jest tests that cover the change, then run `npm test` and report
  the result. Use a temp `DATA_DIR`, never live data.
- **Docs:** update every doc the change affects in the same commit: this file, `README.md`,
  and `../caddy-config`'s README.md/CLAUDE.md when routes, env or deploys change.
