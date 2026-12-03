import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

import { AUDIENCE, ISSUER, KEY_ID } from "../support/tokens.js";

// The stub is not published on the host, so it is asked from inside its own container (BusyBox has wget).
function fetchFromStub(path: string): any {
  const wget = spawnSync("docker", ["exec", "gw-e2e-idp", "wget", "-qO-", `http://127.0.0.1:8080${path}`], { encoding: "utf8" });
  expect(wget.status, wget.stderr).toBe(0);
  return JSON.parse(wget.stdout);
}

describe("the stub identity provider", () => {
  it("serves this run's signing key where Keycloak serves its keys", () => {
    const { keys } = fetchFromStub("/realms/chance/protocol/openid-connect/certs");
    expect(keys).toEqual([expect.objectContaining({ kid: KEY_ID, kty: "RSA", alg: "RS256", use: "sig" })]);
  });

  it("serves a discovery document with the issuer and audience the gateway expects", () => {
    const discovery = fetchFromStub("/realms/chance/.well-known/openid-configuration");
    expect(discovery).toMatchObject({ issuer: ISSUER, audience: AUDIENCE });
    expect(discovery.jwks_uri).toMatch(/\/realms\/chance\/protocol\/openid-connect\/certs$/);
  });
});
