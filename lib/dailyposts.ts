import postsFile from "../content/dailyposts.json";
import { PRODUCTS } from "./catalog";
import { fold } from "./compliance";
import { BRAND, env, ictParts, isMockMeta } from "./config";
import { log } from "./log";
import * as meta from "./meta";
import { notify } from "./notify";
import { getStore } from "./store";

/**
 * 6 bài + 5-6 bình luận mỗi ngày cho Sống Khỏe (nội dung soạn trong ChatGPT). Mặc định chỉ đăng chữ; có "image" thì đăng kèm ảnh trong public/posts.
 * Cron gọi runDailyPost(n) vào giờ thứ n: đăng ngay bài, rồi Page tự bình luận từng ý dưới bài.
 * Chống đăng trùng: ghi trạng thái vào Redis TRƯỚC khi gọi Facebook; kết quả không rõ thì KHÔNG tự gửi lại.
 */
/** card: ảnh phông nền đã in sẵn câu mở đầu (scripts/make-cards.py) nên chú thích không lặp lại câu đó. */
export interface DailyPost { image?: string; card?: boolean; message: string; comments: string[] }
const FILE = postsFile as unknown as Record<string, DailyPost[]>;

type Rec =
  | { state: "pending"; at: string }
  | { state: "unknown"; at: string; detail: string }
  | { state: "posted"; at: string; postId: string; done: number };

const recKey = (date: string, n: number) => `dp:${date}:${n}`;
const PRODUCT_NAMES = () => PRODUCTS.flatMap((p) => [p.name, ...p.nameAliases]).concat(["Inulin Fuji", "Fuji FF"]).map(fold);

/** Bài chính gắn lời nhắc thông tin tham khảo; bình luận có nhắc tên sản phẩm phải kèm câu "không phải là thuốc". */
export function composeMessage(p: DailyPost): string { return p.card && p.image ? BRAND.educationFooter : `${p.message}\n\n${BRAND.educationFooter}`; }
export function composeComment(text: string): string {
  const f = fold(text);
  return PRODUCT_NAMES().some((n) => n && f.includes(n)) ? `${text}\n\n${BRAND.productDisclaimer}` : text;
}

export function dailyPostsFor(date: string): DailyPost[] { return FILE[date] ?? []; }

async function postComments(date: string, n: number, postId: string, p: DailyPost, from: number): Promise<number> {
  const store = getStore();
  let done = from;
  for (let i = from; i < p.comments.length; i++) {
    try {
      await meta.inChannel("sk", () => meta.commentOn(postId, composeComment(p.comments[i])));
      done = i + 1;
      await store.set(recKey(date, n), { state: "posted", at: new Date().toISOString(), postId, done } satisfies Rec);
    } catch (e) {
      await log("error", "dailypost", `Bình luận ${i + 1}/${p.comments.length} của bài ${n} (${date}) lỗi: ${(e as Error).message}`);
      await notify("error", "Bình luận dưới bài hằng ngày bị lỗi", `Bài ${n} ngày ${date}: bình luận ${i + 1}/${p.comments.length} không đăng được (${(e as Error).message}). Hệ thống sẽ thử tiếp ở lượt sau.`, `dp-comment:${date}:${n}`);
      break;
    }
  }
  return done;
}

/** Hoàn tất bình luận còn dở của các bài đã đăng trong ngày (nếu lượt trước bị lỗi). */
export async function resumeDailyComments(date: string): Promise<string[]> {
  const out: string[] = [];
  const store = getStore();
  const list = dailyPostsFor(date);
  for (let n = 1; n <= list.length; n++) {
    const rec = await store.get<Rec>(recKey(date, n));
    if (rec?.state === "posted" && rec.done < list[n - 1].comments.length) {
      const done = await postComments(date, n, rec.postId, list[n - 1], rec.done);
      out.push(`Bài ${n}: bình luận ${done}/${list[n - 1].comments.length}`);
    }
  }
  return out;
}

export async function runDailyPost(n: number, now: Date = new Date()): Promise<{ status: string; detail?: string }> {
  const date = ictParts(now).date;
  const p = dailyPostsFor(date)[n - 1];
  if (!p) return { status: "no-content", detail: `Chưa có nội dung bài ${n} ngày ${date}` };
  const store = getStore();
  const settings = await store.get<{ autoEnabled: boolean }>("settings");
  if (!settings?.autoEnabled) return { status: "disabled", detail: "Chế độ tự động đang TẮT" };
  const key = recKey(date, n);
  const old = await store.get<Rec>(key);
  if (old) {
    if (old.state === "posted" && old.done < p.comments.length) {
      const done = await postComments(date, n, old.postId, p, old.done);
      return { status: "resumed", detail: `bình luận ${done}/${p.comments.length}` };
    }
    return { status: "already", detail: old.state };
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
    const th = await meta.inChannel("sk", () => meta.tokenHealth());
    if (th.scopes.length && !th.scopes.includes("pages_manage_engagement")) {
      await notify("error", "Token Facebook thiếu quyền bình luận", `Token Sống Khỏe không có quyền pages_manage_engagement nên chưa đăng bài ngày ${date} (tránh đăng bài mà không bình luận được).`, "dp-scope");
      return { status: "failed", detail: "Token thiếu pages_manage_engagement" };
    }
  }

  if (!(await store.setnx(key, { state: "pending", at: now.toISOString() } satisfies Rec, 900))) return { status: "busy" };
  try {
    const res = await meta.inChannel("sk", () => imageUrl ? meta.publishPhotoNow({ imageUrl, message: composeMessage(p) }) : meta.publishTextNow(composeMessage(p)));
    await store.set(key, { state: "posted", at: new Date().toISOString(), postId: res.fbPostId, done: 0 } satisfies Rec);
    await log("info", "dailypost", `Đã đăng bài ${n} ngày ${date}: ${res.fbPostId}`);
    const done = await postComments(date, n, res.fbPostId, p, 0);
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
