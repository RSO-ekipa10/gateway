import { describe, expect, it } from "vitest";

import { send, tokenOf } from "../support/http.js";
import { API_SERVICES } from "../support/table.js";

const callers: [string, () => string | undefined][] = [
  ["without a token", () => undefined],
  ["a trader", () => tokenOf({ groups: ["/trader"] })],
  ["a tenant-admin", () => tokenOf({ groups: ["/tenant-admin"] })],
  ["a platform-admin", () => tokenOf({ roles: ["platform-admin"] })],
];
const everyRole = () => tokenOf({ roles: ["platform-admin"], groups: ["/tenant-admin", "/trader"] });

describe("/v1/internal is never routed", () => {
  const paths = ["/v1/internal", "/v1/internal/", "/v1/internal/events", "/v1/internal/events?since=0", "/v1/internal/share-links/admission"];
  for (const [who, token] of callers) {
    for (const method of ["GET", "POST", "DELETE"]) {
      it.each(paths)(`${who}, ${method} %s: 403 from the gateway, with the no-store header`, async (path) => {
        const reply = await send({ method, path, token: token() });
        expect(reply.status).toBe(403);
        expect(reply.backend).toBeNull();
        expect(reply.headers["cache-control"]).toBe("private, no-store");
      });
    }
  }
});

describe("the Keycloak admin console and the master realm", () => {
  it.each(["/admin", "/admin/", "/admin/master/console/", "/realms/master", "/realms/master/protocol/openid-connect/token"])(
    "%s answers 403 and identity never sees it",
    async (path) => {
      const reply = await send({ path });
      expect(reply.status).toBe(403);
      expect(reply.backend).toBeNull();
    },
  );

  it("leave the realm paths a browser needs open", async () => {
    for (const path of ["/realms/chance/protocol/openid-connect/auth", "/resources/v1/login/keycloak/img/logo.png"]) {
      const reply = await send({ path });
      expect(reply.status, path).toBe(200);
      expect(reply.backend, path).toBe("identity");
    }
  });
});

describe("encoded characters in the path are refused (helm/traefik-values.yaml, ports.*.http.encodedCharacters)", () => {
  it.each([
    ["slash", "/v1/trading/..%2finternal"],
    ["slash in upper case", "/v1/markets%2F..%2Finternal"],
    ["backslash", "/v1/trading/..%5cinternal"],
    ["null byte", "/v1/me%00"],
    ["semicolon", "/v1/me%3bjsessionid=1"],
    ["percent sign", "/v1/%252e%252e/internal"],
    ["question mark", "/v1/me%3fx=1"],
    ["hash", "/v1/me%23fragment"],
  ])("an encoded %s: %s answers 400 before any service", async (_what, path) => {
    const reply = await send({ path, token: everyRole() });
    expect(reply.status).toBe(400);
    expect(reply.backend).toBeNull();
  });
});

describe("other spellings of the blocked paths never reach a service", () => {
  // Whatever answers (the deny rule, the web UI's catch-all or Traefik itself), it is never a service with a /v1 API,
  // and never identity for the master realm.
  it.each([
    "/v1//internal",
    "//v1/internal",
    "/v1/./internal",
    "/v1/%69nternal",
    "/v1/%49nternal",
    "/v1/internal%2fevents",
    "/v1/internal%00",
    "/v1/internal;x=1",
    "/v1/internal.",
    "/V1/internal",
    "/v1/trading/../internal",
    "/v1/trading/%2e%2e/internal",
    "/v1/trading/..%2finternal",
    "/v1/markets/../internal/events",
  ])("%s", async (path) => {
    const reply = await send({ path, token: everyRole() });
    expect(API_SERVICES).not.toContain(reply.backend);
    expect([null, "web"]).toContain(reply.backend);
  });

  it.each([
    "//admin",
    "/./admin",
    "/%61dmin",
    "/admin%2f",
    "/realms/chance/../master/protocol/openid-connect/token",
    "/realms/chance/%2e%2e/master/protocol/openid-connect/token",
    "/realms/chance/..%2fmaster/protocol/openid-connect/token",
    "/realms/%6dmaster",
    "/resources/../admin/master/console/",
  ])("%s", async (path) => {
    const reply = await send({ path });
    expect([null, "web"]).toContain(reply.backend);
  });
});
