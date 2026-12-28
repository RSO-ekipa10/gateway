import type { TokenSpec } from "./tokens.js";

/** The route classes of helm/values.yaml: what a request needs to get through the gateway. */
export type RouteClass = "public" | "static" | "web" | "sign-up" | "user" | "trading" | "platform-admin" | "tenant-create";

export interface RouteCase {
  label: string;
  method: string;
  /** A real path under the prefix, as a client sends it. */
  path: string;
  cls: RouteClass;
  /** The Service that must answer it. */
  backend: string;
}

/** The services with a /v1 API; the web UI and the login pages are not among them. */
export const API_SERVICES = ["markets", "trading", "market-data", "tenants", "payments", "audit"];

/**
 * Request headers that name a caller. The gateway never sets one (oauth2-proxy only answers 202, 401 or 403, and no
 * header of its answer is copied onto the request), so no client may set one either: the Middleware strip-identity
 * deletes them first on every route. Written by hand, as the tests' oracle.
 */
export const IDENTITY_HEADERS = [
  "X-Auth-Request-User",
  "X-Auth-Request-Email",
  "X-Auth-Request-Groups",
  "X-Auth-Request-Preferred-Username",
  "X-Auth-Request-Access-Token",
  "X-Forwarded-User",
  "X-Forwarded-Email",
  "X-Forwarded-Groups",
  "X-Forwarded-Preferred-Username",
  "X-Forwarded-Access-Token",
];

/**
 * The W3C headers a trace travels in. strip-identity deletes them too: a service goes on with the trace it is given, so
 * a client could choose its id, or that nothing is recorded.
 */
export const TRACE_HEADERS = ["Traceparent", "Tracestate", "Baggage"];

const MARKET = "/v1/markets/8a3e5d10-4b6c-4f2e-9a71-0c5d3b2e1f48";

/**
 * The routing table as the services expect it, one request for each prefix and class. Written by hand, not read from
 * the chart: this is the oracle of the tests. The drift tests tie the chart to the local stack; these cases tie the
 * local stack to the routes each service serves.
 */
export const routeCases: RouteCase[] = [
  { label: "list markets", method: "GET", path: "/v1/markets", cls: "user", backend: "markets" },
  { label: "read a market", method: "GET", path: MARKET, cls: "user", backend: "markets" },
  { label: "create a market", method: "POST", path: "/v1/markets", cls: "user", backend: "markets" },
  { label: "open a market", method: "POST", path: `${MARKET}/open`, cls: "user", backend: "markets" },
  { label: "close a market", method: "POST", path: `${MARKET}/close`, cls: "user", backend: "markets" },
  { label: "resolve a market", method: "POST", path: `${MARKET}/resolve`, cls: "user", backend: "markets" },
  { label: "make a share link", method: "POST", path: `${MARKET}/share-links`, cls: "user", backend: "markets" },
  { label: "list share links", method: "GET", path: `${MARKET}/share-links`, cls: "user", backend: "markets" },
  { label: "revoke a share link", method: "DELETE", path: `${MARKET}/share-links/3f0c1a52-7be4-4d19-8c60-5e2a9b7d4c81`, cls: "user", backend: "markets" },
  { label: "open a share link", method: "POST", path: "/v1/shared-markets/lookup", cls: "public", backend: "markets" },
  { label: "place an order", method: "POST", path: "/v1/trading/orders", cls: "trading", backend: "trading" },
  { label: "read prices", method: "GET", path: "/v1/market-data/prices", cls: "user", backend: "market-data" },
  { label: "create a tenant", method: "POST", path: "/v1/tenants", cls: "tenant-create", backend: "tenants" },
  { label: "list tenants", method: "GET", path: "/v1/tenants", cls: "platform-admin", backend: "tenants" },
  { label: "invite a member", method: "POST", path: "/v1/tenants/acme/invites", cls: "user", backend: "tenants" },
  { label: "list members", method: "GET", path: "/v1/tenants/acme/members", cls: "user", backend: "tenants" },
  { label: "suspend a tenant", method: "POST", path: "/v1/tenants/acme/suspend", cls: "platform-admin", backend: "tenants" },
  { label: "reactivate a tenant", method: "POST", path: "/v1/tenants/acme/reactivate", cls: "platform-admin", backend: "tenants" },
  { label: "change a role", method: "PUT", path: "/v1/tenants/acme/members/u-1/role", cls: "user", backend: "tenants" },
  { label: "who am I", method: "GET", path: "/v1/me", cls: "user", backend: "tenants" },
  { label: "my organizations", method: "GET", path: "/v1/me/organizations", cls: "user", backend: "tenants" },
  { label: "join by a share link", method: "POST", path: "/v1/share-joins", cls: "user", backend: "tenants" },
  { label: "accept an invite", method: "POST", path: "/v1/invites/K7QM-2XRT/accept", cls: "user", backend: "tenants" },
  { label: "start a deposit", method: "POST", path: "/v1/deposits", cls: "user", backend: "payments" },
  { label: "read a withdrawal", method: "GET", path: "/v1/withdrawals/w-1", cls: "user", backend: "payments" },
  { label: "read the exchange rates", method: "GET", path: "/v1/exchange-rates", cls: "user", backend: "payments" },
  { label: "another webhook", method: "POST", path: "/v1/webhooks/other", cls: "user", backend: "payments" },
  { label: "the provider's webhook", method: "POST", path: "/v1/webhooks/payment-provider", cls: "public", backend: "payments" },
  { label: "read the audit log", method: "GET", path: "/v1/audit", cls: "user", backend: "audit" },
  { label: "verify the audit log", method: "GET", path: "/v1/audit/verify", cls: "user", backend: "audit" },
  { label: "a payment page", method: "GET", path: "/checkout/cs_4f9a2c7e1b", cls: "public", backend: "payment-provider" },
  { label: "pay on it", method: "POST", path: "/checkout/cs_4f9a2c7e1b/pay", cls: "public", backend: "payment-provider" },
  { label: "the login page", method: "GET", path: "/realms/chance/protocol/openid-connect/auth", cls: "public", backend: "identity" },
  { label: "the realm's discovery", method: "GET", path: "/realms/chance/.well-known/openid-configuration", cls: "public", backend: "identity" },
  { label: "the sign-up form", method: "GET", path: "/realms/chance/login-actions/registration", cls: "public", backend: "identity" },
  { label: "signing up", method: "POST", path: "/realms/chance/login-actions/registration", cls: "sign-up", backend: "identity" },
  { label: "the page that asks to confirm the address", method: "GET", path: "/realms/chance/login-actions/required-action?execution=VERIFY_EMAIL&tab_id=x", cls: "sign-up", backend: "identity" },
  { label: "the page to choose a password", method: "GET", path: "/realms/chance/login-actions/required-action?execution=UPDATE_PASSWORD&tab_id=x", cls: "public", backend: "identity" },
  { label: "choosing a password", method: "POST", path: "/realms/chance/login-actions/required-action?execution=UPDATE_PASSWORD&tab_id=x", cls: "public", backend: "identity" },
  { label: "the form for a new mail address", method: "GET", path: "/realms/chance/login-actions/required-action?execution=UPDATE_EMAIL&tab_id=x", cls: "public", backend: "identity" },
  { label: "a new mail address", method: "POST", path: "/realms/chance/login-actions/required-action?execution=UPDATE_EMAIL&tab_id=x", cls: "sign-up", backend: "identity" },
  { label: "a forgotten password", method: "POST", path: "/realms/chance/login-actions/reset-credentials", cls: "sign-up", backend: "identity" },
  { label: "signing in", method: "POST", path: "/realms/chance/login-actions/authenticate", cls: "public", backend: "identity" },
  { label: "a login page style", method: "GET", path: "/resources/v1/login/keycloak/css/login.css", cls: "static", backend: "identity" },
  { label: "the web UI", method: "GET", path: "/", cls: "web", backend: "web" },
  { label: "a web UI file", method: "GET", path: "/assets/index.js", cls: "web", backend: "web" },
];

/** The least a token needs for a class: none for the public ones. */
export function tokenSpecFor(cls: RouteClass): TokenSpec | undefined {
  if (cls === "platform-admin") return { roles: ["platform-admin"] };
  if (cls === "user" || cls === "trading" || cls === "tenant-create") return { groups: ["/trader"] };
  return undefined;
}

const PUBLIC_CLASSES: RouteClass[] = ["public", "static", "web", "sign-up"];
export const publicCases = routeCases.filter((c) => PUBLIC_CLASSES.includes(c.cls));
export const protectedCases = routeCases.filter((c) => !PUBLIC_CLASSES.includes(c.cls));
