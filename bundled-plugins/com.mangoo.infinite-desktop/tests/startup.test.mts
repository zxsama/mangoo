import assert from "node:assert/strict";
import test from "node:test";
import { awaitNativeHello } from "../src/desktop/native-client.ts";

test("renew during a cold startup and authorize again before exposing the workspace", async () => {
  let ready!: (value: number) => void;
  const hello = new Promise<number>(resolve => { ready = resolve; });
  let renewals = 0;
  const result = await awaitNativeHello(hello, async () => {
    if (++renewals === 3) ready(1);
  }, 1);
  assert.equal(result, 1);
  assert.equal(renewals, 4);
});

test("refuse admission when permission is revoked during the native handshake", async () => {
  await assert.rejects(awaitNativeHello(new Promise(() => {}), async () => {
    throw new Error("revoked");
  }, 1), /revoked/);
});
