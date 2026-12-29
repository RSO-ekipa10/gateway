import { beforeEach, describe, expect, it } from "vitest";

import { send, sleep, tokenOf } from "../support/http.js";
import type { Reply } from "../support/http.js";
import { routeCases, tokenSpecFor } from "../support/table.js";
import type { RouteClass } from "../support/table.js";

// RateLimit per client address (helm/values.yaml, "rateLimit"): trading 10 a second with a burst of 20 (requirement
// 23), the other API routes 50 a second with a burst of 100, creating a tenant 5 every 10 s with a burst of 5 (5 an hour
// in prod), what sends a mail 5 every 10 s with a burst of 10 (3 an hour with a burst of 20 in prod). Each test starts after a pause, so every bucket is full again.
const FLOOD = 100;

// What each class announces in RateLimit-Policy with the default values: its own limit, quota q per w seconds.
const POLICY: Record<RouteClass, string> = {
  public: '"public";q=20;w=1',
  static: '"public";q=20;w=1',
  web: '"public";q=20;w=1',
  "sign-up": '"sign-up";q=5;w=10',
  user: '"api";q=50;w=1',
  "platform-admin": '"api";q=50;w=1',
  trading: '"trading";q=10;w=1',
  "tenant-create": '"tenant-create";q=5;w=10',
};

const flood = (method: string, path: string, length = FLOOD): Promise<Reply[]> => {
  const token = tokenOf({ groups: ["/trader"] });
  return Promise.all(Array.from({ length }, () => send({ method, path, token, unpaced: true })));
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
      expect(reply.headers["ratelimit-policy"]).toBe(POLICY.trading);
    }
  });

  it("cut a flood of guessed share links short, though the lookup is public", async () => {
    // Twice the usual flood: the burst is 60 here, and 20 a second refill.
    const replies = await flood("POST", "/v1/shared-markets/lookup", 2 * FLOOD);
    const limited = replies.filter((reply) => reply.status === 429);
    expect(limited.length).toBeGreaterThanOrEqual(40);
    expect(limited.every((reply) => reply.backend === null)).toBe(true);
  });

  it("are announced in RateLimit-Policy on every route class, the 401 included, and not on a blocked path", async () => {
    for (const cls of Object.keys(POLICY) as RouteClass[]) {
      const c = routeCases.find((routeCase) => routeCase.cls === cls);
      if (!c) throw new Error(`no route case of the class ${cls}`);
      const spec = tokenSpecFor(cls);
      const reply = await send({ method: c.method, path: c.path, token: spec && tokenOf(spec) });
      expect(reply.status, cls).toBe(200);
      expect(reply.headers["ratelimit-policy"], cls).toBe(POLICY[cls]);
    }
    const anonymous = await send({ method: "GET", path: "/v1/me" });
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers["ratelimit-policy"]).toBe(POLICY.user);
    const blocked = await send({ method: "GET", path: "/v1/internal/events" });
    expect(blocked.status).toBe(403);
    expect(blocked.headers["ratelimit-policy"]).toBeUndefined();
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

    // One alone first: of requests that arrive together as the first ones, each may find a new count.
    await send({ method: "POST", path: "/v1/tenants", token, unpaced: true });
    const replies = await Promise.all(Array.from({ length: 12 }, () => send({ method: "POST", path: "/v1/tenants", token, unpaced: true })));
    const limited = replies.filter((reply) => reply.status === 429);
    expect(replies.filter((reply) => reply.status === 200 && reply.backend === "tenants").length).toBeGreaterThanOrEqual(3);
    expect(limited.length).toBeGreaterThanOrEqual(6);
    for (const reply of limited) {
      expect(reply.backend).toBeNull();
      expect(reply.headers["cache-control"]).toBe("private, no-store");
    }
    // Its own bucket: the other tenants routes are not limited by it.
    expect((await send({ method: "GET", path: "/v1/me", token, unpaced: true })).status).toBe(200);
  });

  it("let no script use up the day's mails: each form that sends one is cut short, and signing in goes on", async () => {
    for (const [method, path] of [
      ["POST", "registration?"],
      ["POST", "registration/?"],
      ["GET", "required-action?execution=VERIFY_EMAIL&"],
      ["POST", "required-action?execution=UPDATE_EMAIL&"],
      ["POST", "reset-credentials?"],
    ] as const) {
      // As above, one alone first.
      await send({ method, path: `/realms/chance/login-actions/${path}session_code=first`, unpaced: true });
      const replies = await Promise.all(
        Array.from({ length: 60 }, (_, n) => send({ method, path: `/realms/chance/login-actions/${path}session_code=${n}`, unpaced: true })),
      );
      const served = replies.filter((reply) => reply.status === 200 && reply.backend === "identity");
      expect(served.length, path).toBeGreaterThanOrEqual(7);
      expect(served.length, path).toBeLessThanOrEqual(15);
      expect(replies.filter((reply) => reply.status === 429)).toHaveLength(60 - served.length);
      await sleep(3000);
    }
    // Nor does it stop anybody halfway: the password is chosen after the mail, at the same path as its page.
    for (const path of ["authenticate", "required-action?execution=UPDATE_PASSWORD"]) {
      const replies = await Promise.all(Array.from({ length: 25 }, () => send({ method: "POST", path: `/realms/chance/login-actions/${path}`, unpaced: true })));
      expect(replies.every((reply) => reply.status === 200), path).toBe(true);
    }
  }, 30_000);

  it("know no other spelling of these forms", async () => {
    for (const path of ["login-actions;x=1/registration", "login-actions/registration;x=1", "login-actions/;/required-action"]) {
      const reply = await send({ method: "POST", path: `/realms/chance/${path}` });
      expect(reply.status, path).toBe(403);
      expect(reply.backend, path).toBeNull();
    }
    for (const path of ["login-actions//registration", "./login-actions/registration", "login-actions/%72egistration"]) {
      const reply = await send({ method: "POST", path: `/realms/chance/${path}` });
      // Cleaned before the routes are asked, or not this service at all.
      if (reply.backend === "identity") expect(reply.headers["ratelimit-policy"], path).toBe(POLICY["sign-up"]);
    }
    for (const query of ["execution=UPDATE_PASSWORD&execution=VERIFY_EMAIL", "execution=VERIFY%5FEMAIL", "a;b&%65xecution=VERIFY_EMAIL", "execution=UPDATE%5FEMAIL", "execution=UPDATE_PASSWORD&execution=UPDATE_EMAIL"]) {
      const reply = await send({ method: "POST", path: `/realms/chance/login-actions/required-action?${query}` });
      expect(reply.headers["ratelimit-policy"], query).toBe(POLICY["sign-up"]);
    }
  });

  it("fill up again: after a pause trading answers", async () => {
    const reply = await send({ method: "POST", path: "/v1/trading/orders", token: tokenOf({ groups: ["/trader"] }), unpaced: true });
    expect(reply.status).toBe(200);
    expect(reply.backend).toBe("trading");
  });
});
