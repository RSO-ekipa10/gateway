import { request } from "node:http";
import type { IncomingHttpHeaders } from "node:http";
import { inject } from "vitest";

import { tokenSigner } from "./tokens.js";
import type { TokenSpec } from "./tokens.js";

export interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
  /** The echo backend that answered (its "Name:" line), or null when the gateway answered by itself. */
  backend: string | null;
  /** The request as that backend received it: the path of its request line and its headers, names in lower case. */
  seen: { path: string | null; headers: Record<string, string> };
}

export interface Call {
  method?: string;
  /** Sent exactly as written, so "/v1//internal", "../" and "%69" reach the gateway as they are. */
  path: string;
  token?: string;
  headers?: Record<string, string>;
  /** JSON, sent with its length. */
  body?: unknown;
  host?: string;
  /** Through the Traefik that sends traces. */
  traced?: boolean;
  /** Through the Traefik whose markets and payments have a second, broken address. */
  deadPod?: boolean;
  /** No pacing (below): for the tests that hit the rate limits on purpose. */
  unpaced?: boolean;
  /** How long to wait for the answer; 10 s unless a test waits for the gateway's own timeout. */
  timeoutMs?: number;
}

/** Reads the echo's answer: "Name: <service>", the request line, then the request headers one per line. */
function readEcho(body: string): Pick<Reply, "backend" | "seen"> {
  const seen: Reply["seen"] = { path: null, headers: {} };
  const name = /^Name: (\S+)$/m.exec(body)?.[1];
  if (!name) return { backend: null, seen };
  for (const line of body.split(/\r?\n/)) {
    const requestLine = /^[A-Z]+ (\S+) HTTP\/1\.[01]$/.exec(line);
    if (requestLine) {
      seen.path = requestLine[1] ?? null;
      continue;
    }
    const header = /^([A-Za-z0-9_.-]+): (.*)$/.exec(line);
    // The echo's own lines about itself are not request headers.
    if (header?.[1] && !["Name", "Hostname", "IP", "RemoteAddr"].includes(header[1])) seen.headers[header[1].toLowerCase()] = header[2] ?? "";
  }
  return { backend: name, seen };
}

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// The gateway limits requests per client address (trading 10 per second, the other API routes 50, public routes 20),
// and every test request comes from the same address. Each one waits for a slot a little under its limit.
const GAP_MS = { trading: 120, api: 30, public: 60 } as const;
const nextSlot = new Map<keyof typeof GAP_MS, number>();

async function waitForSlot(path: string): Promise<void> {
  const limit = path.startsWith("/v1/trading") ? "trading" : path.startsWith("/v1/") ? "api" : "public";
  const now = Date.now();
  const slot = Math.max(now, nextSlot.get(limit) ?? 0);
  nextSlot.set(limit, slot + GAP_MS[limit]);
  if (slot > now) await sleep(slot - now);
}

/** One HTTP request through the gateway under test. */
export async function send(call: Call): Promise<Reply> {
  const stack = inject("stack");
  if (!call.unpaced) await waitForSlot(call.path);
  const headers: Record<string, string> = { host: call.host ?? stack.host, ...call.headers };
  if (call.token !== undefined) headers["authorization"] = `Bearer ${call.token}`;
  const sent = call.body === undefined ? undefined : JSON.stringify(call.body);
  if (sent !== undefined) Object.assign(headers, { "content-type": "application/json", "content-length": String(Buffer.byteLength(sent)) });
  const { hostname, port } = new URL(call.traced ? stack.tracedUrl : call.deadPod ? stack.deadPodUrl : stack.baseUrl);
  return new Promise((resolve, reject) => {
    // Request options rather than a URL string: a URL would normalize the path before sending it.
    const req = request({ host: hostname, port: Number(port), path: call.path, method: call.method ?? "GET", headers, timeout: call.timeoutMs ?? 10_000 }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body, ...readEcho(body) });
      });
    });
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error(`no answer in time: ${call.method ?? "GET"} ${call.path}`)));
    req.end(sent);
  });
}

/** A token signed with this run's identity provider key. */
export const tokenOf = (spec?: TokenSpec): string => tokenSigner(inject("stack").privateKeyPem)(spec);
