/**
 * Tự hẹn giờ bài chữ có phông nền trên Facebook bằng Graph API (text_format_preset_id), thay cho việc hẹn tay trong Chrome.
 * Nguồn: content/dailyposts*.json (bài "manual"). Bình luận vẫn do dailypost cron lo (tìm bài đã lên theo đúng câu chữ).
 * Chống trùng: mỗi (Page, ngày, số thứ tự) một khoá `tp:`; bài đã hẹn sẵn (tay) trên Facebook được nhận diện theo đúng câu chữ.
 * Phông nền: mỗi bài ghi "bg" (tên màu) hoặc tự xoay vòng. Mã phông lấy từ tài liệu Publer, chủ page kiểm tra bằng mắt.
 */
import { DAILY_POST_HOURS, TZ_OFFSET_MIN, ictParts, type ChannelId } from "./config";
import { dailyPostsFor, preloadGenerated } from "./dailyposts";
import { log } from "./log";
import * as meta from "./meta";
import { notify } from "./notify";
import { getStore } from "./store";

export const BG_PRESETS: Record<string, string> = {
  purple: "106018623298955",
  red: "204187940028597",
  black: "1881421442117417",
  blue: "217761075370932",
  orange: "901751159967576", // chuyển sắc cam đỏ
  dark: "122708641613922", // chuyển sắc xám đen
};
const ORDER = ["purple", "red", "orange", "dark", "blue", "black"];
/** Chỉ tự hẹn từ ngày này (28/12 chủ page đã chọn bỏ, tránh hẹn nửa chừng). */
export const TEXTPOSTS_FROM = "2026-12-29";
const MIN_LEAD_MS = 20 * 60000;
const same = (s: string) => s.normalize("NFC").replace(/\s+/g, " ").trim();
const tpKey = (ch: ChannelId, date: string, n: number) => `tp:${ch}:${date}:${n}`;

export const presetFor = (bg: string | undefined, dayIndex: number, n: number): string =>
  (bg && (BG_PRESETS[bg] ?? (/^\d{6,20}$/.test(bg) ? bg : ""))) || BG_PRESETS[ORDER[(dayIndex + n) % ORDER.length]];

const hourInstant = (date: string, hour: number) => {
  const [y, m, d] = date.split("-").map(Number);
  return Date.UTC(y, m - 1, d, hour) - TZ_OFFSET_MIN * 60000;
};

/** Hẹn các bài chữ còn thiếu của hôm nay và ngày mai cho cả hai Page. Không bao giờ ném lỗi. */
export async function scheduleTextPosts(now: Date = new Date()): Promise<string[]> {
  const out: string[] = [];
  const store = getStore();
  const settings = await store.get<{ autoEnabled: boolean }>("settings");
  if (!settings?.autoEnabled) return ["Bài chữ: chế độ tự động đang TẮT"];
  const today = ictParts(now);
  const tomorrow = ictParts(new Date(now.getTime() + 86400000));
  await preloadGenerated([today.date, tomorrow.date]);
  for (const ch of ["sk", "ktd"] as ChannelId[]) {
    const dates = [today, tomorrow].filter((d) => d.date >= TEXTPOSTS_FROM && dailyPostsFor(d.date, ch).length);
    if (!dates.length) continue;
    let scheduled: Awaited<ReturnType<typeof meta.listScheduled>> = [];
    try { scheduled = await meta.inChannel(ch, () => meta.listScheduled()); }
    catch (e) { out.push(`Bài chữ ${ch}: không đọc được danh sách đã hẹn (${(e as Error).message})`); continue; }
    for (const d of dates) {
      const list = dailyPostsFor(d.date, ch);
      for (let n = 1; n <= list.length; n++) {
        const p = list[n - 1];
        if (!p.manual) continue;
        const hour = DAILY_POST_HOURS[ch][n - 1];
        if (hour === undefined) continue;
        const when = hourInstant(d.date, hour);
        if (when - now.getTime() < MIN_LEAD_MS) continue;
        const key = tpKey(ch, d.date, n);
        if (await store.get(key)) continue;
        const have = scheduled.find((x) => same(x.message ?? "") === same(p.message));
        if (have) { await store.set(key, { id: have.id, at: now.toISOString(), source: "existing" }); out.push(`Bài chữ ${ch} ${d.date} #${n}: đã có sẵn trên lịch`); continue; }
        if (!(await store.setnx(`${key}:lock`, 1, 300))) continue;
        try {
          const id = await meta.inChannel(ch, () => meta.scheduleTextWithBackground(p.message, presetFor(p.bg, d.dayIndex, n), when));
          await store.set(key, { id, at: now.toISOString(), source: "api" });
          out.push(`Đã hẹn bài chữ ${ch} ${d.date} ${String(hour).padStart(2, "0")}:00 (${id})`);
          await log("info", "textposts", `Đã hẹn ${ch} ${d.date} #${n} (${id})`);
        } catch (e) {
          const msg = (e as Error).message;
          if (meta.isDefiniteRejection(e)) await store.del(`${key}:lock`);
          out.push(`Bài chữ ${ch} ${d.date} #${n} LỖI: ${msg}`);
          await log("error", "textposts", `${ch} ${d.date} #${n}: ${msg}`);
          await notify("error", "Không hẹn được bài chữ Facebook", `${ch} ${d.date} bài ${n}: ${msg}`, `tp-fail:${ch}:${d.date}:${n}`);
        }
      }
    }
  }
  return out.length ? out : ["Bài chữ: không có bài nào cần hẹn"];
}
