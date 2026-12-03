# gateway

The API gateway of **Chance**: the single public entry point of the cluster. It terminates TLS, checks the bearer
token and the coarse role of each route, and routes by path prefix to the services. This is a configuration
repository (Helm values and templates), not a service: there is no code to build, and the checks run on the rendered
manifests. Decision record: ADR-034 (Traefik through the Gateway API, JWT checks by ForwardAuth; status Proposed,
used as the working default).

## Parts

| Part | What | Where |
|---|---|---|
| Traefik Proxy v3 | The proxy and the only pod with a public address. Reads Gateway API and Traefik CRDs. | Official Traefik chart, values in [`helm/traefik-values.yaml`](helm/traefik-values.yaml); namespace `gateway` |
| GatewayClass `traefik` | Created by the Traefik chart | Traefik chart |
| Gateway | One Gateway, an `http` and an `https` listener, hostname from a value | [`helm/templates/gateway.yaml`](helm/templates/gateway.yaml) |
| oauth2-proxy | Target of the ForwardAuth middlewares: validates the bearer JWT and the role | [`helm/templates/oauth2-proxy.yaml`](helm/templates/oauth2-proxy.yaml) |
| TLS objects | cert-manager Issuer (Let's Encrypt HTTP-01 through the Gateway, or self-signed) and Certificate | [`helm/templates/certificate.yaml`](helm/templates/certificate.yaml) |
| NetworkPolicy | Off by default: admits only Traefik to oauth2-proxy | [`helm/templates/networkpolicy.yaml`](helm/templates/networkpolicy.yaml) |
| Smoke test | `helm test`: oauth2-proxy answers and refuses a request without a token; Traefik answers | [`helm/templates/tests/smoke-test.yaml`](helm/templates/tests/smoke-test.yaml) |

State: none. Everything is declared in the chart; the two secrets of oauth2-proxy are in the Secret `gateway-env`,
and the certificate in the Secret `gateway-tls`.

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
| `CLIENT_SECRET`, `COOKIE_SECRET` | from the Secret `gateway-env` | required by oauth2-proxy although no login flow is used; never in values |

Answers: `202` for a valid token with a listed role (or no role required), `401` for a missing or invalid token (bad
signature, issuer, audience or expiry), `403` for a valid token without the role.

An invalid token and a key set that cannot be fetched end the same way: oauth2-proxy logs the error, the request stays
without a session and `/oauth2/auth` answers 401. So a status code cannot tell a bad token from an unreachable
identity provider; see "Not done yet" for the NetworkPolicy that can cause the second.

## TLS

The Gateway has an `http` listener (container port 8000, the Traefik entry point `web`) and an `https` listener (8443,
`websecure`), both for the hostname value. The `https` listener terminates TLS with the Secret `gateway-tls`, which
cert-manager fills from the Certificate. The `http` listener carries one route that redirects every request to HTTPS
with a 301, and, during issuance, the temporary route of the ACME challenge; that route is an exact path, so it wins
over the redirect. Issuers (`tls.issuer.type`): `acme` (Let's Encrypt; staging by default, production in
`values-prod.yaml`), `selfSigned` (`values-dev.yaml`), `existing` (an Issuer or ClusterIssuer that already exists).
`tls.enabled: false` removes the HTTPS listener, the redirect and the certificate objects.

## Versions

Every image is pinned by tag and digest.

| Part | Version |
|---|---|
| Traefik Helm chart | 42.3.1 (2026-11-06), archive `sha256:984969e5...6218dcd` |
| Traefik Proxy | v3.7.17, `sha256:f4bb143d...a86f5a` (the chart's appVersion) |
| oauth2-proxy | v7.15.6 (2026-11-05), `sha256:c3415e86...12048` |
| busybox (smoke test) | 1.38.0 with digest, the same pin as the service charts |
| Helm | v4.3.1, locally and in the pipeline |
| actionlint | 1.7.12, image pinned by digest |

Sizes: one replica each; Traefik requests 50m and 64Mi, limit 128Mi; oauth2-proxy requests 10m and 32Mi, limit 64Mi.
The schema allows at most two oauth2-proxy replicas (a high-availability demo); the Traefik replicas are set in
`traefik-values.yaml`.

## Not done yet

- **Organization secret.** `GATEWAY_ENV` is not created; the pipeline turns it into the Secret `gateway-env`, which
  holds the two oauth2-proxy secrets, and a hash of it into the Pod annotation `checksum/app-env` (value
  `podAnnotations`), so oauth2-proxy restarts when the secrets change.
- **Identity's NetworkPolicy.** oauth2-proxy fetches the signing keys from the identity Service in `prod`
  (`OAUTH2_PROXY_OIDC_JWKS_URL`). The identity chart's NetworkPolicy (off by default) admits the Traefik Pods of the
  namespace `gateway` and the Pods of its own namespace, but not oauth2-proxy yet. The `helm test` cannot show a
  blocked key fetch: a request without a token is refused with 401 without any key, and so is a token whose keys
  cannot be fetched.

## Known limits and open points

- The `helm test` on the HTTPS listener checks only that HTTP redirects (301); the rest is to be checked by hand on the
  HTTPS listener after the first install.
- The services' namespace `prod` follows the plan's checklist (one namespace per environment holding all services);
  `services.namespace` changes it.
