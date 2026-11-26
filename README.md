# Pub Compass

Garmin Connect IQ watch app for Instinct 2 (`instinct2`) and Instinct 2X (`instinct2x`). Open this repository in VS Code and run **Monkey C: Build Current Project**. Configure `monkeyC.developerKeyPath` to a local Garmin developer key. The app requires Positioning, Communications and Sensor permissions.

## Live pub lookup

The watch makes one GET request with its GPS coordinates to the Cloudflare Worker endpoint in `source/PubService.mc`. The Worker validates UK coordinates, applies a per-client rate limit, and queries public OpenStreetMap Overpass mirrors with a fixed pub-only query. It widens the radius up to 20 km until at least three pubs are nearby (returning up to ten from whichever round succeeded), caches Overpass results by approximately 1 km area for five minutes, and returns the nearest pubs in compact JSON. The watch retains its last successful results for offline use and refreshes after moving more than 300 m.

See [worker/README.md](worker/README.md) to create and deploy the Worker. Set the GitHub Actions secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`, run **Deploy Pub Compass Worker**, then replace the placeholder `API_URL` in the watch source with your deployed `workers.dev` endpoint.

Overpass is a community service and can be busy or rate-limited; mirror fallback, area caching and bounded search reduce requests but cannot guarantee availability. Errors leave the watch's cached results available. The watch credits © OpenStreetMap contributors; data is available under the ODbL.

## Controls and device validation

On the compass screen, Up/Down changes the target, Start opens the pub list, Menu refreshes, and Back exits. On no-pubs and no-phone screens, Start retries. Opening-hours strings are interpreted only for the documented subset; unsupported syntax displays “Hours unknown”.

SDK 9.3.0 provides `instinct2x`, including Solar Tactical. SDK 8.1.1 exposes `instinct2`. The simulator cannot verify phone-bridged networking, magnetometer calibration or real-world battery use.
