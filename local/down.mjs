// Removes whatever a stack run left behind: the Compose project gateway-e2e (containers and network) and every
// container named gw-e2e-*. Safe to run at any time: "npm run stack:down".
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
// Compose checks the required variables even for "down"; the folders need not exist.
const env = {
  ...process.env,
  GATEWAY_E2E_IDP_DIR: join(here, "..", ".run", "idp"),
  GATEWAY_E2E_SECRETS_DIR: join(here, "..", ".run", "secrets"),
  GATEWAY_E2E_TRAEFIK_DIR: join(here, "..", ".run", "traefik"),
};

const down = spawnSync("docker", ["compose", "-p", "gateway-e2e", "-f", join(here, "compose.yaml"), "down", "-v", "--remove-orphans"], {
  env,
  stdio: "inherit",
});
const listed = spawnSync("docker", ["ps", "-a", "--filter", "name=gw-e2e-", "--format", "{{.Names}}"], { env, encoding: "utf8" });
const leftovers = listed.stdout.split("\n").filter(Boolean);
if (leftovers.length > 0) {
  spawnSync("docker", ["rm", "-f", ...leftovers], { env, stdio: "inherit" });
}
process.stdout.write(`${leftovers.length > 0 ? `removed ${leftovers.join(", ")}` : "nothing left over"}\n`);
process.exit(down.status ?? 1);
