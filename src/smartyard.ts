import { randomBytes } from "node:crypto";

export interface Camera {
  houseId?: number;
  id: number;
  customId?: string;
  name: string;
  serverType: string;
  url: string;
  token?: string;
}

export interface Door {
  domophoneId: number;
  doorId?: number;
  /** Человекочитаемый номер подъезда/двери, если провайдер его отдаёт. */
  number?: string;
  name: string;
  blocked?: string;
}

export interface Building {
  houseId: string;
  address: string;
  doors?: Door[];
  cctv: number;
}

export interface Session {
  baseUrl: string;
  token: string;
}

interface AuthResponse {
  data?: {
    accessToken?: string;
    method?: string;
    confirmationNumbers?: string[];
  };
}

export class SmartYardError extends Error {
  constructor(message: string, readonly unauthorized = false) {
    super(message);
    this.name = "SmartYardError";
  }
}

export class SmartYardClient {
  constructor(private readonly baseUrl: string, private readonly token?: string) {}

  static async requestCode(baseUrl: string, userPhone: string): Promise<{ method: string; confirmationNumber?: string }> {
    const body = await request<AuthResponse>(baseUrl, "user/requestCode", {
      userPhone: apiPhone(userPhone),
      method: "outgoingCall",
    });
    const data = body.data;
    if (!data?.method) throw new SmartYardError("SmartYard не вернул способ подтверждения");
    const confirmationNumber = data.confirmationNumbers?.[0];
    return confirmationNumber ? { method: data.method, confirmationNumber } : { method: data.method };
  }

  static async checkPhone(baseUrl: string, userPhone: string): Promise<Session> {
    const body = await request<AuthResponse>(baseUrl, "user/checkPhone", {
      userPhone: apiPhone(userPhone),
      deviceToken: randomBytes(16).toString("hex"),
      platform: "2",
    });
    if (!body.data?.accessToken) throw new SmartYardError("Звонок ещё не подтверждён");
    return { baseUrl, token: body.data.accessToken };
  }

  async addresses(): Promise<Building[]> {
    return this.data<Building[]>("address/getAddressList");
  }

  async cameras(houseId?: string): Promise<Camera[]> {
    return this.data<Camera[]>("cctv/all", houseId === undefined ? {} : { houseId });
  }

  async ping(): Promise<void> {
    await request(this.baseUrl, "user/ping", {}, this.token);
  }

  async openDoor(door: Pick<Door, "domophoneId" | "doorId">): Promise<void> {
    await request(this.baseUrl, "address/openDoor", door, this.token);
  }

  private async data<T>(path: string, params: object = {}): Promise<T> {
    const response = await request<{ data?: T }>(this.baseUrl, path, params, this.token);
    if (!Array.isArray(response.data)) throw new SmartYardError("SmartYard вернул некорректный список");
    return response.data;
  }
}

async function request<T>(baseUrl: string, path: string, body: object, token?: string): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const response = await fetch(new URL(path.replace(/^\//, ""), `${baseUrl.replace(/\/$/, "")}/`), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
      signal: controller.signal,
      redirect: "error",
    });
    if (response.status === 204) return {} as T;
    const text = await response.text().catch(() => "");
    let data: unknown;
    try {
      data = text ? JSON.parse(text) : undefined;
    } catch {
      data = undefined;
    }
    if (data === undefined) {
      const hint = "Проверьте SMARTYARD_BASE_URL — это должен быть адрес API провайдера, обычно он оканчивается на /mobile.";
      if (!response.ok) throw new SmartYardError(`HTTP ${response.status}. ${hint}`);
      throw new SmartYardError(`SmartYard вернул не JSON. ${hint}`);
    }
    if (!response.ok || (isRecord(data) && typeof data.code === "number" && data.code >= 400)) {
      const unauthorized = response.status === 401 || (isRecord(data) && data.code === 401);
      const message = isRecord(data) && typeof data.message === "string" ? data.message : `HTTP ${response.status}`;
      throw new SmartYardError(message, unauthorized);
    }
    return data as T;
  } catch (error) {
    if (error instanceof SmartYardError) throw error;
    if (error instanceof Error && error.name === "AbortError") throw new SmartYardError("SmartYard не ответил вовремя");
    throw new SmartYardError("Не удалось связаться с SmartYard");
  } finally {
    clearTimeout(timer);
  }
}

function apiPhone(phone: string): string {
  return phone.replace(/\D/g, "");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
