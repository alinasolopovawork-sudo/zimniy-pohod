// Проверка канала похода: кто из зарегистрированных сейчас в канале.
// GET ?diag — состояние вебхука и канала; GET ?resync&from=<tg_id>[&who=unreg] — перепроверить участниц (или тех, кто без контакта) порцией (до 1000 за вызов — больше база за раз не отдаёт).
// Токен бота — секрет TELEGRAM_BOT_TOKEN в Supabase, в коде его нет. Меняет только participants.in_channel.
import { createClient } from "npm:@supabase/supabase-js@2";

const TOKEN = Deno.env.get("TELEGRAM_BOT_TOKEN") ?? "";
const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const tg = async (method: string, body: unknown) => {
  try { return await (await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json(); }
  catch { return { ok: false }; }
};
const IN = new Set(["member", "administrator", "creator", "restricted"]);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function channelId(): Promise<number | null> {
  const { data } = await db.from("messages").select("text").eq("key", "channel_id").maybeSingle();
  const id = Number(data?.text); return Number.isSafeInteger(id) && id < 0 ? id : null;
}

Deno.serve(async (req) => {
  if (!TOKEN) return new Response("no token", { status: 500 });
  const url = new URL(req.url);
  const ch = await channelId();
  if (url.searchParams.has("diag")) {
    const wh = await tg("getWebhookInfo", {});
    const me = await tg("getMe", {});
    const chat = ch ? await tg("getChat", { chat_id: ch }) : null;
    const cnt = ch ? await tg("getChatMemberCount", { chat_id: ch }) : null;
    const bot = ch && me.ok ? await tg("getChatMember", { chat_id: ch, user_id: me.result.id }) : null;
    const w = wh.result ?? {};
    return Response.json({
      webhook: { allowed_updates: w.allowed_updates ?? null, pending: w.pending_update_count, last_error: w.last_error_message ?? null, last_error_at: w.last_error_date ?? null },
      channel: { id: ch, title: chat?.result?.title ?? null, username: chat?.result?.username ?? null, members: cnt?.result ?? null },
      bot_in_channel: { status: bot?.result?.status ?? null, can_manage: bot?.result?.can_manage_chat ?? null, error: bot?.ok ? null : bot?.description ?? null },
    });
  }
  if (url.searchParams.has("resync")) {
    if (!ch) return Response.json({ ok: false, error: "канал неизвестен" });
    const from = Number(url.searchParams.get("from") ?? "0") || 0;
    // who=unreg — проверить тех, кто зашёл в бота, но не оставил контакт; по умолчанию — зарегистрированных
    let q = db.from("participants").select("tg_id,in_channel");
    q = url.searchParams.get("who") === "unreg" ? q.is("registered_at", null) : q.not("registered_at", "is", null);
    const { data: rows } = await q.gt("tg_id", from).order("tg_id").limit(1000);
    let n = 0, inside = 0, changed = 0, errors = 0, last = from;
    const started = Date.now();
    const list = rows ?? [];
    for (let i = 0; i < list.length; i += 20) {
      if (Date.now() - started > 110000) break;
      const part = list.slice(i, i + 20);
      const res = await Promise.all(part.map((r) => tg("getChatMember", { chat_id: ch, user_id: r.tg_id })));
      const yes: number[] = [], no: number[] = [];
      res.forEach((x, k) => {
        const r = part[k];
        if (!x.ok) { errors++; return; }
        const v = IN.has(x.result?.status) && x.result?.is_member !== false;
        if (v) inside++;
        if (r.in_channel !== v) { changed++; (v ? yes : no).push(r.tg_id); }
      });
      if (yes.length) await db.from("participants").update({ in_channel: true }).in("tg_id", yes);
      if (no.length) await db.from("participants").update({ in_channel: false }).in("tg_id", no);
      n += part.length; last = part[part.length - 1].tg_id;
      await sleep(700);
    }
    const done = n >= list.length && list.length < 1000;
    return Response.json({ ok: true, checked: n, inside, changed, errors, next_from: done ? null : last });
  }
  return new Response("not found", { status: 404 });
});
