import "dotenv/config";
import { readFileSync } from "node:fs";
import tls from "node:tls";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { FavoritesStore } from "./favorites.js";
import { SessionStore } from "./store.js";

// platform-api.max.ru подписан «Russian Trusted CA» Минцифры, которого нет в бандле Node.
const russianTrustedCa = [
  "../certs/russian-trusted-root-ca.pem",
  "../certs/russian-trusted-sub-ca.pem",
].map((path) => readFileSync(new URL(path, import.meta.url), "utf8"));
tls.setDefaultCACertificates([...tls.rootCertificates, ...russianTrustedCa]);

const config = loadConfig();
const sessions = new SessionStore(config.dataDir, config.encryptionKey);
await sessions.init();
const favorites = new FavoritesStore(config.dataDir);
await favorites.init();

const bot = createApp(config, sessions, favorites);
bot.botInfo = await bot.api.getMyInfo();
await bot.api.setMyCommands([
  { name: "menu", description: "Главное меню" },
  { name: "favorites", description: "Избранные двери и камеры" },
  { name: "doors", description: "Открыть дверь из избранного" },
  { name: "photos", description: "Снимки избранных камер" },
  { name: "cameras", description: "Список всех камер" },
  { name: "all", description: "Все двери" },
  { name: "login", description: "Авторизация в SmartYard" },
  { name: "logout", description: "Удалить привязку" },
  { name: "help", description: "Справка" },
]);

const stop = () => bot.stopPolling();
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
console.log("MAX-бот запущен через long polling");
await bot.startPolling();
