import assert from "node:assert/strict";
import test from "node:test";
import { handleRequest } from "./index.js";

class MemoryCache {
  #responses = new Map();

  async match(request) {
    const response = this.#responses.get(request.url);
    return response?.clone() ?? null;
  }

  async put(request, response) {
    this.#responses.set(request.url, response.clone());
  }
}

function createContext() {
  const pending = [];
  return {
    pending,
    waitUntil(promise) {
      pending.push(promise);
    },
  };
}

function createEnvironment({ allowed = true, cache = new MemoryCache() } = {}) {
  return {
    CACHE: cache,
    RATE_LIMITER: {
      async limit() {
        return { success: allowed };
      },
    },
  };
}

function pub(name, latitude, longitude, extraTags = {}) {
  return {
    type: "node",
    lat: latitude,
    lon: longitude,
    tags: { amenity: "pub", name, ...extraTags },
  };
}

function pubsAround(latitude, longitude, count, startDistance = 50) {
  return Array.from({ length: count }, (_, index) =>
    pub(
      `Pub ${index + 1}`,
      latitude + ((index + 1) * startDistance) / 111_320,
      longitude,
      index === 0 ? { opening_hours: "Mo-Su 11:00-23:00" } : {},
    ),
  );
}

function makeRequest(
  path = "/api/pubs?lat=52.0567&lon=1.1482",
  options = {},
) {
  const headers = new Headers(options.headers);
  headers.set("CF-Connecting-IP", "203.0.113.10");
  return new Request(`https://pub-compass-api.example.workers.dev${path}`, {
    method: options.method ?? "GET",
    headers,
  });
}

test("returns nearest ten as JSON with the exact Garmin MIME type", async () => {
  const environment = createEnvironment();
  const context = createContext();
  const targetLat = 52.0567;
  const targetLon = 1.1482;
  const elements = pubsAround(targetLat, targetLon, 12).reverse();
  const response = await handleRequest(
    makeRequest(),
    environment,
    context,
    async () => Response.json({ elements }),
  );

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "application/json");
  const payload = await response.json();
  assert.equal(payload.v, 1);
  assert.equal(payload.p.length, 10);
  assert.deepEqual(
    payload.p.map((record) => record[0]),
    Array.from({ length: 10 }, (_, index) => `Pub ${index + 1}`),
  );
  assert.equal(payload.p[0][3], "Mo-Su 11:00-23:00");
  await Promise.all(context.pending);
});

test("widens the Overpass search radius until ten nearby pubs are available", async () => {
  const context = createContext();
  const targetLat = 52.0567;
  const targetLon = 1.1482;
  const radii = [];
  let callCount = 0;
  const response = await handleRequest(
    makeRequest(),
    createEnvironment(),
    context,
    async (_endpoint, options) => {
      callCount++;
      const query = new URLSearchParams(options.body).get("data");
      const queryRadius = Number(query.match(/around:(\d+),/)[1]);
      radii.push(queryRadius);
      return Response.json({
        elements: pubsAround(targetLat, targetLon, callCount === 1 ? 2 : 12, 100),
      });
    },
  );

  assert.equal(response.status, 200);
  assert.equal((await response.json()).p.length, 10);
  assert.equal(callCount, 2);
  assert.ok(radii[1] > radii[0]);
  await Promise.all(context.pending);
});

test("falls back to the next fixed Overpass mirror after an upstream failure", async () => {
  const context = createContext();
  const endpoints = [];
  const response = await handleRequest(
    makeRequest(),
    createEnvironment(),
    context,
    async (endpoint) => {
      endpoints.push(endpoint);
      if (endpoints.length === 1) {
        return new Response("busy", { status: 429 });
      }
      return Response.json({
        elements: pubsAround(52.0567, 1.1482, 10),
      });
    },
  );

  assert.equal(response.status, 200);
  assert.equal(endpoints.length, 2);
  assert.match(endpoints[0], /maps\.mail\.ru/);
  assert.match(endpoints[1], /overpass-api\.de/);
  await Promise.all(context.pending);
});

test("caches raw Overpass results by area and radius, then reranks for the exact fix", async () => {
  const cache = new MemoryCache();
  const environment = createEnvironment({ cache });
  let upstreamCalls = 0;
  const fetchImpl = async () => {
    upstreamCalls++;
    return Response.json({
      elements: pubsAround(52.0567, 1.1482, 10),
    });
  };

  const firstContext = createContext();
  const firstResponse = await handleRequest(
    makeRequest(),
    environment,
    firstContext,
    fetchImpl,
  );
  await Promise.all(firstContext.pending);

  const secondContext = createContext();
  const secondResponse = await handleRequest(
    makeRequest("/api/pubs?lat=52.0568&lon=1.1483"),
    environment,
    secondContext,
    fetchImpl,
  );

  assert.equal(firstResponse.status, 200);
  assert.equal(secondResponse.status, 200);
  assert.equal(upstreamCalls, 1);
});

test("deduplicates a mapped point and building but retains unnamed pubs", async () => {
  const context = createContext();
  const elements = [
    pub("The Fox", 52.0567, 1.1482),
    {
      type: "way",
      center: { lat: 52.05671, lon: 1.1482 },
      tags: { amenity: "pub", name: "The Fox" },
    },
    { type: "node", lat: 52.0568, lon: 1.1482, tags: { amenity: "pub" } },
    ...pubsAround(52.0567, 1.1482, 9),
  ];
  const response = await handleRequest(
    makeRequest(),
    createEnvironment(),
    context,
    async () => Response.json({ elements }),
  );

  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(payload.p.filter((record) => record[0] === "The Fox").length, 1);
  assert.ok(payload.p.some((record) => record[0] === null));
  await Promise.all(context.pending);
});

test("returns no pubs after the maximum search radius is exhausted", async () => {
  const context = createContext();
  const radii = [];
  const response = await handleRequest(
    makeRequest(),
    createEnvironment(),
    context,
    async (_endpoint, options) => {
      const query = new URLSearchParams(options.body).get("data");
      radii.push(Number(query.match(/around:(\d+),/)[1]));
      return Response.json({ elements: [] });
    },
  );

  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { v: 1, p: [] });
  // Zero pubs at the first radius jumps straight to the maximum radius.
  // Query radii include the ~1 km area margin, so assert on bounds.
  assert.equal(radii.length, 2);
  assert.ok(radii[0] >= 1000 && radii[0] < 3000, `first radius ${radii[0]}`);
  assert.ok(radii[1] >= 20000, `second radius ${radii[1]}`);
  await Promise.all(context.pending);
});

test("rejects invalid coordinates before calling the limiter or Overpass", async () => {
  let limited = false;
  const context = createContext();
  const response = await handleRequest(
    makeRequest("/api/pubs?lat=91&lon=1"),
    {
      RATE_LIMITER: {
        async limit() {
          limited = true;
          return { success: true };
        },
      },
      CACHE: new MemoryCache(),
    },
    context,
    async () => {
      assert.fail("Overpass must not be queried for invalid coordinates.");
    },
  );

  assert.equal(response.status, 400);
  assert.equal(limited, false);
});

test("enforces the configured per-client rate limit", async () => {
  const response = await handleRequest(
    makeRequest(),
    createEnvironment({ allowed: false }),
    createContext(),
    async () => {
      assert.fail("Overpass must not be queried after rate limiting.");
    },
  );

  assert.equal(response.status, 429);
  assert.equal(response.headers.get("retry-after"), "60");
});

test("serves lookups when the rate-limit binding is absent", async () => {
  const context = createContext();
  const response = await handleRequest(
    makeRequest(),
    { CACHE: new MemoryCache() },
    context,
    async () => Response.json({ elements: pubsAround(52.0567, 1.1482, 12) }),
  );

  assert.equal(response.status, 200);
  assert.equal((await response.json()).p.length, 10);
  await Promise.all(context.pending);
});

test("exposes health and rejects unknown paths and methods", async () => {
  const health = await handleRequest(
    makeRequest("/health"),
    createEnvironment(),
    createContext(),
    async () => assert.fail("Health check must not call Overpass."),
  );
  const unknown = await handleRequest(
    makeRequest("/other"),
    createEnvironment(),
    createContext(),
    async () => assert.fail("Unknown paths must not call Overpass."),
  );
  const post = await handleRequest(
    makeRequest("/api/pubs?lat=52.0567&lon=1.1482", { method: "POST" }),
    createEnvironment(),
    createContext(),
    async () => assert.fail("POST must not call Overpass."),
  );

  assert.equal(health.status, 200);
  assert.equal(unknown.status, 404);
  assert.equal(post.status, 405);
});
