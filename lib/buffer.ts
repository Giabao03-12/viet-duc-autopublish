/**
 * Đăng kèm video lên YouTube Shorts + TikTok qua Buffer (API GraphQL: https://developers.buffer.com).
 * TikTok: video đã hẹn trên Facebook được hẹn CÙNG GIỜ trên Buffer, lấy thẳng từ link Drive công khai.
 * YouTube: hàng chờ RIÊNG – mỗi khung YouTube lấy video cũ nhất còn trong Drive chưa lên YouTube (fillYoutubeSlots).
 * Chưa đặt BUFFER_API_KEY => toàn bộ phần này tự bỏ qua.
 *
 * Chống đăng trùng: mỗi (video, nền tảng) chỉ có một bản ghi `buf:{videoId}:{service}`.
 * Buffer từ chối rõ ràng => xoá bản ghi để lượt sau thử lại. Không rõ Buffer đã nhận hay chưa (đứt mạng) => KHÔNG tự gửi lại.
 */
import { approvedClaims } from "./catalog";
import { checkContent } from "./compliance";
import { MIN_LEAD_MIN, SLOTS, TIKTOK_BACKFILL, TZ_OFFSET_MIN, ytViaBuffer, YT_ALREADY_POSTED, YT_HOLD, YT_QUEUE_FROM, env, ictParts } from "./config";
import { nextSlotInstant } from "./config";
import { log } from "./log";
import { notify } from "./notify";
import { getStore } from "./store";
import type { Post, SlotId } from "./types";
import { checkVideoUrl, driveDirectUrl, getVideoState, loadQueue, videoCaption } from "./videos";

const API = "https://api.buffer.com";
const SERVICES = ["youtube", "tiktok"] as const;
type Service = (typeof SERVICES)[number];
const NAME: Record<Service, string> = { youtube: "YouTube", tiktok: "TikTok" };

export interface BufferChannel { id: string; service: Service; name: string }
type Rec = { state: "pending" | "queued" | "unknown" | "sent"; postId?: string; dueAt: string; slotAt?: string; sentAt?: string };

export const bufferConfigured = () => !!env("BUFFER_API_KEY");
const recKey = (videoId: string, s: Service) => `buf:${videoId}:${s}`;

/** Buffer gói miễn phí chỉ cho 2 bài YouTube/24 giờ -> chủ page chọn khung 11:30 và 19:30 (01/12/2026). TikTok đăng mọi khung. */
const youtubeSlots = () => (env("BUFFER_YOUTUBE_SLOTS") || "1130,1930").split(",").map((x) => x.trim()).filter((x): x is SlotId => x in SLOTS);
const FOLLOW_FACEBOOK: Service[] = ["tiktok"]; // YouTube không đi theo bài Facebook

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

async function createPost(ch: BufferChannel, p: Pick<Post, "publishAt" | "caption" | "title" | "driveFileId">): Promise<string> {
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

/** Hẹn trên TikTok mọi video đã hẹn Facebook (còn ở tương lai) mà chưa có bên TikTok. Không bao giờ ném lỗi. */
export async function syncCrossPosts(posts: Post[], now: Date = new Date()): Promise<string[]> {
  if (!bufferConfigured()) return [];
  const due = posts
    .filter((p) => p.kind === "video" && p.channel !== "ktd" && p.status === "scheduled" && !p.dryRun && p.videoId && p.driveFileId && Date.parse(p.publishAt) > now.getTime() + 5 * 60000)
    .sort((a, b) => Date.parse(a.publishAt) - Date.parse(b.publishAt));
  if (!due.length) return ["Buffer: không có video sắp đăng"];
  const out: string[] = [];
  try {
    const store = getStore();
    const todo: { p: Post; s: Service }[] = [];
    for (const p of due) for (const s of FOLLOW_FACEBOOK) if (!(await store.get(recKey(p.videoId!, s)))) todo.push({ p, s });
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

const ytSlotKey = (dueAt: string) => `ytslot:${dueAt}`;
const DAY = 86400000;
// Thực tế: cách đúng 24 giờ + 3 phút vẫn bị báo "vượt giới hạn" -> chừa lề 20 phút; giờ đăng trôi dần (không cố định) để mỗi ngày luôn đủ 2 video
const YT_GAP_MS = 20 * 60000;
const YT_MAX_RETRY = 3;

/** Đối soát bài YouTube đã quá giờ: đăng được -> ghi giờ đăng thật; Buffer báo lỗi -> xoá bài lỗi và trả video về hàng chờ để đăng bù. */
async function reconcileYoutube(now: Date): Promise<string[]> {
  const store = getStore();
  const out: string[] = [];
  for (const v of loadQueue()) {
    const key = recKey(v.id, "youtube");
    const rec = await store.get<Rec>(key);
    if (!rec || rec.state !== "queued" || !rec.postId) continue;
    const age = now.getTime() - Date.parse(rec.dueAt);
    if (age < 5 * 60000 || age > 7 * DAY) continue;
    try {
      const d = await gql<{ post: { status: string; sentAt?: string | null; error?: { message: string } | null } }>(
        `query($input: PostInput!) { post(input: $input) { status sentAt error { message } } }`,
        { input: { id: rec.postId } },
      );
      if (d.post.status === "sent") { await store.set(key, { ...rec, state: "sent", sentAt: d.post.sentAt ?? rec.dueAt } satisfies Rec); continue; }
      if (d.post.status !== "error") continue;
      const why = d.post.error?.message ?? "không rõ lý do";
      const failKey = `ytfail:${v.id}`;
      const fails = ((await store.get<number>(failKey)) ?? 0) + 1;
      if (fails > YT_MAX_RETRY && !YT_HOLD.includes(v.id)) { // video đang gác: luôn dọn bài lỗi
        await notify("error", "YouTube đăng lỗi nhiều lần", `${v.fileName}\n${why}\nKiểm tra trong Buffer.`, `ytfail:${v.id}`);
        continue;
      }
      const del = await gql<{ deletePost: { __typename: string } }>(
        `mutation($input: DeletePostInput!) { deletePost(input: $input) { __typename } }`,
        { input: { id: rec.postId } },
      );
      if (del.deletePost.__typename !== "DeletePostSuccess") throw new Error(del.deletePost.__typename); // còn bài lỗi thì chưa gửi lại
      await store.set(failKey, fails);
      await store.del(key);
      await store.del(ytSlotKey(rec.slotAt ?? rec.dueAt));
      out.push(`YouTube: ${v.fileName} bị lỗi (${why}) – ${YT_HOLD.includes(v.id) ? "tạm gác" : "xếp đăng bù"}`);
      await log("warn", "buffer", `YouTube ${v.fileName} lỗi: ${why} – xếp đăng bù (lần ${fails})`);
    } catch (e) {
      await log("warn", "buffer", `Không đối soát được YouTube ${v.fileName}: ${(e as Error).message}`);
    }
  }
  return out;
}

/**
 * Hàng chờ riêng của YouTube: mỗi khung YouTube sắp tới (trong 24h) còn trống -> lấy video CŨ NHẤT trong Drive chưa lên YouTube.
 * Không phụ thuộc Facebook/TikTok. Không bao giờ ném lỗi.
 */
export async function fillYoutubeSlots(now: Date = new Date()): Promise<string[]> {
  if (!bufferConfigured()) return [];
  if (!ytViaBuffer()) { // YouTube đăng bằng Zapier (tác vụ máy tính); dọn các bài YouTube còn hẹn trong Buffer để khỏi đăng trùng
    await cancelYoutube(now);
    return ["YouTube: đăng bằng Zapier, Buffer không hẹn YouTube"];
  }
  const out: string[] = [];
  try {
    const store = getStore();
    out.push(...(await reconcileYoutube(now)));
    const queue = loadQueue();
    const recs = new Map<string, Rec>();
    for (const v of queue) { const r = await store.get<Rec>(recKey(v.id, "youtube")); if (r) recs.set(v.id, r); }
    const taken = new Set([...recs.values()].map((r) => Date.parse(r.slotAt ?? r.dueAt)));
    const times = [...recs.values()].map((r) => Date.parse(r.sentAt ?? r.dueAt)); // giờ đăng thật/đã hẹn, để tính giới hạn 24 giờ
    const free = youtubeSlots()
      .map((slot) => ({ slot, ...nextSlotInstant(now, slot) }))
      .filter((x) => !taken.has(x.at.getTime()) && (x.at.getTime() - now.getTime()) / 60000 >= MIN_LEAD_MIN)
      .sort((a, b) => a.at.getTime() - b.at.getTime());
    if (!free.length) return [...out, "YouTube: các khung sắp tới đã hẹn đủ"];
    const candidates = queue.filter((v) => Date.parse(v.createdTime) >= Date.parse(YT_QUEUE_FROM) && !YT_ALREADY_POSTED.includes(v.id) && !YT_HOLD.includes(v.id) && !recs.has(v.id));
    if (!candidates.length) return [...out, "YouTube: không còn video nào trong Drive chưa đăng"];
    const { channels, problems } = await listChannels();
    const ch = channels.find((c) => c.service === "youtube");
    if (!ch) return [...out, ...problems.filter((x) => x.includes(NAME.youtube)).map((x) => `Buffer: ${x}`)];

    for (const { slot, date, at } of free) {
      // YouTube chỉ cho 2 bài trong 24 giờ liền: bài mới phải cách bài thứ hai gần nhất > 24 giờ (giờ đăng lùi dần, không cố định)
      const second = [...times].sort((a, b) => b - a)[1];
      const need = second === undefined ? 0 : second + DAY + YT_GAP_MS;
      const slotAt = at.toISOString();
      const dueAt = new Date(Math.max(at.getTime(), need)).toISOString();
      if (!(await store.setnx(ytSlotKey(slotAt), slot, 4 * 86400))) continue; // lượt khác đã/đang hẹn khung này
      let keepSlot = false;
      let stop = false;
      let rejected = 0;
      while (candidates.length && rejected < 3) {
        const v = candidates.shift()!;
        if ((await getVideoState(v.id))?.status === "blocked") continue;
        const rule = checkContent({ kind: "education", title: v.title, body: v.caption, hashtags: v.hashtags, approved: approvedClaims(), allowedClaimIds: [], recentCaptions: [] });
        if (rule.issues.length) { await log("warn", "buffer", `YouTube bỏ qua ${v.id}: ${rule.issues.join(" | ")}`); continue; }
        const probe = await checkVideoUrl(driveDirectUrl(v.driveFileId));
        if (!probe.ok) { await log("warn", "buffer", `YouTube bỏ qua ${v.id}: link không tải được (${probe.detail})`); continue; }
        const key = recKey(v.id, "youtube");
        if (!(await store.setnx(key, { state: "pending", dueAt } satisfies Rec, 900))) continue;
        const label = `${NAME.youtube} ${slot} ${date}: ${v.fileName}`;
        try {
          const postId = await createPost(ch, { publishAt: dueAt, caption: videoCaption(v), title: v.title, driveFileId: v.driveFileId });
          await store.set(key, { state: "queued", postId, dueAt, slotAt } satisfies Rec);
          times.push(Date.parse(dueAt));
          keepSlot = true;
          out.push(`Đã hẹn ${label}`);
          await log("info", "buffer", `Đã hẹn ${label} (${postId})`);
        } catch (e) {
          const msg = (e as Error).message;
          await log("error", "buffer", `${label}: ${msg}`);
          if (!(e instanceof Rejected)) {
            await store.set(key, { state: "unknown", dueAt, slotAt } satisfies Rec);
            keepSlot = true;
            out.push(`KHÔNG RÕ kết quả ${label} – kiểm tra trong Buffer (${msg})`);
            await notify("error", "Kiểm tra Buffer: YouTube", `${label}\nKhông rõ Buffer đã nhận bài hay chưa (${msg}). Hệ thống không tự gửi lại để tránh đăng trùng.`, `buffer-unknown:${v.id}:youtube`);
          } else {
            await store.del(key);
            if (/LimitReached|RATE_LIMIT/i.test(msg)) {
              candidates.unshift(v);
              stop = !/in a day|per day|daily/i.test(msg); // đầy hàng chờ -> dừng; hết lượt trong ngày -> vẫn thử ngày khác
              out.push(`YouTube: chưa hẹn được ${slot} ${date} do giới hạn Buffer – lượt sau thử lại (${msg})`);
            } else {
              rejected++;
              out.push(`KHÔNG hẹn được ${label} – ${msg}`);
              await notify("error", "Không đăng được YouTube", `${label}\n${msg}`, "buffer:youtube");
              continue;
            }
          }
        }
        break;
      }
      if (!keepSlot) await store.del(ytSlotKey(slotAt));
      if (stop) break;
    }
  } catch (e) {
    const msg = (e as Error).message;
    out.push(`Buffer lỗi (YouTube): ${msg}`);
    await log("error", "buffer", msg);
    await notify("error", "Buffer lỗi", msg, "buffer:youtube-fill");
  }
  return out;
}

/** Đăng bù TikTok cho video đã có trên Facebook từ trước khi nối Buffer (TIKTOK_BACKFILL). Mỗi video chỉ một bản ghi => không đăng trùng. Không bao giờ ném lỗi. */
export async function backfillTiktok(now: Date = new Date()): Promise<string[]> {
  if (!bufferConfigured() || !TIKTOK_BACKFILL.length) return [];
  const out: string[] = [];
  try {
    const store = getStore();
    const queue = loadQueue();
    const todo: { v: (typeof queue)[number]; dueAt: string }[] = [];
    for (const b of TIKTOK_BACKFILL) {
      const v = queue.find((x) => x.id === b.id);
      if (!v) continue;
      const old = (await store.get(recKey(v.id, "tiktok"))) as Rec | null;
      if (old) { out.push(`TikTok đăng bù bỏ qua ${v.id}: đã có bản ghi ${old.state} (${old.dueAt})`); continue; }
      const [hh, mm] = b.at.split(":").map(Number);
      const day = ictParts(now).date;
      let at = new Date(Date.parse(`${day}T00:00:00Z`) + (hh * 60 + mm - TZ_OFFSET_MIN) * 60000);
      if ((at.getTime() - now.getTime()) / 60000 < MIN_LEAD_MIN) at = new Date(at.getTime() + 86400000);
      todo.push({ v, dueAt: at.toISOString() });
    }
    if (!todo.length) return [];
    const { channels } = await listChannels();
    const ch = channels.find((c) => c.service === "tiktok");
    if (!ch) return ["Buffer: chưa có kênh TikTok để đăng bù"];
    for (const { v, dueAt } of todo) {
      const rule = checkContent({ kind: "education", title: v.title, body: v.caption, hashtags: v.hashtags, approved: approvedClaims(), allowedClaimIds: [], recentCaptions: [] });
      if (rule.issues.length) { out.push(`TikTok đăng bù bỏ qua ${v.id}: caption không đạt kiểm duyệt`); continue; }
      const probe = await checkVideoUrl(driveDirectUrl(v.driveFileId));
      if (!probe.ok) { out.push(`TikTok đăng bù bỏ qua ${v.id}: link không tải được (${probe.detail})`); continue; }
      const key = recKey(v.id, "tiktok");
      if (!(await store.setnx(key, { state: "pending", dueAt } satisfies Rec, 900))) continue;
      const label = `TikTok đăng bù ${dueAt}: ${v.fileName}`;
      try {
        const postId = await createPost(ch, { publishAt: dueAt, caption: videoCaption(v), title: v.title, driveFileId: v.driveFileId });
        await store.set(key, { state: "queued", postId, dueAt } satisfies Rec);
        out.push(`Đã hẹn ${label}`);
        await log("info", "buffer", `Đã hẹn ${label} (${postId})`);
      } catch (e) {
        const msg = (e as Error).message;
        await log("error", "buffer", `${label}: ${msg}`);
        if (e instanceof Rejected) { await store.del(key); out.push(`KHÔNG hẹn được ${label} – ${msg}`); }
        else {
          await store.set(key, { state: "unknown", dueAt } satisfies Rec);
          out.push(`KHÔNG RÕ kết quả ${label} – kiểm tra trong Buffer (${msg})`);
          await notify("error", "Kiểm tra Buffer: TikTok", `${label}\nKhông rõ Buffer đã nhận bài hay chưa (${msg}). Hệ thống không tự gửi lại để tránh đăng trùng.`, `buffer-unknown:${v.id}:tiktok`);
        }
      }
    }
  } catch (e) {
    out.push(`Buffer lỗi (TikTok đăng bù): ${(e as Error).message}`);
    await log("error", "buffer", (e as Error).message);
  }
  return out;
}

/** Khi TẮT chế độ tự động: huỷ mọi bài YouTube còn đang hẹn. Không bao giờ ném lỗi. */
export async function cancelYoutube(now: Date = new Date()): Promise<void> {
  if (!bufferConfigured()) return;
  for (const v of loadQueue()) {
    const rec = await getStore().get<Rec>(recKey(v.id, "youtube")).catch(() => null);
    if (rec && Date.parse(rec.dueAt) > now.getTime()) await removeCrossPosts(v.id, v.fileName, ["youtube"]);
  }
}

/** Khi huỷ video trên Facebook: xoá luôn bài TikTok đã hẹn bên Buffer (YouTube có hàng chờ riêng). Không bao giờ ném lỗi. */
export async function removeCrossPosts(videoId: string, label: string, services: Service[] = FOLLOW_FACEBOOK): Promise<void> {
  if (!bufferConfigured()) return;
  for (const s of services) {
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
      if (s === "youtube") await store.del(ytSlotKey(rec.slotAt ?? rec.dueAt));
      await log("info", "buffer", `Đã huỷ ${NAME[s]}: ${label}`);
    } catch (e) {
      const msg = (e as Error).message;
      await log("error", "buffer", `Không huỷ được ${NAME[s]} ${label}: ${msg}`);
      await notify("error", `Xoá tay bài ${NAME[s]} trong Buffer`, `${label}\nKhông huỷ tự động được (${msg}). Bài này vẫn có thể được đăng.`, `buffer-del:${videoId}:${s}`);
    }
  }
}
