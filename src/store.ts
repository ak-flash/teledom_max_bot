import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Session } from "./smartyard.js";

export class SessionStore {
  private readonly path: string;
  private sessions = new Map<number, Session>();
  private writeQueue = Promise.resolve();

  constructor(dataDir: string, private readonly key: Buffer) {
    this.path = join(dataDir, "sessions.enc");
  }

  async init(): Promise<void> {
    try {
      const encrypted = JSON.parse(await readFile(this.path, "utf8")) as { iv: string; tag: string; data: string };
      const decipher = createDecipheriv("aes-256-gcm", this.key, Buffer.from(encrypted.iv, "base64"));
      decipher.setAuthTag(Buffer.from(encrypted.tag, "base64"));
      const plaintext = Buffer.concat([decipher.update(Buffer.from(encrypted.data, "base64")), decipher.final()]).toString("utf8");
      const entries = JSON.parse(plaintext) as [string, Session][];
      this.sessions = new Map(entries.map(([id, session]) => [Number(id), session]));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new Error("Не удалось расшифровать сессии. Проверьте SESSION_ENCRYPTION_KEY", { cause: error });
      }
    }
  }

  get(userId: number): Session | undefined {
    return this.sessions.get(userId);
  }

  async set(userId: number, session: Session): Promise<void> {
    this.sessions.set(userId, session);
    await this.save();
  }

  async delete(userId: number): Promise<void> {
    this.sessions.delete(userId);
    await this.save();
  }

  private save(): Promise<void> {
    this.writeQueue = this.writeQueue.then(async () => {
      await mkdir(dirname(this.path), { recursive: true });
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", this.key, iv);
      const data = Buffer.concat([cipher.update(JSON.stringify([...this.sessions]), "utf8"), cipher.final()]);
      const encrypted = JSON.stringify({
        iv: iv.toString("base64"),
        tag: cipher.getAuthTag().toString("base64"),
        data: data.toString("base64"),
      });
      const temporary = `${this.path}.${process.pid}.tmp`;
      await writeFile(temporary, encrypted, { mode: 0o600 });
      await rename(temporary, this.path);
    });
    return this.writeQueue;
  }
}
