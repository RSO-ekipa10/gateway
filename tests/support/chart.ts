import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse, parseAllDocuments } from "yaml";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

export type Doc = Record<string, any>;

/**
 * The chart's objects as the pipeline renders them (release "gateway" in the namespace "gateway") and as Kubernetes
 * reads them: YAML 1.1, where a file mode such as 0400 is octal.
 */
export function render(extraArgs: string[] = []): Doc[] {
  const helm = spawnSync("helm", ["template", "gateway", "helm", "--namespace", "gateway", ...extraArgs], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (helm.status !== 0) throw new Error(`helm template failed:\n${helm.stderr}`);
  return parseAllDocuments(helm.stdout, { version: "1.1" })
    .map((doc) => doc.toJS() as Doc | null)
    .filter((doc): doc is Doc => doc !== null && typeof doc === "object");
}

export function readYaml(relativePath: string): Doc {
  return parse(readFileSync(join(ROOT, relativePath), "utf8")) as Doc;
}

/** A Traefik router: its rule and priority, the Middleware chain it runs and the "host:port" it sends to. */
export interface Router {
  rule: string;
  priority: number;
  middlewares: string[];
  backend: string;
}

const byRule = (routers: Router[]): Router[] => [...routers].sort((a, b) => a.rule.localeCompare(b.rule));

/**
 * The routers Traefik's Gateway API provider builds from the chart's HTTPRoutes (v3.7.17, httproute.go,
 * buildMatchRule). The HTTP to HTTPS redirect has no Middleware and builds no router of interest here.
 */
export function chartRouters(docs: Doc[]): Router[] {
  const routers: Router[] = [];
  for (const route of docs.filter((doc) => doc["kind"] === "HTTPRoute")) {
    const host: string = route["spec"]["hostnames"][0];
    const rules: Doc[] = route["spec"]["rules"];
    rules.forEach((rule, index) => {
      const chain = (rule["filters"] as Doc[]).find((filter) => filter["type"] === "ExtensionRef");
      if (!chain) return;
      const target = (rule["backendRefs"] as Doc[])[0] ?? {};
      for (const match of rule["matches"] as Doc[]) {
        const path: string = match["path"]["value"];
        const method: string | undefined = match["method"];
        let pathRule: string;
        let priority: number;
        if (match["path"]["type"] === "Exact") {
          [pathRule, priority] = [`Path("${path}")`, 100_000];
        } else if (match["path"]["type"] === "RegularExpression") {
          [pathRule, priority] = [`PathRegexp("${path}")`, 10_000 + 100 * path.length];
        } else if (path === "/") {
          [pathRule, priority] = [`PathPrefix("/")`, 1];
        } else {
          const bare = path.replace(/\/$/, "");
          [pathRule, priority] = [`(Path("${bare}") || PathPrefix("${bare}/"))`, 10_000 + 100 * path.length];
        }
        const parts = [`Host("${host}")`, pathRule];
        if (method) {
          parts.push(`Method("${method}")`);
          priority += 1000;
        }
        for (const { name, value } of (match["queryParams"] ?? []) as Doc[]) {
          parts.push(`Query("${name}","${value}")`);
          priority += 10;
        }
        routers.push({
          rule: parts.join(" && "),
          priority: priority + host.length + (rules.length - index),
          middlewares: [chain["extensionRef"]["name"]],
          backend: `${target["name"]}:${target["port"]}`,
        });
      }
    });
  }
  return byRule(routers);
}

/** The local stack's routers (local/traefik/dynamic.yaml), each with the "host:port" of its service. */
export function localRouters(): Router[] {
  const http = readYaml("local/traefik/dynamic.yaml")["http"] as Doc;
  return byRule(
    Object.values<Doc>(http["routers"]).map((router) => ({
      rule: router["rule"],
      priority: router["priority"],
      middlewares: router["middlewares"],
      backend: String(http["services"][router["service"]]["loadBalancer"]["servers"][0]["url"]).replace(/^http:\/\//, ""),
    })),
  );
}

/** The local stack's Middlewares by name. */
export function localMiddlewares(): Record<string, Doc> {
  return readYaml("local/traefik/dynamic.yaml")["http"]["middlewares"] as Record<string, Doc>;
}

/**
 * What a router keeps when the host name changes (the values files differ in it): the rule without the host, the
 * chain and the backend. The priority is left out, since the host's length is part of it.
 */
export const hostless = (routers: Router[]): Omit<Router, "priority">[] =>
  routers
    .map(({ rule, middlewares, backend }) => ({ rule: rule.replace(/^Host\("[^"]*"\) && /, ""), middlewares, backend }))
    .sort((a, b) => a.rule.localeCompare(b.rule));
