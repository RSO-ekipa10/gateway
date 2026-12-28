import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { stringify } from "yaml";

import { ROOT, readYaml } from "./chart.js";
import { AUDIENCE, ISSUER, newKeyPair } from "./tokens.js";

const COMPOSE_FILE = join(ROOT, "local", "compose.yaml");
const PROJECT = "gateway-e2e";
/**
 * Run files: the stub identity provider's documents, oauth2-proxy's secrets, the configuration of the Traefik with
 * traces and, after a run, the containers' logs. Ignored by git.
 */
const RUN_DIR = join(ROOT, ".run");
const IDP_DIR = join(RUN_DIR, "idp");
const SECRETS_DIR = join(RUN_DIR, "secrets");
const TRAEFIK_DIR = join(RUN_DIR, "traefik");

export interface StackInfo {
  /** Where Traefik's entry point "web" is published on this machine. */
  baseUrl: string;
  /** The same of the second Traefik, which sends traces. */
  tracedUrl: string;
  /** The same of the third Traefik, whose markets and payments have a second, broken address. */
  deadPodUrl: string;
  /** The API of the Tempo that takes them. */
  tempoUrl: string;
  /** The Host header every route matches. */
  host: string;
  /** The private key of this run's identity provider: the tests sign their tokens with it. */
  privateKeyPem: string;
}

function docker(args: string[], env: NodeJS.ProcessEnv = process.env): { status: number; output: string } {
  const run = spawnSync("docker", args, { env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { status: run.status ?? 1, output: `${run.stdout}${run.stderr}` };
}

const compose = (args: string[], env: NodeJS.ProcessEnv) => docker(["compose", "-p", PROJECT, "-f", COMPOSE_FILE, ...args], env);

// Compose needs every required variable for any command, even when the folders are gone.
const composeEnv = (): NodeJS.ProcessEnv => ({
  ...process.env,
  GATEWAY_E2E_IDP_DIR: IDP_DIR,
  GATEWAY_E2E_SECRETS_DIR: SECRETS_DIR,
  GATEWAY_E2E_TRAEFIK_DIR: TRAEFIK_DIR,
});

/**
 * Writes oauth2-proxy's two secrets as the mounted Secret gateway-env holds them: one file per key, without a trailing
 * newline. oauth2-proxy refuses to start unless the cookie secret is 16, 24 or 32 bytes; 32 hex characters are.
 */
function writeSecrets(): void {
  rmSync(SECRETS_DIR, { recursive: true, force: true });
  // oauth2-proxy runs as 65532, not as the user of this run.
  mkdirSync(SECRETS_DIR, { recursive: true, mode: 0o755 });
  const secrets = { OAUTH2_PROXY_CLIENT_SECRET: randomBytes(16).toString("hex"), OAUTH2_PROXY_COOKIE_SECRET: randomBytes(16).toString("hex") };
  for (const [key, value] of Object.entries(secrets)) writeFileSync(join(SECRETS_DIR, key), value, { mode: 0o444 });
}

/** traefik.yaml with the tracing of the chart's values switched on, sent to this stack's Tempo. */
function writeTracedTraefik(): void {
  rmSync(TRAEFIK_DIR, { recursive: true, force: true });
  mkdirSync(TRAEFIK_DIR, { recursive: true, mode: 0o755 });
  const endpoint = String(readYaml("helm/traefik-values.yaml")["tracing"]["otlp"]["http"]["endpoint"]).replace("tempo.monitoring", "tempo");
  const config = { ...readYaml("local/traefik/traefik.yaml"), tracing: { otlp: { http: { endpoint } } } };
  writeFileSync(join(TRAEFIK_DIR, "traefik.yaml"), stringify(config), { mode: 0o644 });
}

/** dynamic.yaml with a dead address beside markets (a documentation address, no host has it) and one that hangs up beside payments. */
function writeDeadPods(): void {
  const dynamic = readYaml("local/traefik/dynamic.yaml");
  const add = (service: string, url: string) => dynamic["http"]["services"][service]["loadBalancer"]["servers"].push({ url });
  add("markets", "http://192.0.2.1:8080");
  add("payments", "http://hangs-up:8080");
  writeFileSync(join(TRAEFIK_DIR, "dead-pod.yaml"), stringify(dynamic), { mode: 0o644 });
}

/** Writes the stub identity provider's key set and discovery document at the paths Keycloak serves them. */
function writeIdentityProvider(jwks: unknown): void {
  rmSync(IDP_DIR, { recursive: true, force: true });
  const realm = join(IDP_DIR, "realms", "chance");
  // The stub runs as another user and must be able to read the files.
  mkdirSync(join(realm, "protocol", "openid-connect"), { recursive: true, mode: 0o755 });
  mkdirSync(join(realm, ".well-known"), { recursive: true, mode: 0o755 });
  writeFileSync(join(realm, "protocol", "openid-connect", "certs"), JSON.stringify(jwks), { mode: 0o644 });
  const discovery = {
    issuer: ISSUER,
    audience: AUDIENCE,
    jwks_uri: "http://idp:8080/realms/chance/protocol/openid-connect/certs",
    authorization_endpoint: `${ISSUER}/protocol/openid-connect/auth`,
    token_endpoint: "http://idp:8080/realms/chance/protocol/openid-connect/token",
    id_token_signing_alg_values_supported: ["RS256"],
    response_types_supported: ["code"],
    subject_types_supported: ["public"],
  };
  writeFileSync(join(realm, ".well-known", "openid-configuration"), JSON.stringify(discovery), { mode: 0o644 });
}

/** Starts the stack with a new key pair and new oauth2-proxy secrets. */
export function startStack(): StackInfo {
  const { privateKeyPem, jwks } = newKeyPair();
  writeIdentityProvider(jwks);
  writeSecrets();
  writeTracedTraefik();
  writeDeadPods();
  const env = composeEnv();
  // A killed run may have left the project behind.
  compose(["down", "-v", "--remove-orphans"], env);
  const up = compose(["up", "-d"], env);
  if (up.status !== 0) throw new Error(`docker compose up failed:\n${up.output}`);
  const published = (service: string, containerPort: string): string => {
    const port = compose(["port", service, containerPort], env).output.trim().split(":").at(-1) ?? "";
    if (!/^\d+$/.test(port)) throw new Error(`no published port for ${service}: "${port}"`);
    return `http://127.0.0.1:${port}`;
  };
  return {
    baseUrl: published("traefik", "8000"),
    tracedUrl: published("traefik-traced", "8000"),
    deadPodUrl: published("traefik-dead-pod", "8000"),
    tempoUrl: published("tempo", "3200"),
    host: "chance.example",
    privateKeyPem,
  };
}

/** Keeps the containers' logs in .run/logs, removes the stack and whatever is left by name. */
export function stopStack(): void {
  const env = composeEnv();
  mkdirSync(join(RUN_DIR, "logs"), { recursive: true });
  writeFileSync(join(RUN_DIR, "logs", "compose.log"), compose(["logs", "--no-color"], env).output);
  compose(["down", "-v", "--remove-orphans"], env);
  const leftovers = docker(["ps", "-a", "--filter", "name=gw-e2e-", "--format", "{{.Names}}"]).output.split("\n").filter(Boolean);
  if (leftovers.length > 0) docker(["rm", "-f", ...leftovers]);
  rmSync(IDP_DIR, { recursive: true, force: true });
  rmSync(SECRETS_DIR, { recursive: true, force: true });
  rmSync(TRAEFIK_DIR, { recursive: true, force: true });
}
