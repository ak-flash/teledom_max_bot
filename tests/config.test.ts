import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConfig } from "../src/config.ts";
import { normalizePhone } from "../src/app.ts";

const env = {
  MAX_BOT_TOKEN: "test-token",
  SESSION_ENCRYPTION_KEY: "a".repeat(64),
  SMARTYARD_BASE_URL: "https://example.ru/mobile",
};

test("конфигурация принимает HTTPS и ключ", () => {
  assert.equal(loadConfig(env).providers[0]?.baseUrl, env.SMARTYARD_BASE_URL);
});

test("нельзя включить небезопасный HTTP для токенов", () => {
  assert.throws(() => loadConfig({ ...env, SMARTYARD_BASE_URL: "http://example.ru/mobile" }), /небезопасный/);
});

test("нормализация номера не меняет международный формат", () => {
  assert.equal(normalizePhone("+7 (900) 000-00-00"), "+79000000000");
  assert.equal(normalizePhone("89000000000"), "+79000000000");
  assert.equal(normalizePhone("9000000000"), "+79000000000");
  assert.equal(normalizePhone("не телефон"), undefined);
});
