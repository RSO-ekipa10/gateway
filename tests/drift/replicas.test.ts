import { describe, expect, it } from "vitest";

import { readYaml, render } from "../support/chart.js";
import type { Doc } from "../support/chart.js";

// The entry point keeps a Pod through the loss of one and through a rollout in prod, and a single replica elsewhere
// never blocks a node drain.

const authDeployment = (docs: Doc[]): Doc | undefined =>
  docs.find((doc) => doc["kind"] === "Deployment" && doc["metadata"]["name"] === "gateway-oauth2-proxy");
const budgets = (docs: Doc[]): Doc[] => docs.filter((doc) => doc["kind"] === "PodDisruptionBudget");

describe("oauth2-proxy", () => {
  it("runs two replicas in prod, rolls out without a surge and keeps one through a drain", () => {
    const docs = render(["-f", "helm/values-prod.yaml"]);
    const deployment = authDeployment(docs);
    expect(deployment?.["spec"]["replicas"]).toBe(2);
    expect(deployment?.["spec"]["strategy"]["rollingUpdate"]).toEqual({ maxSurge: 0, maxUnavailable: 1 });

    const [budget, ...others] = budgets(docs);
    expect(others).toEqual([]);
    expect(budget?.["spec"]["minAvailable"]).toBe(1);
    // The budget must select exactly the Pods of the Deployment, or it protects nothing.
    const podLabels: Record<string, string> = deployment?.["spec"]["template"]["metadata"]["labels"];
    const selector: Record<string, string> = budget?.["spec"]["selector"]["matchLabels"];
    expect(selector).toEqual(deployment?.["spec"]["selector"]["matchLabels"]);
    for (const [key, value] of Object.entries(selector)) expect(podLabels[key], key).toBe(value);
  });

  it.each([
    ["default values", []],
    ["values-dev.yaml", ["-f", "helm/values-dev.yaml"]],
  ])("%s: one replica, its successor starts first, and no budget", (_name, args) => {
    const docs = render(args);
    const deployment = authDeployment(docs);
    expect(deployment?.["spec"]["replicas"]).toBe(1);
    expect(deployment?.["spec"]["strategy"]["rollingUpdate"]).toEqual({ maxSurge: 1, maxUnavailable: 0 });
    expect(budgets(docs)).toEqual([]);
  });
});

describe("Traefik (its chart values, installed in prod only)", () => {
  it("runs two replicas with a budget of one and rolls out without a surge", () => {
    const values = readYaml("helm/traefik-values.yaml");
    expect(values["deployment"]["replicas"]).toBe(2);
    expect(values["podDisruptionBudget"]).toEqual({ enabled: true, minAvailable: 1 });
    expect(values["updateStrategy"]).toEqual({ type: "RollingUpdate", rollingUpdate: { maxSurge: 0, maxUnavailable: 1 } });
  });
});
