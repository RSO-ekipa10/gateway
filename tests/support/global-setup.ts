import { request } from "node:http";
import type { TestProject } from "vitest/node";

import { startStack, stopStack } from "./stack.js";
import type { StackInfo } from "./stack.js";
import { tokenSigner } from "./tokens.js";

declare module "vitest" {
  export interface ProvidedContext {
    stack: StackInfo;
  }
}

/** The status of one GET through a Traefik of the stack, or 0 when nothing answered. */
function statusOf(stack: StackInfo, url: string, token: string): Promise<number> {
  return new Promise((resolve) => {
    const req = request(url, { headers: { host: stack.host, authorization: `Bearer ${token}` }, timeout: 2000 }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", () => resolve(0));
    req.on("timeout", () => req.destroy());
    req.end();
  });
}

/**
 * Starts the stack and waits until a signed token gets through all of it (Traefik, oauth2-proxy, the key set) before
 * any test runs; the returned teardown removes it again.
 */
export default async function setup(project: TestProject): Promise<() => void> {
  let stopped = false;
  const teardown = (): void => {
    if (stopped) return;
    stopped = true;
    stopStack();
  };
  try {
    const stack = startStack();
    const token = tokenSigner(stack.privateKeyPem)({ groups: ["/trader"] });
    const deadline = Date.now() + 90_000;
    for (const url of [`${stack.baseUrl}/v1/me`, `${stack.tracedUrl}/v1/me`, `${stack.tempoUrl}/ready`]) {
      let status = 0;
      while (status !== 200 && Date.now() < deadline) {
        status = await statusOf(stack, url, token);
        if (status !== 200) await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      if (status !== 200) throw new Error(`the stack never got ready: GET ${url} answered ${status}`);
    }
    project.provide("stack", stack);
  } catch (error) {
    teardown();
    throw error;
  }
  return teardown;
}
