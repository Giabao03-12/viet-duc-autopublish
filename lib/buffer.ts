/**
 * Đăng kèm video lên YouTube Shorts + TikTok qua Buffer (API GraphQL: https://developers.buffer.com).
 * Video đã hẹn trên Facebook được hẹn CÙNG GIỜ trên Buffer, lấy thẳng từ link Drive công khai.
 * Chưa đặt BUFFER_API_KEY => toàn bộ phần này tự bỏ qua.
 *
 * Chống đăng trùng: mỗi (video, nền tảng) chỉ có một bản ghi `buf:{videoId}:{service}`.
 * Buffer từ chối rõ ràng => xoá bản ghi để lượt sau thử lại. Không rõ Buffer đã nhận hay chưa (đứt mạng) => KHÔNG tự gửi lại.
 */
import { env } from "./config";
import { log } from "./log";
import { notify } from "./notify";
import { getStore } from "./store";
import type { Post } from "./types";
import { driveDirectUrl } from "./videos";

const API = "https://api.buffer.com";
const SERVICES = ["youtube", "tiktok"] as const;
type Service = (typeof SERVICES)[number];
const NAME: Record<Service, string> = { youtube: "YouTube", tiktok: "TikTok" };

export interface BufferChannel { id: string; service: Service; name: string }
type Rec = { state: "pending" | "queued" | "unknown"; postId?: string; dueAt: string };

export const bufferConfigured = () => !!env("BUFFER_API_KEY");
const recKey = (videoId: string, s: Service) => `buf:${videoId}:${s}`;

/** Buffer gói miễn phí chỉ cho 2 bài YouTube/24 giờ -> chủ page chọn khung 11:30 và 19:30 (01/12/2026). TikTok đăng mọi khung. */
const youtubeSlots = () => (env("BUFFER_YOUTUBE_SLOTS") || "1130,1930").split(",").map((x) => x.trim());
const wants = (p: Post, s: Service) => s !== "youtube" || youtubeSlots().includes(p.slot);

/** Lỗi mà Buffer trả lời rõ ràng (chắc chắn KHÔNG tạo bài). Lỗi khác = không rõ kết quả. */
class Rejected extends Error {}

async function gql<T>(query: string, variables?: unknown): Promise<T> {
  const r = await fetch(API, {
    method: "POST",
    headers: { Authorization: `Bearer ${env("BUFFER_API_KEY")}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables }),
    cache: "no-store",
    signal: AbortSignal.timeout(20000),
  });
  const j = (await r.json().catch(() => null)) as { data?: T | null; errors?: { message: string; extensions?: { code?: string } }[] } | null;
  const errText = j?.errors?.map((e) => `${e.extensions?.code ?? ""} ${e.message}`.trim()).join("; ");
  if (r.status >= 400 && r.status < 500) throw new Rejected(`Buffer HTTP ${r.status}${errText ? ": " + errText : ""}`);
  if (!r.ok || !j) throw new Error(`Buffer HTTP ${r.status}${errText ? ": " + errText : ""}`);
  if (!j.data) {
    // UNEXPECTED = lỗi máy chủ, không chắc đã tạo bài hay chưa
    if (j.errors?.some((e) => e.extensions?.code === "UNEXPECTED")) throw new Error(`Buffer: ${errText}`);
    throw new Rejected(`Buffer: ${errText ?? "không có dữ liệu"}`);
  }
  return j.data;
}

/** Kênh YouTube/TikTok dùng được. BUFFER_CHANNEL_IDS (tuỳ chọn, cách nhau dấu phẩy) để chọn khi có nhiều kênh. */
export async function listChannels(): Promise<{ channels: BufferChannel[]; problems: string[] }> {
  const acc = await gql<{ account: { organizations: { id: string }[] } }>(`query { account { organizations { id } } }`);
  const all: BufferChannel[] = [];
  const problems: string[] = [];
  for (const org of acc.account.organizations) {
    const d = await gql<{ channels: { id: string; name: string; displayName?: string; service: string; isDisconnected: boolean; isLocked: boolean }[] }>(
      `query($input: ChannelsInput!) { channels(input: $input) { id name displayName service isDisconnected isLocked } }`,
      { input: { organizationId: org.id } },
    );
    for (const c of d.channels) {
      const service = SERVICES.find((s) => c.service.toLowerCase().includes(s));
      if (!service) continue;
      const name = c.displayName || c.name;
      if (c.isDisconnected || c.isLocked) { problems.push(`${NAME[service]} "${name}": ${c.isDisconnected ? "mất kết nối" : "bị khoá"} trong Buffer`); continue; }
      all.push({ id: c.id, service, name });
    }
  }
  const pick = env("BUFFER_CHANNEL_IDS").split(",").map((x) => x.trim()).filter(Boolean);
  const chosen = pick.length ? all.filter((c) => pick.includes(c.id)) : all;
  const channels: BufferChannel[] = [];
  for (const s of SERVICES) {
    const list = chosen.filter((c) => c.service === s);
    if (list.length === 1) channels.push(list[0]);
    else if (list.length > 1) problems.push(`Có ${list.length} kênh ${NAME[s]} – đặt BUFFER_CHANNEL_IDS để chọn: ${list.map((c) => `${c.name} = ${c.id}`).join(", ")}`);
    else problems.push(`Chưa nối kênh ${NAME[s]} trong Buffer`);
  }
  return { channels, problems };
}

async function createPost(ch: BufferChannel, p: Post): Promise<string> {
  const input = {
    channelId: ch.id,
    schedulingType: "automatic",
    mode: "customScheduled",
    dueAt: p.publishAt,
    text: p.caption.slice(0, ch.service === "tiktok" ? 2200 : 4900),
    assets: [{ video: { url: driveDirectUrl(p.driveFileId!) } }],
    ...(ch.service === "youtube"
      ? { metadata: { youtube: { title: p.title.replace(/[<>]/g, "").slice(0, 100), categoryId: "26", madeForKids: false } } }
      : {}),
  };
  const d = await gql<{ createPost: { __typename: string; post?: { id: string }; message?: string } }>(
    `mutation($input: CreatePostInput!) { createPost(input: $input) { __typename ... on PostActionSuccess { post { id } } ... on MutationError { message } } }`,
    { input },
  );
  const res = d.createPost;
  if (res.__typename === "PostActionSuccess" && res.post?.id) return res.post.id;
  const msg = `${res.__typename}: ${res.message ?? "không rõ lý do"}`;
  if (res.__typename === "UnexpectedError") throw new Error(msg);
  throw new Rejected(msg);
}

/** Hẹn trên Buffer mọi video đã hẹn Facebook (còn ở tương lai) mà chưa có bên YouTube/TikTok. Không bao giờ ném lỗi. */
export async function syncCrossPosts(posts: Post[], now: Date = new Date()): Promise<string[]> {
  if (!bufferConfigured()) return [];
  const due = posts
    .filter((p) => p.kind === "video" && p.status === "scheduled" && !p.dryRun && p.videoId && p.driveFileId && Date.parse(p.publishAt) > now.getTime() + 5 * 60000)
    .sort((a, b) => Date.parse(a.publishAt) - Date.parse(b.publishAt));
  if (!due.length) return ["Buffer: không có video sắp đăng"];
  const out: string[] = [];
  try {
    const store = getStore();
    const todo: { p: Post; s: Service }[] = [];
    for (const p of due) for (const s of SERVICES) if (wants(p, s) && !(await store.get(recKey(p.videoId!, s)))) todo.push({ p, s });
    if (!todo.length) return [`Buffer: ${due.length} video sắp đăng đã hẹn đủ`];
    const { channels, problems } = await listChannels();
    out.push(...problems.map((x) => `Buffer: ${x}`));
    const full = new Set<string>(); // "youtube" = hàng chờ đầy; "youtube:2030-01-01" = hết lượt riêng ngày đó
    for (const { p, s } of todo) {
      const ch = channels.find((c) => c.service === s);
      if (!ch || full.has(s) || full.has(`${s}:${p.date}`)) continue;
      const key = recKey(p.videoId!, s);
      if (!(await store.setnx(key, { state: "pending", dueAt: p.publishAt } satisfies Rec, 900))) continue;
      const label = `${NAME[s]} ${p.slot} ${p.date}: ${p.topicLabel}`;
      try {
        const postId = await createPost(ch, p);
        await store.set(key, { state: "queued", postId, dueAt: p.publishAt } satisfies Rec);
        // set() trên Redis xoá hạn giữ chỗ; bản ghi "queued" được giữ vĩnh viễn
        out.push(`Đã hẹn ${label}`);
        await log("info", "buffer", `Đã hẹn ${label} (${postId})`);
      } catch (e) {
        const msg = (e as Error).message;
        if (e instanceof Rejected) {
          await store.del(key);
          if (/LimitReached|RATE_LIMIT/i.test(msg)) {
            const daily = /in a day|per day|daily/i.test(msg); // giới hạn theo ngày: chỉ bỏ ngày đó, ngày khác vẫn hẹn tiếp
            full.add(daily ? `${s}:${p.date}` : s);
            out.push(daily ? `${NAME[s]}: đã đủ số bài cho ngày ${p.date} – video còn lại của ngày này không đăng ${NAME[s]} (${msg})` : `${NAME[s]}: hàng chờ Buffer đầy hoặc quá giới hạn – lượt sau nạp tiếp (${msg})`);
            continue;
          }
          out.push(`KHÔNG hẹn được ${label} – ${msg}`);
          await notify("error", `Không đăng được ${NAME[s]}`, `${label}\n${msg}`, `buffer:${s}`);
        } else {
          await store.set(key, { state: "unknown", dueAt: p.publishAt } satisfies Rec);
          out.push(`KHÔNG RÕ kết quả ${label} – kiểm tra trong Buffer (${msg})`);
          await notify("error", `Kiểm tra Buffer: ${NAME[s]}`, `${label}\nKhông rõ Buffer đã nhận bài hay chưa (${msg}). Hệ thống không tự gửi lại để tránh đăng trùng.`, `buffer-unknown:${p.videoId}:${s}`);
        }
        await log("error", "buffer", `${label}: ${msg}`);
      }
    }
  } catch (e) {
    const msg = (e as Error).message;
    out.push(`Buffer lỗi: ${msg}`);
    await log("error", "buffer", msg);
    await notify("error", "Buffer lỗi", msg, "buffer:sync");
  }
  return out;
}

/** Khi huỷ video trên Facebook: xoá luôn bài đã hẹn bên Buffer. Không bao giờ ném lỗi. */
export async function removeCrossPosts(videoId: string, label: string): Promise<void> {
  if (!bufferConfigured()) return;
  for (const s of SERVICES) {
    try {
      const store = getStore();
      const rec = await store.get<Rec>(recKey(videoId, s));
      if (!rec) continue;
      if (!rec.postId) throw new Error("không rõ mã bài trên Buffer");
      const d = await gql<{ deletePost: { __typename: string } }>(
        `mutation($input: DeletePostInput!) { deletePost(input: $input) { __typename } }`,
        { input: { id: rec.postId } },
      );
      if (d.deletePost.__typename !== "DeletePostSuccess") throw new Error(d.deletePost.__typename);
      await store.del(recKey(videoId, s));
      await log("info", "buffer", `Đã huỷ ${NAME[s]}: ${label}`);
    } catch (e) {
      const msg = (e as Error).message;
      await log("error", "buffer", `Không huỷ được ${NAME[s]} ${label}: ${msg}`);
      await notify("error", `Xoá tay bài ${NAME[s]} trong Buffer`, `${label}\nKhông huỷ tự động được (${msg}). Bài này vẫn có thể được đăng.`, `buffer-del:${videoId}:${s}`);
    }
  }
}
