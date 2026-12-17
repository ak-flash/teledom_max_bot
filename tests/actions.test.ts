import assert from "node:assert/strict";
import { test } from "node:test";
import { DoorActions, availableDoors, sameDoor } from "../src/actions.ts";

const door = { domophoneId: 42, doorId: 2, name: "Калитка" };

test("подтверждение привязано к пользователю и одноразовое", () => {
  const actions = new DoorActions();
  const id = actions.createConfirmation(10, door);
  assert.equal(actions.consume(id, 11), undefined);
  assert.deepEqual(actions.consume(id, 10), door);
  assert.equal(actions.consume(id, 10), undefined);
});

test("список дверей не перезаписывает токены выбора", () => {
  const actions = new DoorActions();
  const first = actions.createSelection(10, door);
  const second = actions.createSelection(10, { ...door, doorId: 3 });
  assert.deepEqual(actions.consume(first, 10), door);
  assert.equal(actions.consume(second, 10)?.doorId, 3);
});

test("другая кнопка не открывает дверь без соответствия id", () => {
  assert.equal(sameDoor(door, { ...door, doorId: 3 }), false);
  assert.equal(sameDoor(door, { ...door, name: "Другое имя" }), true);
});

test("название двери не содержит адрес", () => {
  assert.deepEqual(availableDoors([{ houseId: "1", address: "ул. Ленина, 1", cctv: 0, doors: [door] }])[0]?.name, "Калитка");
});
