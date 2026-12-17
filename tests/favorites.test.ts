import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  FavoritesStore,
  cameraLabel,
  doorKey,
  parseNumbers,
  sameFavoriteDoor,
  toFavoriteDoor,
  uniqueCameras,
  uniqueDoors,
} from "../src/favorites.ts";

test("избранное сохраняется и восстанавливается", async () => {
  const dir = await mkdtemp(join(tmpdir(), "max-bot-fav-"));
  try {
    const store = new FavoritesStore(dir);
    await store.init();
    await store.update(5, { cameras: [{ id: 101, number: 1 }] });
    await store.update(5, { doors: [{ ...toFavoriteDoor({ domophoneId: 7, doorId: 1, name: "Калитка" }, doorKey({ domophoneId: 7, doorId: 1 })), number: "1" }] });
    const restored = new FavoritesStore(dir);
    await restored.init();
    assert.deepEqual(restored.get(5).cameras, [{ id: 101, number: 1 }]);
    assert.equal(restored.get(5).doors[0]?.name, "Калитка");
    assert.deepEqual(restored.get(6), { doors: [], cameras: [] });
    await restored.delete(5);
    assert.equal(JSON.parse(await readFile(join(dir, "favorites.json"), "utf8"))[5], undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("номера камер разбираются из свободного текста", () => {
  assert.deepEqual(parseNumbers("12, 15 15; 88"), [12, 15, 88]);
  assert.deepEqual(parseNumbers("нет номеров"), []);
});

test("двери и камеры не дублируются", () => {
  const doors = [
    { domophoneId: 1, doorId: 1, name: "Вход" },
    { domophoneId: 1, doorId: 1, name: "Вход" },
    { domophoneId: 1, doorId: 2, name: "Калитка" },
  ];
  assert.equal(uniqueDoors(doors).length, 2);
  assert.equal(sameFavoriteDoor(doors[0]!, { domophoneId: 1, doorId: 1 }), true);
  const cameras = [
    { id: 1, name: "Двор", serverType: "forpost", url: "" },
    { id: 1, name: "Двор", serverType: "forpost", url: "" },
    { id: 2, name: "Арка", serverType: "forpost", url: "" },
  ];
  assert.equal(uniqueCameras(cameras).length, 2);
  assert.equal(cameraLabel(3, { id: 9, name: "Арка", customId: "277", serverType: "forpost", url: "" }), "3. Арка (№ 277)");
});

test("ключ двери для кнопки — только ASCII", () => {
  assert.equal(doorKey({ domophoneId: 12, doorId: 3 }), "d12x3");
  assert.equal(doorKey({ domophoneId: 12 }), "d12x");
  assert.match(`favdoor:${doorKey({ domophoneId: 12, doorId: 3 })}`, /^favdoor:[a-z0-9]+$/);
});
