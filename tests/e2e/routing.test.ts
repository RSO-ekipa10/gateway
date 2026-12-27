import { describe, expect, it } from "vitest";

import { send, tokenOf } from "../support/http.js";
import { API_SERVICES, routeCases, tokenSpecFor } from "../support/table.js";

const everyRole = () => tokenOf({ roles: ["platform-admin"], groups: ["/tenant-admin", "/trader"] });

describe("every prefix of the routing table", () => {
  it.each(routeCases)("$label: $method $path reaches $backend (class $cls)", async (c) => {
    const spec = tokenSpecFor(c.cls);
    const token = spec && tokenOf(spec);

    const reply = await send({ method: c.method, path: c.path, token });

    expect(reply.status).toBe(200);
    expect(reply.backend).toBe(c.backend);
    // Nothing is stripped from or added to the path.
    expect(reply.seen.path).toBe(c.path);
    // The service checks the token again, so the gateway passes it on.
    if (token) expect(reply.seen.headers["authorization"]).toBe(`Bearer ${token}`);
  });
});

describe("which rule of a service wins", () => {
  it("the exact /v1/tenants is for platform-admin, a tenant's members for any valid token", async () => {
    const tenantAdmin = tokenOf({ groups: ["/tenant-admin"] });
    const platformAdmin = tokenOf({ roles: ["platform-admin"] });
    expect((await send({ path: "/v1/tenants", token: tenantAdmin })).status).toBe(403);
    expect((await send({ path: "/v1/tenants", token: platformAdmin })).status).toBe(200);
    expect((await send({ path: "/v1/tenants/acme/members", token: tenantAdmin })).status).toBe(200);
    expect((await send({ path: "/v1/tenants/acme/members", token: platformAdmin })).status).toBe(200);
  });

  it("a trailing slash on the tenant list does not let a tenant-admin in", async () => {
    const tenantAdmin = tokenOf({ groups: ["/tenant-admin"] });
    for (const path of ["/v1/tenants/", "/v1/tenants//"]) {
      const reply = await send({ path, token: tenantAdmin });
      expect(reply.status, path).toBe(403);
      expect(reply.backend, path).toBeNull();
    }
    expect((await send({ path: "/v1/tenants/", token: tokenOf({ roles: ["platform-admin"] }) })).status).toBe(200);
  });

  it("no spelling of suspending or reactivating a tenant lets a tenant-admin in", async () => {
    const tenantAdmin = tokenOf({ groups: ["/tenant-admin"] });
    const paths = ["suspend", "reactivate", "suspend/", "suspend//", "/suspend", "./suspend", "members/../suspend", "%73uspend"];
    for (const path of paths.map((rest) => `/v1/tenants/acme/${rest}`)) {
      const reply = await send({ method: "POST", path, token: tenantAdmin });
      expect(reply.status, path).toBe(403);
      expect(reply.backend, path).toBeNull();
    }
  });

  it("a path that only contains suspend is not for platform-admin", async () => {
    const tenantAdmin = tokenOf({ groups: ["/tenant-admin"] });
    for (const path of ["/v1/tenants/acme/members/suspend", "/v1/tenants/acme/suspended", "/v1/tenants/suspend", "/v1/tenants/acme/suspend/more"]) {
      expect((await send({ method: "POST", path, token: tenantAdmin })).status, path).toBe(200);
    }
  });

  it("reading and creating markets need only a valid token: markets checks the tenant role", async () => {
    const trader = tokenOf({ groups: ["/trader"] });
    expect((await send({ path: "/v1/markets", token: trader })).status).toBe(200);
    expect((await send({ method: "POST", path: "/v1/markets", token: trader })).status).toBe(200);
    expect((await send({ method: "POST", path: "/v1/markets" })).status).toBe(401);
  });

  it("the provider's webhook is open only for POST on exactly its path", async () => {
    expect((await send({ method: "POST", path: "/v1/webhooks/payment-provider" })).status).toBe(200);
    expect((await send({ method: "GET", path: "/v1/webhooks/payment-provider" })).status).toBe(401);
    expect((await send({ method: "POST", path: "/v1/webhooks/payment-provider/more" })).status).toBe(401);
    expect((await send({ method: "POST", path: "/v1/webhooks/other" })).status).toBe(401);
  });

  it("the open webhook ignores an Authorization header the provider would never send", async () => {
    const reply = await send({ method: "POST", path: "/v1/webhooks/payment-provider", token: "not-a-token-at-all" });
    expect(reply.status).toBe(200);
    expect(reply.backend).toBe("payments");
  });
});

describe("the lookup of a share link", () => {
  const LOOKUP = "/v1/shared-markets/lookup";

  it("is open only for POST on exactly its path", async () => {
    expect((await send({ method: "POST", path: LOOKUP })).backend).toBe("markets");
    for (const [method, path] of [["GET", LOOKUP], ["DELETE", LOOKUP], ["POST", `${LOOKUP}/more`], ["POST", "/v1/shared-markets"], ["POST", "/v1/shared-markets/other"]] as const) {
      expect(API_SERVICES, `${method} ${path}`).not.toContain((await send({ method, path, token: everyRole() })).backend);
    }
  });

  it("passes whatever token comes with it on to markets, which tells a visitor from a member", async () => {
    for (const token of [tokenOf({ groups: ["/trader"] }), tokenOf({ expiresIn: -60 })]) {
      const reply = await send({ method: "POST", path: LOOKUP, token });
      expect(reply.backend).toBe("markets");
      expect(reply.seen.headers["authorization"]).toBe(`Bearer ${token}`);
    }
  });

  it("takes no share token in the path, where every log on the way would keep it", async () => {
    const reply = await send({ method: "POST", path: `${LOOKUP}/3q2n7Vb0XwJkLr5TzYc8HdPf1SgUeMa9oNi4RtKvBxQ`, token: everyRole() });
    expect([null, "web"]).toContain(reply.backend);
  });
});

describe("paths that only look like a prefix of the table", () => {
  it.each(["/v1/marketsx", "/v1/shared-marketsx", "/v1/share-joinsx", "/v1/tradingx/orders", "/v1/tenantsx", "/v1/mex", "/v1/nothing-here", "/checkoutx", "/realms/chancex/a", "/resourcesx"])(
    "%s reaches no API service",
    async (path) => {
      const reply = await send({ path, token: everyRole() });
      expect(API_SERVICES).not.toContain(reply.backend);
      expect([null, "web"]).toContain(reply.backend);
    },
  );
});

describe("a backend that answers too slowly", () => {
  // whoami sleeps for ?wait before it answers; the gateway gives up on the response headers after 30 s.
  it("gets 504 from the gateway instead of holding the request open", async () => {
    const started = Date.now();
    const reply = await send({ path: "/v1/market-data/prices?wait=35s", token: tokenOf({ groups: ["/trader"] }), timeoutMs: 45_000 });
    expect(reply.status).toBe(504);
    expect(reply.backend).toBeNull();
    expect(Date.now() - started).toBeLessThan(34_000);
  }, 50_000);
});

describe("the host name", () => {
  it("is part of every rule: another Host header matches nothing", async () => {
    const reply = await send({ path: "/v1/me", token: tokenOf({ groups: ["/trader"] }), host: "elsewhere.example" });
    expect(reply.status).toBe(404);
    expect(reply.backend).toBeNull();
  });
});
