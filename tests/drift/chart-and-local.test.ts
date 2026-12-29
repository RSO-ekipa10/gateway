import { spawnSync } from "node:child_process";
import { beforeAll, describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";

import { ROOT, chartRouters, hostless, localMiddlewares, localRouters, readYaml, render } from "../support/chart.js";
import type { Doc } from "../support/chart.js";
import { IDENTITY_HEADERS, TRACE_HEADERS } from "../support/table.js";

// The local stack (local/) shows that the routes and checks work; these tests show that what it runs is the chart and
// not a copy that drifted away. Helm renders the chart, local/ is read from its files, nothing is generated.

const variants: [string, string[]][] = [
  ["default values", []],
  ["values-dev.yaml", ["-f", "helm/values-dev.yaml"]],
  ["values-prod.yaml", ["-f", "helm/values-prod.yaml"]],
];
const rendered = new Map<string, Doc[]>();
const docsOf = (variant: string): Doc[] => rendered.get(variant) ?? [];

beforeAll(() => {
  for (const [name, args] of variants) rendered.set(name, render(args));
});

describe("the routing table", () => {
  it.each(variants.map(([name]) => name))("%s: every match, its chain and its backend are the local stack's", (variant) => {
    expect(hostless(chartRouters(docsOf(variant)))).toEqual(hostless(localRouters()));
  });

  it("reaches every Service of the platform", () => {
    const services = new Set(localRouters().map((router) => router.backend.split(":")[0]));
    for (const service of ["markets", "trading", "market-data", "tenants", "payments", "audit", "payment-provider", "identity", "web"]) {
      expect(services, service).toContain(service);
    }
  });

  it("is the same rule by rule, priorities included, as Traefik builds it from the chart (default values)", () => {
    expect(localRouters()).toEqual(chartRouters(docsOf("default values")));
  });
});

describe("a match by an expression", () => {
  const helm = (path: string, type: string) =>
    spawnSync(
      "helm",
      ["template", "gateway", "helm", "--namespace", "gateway", "--set-json", `routes.audit.rules=[{"class":"user","matches":[{"path":${JSON.stringify(path)},"type":"${type}"}]}]`],
      { cwd: ROOT, encoding: "utf8" },
    );

  it("has to be anchored at both ends, since Traefik looks for it anywhere in the path", () => {
    expect(helm("^/v1/audit/[^/]+$", "RegularExpression").status).toBe(0);
    for (const path of ["/v1/audit/[^/]+", "^/v1/audit/[^/]+", "/v1/audit/[^/]+$"]) {
      const refused = helm(path, "RegularExpression");
      expect(refused.status, path).not.toBe(0);
      expect(refused.stderr, path).toContain("does not match pattern");
    }
  });

  it("is not taken for a prefix or an exact path", () => {
    for (const type of ["PathPrefix", "Exact"]) expect(helm("^/v1/audit/[^/]+$", type).status, type).not.toBe(0);
  });
});

describe("middlewares", () => {
  // The chart lists a chain's members as {name}, the file provider as plain names; oauth2-proxy is a Service of the
  // namespace in the cluster and a Compose service name locally.
  const comparable = (spec: Doc): Doc => {
    const copy = structuredClone(spec);
    if (copy["chain"]) copy["chain"]["middlewares"] = copy["chain"]["middlewares"].map((member: Doc | string) => (typeof member === "string" ? member : member["name"]));
    if (copy["forwardAuth"]) copy["forwardAuth"]["address"] = String(copy["forwardAuth"]["address"]).replace(".gateway.svc", "");
    return copy;
  };

  it("are the same, by name and setting, with the chains in the same order", () => {
    const chart = Object.fromEntries(
      docsOf("default values")
        .filter((doc) => doc["kind"] === "Middleware")
        .map((doc) => [doc["metadata"]["name"], comparable(doc["spec"])]),
    );
    const local = Object.fromEntries(Object.entries(localMiddlewares()).map(([name, spec]) => [name, comparable(spec)]));
    expect(Object.keys(local).sort()).toEqual(Object.keys(chart).sort());
    expect(local).toEqual(chart);
  });

  it("put the response headers before every check, so 401, 403 and 429 carry them", () => {
    for (const [name, spec] of Object.entries(localMiddlewares())) {
      const members: string[] = spec["chain"]?.["middlewares"] ?? [];
      if (!members.includes("gateway-headers")) continue;
      expect(members.indexOf("gateway-headers"), name).toBeLessThan(members.findIndex((member) => /rl-|auth-|deny-/.test(member)));
    }
  });

  it.each(variants.map(([name]) => name))("%s: every chain tells browsers to stay on HTTPS, before any check", (variant) => {
    const specs = new Map<string, Doc>(docsOf(variant).filter((doc) => doc["kind"] === "Middleware").map((doc) => [doc["metadata"]["name"], doc["spec"]]));
    expect(specs.get("gateway-hsts")).toEqual({ headers: { stsSeconds: 15552000 } });
    const chains = [...specs].filter(([, spec]) => spec["chain"]);
    expect(chains).toHaveLength(9);
    for (const [name, spec] of chains) expect(spec["chain"]["middlewares"][1]["name"], name).toBe("gateway-hsts");
  });
});

describe("a try at another Pod", () => {
  it.each(variants.map(([name]) => name))("%s: comes last on every chain that ends at a service, and only for a failed connection", (variant) => {
    const specs = new Map<string, Doc>(docsOf(variant).filter((doc) => doc["kind"] === "Middleware").map((doc) => [doc["metadata"]["name"], doc["spec"]]));
    // "status" would repeat requests that a service has already seen.
    expect(specs.get("gateway-retry")).toEqual({ retry: { attempts: 5 } });
    for (const [name, spec] of specs) {
      if (!spec["chain"]) continue;
      const members: string[] = spec["chain"]["middlewares"].map((member: Doc) => member["name"]);
      expect(members.indexOf("gateway-retry"), name).toBe(name === "gateway-deny" ? -1 : members.length - 1);
    }
  });
});

describe("the limits of prod", () => {
  it("leave the day's mails and the creation of tenants to nobody's script", () => {
    // The local stack floods the default limits only. These are per address and per Traefik replica.
    const limitOf = (name: string): Doc => docsOf("values-prod.yaml").find((doc) => doc["kind"] === "Middleware" && doc["metadata"]["name"] === `gateway-rl-${name}`)?.["spec"]["rateLimit"];
    expect(limitOf("sign-up")).toEqual({ average: 3, period: "60m", burst: 20 });
    expect(limitOf("tenant-create")).toEqual({ average: 5, period: "60m", burst: 5 });
    expect(limitOf("api")).toEqual({ average: 50, period: "1s", burst: 100 });
    expect(limitOf("trading")).toEqual({ average: 10, period: "1s", burst: 20 });
    expect(limitOf("public")).toEqual({ average: 20, period: "1s", burst: 60 });
  });
});

describe("what may use the Gateway", () => {
  it("is the chart's own routes, and only the routed Services by name", () => {
    const docs = docsOf("values-prod.yaml");
    const listeners: Doc[] = docs.find((doc) => doc["kind"] === "Gateway")?.["spec"]["listeners"];
    expect(listeners.map((listener) => [listener["name"], listener["allowedRoutes"]["namespaces"]["from"]])).toEqual([
      ["http", "Same"],
      ["https", "Same"],
    ]);
    const grant = docs.find((doc) => doc["kind"] === "ReferenceGrant")?.["spec"];
    expect(grant["from"]).toEqual([{ group: "gateway.networking.k8s.io", kind: "HTTPRoute", namespace: "gateway" }]);
    const backends = Object.values(readYaml("helm/values.yaml")["backends"] as Record<string, { service: string }>).map(({ service }) => service);
    expect((grant["to"] as Doc[]).map((to) => `${to["kind"]} ${to["name"]}`).sort()).toEqual(backends.map((service) => `Service ${service}`).sort());
  });

  it("serves routes on HTTPS only; plain HTTP is sent on", () => {
    const routes = docsOf("values-prod.yaml").filter((doc) => doc["kind"] === "HTTPRoute");
    for (const route of routes) {
      const [parent] = route["spec"]["parentRefs"] as Doc[];
      const redirect = (route["spec"]["rules"] as Doc[]).flatMap((rule) => (rule["filters"] as Doc[]) ?? []).find((filter) => filter["type"] === "RequestRedirect");
      expect(parent?.["sectionName"], route["metadata"]["name"]).toBe(redirect ? "http" : "https");
      if (redirect) expect(redirect["requestRedirect"]).toMatchObject({ scheme: "https", statusCode: 301 });
    }
    expect(routes.length).toBeGreaterThan(2);
  });
});

describe("RateLimit-Policy", () => {
  const seconds = (period: string): number => {
    const [, amount, unit] = /^(\d+)(ms|s|m)$/.exec(period) ?? [];
    return Number(amount) * (unit === "m" ? 60 : unit === "ms" ? 0.001 : 1);
  };

  it.each(variants.map(([name]) => name))("%s: every limited chain announces its own limit, ahead of every limit", (variant) => {
    const specs = new Map<string, Doc>(docsOf(variant).filter((doc) => doc["kind"] === "Middleware").map((doc) => [doc["metadata"]["name"], doc["spec"]]));
    for (const [chain, spec] of specs) {
      const members: string[] = (spec["chain"]?.["middlewares"] ?? []).map((member: Doc) => member["name"]);
      const limits = members.filter((member) => member.startsWith("gateway-rl-"));
      const policies = members.filter((member) => member.startsWith("gateway-policy-"));
      if (limits.length === 0) {
        expect(policies, chain).toEqual([]);
        continue;
      }
      // tenant-create runs the api limit too; its own one is the last.
      const own = (limits.at(-1) ?? "").replace("gateway-rl-", "");
      expect(policies, chain).toEqual([`gateway-policy-${own}`]);
      expect(members.indexOf(`gateway-policy-${own}`), chain).toBeLessThan(members.indexOf(limits[0] ?? ""));
      const { average, period } = specs.get(`gateway-rl-${own}`)?.["rateLimit"] ?? {};
      expect(specs.get(`gateway-policy-${own}`)?.["headers"]["customResponseHeaders"]).toEqual({ "RateLimit-Policy": `"${own}";q=${average};w=${seconds(period)}` });
    }
  });

  it("needs a period of whole seconds", () => {
    const helm = (period: string) =>
      spawnSync("helm", ["template", "gateway", "helm", "--namespace", "gateway", "--set", `rateLimit.api.period=${period}`, "--show-only", "templates/middlewares.yaml"], {
        cwd: ROOT,
        encoding: "utf8",
      });
    expect(helm("2000ms").stdout).toContain(`RateLimit-Policy: '"api";q=50;w=2'`);
    const fraction = helm("1500ms");
    expect(fraction.status).not.toBe(0);
    expect(fraction.stderr).toContain("RateLimit-Policy needs whole seconds");
  });
});

describe("identity headers and the trace context a client sends", () => {
  it.each(variants.map(([name]) => name))("%s: strip-identity deletes exactly them, first on every chain", (variant) => {
    const middlewares = docsOf(variant).filter((doc) => doc["kind"] === "Middleware");
    const strip = middlewares.find((doc) => doc["metadata"]["name"] === "gateway-strip-identity");
    // A Traefik headers Middleware deletes a request header that it sets to "".
    expect(strip?.["spec"]["headers"]["customRequestHeaders"]).toEqual(Object.fromEntries([...IDENTITY_HEADERS, ...TRACE_HEADERS].map((name) => [name, ""])));
    const chains = middlewares.filter((doc) => doc["spec"]["chain"]);
    expect(chains.map((doc) => doc["metadata"]["name"]).sort()).toEqual(
      ["deny", "platform-admin", "public", "sign-up", "static", "tenant-create", "trading", "user", "web"].map((cls) => `gateway-${cls}`),
    );
    for (const chain of chains) expect(chain["spec"]["chain"]["middlewares"][0]["name"], chain["metadata"]["name"]).toBe("gateway-strip-identity");
  });
});

describe("oauth2-proxy", () => {
  const compose = (): Doc => readYaml("local/compose.yaml");

  it("runs with the settings of the chart's ConfigMap; only the identity provider's address differs", () => {
    const configMap = docsOf("default values").find((doc) => doc["kind"] === "ConfigMap" && doc["metadata"]["name"] === "gateway-oauth2-proxy");
    const chart: Record<string, string> = { ...configMap?.["data"] };
    for (const key of ["OAUTH2_PROXY_OIDC_JWKS_URL", "OAUTH2_PROXY_REDEEM_URL"]) {
      chart[key] = (chart[key] ?? "").replace("http://identity.prod.svc:8080", "http://idp:8080");
    }
    expect(compose()["services"]["gateway-oauth2-proxy"]["environment"]).toEqual(chart);
  });

  it.each(variants.map(([name]) => name))("%s: reads its two secrets from files of the mounted Secret, never from the environment", (variant) => {
    const files = {
      OAUTH2_PROXY_CLIENT_SECRET_FILE: "/run/secrets/app/OAUTH2_PROXY_CLIENT_SECRET",
      OAUTH2_PROXY_COOKIE_SECRET_FILE: "/run/secrets/app/OAUTH2_PROXY_COOKIE_SECRET",
    };
    const docs = docsOf(variant);
    const settings: Record<string, string> = docs.find((doc) => doc["kind"] === "ConfigMap" && doc["metadata"]["name"] === "gateway-oauth2-proxy")?.["data"];
    const local: Doc = compose()["services"]["gateway-oauth2-proxy"];
    for (const env of [settings, local["environment"]]) {
      expect(env).toMatchObject(files);
      expect(Object.keys(env)).not.toContain("OAUTH2_PROXY_CLIENT_SECRET");
      expect(Object.keys(env)).not.toContain("OAUTH2_PROXY_COOKIE_SECRET");
    }

    const pod: Doc = docs.find((doc) => doc["kind"] === "Deployment" && doc["metadata"]["name"] === "gateway-oauth2-proxy")?.["spec"]["template"]["spec"];
    const [container] = pod["containers"] as Doc[];
    expect(container?.["envFrom"]).toEqual([{ configMapRef: { name: "gateway-oauth2-proxy" } }]);
    expect(container?.["env"]).toBeUndefined();
    expect(pod["volumes"]).toEqual([{ name: "app-secrets", secret: { secretName: "gateway-env", defaultMode: 0o400 } }]);
    expect(container?.["volumeMounts"]).toEqual([{ name: "app-secrets", mountPath: "/run/secrets/app", readOnly: true }]);
    // 0400 files belong to root; the Pod's fsGroup becomes their group and lets the container's user read them.
    expect(pod["securityContext"]["fsGroup"]).toBe(pod["securityContext"]["runAsGroup"]);
    // Locally the same folder, read-only, filled by each test run.
    expect(local["volumes"]).toEqual([expect.stringMatching(/:\/run\/secrets\/app:ro$/)]);
  });

  it("uses the chart's image, tag and digest", () => {
    expect(compose()["services"]["gateway-oauth2-proxy"]["image"]).toBe(readYaml("helm/values.yaml")["auth"]["image"]);
  });

  it("gets every Pod annotation once: the pipeline's, auth.podAnnotations, and checksum/config only from the chart", () => {
    const helm = spawnSync(
      "helm",
      [
        "template", "gateway", "helm", "--namespace", "gateway", "-f", "helm/values-prod.yaml",
        "--set-string", "podAnnotations.checksum/app-env=7e3d91c0",
        "--set-string", "podAnnotations.checksum/config=from-the-pipeline",
        "--set-string", "auth.podAnnotations.checksum/config=from-auth",
        "--set-string", "auth.podAnnotations.checksum/app-env=from-auth",
        "--set-string", "auth.podAnnotations.team=chance",
      ],
      { cwd: ROOT, encoding: "utf8" },
    );
    expect(helm.status, helm.stderr).toBe(0);
    // Parsed with unique keys enforced: a repeated annotation is an error here, not a value that silently wins.
    const docs = parseAllDocuments(helm.stdout);
    for (const doc of docs) expect(doc.errors.map((error) => error.message)).toEqual([]);
    const deployment = docs.map((doc) => doc.toJS() as Doc).find((doc) => doc?.["kind"] === "Deployment" && doc["metadata"]["name"] === "gateway-oauth2-proxy");
    const annotations: Record<string, string> = deployment?.["spec"]["template"]["metadata"]["annotations"];
    expect(annotations["checksum/config"]).toMatch(/^[0-9a-f]{16}$/);
    expect(annotations["checksum/app-env"]).toBe("7e3d91c0");
    expect(annotations["team"]).toBe("chance");
  });
});

describe("the NetworkPolicy of oauth2-proxy", () => {
  it("lets in Traefik and the smoke test of this release, and nobody else", () => {
    const policy = docsOf("values-prod.yaml").find((doc) => doc["kind"] === "NetworkPolicy")?.["spec"];
    expect(policy["ingress"]).toEqual([
      {
        from: [
          {
            namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "gateway" } },
            podSelector: { matchLabels: { "app.kubernetes.io/name": "traefik" } },
          },
          { podSelector: { matchLabels: { "app.kubernetes.io/instance": "gateway", "app.kubernetes.io/component": "smoke-test" } } },
        ],
        ports: [{ port: "http", protocol: "TCP" }],
      },
    ]);
  });

  it("lets it out to the host and port of its keys, and to DNS", () => {
    const docs = docsOf("values-prod.yaml");
    const policy = docs.find((doc) => doc["kind"] === "NetworkPolicy")?.["spec"];
    const settings: Record<string, string> = docs.find((doc) => doc["kind"] === "ConfigMap" && doc["metadata"]["name"] === "gateway-oauth2-proxy")?.["data"];
    expect(policy["policyTypes"]).toEqual(["Ingress", "Egress"]);
    const [identity, dns] = policy["egress"] as Doc[];
    const [to] = identity?.["to"] as Doc[];
    const host = `${to?.["podSelector"]["matchLabels"]["app.kubernetes.io/name"]}.${to?.["namespaceSelector"]["matchLabels"]["kubernetes.io/metadata.name"]}.svc:${identity?.["ports"][0]["port"]}`;
    for (const key of ["OAUTH2_PROXY_OIDC_JWKS_URL", "OAUTH2_PROXY_REDEEM_URL"]) expect(new URL(settings[key] ?? "").host, key).toBe(host);
    expect((dns?.["ports"] as Doc[]).map((port) => `${port["protocol"]} ${port["port"]}`)).toEqual(["UDP 53", "TCP 53"]);
    expect(policy["egress"]).toHaveLength(2);
  });
});

describe("the smoke test", () => {
  const script = (args: string[]): string =>
    render(args).find((doc) => doc["kind"] === "Pod")?.["spec"]["containers"][0]["command"][2] ?? "";

  it("asks through HTTPS when TLS is on, for a closed route and one that needs a token", () => {
    const prod = script(["-f", "helm/values-prod.yaml"]);
    expect(prod).toContain("expect 301 'http://traefik.gateway.svc:80/'");
    expect(prod).toContain("expect 403 'https://traefik.gateway.svc/v1/internal'");
    expect(prod).toContain("expect 401 'https://traefik.gateway.svc/v1/me'");
  });

  it("asks through plain HTTP without TLS", () => {
    const plain = script(["--set", "tls.enabled=false"]);
    expect(plain).not.toContain("301");
    expect(plain).toContain("expect 403 'http://traefik.gateway.svc/v1/internal'");
    expect(plain).toContain("expect 401 'http://traefik.gateway.svc/v1/me'");
  });
});

describe("Traefik and the backends", () => {
  it("write no header and no query string into the access log: they hold tokens, codes and addresses", () => {
    const { fields } = readYaml("helm/traefik-values.yaml")["accessLog"];
    expect(fields).toEqual({ headers: { defaultMode: "drop" }, queryParameters: { defaultMode: "drop" } });
  });

  it("take the client's address from the connection, since the limits count by it", () => {
    const values = readYaml("helm/traefik-values.yaml");
    expect(values["service"]["spec"]["externalTrafficPolicy"]).toBe("Local");
    for (const port of ["web", "websecure"]) {
      expect(values["ports"][port]["forwardedHeaders"], port).toBeUndefined();
      expect(values["ports"][port]["proxyProtocol"], port).toBeUndefined();
    }
    expect(JSON.stringify(values["additionalArguments"])).not.toMatch(/forwardedHeaders|proxyProtocol|api\.insecure/i);
    expect(values["api"]).toEqual({ dashboard: false });
  });

  it("refuse encoded path characters and long heads, and delete alias headers on every entry point, as the chart values do", () => {
    const ports = readYaml("helm/traefik-values.yaml")["ports"];
    const local = readYaml("local/traefik/traefik.yaml")["entryPoints"]["web"]["http"];
    expect(local).toEqual(ports["web"]["http"]);
    expect(ports["websecure"]["http"]).toEqual(ports["web"]["http"]);
    expect(local["aliasHeadersStrategy"]).toBe("delete");
    expect(local["maxHeaderBytes"]).toBe(16_384);
    expect(Object.values(local["encodedCharacters"])).toHaveLength(7);
    expect(Object.values(local["encodedCharacters"]).every((allowed) => allowed === false)).toBe(true);
  });

  it("serve Prometheus metrics on an entry point of their own on 9464, which the LoadBalancer never exposes", () => {
    const values = readYaml("helm/traefik-values.yaml");
    const entryPoint: string = values["metrics"]["prometheus"]["entryPoint"];
    expect(["web", "websecure"]).not.toContain(entryPoint);
    const ports = values["ports"];
    expect(ports[entryPoint]).toMatchObject({ port: 9464, expose: { default: false }, observability: { accessLogs: false, metrics: false } });
    expect([ports["web"]["port"], ports["websecure"]["port"]]).not.toContain(9464);
    // The chart derives the prometheus.io annotations from the entry point; a second set would repeat the keys.
    expect(values["deployment"]["podAnnotations"]).toBeUndefined();
  });

  it("count what was answered within a second, which the request objective is about, next to Traefik's own limits", () => {
    const limits = (readYaml("helm/traefik-values.yaml")["metrics"]["prometheus"]["buckets"] as string).split(",").map(Number);
    expect(limits).toEqual([0.05, 0.1, 0.3, 1, 1.2, 5]);
  });

  it("read IngressRoutes and Middlewares only from the Gateway's namespace, so none made elsewhere becomes a route", () => {
    const providers = readYaml("helm/traefik-values.yaml")["providers"];
    expect(providers["kubernetesCRD"]["namespaces"]).toEqual(["gateway"]);
    expect(providers["kubernetesGateway"]["gateways"].map((gateway: { namespace: string }) => gateway.namespace)).toEqual(["gateway"]);
    expect(providers["kubernetesIngress"]["enabled"]).toBe(false);
  });

  it("give up on a backend after the connect and response-header timeouts of the chart values", () => {
    const chart: Record<string, string> = {};
    for (const arg of readYaml("helm/traefik-values.yaml")["additionalArguments"] as string[]) {
      const timeout = /^--serversTransport\.forwardingTimeouts\.(\w+)=(\S+)$/.exec(arg);
      if (timeout?.[1] && timeout[2]) chart[timeout[1]] = timeout[2];
    }
    expect(chart).toEqual({ dialTimeout: "500ms", responseHeaderTimeout: "30s" });
    expect(readYaml("local/traefik/traefik.yaml")["serversTransport"]["forwardingTimeouts"]).toEqual(chart);
  });

  it("run the Traefik of the chart values, tag and digest", () => {
    const { tag, digest } = readYaml("helm/traefik-values.yaml")["image"];
    const { traefik, "traefik-traced": traced } = readYaml("local/compose.yaml")["services"];
    expect([traefik["image"], traced["image"]]).toEqual(Array(2).fill(`traefik:${tag}@${digest}`));
  });

  it("send no traces until otlp.enabled is true, and set nothing else, since any other option would start them", () => {
    expect(readYaml("helm/traefik-values.yaml")["tracing"]).toEqual({ otlp: { enabled: false, http: { enabled: true, endpoint: "http://tempo.monitoring:4318" } } });
    expect(readYaml("local/traefik/traefik.yaml")["tracing"]).toBeUndefined();
  });

  it("limit what a trace holds by the same environment variables", () => {
    const env = readYaml("helm/traefik-values.yaml")["env"] as { name: string; value: string }[];
    const { OTEL_BSP_SCHEDULE_DELAY: _sooner, ...local } = readYaml("local/compose.yaml")["services"]["traefik-traced"]["environment"] as Record<string, string>;
    expect(local).toEqual(Object.fromEntries(env.map(({ name, value }) => [name, value])));
    expect(local).toMatchObject({ OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT: "7", OTEL_PROPAGATORS: "tracecontext" });
  });

  it("have one echo container per backend Service, with its name and port", () => {
    const backends = readYaml("helm/values.yaml")["backends"] as Record<string, { service: string; port: number }>;
    const services = readYaml("local/compose.yaml")["services"] as Doc;
    for (const { service, port } of Object.values(backends)) {
      expect(services[service]?.["command"], service).toEqual(["--port", String(port), "--name", service]);
    }
  });

  it("serve the stub identity provider from the image of the chart's smoke test", () => {
    expect(readYaml("local/compose.yaml")["services"]["idp"]["image"]).toBe(readYaml("helm/values.yaml")["smokeTest"]["image"]);
  });
});
