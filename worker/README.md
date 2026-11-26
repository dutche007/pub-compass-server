# Pub Compass API Worker

The Garmin app sends one `GET /api/pubs?lat=...&lon=...` request. The Worker validates that the fix is in the UK, applies a per-client rate limit, and asks Overpass for pubs around a cached 0.01-degree area. It widens the radius up to 20 km until at least three pubs are nearby (still returning up to ten), falls back across fixed Overpass mirrors on upstream failures, removes same-name point/building duplicates, and returns the nearest pubs as compact JSON. The Worker is not a general-purpose Overpass proxy.

The Overpass result cache is area-and-radius keyed and held in Cloudflare's per-location Cache API for five minutes. Results are re-ranked against the exact watch coordinates after every cache hit. Requests use a descriptive `User-Agent`, a fixed amenity query, a bounded search radius, and short upstream timeouts. OSM attribution remains visible in the watch UI.

## Deploy

1. Create a free Cloudflare account and enable the `workers.dev` subdomain.
2. Create an API token with permission to deploy Workers and copy the account ID. Do not commit the token.
3. In the GitHub repository settings, add Actions secrets named `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.
4. Run **Deploy Pub Compass Worker** in the GitHub Actions tab. The action runs the Worker tests before deploying `pub-compass-api`.
5. Copy the `workers.dev` URL shown by Wrangler, append `/api/pubs`, and set that full endpoint in `source/PubService.mc` as `API_URL`.
6. Build/install the Garmin app. `GET https://<worker-subdomain>.workers.dev/health` should return `{"service":"pub-compass-api","status":"ok"}`.

For local development, run `npm test` and `npx wrangler dev` from this directory. The rate-limit binding in `wrangler.jsonc` is approximate and per Cloudflare location; it is a guardrail, not a strict global quota. The deployed endpoint accepts only fixed pub lookups in the UK and never accepts arbitrary Overpass queries or URLs. Note: when deploying through Cloudflare's connected Git builds, the Worker is named `pub-compass-server` (matching the repository), so the live endpoint is `https://pub-compass-server.<subdomain>.workers.dev`.

## Limits and attribution

This uses public Overpass instances, which can be busy or rate-limited. Requests are cached and bounded, but availability is not guaranteed. The API reports a clear HTTP error if all mirrors fail; it does not pretend a failed lookup is an empty result. OSM data is © OpenStreetMap contributors and available under the ODbL. Snapshot tiles and the UK PBF builder are no longer part of this design.
