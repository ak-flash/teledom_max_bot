import { resolve } from "node:path";

export interface Provider {
  id: string;
  name: string;
  baseUrl: string;
}

export interface Config {
  maxToken: string;
  encryptionKey: Buffer;
  providers: Provider[];
  dataDir: string;
  ffmpegPath: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const maxToken = required(env.MAX_BOT_TOKEN, "MAX_BOT_TOKEN");
  const keyHex = required(env.SESSION_ENCRYPTION_KEY, "SESSION_ENCRYPTION_KEY");
  if (!/^[a-f\d]{64}$/i.test(keyHex)) {
    throw new Error("SESSION_ENCRYPTION_KEY должен содержать 32 байта в hex (64 символа)");
  }

  const fixedUrl = env.SMARTYARD_BASE_URL?.trim();
  const providers = fixedUrl ? [{ id: "default", name: "SmartYard", baseUrl: fixedUrl }] : parseProviders(env.SMARTYARD_PROVIDERS);
  if (providers.length === 0) {
    throw new Error("Задайте SMARTYARD_BASE_URL или SMARTYARD_PROVIDERS");
  }
  for (const provider of providers) {
    const url = new URL(provider.baseUrl);
    if (url.protocol !== "https:" && url.hostname !== "localhost" && url.hostname !== "127.0.0.1") {
      throw new Error(`SMARTYARD: небезопасный URL провайдера ${provider.id}`);
    }
  }

  return {
    maxToken,
    encryptionKey: Buffer.from(keyHex, "hex"),
    providers,
    dataDir: resolve(env.DATA_DIR || "./data"),
    ffmpegPath: env.FFMPEG_PATH || "ffmpeg",
  };
}

function required(value: string | undefined, name: string): string {
  if (!value?.trim()) throw new Error(`Задайте ${name} в .env`);
  return value.trim();
}

function parseProviders(json: string | undefined): Provider[] {
  if (!json) return [];
  const value: unknown = JSON.parse(json);
  if (!Array.isArray(value)) throw new Error("SMARTYARD_PROVIDERS должен быть JSON-массивом");
  return value.map((provider) => {
    if (!provider || typeof provider.id !== "string" || typeof provider.name !== "string" || typeof provider.baseUrl !== "string") {
      throw new Error("Некорректный провайдер в SMARTYARD_PROVIDERS");
    }
    return { id: provider.id, name: provider.name, baseUrl: provider.baseUrl };
  });
}
