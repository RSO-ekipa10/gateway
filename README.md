# gateway

The API gateway of **Chance**: the single public entry point of the cluster. It terminates TLS, checks the bearer
token and the coarse role of each route, limits the request rate, and routes by path prefix to the services. This is
a configuration repository (Helm values and templates), not a service: there is no code to build, and the checks run
on the rendered manifests and on a local copy of the gateway in Docker. Decision record: ADR-034 (Traefik through the
Gateway API, JWT checks by ForwardAuth).

## Parts

| Part | What | Where |
|---|---|---|
| Traefik Proxy v3 | The proxy and the only pod with a public address. Reads Gateway API and Traefik CRDs; metrics on 9464 inside the cluster only | Official Traefik chart, values in [`helm/traefik-values.yaml`](helm/traefik-values.yaml); namespace `gateway` |
| GatewayClass `traefik` | Created by the Traefik chart | Traefik chart |
| Gateway API CRDs | v1.6.3, Standard channel: Gateway, HTTPRoute, ReferenceGrant and the other kinds, and the admission policy `safe-upgrades` | The repository kubernetes-sigs/gateway-api at that tag, applied cluster-wide by Argo CD |
| cert-manager | Issues the certificate (Let's Encrypt HTTP-01 through the Gateway) | Official chart, values in [`helm/cert-manager-values.yaml`](helm/cert-manager-values.yaml); namespace `cert-manager` |
| Gateway | One Gateway, an `http` and an `https` listener, hostname from a value | [`helm/templates/gateway.yaml`](helm/templates/gateway.yaml) |
| HTTPRoutes | One per service, path matches, one filter per rule: the Middleware chain of the rule's class | [`helm/templates/httproutes.yaml`](helm/templates/httproutes.yaml), the table in [`helm/values.yaml`](helm/values.yaml) |
| Middlewares | Response headers, rate limits, token checks, deny-all, and one chain per route class | [`helm/templates/middlewares.yaml`](helm/templates/middlewares.yaml) |
| oauth2-proxy | Target of the ForwardAuth middlewares: validates the bearer JWT and the role | [`helm/templates/oauth2-proxy.yaml`](helm/templates/oauth2-proxy.yaml) |
| TLS objects | cert-manager Issuer (Let's Encrypt HTTP-01 through the Gateway, or self-signed) and Certificate | [`helm/templates/certificate.yaml`](helm/templates/certificate.yaml) |
| ReferenceGrant | Lets the routes in `gateway` name Services of the services' namespace, each by name | [`helm/templates/referencegrant.yaml`](helm/templates/referencegrant.yaml) |
| NetworkPolicy | On in the prod values: admits only Traefik to oauth2-proxy, which itself reaches only the identity provider and DNS | [`helm/templates/networkpolicy.yaml`](helm/templates/networkpolicy.yaml) |
| PodDisruptionBudgets | `minAvailable: 1` for oauth2-proxy when it runs more than one replica (prod), and for Traefik | [`helm/templates/pdb.yaml`](helm/templates/pdb.yaml); `podDisruptionBudget` in [`helm/traefik-values.yaml`](helm/traefik-values.yaml) |
| Smoke test | `helm test`: oauth2-proxy answers, refuses a request without a token and reaches the keys of the identity provider; Traefik answers over HTTPS with its routes and their checks | [`helm/templates/tests/smoke-test.yaml`](helm/templates/tests/smoke-test.yaml) |

```
browser / provider
      |  https
      v
Traefik (namespace gateway)  --ForwardAuth, token routes only-->  oauth2-proxy  (signing keys of the identity provider)
      |  HTTPRoute -> Middleware chain -> Service
      v
markets, trading, market-data, tenants, payments, audit, payment-provider, identity, web   (namespace prod)
```

State: none. Everything is declared in the chart; the two secrets of oauth2-proxy are in the Secret `gateway-env`,
and the certificate in the Secret `gateway-tls`.

## Metrics

Traefik exports its own Prometheus series (`traefik_*`: per entry point, per backend service, the process). They are
not the `http_requests_*` family of the Node services, so only the port and the discovery follow the platform's
convention. Everything is in [`helm/traefik-values.yaml`](helm/traefik-values.yaml):

- **Where.** `/metrics` on the entry point `metrics`, container port 9464 (the chart's default is 9100). It is not
  `web` or `websecure`, and `ports.metrics.expose.default: false` leaves it out of the LoadBalancer Service, so no
  route of the Gateway and no public address reaches it. Scrapes are kept out of the access log and of the
  entry-point request counters (`ports.metrics.observability`).
- **One second.** `metrics.prometheus.buckets` adds limits at 1 s and 50 ms to Traefik's own (0.1, 0.3, 1.2 and 5 s). Most
  requests are done within 50 ms, and without that limit a percentile could only guess below 0.1 s. The request
  objective of the platform, 99 % of the requests answered within a second, is counted from it; without it the panels and
  alerts of the objective have nothing to read.
- **Discovery.** The Traefik chart (42.3.1, `templates/_podtemplate.tpl`) writes `prometheus.io/scrape: "true"`,
  `prometheus.io/path: /metrics` and `prometheus.io/port: "9464"` on its Pods from `metrics.prometheus.entryPoint`
  and that entry point's port; the Prometheus of the platform keeps Pods with these annotations. A
  `deployment.podAnnotations` with the same keys would repeat them, so there is none (a drift test checks it).
- **NetworkPolicy.** This chart's policy selects only the oauth2-proxy Pods and the Traefik chart renders none, so
  nothing stands between Prometheus and Traefik. A policy that selects the Traefik Pods denies whatever it does not
  list: it would have to admit `web` and `websecure` from anywhere and 9464 from the `monitoring` namespace.
- **Check.** Render the Traefik chart as in "Local checks": the Pod annotations name port 9464, and the Service still
  lists only 80 and 443. In a cluster: `kubectl -n gateway port-forward deploy/traefik 9464`, then
  `curl -s localhost:9464/metrics | head`. The local stack (`local/`) has no metrics entry point.

## Traces

The services send traces with OpenTelemetry (ADR-072), and Traefik can as well: `tracing.otlp.enabled: true` in
[`helm/traefik-values.yaml`](helm/traefik-values.yaml) switches it on. It is off by default. A trace then begins at the first
service, and nothing from outside has a say in it, since `strip-identity` deletes the trace context a client sends.

Switched on, a trace begins at the gateway (service name `gateway`): a span for the request, below it one for the token check
(`AuthRequest`) and one for the call to the service (`ReverseProxy`), whose `traceparent` the service gets. The access log
then names the trace of each request. Before that, two things have to be weighed:

- **A client's `traceparent` is taken over.** Traefik reads it before any Middleware runs, and has no option against it
  ([traefik/traefik#14602](https://github.com/traefik/traefik/issues/14602)). So a stranger can choose the id of a trace,
  write a `tracestate` into its spans, and with the sampled flag keep the gateway and every service behind it from
  recording the request. Two ways around it: leave the traces of the gateway off, which costs only its own share of the
  picture (`traefik_*` has the times), or put a proxy in front that deletes the header. `tests/e2e/tracing.test.ts` holds
  what Traefik does now, so an update that changes it shows.
- **Not everything can be taken out of the spans.** Traefik adds the path, the names of the query's parameters, the client's
  address and its user agent by itself. A payment page's id stands in a path, so every value ends after
  7 characters (`OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT`): `/v1/inv`, `203.0.1`. What stays: the whole address of a client
  that asks for a blocked path, in the span's error message, and Traefik's own command line, which holds no secret. No
  header is recorded.

No NetworkPolicy selects the Traefik Pods, so the way to the store needs no rule here; the store's own policy has to admit the
namespace `gateway`, as it does the services'.

## Routes

The routing table and what the gateway checks on each route. The gateway is the coarse first
line: it checks that a token is valid and, on the tenant list and for suspending or reactivating a tenant, that it
carries the realm role `platform-admin`. Every service checks the token and the role again. No route checks a tenant role (token contract v2, ADR-059): that role is
a group of the token's one organization (`organization.<alias>.groups`), a claim path that contains the alias, which
oauth2-proxy cannot read, so tenants, markets, payments and audit enforce `tenant-admin` and `trader` themselves. The
rules live in [`helm/values.yaml`](helm/values.yaml) under `routes`; where two matches fit a request, the more specific
one wins (an exact path, then the longer prefix or expression, then a match with a method).

| Path | Method | Backend | Class | Who gets through |
|---|---|---|---|---|
| `/v1/tenants`, `/v1/tenants/` (exact) | GET | tenants | `platform-admin` | list tenants: the role `platform-admin` |
| `/v1/tenants`, `/v1/tenants/` (exact) | POST | tenants | `tenant-create` | create a tenant: any valid token (tenants checks the verified address and its own limits), under the rate limit `rl-tenant-create` |
| `/v1/tenants/{id}/suspend`, `/v1/tenants/{id}/reactivate` (an expression, with or without the slash) | POST | tenants | `platform-admin` | suspend or reactivate a tenant: the role `platform-admin` |
| `/v1/tenants/...` (any other) | any | tenants | `user` | one tenant's invites, members and roles: any valid token (tenants checks `tenant-admin`) |
| `/v1/me...`, `/v1/invites/...`, `/v1/share-joins` | any | tenants | `user` | any valid token, also without an organization (accepting an invite or joining by a share link is how a user gets one) |
| `/v1/markets/...` | any | markets | `user` | any valid token (markets checks `trader` and `tenant-admin`) |
| `/v1/shared-markets/lookup` (exact) | `POST` | markets | `public` | what a share link shows: no token needed, the link's own is in the body; a bearer token passes unchecked and markets verifies it |
| `/v1/trading/...` | any | trading | `trading` | any valid token, under the stricter rate limit |
| `/v1/market-data/...` | any | market-data | `user` | any valid token |
| `/v1/deposits/...`, `/v1/withdrawals/...`, `/v1/exchange-rates` | any | payments | `user` | any valid token |
| `/v1/webhooks/payment-provider` (exact) | `POST` | payments | `public` | no token; payments checks the provider's signature |
| `/v1/webhooks/...` (any other) | any | payments | `user` | any valid token |
| `/v1/audit/...` | any | audit | `user` | any valid token (audit checks `tenant-admin`) |
| `/checkout/...` | any | payment-provider | `public` | the mock provider's payment pages |
| `/realms/chance/login-actions/registration`, `.../reset-credentials` | `POST` | identity | `sign-up` | signing up and a forgotten password: no token, under the rate limit `rl-sign-up`, since each may send a mail |
| `/realms/chance/login-actions/required-action` with `?execution=VERIFY_EMAIL` | any | identity | `sign-up` | the page that asks to confirm the mail address, which sends the mail; choosing the password, at the same path, is `public` |
| the same path with `?execution=UPDATE_EMAIL` | `POST` | identity | `sign-up` | a new mail address for an account: the mail goes to whatever was typed in |
| `/realms/chance/...` | any | identity | `public` | login, registration and token endpoints for browsers |
| `/resources/...` | any | identity | `static` | the login pages' static files |
| `/v1/internal/...`, `/admin/...`, `/realms/master/...`, and a path below `/realms/chance` with a semicolon | any | (none) | `deny` | nobody: always 403 |
| `/` (anything else) | any | web | `web` | the web UI, public |

Never routed: the Keycloak admin console and the master realm, oauth2-proxy's own `/oauth2/...`, the trading Service's
internal port 8081 and every service's health endpoints. A path that matches nothing goes to the web UI, which is why
`/v1/internal` has a rule of its own: it answers 403 and never reaches a service.

## Middlewares

Building blocks: `strip-identity` (deletes the request headers that name a caller, `X-Auth-Request-` and
`X-Forwarded-` followed by `User`, `Email`, `Groups`, `Preferred-Username` or `Access-Token`, and the trace context,
`traceparent`, `tracestate` and `baggage`; a headers Middleware deletes a request header it sets to an empty value), `hsts` (`Strict-Transport-Security` for half a year, sent over
HTTPS only: after its first visit a browser never tries plain HTTP again), `headers` (`Cache-Control: private, no-store`, so no browser or
shared cache keeps an API answer), `rl-api`, `rl-trading`, `rl-public`, `rl-tenant-create` and `rl-sign-up` (Traefik RateLimit per
client address, one per entry of `rateLimit`; trading's is the stricter one, requirement 23; creating tenants is 5 an
hour in prod and refills every 10 s in the default values, so the local stack's tests can see it; what sends a mail is 3 an
hour with a burst of 20 there, because the mail account stops after 500 mails a day), `policy-api`,
`policy-trading`, `policy-public`, `policy-tenant-create` and `policy-sign-up` (the response header `RateLimit-Policy` of each limit in
the form of the IETF draft on rate-limit headers: `"api";q=50;w=1` is 50 requests per 1-second window; the burst has
no field there), `auth-user` and `auth-platform-admin` (ForwardAuth to oauth2-proxy, the second with
`?allowed_groups=platform-admin`), `deny-all` (an `ipAllowList` that admits only a reserved documentation address,
so it answers 403 to everyone), `whole-body` (Traefik waits until the whole body has come, at most 64 KiB, before it asks the service; more is a 413), and `retry` (another try, five in all, for a request that could not connect to its Pod).

Each class is one chain, in this order: `strip-identity` first on every chain, so no service ever gets an identity
header from a client (the gateway sets none itself), nor a trace to go on with: a stranger could choose its id, or with
its sampled flag that the services record nothing; then the response headers where the chain has them and the
policy of the class's own limit, so the 401, 403 and 429 answers of the later entries carry them too. A chain names
one policy only: a headers Middleware further out would overwrite the header of one further in. `retry` comes last, so a
repeat counts once in the limits and has its token checked once. `whole-body` is on the routes that need no token:
Keycloak gives a request one of its ten threads before the body has come, so ten that send a byte a second, far inside every
limit, would let nobody sign in. Traefik ends such a request after a minute.

| Class | Chain |
|---|---|
| `public` | strip-identity, hsts, headers, policy-public, rl-public, whole-body, retry |
| `static`, `web` | strip-identity, hsts, policy-public, rl-public, retry |
| `sign-up` | strip-identity, hsts, headers, policy-sign-up, rl-sign-up, whole-body, retry |
| `user` | strip-identity, hsts, headers, policy-api, rl-api, auth-user, retry |
| `trading` | strip-identity, hsts, headers, policy-trading, rl-trading, auth-user, retry |
| `platform-admin` | strip-identity, hsts, headers, policy-api, rl-api, auth-platform-admin, retry |
| `tenant-create` | strip-identity, hsts, headers, policy-tenant-create, rl-api, auth-user, rl-tenant-create (after the token check, so only signed-in attempts count), retry |
| `deny` | strip-identity, hsts, headers, deny-all |

A rule attaches its chain as one `ExtensionRef` filter (`group: traefik.io`, `kind: Middleware`), which Traefik reads
through its Kubernetes CRD provider. `traefik-values.yaml` keeps that provider to the namespace `gateway`
(`providers.kubernetesCRD.namespaces`): an `IngressRoute` made in another namespace is never read, so it cannot become
a public route around the token, role and `/v1/internal` rules.

## The token check

oauth2-proxy runs without upstream and without a login flow; only `GET /oauth2/auth` is used. Traefik forwards the
`Authorization` header of the client request to it (plus its own `X-Forwarded-*` headers) and passes the request on
when the answer is 2xx; any other answer goes back to the client.

| Setting (env `OAUTH2_PROXY_...`) | Value | Why |
|---|---|---|
| `SKIP_JWT_BEARER_TOKENS` | `true` | the access token is validated as a bearer JWT (signature, `iss`, `aud`, `exp`) |
| `OIDC_ISSUER_URL`, `SKIP_OIDC_DISCOVERY`, `OIDC_JWKS_URL` | public issuer, discovery off, in-cluster keys URL | the token's `iss` is the public address; the keys come from the identity Service inside the cluster (the services do the same) |
| `CLIENT_ID` | `chance` | the audience the realm puts into every token |
| `OIDC_GROUPS_CLAIM` | `realm_access.roles` | oauth2-proxy accepts a dotted path into the token for the groups, so the realm role `platform-admin` is its group (`trader` and `tenant-admin` are organization groups since token contract v2 and are not checked here) |
| `OIDC_EMAIL_CLAIM` | `sub` | a service token has no e-mail address, and an unverified one would be refused |
| `SKIP_CLAIMS_FROM_PROFILE_URL`, `EMAIL_DOMAINS` | `true`, `*` | no user-info call; no e-mail domain filter |
| `CLIENT_SECRET_FILE`, `COOKIE_SECRET_FILE` | `/run/secrets/app/OAUTH2_PROXY_CLIENT_SECRET` and `.../OAUTH2_PROXY_COOKIE_SECRET`: the files of the Secret `gateway-env`, mounted read-only (`defaultMode: 0400`, readable through the Pod's `fsGroup`) | required by oauth2-proxy although no login flow is used; never in values and never in the environment, where `kubectl describe` and child processes would see them (ADR-064) |

The role a route needs is the query string of its ForwardAuth address: `/oauth2/auth?allowed_groups=platform-admin`,
the one role class there is. Answers: `202` for a valid token with a listed role (or no role required), `401` for a
missing or invalid token (bad signature, issuer, audience or expiry), `403` for a valid token without the role.

The gateway's own answers (401 and 403 of the token check, 403 of `deny-all`, 429 of a rate limit, 504 of a backend
timeout) are plain answers of Traefik and oauth2-proxy, not `application/problem+json`. Clients branch on the status
code; only the services' answers carry problem details.

**Checked** behind a real Traefik with exactly the settings the chart renders, a stub key set and tokens signed by the
tests ([Local proof](#local-proof), `tests/e2e/auth.test.ts`): every expectation above holds, among them a trader's
token on the platform-admin route (403), a token without `realm_access` on a user route (passes) and tokens with
another issuer or audience, expired or malformed (401).

An invalid token and a key set that cannot be fetched end the same way: oauth2-proxy logs the error, the request stays
without a session and `/oauth2/auth` answers 401. So a status code cannot tell a bad token from an unreachable
identity provider. The NetworkPolicy of identity, which could cause the second, admits oauth2-proxy.

## TLS

The Gateway has an `http` listener (container port 8000, the Traefik entry point `web`) and an `https` listener (8443,
`websecure`), both for the hostname value. The `https` listener terminates TLS with the Secret `gateway-tls`, which
cert-manager fills from the Certificate. The `http` listener carries one route that redirects every request to HTTPS
with a 301, and, during issuance, the temporary route of the ACME challenge; that route is an exact path, so it wins
over the redirect. Issuers (`tls.issuer.type`): `acme` (Let's Encrypt; staging by default, production in
`values-prod.yaml`), `selfSigned` (`values-dev.yaml`), `existing` (an Issuer or ClusterIssuer that already exists).
`tls.enabled: false` removes the HTTPS listener, the redirect and the certificate objects.

The values name `chance.example`; the pipeline sets `hostname` from the organization variable `PUBLIC_HOST` ("Deploy").
The host name must also resolve to
the public IP of the Traefik Service before the first certificate can be issued.

## Versions

Every image is pinned by tag and digest. The charts and the CRD bundle are pinned by version, and for the pipeline by the
sha256 of the downloaded file too (`.github/workflows/ci-cd.yml`), so a release file that moved or a chart version
published again stops its run. Argo CD, which installs them, looks at the version of a chart and at the commit of the CRDs.

| Part | Version |
|---|---|
| Traefik Helm chart | 42.3.1 (2026-11-06), archive `sha256:984969e5...6218dcd`; its `crds/` holds only the `traefik.io` and `hub.traefik.io` CRDs |
| Traefik Proxy | v3.7.17, `sha256:f4bb143d...a86f5a` (the chart's appVersion) |
| Gateway API CRDs | v1.6.3, Standard channel, `standard-install.yaml` `sha256:356c2b8e...eff977fe5`: 10 CRDs and the ValidatingAdmissionPolicy `safe-upgrades` with its binding. Traefik 3.7 documents support for v1.6.3 of the Standard channel; the release has only the two install files (standard and experimental), no chart |
| cert-manager | v1.21.3, chart `oci://quay.io/jetstack/charts/cert-manager`, archive `sha256:9ec67938...bb373a17`; its five images (controller, webhook, cainjector, acmesolver, startupapicheck) pinned by the digest of their multi-arch index in `helm/cert-manager-values.yaml`; the HTTP-01 solver through the Gateway API with `config.gatewayAPI.enabled` |
| ExtensionRef filters | `group: traefik.io`, `kind: Middleware`, read through Traefik's CRD provider (`loadMiddlewares` in `pkg/provider/kubernetes/gateway/httproute.go`, v3.7.17) |
| Route precedence in Traefik | an exact path, then the longer prefix or expression, then a method (`buildMatchRule` in the same file: exact +100000, prefix and expression +10000 and 100 per character, method +1000). An expression becomes `PathRegexp` as written, anchored nowhere |
| ReferenceGrant | honoured for backends in another namespace (`isReferenceGranted` in the same file) |
| oauth2-proxy | v7.15.6 (2026-11-05), `sha256:c3415e86...12048` |
| busybox (smoke test) | 1.38.0 with digest, the same pin as the service charts |
| Tempo (local stack only) | 2.9.0, image pinned by digest |
| Helm | v4.3.1, locally and in the pipeline |
| kubeconform | v0.8.0 (in the pipeline its image `ghcr.io/yannh/kubeconform`, pinned by digest), Kubernetes schemas 1.35.0, the CRD schemas of github.com/datreeio/CRDs-catalog at commit `89c736bd` |
| actionlint | 1.7.12, image pinned by digest |
| Pipeline actions | pinned by commit SHA, with the version beside it; moved by hand |

Sizes: two replicas each in prod (Traefik in `traefik-values.yaml`, oauth2-proxy in `values-prod.yaml`; one
oauth2-proxy replica by default, at most two by the schema); per Pod, Traefik requests 50m and 64Mi, limit 128Mi, and
oauth2-proxy 10m and 32Mi, limit 64Mi. cert-manager (`cert-manager-values.yaml`): the controller and the cainjector
request 10m and 32Mi with a 128Mi limit, the webhook and the startup check 10m and 16Mi with 64Mi. No CPU limits, as
for the services; a Pod that is OOMKilled gets a higher memory limit.

## Deploy

A push to `main` releases the commit: the pipeline writes it into the repository
[`deployments`](https://github.com/RSO-ekipa10/deployments), from where Argo CD installs everything the gateway needs:

| What | How |
|---|---|
| Gateway API CRDs v1.6.3 (cluster-wide) | from the project's own repository at the commit of the tag; never deleted from there, since every route would go with them |
| cert-manager v1.21.3 with its CRDs, in `cert-manager` | the official chart with `helm/cert-manager-values.yaml` of the released commit |
| Traefik, chart 42.3.1, with its CRDs and the GatewayClass, in `gateway` | the official chart with `helm/traefik-values.yaml` of the released commit; `deployments` adds the annotation that gives the public address its name |
| This chart, release `gateway` in `gateway` | `values-prod.yaml`, then `hostname` from the organization variable `PUBLIC_HOST` (input `host-values`) |
| The smoke test | after every sync; when it fails, the version is taken back (the third-party parts stay) |

They start together. Until the CRDs are there the first tries of Traefik and of this chart fail, and Argo CD repeats
them. The versions stand in two places, here for the checks (`prerequisite-manifests` and `prerequisite-charts` in
`ci-cd.yml`: downloaded, compared with their sha256 and validated on every pull request) and in `apps/values.yaml` of
`deployments` for the cluster: change both.

Once by hand, before the first deploy: the organization variable `PUBLIC_HOST` (a host name only, no scheme or path) and
the organization secret `GATEWAY_ENV` with the two secrets of oauth2-proxy, which `deployments` turns into the Secret
`gateway-env`. The account at Let's Encrypt has no contact address: it is optional, and the released version is public.
The Certificate becomes Ready once the name resolves and the `http` listener answers on port 80 from the internet.

The release name has to be `gateway` and the namespace `gateway`: `traefik-values.yaml` lets Traefik serve only that
Gateway, and the smoke test and `smokeTest.traefikAddress` name the Service `traefik` in `gateway`.

### Update a prerequisite

A new version of the Gateway API CRDs, cert-manager or Traefik changes its line in `.github/workflows/ci-cd.yml`: the
version and the sha256 of the new file together (Dependabot sees neither). For Traefik also `TRAEFIK_CHART_VERSION` in
`chart-ci.yml` (its step "Same Traefik version as the deploy" fails while the two differ) and `traefik-values.yaml`
when the chart's values changed; for the Gateway API also the version Traefik supports ("Versions"); for cert-manager
also the five image digests in `cert-manager-values.yaml`. The pins:

```bash
mkdir -p /tmp/pin
curl -fsSL https://github.com/kubernetes-sigs/gateway-api/releases/download/vX.Y.Z/standard-install.yaml | sha256sum
helm pull oci://quay.io/jetstack/charts/cert-manager --version vX.Y.Z -d /tmp/pin && sha256sum /tmp/pin/cert-manager-vX.Y.Z.tgz
helm pull traefik --repo https://traefik.github.io/charts --version X.Y.Z -d /tmp/pin && sha256sum /tmp/pin/traefik-X.Y.Z.tgz
# the multi-arch index digest of each cert-manager image
docker buildx imagetools inspect quay.io/jetstack/cert-manager-controller:vX.Y.Z --format '{{.Manifest.Digest}}'
# ... the same for cert-manager-webhook, -cainjector, -acmesolver and -startupapicheck
```

Traefik's own CRDs need nothing by hand: the pipeline applies its `crds/` folder before every Traefik release, so a
chart upgrade brings its new CRDs. A manual run (input `sha`) installs the prerequisites of the newest `ci-cd.yml` on
`main` with the values files of the commit it deploys; a prerequisite goes back by reverting its line on `main`.

## Local checks

No cluster is needed. Helm 4 and kubeconform v0.8.0 render the chart and check every object against the schemas of
Kubernetes, the Gateway API, Traefik and cert-manager; the tests need Node.js 24, and the stack tests a Docker daemon.

```bash
helm lint helm --namespace gateway --strict --values helm/values-prod.yaml
helm template gateway helm --namespace gateway --values helm/values-prod.yaml \
  | kubeconform -strict -summary -kubernetes-version 1.35.0 -schema-location default \
    -schema-location 'https://raw.githubusercontent.com/datreeio/CRDs-catalog/89c736bdde38b5fecd0f8436ec5f3aa3679a3b86/{{.Group}}/{{.ResourceKind}}_{{.ResourceAPIVersion}}.json' -
npm ci
npm run lint && npm run typecheck
npm test     # the drift tests: the chart rendered by Helm against local/ (Helm, no Docker)
```

Run the render with `values-dev.yaml` too, and once for the Traefik chart with this repository's values (`helm template
traefik traefik --repo https://traefik.github.io/charts --version 42.3.1 --namespace gateway --values
helm/traefik-values.yaml`, into the same kubeconform). The cert-manager chart renders with `helm template cert-manager
oci://quay.io/jetstack/charts/cert-manager --version v1.21.3 --namespace cert-manager --values
helm/cert-manager-values.yaml`; kubeconform finds no schema for its six CRDs and checks the rest. `values.schema.json` refuses an unknown key (so no
`clientSecret`), an extra environment name with SECRET, PASSWORD, TOKEN, PRIVATE or CREDENTIAL in it, an image without
a digest, a malformed host name, more than two oauth2-proxy replicas, a route class that does not exist, a path
that does not start with `/` and an expression that does not start with `^/` and end with `$`.

`local/` holds the gateway as Docker Compose runs it: the chart's Traefik and oauth2-proxy with a stub identity
provider and one echo container per backend. Its routes are written as Traefik file-provider configuration
(`local/traefik/dynamic.yaml`), with the rules and priorities Traefik's Gateway API provider computes from the chart's
HTTPRoutes. `tests/drift/chart-and-local.test.ts` renders the chart with the default, dev and prod values and fails
when the routes, their priorities, the Middlewares, oauth2-proxy's settings or the image pins of `local/` differ.

## Local proof

`local/compose.yaml` runs the chart's Traefik (v3.7.17) and oauth2-proxy (v7.15.6), the same digests and settings, in
front of one echo container per backend Service (`traefik/whoami` v1.12.0, named like the chart's Services, on port
8080), so a test sees which backend answered and what it received. A stub identity provider (BusyBox `httpd`) serves the
public key of a key pair made for each run, and a discovery document, at Keycloak's paths; the tests sign their tokens
with the private key. oauth2-proxy reads two secrets made for each run from files mounted read-only at
`/run/secrets/app`, the way it reads the Secret `gateway-env` in the cluster. There is no cluster and no Keycloak.

```bash
npm run test:e2e    # starts the stack, runs the tests, removes every container (needs a Docker daemon)
npm run stack:down  # removes what a killed run left behind (the containers gw-e2e-*)
```

| Test file | What it shows |
|---|---|
| `tests/drift/chart-and-local.test.ts` | The routes with their priorities, the Middleware chains, oauth2-proxy's settings and its secrets as files at the same paths (never as environment variables), the image pins, the entry points' request hardening and the forwarding timeouts are the same in the chart (rendered with the default, dev and prod values) and in `local/` |
| `tests/e2e/routing.test.ts` | Every prefix of the routing table reaches its service, with the path unchanged and the token passed on; an exact path and a method rule win over a prefix; the lookup of a share link is open for `POST` on its exact path only; no spelling of suspending a tenant (`//`, `..`, `%73`, a slash at the end) gets around the role; paths that only look like a prefix reach no service; another host name matches nothing; a backend that holds its response headers back for more than 30 s gets the gateway's 504 |
| `tests/e2e/auth.test.ts` | No token: 401 on every protected route, and the public routes need none; a valid token without `platform-admin` (also a group of that name): 403 on the tenant list and on suspending and reactivating a tenant; a token from another issuer, for another audience, expired, signed with another key, `alg` none or HS256, Basic credentials and a token in the query string: 401; an audience list with `chance` in it passes |
| `tests/e2e/blocked.test.ts` | `/v1/internal` (the admission of share links too), `/admin` and the master realm answer 403 to every caller; other spellings of them (`//`, `..`, `%2e`, `%69`, case, `;`) never reach a service; an encoded slash, backslash, null byte, semicolon, percent sign, question mark or hash in the path answers 400 |
| `tests/e2e/headers.test.ts` | `Cache-Control: private, no-store` on API and public answers and on the 401 and 403; `X-Correlation-Id` reaches the service; a client's own `X-Forwarded-For` is not trusted, and headers whose names alias another one (`X_Auth_User`) are dropped; none of the ten identity headers (`X-Auth-Request-*`, `X-Forwarded-User` and its kin) a client sends reaches the service, on any route of the table, nor sways the gateway's decision; neither does a trace context |
| `tests/e2e/ratelimit.test.ts` | A flood on `/v1/trading` gets 429 with the no-store header and the policy, the same flood on another API route does not, a flood of guessed share links is cut short as well, repeated tenant creations stop after the burst (only signed-in ones count), and the limit fills up again; every route class answers the `RateLimit-Policy` of its limit, the 401 too, and a blocked path none |
| `tests/e2e/dead-pod.test.ts` | Through a third Traefik, whose markets and withdrawals have a second, broken address: a request that cannot connect is answered by the other Pod, `POST` too; of 32 at once at most 4 fail; one that a service has taken is not sent again |
| `tests/e2e/token-check-down.test.ts` | With oauth2-proxy stopped or frozen no protected route lets anybody through, a good token included, and the public routes are served |
| `tests/e2e/tracing.test.ts` | Through a second Traefik with the chart's traces switched on, read back from a Tempo: one trace from the gateway to the service, the token check as before, no code, query, token, cookie or user agent in a span, and what a client's `traceparent` still does |
| `tests/e2e/idp.test.ts` | The stub serves the run's key and the discovery document at the realm's paths |

What the proof found, each fixed in the chart and kept by a test:

- `GET /v1/tenants/`, with a trailing slash, fell to the prefix rule that any valid token passes instead of the
  platform-admin rule of the exact path `/v1/tenants`; a tenant-admin could list every tenant. The path with the slash
  is now an exact match of the platform-admin rule too.
- Traefik 3.7 lets encoded slashes, backslashes, null bytes, semicolons, percent signs, question marks and hashes
  through in the path by default (the entry point option `http.encodedCharacters`, all allowed), so
  `/v1/trading/..%2finternal` reached trading as written and `/realms/chance/..%2fmaster/...` reached identity. Both
  entry points now refuse them with 400 (`ports.*.http` in `traefik-values.yaml`).
- A header whose name aliases another one (`X_Auth_User` for `X-Auth-User`) was forwarded (`aliasHeadersStrategy`
  is `keep` by default); both entry points now delete it.
- The access log holds the whole path of every request, a refused one too, and Traefik takes a megabyte of it. A few such
  requests a second would have filled the disk of the logs. Both entry points now answer `431` above 16 KiB
  (`maxHeaderBytes`), before any route and without a line in the log.

Out of reach without a cluster: the Gateway API objects and Traefik's own translation of them (the drift tests compare
with its formula), TLS with cert-manager and the HTTP to HTTPS redirect, the NetworkPolicy, the probes and the smoke
test. The tokens carry the claims of the realm file (`realm_access.roles`, the audience `chance`, the organization's
groups) but are not issued by Keycloak.

## Pipeline

`.github/workflows/ci-cd.yml` runs on every pull request, every push to `main` and on a manual run. Its job
`pipeline` calls the organization's `service-ci-cd.yml` with `build-image: false`, `namespace: gateway`, the host
value and the three prerequisites; its job `chart-rules` calls [`chart-ci.yml`](.github/workflows/chart-ci.yml)
for what the shared workflow does not check. On a push to `main`, `pipeline` with its release starts only after
`chart-rules` passed.

| Check | Steps |
|---|---|
| `pipeline / test` | workflow lint, Helm 4, the host value (with the stand-in host `public-host.invalid` when the organization variable is not visible, as in a pull request from a fork or Dependabot), the Gateway API CRDs, cert-manager and Traefik downloaded, checked against their sha256 pins and validated with kubeconform (the CRDs themselves only parsed: kubeconform has no schema for `CustomResourceDefinition`), `helm lint` and kubeconform of this chart with the dev and prod values, no local address in the prod values, the smoke test with both hooks |
| `chart-rules / test` | workflow lint, `npm ci`, ESLint, `tsc`, `helm lint --strict` with the default, dev and prod values, the Traefik version the same as in `ci-cd.yml`, kubeconform with the Gateway API, Traefik and cert-manager schemas on this chart (dev, prod) and on the Traefik chart with `traefik-values.yaml`, the `helm test` hook, the drift tests |
| `chart-rules / e2e` | `npm ci`, the tests against the Docker stack, the removal of leftover containers, the reports and logs kept for 7 days |
| `pipeline / release` | on a push to `main` and on a manual run: "Deploy" |

`chart-ci.yml` follows the shared workflow's style: every action pinned to a full commit SHA (the same SHAs), only
`contents: read`, Helm 4, the same actionlint and kubeconform images by digest, `bash` as the shell. Its tool versions
(`env`) are bumped by hand, as there.

## In AKS

The gateway runs in AKS since 25 December 2026, installed by Argo CD, on the host name of `PUBLIC_HOST` with a
certificate from Let's Encrypt. After every sync the smoke test runs there: oauth2-proxy answers and refuses a request
without a token, plain HTTP gets the 301 to HTTPS, and over HTTPS a closed route and one without its token are refused. The cluster is off while nobody works on it, and then the address
does not answer.

- **Tried there.** The NetworkPolicy keeps every Pod but Traefik's away from oauth2-proxy (28 December 2026). An update
  of both with a rush of requests: none of 10,776 failed.
- **Not tried there yet.** The repeat at another Pod while a machine is down (see the limits below).
- **Required checks.** `main` takes pull requests only, and only with a green `pipeline / test`, `chart-rules / test` and
  `chart-rules / e2e`. A manual run skips the last two only on `main`: GitHub takes a skipped required check for a
  passed one.
- **The Secret.** `gateway-env` holds the two oauth2-proxy secrets (`OAUTH2_PROXY_CLIENT_SECRET=...` and
  `OAUTH2_PROXY_COOKIE_SECRET=...`). `deployments` makes it from the organization secret `GATEWAY_ENV` and restarts
  oauth2-proxy when they change. Each value becomes its file as written, without a trailing newline; the cookie secret
  must be 16, 24 or 32 bytes, or oauth2-proxy does not start.

## Known limits and open points

- The `e2e` job pulls five public images (Traefik, oauth2-proxy, BusyBox, whoami, Tempo) without logging in, so a registry's
  rate limit on a shared runner address can fail a run; running it again fixes that.
- Auth fails closed when oauth2-proxy is down, by construction: Traefik's ForwardAuth answers 5xx when it cannot reach
  its address and has no switch to let requests through, and every protected chain has an `auth-*` entry before the
  backend. `tests/e2e/token-check-down.test.ts` stops oauth2-proxy and asks every protected route, with a good token and
  without one: none lets anybody through, and the public routes go on. One that hangs holds a request for 30 s before it
  fails; in the cluster its probes take it out of the Service.
- Two replicas of Traefik and of oauth2-proxy in prod, each with a PodDisruptionBudget of `minAvailable: 1` and
  rolling updates with `maxSurge: 0`, `maxUnavailable: 1`: a rollout takes one Pod down before it starts the next, so
  it never needs room for a third on the small node, and a drain waits until the other Pod is ready. An old Traefik
  answers on for 20 s, until the load balancer has left its node, and a new one stands for 15 s before the next is
  replaced; an old oauth2-proxy answers on for 5 s. The scheduler prefers a node of its own for each of the two
  (`topologySpreadConstraints`), but does not insist: with one node both run on it, and nothing moves them apart when a
  second one joins later, until the next rollout.
- The smoke test asks over HTTPS for a closed route (403) and for one that needs a token (401), but it cannot check the
  certificate, and it asks for no page, since the web UI may start later than the gateway. The workflows of `deployments` ask
  the public address for both after a start and after a release.
- The services run in one namespace, `prod`, which holds every service of the environment; `services.namespace`
  changes it.
- RateLimit counts per client address and per Traefik replica; `externalTrafficPolicy: Local` keeps the client
  address on AKS. Behind a proxy Traefik does not trust, the address is the proxy's. With two replicas a client can get
  up to twice a limit through, and `RateLimit-Policy` names the limit of one replica; for creating tenants, tenants
  keeps the exact limit itself. Traefik also forgets an address that was quiet for the time of one refill (20 minutes for
  `sign-up` in prod), and requests that arrive together as its first ones may each find a new count.
- The limit of `sign-up` keeps one address from using up the day's mails in a minute. On a quiet day it would need hours. But
  Traefik sets up its limits anew, with the whole burst, whenever its configuration changes, and every Pod of a routed service
  that comes or goes is such a change: a release, a restart, the autoscaling. If that is not enough, the counts have to live
  outside Traefik (its RateLimit can keep them in Redis). The creation of tenants is not hurt, tenants counts by itself. A sign-up
  counts once at each of its two forms, so in prod 20 people behind one address can sign up at once (up to 40 with two
  replicas), and the next ones wait. Many addresses at once still get the mails. Against them only a captcha helps, which
  the sign-up form of `identity` is prepared for.
- After a machine dies, Kubernetes keeps its Pods in the list of addresses for up to a minute. Traefik then waits half a
  second for a connection and tries again, five times in all, so the longest wait is 2.5 s. With one of two Pods dead,
  about 3 of 100 requests still fail in that minute, since the load balancer takes turns over all requests and a repeat
  can meet the dead Pod again; without the repeats it is every second one. A request that has already left is never sent
  twice, for a service may have placed the order: one that dies with its Pod gets 502, or 504 after 30 s. The token check
  has no such repeat.
- Traefik gives up on a backend after 30 s without response headers (`additionalArguments` in `traefik-values.yaml`) and
  answers 504. That is above every service's own budget for its calls (about 3 s per attempt, a few attempts), so a slow
  dependency ends in the service's own 503 or 504 first. A body that streams after the headers is not cut off.
- Cache rules for the web UI (`index.html` not cached, hashed files cached long) belong to the web UI, not here.
- Gateway API v1.7.0 is out, but Traefik 3.7 documents v1.6.3, so the install stays on v1.6.3.
- The prerequisites are cluster-wide or shared: the Gateway API CRDs and cert-manager belong to this repository's
  deploy alone. Another repository that listed them too would change them back and forth on every deploy of either.
