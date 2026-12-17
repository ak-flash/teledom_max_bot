import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Camera, Door } from "./smartyard.js";

export const MAX_FAVORITE_DOORS = 9;
export const MAX_FAVORITE_CAMERAS = 30;

export interface FavoriteDoor {
  /** Короткий ключ для payload кнопки, только латиница и цифры. */
  key: string;
  domophoneId: number;
  doorId?: number;
  name: string;
  /** Номер у пользователя, совпадает с номером кнопки. */
  number?: string;
}

export interface FavoriteCamera {
  /** ID камеры в SmartYard. */
  id: number;
  /** Номер у пользователя, совпадает с номером кнопки в «Изменить камеры». */
  number: number;
}

export interface Favorites {
  doors: FavoriteDoor[];
  cameras: FavoriteCamera[];
}

type FavoritesData = Record<string, Favorites>;

export class FavoritesStore {
  private readonly path: string;
  private data: FavoritesData = {};
  private writeQueue = Promise.resolve();

  constructor(dataDir: string) {
    this.path = join(dataDir, "favorites.json");
  }

  async init(): Promise<void> {
    try {
      const parsed = JSON.parse(await readFile(this.path, "utf8")) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) this.data = parsed as FavoritesData;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("Не удалось прочитать избранное", { cause: error });
    }
  }

  get(userId: number): Favorites {
    const state = this.data[userId];
    return { doors: state?.doors ?? [], cameras: state?.cameras ?? [] };
  }

  async update(userId: number, change: Partial<Favorites>): Promise<Favorites> {
    const state: Favorites = { ...this.get(userId), ...change };
    this.data[userId] = state;
    await this.save();
    return state;
  }

  async delete(userId: number): Promise<void> {
    if (!this.data[userId]) return;
    delete this.data[userId];
    await this.save();
  }

  private save(): Promise<void> {
    this.writeQueue = this.writeQueue.then(async () => {
      await mkdir(dirname(this.path), { recursive: true });
      const temporary = `${this.path}.${process.pid}.tmp`;
      await writeFile(temporary, JSON.stringify(this.data), { mode: 0o600 });
      await rename(temporary, this.path);
    });
    return this.writeQueue;
  }
}

export function describeDoor(door: Pick<Door, "name">): string {
  return door.name.trim();
}

export function toFavoriteDoor(door: Door, key: string): FavoriteDoor {
  const favorite: FavoriteDoor = { key, domophoneId: door.domophoneId, name: describeDoor(door) };
  if (door.doorId !== undefined) favorite.doorId = door.doorId;
  return favorite;
}

/** Ключ двери: d<domophoneId>x<doorId>, только ASCII — MAX не искажает такие payload. */
export function doorKey(door: Pick<Door, "domophoneId" | "doorId">): string {
  return `d${door.domophoneId}x${door.doorId ?? ""}`;
}

export function sameFavoriteDoor(a: Pick<Door, "domophoneId" | "doorId">, b: Pick<Door, "domophoneId" | "doorId">): boolean {
  return a.domophoneId === b.domophoneId && a.doorId === b.doorId;
}

type DoorKey = { domophoneId: number; doorId?: number | undefined };

export function uniqueDoors(list: Door[]): Door[] {
  return list.filter((door, index) => list.findIndex((item) => sameFavoriteDoor(item, door)) === index);
}

export function sameDoorKey(key: DoorKey, door: Pick<Door, "domophoneId" | "doorId">): boolean {
  return key.domophoneId === door.domophoneId && key.doorId === door.doorId;
}

export function uniqueCameras(list: Camera[]): Camera[] {
  return list.filter((camera, index) => list.findIndex((item) => item.id === camera.id) === index);
}

/** Номера из текста: «1, 3 5;7» → [1, 3, 5, 7]. */
export function parseNumbers(text: string): number[] {
  const values = text
    .split(/[^\d]+/)
    .filter(Boolean)
    .map(Number);
  return [...new Set(values.filter((value) => Number.isSafeInteger(value) && value > 0))];
}

/** Подпись камеры: номер в списке, имя и номер провайдера (customId), если он есть. */
export function cameraLabel(number: number, camera: Camera): string {
  const name = camera.name.trim();
  const custom = camera.customId?.trim();
  const title = custom && !name.includes(custom) ? `${name} (№ ${custom})` : name;
  return `${number}. ${title}`;
}
