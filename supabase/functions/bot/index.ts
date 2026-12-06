// Бот «Зимний поход»: регистрация по контакту, кнопка мини-аппа после регистрации.
// Секрет TELEGRAM_BOT_TOKEN задаётся в Supabase → Edge Functions → Secrets. В коде токена нет.
import { createClient } from "npm:@supabase/supabase-js@2";

const TOKEN = Deno.env.get("TELEGRAM_BOT_TOKEN") ?? "";
const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const API = `https://api.telegram.org/bot${TOKEN}/`;

async function tg(method: string, body: unknown) {
  const r = await fetch(API + method, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return r.json();
}
async function hookSecret() {
  const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("hook:" + TOKEN));
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 48);
}
async function texts() {
  const { data } = await db.from("messages").select("key,text,photo_url");
  const m: Record<string, { text: string; photo_url: string | null }> = {};
  for (const r of data ?? []) m[r.key] = r;
  return m;
}
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
// С какого момента платформа открыта всем, кто зашёл в бота, даже без контакта (messages.open_all_from, время ISO).
// До этого момента мини-апп открывается только после «поделиться контактом».
const openAll = (m: Record<string, { text: string }>) => { const t = Date.parse(m.open_all_from?.text ?? ""); return !!t && Date.now() >= t; };
// Кнопка «поделиться контактом» в рассылке: Telegram показывает её внизу экрана, вместо клавиатуры, и только одну
const hasContact = (buttons: any[] | null | undefined) => JSON.stringify(buttons ?? []).includes('"request_contact"');
function markup(buttons: any[] | null | undefined) {
  if (!buttons?.length) return undefined;
  if (hasContact(buttons)) { const b = buttons.flat().find((x: any) => x.request_contact); return { keyboard: [[{ text: b.text, request_contact: true }]], resize_keyboard: true, one_time_keyboard: true }; }
  return { inline_keyboard: buttons };
}

async function openApp(chat: number, m: Awaited<ReturnType<typeof texts>>) {
  const label = m.app_button?.text || "платформа", url = m.app_url?.text;
  if (url) await tg("setChatMenuButton", { chat_id: chat, menu_button: { type: "web_app", text: label, web_app: { url } } });
  // 3) Билет. Кнопка канала — здесь, только если нет отдельного сообщения про канал (messages.channel_msg)
  const reg = m.registered?.text ?? "", chMsg = m.channel_msg?.text ?? "";
  const chBtn = m.channel_button?.text && m.channel_url?.text ? { inline_keyboard: [[{ text: m.channel_button.text, url: m.channel_url.text }]] } : undefined;
  const regBtn = chMsg ? undefined : chBtn;
  if (reg) {
    let ok = false;
    if (m.registered?.photo_url && reg.length <= 1024) ok = (await tg("sendPhoto", { chat_id: chat, photo: m.registered.photo_url, caption: reg, parse_mode: "HTML", reply_markup: regBtn })).ok;
    if (!ok) await tg("sendMessage", { chat_id: chat, text: reg, parse_mode: "HTML", reply_markup: regBtn, link_preview_options: { is_disabled: true } });
  }
  // 4) Платформа + кнопка мини-аппа
  const plat = m.platform?.text ?? "";
  if (plat && url) {
    const kb = { inline_keyboard: [[{ text: label, web_app: { url } }]] };
    let ok2 = false;
    if (m.platform?.photo_url && plat.length <= 1024) ok2 = (await tg("sendPhoto", { chat_id: chat, photo: m.platform.photo_url, caption: plat, parse_mode: "HTML", reply_markup: kb })).ok;
    if (!ok2) await tg("sendMessage", { chat_id: chat, text: plat, parse_mode: "HTML", reply_markup: kb });
  }
  // 5) Кружок Алины сразу после сообщения про платформу (file_id в messages.platform_circle)
  const circle = m.platform_circle?.text;
  if (circle) { const r = await tg("sendVideoNote", { chat_id: chat, video_note: circle }); if (!r.ok) console.error("circle", r); }
  // 6) Канал — последним, после кружка, чтобы его не пропустили из-за платформы
  if (chMsg) await tg("sendMessage", { chat_id: chat, text: chMsg, parse_mode: "HTML", reply_markup: chBtn, link_preview_options: { is_disabled: true } });
}

// Рассылки от рассыльщика (participants.broadcaster): любое сообщение — черновик,
// к нему можно добавить кнопки (ссылка / платформа / канал / аккаунт / скопировать текст),
// «Разослать всем» — копия сообщения (или альбома) с кнопками уходит всем зарегистрированным через очередь broadcasts.
const SEND = "✅ Разослать всем", CANCEL = "✖️ Отмена", ADDBTN = "➕ Добавить кнопку", CLEARBTN = "🗑 Убрать кнопки";
// Кому отправить: кнопка → аудитория (broadcast_drafts.audience → broadcasts.audience). Старая кнопка SEND — зарегистрированным.
// После выбора бот переспрашивает: «Отправить?» — можно подтвердить, добавить кнопку или выбрать других получателей.
const CONFIRM = "🚀 Да, отправить", REPICK = "↩️ Выбрать других получателей";
// Текст отдельным сообщением сразу после фото/видео/альбома (так можно дать длинный текст и кнопки к альбому)
const ADDTEXT = "📝 Добавить текст отдельным сообщением";
const WHO: Record<string, string> = { all: "всем, кто зашёл в бота", registered: "зарегистрированным", unregistered: "тем, кто зашёл, но не оставил контакт", nochannel: "зарегистрированным, но не вступившим в канал", dec5: "тем, кто не смотрел уроки или не заходил на платформу 2 дня" };
const AUD: Record<string, { aud: string; who: string }> = {
  // сегмент из представления aud_dec5: не нажимали «Смотреть урок» ИЛИ не заходили на платформу 2 дня (или ни разу)
  "📅 Рассылка 5 декабря": { aud: "dec5", who: "тем, кто не смотрел уроки или не заходил на платформу 2 дня" },
  "✅ Всем, кто зашёл в бота": { aud: "all", who: "всем, кто зашёл в бота" },
  "✅ Только зарегистрированным": { aud: "registered", who: "зарегистрированным" },
  "✅ Только без контакта": { aud: "unregistered", who: "тем, кто зашёл, но не оставил контакт" },
  "✅ Зарегистрированным, но не в канале": { aud: "nochannel", who: "зарегистрированным, но не вступившим в канал" },
  [SEND]: { aud: "registered", who: "зарегистрированным" },
};
const BTN_HELP = [
  "Пришли кнопку одной строкой: <b>Текст — куда ведёт</b>",
  "",
  "Куда может вести:",
  "• ссылка — <code>Смотреть урок — https://youtu.be/…</code>",
  "• платформа (мини-апп) — <code>Открыть платформу — платформа</code>",
  "• канал похода — <code>Зайти в канал — канал</code>",
  "• Telegram-аккаунт — <code>Написать Алине — @username</code>",
  "• скопировать текст — <code>Промокод — копировать: WINTER10</code>",
  "• поделиться контактом — <code>📱 Поделиться контактом — контакт</code>",
  "   (для тех, кто не оставил контакт: кнопка появится внизу экрана, после нажатия откроется платформа; с другими кнопками её не совместить)",
  "",
  "В текст кнопки можно добавить эмодзи: <code>🏔 Открыть платформу — платформа</code>",
  "Две кнопки в одном ряду — через «|»:",
  "<code>🎞 Урок — https://… | 🔥 Канал — канал</code>",
].join("\n");
function parseButton(part: string, m: Record<string, { text: string }>) {
  const t = part.trim();
  const mm = t.match(/^(.+?)\s+[—–-]\s+(.+)$/s);
  if (!mm) return null;
  const text = mm[1].trim().slice(0, 64), target = mm[2].trim();
  if (!text) return null;
  const b: Record<string, unknown> = { text };
  const low = target.toLowerCase();
  const app = m.app_url?.text, ch = m.channel_url?.text;
  if (/^(контакт|поделиться контактом|регистрация)$/.test(low)) b.request_contact = true;
  else if (/^(платформа|мини-?апп|мини апп|приложение)$/.test(low) && app) b.web_app = { url: app };
  else if (/^канал$/.test(low) && ch) b.url = ch;
  else if (/^копировать\s*:/.test(low)) { const v = target.replace(/^копировать\s*:\s*/i, "").slice(0, 256); if (!v) return null; b.copy_text = { text: v }; }
  else if (/^@[A-Za-z0-9_]{4,32}$/.test(target)) b.url = "https://t.me/" + target.slice(1);
  else if (/^https?:\/\/\S+$/i.test(target)) b.url = target;
  else if (/^t\.me\/\S+$/i.test(target)) b.url = "https://" + target;
  else return null;
  return b;
}
async function onBroadcaster(msg: any, chat: number, m: Record<string, { text: string }>) {
  const from = msg.from;
  const reply = (text: string, keyboard?: unknown, html = false) =>
    tg("sendMessage", { chat_id: chat, text, ...(html ? { parse_mode: "HTML" } : {}), reply_markup: keyboard ?? { remove_keyboard: true } });
  const audCount = async (aud: string) => {
    let q = db.from(aud === "dec5" ? "aud_dec5" : "participants").select("tg_id", { count: "exact", head: true }).eq("blocked", false);
    if (aud === "registered") q = q.not("registered_at", "is", null);
    if (aud === "unregistered") q = q.is("registered_at", null);
    if (aud === "nochannel") q = q.not("registered_at", "is", null).eq("in_channel", false);
    return (await q).count ?? 0;
  };
  const counts = async () => {
    const [a, r, u, nc, d5] = await Promise.all([audCount("all"), audCount("registered"), audCount("unregistered"), audCount("nochannel"), audCount("dec5")]);
    return `Кому отправить?\n• 📅 рассылка 5 декабря (не смотрели уроки или не заходили 2 дня) — ${d5}\n• всем, кто зашёл в бота — ${a}\n• только зарегистрированным — ${r}\n• только тем, кто не оставил контакт — ${u}\n• зарегистрированным, но не в канале — ${nc}`;
  };
  const SENDS = Object.keys(AUD).filter((k) => k !== SEND);
  const menu = (hasButtons: boolean, showText = !hasTail) => ({
    keyboard: [...SENDS.map((t) => [{ text: t }]), [{ text: ADDBTN }], ...(showText ? [[{ text: ADDTEXT }]] : []), hasButtons ? [{ text: CLEARBTN }, { text: CANCEL }] : [{ text: CANCEL }]],
    resize_keyboard: true,
  });
  const appWarn = (buttons: any[] | null | undefined) => JSON.stringify(buttons ?? []).includes('"web_app"') && !openAll(m)
    ? "\n\n⚠️ Кнопка «платформа» откроется только у зарегистрированных — тем, кто без контакта, лучше отправить без неё или с кнопкой «контакт»." : "";
  const contactWarn = (aud: string, buttons: any[] | null | undefined) => hasContact(buttons) && aud !== "unregistered"
    ? "\n\n⚠️ Кнопка «поделиться контактом» нужна только тем, кто не оставил контакт. Лучше выбрать «Только без контакта»." : "";
  const confirmMenu = (album: boolean, hasButtons = false, tail = hasTail) => ({
    keyboard: [[{ text: CONFIRM }], ...(album && !tail ? [] : [[{ text: ADDBTN }]]), ...(tail ? [] : [[{ text: ADDTEXT }]]), ...(hasButtons ? [[{ text: CLEARBTN }]] : []), [{ text: REPICK }], [{ text: CANCEL }]],
    resize_keyboard: true,
  });
  const askConfirm = async (aud: string, buttons: unknown[] | null | undefined, album: boolean, prefix = "", tail = hasTail) => {
    const n = await audCount(aud);
    const nb = (buttons as unknown[] | null | undefined)?.length ?? 0;
    const warn = (aud === "all" || aud === "unregistered" ? appWarn(buttons as any[]) : "") + contactWarn(aud, buttons as any[]);
    const tailNote = tail ? "\nТекст придёт отдельным сообщением сразу под фото/видео" + (nb ? ", кнопки — под текстом." : ".") : "";
    return reply(`${prefix}Отправить ${WHO[aud]} — ${n} чел.?\n${nb ? `Кнопок в рассылке: ${nb}.` : (album && !tail ? "Альбом уйдёт без кнопок. Чтобы добавить кнопки, сначала добавь текст отдельным сообщением." : "Кнопок нет — можно добавить.")}${tailNote}${warn}`, confirmMenu(album, nb > 0, tail));
  };
  const { data: d } = await db.from("broadcast_drafts").select("chat_id,message_id,message_ids,buttons,awaiting_button,audience,extra_message_id,long_text,long_entities,awaiting_text").eq("tg_id", from.id).maybeSingle();
  const isAlbum = (d?.message_ids?.length ?? 0) > 1;
  const hasTail = !!(d?.long_text || d?.extra_message_id);
  // Показать рассыльщику, как увидят участницы: фото/видео/альбом (без подписи, если она длинная), затем текст отдельным сообщением с кнопками
  const preview = async (buttons: unknown[], dd: any = d) => {
    if (!dd) return;
    await reply("Вот так это увидят участницы 👇");
    const tail = !!(dd.long_text || dd.extra_message_id), album = (dd.message_ids?.length ?? 0) > 1;
    const mk = buttons.length ? markup(buttons as any[]) : undefined;
    const strip = (m: any) => m?.inline_keyboard ? { inline_keyboard: m.inline_keyboard.map((row: any[]) => row.map(({ style: _s, ...b }: any) => b)) } : m;
    const send = async (method: string, body: any) => { let r = await tg(method, body); if (!r.ok && body.reply_markup) { console.error("preview", r.description); r = await tg(method, { ...body, reply_markup: strip(body.reply_markup) }); } return r; };
    if (album) await tg("copyMessages", { chat_id: chat, from_chat_id: dd.chat_id, message_ids: [...dd.message_ids].sort((x: number, y: number) => x - y), ...(dd.long_text ? { remove_caption: true } : {}) });
    else await send("copyMessage", { chat_id: chat, from_chat_id: dd.chat_id, message_id: dd.message_id, ...(dd.long_text ? { caption: "" } : {}), ...(!tail && mk ? { reply_markup: mk } : {}) });
    if (dd.long_text) await send("sendMessage", { chat_id: chat, text: dd.long_text, ...(dd.long_entities ? { entities: dd.long_entities } : {}), link_preview_options: { is_disabled: true }, ...(mk ? { reply_markup: mk } : {}) });
    else if (dd.extra_message_id) await send("copyMessage", { chat_id: chat, from_chat_id: dd.chat_id, message_id: dd.extra_message_id, ...(mk ? { reply_markup: mk } : {}) });
  };

  if (msg.text === CANCEL) {
    await db.from("broadcast_drafts").delete().eq("tg_id", from.id);
    await reply("Отменено, ничего не отправлено.");
    return;
  }
  if (typeof msg.text === "string" && AUD[msg.text]) {
    if (!d) { await reply("Черновика нет. Пришли сообщение, которое нужно разослать."); return; }
    const { aud, who } = AUD[msg.text];
    if (!(await audCount(aud))) { await reply(`Некому отправить: ${who} — 0 человек. Выбери других получателей.`, menu((d.buttons?.length ?? 0) > 0)); return; }
    await db.from("broadcast_drafts").update({ audience: aud, awaiting_button: false }).eq("tg_id", from.id);
    await askConfirm(aud, d.buttons, isAlbum);
    return;
  }
  if (msg.text === REPICK && d) {
    await db.from("broadcast_drafts").update({ audience: null, awaiting_button: false }).eq("tg_id", from.id);
    await reply(await counts(), menu((d.buttons?.length ?? 0) > 0));
    return;
  }
  if (msg.text === CONFIRM) {
    if (!d) { await reply("Черновика нет. Пришли сообщение, которое нужно разослать."); return; }
    if (!d.audience) { await reply("Сначала выбери, кому отправить.\n\n" + await counts(), menu((d.buttons?.length ?? 0) > 0)); return; }
    const aud = d.audience, who = WHO[aud];
    const count = await audCount(aud);
    if (!count) { await reply(`Некому отправить: ${who} — 0 человек. Выбери других получателей.`, menu((d.buttons?.length ?? 0) > 0)); return; }
    const { error } = await db.from("broadcasts").insert({
      send_at: new Date().toISOString(), text: "", audience: aud,
      copy_chat_id: d.chat_id, copy_message_id: d.message_id,
      copy_message_ids: isAlbum ? d.message_ids : null,
      buttons: (!isAlbum || hasTail) && (d.buttons?.length ?? 0) > 0 ? d.buttons : null,
      extra_message_id: d.extra_message_id ?? null, long_text: d.long_text ?? null, long_entities: d.long_entities ?? null,
      note: "из бота от " + (from.username ? "@" + from.username : from.id),
    });
    if (error) { console.error(error); await reply("Не получилось поставить рассылку. Попробуй ещё раз через минуту."); return; }
    await db.from("broadcast_drafts").delete().eq("tg_id", from.id);
    await reply(`Рассылка запущена: ${who} — ${count} чел. Отправка начнётся в течение минуты.`);
    return;
  }
  if (msg.text === ADDTEXT) {
    if (!d) { await reply("Сначала пришли фото, видео или альбом для рассылки, потом добавим к нему текст."); return; }
    await db.from("broadcast_drafts").update({ awaiting_text: true, awaiting_button: false }).eq("tg_id", from.id);
    await reply("Пришли текст одним сообщением (до 4096 знаков, можно с форматированием и ссылками). Он уйдёт участницам сразу после фото/видео, а кнопки встанут под ним.", { keyboard: [[{ text: CANCEL }]], resize_keyboard: true });
    return;
  }
  if (d?.awaiting_text && typeof msg.text === "string" && !msg.media_group_id) {
    const dd = { ...d, extra_message_id: msg.message_id, long_text: null, long_entities: null, awaiting_text: false };
    await db.from("broadcast_drafts").update({ extra_message_id: msg.message_id, long_text: null, long_entities: null, awaiting_text: false }).eq("tg_id", from.id);
    await preview(d.buttons ?? [], dd);
    if (d.audience) await askConfirm(d.audience, d.buttons, isAlbum, "Текст добавлен.\n\n", true);
    else await reply("Текст добавлен. Теперь можно добавить кнопки — они встанут под текстом.\n\n" + await counts(), menu((d.buttons?.length ?? 0) > 0, false));
    return;
  }
  if (msg.text === ADDBTN) {
    if (!d) { await reply("Сначала пришли сообщение для рассылки, потом добавим к нему кнопки."); return; }
    if (isAlbum && !hasTail) { await reply("К самому альбому Telegram не даёт прикрепить кнопки. Нажми «📝 Добавить текст отдельным сообщением» — текст уйдёт сразу под альбомом, а кнопки встанут под текстом.", d.audience ? confirmMenu(true) : menu(false)); return; }
    if ((d.buttons?.length ?? 0) >= 8) { await reply("Больше 8 рядов кнопок не получится.", d.audience ? confirmMenu(false, true) : menu(true)); return; }
    await db.from("broadcast_drafts").update({ awaiting_button: true }).eq("tg_id", from.id);
    await reply(BTN_HELP, { keyboard: [[{ text: CANCEL }]], resize_keyboard: true }, true);
    return;
  }
  if (msg.text === CLEARBTN && d) {
    await db.from("broadcast_drafts").update({ buttons: [], awaiting_button: false }).eq("tg_id", from.id);
    await preview([]);
    if (d.audience) await askConfirm(d.audience, [], isAlbum, "Кнопки убраны.\n\n");
    else await reply("Кнопки убраны.\n\n" + await counts(), menu(false));
    return;
  }
  if (d?.awaiting_button && typeof msg.text === "string") {
    const row = msg.text.split("|").map((x: string) => parseButton(x, m));
    if (!row.length || row.some((b: unknown) => !b) || row.length > 4) {
      await reply("Не поняла кнопку 🙈 Проверь формат — текст, пробел, тире, пробел, куда ведёт.\n\n" + BTN_HELP, { keyboard: [[{ text: CANCEL }]], resize_keyboard: true }, true);
      return;
    }
    const had = d.buttons ?? [], newContact = hasContact(row);
    if ((newContact && (row.length > 1 || had.length)) || (!newContact && hasContact(had))) {
      await db.from("broadcast_drafts").update({ awaiting_button: false }).eq("tg_id", from.id);
      const why = "Кнопку «поделиться контактом» Telegram показывает отдельно — внизу экрана, вместо клавиатуры. Её нельзя совместить с другими кнопками.\n\nЕсли нужны и ссылки, и контакт — нажми «🗑 Убрать кнопки» и оставь только контакт, а ссылки отправь отдельной рассылкой.";
      if (d.audience) await askConfirm(d.audience, had, false, why + "\n\n"); else await reply(why + "\n\n" + await counts(), menu(had.length > 0));
      return;
    }
    const buttons = [...had, row];
    await db.from("broadcast_drafts").update({ buttons, awaiting_button: false }).eq("tg_id", from.id);
    await preview(buttons);
    const r = d.audience
      ? await askConfirm(d.audience, buttons, false, "Кнопка добавлена. Можно добавить ещё.\n\n")
      : await reply("Кнопка добавлена. Можно добавить ещё.\n\n" + await counts() + appWarn(buttons), menu(true));
    if (!r.ok) console.error(r);
    return;
  }
  // Подпись длиннее 1024 знаков бот разослать как подпись не может (ограничение Telegram для ботов):
  // фото/видео уйдут без подписи, а сам текст — отдельным сообщением сразу следом (long_text)
  const longCap = typeof msg.caption === "string" && msg.caption.length > 1024;
  // Новое сообщение — новый черновик. Альбом приходит несколькими сообщениями с одним media_group_id — собираем их вместе
  const { data: first, error: de } = await db.rpc("draft_add", { p_tg: from.id, p_chat: chat, p_msg: msg.message_id, p_group: msg.media_group_id ?? null });
  if (de) { console.error(de); await reply("Не получилось сохранить черновик. Пришли ещё раз."); return; }
  if (longCap) await db.from("broadcast_drafts").update({ long_text: msg.caption, long_entities: msg.caption_entities ?? null, extra_message_id: null }).eq("tg_id", from.id);
  const capNote = longCap ? "\n\n✍️ Подпись длиннее 1024 знаков, а Telegram не даёт ботам рассылать такие подписи. Поэтому участницы получат фото/видео без подписи, а сразу под ним — этот текст отдельным сообщением. Кнопки встанут под текстом." : "";
  if (!first) { if (longCap) await reply(capNote.trim(), menu(false, false)); return; }
  await tg("sendMessage", {
    chat_id: chat, reply_to_message_id: msg.message_id,
    text: `${msg.media_group_id ? "Этот альбом" : "Это сообщение"} уйдёт ровно в таком виде.${capNote}\n\n${await counts()}\n\nМожно добавить кнопки${longCap ? "" : " или длинный текст отдельным сообщением (кнопка «📝 Добавить текст отдельным сообщением»)"}. Если нужно поправить — просто пришли новый вариант.`,
    reply_markup: menu(false, !longCap),
  });
}

// Канал похода: бот — админ канала. Узнаём id канала, когда бота добавляют или меняют ему права,
// и отмечаем у участниц, кто вступил в канал и кто вышел (participants.in_channel).
const IN = new Set(["member", "administrator", "creator", "restricted"]);
async function channelId(): Promise<number | null> {
  const { data } = await db.from("messages").select("text").eq("key", "channel_id").maybeSingle();
  const id = Number(data?.text); return Number.isSafeInteger(id) && id < 0 ? id : null;
}
async function checkMember(ch: number, userId: number) {
  const r = await tg("getChatMember", { chat_id: ch, user_id: userId });
  if (!r.ok) return;
  const inside = IN.has(r.result?.status) && r.result?.is_member !== false;
  await db.from("participants").update({ in_channel: inside }).eq("tg_id", userId);
}
async function syncChannel(ch: number) {
  // Разом проверяем всех зарегистрированных, у кого ещё нет отметки
  const { data: rows } = await db.from("participants").select("tg_id").not("registered_at", "is", null).is("in_channel", null).limit(3000);
  for (const r of rows ?? []) { await checkMember(ch, r.tg_id); await new Promise((ok) => setTimeout(ok, 40)); }
}

async function onUpdate(u: any) {
  const msg = u.message;
  if (u.my_chat_member && u.my_chat_member.chat?.type === "channel") {
    const st = u.my_chat_member.new_chat_member?.status;
    await db.from("messages").upsert({ key: "channel_seen", text: `${u.my_chat_member.chat.id} ${st} ${u.my_chat_member.chat.title ?? ""}`, note: "последнее событие от канала про права бота; бот записывает сам" });
    if (st === "administrator") {
      await db.from("messages").upsert({ key: "channel_id", text: String(u.my_chat_member.chat.id), note: "id канала похода; бот записывает сам" });
      await syncChannel(u.my_chat_member.chat.id);
    }
    return;
  }
  if (u.chat_member && u.chat_member.chat?.type === "channel") {
    const ch = await channelId();
    // Событие из канала, который не совпадает с записанным: запоминаем его id, чтобы команда могла поправить messages.channel_id
    if (ch && u.chat_member.chat.id !== ch) { await db.from("messages").upsert({ key: "channel_other", text: `${u.chat_member.chat.id} ${u.chat_member.chat.title ?? ""}`, note: "канал, из которого приходят вступления, но он не записан как канал похода; бот записывает сам" }); return; }
    const userId = u.chat_member.new_chat_member?.user?.id, st = u.chat_member.new_chat_member?.status;
    if (!userId) return;
    const inside = IN.has(st) && u.chat_member.new_chat_member?.is_member !== false;
    const now = new Date().toISOString();
    await db.from("participants").update(inside ? { in_channel: true, channel_joined_at: now } : { in_channel: false, channel_left_at: now }).eq("tg_id", userId);
    return;
  }
  if (u.my_chat_member) {
    const st = u.my_chat_member.new_chat_member?.status;
    await db.from("participants").update({ blocked: st === "kicked" }).eq("tg_id", u.my_chat_member.chat.id);
    return;
  }
  if (!msg || msg.chat?.type !== "private") return;
  const from = msg.from, chat = msg.chat.id;
  const m = await texts();
  // Платформа открыта всем: один раз ставим кнопку «платформа» в меню бота для всех чатов
  if (openAll(m) && m.app_url?.text && m.menu_all?.text !== m.open_all_from?.text) {
    const r = await tg("setChatMenuButton", { menu_button: { type: "web_app", text: m.app_button?.text || "платформа", web_app: { url: m.app_url.text } } });
    if (r.ok) await db.from("messages").upsert({ key: "menu_all", text: m.open_all_from!.text, note: "кнопка платформы в меню поставлена всем; бот записывает сам" });
  }

  if (msg.contact) {
    if (msg.contact.user_id !== from.id) return;
    const { data: p } = await db.from("participants").select("registered_at").eq("tg_id", from.id).maybeSingle();
    await db.from("participants").upsert({
      tg_id: from.id, first_name: from.first_name ?? null, last_name: from.last_name ?? null,
      username: from.username ?? null, phone: msg.contact.phone_number, blocked: false,
      registered_at: p?.registered_at ?? new Date().toISOString(),
    });
    await openApp(chat, m);
    const ch = await channelId();
    if (ch) await checkMember(ch, from.id);
    return;
  }

  // Новый кружок для приветственной цепочки: принимаем от того, чей id записан в messages.circle_capture (одноразово)
  if (msg.video_note && m.circle_capture?.text && m.circle_capture.text === String(from.id)) {
    await db.from("messages").upsert({ key: "platform_circle", text: msg.video_note.file_id, note: "кружок после сообщения про платформу; бот записывает сам" });
    await db.from("messages").delete().eq("key", "circle_capture");
    await tg("sendMessage", { chat_id: chat, text: "Кружок сохранён ✅ Теперь он приходит сразу после сообщения про платформу. Вот так выглядит конец цепочки после регистрации 👇" });
    await openApp(chat, await texts());
    return;
  }

  // /preview — команда для админов: показать конец цепочки после регистрации
  if (msg.text === "/preview") {
    const { data: a } = await db.from("participants").select("is_admin").eq("tg_id", from.id).maybeSingle();
    if (a?.is_admin) { await openApp(chat, m); return; }
  }

  if (!(typeof msg.text === "string" && msg.text.startsWith("/start"))) {
    const { data: me } = await db.from("participants").select("broadcaster").eq("tg_id", from.id).maybeSingle();
    if (me?.broadcaster) { await onBroadcaster(msg, chat, m); return; }
  }

  if (typeof msg.text === "string" && msg.text.startsWith("/start")) {
    await db.from("participants").upsert(
      { tg_id: from.id, first_name: from.first_name ?? null, last_name: from.last_name ?? null, username: from.username ?? null, blocked: false },
      { onConflict: "tg_id", ignoreDuplicates: true },
    );
    // Источник для аналитики: метка из ссылки t.me/бот?start=метка. Запоминается первая.
    const payload = msg.text.split(/\s+/)[1] ?? "";
    if (/^[A-Za-z0-9_-]{1,64}$/.test(payload)) await db.from("participants").update({ source: payload }).eq("tg_id", from.id).is("source", null);
    // Режим команды: пока не наступило время admin_until, все, кто нажал /start, отмечаются как админы
    const until = Date.parse(m.admin_until?.text ?? "");
    if (until && Date.now() < until) await db.from("participants").update({ is_admin: true }).eq("tg_id", from.id);
    const { data: p } = await db.from("participants").select("registered_at,is_admin").eq("tg_id", from.id).maybeSingle();
    if (p?.registered_at && !p?.is_admin) { await openApp(chat, m); return; }
    const keyboard = { keyboard: [[{ text: m.contact_button?.text || "поделиться контактом", request_contact: true }]], resize_keyboard: true, one_time_keyboard: true };
    // 1) Приветствие с картинкой
    const w = m.welcome?.text ?? "";
    let sent = false;
    if (m.welcome?.photo_url && w.length <= 1024) sent = (await tg("sendPhoto", { chat_id: chat, photo: m.welcome.photo_url, caption: w, parse_mode: "HTML" })).ok;
    if (!sent && w) await tg("sendMessage", { chat_id: chat, text: w, parse_mode: "HTML" });
    // 2) «Что нас ожидает на пути» — две картинки альбомом
    const photos = (m.path_photos?.text ?? "").split(/\s*,\s*/).filter(Boolean);
    if (photos.length > 1) await tg("sendMediaGroup", { chat_id: chat, media: photos.map((u) => ({ type: "photo", media: u })) });
    else if (photos.length === 1) await tg("sendPhoto", { chat_id: chat, photo: photos[0] });
    // 3) Текст с согласием (ссылка на политику) и кнопкой «поделиться контактом»
    const anchor = m.privacy?.text || "политикой конфиденциальности";
    let t = m.path?.text ?? "";
    if (m.privacy_url?.text && !t.includes("<a ")) t = t.replace(esc(anchor), `<a href="${esc(m.privacy_url.text)}">${esc(anchor)}</a>`);
    await tg("sendMessage", { chat_id: chat, text: t || "👇🏻", parse_mode: "HTML", reply_markup: keyboard, link_preview_options: { is_disabled: true } });
  }
}

// Проверка регистрации из мини-аппа: подпись initData от Telegram + наличие регистрации в таблице
const ORIGIN = "https://alinasolopovawork-sudo.github.io";
const cors = { "Access-Control-Allow-Origin": ORIGIN, "Access-Control-Allow-Methods": "POST, OPTIONS", "Access-Control-Allow-Headers": "content-type" };
async function hmac(key: Uint8Array, data: string) {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(data)));
}
async function checkInit(initData: string) {
  const p = new URLSearchParams(initData), hash = p.get("hash") ?? "";
  p.delete("hash");
  const dcs = [...p.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join("\n");
  const secret = await hmac(new TextEncoder().encode("WebAppData"), TOKEN);
  const sig = [...await hmac(secret, dcs)].map((b) => b.toString(16).padStart(2, "0")).join("");
  if (!hash || sig !== hash) return { ok: false, registered: false };
  const user = JSON.parse(p.get("user") ?? "{}");
  const [{ data }, { data: oa }] = await Promise.all([
    db.from("participants").select("registered_at,is_admin").eq("tg_id", user.id).maybeSingle(),
    db.from("messages").select("text").eq("key", "open_all_from").maybeSingle(),
  ]);
  const t = Date.parse(oa?.text ?? "");
  return { ok: true, registered: !!data?.registered_at, admin: !!data?.is_admin, open: !!t && Date.now() >= t };
}

Deno.serve(async (req) => {
  if (!TOKEN) return new Response("TELEGRAM_BOT_TOKEN is not set", { status: 500 });
  const url = new URL(req.url);
  const secret = await hookSecret();
  if (req.method === "OPTIONS") return new Response(null, { headers: cors });
  if (req.method === "POST" && url.searchParams.has("check")) {
    try { const b = await req.json(); return Response.json(await checkInit(String(b.initData ?? "")), { headers: cors }); }
    catch { return Response.json({ ok: false, registered: false }, { headers: cors }); }
  }
  if (req.method === "GET" && url.searchParams.has("diag")) {
    const names = Object.keys(Deno.env.toObject()).filter((k) => k.startsWith("SUPABASE"));
    const r = await db.from("messages").select("key").limit(3);
    return Response.json({ env: names, rows: r.data?.length ?? null, error: r.error?.message ?? null });
  }
  if (req.method === "GET" && url.searchParams.has("syncchannel")) {
    const ch = await channelId();
    if (!ch) return Response.json({ ok: false, error: "канал ещё не известен" });
    await syncChannel(ch);
    return Response.json({ ok: true });
  }
  if (req.method === "GET" && url.searchParams.has("setup")) {
    const self = `${Deno.env.get("SUPABASE_URL")}/functions/v1/bot`;
    const a = await tg("setWebhook", { url: self, secret_token: secret, allowed_updates: ["message", "my_chat_member", "chat_member"], drop_pending_updates: true });
    const b = await tg("setChatMenuButton", { menu_button: { type: "commands" } });
    const me = await tg("getMe", {});
    return Response.json({ webhook: a.ok, menu_default_commands: b.ok, bot: me.result?.username ?? null });
  }
  if (req.method === "POST" && req.headers.get("x-telegram-bot-api-secret-token") === secret) {
    try { await onUpdate(await req.json()); } catch (e) { console.error(e); }
    return new Response("ok");
  }
  return new Response("not found", { status: 404 });
});
