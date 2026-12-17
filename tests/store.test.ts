import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SessionStore } from "../src/store.ts";

test("сессия восстанавливается, а токен не записывается в открытом виде", async () => {
  const dir = await mkdtemp(join(tmpdir(), "max-bot-test-"));
  const key = randomBytes(32);
  try {
    const store = new SessionStore(dir, key);
    await store.set(123, { baseUrl: "https://example.ru/mobile", token: "secret-token" });
    const encrypted = await readFile(join(dir, "sessions.enc"), "utf8");
    assert.equal(encrypted.includes("secret-token"), false);
    const restored = new SessionStore(dir, key);
    await restored.init();
    assert.equal(restored.get(123)?.token, "secret-token");
    await restored.delete(123);
    assert.equal(restored.get(123), undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
