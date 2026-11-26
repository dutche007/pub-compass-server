const API_PATH = "/api/pubs";
const AREA_SIZE_DEGREES = 0.01;
const SEARCH_RADII_METERS = [1_000, 3_000, 8_000, 20_000];
// Widening stops as soon as this many pubs are found; up to MAX_RETURNED_PUBS
// are still returned from whichever round succeeded. Fewer required pubs means
// fewer widening rounds, which keeps lookups inside the request budget.
const WIDEN_THRESHOLD_PUBS = 3;
const MAX_RETURNED_PUBS = 10;
const CACHE_SECONDS = 300;
const HEDGE_STAGGER_MS = 750;
const REQUEST_BUDGET_MS = 15_000;
const EARTH_RADIUS_METERS = 6_371_008.8;
const UK_BOUNDS = { minLat: 49.5, maxLat: 61, minLon: -11, maxLon: 3.5 };
const OVERPASS_MIRRORS = [
  "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
  "https://overpass-api.de/api/interpreter",
  "https://overpass.private.coffee/api/interpreter",
  "https://overpass.kumi.systems/api/interpreter",
];
const USER_AGENT =
  "PubCompass/1.0 (+https://github.com/dutche007/pub-compass-server)";

function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET, OPTIONS",
      "access-control-allow-headers": "Accept",
      "x-content-type-options": "nosniff",
      ...extraHeaders,
    },
  });
}

function haversineMeters(lat1, lon1, lat2, lon2) {
  const toRadians = (degrees) => (degrees * Math.PI) / 180;
  const deltaLat = toRadians(lat2 - lat1);
  const deltaLon = toRadians(lon2 - lon1);
  const latitude1 = toRadians(lat1);
  const latitude2 = toRadians(lat2);
  const a =
    Math.sin(deltaLat / 2) ** 2 +
    Math.cos(latitude1) * Math.cos(latitude2) * Math.sin(deltaLon / 2) ** 2;
  return 2 * EARTH_RADIUS_METERS * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function getArea(latitude, longitude) {
  const latitudeIndex = Math.floor(latitude / AREA_SIZE_DEGREES);
  const longitudeIndex = Math.floor(longitude / AREA_SIZE_DEGREES);
  const minLat = latitudeIndex * AREA_SIZE_DEGREES;
  const minLon = longitudeIndex * AREA_SIZE_DEGREES;
  const maxLat = minLat + AREA_SIZE_DEGREES;
  const maxLon = minLon + AREA_SIZE_DEGREES;
  const centerLat = (minLat + maxLat) / 2;
  const centerLon = (minLon + maxLon) / 2;
  const marginMeters = Math.max(
    ...[minLat, maxLat].flatMap((cornerLat) =>
      [minLon, maxLon].map((cornerLon) =>
        haversineMeters(centerLat, centerLon, cornerLat, cornerLon),
      ),
    ),
  );
  return {
    key: `${latitudeIndex}/${longitudeIndex}`,
    latitudeIndex,
    longitudeIndex,
    centerLat,
    centerLon,
    marginMeters,
  };
}

function cacheRequest(origin, area, radiusMeters) {
  const url = new URL(
    `/v1/${area.key}/${radiusMeters}`,
    origin,
  );
  return new Request(url);
}

function overpassQuery(latitude, longitude, radiusMeters) {
  return `[out:json][timeout:15];nwr["amenity"="pub"](around:${radiusMeters},${latitude},${longitude});out center tags;`;
}

async function attemptMirror(endpoint, query, fetchImpl, deadline) {
  const remaining = deadline - Date.now();
  // Keep a little budget in reserve so a failure can still produce a clean
  // error response instead of being cut off mid-flight.
  const timeoutMs = remaining - 1_500;
  if (timeoutMs < 500) {
    throw new Error("request budget exhausted before the attempt started");
  }
  const response = await fetchImpl(endpoint, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/x-www-form-urlencoded; charset=UTF-8",
      "user-agent": USER_AGENT,
    },
    body: new URLSearchParams({ data: query }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    console.warn("Overpass mirror failed:", new URL(endpoint).hostname, response.status);
    throw new Error(`Overpass returned HTTP ${response.status}`);
  }

  const data = await response.json();
  if (!data || !Array.isArray(data.elements)) {
    console.warn("Overpass mirror returned an invalid response:", new URL(endpoint).hostname);
    throw new Error("Overpass response is missing elements.");
  }
  return data.elements;
}

async function fetchOverpass(query, fetchImpl, deadline) {
  let winner = null;
  const failures = [];
  const pending = [];

  for (let index = 0; index < OVERPASS_MIRRORS.length; index++) {
    if (winner !== null) {
      break;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      break;
    }
    const endpoint = OVERPASS_MIRRORS[index];
    pending.push(
      attemptMirror(endpoint, query, fetchImpl, deadline)
        .then((elements) => {
          winner = elements;
          return elements;
        })
        .catch((error) => {
          failures.push(`${new URL(endpoint).hostname}: ${error.message}`);
          return null;
        }),
    );
    if (winner !== null) {
      break;
    }

    // Hedge: give the current attempt a short head start, then start the
    // next mirror while the previous ones are still running. Poll briefly
    // so a fast success skips the rest of the stagger delay.
    const nap = Math.min(HEDGE_STAGGER_MS, deadline - Date.now());
    for (let waited = 0; waited < nap && winner === null; waited += 100) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  await Promise.all(pending);
  if (winner !== null) {
    return winner;
  }
  throw new Error(`All Overpass mirrors failed: ${failures.join("; ")}`);
}

function normalizeElement(element) {
  const tags = element?.tags;
  if (!tags || tags.amenity !== "pub") {
    return null;
  }

  const latitude = element.lat ?? element.center?.lat;
  const longitude = element.lon ?? element.center?.lon;
  if (
    !Number.isFinite(latitude) ||
    !Number.isFinite(longitude) ||
    latitude < -90 ||
    latitude > 90 ||
    longitude < -180 ||
    longitude > 180
  ) {
    return null;
  }

  const name = typeof tags.name === "string" && tags.name.trim() ? tags.name : null;
  const openingHours =
    typeof tags.opening_hours === "string" && tags.opening_hours.trim()
      ? tags.opening_hours
      : null;
  return { name, latitude, longitude, openingHours };
}

function deduplicatePubs(pubs) {
  const sorted = pubs.sort((a, b) => a.distanceMeters - b.distanceMeters);
  const namedPubs = new Map();
  const result = [];

  for (const pub of sorted) {
    if (pub.name === null) {
      result.push(pub);
      continue;
    }

    const key = pub.name.trim().toLowerCase();
    const sameName = namedPubs.get(key) ?? [];
    if (
      sameName.some(
        (existing) =>
          haversineMeters(
            existing.latitude,
            existing.longitude,
            pub.latitude,
            pub.longitude,
          ) <= 30,
      )
    ) {
      continue;
    }
    sameName.push(pub);
    namedPubs.set(key, sameName);
    result.push(pub);
  }

  return result;
}

function nextRadiusIndex(index, pubCount) {
  const lastIndex = SEARCH_RADII_METERS.length - 1;
  if (pubCount === 0) {
    return lastIndex;
  }
  if (pubCount <= 4) {
    return Math.min(index + 2, lastIndex);
  }
  return index + 1;
}

async function getAreaElements(area, radiusMeters, origin, env, context, fetchImpl, deadline) {
  const cache = env.CACHE ?? caches.default;
  const cacheKey = cacheRequest(origin, area, radiusMeters);
  const cached = await cache.match(cacheKey);
  if (cached) {
    const elements = await cached.json();
    if (Array.isArray(elements)) {
      return elements;
    }
    throw new Error("Cached Overpass data is invalid.");
  }

  const queryRadius = Math.ceil(radiusMeters + area.marginMeters);
  const query = overpassQuery(area.centerLat, area.centerLon, queryRadius);
  const elements = await fetchOverpass(query, fetchImpl, deadline);
  const cacheResponse = new Response(JSON.stringify(elements), {
    headers: { "cache-control": `public, max-age=${CACHE_SECONDS}` },
  });
  context.waitUntil(cache.put(cacheKey, cacheResponse));
  return elements;
}

async function handlePubsRequest(request, env, context, fetchImpl) {
  const url = new URL(request.url);
  const latitude = Number(url.searchParams.get("lat"));
  const longitude = Number(url.searchParams.get("lon"));
  if (
    !url.searchParams.has("lat") ||
    !url.searchParams.has("lon") ||
    !Number.isFinite(latitude) ||
    !Number.isFinite(longitude) ||
    latitude < UK_BOUNDS.minLat ||
    latitude > UK_BOUNDS.maxLat ||
    longitude < UK_BOUNDS.minLon ||
    longitude > UK_BOUNDS.maxLon
  ) {
    return jsonResponse({ v: 1, error: "invalid_coordinates" }, 400);
  }

  const clientIp = request.headers.get("CF-Connecting-IP") ?? "unknown";
  if (env.RATE_LIMITER) {
    const limit = await env.RATE_LIMITER.limit({ key: clientIp });
    if (!limit.success) {
      return jsonResponse(
        { v: 1, error: "rate_limited" },
        429,
        { "retry-after": "60" },
      );
    }
  } else {
    console.warn("RATE_LIMITER binding is missing; serving without a rate limit.");
  }

  const area = getArea(latitude, longitude);
  const deadline = Date.now() + REQUEST_BUDGET_MS;
  let radiusIndex = 0;
  while (radiusIndex < SEARCH_RADII_METERS.length) {
    const radiusMeters = SEARCH_RADII_METERS[radiusIndex];
    let elements;
    try {
      elements = await getAreaElements(
        area,
        radiusMeters,
        url.origin,
        env,
        context,
        fetchImpl,
        deadline,
      );
    } catch (error) {
      console.error("Pub lookup failed:", error.message);
      return jsonResponse(
        { v: 1, error: "upstream_unavailable" },
        503,
        { "retry-after": "15" },
      );
    }

    const pubs = deduplicatePubs(
      elements
        .map(normalizeElement)
        .filter((pub) => pub !== null)
        .map((pub) => ({
          ...pub,
          distanceMeters: haversineMeters(
            latitude,
            longitude,
            pub.latitude,
            pub.longitude,
          ),
        }))
        .filter((pub) => pub.distanceMeters <= radiusMeters),
    );
    if (pubs.length >= WIDEN_THRESHOLD_PUBS || radiusIndex === SEARCH_RADII_METERS.length - 1) {
      const nearest = pubs.slice(0, MAX_RETURNED_PUBS).map((pub) => [
        pub.name,
        pub.latitude,
        pub.longitude,
        pub.openingHours,
      ]);
      if (nearest.length === 0) {
        return jsonResponse({ v: 1, p: [] }, 404);
      }
      return jsonResponse({ v: 1, p: nearest });
    }
    radiusIndex = nextRadiusIndex(radiusIndex, pubs.length);
  }

  return jsonResponse({ v: 1, p: [] }, 404);
}

export async function handleRequest(
  request,
  env,
  context,
  fetchImpl = fetch,
) {
  const url = new URL(request.url);
  if (request.method === "OPTIONS" && url.pathname === API_PATH) {
    return new Response(null, {
      status: 204,
      headers: {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET, OPTIONS",
        "access-control-allow-headers": "Accept",
        "access-control-max-age": "86400",
      },
    });
  }

  if (request.method === "GET" && url.pathname === "/health") {
    return jsonResponse({ service: "pub-compass-api", status: "ok" });
  }
  if (url.pathname !== API_PATH) {
    return jsonResponse({ v: 1, error: "not_found" }, 404);
  }
  if (request.method !== "GET") {
    return jsonResponse(
      { v: 1, error: "method_not_allowed" },
      405,
      { allow: "GET, OPTIONS" },
    );
  }

  return handlePubsRequest(request, env, context, fetchImpl);
}

export default {
  fetch(request, env, context) {
    return handleRequest(request, env, context);
  },
};
