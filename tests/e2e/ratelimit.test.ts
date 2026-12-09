import { beforeEach, describe, expect, it } from "vitest";

import { send, sleep, tokenOf } from "../support/http.js";
import type { Reply } from "../support/http.js";

// RateLimit per client address (helm/values.yaml, "rateLimit"): trading 10 a second with a burst of 20 (requirement
// 23), the other API routes 50 a second with a burst of 100, creating a tenant 5 every 10 s with a burst of 5 (5 an hour
// in prod). Each test starts after a pause, so every bucket is full again.
const FLOOD = 100;

const flood = (method: string, path: string): Promise<Reply[]> => {
  const token = tokenOf({ groups: ["/trader"] });
  return Promise.all(Array.from({ length: FLOOD }, () => send({ method, path, token, unpaced: true })));
};

beforeEach(async () => {
  await sleep(3000);
});

describe("rate limits", () => {
  it("cut a flood on /v1/trading short with 429, which carries the no-store header", async () => {
    const replies = await flood("POST", "/v1/trading/orders");
    const limited = replies.filter((reply) => reply.status === 429);
    const served = replies.filter((reply) => reply.status === 200);
    // The burst of 20, plus what refills while the flood lasts.
    expect(limited.length).toBeGreaterThanOrEqual(20);
    expect(served.length).toBeGreaterThanOrEqual(15);
    for (const reply of limited) {
      expect(reply.backend).toBeNull();
      expect(reply.headers["cache-control"]).toBe("private, no-store");
    }
  });

  it("let the same flood through on another API route, whose burst is 100", async () => {
    const replies = await flood("GET", "/v1/market-data/prices");
    expect(replies.filter((reply) => reply.status === 429)).toEqual([]);
    expect(replies.every((reply) => reply.status === 200 && reply.backend === "market-data")).toBe(true);
  });

  it("cut repeated tenant creations short after the burst of 5, and count only callers with a valid token", async () => {
    const token = tokenOf({ groups: ["/trader"] });
    const anonymous = await Promise.all(Array.from({ length: 10 }, () => send({ method: "POST", path: "/v1/tenants", unpaced: true })));
    expect(anonymous.every((reply) => reply.status === 401)).toBe(true);

    const replies = await Promise.all(Array.from({ length: 12 }, () => send({ method: "POST", path: "/v1/tenants", token, unpaced: true })));
    const limited = replies.filter((reply) => reply.status === 429);
    expect(replies.filter((reply) => reply.status === 200 && reply.backend === "tenants").length).toBeGreaterThanOrEqual(4);
    expect(limited.length).toBeGreaterThanOrEqual(6);
    for (const reply of limited) {
      expect(reply.backend).toBeNull();
      expect(reply.headers["cache-control"]).toBe("private, no-store");
    }
    // Its own bucket: the other tenants routes are not limited by it.
    expect((await send({ method: "GET", path: "/v1/me", token, unpaced: true })).status).toBe(200);
  });

  it("fill up again: after a pause trading answers", async () => {
    const reply = await send({ method: "POST", path: "/v1/trading/orders", token: tokenOf({ groups: ["/trader"] }), unpaced: true });
    expect(reply.status).toBe(200);
    expect(reply.backend).toBe("trading");
  });
});
