// Рассылки по расписанию: вызывается каждую минуту из pg_cron. Отправляет то, чему пора, по 25 сообщений в секунду.
// Если у рассылки заполнены copy_chat_id и copy_message_id(s) — участницам уходит копия этого сообщения или альбома (так рассылает Максим из бота).
import { createClient } from "npm:@supabase/supabase-js@2";

const TOKEN = Deno.env.get("TELEGRAM_BOT_TOKEN") ?? "";
const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const API = `https://api.telegram.org/bot${TOKEN}/`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// Отправляем пачками по RATE сообщений одновременно, не чаще одной пачки в секунду: это ~25 сообщений в секунду, Telegram разрешает ботам до ~30.
// Один запуск работает не дольше RUN_MS (сервер обрывает запуск через ~150 секунд), потом продолжает следующий запуск из расписания.
const RATE = 25, RUN_MS = 100000, PAGE = 100;

async function send(chat: number, b: any, appUrl: string) {
  let method: string, body: any;
  if (b.copy_chat_id && (b.copy_message_ids?.length ?? 0) > 1) {
    method = "copyMessages";
    body = { chat_id: chat, from_chat_id: b.copy_chat_id, message_ids: [...b.copy_message_ids].sort((x: number, y: number) => x - y) };
  } else if (b.copy_chat_id && b.copy_message_id) {
    method = "copyMessage";
    body = { chat_id: chat, from_chat_id: b.copy_chat_id, message_id: b.copy_message_id };
    if (Array.isArray(b.buttons) && b.buttons.length) {
      // Кнопка «поделиться контактом» — клавиатура внизу экрана (одна кнопка), остальные — под сообщением
      const c = b.buttons.flat().find((x: any) => x?.request_contact);
      body.reply_markup = c ? { keyboard: [[{ text: c.text, request_contact: true }]], resize_keyboard: true, one_time_keyboard: true } : { inline_keyboard: b.buttons };
    }
  } else {
    let markup: unknown = undefined;
    if (b.button_text && b.button_url) {
      const btn = b.button_url.startsWith(appUrl) ? { text: b.button_text, web_app: { url: b.button_url } } : { text: b.button_text, url: b.button_url };
      markup = { inline_keyboard: [[btn]] };
    }
    const usePhoto = b.photo_url && b.text.length <= 1024;
    method = usePhoto ? "sendPhoto" : "sendMessage";
    body = usePhoto ? { chat_id: chat, photo: b.photo_url, caption: b.text } : { chat_id: chat, text: b.text };
    if (markup) body.reply_markup = markup;
    if (b.photo_url && !usePhoto) await fetch(API + "sendPhoto", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chat_id: chat, photo: b.photo_url }) });
  }
  for (let i = 0; i < 3; i++) {
    const r = await (await fetch(API + method, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json();
    if (r.ok) return "ok";
    if (r.error_code === 429) { await sleep(((r.parameters?.retry_after ?? 1) + 1) * 1000); continue; }
    if (r.error_code === 403) return "blocked";
    // Если Telegram не принял цвет кнопки — отправляем те же кнопки без цвета
    if (r.error_code === 400 && body.reply_markup?.inline_keyboard && JSON.stringify(body.reply_markup).includes('"style"')) {
      body.reply_markup = { inline_keyboard: body.reply_markup.inline_keyboard.map((row: any[]) => row.map(({ style: _s, ...b }) => b)) };
      continue;
    }
    return "fail";
  }
  return "fail";
}

// Отчёт рассыльщику (тому, кто прислал сообщение боту): одно сообщение с ходом рассылки, которое обновляется, и итог в конце
const WHO: Record<string, string> = { all: "всем, кто зашёл в бота", registered: "зарегистрированным", unregistered: "тем, кто не оставил контакт", nochannel: "зарегистрированным, но не в канале", dec5: "тем, кто не смотрел уроки или не заходил на платформу 2 дня" };
const fmt = (n: number) => n.toLocaleString("ru-RU");
async function tgCall(method: string, body: unknown) {
  try { return await (await fetch(API + method, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json(); } catch { return { ok: false }; }
}
function audQuery(b: any, head = false) {
  const src = b.audience === "dec5" ? "aud_dec5" : "participants";  // aud_dec5 — представление: не смотрели уроки или не заходили 2 дня
  let q = head ? db.from(src).select("tg_id", { count: "exact", head: true }) : db.from(src).select("tg_id");
  q = q.eq("blocked", false);
  if (b.audience === "registered") q = q.not("registered_at", "is", null);
  if (b.audience === "unregistered") q = q.is("registered_at", null);
  if (b.audience === "nochannel") q = q.not("registered_at", "is", null).eq("in_channel", false);
  return q;
}
function progressText(b: any, sent: number, total: number) {
  const pct = total ? Math.min(100, Math.round((sent / total) * 100)) : 0;
  return `📬 Рассылка идёт (${WHO[b.audience] ?? "получателям"})\nДоставлено: ${fmt(sent)} из ${fmt(total)} — ${pct}%\nСообщение обновляется само.`;
}

Deno.serve(async () => {
  if (!TOKEN) return new Response("TELEGRAM_BOT_TOKEN is not set", { status: 500 });
  const { data: claimed } = await db.rpc("claim_broadcast");
  const b = claimed?.[0];
  if (!b) return Response.json({ sent: 0 });
  const { data: app } = await db.from("messages").select("text").eq("key", "app_url").maybeSingle();
  const appUrl = app?.text || "https://alinasolopovawork-sudo.github.io/zimniy-pohod/";
  let cursor = b.cursor_tg_id, count = b.sent_count, finished = false;
  const started = Date.now();
  let blockedN = b.blocked_count ?? 0, failN = b.fail_count ?? 0;
  // Сколько всего получателей — считаем один раз, в начале рассылки
  let total: number = b.total ?? 0;
  if (!b.total) {
    const { count: c } = await audQuery(b, true);
    total = Math.max(c ?? 0, b.sent_count ?? 0);
    await db.from("broadcasts").update({ total }).eq("id", b.id);
  }
  // Сообщение с ходом рассылки тому, кто её запустил
  const reportChat = b.copy_chat_id ?? null;
  let reportMsg: number | null = b.report_msg ?? null;
  if (reportChat && !reportMsg) {
    const r = await tgCall("sendMessage", { chat_id: reportChat, text: progressText(b, count, total) });
    if (r.ok) { reportMsg = r.result.message_id; await db.from("broadcasts").update({ report_msg: reportMsg }).eq("id", b.id); }
  }
  while (Date.now() - started < RUN_MS) {
    const { data: rows } = await audQuery(b).gt("tg_id", cursor).order("tg_id").limit(PAGE);
    if (!rows?.length) { finished = true; break; }
    let stopped = false;
    // Новая пачка уходит каждую секунду, не дожидаясь ответа Telegram на предыдущую; в конце страницы ждём все ответы
    const pending: Promise<void>[] = [], blockedIds: number[] = [];
    for (let i = 0; i < rows.length; i += RATE) {
      if (Date.now() - started >= RUN_MS) { stopped = true; break; }
      const t0 = Date.now();
      const part = rows.slice(i, i + RATE);
      pending.push(Promise.all(part.map((r) => send(r.tg_id, b, appUrl))).then((res) => {
        res.forEach((x, k) => { if (x === "ok") count++; else if (x === "blocked") { blockedN++; blockedIds.push(part[k].tg_id); } else failN++; });
      }));
      cursor = part[part.length - 1].tg_id;
      const dt = Date.now() - t0; if (dt < 1000) await sleep(1000 - dt);
    }
    await Promise.all(pending);
    if (blockedIds.length) await db.from("participants").update({ blocked: true }).in("tg_id", blockedIds);
    await db.from("broadcasts").update({ cursor_tg_id: cursor, sent_count: count, blocked_count: blockedN, fail_count: failN, locked_until: new Date(Date.now() + 180000).toISOString() }).eq("id", b.id);
    if (reportChat && reportMsg) await tgCall("editMessageText", { chat_id: reportChat, message_id: reportMsg, text: progressText(b, count, Math.max(total, count)) });
    if (stopped) break;
    if (rows.length < PAGE) { finished = true; break; }
  }
  await db.from("broadcasts").update({ cursor_tg_id: cursor, sent_count: count, blocked_count: blockedN, fail_count: failN, status: finished ? "done" : "sending", locked_until: null }).eq("id", b.id);
  if (finished && reportChat) {
    const t = Math.max(total, count), miss = Math.max(0, t - count);
    const lines = [`✅ Рассылка завершена (${WHO[b.audience] ?? "получателям"})`, `Доставлено: ${fmt(count)} из ${fmt(t)}`];
    if (miss) {
      lines.push(`Не дошло: ${fmt(miss)}`);
      if (blockedN) lines.push(`• заблокировали бота: ${fmt(blockedN)}`);
      if (failN) lines.push(`• Telegram не принял (например, запрет кружков и голосовых в настройках): ${fmt(failN)}`);
    }
    if (reportMsg) await tgCall("editMessageText", { chat_id: reportChat, message_id: reportMsg, text: progressText(b, count, t).split("\n").slice(0, 2).join("\n") + "\nГотово, итог ниже 👇" });
    await tgCall("sendMessage", { chat_id: reportChat, text: lines.join("\n"), ...(reportMsg ? { reply_to_message_id: reportMsg } : {}) });
  }
  return Response.json({ id: b.id, sent: count, finished });
});
