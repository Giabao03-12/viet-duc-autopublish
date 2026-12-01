import { channelConfigured, env, isMockLLM, isMockMeta } from "./config";
import { approvedClaims, portraitConfirmed } from "./catalog";
import * as meta from "./meta";
import { getStore } from "./store";
import { getSettings, saveSettings } from "./pipeline";
import { bufferConfigured, listChannels } from "./buffer";

export interface Check { id: string; label: string; ok: boolean; detail: string; blocking: boolean }

export async function runPreflight(): Promise<{ ok: boolean; checks: Check[] }> {
  const checks: Check[] = [];
  const add = (id: string, label: string, ok: boolean, detail: string, blocking = true) => checks.push({ id, label, ok, detail, blocking });

  try {
    const s = getStore();
    await s.set("preflight:ping", Date.now());
    add("store", "Cơ sở dữ liệu", s.kind === "redis", `Đang dùng: ${s.kind}${s.kind !== "redis" ? " (chỉ để chạy thử – chạy thật trên Vercel phải là Redis)" : ""}`);
  } catch (e) { add("store", "Cơ sở dữ liệu", false, (e as Error).message); }

  const hasKey = !!env("ANTHROPIC_API_KEY");
  add("claude", "Claude API", hasKey && !isMockLLM(), isMockLLM() ? "ĐANG DÙNG BẢN GIẢ LẬP (MOCK_LLM=1) – không dùng để kích hoạt thật" : hasKey ? "Có ANTHROPIC_API_KEY" : "Thiếu ANTHROPIC_API_KEY");

  const mock = isMockMeta();
  try {
    const page = await meta.getPage();
    add("page", "Kết nối Fanpage Khoẻ Trẻ Đẹp (Graph API)", !mock, mock ? "ĐANG GIẢ LẬP (MOCK_META=1)" : `Đọc được Page: ${page.name} (ID ${page.id})`);
  } catch (e) { add("page", "Kết nối Fanpage Khoẻ Trẻ Đẹp (Graph API)", false, (e as Error).message); }

  try {
    const t = await meta.tokenHealth();
    const missing = t.scopes.length ? ["pages_manage_posts"].filter((n) => !t.scopes.includes(n)) : [];
    const detail = mock ? "giả lập" : !t.valid ? `Không hợp lệ: ${t.note ?? ""}` : missing.length ? `Thiếu quyền: ${missing.join(", ")}` : `Hợp lệ (${t.neverExpires ? "không hết hạn" : t.daysLeft === null ? "không rõ hạn" : t.daysLeft + " ngày còn lại"})`;
    add("token", "Token Facebook", t.valid && !missing.length && !mock, detail);
  } catch (e) { add("token", "Token Facebook", false, (e as Error).message); }

  {
    const m = await meta.checkTokenMatchesPage();
    add("token-match", "Token đúng của Page Khoẻ Trẻ Đẹp", m.ok, m.detail);
  }

  // Page thứ hai (Sống Khỏe) – không chặn kích hoạt; chưa cấu hình thì khung 07:00/19:00 tự bỏ qua
  if (channelConfigured("sk")) {
    try {
      const pg = await meta.inChannel("sk", () => meta.getPage());
      const t = await meta.inChannel("sk", () => meta.tokenHealth());
      const m = await meta.inChannel("sk", () => meta.checkTokenMatchesPage());
      add("page-sk", "Page Sống Khỏe (07:00 & 19:00)", t.valid && m.ok && !isMockMeta(), `Đọc được Page: ${pg.name} (ID ${pg.id}); ${m.detail}`, false);
    } catch (e) { add("page-sk", "Page Sống Khỏe (07:00 & 19:00)", false, (e as Error).message, false); }
  } else add("page-sk", "Page Sống Khỏe (07:00 & 19:00)", false, "Chưa cấu hình META_PAGE_ID_SK / META_PAGE_ACCESS_TOKEN_SK – khung 07:00/19:00 đang tạm bỏ qua", false);

  add("baseurl", "PUBLIC_BASE_URL (https)", /^https:\/\//.test(env("PUBLIC_BASE_URL")), env("PUBLIC_BASE_URL") || "Thiếu – Facebook cần URL https công khai để tải ảnh");
  add("cron", "CRON_SECRET", env("CRON_SECRET").length >= 16, env("CRON_SECRET").length >= 16 ? "Đã đặt" : "Cần chuỗi ngẫu nhiên ≥ 16 ký tự");
  add("admin", "ADMIN_PASSWORD / SESSION_SECRET", env("ADMIN_PASSWORD").length >= 10 && env("SESSION_SECRET").length >= 16, "Mật khẩu ≥ 10 ký tự, secret ≥ 16 ký tự");
  const hasNotify = !!(env("NOTIFY_WEBHOOK_URL") || (env("TELEGRAM_BOT_TOKEN") && env("TELEGRAM_CHAT_ID")));
  add("notify", "Kênh thông báo", hasNotify, hasNotify ? "Đã cấu hình" : "Chưa có webhook/Telegram – sẽ không nhận được cảnh báo");
  const claims = approvedClaims();
  add("claims", "Claim đã duyệt (APPROVED_CLAIMS)", claims.length > 0, claims.length ? claims.map((c) => c.id).join(", ") : "Chưa duyệt claim nào – bài 18:00 chỉ dùng chủ đề không nêu công dụng", false);
  add("portrait", "Ảnh chân dung đã xác nhận", portraitConfirmed(), portraitConfirmed() ? "Dùng ảnh chân dung Việt Đức đã xác nhận (viet-duc-confirmed.jpg)" : "Đang tắt (PORTRAIT_CONFIRMED=0) – bài giáo dục không có ảnh người", false);

  if (bufferConfigured()) {
    try {
      const b = await listChannels();
      add("buffer", "Buffer (YouTube + TikTok)", !b.problems.length, [...b.channels.map((c) => `${c.service}: ${c.name}`), ...b.problems].join("; "), false);
    } catch (e) { add("buffer", "Buffer (YouTube + TikTok)", false, (e as Error).message, false); }
  } else add("buffer", "Buffer (YouTube + TikTok)", false, "Chưa có BUFFER_API_KEY – video chỉ đăng Facebook", false);

  const ok = checks.filter((c) => c.blocking).every((c) => c.ok);
  const st = await getSettings();
  st.preflightOkAt = ok ? new Date().toISOString() : undefined;
  await saveSettings(st);
  return { ok, checks };
}
