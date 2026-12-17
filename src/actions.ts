import { randomUUID } from "node:crypto";
import type { Building, Door } from "./smartyard.js";

interface PendingDoor {
  userId: number;
  door: Door;
  kind: "selection" | "confirmation";
  expiresAt: number;
}

export class DoorActions {
  private readonly pending = new Map<string, PendingDoor>();

  createSelection(userId: number, door: Door): string {
    return this.create(userId, door, "selection");
  }

  createConfirmation(userId: number, door: Door): string {
    for (const [id, action] of this.pending) {
      if (action.userId === userId && action.kind === "confirmation") this.pending.delete(id);
    }
    return this.create(userId, door, "confirmation");
  }

  private create(userId: number, door: Door, kind: PendingDoor["kind"]): string {
    const id = randomUUID();
    this.pending.set(id, { userId, door, kind, expiresAt: Date.now() + 60_000 });
    return id;
  }

  consume(id: string, userId: number): Door | undefined {
    const action = this.pending.get(id);
    if (!action || action.userId !== userId) return undefined;
    this.pending.delete(id);
    if (action.expiresAt < Date.now()) return undefined;
    return action.door;
  }

  cancel(id: string, userId: number): boolean {
    const action = this.pending.get(id);
    if (!action || action.userId !== userId) return false;
    this.pending.delete(id);
    return true;
  }

  deleteForUser(userId: number): void {
    for (const [id, action] of this.pending) {
      if (action.userId === userId) this.pending.delete(id);
    }
  }
}

export function availableDoors(buildings: Building[]): Door[] {
  return buildings.flatMap((building) => (building.doors ?? [])
    .filter((door) => door.blocked !== "yes"));
}

export function sameDoor(a: Door, b: Door): boolean {
  return a.domophoneId === b.domophoneId && a.doorId === b.doorId;
}
