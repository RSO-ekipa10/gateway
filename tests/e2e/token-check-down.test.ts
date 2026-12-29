import { execFileSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { send, sleep, tokenOf } from "../support/http.js";
import { protectedCases, publicCases, tokenSpecFor } from "../support/table.js";
import type { RouteCase } from "../support/table.js";

// Without oauth2-proxy nobody can tell a good token from a bad one. Then nobody gets in, and the routes that need no
// token go on.

const docker = (command: string) => execFileSync("docker", [command, "gw-e2e-oauth2-proxy"], { stdio: "ignore" });
const PROTECTED = protectedCases[0] as RouteCase;

async function answersAgain(): Promise<void> {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if ((await send({ path: "/v1/me" })).status === 401) return;
    await sleep(500);
  }
  throw new Error("oauth2-proxy does not answer again");
}

describe("without oauth2-proxy", () => {
  beforeAll(() => docker("stop"));
  afterAll(async () => {
    docker("start");
    await answersAgain();
  });

  it("no route that needs a token lets anybody through, with a good token or without one", async () => {
    for (const { method, path, cls } of protectedCases) {
      const spec = tokenSpecFor(cls);
      for (const token of [spec && tokenOf(spec), undefined]) {
        const reply = await send({ method, path, token });
        expect(reply.status, `${method} ${path}`).toBeGreaterThanOrEqual(500);
        expect(reply.backend, `${method} ${path}`).toBeNull();
      }
    }
  });

  it("the routes without a token are served", async () => {
    for (const { method, path, backend } of publicCases) {
      expect(await send({ method, path }), `${method} ${path}`).toMatchObject({ status: 200, backend });
    }
  });
});

describe("with an oauth2-proxy that hangs", () => {
  beforeAll(() => docker("pause"));
  afterAll(async () => {
    docker("unpause");
    await answersAgain();
  });

  it("a request ends without having reached the service", async () => {
    const started = Date.now();
    const reply = await send({ method: PROTECTED.method, path: PROTECTED.path, token: tokenOf(tokenSpecFor(PROTECTED.cls)), timeoutMs: 45_000 });
    expect(reply.status).toBeGreaterThanOrEqual(500);
    expect(reply.backend).toBeNull();
    expect(Date.now() - started).toBeLessThan(40_000);
  }, 60_000);
});
