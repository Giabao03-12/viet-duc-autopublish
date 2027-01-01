import ktdFile from "../content/dailyposts-ktd.json";
import postsFile from "../content/dailyposts.json";
import { PRODUCTS } from "./catalog";
import { fold } from "./compliance";
import { BRAND, CHANNELS, env, ictParts, isMockMeta, type ChannelId } from "./config";
import { log } from "./log";
import * as meta from "./meta";
import { notify } from "./notify";
import { getStore } from "./store";

/**
 * Bài + 5-6 bình luận mỗi ngày (nội dung soạn trong ChatGPT): Sống Khỏe 6 bài, Khoẻ Trẻ Đẹp 3 bài. Mặc định chỉ đăng chữ; có "image" thì đăng kèm ảnh trong public/posts.
 * Cron gọi runDailyPost(n) vào giờ thứ n: đăng ngay bài, rồi Page tự bình luận từng ý dưới bài.
 * Chống đăng trùng: ghi trạng thái vào Redis TRƯỚC khi gọi Facebook; kết quả không rõ thì KHÔNG tự gửi lại.
 */
/**
 * manual: bài được hẹn giờ sẵn trên Facebook (phông nền của Facebook, chỉ đăng được bằng giao diện web).
 * Hệ thống KHÔNG đăng, chỉ tìm bài đã lên theo đúng câu chữ rồi bình luận.
 */
export interface DailyPost { image?: string; manual?: boolean; bg?: string; message: string; comments: string[] }
const FILES = { sk: postsFile, ktd: ktdFile } as unknown as Record<ChannelId, Record<string, DailyPost[]>>;

type Rec =
  | { state: "pending"; at: string }
  | { state: "unknown"; at: string; detail: string }
  | { state: "posted"; at: string; postId: string; done: number };

// Khoá của Sống Khỏe giữ nguyên dạng cũ để không đăng/bình luận lại những bài đã làm.
const recKey = (ch: ChannelId, date: string, n: number) => (ch === "sk" ? `dp:${date}:${n}` : `dp:${ch}:${date}:${n}`);
const PRODUCT_NAMES = () => PRODUCTS.flatMap((p) => [p.name, ...p.nameAliases]).concat(["Inulin Fuji", "Fuji FF"]).map(fold);

/** Bài chính gắn lời nhắc thông tin tham khảo; bình luận có nhắc tên sản phẩm phải kèm câu "không phải là thuốc". */
export function composeMessage(p: DailyPost): string { return `${p.message}\n\n${BRAND.educationFooter}`; }
export function composeComment(text: string): string {
  const f = fold(text);
  return PRODUCT_NAMES().some((n) => n && f.includes(n)) ? `${text}\n\n${BRAND.productDisclaimer}` : text;
}

/** Bài do bộ soạn tự động tạo (lưu trong Redis), nạp vào bộ nhớ trước khi dùng. File trong content/ luôn được ưu tiên. */
const GEN = new Map<string, DailyPost[]>();
export const genKey = (ch: ChannelId, date: string) => `gp:${ch}:${date}`;
export function dailyPostsFor(date: string, ch: ChannelId = "sk"): DailyPost[] { return FILES[ch][date] ?? GEN.get(genKey(ch, date)) ?? []; }
export async function preloadGenerated(dates: string[]): Promise<void> {
  const store = getStore();
  for (const ch of ["sk", "ktd"] as ChannelId[]) {
    for (const d of dates) {
      if (FILES[ch][d]) continue;
      const v = await store.get<DailyPost[]>(genKey(ch, d));
      if (v?.length) GEN.set(genKey(ch, d), v);
    }
  }
}
export function setGenerated(ch: ChannelId, date: string, posts: DailyPost[]) { GEN.set(genKey(ch, date), posts); }

async function postComments(ch: ChannelId, date: string, n: number, postId: string, p: DailyPost, from: number): Promise<number> {
  const store = getStore();
  let done = from;
  for (let i = from; i < p.comments.length; i++) {
    try {
      await meta.inChannel(ch, () => meta.commentOn(postId, composeComment(commentsOf(p)[i])));
      done = i + 1;
      await store.set(recKey(ch, date, n), { state: "posted", at: new Date().toISOString(), postId, done } satisfies Rec);
    } catch (e) {
      await log("error", "dailypost", `Bình luận ${i + 1}/${p.comments.length} của bài ${n} (${date}, ${CHANNELS[ch].name}) lỗi: ${(e as Error).message}`);
      await notify("error", "Bình luận dưới bài hằng ngày bị lỗi", `${CHANNELS[ch].name} – bài ${n} ngày ${date}: bình luận ${i + 1}/${p.comments.length} không đăng được (${(e as Error).message}). Hệ thống sẽ thử tiếp ở lượt sau.`, `dp-comment:${ch}:${date}:${n}`);
      break;
    }
  }
  return done;
}

/** Câu chữ của bài phông nền không kèm lời nhắc được, nên lời nhắc nằm ở bình luận cuối. */
function commentsOf(p: DailyPost): string[] {
  if (!p.manual) return p.comments;
  return p.comments.map((c, i) => (i === p.comments.length - 1 ? `${c}\n\n${BRAND.educationFooter}` : c));
}

const same = (s: string) => s.normalize("NFC").replace(/\s+/g, " ").trim();

/** Tìm bài hẹn giờ đã lên trang rồi ghi nhận để bình luận. Chưa thấy thì lượt sau tìm tiếp. */
async function adoptManual(ch: ChannelId, date: string, n: number, p: DailyPost): Promise<string | null> {
  const posts = await meta.inChannel(ch, () => meta.listPublished());
  const hit = posts.find((x) => same(x.message ?? "") === same(p.message) && ictParts(new Date(x.created_time)).date === date);
  if (!hit) return null;
  await getStore().set(recKey(ch, date, n), { state: "posted", at: new Date().toISOString(), postId: hit.id, done: 0 } satisfies Rec);
  await log("info", "dailypost", `Thấy bài ${n} ngày ${date} đã lên: ${hit.id}`);
  return hit.id;
}

/** Hoàn tất bình luận còn dở của các bài đã đăng trong ngày (nếu lượt trước bị lỗi). */
export async function resumeDailyComments(date: string, ch: ChannelId = "sk"): Promise<string[]> {
  const out: string[] = [];
  const store = getStore();
  await preloadGenerated([date]);
  const list = dailyPostsFor(date, ch);
  for (let n = 1; n <= list.length; n++) {
    let rec = await store.get<Rec>(recKey(ch, date, n));
    if (!rec && list[n - 1].manual && (await adoptManual(ch, date, n, list[n - 1]))) rec = await store.get<Rec>(recKey(ch, date, n));
    if (rec?.state === "posted" && rec.done < list[n - 1].comments.length) {
      const done = await postComments(ch, date, n, rec.postId, list[n - 1], rec.done);
      out.push(`${ch} bài ${n}: bình luận ${done}/${list[n - 1].comments.length}`);
    }
  }
  return out;
}

export async function runDailyPost(n: number, now: Date = new Date(), ch: ChannelId = "sk"): Promise<{ status: string; detail?: string }> {
  const date = ictParts(now).date;
  await preloadGenerated([date]);
  const p = dailyPostsFor(date, ch)[n - 1];
  if (!p) return { status: "no-content", detail: `Chưa có nội dung bài ${n} ngày ${date}` };
  const store = getStore();
  const settings = await store.get<{ autoEnabled: boolean }>("settings");
  if (!settings?.autoEnabled) return { status: "disabled", detail: "Chế độ tự động đang TẮT" };
  const key = recKey(ch, date, n);
  const old = await store.get<Rec>(key);
  if (old) {
    if (old.state === "posted" && old.done < p.comments.length) {
      const done = await postComments(ch, date, n, old.postId, p, old.done);
      return { status: "resumed", detail: `bình luận ${done}/${p.comments.length}` };
    }
    return { status: "already", detail: old.state };
  }

  if (p.manual) {
    if (!(await store.setnx(`${key}:lock`, 1, 120))) return { status: "busy" };
    const postId = await adoptManual(ch, date, n, p);
    if (!postId) return { status: "waiting", detail: `Chưa thấy bài ${n} trên trang` };
    const done = await postComments(ch, date, n, postId, p, 0);
    return { status: "posted", detail: `${postId}; bình luận ${done}/${p.comments.length}` };
  }

  let imageUrl = "";
  if (p.image) {
    const base = env("PUBLIC_BASE_URL").replace(/\/$/, "");
    if (!base) return { status: "failed", detail: "Thiếu PUBLIC_BASE_URL" };
    imageUrl = `${base}/posts/${p.image}`;
    if (!isMockMeta() && env("SKIP_IMAGE_CHECK") !== "1") {
      try {
        const r = await fetch(imageUrl, { cache: "no-store" });
        if (!r.ok || !(r.headers.get("content-type") ?? "").startsWith("image/")) throw new Error(`HTTP ${r.status}`);
      } catch (e) {
        await notify("error", "Ảnh bài đăng không truy cập được", `Bài ${n} ngày ${date}: ${imageUrl} (${(e as Error).message})`, `dp-img:${date}:${n}`);
        return { status: "failed", detail: `Ảnh không truy cập được: ${imageUrl}` };
      }
    }
  }
  if (!isMockMeta()) {
    const th = await meta.inChannel(ch, () => meta.tokenHealth());
    if (th.scopes.length && !th.scopes.includes("pages_manage_engagement")) {
      await notify("error", "Token Facebook thiếu quyền bình luận", `Token ${CHANNELS[ch].name} không có quyền pages_manage_engagement nên chưa đăng bài ngày ${date} (tránh đăng bài mà không bình luận được).`, "dp-scope");
      return { status: "failed", detail: "Token thiếu pages_manage_engagement" };
    }
  }

  if (!(await store.setnx(key, { state: "pending", at: now.toISOString() } satisfies Rec, 900))) return { status: "busy" };
  try {
    const res = await meta.inChannel(ch, () => imageUrl ? meta.publishPhotoNow({ imageUrl, message: composeMessage(p) }) : meta.publishTextNow(composeMessage(p)));
    await store.set(key, { state: "posted", at: new Date().toISOString(), postId: res.fbPostId, done: 0 } satisfies Rec);
    await log("info", "dailypost", `Đã đăng bài ${n} ngày ${date}: ${res.fbPostId}`);
    const done = await postComments(ch, date, n, res.fbPostId, p, 0);
    return { status: "posted", detail: `${res.fbPostId}; bình luận ${done}/${p.comments.length}` };
  } catch (e) {
    const msg = (e as Error).message;
    if (meta.isDefiniteRejection(e)) {
      await store.del(key);
      await log("error", "dailypost", `Facebook từ chối bài ${n} ngày ${date}: ${msg}`);
      await notify("error", "Facebook từ chối bài hằng ngày", `Bài ${n} ngày ${date}: ${msg}`, `dp-reject:${date}:${n}`);
      return { status: "failed", detail: msg };
    }
    await store.set(key, { state: "unknown", at: new Date().toISOString(), detail: msg } satisfies Rec);
    await log("error", "dailypost", `Không rõ kết quả đăng bài ${n} ngày ${date}: ${msg}`);
    await notify("error", "Kiểm tra Facebook: bài hằng ngày", `Bài ${n} ngày ${date}: không rõ Facebook đã đăng chưa (${msg}). Hệ thống KHÔNG tự gửi lại để tránh đăng trùng.`, `dp-unknown:${date}:${n}`);
    return { status: "unknown", detail: msg };
  }
}
