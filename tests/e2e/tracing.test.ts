import { randomBytes } from "node:crypto";
import { describe, expect, inject, it, vi } from "vitest";

import { send, tokenOf } from "../support/http.js";
import type { Call, Reply } from "../support/http.js";

// Traefik with the chart's traces switched on, read back from a Tempo. That it is off by default and what a client's trace
// context does then: headers.test.ts.

interface Span {
  name: string;
  kind: string;
  id: string;
  /** Null for the first span of a trace. */
  parent: string | null;
  attributes: Record<string, unknown>;
}

const hex = (base64: string | undefined): string | null => (base64 ? Buffer.from(base64, "base64").toString("hex") : null);
type Attribute = { key: string; value: Record<string, unknown> };
const record = (attributes: Attribute[]) => Object.fromEntries(attributes.map(({ key, value }) => [key, Object.values(value)[0]]));

/** What Tempo has of a trace once `count` spans have arrived: all of it as text, its resource and its spans. */
async function traceOf(id: string, count: number) {
  return vi.waitFor(
    async () => {
      const response = await fetch(`${inject("stack").tempoUrl}/api/traces/${id}`, { headers: { accept: "application/json" } });
      expect(response.status).toBe(200);
      const raw = await response.text();
      const { batches } = JSON.parse(raw) as { batches: { resource: { attributes: Attribute[] }; scopeSpans: { spans: Record<string, any>[] }[] }[] };
      const spans = batches
        .flatMap(({ scopeSpans }) => scopeSpans.flatMap((scope) => scope.spans))
        .map((span): Span => ({ name: span["name"], kind: span["kind"], id: hex(span["spanId"]) ?? "", parent: hex(span["parentSpanId"]), attributes: record(span["attributes"] ?? []) }));
      expect(spans).toHaveLength(count);
      return { raw, spans, resource: record(batches[0]?.resource.attributes ?? []) };
    },
    { timeout: 15_000, interval: 200 },
  );
}

/** The trace and span ids and the flags that the service was given. */
const contextOf = ({ seen }: Reply) => {
  const [, trace = "", span = "", flags = ""] = (seen.headers["traceparent"] ?? "").split("-");
  return { trace, span, flags };
};

const traced = (call: Omit<Call, "traced">) => send({ ...call, traced: true });
const token = () => tokenOf({ groups: ["/trader"] });

describe("a request through a gateway with traces", () => {
  it("starts a trace with the token check and the call to the service, which goes on with it", async () => {
    const reply = await traced({ path: "/v1/me", token: token() });
    expect(reply.status).toBe(200);
    const { trace, span, flags } = contextOf(reply);
    expect(flags).toBe("01");

    const { spans, resource } = await traceOf(trace, 3);
    const [request, check, call] = ["GET", "AuthRequest", "ReverseProxy"].map((name) => spans.find((one) => one.name === name));
    expect(request).toMatchObject({ kind: "SPAN_KIND_SERVER", parent: null, attributes: { "http.request.method": "GET", "http.response.status_code": "200" } });
    // Traefik records no status of the check, whether it passes or refuses.
    expect(check).toMatchObject({ kind: "SPAN_KIND_CLIENT", parent: request?.id });
    expect(call).toMatchObject({ kind: "SPAN_KIND_CLIENT", id: span, parent: request?.id, attributes: { "http.response.status_code": "200" } });
    expect(resource["service.name"]).toBe("gateway");
  });

  it("is refused without a token as before", async () => {
    expect((await traced({ path: "/v1/me" })).status).toBe(401);
    expect((await traced({ path: "/v1/tenants", token: token() })).status).toBe(403);
    expect((await traced({ path: "/v1/internal/x", token: token() })).status).toBe(403);
  });

  it("leaves no path, query, token, cookie or user agent in its spans, only the first 7 characters of a value", async () => {
    const jwt = token();
    const reply = await traced({
      method: "POST",
      path: "/v1/invites/private-invite-code/accept?private-key=private-value",
      token: jwt,
      headers: { cookie: "session=private-cookie", "user-agent": "browser/private-agent", "x-correlation-id": "private-correlation" },
    });
    expect(reply.status).toBe(200);
    expect(reply.seen.path).toBe("/v1/invites/private-invite-code/accept?private-key=private-value");

    const { raw, spans } = await traceOf(contextOf(reply).trace, 3);
    for (const secret of ["invite-code", "/accept", "private-", "session=", jwt.slice(0, 20), "Bearer"]) expect(raw, secret).not.toContain(secret);
    const texts = spans.flatMap(({ attributes }) => Object.values(attributes)).filter((value) => typeof value === "string" && !/^\d+$/.test(value));
    expect(texts).toContain("/v1/inv");
    expect(texts.filter((value) => String(value).length > 7)).toEqual([]);
  });
});

// Traefik reads the header before any Middleware runs and has no option against it (traefik/traefik#14602). When one of
// these fails after an update, it may have got one: README "Traces".
describe("a trace context from outside, which the gateway with traces still takes over", () => {
  const stranger = { trace: randomBytes(16).toString("hex"), span: randomBytes(8).toString("hex") };

  it("gives the trace its id, but no baggage gets through", async () => {
    const headers = { traceparent: `00-${stranger.trace}-${stranger.span}-01`, baggage: "stranger=1" };
    const reply = await traced({ path: "/v1/me", token: token(), headers });

    expect(contextOf(reply).trace).toBe(stranger.trace);
    expect(reply.seen.headers["baggage"]).toBeUndefined();
    const { spans } = await traceOf(stranger.trace, 3);
    expect(spans.find(({ name }) => name === "GET")?.parent).toBe(stranger.span);
  });

  it("can say that nothing is recorded", async () => {
    const reply = await traced({ path: "/v1/me", token: token(), headers: { traceparent: `00-${randomBytes(16).toString("hex")}-${stranger.span}-00` } });

    expect(reply.status).toBe(200);
    expect(contextOf(reply).flags).toBe("00");
  });
});
