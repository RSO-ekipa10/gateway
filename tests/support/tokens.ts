import { createHmac, createPrivateKey, generateKeyPairSync, sign } from "node:crypto";
import type { KeyObject } from "node:crypto";

// Access tokens shaped like the realm's (README "The token check"): issuer, audience "chance", the realm roles in
// realm_access.roles and, since token contract v2, the tenant roles as groups of the one organization.
export const ISSUER = "https://chance.example/realms/chance";
export const AUDIENCE = "chance";
export const KEY_ID = "local-stack-key";

const base64url = (data: Buffer | string): string => Buffer.from(data).toString("base64url");

/** A key pair for one run: the private half signs the tokens, the public half is the identity provider's key set. */
export function newKeyPair(): { privateKeyPem: string; jwks: { keys: Record<string, unknown>[] } } {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return {
    privateKeyPem: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    jwks: { keys: [{ ...publicKey.export({ format: "jwk" }), kid: KEY_ID, use: "sig", alg: "RS256" }] },
  };
}

export interface TokenSpec {
  /** Realm roles (realm_access.roles); at the gateway only platform-admin means anything. */
  roles?: string[];
  /** Groups of the organization "acme" ("/trader", "/tenant-admin"). The services read them, the gateway does not. */
  groups?: string[];
  /** No realm_access claim at all, like a service account's token without roles. */
  withoutRealmAccess?: boolean;
  iss?: string;
  aud?: string | string[];
  /** Seconds until the token expires; negative for one that already has. */
  expiresIn?: number;
  /** Signs with this key instead of the identity provider's. */
  signingKey?: KeyObject;
  alg?: "RS256" | "HS256" | "none";
}

/** Signs tokens the way the identity provider with this private key (PEM) would. */
export function tokenSigner(privateKeyPem: string): (spec?: TokenSpec) => string {
  const providerKey = createPrivateKey(privateKeyPem);
  return (spec = {}) => {
    const now = Math.floor(Date.now() / 1000);
    const claims: Record<string, unknown> = {
      iss: spec.iss ?? ISSUER,
      aud: spec.aud ?? AUDIENCE,
      sub: "5f0c6b2e-8d1a-4c3e-9b7f-2a6d4e8c1f09",
      iat: now,
      exp: now + (spec.expiresIn ?? 300),
      organization: { acme: { groups: spec.groups ?? [] } },
      ...(spec.withoutRealmAccess ? {} : { realm_access: { roles: spec.roles ?? [] } }),
    };
    const alg = spec.alg ?? "RS256";
    const signed = `${base64url(JSON.stringify({ alg, typ: "JWT", kid: KEY_ID }))}.${base64url(JSON.stringify(claims))}`;
    switch (alg) {
      case "none":
        return `${signed}.`;
      case "HS256":
        return `${signed}.${createHmac("sha256", "a-secret-the-gateway-never-saw").update(signed).digest("base64url")}`;
      case "RS256":
        return `${signed}.${base64url(sign("sha256", Buffer.from(signed), spec.signingKey ?? providerKey))}`;
    }
  };
}
