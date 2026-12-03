import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";

import { send, tokenOf } from "../support/http.js";
import { protectedCases, publicCases } from "../support/table.js";
import type { RouteClass } from "../support/table.js";

/** One protected route per class; the token checks do not depend on the path. */
const oneRoutePerClass: { cls: RouteClass; method: string; path: string }[] = [
  { cls: "user", method: "GET", path: "/v1/me" },
  { cls: "trading", method: "POST", path: "/v1/trading/orders" },
  { cls: "platform-admin", method: "GET", path: "/v1/tenants" },
];
const strangerKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
const allRoles = { roles: ["platform-admin"], groups: ["/tenant-admin", "/trader"] };

describe("without a token", () => {
  it.each(protectedCases)("$label: $method $path answers 401 and $backend never sees it", async (c) => {
    const reply = await send({ method: c.method, path: c.path });
    expect(reply.status).toBe(401);
    expect(reply.backend).toBeNull();
  });

  it.each(publicCases)("$label: $method $path is public", async (c) => {
    const reply = await send({ method: c.method, path: c.path });
    expect(reply.status).toBe(200);
    expect(reply.backend).toBe(c.backend);
  });
});

describe("a valid token without the realm role platform-admin answers 403 on the platform-admin routes", () => {
  const platformAdminCases = protectedCases.filter((c) => c.cls === "platform-admin");
  const others: [string, string[], string[]][] = [
    ["a trader", [], ["/trader"]],
    ["a tenant-admin", [], ["/tenant-admin", "/trader"]],
    ["a token without roles", [], []],
    ["a group of the organization called platform-admin", [], ["/platform-admin", "platform-admin"]],
  ];
  for (const [who, roles, groups] of others) {
    it.each(platformAdminCases)(`${who}: $method $path`, async (c) => {
      const reply = await send({ method: c.method, path: c.path, token: tokenOf({ roles, groups }) });
      expect(reply.status).toBe(403);
      expect(reply.backend).toBeNull();
    });
  }

  it("compares the role name exactly", async () => {
    for (const role of ["Platform-Admin", "platform_admin", "platform-admin-x", "xplatform-admin"]) {
      expect((await send({ path: "/v1/tenants", token: tokenOf({ roles: [role] }) })).status, role).toBe(403);
    }
  });

  it("lets a token without realm_access (a service account's) through the user classes only", async () => {
    const token = tokenOf({ withoutRealmAccess: true });
    expect((await send({ path: "/v1/me", token })).status).toBe(200);
    expect((await send({ method: "POST", path: "/v1/trading/orders", token })).status).toBe(200);
    expect((await send({ path: "/v1/tenants", token })).status).toBe(403);
  });

  it("asks nothing of the roles on a user route", async () => {
    for (const roles of [[], ["platform-admin"], ["trader"], ["anything-else"]]) {
      expect((await send({ path: "/v1/me", token: tokenOf({ roles }) })).status, roles.join()).toBe(200);
    }
  });
});

describe("a token the gateway does not accept answers 401", () => {
  const refused: [string, () => string][] = [
    ["from another issuer", () => tokenOf({ ...allRoles, iss: "https://attacker.example/realms/chance" })],
    ["for another audience", () => tokenOf({ ...allRoles, aud: "account" })],
    ["for a list of other audiences", () => tokenOf({ ...allRoles, aud: ["account", "payments"] })],
    ["expired", () => tokenOf({ ...allRoles, expiresIn: -60 })],
    ["signed with someone else's key", () => tokenOf({ ...allRoles, signingKey: strangerKey })],
    ["with alg none", () => tokenOf({ ...allRoles, alg: "none" })],
    ["signed with HS256", () => tokenOf({ ...allRoles, alg: "HS256" })],
    ["that is no JWT", () => "not.a.jwt"],
    ["that is empty", () => ""],
  ];
  for (const route of oneRoutePerClass) {
    describe(`${route.cls}: ${route.method} ${route.path}`, () => {
      it.each(refused)("a token %s", async (_what, token) => {
        const reply = await send({ method: route.method, path: route.path, token: token() });
        expect(reply.status).toBe(401);
        expect(reply.backend).toBeNull();
      });

      it("Basic credentials", async () => {
        const reply = await send({ method: route.method, path: route.path, headers: { authorization: "Basic YWxpY2U6c2VjcmV0" } });
        expect(reply.status).toBe(401);
      });

      it("a valid token in the query string instead of the header", async () => {
        const reply = await send({ method: route.method, path: `${route.path}?access_token=${tokenOf(allRoles)}` });
        expect(reply.status).toBe(401);
        expect(reply.backend).toBeNull();
      });
    });
  }
});

describe("a token as Keycloak issues it", () => {
  it("with chance among several audiences is accepted", async () => {
    const reply = await send({ path: "/v1/me", token: tokenOf({ groups: ["/trader"], aud: ["account", "chance"] }) });
    expect(reply.status).toBe(200);
    expect(reply.backend).toBe("tenants");
  });
});
