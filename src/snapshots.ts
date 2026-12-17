import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Camera } from "./smartyard.js";

const exec = promisify(execFile);
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

export async function getSnapshot(camera: Camera, ffmpegPath: string): Promise<Buffer> {
  switch (camera.serverType) {
    case "forpost": {
      const url = new URL(`${camera.url}&${camera.token ?? ""}`);
      url.searchParams.set("Format", "JPG");
      const params = new URLSearchParams(url.searchParams);
      url.search = "";
      const response = await fetchJson(url, params);
      if (!response || typeof response.URL !== "string") throw new Error("Forpost не вернул снимок");
      return downloadImage(new URL(response.URL));
    }
    case "macroscop": {
      const url = new URL(camera.url);
      url.pathname = "/site";
      if (camera.token) url.search += `&${camera.token}`;
      url.search += "&withcontenttype=true&mode=realtime&resolutionx=1280&resolutiony=720&streamtype=mainvideo";
      return downloadImage(url);
    }
    case "flussonic":
      return extractFrame(`${camera.url.replace(/\/$/, "")}/preview.mp4?token=${encodeURIComponent(camera.token ?? "")}`, ffmpegPath);
    case "nimble":
      return extractFrame(`${camera.url.replace(/\/$/, "")}/dvr_thumbnail.mp4?wmsAuthSign=${encodeURIComponent(camera.token ?? "")}`, ffmpegPath);
    default:
      throw new Error(`Неподдерживаемый тип камеры: ${camera.serverType}`);
  }
}

async function downloadImage(url: URL): Promise<Buffer> {
  const response = await fetchWithTimeout(url);
  if (!response.ok) throw new Error(`Сервер камеры вернул HTTP ${response.status}`);
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().startsWith("image/")) throw new Error("Сервер камеры вернул не изображение");
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length > MAX_IMAGE_BYTES) throw new Error("Снимок слишком большой");
  return buffer;
}

async function fetchWithTimeout(url: URL, init?: RequestInit): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    return await fetch(url, { ...init, signal: controller.signal, redirect: "error" });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJson(url: URL, params: URLSearchParams): Promise<Record<string, unknown> | undefined> {
  const response = await fetchWithTimeout(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: params.toString(),
  });
  if (!response.ok) throw new Error(`Forpost вернул HTTP ${response.status}`);
  return response.json() as Promise<Record<string, unknown>>;
}

async function extractFrame(source: string, ffmpegPath: string): Promise<Buffer> {
  try {
    const { stdout } = await exec(ffmpegPath, [
      "-hide_banner", "-loglevel", "error",
      "-rw_timeout", "15000000",
      "-i", source,
      "-frames:v", "1", "-f", "image2pipe", "-vcodec", "mjpeg", "pipe:1",
    ], { encoding: "buffer", timeout: 25_000, maxBuffer: MAX_IMAGE_BYTES, windowsHide: true });
    if (stdout.length === 0) throw new Error("FFmpeg вернул пустой кадр");
    return stdout;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`ffmpeg не найден (${ffmpegPath}): установите ffmpeg или задайте FFMPEG_PATH`);
    }
    throw new Error("Не удалось извлечь кадр из видеопотока");
  }
}
