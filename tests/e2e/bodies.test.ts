import { spawnSync } from "node:child_process";
import { connect } from "node:net";
import type { Socket } from "node:net";
import { describe, expect, inject, it } from "vitest";

import { send, sleep } from "../support/http.js";

/** Sends the head and the first byte of a ten-byte body to payments, half of whose addresses is the stand-in below. */
async function beginWebhook(): Promise<{ socket: Socket; answer: () => string }> {
  const { deadPodUrl, host } = inject("stack");
  const { hostname, port } = new URL(deadPodUrl);
  const socket = connect(Number(port), hostname);
  let got = "";
  socket.on("data", (data) => (got += data.toString()));
  await new Promise<void>((resolve, reject) => socket.once("connect", resolve).once("error", reject));
  socket.write(`POST /v1/webhooks/payment-provider HTTP/1.1\r\nhost: ${host}\r\ncontent-type: application/json\r\ncontent-length: 10\r\n\r\n1`);
  return { socket, answer: () => got.slice(0, "HTTP/1.1 200".length) };
}

/** How many connections the stand-in that hangs up after a second has open (1F90 is its port 8080, 01 "established"). */
function openAtTheService(): number {
  const { status, stdout, stderr } = spawnSync("docker", ["exec", "gw-e2e-hangs-up", "cat", "/proc/net/tcp", "/proc/net/tcp6"], { encoding: "utf8" });
  expect(status, stderr).toBe(0);
  return stdout.split("\n").filter((line) => /^ *\d+: \w+:1F90 \w+:\w+ 01 /.test(line)).length;
}

describe("a body on a route without a token", () => {
  it("is waited for before the service is asked, so bodies that never end hold none of its threads", async () => {
    // The load balancer takes turns: two of four go to the stand-in.
    const begun = await Promise.all(Array.from({ length: 4 }, beginWebhook));
    await sleep(300);
    expect(openAtTheService()).toBe(0);
    for (const { socket } of begun) socket.write("234567890");
    await sleep(2500);
    for (const { socket } of begun) socket.destroy();
    expect(begun.map(({ answer }) => answer()).sort()).toEqual(["HTTP/1.1 200", "HTTP/1.1 200", "HTTP/1.1 502", "HTTP/1.1 502"]);
  });

  it.each(["/realms/chance/protocol/openid-connect/token", "/v1/webhooks/payment-provider"])("%s: is refused above 64 KiB, and passes below", async (path) => {
    const tooLong = await send({ method: "POST", path, body: "x".repeat(70_000) });
    expect(tooLong.status).toBe(413);
    expect(tooLong.backend).toBeNull();
    expect((await send({ method: "POST", path, body: "x".repeat(60_000) })).status).toBe(200);
  });
});
