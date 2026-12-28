import type { SlotId, SlotKind } from "./types";

export const TZ = "Asia/Ho_Chi_Minh"; // UTC+7, không có giờ mùa hè
export const TZ_OFFSET_MIN = 7 * 60;

/** Mỗi kênh = 1 Fanpage, có Page ID + token riêng (biến môi trường). */
export type ChannelId = "ktd" | "sk";
export const CHANNELS: Record<ChannelId, { name: string; pageIdEnv: string; tokenEnv: string; productOffset: number }> = {
  ktd: { name: "Việt Đức - Khoẻ Trẻ Đẹp", pageIdEnv: "META_PAGE_ID", tokenEnv: "META_PAGE_ACCESS_TOKEN", productOffset: 0 },
  // productOffset 1: cùng ngày, Page Sống Khỏe nói về sản phẩm KHÁC với Page Khoẻ Trẻ Đẹp
  sk: { name: "Việt Đức - Sống Khỏe", pageIdEnv: "META_PAGE_ID_SK", tokenEnv: "META_PAGE_ACCESS_TOKEN_SK", productOffset: 1 },
};
export const channelConfigured = (ch: ChannelId) => !!(env(CHANNELS[ch].pageIdEnv) && env(CHANNELS[ch].tokenEnv));

export const SLOTS: Record<SlotId, { hour: number; minute: number; kind: SlotKind; label: string; channel: ChannelId }> = {
  "0600": { hour: 6, minute: 0, kind: "education", channel: "ktd", label: "06:00 Khoẻ Trẻ Đẹp – Giáo dục sức khỏe" },
  "1800": { hour: 18, minute: 0, kind: "product", channel: "ktd", label: "18:00 Khoẻ Trẻ Đẹp – Kiến thức sản phẩm / giải đáp" },
  // Page Sống Khỏe: cả 2 bài ảnh là bài bán hàng có lời kêu gọi hành động (nhắn tin Page để được tư vấn)
  "0700": { hour: 7, minute: 0, kind: "product", channel: "sk", label: "07:00 Sống Khỏe – Bài bán hàng / kêu gọi hành động" },
  "1900": { hour: 19, minute: 0, kind: "product", channel: "sk", label: "19:00 Sống Khỏe – Bài bán hàng / kêu gọi hành động" },
  // Video đã dựng (hàng chờ content/videos.json, theo thứ tự tải lên Drive) – Page Sống Khỏe
  // 6 khung/ngày theo thói quen xem của người trung niên – cao tuổi ở Việt Nam: trước giờ làm, nghỉ trưa, chiều tan ca, tối sau bữa cơm.
  "0615": { hour: 6, minute: 15, kind: "video", channel: "sk", label: "06:15 Sống Khỏe – Video" },
  "0915": { hour: 9, minute: 15, kind: "video", channel: "sk", label: "09:15 Sống Khỏe – Video" },
  "1130": { hour: 11, minute: 30, kind: "video", channel: "sk", label: "11:30 Sống Khỏe – Video" },
  "1730": { hour: 17, minute: 30, kind: "video", channel: "sk", label: "17:30 Sống Khỏe – Video" },
  "1930": { hour: 19, minute: 30, kind: "video", channel: "sk", label: "19:30 Sống Khỏe – Video" },
  "2115": { hour: 21, minute: 15, kind: "video", channel: "sk", label: "21:15 Sống Khỏe – Video" },
};
/** Khung TẠM DỪNG theo yêu cầu chủ page (03/12/2026): Sống Khỏe không lên lịch bài ảnh nữa, chỉ đăng video. Bỏ khỏi danh sách để bật lại. */
/** 20/12/2026: Khoẻ Trẻ Đẹp bỏ 2 bài AI kèm ảnh (06:00, 18:00), thay bằng 3 bài chữ phông nền (DAILY_POST_HOURS.ktd). */
export const PAUSED_SLOTS: SlotId[] = ["0600", "1800", "0700", "1900"];
export const ALL_SLOTS = (Object.keys(SLOTS) as SlotId[]).filter((s) => !PAUSED_SLOTS.includes(s));

/** YouTube có hàng chờ RIÊNG (chủ page 04/12/2026): video cũ nhất còn trong Drive chưa lên YouTube, không phụ thuộc Facebook/TikTok. */
export const YT_QUEUE_FROM = "2026-11-30T13:14:00Z"; // từ video 52; các video cũ hơn không còn trong Drive
/** Đã có trên kênh YouTube trước khi tách hàng chờ (đối chiếu kênh công khai 04/12/2026) – không đăng lại. */
/** Tạm gác khỏi YouTube (lỗi "vượt giới hạn" nhiều lần liên tiếp) để thử xem lỗi do video hay do kênh. Bỏ khỏi danh sách này thì được đăng lại. */
/** Buffer gói miễn phí chỉ cho 1 video YouTube/ngày (LimitReachedError mỗi ngày) -> từ 27/12/2026 YouTube đăng 2 video/ngày bằng Zapier (tác vụ 11:30 và 19:30), Buffer chỉ lo TikTok. */
export const ytViaBuffer = (): boolean => process.env.YT_VIA_BUFFER === "1"; // mặc định TẮT; chỉ bật khi nâng gói Buffer
export const YT_HOLD = ["viet-duc-suc-khoe-76"];
export const YT_ALREADY_POSTED = ["54", "55", "59", "63", "66", "68", "76", "81", "86", "88", "89", "90", "91", "92", "93", "94", "95", "96", "97", "100"].map((n) => `viet-duc-suc-khoe-${n}`);

/** Video đã đăng Facebook từ trước khi nối Buffer nên chưa lên TikTok – đăng bù (chủ page đồng ý 07/12/2026). Mỗi video một giờ VN (HH:MM), tránh khung của video khác. */
export const TIKTOK_BACKFILL: { id: string; at: string }[] = [
  { id: "viet-duc-suc-khoe-82", at: "13:00" },
  { id: "viet-duc-suc-khoe-86", at: "15:00" },
];

/** Bài chữ + bình luận mỗi ngày: Sống Khỏe 6 bài (18/12/2026), Khoẻ Trẻ Đẹp 3 bài (20/12/2026). Giờ VN; cron Vercel Hobby có thể lệch trong vòng 1 giờ. */
/** Video của Sống Khỏe đăng lại lên Khoẻ Trẻ Đẹp, trễ hơn 10 phút (chủ page 20/12/2026) → 6 video/ngày mỗi Page. */
export const KTD_VIDEO_DELAY_MIN = 10;

/** Video cũ còn trong Drive, đã đăng Sống Khỏe nhưng chưa có trên Khoẻ Trẻ Đẹp: hẹn đăng bù (chủ page 23/12/2026). Giờ VN, tránh khung video và bài chữ. */
export const KTD_BACKFILL_FROM = 82;
export const KTD_BACKFILL_TO = 104;
export const KTD_BACKFILL_HOURS = [8, 14, 20];
export const KTD_BACKFILL_PER_RUN = 3;

export const DAILY_POST_HOURS: Record<ChannelId, number[]> = { sk: [6, 9, 12, 15, 18, 21], ktd: [6, 12, 18] };

export const BRAND = {
  name: "Việt Đức – Sống Khỏe",
  handle: "VIỆT ĐỨC • SỐNG KHỎE",
  educationFooter: "Thông tin mang tính tham khảo, không thay thế tư vấn y khoa.",
  // Câu bắt buộc với quảng cáo thực phẩm bảo vệ sức khỏe
  productDisclaimer: "Thực phẩm này không phải là thuốc, không có tác dụng thay thế thuốc chữa bệnh.",
};

// Facebook yêu cầu hẹn giờ cách hiện tại ≥ 10 phút. Dưới ngưỡng này -> bỏ lượt, KHÔNG đăng bù.
export const MIN_LEAD_MIN = 15;
export const MAX_REVISIONS = 3;

export const env = (k: string) => (process.env[k] ?? "").trim();
export const isMockLLM = () => env("MOCK_LLM") === "1";
export const isMockMeta = () => env("MOCK_META") === "1";

/** Ngày + giờ theo múi giờ Việt Nam từ một mốc thời gian. */
export function ictParts(d: Date) {
  const shifted = new Date(d.getTime() + TZ_OFFSET_MIN * 60000);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const day = String(shifted.getUTCDate()).padStart(2, "0");
  return {
    date: `${y}-${m}-${day}`,
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
    dayIndex: Math.floor(shifted.getTime() / 86400000), // số ngày kể từ 1970 (giờ VN)
  };
}

/** Mốc UTC của khung giờ `slot` trong ngày VN `date` (YYYY-MM-DD). */
export function slotInstant(date: string, slot: SlotId): Date {
  const [y, m, d] = date.split("-").map(Number);
  const { hour, minute } = SLOTS[slot];
  return new Date(Date.UTC(y, m - 1, d, hour, minute) - TZ_OFFSET_MIN * 60000);
}

/** Lần xuất hiện kế tiếp của khung giờ (kể từ `now`). */
export function nextSlotInstant(now: Date, slot: SlotId): { date: string; at: Date } {
  const today = ictParts(now).date;
  const at = slotInstant(today, slot);
  if (at.getTime() <= now.getTime()) {
    const tomorrow = ictParts(new Date(now.getTime() + 86400000)).date;
    return { date: tomorrow, at: slotInstant(tomorrow, slot) };
  }
  return { date: today, at };
}

/** Tìm đúng chuỗi token Telegram (số:chữ) trong giá trị đã dán, bỏ mọi ký tự thừa. */
export function telegramToken(): string {
  const m = env("TELEGRAM_BOT_TOKEN").match(/\d{6,}:[A-Za-z0-9_-]{35}/);
  return m ? m[0] : "";
}
/** Chat ID: chỉ lấy phần số (có thể có dấu trừ). */
export function telegramChat(): string {
  const m = env("TELEGRAM_CHAT_ID").match(/-?\d{5,}/);
  return m ? m[0] : "";
}
