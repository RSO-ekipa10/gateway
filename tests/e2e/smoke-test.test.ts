import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

import { readYaml, render } from "../support/chart.js";

// The script of the chart's smoke test, run against this stack from a container of the same image. Without TLS, which
// needs a cluster.

function smokeTest(oauth2Proxy: string): { status: number | null; output: string } {
  const pod = render(["--set", "tls.enabled=false", "--set", "auth.issuer=https://chance.example/realms/chance"]).find((doc) => doc["kind"] === "Pod");
  const script = (pod?.["spec"]["containers"][0]["command"][2] as string)
    .replaceAll("http://traefik.gateway.svc", "http://traefik:8000")
    .replaceAll("http://gateway-oauth2-proxy:", `http://${oauth2Proxy}:`);
  const image: string = readYaml("helm/values.yaml")["smokeTest"]["image"];
  const run = spawnSync("docker", ["run", "--rm", "--name", "gw-e2e-smoke-test", "--network", "gateway-e2e_default", "--user", "65534:65534", image, "sh", "-c", script], {
    encoding: "utf8",
  });
  return { status: run.status, output: `${run.stdout}${run.stderr}` };
}

describe("the chart's smoke test", () => {
  it("passes against this stack, with every question asked", () => {
    expect(smokeTest("gateway-oauth2-proxy")).toEqual({ status: 0, output: "" });
  });

  it("fails when oauth2-proxy cannot reach the keys, although it answers and refuses", () => {
    const { status, output } = smokeTest("oauth2-proxy-cut-off");
    expect(output).toContain("oauth2-proxy does not get the keys of the identity provider in time");
    expect(status).toBe(1);
  });
});
