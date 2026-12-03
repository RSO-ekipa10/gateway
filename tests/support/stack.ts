import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { ROOT } from "./chart.js";
import { AUDIENCE, ISSUER, newKeyPair } from "./tokens.js";

const COMPOSE_FILE = join(ROOT, "local", "compose.yaml");
const PROJECT = "gateway-e2e";
/** Run files: the stub identity provider's documents and, after a run, the containers' logs. Ignored by git. */
const RUN_DIR = join(ROOT, ".run");
const IDP_DIR = join(RUN_DIR, "idp");

export interface StackInfo {
  /** Where Traefik's entry point "web" is published on this machine. */
  baseUrl: string;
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

// Compose needs every required variable for any command; only "up" needs real values.
const placeholders = (): NodeJS.ProcessEnv => ({
  ...process.env,
  GATEWAY_E2E_IDP_DIR: IDP_DIR,
  OAUTH2_PROXY_CLIENT_SECRET: "unused",
  OAUTH2_PROXY_COOKIE_SECRET: "unused",
});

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
  const env = {
    ...placeholders(),
    OAUTH2_PROXY_CLIENT_SECRET: randomBytes(16).toString("hex"),
    OAUTH2_PROXY_COOKIE_SECRET: randomBytes(16).toString("hex"),
  };
  // A killed run may have left the project behind.
  compose(["down", "-v", "--remove-orphans"], env);
  const up = compose(["up", "-d"], env);
  if (up.status !== 0) throw new Error(`docker compose up failed:\n${up.output}`);
  const port = compose(["port", "traefik", "8000"], env).output.trim().split(":").at(-1) ?? "";
  if (!/^\d+$/.test(port)) throw new Error(`no published port for Traefik: "${port}"`);
  return { baseUrl: `http://127.0.0.1:${port}`, host: "chance.example", privateKeyPem };
}

/** Keeps the containers' logs in .run/logs, removes the stack and whatever is left by name. */
export function stopStack(): void {
  const env = placeholders();
  mkdirSync(join(RUN_DIR, "logs"), { recursive: true });
  writeFileSync(join(RUN_DIR, "logs", "compose.log"), compose(["logs", "--no-color"], env).output);
  compose(["down", "-v", "--remove-orphans"], env);
  const leftovers = docker(["ps", "-a", "--filter", "name=gw-e2e-", "--format", "{{.Names}}"]).output.split("\n").filter(Boolean);
  if (leftovers.length > 0) docker(["rm", "-f", ...leftovers]);
  rmSync(IDP_DIR, { recursive: true, force: true });
}
