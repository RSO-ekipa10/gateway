import { describe, expect, it } from "vitest";

import { send, tokenOf } from "../support/http.js";
import { IDENTITY_HEADERS, TRACE_HEADERS, protectedCases, routeCases, tokenSpecFor } from "../support/table.js";

const NO_STORE = "private, no-store";
// The login pages' static files and the web UI carry no tenant data, so they may be cached.
const apiAndPublic = routeCases.filter((c) => c.cls !== "static" && c.cls !== "web");
const tokenFor = (cls: (typeof routeCases)[number]["cls"]) => {
  const spec = tokenSpecFor(cls);
  return spec && tokenOf(spec);
};

// No browser or shared cache may keep an API answer: they carry tenant data and money.
describe("Cache-Control: private, no-store", () => {
  it.each(apiAndPublic)("on the answer of $method $path ($cls)", async (c) => {
    const reply = await send({ method: c.method, path: c.path, token: tokenFor(c.cls) });
    expect(reply.status).toBe(200);
    expect(reply.headers["cache-control"]).toBe(NO_STORE);
  });

  it.each(protectedCases)("on the 401 of $method $path", async (c) => {
    const reply = await send({ method: c.method, path: c.path });
    expect(reply.status).toBe(401);
    expect(reply.headers["cache-control"]).toBe(NO_STORE);
  });

  it("on the 403 of a token without the role", async () => {
    const reply = await send({ path: "/v1/tenants", token: tokenOf({ groups: ["/tenant-admin"] }) });
    expect(reply.status).toBe(403);
    expect(reply.headers["cache-control"]).toBe(NO_STORE);
  });
});

// The access log has the whole path of every request that reaches a route, a refused one too.
describe("the head of a request", () => {
  it("is refused above 16 KiB, before any route", async () => {
    for (const long of [{ path: `/${"x".repeat(30_000)}` }, { path: "/", headers: { "x-long": "x".repeat(30_000) } }]) {
      const reply = await send(long);
      expect(reply.status).toBe(431);
      expect(reply.backend).toBeNull();
    }
  });

  it("has room for two tokens in an address, as at the end of a session", async () => {
    expect((await send({ path: `/realms/chance/protocol/openid-connect/logout?id_token_hint=${"x".repeat(8_000)}` })).status).toBe(200);
  });
});

describe("X-Correlation-Id", () => {
  it.each(apiAndPublic)("reaches the service on $method $path", async (c) => {
    const id = "4c1e9a7b-0f3d-4e52-8b6a-d29f7e310c85";
    const reply = await send({ method: c.method, path: c.path, token: tokenFor(c.cls), headers: { "x-correlation-id": id } });
    expect(reply.status).toBe(200);
    expect(reply.seen.headers["x-correlation-id"]).toBe(id);
  });
});

describe("identity headers and a trace context that a client sends never reach a service", () => {
  // The services take the caller from the token. A header like X-Auth-Request-User is what a service behind an
  // authenticating proxy might trust, so none may come in from outside, whatever the route class. A trace they are given
  // they would go on with; this one says that nothing of it is to be recorded.
  const claimed = {
    ...Object.fromEntries(IDENTITY_HEADERS.map((name) => [name.toLowerCase(), "platform-admin@chance.example"])),
    traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-00",
    tracestate: "stranger=1",
    baggage: "stranger=1",
  };

  it.each(routeCases)("$cls: $method $path", async (c) => {
    const reply = await send({ method: c.method, path: c.path, token: tokenFor(c.cls), headers: claimed });
    expect(reply.status).toBe(200);
    expect(reply.backend).toBe(c.backend);
    expect([...IDENTITY_HEADERS, ...TRACE_HEADERS].map((name) => name.toLowerCase()).filter((name) => name in reply.seen.headers)).toEqual([]);
    // Not an empty check: the request's own forwarding headers still arrive.
    expect(reply.seen.headers["x-forwarded-for"]).toBeDefined();
  });
});

describe("headers a client could use to pass for someone else", () => {
  it("its own X-Forwarded-For and X-Real-Ip are not trusted, so the rate limit keys on its real address", async () => {
    const reply = await send({
      path: "/v1/me",
      token: tokenOf({ groups: ["/trader"] }),
      headers: { "x-forwarded-for": "198.51.100.23", "x-real-ip": "198.51.100.23" },
    });
    expect(reply.status).toBe(200);
    expect(reply.seen.headers["x-forwarded-for"] ?? "").not.toContain("198.51.100.23");
    expect(reply.seen.headers["x-real-ip"] ?? "").not.toContain("198.51.100.23");
  });

  it("identity headers do not sway the gateway's own decision", async () => {
    // oauth2-proxy would read them only with --pass-user-headers in a reverse-proxy mode this chart does not use.
    const reply = await send({
      path: "/v1/tenants",
      token: tokenOf({ groups: ["/trader"] }),
      headers: { "x-auth-request-groups": "platform-admin", "x-forwarded-groups": "platform-admin", "x-forwarded-user": "admin" },
    });
    expect(reply.status).toBe(403);
  });

  it("a header whose name aliases another one (X_Auth_User or X.Auth.User for X-Auth-User) is dropped", async () => {
    const reply = await send({
      path: "/v1/me",
      token: tokenOf({ groups: ["/trader"] }),
      headers: { x_auth_user: "admin", "x.auth.user": "admin", "x-correlation-id": "corr-7" },
    });
    expect(reply.status).toBe(200);
    expect(Object.keys(reply.seen.headers).filter((name) => /^x[_.]/.test(name))).toEqual([]);
    // Only the aliases go: a plain header next to them still arrives.
    expect(reply.seen.headers["x-correlation-id"]).toBe("corr-7");
  });
});
