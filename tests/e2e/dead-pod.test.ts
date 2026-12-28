import { describe, expect, it } from "vitest";

import { send, tokenOf } from "../support/http.js";
import type { Reply } from "../support/http.js";

// One of a service's two Pods is gone, but its address is still in the list. The load balancer takes turns, so the
// outcome of requests sent one after the other is always the same.

const trader = () => tokenOf({ groups: ["/trader"] });
// The body has to be whole for the next try too: a shorter one than its length says would end in an error.
const call = (method: string, path: string) =>
  send({ method, path, token: trader(), deadPod: true, ...(method === "POST" ? { body: { question: "Will it arrive whole?" } } : {}) });

async function inTurn(count: number, method: string, path: string): Promise<Reply[]> {
  const replies: Reply[] = [];
  for (let i = 0; i < count; i++) replies.push(await call(method, path));
  return replies;
}

describe("a Pod that nobody can connect to", () => {
  it.each(["GET", "POST"])("%s goes to the other Pod, and quickly", async (method) => {
    const started = Date.now();
    const replies = await inTurn(6, method, "/v1/markets/x");
    expect(replies.map(({ status, backend }) => [status, backend])).toEqual(Array(6).fill([200, "markets"]));
    // A repeat takes a turn too, so each of them meets the dead address first and waits half a second.
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("costs few of many requests at once, which take turns at the dead address", async () => {
    const replies = await Promise.all(Array.from({ length: 32 }, () => send({ path: "/v1/markets/x", token: trader(), deadPod: true, unpaced: true })));
    // Half of those left fail at each try: 16, 8, 4, 2, 1.
    expect(replies.filter(({ status }) => status === 200).length).toBeGreaterThanOrEqual(28);
  });
});

describe("a Pod that dies with the request in its hands", () => {
  it.each(["GET", "POST"])("%s is not sent again, since the service may have done it", async (method) => {
    const replies = await inTurn(4, method, "/v1/withdrawals");
    expect(replies.map(({ status, backend }) => `${status} ${backend}`).sort()).toEqual(["200 payments", "200 payments", "502 null", "502 null"]);
  });
});
