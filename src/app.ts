import { Bot, Keyboard, type Context, type ImageAttachment } from "@maxhub/max-bot-api-client-ts";
import { DoorActions, availableDoors } from "./actions.js";
import type { Config } from "./config.js";
import {
  MAX_FAVORITE_CAMERAS,
  MAX_FAVORITE_DOORS,
  cameraLabel,
  describeDoor,
  doorKey,
  parseNumbers,
  sameFavoriteDoor,
  toFavoriteDoor,
  uniqueCameras,
  uniqueDoors,
  type FavoriteCamera,
  type FavoriteDoor,
  type Favorites,
  type FavoritesStore,
} from "./favorites.js";
import { getSnapshot } from "./snapshots.js";
import { SmartYardClient, SmartYardError, type Camera, type Door, type Session } from "./smartyard.js";
import type { SessionStore } from "./store.js";

const HELP = "Команды:\n⭐ /favorites — избранное меню\n🚪 /doors — двери из избранного\n📷 /photos — снимки избранных камер\n/cameras — все камеры\n/all — все двери\n/login — вход по исходящему звонку\n/logout — удалить привязку\n/menu — главное меню\n/help — справка\n\nЭто неофициальный бот. Официальное приложение «Теледом» в RuStore: https://www.rustore.ru/catalog/app/com.sesameware.smartyard_oem";
type Button = Parameters<typeof Keyboard.inlineKeyboard>[0][number][number];
type Rows = Button[][];

/** MAX: не больше 210 кнопок и 30 рядов в клавиатуре. */
const MAX_KEYBOARD_ROWS = 30;
const MAX_KEYBOARD_BUTTONS = 210;
const BUTTONS_PER_ROW = 3;
const MENU_TEXT = "Главное меню. Выберите действие:";
const PHOTOS_PER_MESSAGE = 10;

const backRow: Rows = [[Keyboard.button.callback("⬅️ Назад", "fav:back")]];
const menuBackRow: Rows = [[Keyboard.button.callback("⬅️ Назад", "fav:menu")]];
const backToFavoritesRows: Rows = [
  [Keyboard.button.callback("⭐ К избранному", "menu:favorites")],
  [Keyboard.button.callback("🏠 В меню", "fav:menu")],
];

type Card = { text: string; rows: Rows };

type PendingLogin = { baseUrl: string; phone: string; expiresAt: number };
/** Тип сообщения для `answerOnCallback`: текст + вложения (клавиатура). */
type CallbackMessage = { text: string; attachments: ReturnType<typeof Keyboard.inlineKeyboard>[] };
/** Ответ на нажатие кнопки: правка сообщения и/или всплывающее уведомление. */
type CallbackAnswer = { message?: CallbackMessage; notification?: string };
type ReplyExtra = Parameters<Context["api"]["sendMessageToUser"]>[2];

/**
 * Делит элементы на ряды по `perRow` кнопок.
 * `reservedRows` — сколько рядов уже занято (подвал клавиатуры): лимит MAX — 30 рядов всего.
 */
function keyboardRows<T>(
  items: T[],
  toButton: (item: T, index: number) => Button,
  perRow = BUTTONS_PER_ROW,
  reservedRows = 0,
): Rows {
  const maxRows = Math.max(Math.min(MAX_KEYBOARD_ROWS - reservedRows, Math.ceil(MAX_KEYBOARD_BUTTONS / perRow)), 1);
  const limit = Math.min(items.length, maxRows * perRow);
  const rows: Rows = [];
  for (let i = 0; i < limit; i += perRow) {
    rows.push(items.slice(i, i + perRow).map((item, j) => toButton(item, i + j)));
  }
  return rows;
}

function chunk<T>(items: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let i = 0; i < items.length; i += size) result.push(items.slice(i, i + size));
  return result;
}

class PrivateChatOnlyError extends Error {}

export function createApp(config: Config, sessions: SessionStore, favorites: FavoritesStore): Bot {
  const bot = new Bot(config.maxToken);
  const actions = new DoorActions();
  const logins = new Map<number, PendingLogin>();
  const answered = new Set<string>();

  const isPrivateChat = (ctx: Context): boolean => {
    if (!ctx.user) return false;
    if (ctx.updateType === "bot_started" || ctx.updateType === "bot_stopped") return true;
    const chatType = ctx.message?.recipient.chat_type;
    return chatType === "dialog";
  };

  const getUserId = (ctx: Context): number => {
    if (!isPrivateChat(ctx)) throw new PrivateChatOnlyError();
    const userId = ctx.user?.user_id;
    if (!userId) throw new Error("MAX update без пользователя");
    return userId;
  };

  const reply = (ctx: Context, text: string, extra?: ReplyExtra): Promise<unknown> =>
    ctx.api.sendMessageToUser(getUserId(ctx), text, extra);

  const answer = async (ctx: Context, extra: CallbackAnswer): Promise<void> => {
    const callback = ctx.callback;
    if (!callback || answered.has(callback.callback_id)) return;
    answered.add(callback.callback_id);
    if (answered.size > 1_000) answered.delete(answered.values().next().value!);
    await ctx.api.answerOnCallback(callback.callback_id, extra);
  };

  /**
   * Показывает карточку. Если пришла с кнопки — правит сообщение с этой кнопкой,
   * иначе (команда) отправляет новое. `notification` — всплывающее уведомление.
   */
  const render = async (ctx: Context, card: Card, notification?: string): Promise<void> => {
    const message = { text: card.text, attachments: [Keyboard.inlineKeyboard(card.rows)] };
    if (!ctx.callback) {
      await ctx.api.sendMessageToUser(getUserId(ctx), message.text, { attachments: message.attachments });
      return;
    }
    await answer(ctx, notification ? { message, notification } : { message });
  };

  const requireSession = async (ctx: Context): Promise<Session | undefined> => {
    const session = sessions.get(getUserId(ctx));
    if (!session) {
      if (ctx.callback) await answer(ctx, { notification: "Сначала выполните /login в личном чате." });
      else await reply(ctx, "Сначала выполните /login.");
      return undefined;
    }
    return session;
  };

  const client = (session: Session): SmartYardClient => new SmartYardClient(session.baseUrl, session.token);

  /** Актуальные двери из избранного: недоступные вычищаются из списка вместе с уведомлением. */
  const syncFavoriteDoors = async (ctx: Context, session: Session): Promise<Array<{ favorite: FavoriteDoor; door: Door }>> => {
    const userId = getUserId(ctx);
    const saved = favorites.get(userId).doors;
    if (saved.length === 0) return [];
    const current = availableDoors(await client(session).addresses());
    const found: Array<{ favorite: FavoriteDoor; door: Door }> = [];
    const missing: FavoriteDoor[] = [];
    for (const favorite of saved) {
      const door = current.find((item) => sameFavoriteDoor(item, favorite));
      if (door) found.push({ favorite, door });
      else missing.push(favorite);
    }
    if (missing.length > 0) {
      await favorites.update(userId, {
        doors: saved.filter((item) => !missing.some((gone) => sameFavoriteDoor(gone, item))),
      });
      const word = missing.length === 1 ? "Убрана недоступная дверь" : "Убраны недоступные двери";
      await reply(ctx, `${word}: ${missing.map(describeDoor).join(", ")}`);
    }
    return found;
  };

  const syncFavoriteCameras = async (ctx: Context, session: Session): Promise<Array<{ favorite: FavoriteCamera; camera: Camera }>> => {
    const userId = getUserId(ctx);
    const saved = favorites.get(userId).cameras;
    if (saved.length === 0) return [];
    const current = uniqueCameras(await client(session).cameras());
    const found: Array<{ favorite: FavoriteCamera; camera: Camera }> = [];
    const missing: FavoriteCamera[] = [];
    for (const favorite of saved) {
      const camera = current.find((item) => item.id === favorite.id);
      if (camera) found.push({ favorite, camera });
      else missing.push(favorite);
    }
    if (missing.length > 0) {
      await favorites.update(userId, {
        cameras: saved.filter((item) => !missing.some((gone) => gone.id === item.id)),
      });
      const word = missing.length === 1 ? "Убрана недоступная камера" : "Убраны недоступные камеры";
      await reply(ctx, `${word}: № ${missing.map((item) => item.id).join(", ")}.`);
    }
    return found;
  };

  /** Показывает подтверждение открытия двери. */
  const askDoorConfirmation = async (ctx: Context, userId: number, door: Door): Promise<void> => {
    const confirmationId = actions.createConfirmation(userId, door);
    await answer(ctx, {
      message: {
        text: `Открыть «${describeDoor(door)}»? Подтверждение действует 60 секунд.`,
        attachments: [Keyboard.inlineKeyboard([
          [Keyboard.button.callback("✅ Открыть", `confirm:${confirmationId}`)],
          [Keyboard.button.callback("❌ Отмена", `cancel:${confirmationId}`)],
        ])],
      },
    });
  };

  /** Кнопки дверей из избранного в меню: payload — ключ двери, поэтому меню не устаревает. */
  const favoriteDoorRows = (
    doors: Array<{ favorite: FavoriteDoor; door: Door }>,
    reservedRows = 0,
  ): Rows => keyboardRows(doors, ({ favorite, door }) => {
    const prefix = favorite.number ? `${favorite.number}. ` : "";
    return Keyboard.button.callback(`🚪 ${prefix}${describeDoor(door)}`.slice(0, 60), `door:${doorKey(door)}`);
  }, 1, reservedRows);

  const menuFooterRows: Rows = [
    [Keyboard.button.callback("📷 Камеры", "menu:cameras"), Keyboard.button.callback("🚪 Двери", "menu:all-doors")],
    [Keyboard.button.callback("⭐ Избранное", "menu:favorites"), Keyboard.button.callback("❓ Помощь", "menu:help")],
  ];

  const menuKeyboardRows = (
    authorized: boolean,
    doors: Array<{ favorite: FavoriteDoor; door: Door }> = [],
  ): Rows => {
    if (!authorized) {
      return [
        [Keyboard.button.callback("🔐 Вход", "menu:login")],
        [Keyboard.button.callback("❓ Помощь", "menu:help")],
      ];
    }
    const doorRows = favoriteDoorRows(doors, menuFooterRows.length + 1);
    return [
      [Keyboard.button.callback("🖼️ Фото из избранного", "menu:favorite-photos")],
      ...doorRows,
      ...menuFooterRows,
    ];
  };

  const menuKeyboard = (
    authorized: boolean,
    doors: Array<{ favorite: FavoriteDoor; door: Door }> = [],
  ): ReturnType<typeof Keyboard.inlineKeyboard> => Keyboard.inlineKeyboard(menuKeyboardRows(authorized, doors));

  const showMenu = async (ctx: Context): Promise<void> => {
    const userId = getUserId(ctx);
    const session = sessions.get(userId);
    const doors = session ? await syncFavoriteDoors(ctx, session) : [];
    if (doors.length > 0) actions.deleteForUser(userId);
    await render(ctx, {
      text: session ? MENU_TEXT : "Сначала войдите в аккаунт SmartYard.",
      rows: menuKeyboardRows(session !== undefined, doors),
    });
  };

  const sendSnapshots = async (ctx: Context, items: Array<{ favorite: FavoriteCamera; camera: Camera }>): Promise<void> => {
    const userId = getUserId(ctx);
    const results = await Promise.all(items.map(async (item) => {
      try {
        const attachment = await ctx.api.uploadImage({ source: await getSnapshot(item.camera, config.ffmpegPath) });
        return { item, attachment };
      } catch (error) {
        const reason = error instanceof Error ? error.message : "неизвестная ошибка";
        return { item, error: reason };
      }
    }));
    /** Первая пачка заменяет сообщение с кнопкой, остальные (если снимков много) идут новыми сообщениями. */
    let replaceMid = ctx.callback ? ctx.message?.body.mid : undefined;
    for (const group of chunk(results, PHOTOS_PER_MESSAGE)) {
      const images = group.filter((result) => "attachment" in result).map((result) => result.attachment!.toJson());
      const lines = group
        .filter((result) => !("attachment" in result))
        .map((result) => `⚠️ ${cameraLabel(result.item.favorite.number, result.item.camera)} — снимок не получен (${result.error})`);
      const text = lines.length > 0 ? lines.join("\n") : "Фото";
      const menuButton = Keyboard.inlineKeyboard([[Keyboard.button.callback("🏠 В меню", "fav:menu")]]);
      const body = { text, attachments: [...images, menuButton] };
      if (replaceMid) {
        const mid = replaceMid;
        replaceMid = undefined;
        try {
          await ctx.api.editMessage(mid, body);
        } catch {
          await ctx.api.sendMessageToUser(userId, body.text, { attachments: body.attachments });
        }
      } else {
        await ctx.api.sendMessageToUser(userId, body.text, { attachments: body.attachments });
      }
    }
  };

  const showFavoritePhotos = async (ctx: Context, notification?: string): Promise<void> => {
    const session = await requireSession(ctx);
    if (!session) return;
    const items = await syncFavoriteCameras(ctx, session);
    if (items.length === 0) {
      await reply(ctx, "В избранном нет камер. Добавьте их через /favorites.");
      return;
    }
    if (ctx.callback) await answer(ctx, { notification: notification ?? "Получаю снимки…" });
    await sendSnapshots(ctx, items);
  };

  const showCameras = async (ctx: Context): Promise<void> => {
    const session = await requireSession(ctx);
    if (!session) return;
    const cameras = uniqueCameras(await client(session).cameras());
    if (cameras.length === 0) {
      await reply(ctx, "Доступных камер нет.");
      return;
    }
    const shown = cameras.slice(0, (MAX_KEYBOARD_ROWS - 1) * BUTTONS_PER_ROW);
    const rows = keyboardRows(shown, (camera, index) => Keyboard.button.callback(`📷 ${index + 1}`, `camera:${camera.id}`), BUTTONS_PER_ROW, 1);
    const note = cameras.length > shown.length ? ` (показаны первые ${shown.length} из ${cameras.length})` : "";
    await render(ctx, { text: `Выберите камеру${note}:`, rows: [...rows, ...menuBackRow] });
  };

  const showAllDoors = async (ctx: Context): Promise<void> => {
    const session = await requireSession(ctx);
    if (!session) return;
    const userId = getUserId(ctx);
    const doors = uniqueDoors(availableDoors(await client(session).addresses()));
    if (doors.length === 0) {
      await reply(ctx, "Доступных дверей нет.");
      return;
    }
    actions.deleteForUser(userId);
    const limit = Math.min(doors.length, (MAX_KEYBOARD_ROWS - 1) * 2);
    const shown = doors.slice(0, limit);
    const rows = keyboardRows(shown, (door) => {
      const id = actions.createSelection(userId, door);
      return Keyboard.button.callback(`🚪 ${describeDoor(door)}`.slice(0, 60), `open:${id}`);
    }, 2);
    const note = doors.length > shown.length ? ` Показаны первые ${shown.length} из ${doors.length} дверей.` : "";
    await render(ctx, {
      text: `Выберите дверь. Открытие потребует подтверждения.${note}`,
      rows: [...rows, ...menuBackRow],
    });
  };

  const showFavoriteDoors = async (ctx: Context): Promise<void> => {
    const session = await requireSession(ctx);
    if (!session) return;
    const userId = getUserId(ctx);
    if (favorites.get(userId).doors.length === 0) {
      await reply(ctx, "В избранном нет дверей. Добавьте их через /favorites.", {
        attachments: [Keyboard.inlineKeyboard([[Keyboard.button.callback("⭐ Настроить избранное", "menu:favorites")]])],
      });
      return;
    }
    const items = await syncFavoriteDoors(ctx, session);
    if (items.length === 0) return;
    actions.deleteForUser(userId);
    const rows = keyboardRows(items, ({ favorite, door }) => {
      const id = actions.createSelection(userId, door);
      const prefix = favorite.number ? `${favorite.number}. ` : "";
      return Keyboard.button.callback(`🚪 ${prefix}${describeDoor(door)}`.slice(0, 60), `open:${id}`);
    }, 1);
    await render(ctx, {
      text: "Мои двери. Открытие потребует подтверждения.",
      rows: [...rows, ...backRow],
    });
  };

  const showFavoritesMenu = async (ctx: Context, notification?: string): Promise<void> => {
    const state = favorites.get(getUserId(ctx));
    const rows: Rows = [
      [
        Keyboard.button.callback(`🚪 Двери (${state.doors.length})`, "fav:doors:show"),
        Keyboard.button.callback(`📷 Снимки (${state.cameras.length})`, "fav:cams:photos"),
      ],
      [
        Keyboard.button.callback("✏️ Изменить избранное", "fav:edit"),
      ],
      [Keyboard.button.callback("🏠 В меню", "fav:menu")],
    ];
    await render(ctx, { text: "⭐ Избранное", rows }, notification);
  };

  /** Редактор избранных дверей: та же карточка, с пометками и навигацией. */
  const doorsEditor = async (ctx: Context, notification?: string): Promise<void> => {
    const session = await requireSession(ctx);
    if (!session) return;
    const userId = getUserId(ctx);
    const doors = uniqueDoors(availableDoors(await client(session).addresses()));
    if (doors.length === 0) {
      await render(ctx, { text: "Доступных дверей нет.", rows: backToFavoritesRows }, notification);
      return;
    }
    const saved = favorites.get(userId).doors;
    const maxRows = MAX_KEYBOARD_ROWS - 2;
    const limit = Math.min(doors.length, maxRows * 2);
    const rows = keyboardRows(doors.slice(0, limit), (door) => {
      const index = saved.findIndex((item) => sameFavoriteDoor(item, door));
      const mark = index === -1 ? "➕" : `${index + 1}. ✅`;
      return Keyboard.button.callback(`${mark} ${describeDoor(door)}`.slice(0, 60), `favdoor:${doorKey(door)}`);
    }, 2);
    rows.push([Keyboard.button.callback("⬅️ Назад", "fav:back"), Keyboard.button.callback("💾 Готово", "fav:done")]);
    const savedLine = saved.length > 0 ? saved.map((door) => `${door.number}. ${describeDoor(door)}`).join(", ") : "пока пусто";
    const note = doors.length > limit ? ` Показаны первые ${limit} из ${doors.length}.` : "";
    await render(ctx, {
      text: `🚪 Изменить двери\nВыбрано: ${saved.length} из ${MAX_FAVORITE_DOORS} (${savedLine}).\nНажимайте на двери, чтобы добавить их или убрать.${note}`,
      rows,
    }, notification);
  };

  /** Редактор избранных камер: та же карточка. */
  const camerasEditor = async (ctx: Context, notification?: string): Promise<void> => {
    const session = await requireSession(ctx);
    if (!session) return;
    const userId = getUserId(ctx);
    const all = uniqueCameras(await client(session).cameras());
    const saved = favorites.get(userId).cameras;
    if (all.length === 0 && saved.length === 0) {
      await render(ctx, { text: "Доступных камер нет.", rows: backToFavoritesRows }, notification);
      return;
    }
    // Два ряда подвала: «Сбросить/Готово» и «Назад».
    const maxRows = MAX_KEYBOARD_ROWS - 2;
    const limit = Math.min(all.length, maxRows * 2);
    const rows = keyboardRows(all.slice(0, limit), (camera) => {
      const index = all.indexOf(camera);
      const number = saved.findIndex((item) => item.id === camera.id);
      const mark = number === -1 ? "➕" : `${number + 1}. ✅`;
      return Keyboard.button.callback(`${mark} ${cameraLabel(index + 1, camera)}`.slice(0, 60), `favcam:toggle:${camera.id}`);
    }, 2);
    rows.push([Keyboard.button.callback("🔄 Сбросить", "favcam:clear")]);
    rows.push([Keyboard.button.callback("⬅️ Назад", "fav:back"), Keyboard.button.callback("💾 Готово", "fav:done")]);
    const savedLine = saved.length > 0 ? saved.map((item) => `${item.number} → № ${item.id}`).join(", ") : "пока пусто";
    const note = all.length > limit ? ` Показаны первые ${limit} из ${all.length}. ID остальных можно отправить текстом.` : "";
    await render(ctx, {
      text: `📷 Изменить камеры\nВыбрано: ${saved.length} из ${MAX_FAVORITE_CAMERAS} (${savedLine}).\nНажимайте на камеры, чтобы добавить их или убрать.${note}`,
      rows,
    }, notification);
  };

  const toggleFavoriteDoor = async (ctx: Context, key: string): Promise<void> => {
    const userId = getUserId(ctx);
    const session = await requireSession(ctx);
    if (!session) return;
    const door = availableDoors(await client(session).addresses()).find((item) => doorKey(item) === key);
    if (!door) {
      await answer(ctx, { notification: "Дверь больше недоступна" });
      return;
    }
    const state = favorites.get(userId);
    const existing = state.doors.find((item) => sameFavoriteDoor(item, door));
    let notification: string;
    if (existing) {
      await favorites.update(userId, { doors: state.doors.filter((item) => !sameFavoriteDoor(item, door)) });
      notification = `Убрано: ${describeDoor(door)}`;
    } else if (state.doors.length >= MAX_FAVORITE_DOORS) {
      await answer(ctx, { notification: `Можно выбрать не больше ${MAX_FAVORITE_DOORS} дверей` });
      return;
    } else {
      const entry: FavoriteDoor = { ...toFavoriteDoor(door, key), number: String(state.doors.length + 1) };
      await favorites.update(userId, { doors: [...state.doors, entry] });
      notification = `Добавлено № ${state.doors.length + 1}: ${describeDoor(door)}`;
    }
    await doorsEditor(ctx, notification);
  };

  const toggleFavoriteCamera = async (ctx: Context, cameraId: number): Promise<void> => {
    const userId = getUserId(ctx);
    const state = favorites.get(userId);
    const existing = state.cameras.find((item) => item.id === cameraId);
    let notification: string;
    if (existing) {
      await favorites.update(userId, { cameras: state.cameras.filter((item) => item.id !== cameraId) });
      notification = `Камера № ${cameraId} убрана`;
    } else if (state.cameras.length >= MAX_FAVORITE_CAMERAS) {
      await answer(ctx, { notification: `Можно выбрать не больше ${MAX_FAVORITE_CAMERAS} камер` });
      return;
    } else {
      const entry: FavoriteCamera = { id: cameraId, number: state.cameras.length + 1 };
      await favorites.update(userId, { cameras: [...state.cameras, entry] });
      notification = `Камера № ${cameraId} добавлена`;
    }
    await camerasEditor(ctx, notification);
  };

  const startLogin = async (ctx: Context): Promise<void> => {
    const userId = getUserId(ctx);
    logins.delete(userId);
    await sessions.delete(userId);
    actions.deleteForUser(userId);
    if (config.providers.length > 1) {
      const rows = keyboardRows(config.providers.slice(0, (MAX_KEYBOARD_ROWS - 1) * BUTTONS_PER_ROW), (provider) =>
        Keyboard.button.callback(`🏢 ${provider.name}`.slice(0, 60), `provider:${provider.id}`),
      );
      await render(ctx, { text: "Выберите провайдера:", rows: [...rows, ...backRow] });
      return;
    }
    await promptPhone(ctx);
  };

  const logout = async (ctx: Context): Promise<void> => {
    const userId = getUserId(ctx);
    await sessions.delete(userId);
    actions.deleteForUser(userId);
    logins.delete(userId);
    await reply(ctx, "Привязка удалена.", { attachments: [menuKeyboard(false)] });
  };

  bot.command("start", showMenu);
  bot.command("menu", showMenu);
  bot.command("help", async (ctx) => {
    await reply(ctx, HELP, { attachments: [menuKeyboard(sessions.get(getUserId(ctx)) !== undefined)] });
  });
  bot.command("login", startLogin);
  bot.command("cameras", showCameras);
  bot.command("doors", showFavoriteDoors);
  bot.command("all", showAllDoors);
  bot.command("photos", (ctx) => showFavoritePhotos(ctx));
  bot.command("favorites", async (ctx) => {
    await showFavoritesMenu(ctx);
  });
  bot.command("logout", logout);

  // Диагностика маршрутизации кнопок: видно, какой payload реально приходит от MAX.
  bot.use(async (ctx, next) => {
    if (ctx.updateType === "message_callback") {
      console.log(`[callback] payload=${JSON.stringify(ctx.callback?.payload)} user=${ctx.user?.user_id} chat=${ctx.message?.recipient.chat_type ?? "-"}`);
    }
    return next();
  });

  bot.action("check-call", async (ctx) => {
    const userId = getUserId(ctx);
    const pending = logins.get(userId);
    if (!pending || pending.expiresAt <= Date.now() || !pending.phone) {
      await answer(ctx, { notification: "Запрос истёк. Выполните /login снова." });
      return;
    }
    const session = await SmartYardClient.checkPhone(pending.baseUrl, pending.phone);
    await sessions.set(userId, session);
    logins.delete(userId);
    await answer(ctx, { notification: "Номер подтверждён" });
    await reply(ctx, "Авторизация выполнена. Используйте /favorites, чтобы выбрать двери и камеры.", { attachments: [menuKeyboard(true)] });
  });

  bot.action("menu:cameras", async (ctx) => {
    await showCameras(ctx);
  });
  bot.action("menu:favorite-photos", async (ctx) => {
    await showFavoritePhotos(ctx, "Получаю снимки…");
  });
  // Кнопка «Двери» из карточки фото.
  bot.action("parking:doors", async (ctx) => {
    await showFavoriteDoors(ctx);
  });
  bot.action("menu:all-doors", async (ctx) => {
    await showAllDoors(ctx);
  });
  bot.action("menu:favorites", async (ctx) => {
    await showFavoritesMenu(ctx);
  });
  bot.action("menu:login", async (ctx) => {
    await startLogin(ctx);
  });
  bot.action("menu:help", async (ctx) => {
    const authorized = sessions.get(getUserId(ctx)) !== undefined;
    await render(ctx, {
      text: HELP,
      rows: [...menuKeyboardRows(authorized), [Keyboard.button.callback("⬅️ Назад", "fav:menu")]],
    });
  });

  bot.action(/^provider:(.+)$/, async (ctx) => {
    const userId = getUserId(ctx);
    const provider = config.providers.find((item) => item.id === ctx.match?.[1]);
    if (!provider) {
      await answer(ctx, { notification: "Провайдер не найден" });
      return;
    }
    logins.set(userId, { baseUrl: provider.baseUrl, phone: "", expiresAt: Date.now() + 10 * 60_000 });
    await answer(ctx, { notification: `Выбран: ${provider.name}` });
    await promptPhone(ctx);
  });

  bot.action(/^camera:(\d+)$/, async (ctx) => {
    const userId = getUserId(ctx);
    await answer(ctx, { notification: "Получаю снимок…" });
    const session = await requireSession(ctx);
    if (!session) return;
    const cameraId = Number(ctx.match![1]);
    const cameras = uniqueCameras(await client(session).cameras());
    const cameraIndex = cameras.findIndex((item) => item.id === cameraId);
    const camera = cameras[cameraIndex];
    if (!camera) {
      await reply(ctx, "Камера недоступна.");
      return;
    }
    const image = await getSnapshot(camera, config.ffmpegPath);
    const attachment = await ctx.api.uploadImage({ source: image });
    await sendImage(userId, attachment);
  });

  bot.action("fav:doors:show", async (ctx) => {
    await showFavoriteDoors(ctx);
  });
  bot.action("fav:edit", async (ctx) => {
    await render(ctx, {
      text: "Что изменить?",
      rows: [
        [Keyboard.button.callback("🚪 Двери", "fav:doors:edit"), Keyboard.button.callback("📷 Камеры", "fav:cams:edit")],
        [Keyboard.button.callback("⬅️ Назад", "fav:back")],
      ],
    });
  });
  bot.action(/^favdoor:([a-z0-9]+)$/, async (ctx) => {
    await toggleFavoriteDoor(ctx, ctx.match![1]!);
  });
  bot.action("fav:cams:photos", async (ctx) => {
    await answer(ctx, { notification: "Получаю снимки…" });
    await showFavoritePhotos(ctx);
  });
  bot.action("fav:doors:edit", async (ctx) => {
    await doorsEditor(ctx);
  });
  bot.action("fav:cams:edit", async (ctx) => {
    await camerasEditor(ctx);
  });
  bot.action("favcam:clear", async (ctx) => {
    await favorites.update(getUserId(ctx), { cameras: [] });
    await camerasEditor(ctx, "Избранные камеры очищены");
  });
  bot.action(/^favcam:toggle:(\d+)$/, async (ctx) => {
    await toggleFavoriteCamera(ctx, Number(ctx.match![1]));
  });
  /** Панели «Назад/Готово/В меню» продолжают ту же карточку. */
  bot.action("fav:back", async (ctx) => {
    await showFavoritesMenu(ctx);
  });
  bot.action("fav:done", async (ctx) => {
    await showFavoritesMenu(ctx, "Сохранено");
  });
  bot.action("fav:menu", async (ctx) => {
    await showMenu(ctx);
  });

  bot.action(/^open:(.+)$/, async (ctx) => {
    const userId = getUserId(ctx);
    const session = await requireSession(ctx);
    if (!session) return;
    const action = actions.consume(ctx.match![1]!, userId);
    if (!action) {
      await answer(ctx, { notification: "Запрос устарел. Откройте /doors заново." });
      return;
    }
    const current = availableDoors(await client(session).addresses());
    const door = current.find((item) => sameFavoriteDoor(item, action));
    if (!door) {
      await answer(ctx, { notification: "Дверь больше недоступна" });
      return;
    }
    await askDoorConfirmation(ctx, userId, door);
  });

  /** Дверь из меню: ищется по ключу в актуальном списке, подтверждение — как у списка дверей. */
  bot.action(/^door:([a-z0-9]+)$/, async (ctx) => {
    const userId = getUserId(ctx);
    const session = await requireSession(ctx);
    if (!session) return;
    const key = ctx.match![1]!;
    const door = availableDoors(await client(session).addresses()).find((item) => doorKey(item) === key);
    if (!door) {
      await answer(ctx, { notification: "Дверь больше недоступна" });
      return;
    }
    await askDoorConfirmation(ctx, userId, door);
  });

  bot.action(/^confirm:(.+)$/, async (ctx) => {
    const userId = getUserId(ctx);
    const session = await requireSession(ctx);
    if (!session) return;
    const door = actions.consume(ctx.match![1]!, userId);
    if (!door) {
      await answer(ctx, { notification: "Подтверждение недействительно или истекло" });
      return;
    }
    const current = availableDoors(await client(session).addresses());
    if (!current.some((item) => sameFavoriteDoor(item, door))) {
      await answer(ctx, { notification: "Дверь больше недоступна" });
      return;
    }
    await client(session).openDoor(door);
    await render(ctx, {
      text: `✅ Команда открытия «${describeDoor(door)}» отправлена.`,
      rows: [[Keyboard.button.callback("⭐ К избранному", "menu:favorites")], ...backRow],
    });
  });

  bot.action(/^cancel:(.+)$/, async (ctx) => {
    actions.cancel(ctx.match![1]!, getUserId(ctx));
    await showMenu(ctx);
  });

  bot.on("message_created", async (ctx) => {
    const userId = getUserId(ctx);
    if (ctx.contactInfo?.tel) {
      await beginLogin(userId, ctx.contactInfo.tel, logins, config, ctx);
      return;
    }
    const text = ctx.message.body.text?.trim();
    if (!text || text.startsWith("/")) return;
    if (sessions.get(userId)) {
      const ids = parseNumbers(text);
      if (ids.length > 0) await addCamerasByIds(ctx, ids);
      return;
    }
    await beginLogin(userId, text, logins, config, ctx);
  });

  bot.on("bot_started", showMenu);
  bot.on("bot_stopped", async (ctx) => {
    const userId = getUserId(ctx);
    await sessions.delete(userId);
    actions.deleteForUser(userId);
    logins.delete(userId);
  });

  bot.catch(async (error, ctx) => {
    if (error instanceof PrivateChatOnlyError) return;
    if (error instanceof SmartYardError && error.unauthorized && ctx.user) {
      await sessions.delete(ctx.user.user_id);
      if (isPrivateChat(ctx)) await reply(ctx, "Сессия SmartYard истекла. Выполните /login снова.").catch(() => undefined);
      return;
    }
    if (error instanceof SmartYardError) {
      console.error("Ошибка SmartYard:", error.message);
      if (isPrivateChat(ctx)) await reply(ctx, `Операция не выполнена: ${error.message}`).catch(() => undefined);
      return;
    }
    console.error("Ошибка обработки события", error instanceof Error ? error.message : "unknown");
    if (isPrivateChat(ctx)) {
      await reply(ctx, "Операция не выполнена. Попробуйте ещё раз или проверьте доступ в SmartYard.").catch(() => undefined);
    }
  });

  return bot;

  /** Ввод «ID камер через запятую» добавляет их в конец избранного. */
  async function addCamerasByIds(ctx: Context, ids: number[]): Promise<void> {
    const userId = getUserId(ctx);
    const session = await requireSession(ctx);
    if (!session) return;
    const available = new Set(uniqueCameras(await client(session).cameras()).map((camera) => camera.id));
    const state = favorites.get(userId);
    const room = MAX_FAVORITE_CAMERAS - state.cameras.length;
    const added: FavoriteCamera[] = [];
    const unknown: number[] = [];
    const existing: number[] = [];
    const overflow: number[] = [];
    for (const id of ids) {
      if (!available.has(id)) unknown.push(id);
      else if (state.cameras.some((item) => item.id === id) || added.some((item) => item.id === id)) existing.push(id);
      else if (added.length >= room) overflow.push(id);
      else added.push({ id, number: state.cameras.length + added.length + 1 });
    }
    if (added.length > 0) await favorites.update(userId, { cameras: [...state.cameras, ...added] });
    const lines = [
      added.length > 0 ? `Добавлены № ${added.map((item) => item.number).join(", ")}.` : "Ничего не добавлено.",
      ...(unknown.length > 0 ? [`Нет доступа к камерам: ${unknown.join(", ")}.`] : []),
      ...(existing.length > 0 ? [`Уже в избранном: ${existing.join(", ")}.`] : []),
      ...(overflow.length > 0 ? [`Лимит ${MAX_FAVORITE_CAMERAS} камер, не вошли: ${overflow.join(", ")}.`] : []),
    ];
    await reply(ctx, lines.join("\n"));
    await camerasEditor(ctx);
  }

  function promptPhone(ctx: Context): Promise<unknown> {
    return reply(ctx, "Отправьте номер телефона кнопкой ниже или введите его в формате +7 900 000-00-00.", {
      attachments: [Keyboard.inlineKeyboard([[Keyboard.button.requestContact("📞 Отправить мой номер")]])],
    });
  }

  async function sendImage(userId: number, attachment: ImageAttachment): Promise<void> {
    await bot.api.sendMessageToUser(userId, "📷", { attachments: [attachment.toJson()] });
  }
}

async function beginLogin(
  userId: number,
  input: string,
  logins: Map<number, PendingLogin>,
  config: Config,
  ctx: Context,
): Promise<void> {
  const pending = logins.get(userId);
  const phone = normalizePhone(input);
  if (!phone) {
    if (pending?.phone && pending.expiresAt > Date.now()) {
      await ctx.api.sendMessageToUser(userId, "Сначала позвоните на указанный номер, затем нажмите «Проверить подтверждение».");
      return;
    }
    await ctx.api.sendMessageToUser(userId, "Не удалось распознать телефон. Пример: +7 900 000-00-00.");
    return;
  }
  if (config.providers.length > 1 && !pending?.baseUrl) {
    await ctx.api.sendMessageToUser(userId, "Сначала выберите провайдера через /login.");
    return;
  }
  const baseUrl = pending?.baseUrl ?? config.providers[0]!.baseUrl;
  const result = await SmartYardClient.requestCode(baseUrl, phone);
  if (result.method !== "outgoingCall") {
    await ctx.api.sendMessageToUser(userId, "Сервер предлагает другой способ подтверждения. Сейчас бот поддерживает только исходящий звонок.");
    return;
  }
  if (!result.confirmationNumber) throw new Error("SmartYard не вернул номер подтверждения");
  logins.set(userId, { baseUrl, phone, expiresAt: Date.now() + 10 * 60_000 });
  await ctx.api.sendMessageToUser(userId, `Позвоните с номера ${phone} на ${result.confirmationNumber}. После звонка нажмите кнопку ниже.`, {
    attachments: [Keyboard.inlineKeyboard([[Keyboard.button.callback("✅ Проверить подтверждение", "check-call")]])],
  });
}

export function normalizePhone(input: string): string | undefined {
  const compact = input.replace(/[\s()\-]/g, "");
  const hasPlus = compact.startsWith("+");
  const digits = hasPlus ? compact.slice(1) : compact;
  if (!/^\d{10,15}$/.test(digits)) return undefined;
  if (!hasPlus) {
    if (digits.length === 11 && digits.startsWith("8")) return `+7${digits.slice(1)}`;
    if (digits.length === 10) return `+7${digits}`;
  }
  return `+${digits}`;
}
