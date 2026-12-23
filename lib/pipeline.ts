import { randomUUID } from "crypto";
import { backfillTiktok, cancelYoutube, fillYoutubeSlots, removeCrossPosts, syncCrossPosts } from "./buffer";
import { ALL_SLOTS, BRAND, CHANNELS, KTD_BACKFILL_FROM, KTD_BACKFILL_HOURS, KTD_BACKFILL_PER_RUN, KTD_BACKFILL_TO, KTD_VIDEO_DELAY_MIN, MAX_REVISIONS, MIN_LEAD_MIN, SLOTS, channelConfigured, env, ictParts, nextSlotInstant, type ChannelId } from "./config";
import { EDU_TOPICS, PRODUCT_TOPICS, PRODUCTS, approvedClaims, productById, type Product, type Topic } from "./catalog";
import { buildFooter, checkContent } from "./compliance";
import { reviewDraft, reviseDraft, writeDraft, type Draft, type DraftContext } from "./llm";
import * as meta from "./meta";
import { notify } from "./notify";
import { pickPhotos, productForGroup } from "./photos";
import { log } from "./log";
import { getStore } from "./store";
import type { Post, Settings, SlotId } from "./types";
import { checkVideoUrl, clearVideoState, driveDirectUrl, getVideoState as getVideoRec, loadQueue, pendingVideos, setVideoState, videoCaption, type VideoEntry } from "./videos";

const now = () => new Date().toISOString();

// ───────────────────────── Cài đặt BẬT/TẮT ─────────────────────────
export async function getSettings(): Promise<Settings> {
  return (await getStore().get<Settings>("settings")) ?? { autoEnabled: false, updatedAt: now(), updatedBy: "init" };
}
export async function saveSettings(s: Settings) { await getStore().set("settings", s); }

// ───────────────────────── Bài đăng ─────────────────────────
export async function savePost(p: Post) {
  p.updatedAt = now();
  const s = getStore();
  const existed = await s.get(`post:${p.id}`);
  await s.set(`post:${p.id}`, p);
  if (!existed) { await s.lpush("posts", p.id); await s.ltrim("posts", 0, 299); }
}
export async function getPost(id: string) { return getStore().get<Post>(`post:${id}`); }
export async function listPosts(limit = 40): Promise<Post[]> {
  const ids = await getStore().lrange<string>("posts", 0, limit - 1);
  const out: Post[] = [];
  for (const id of ids) { const p = await getPost(id); if (p) out.push(p); }
  return out;
}

// ───────────────────────── Chọn sản phẩm & chủ đề ─────────────────────────
interface Memory { used: string[]; lastGroup: Record<string, string>; recentCaptions: string[]; cycle: number }
const memKey = (kind: string) => `memory:${kind}`;
async function loadMemory(kind: string): Promise<Memory> {
  return (await getStore().get<Memory>(memKey(kind))) ?? { used: [], lastGroup: {}, recentCaptions: [], cycle: 0 };
}

/** Sản phẩm luân phiên theo ngày; `offset` lệch theo kênh để 2 Page cùng ngày nói về 2 sản phẩm khác nhau. */
export function pickProduct(date: string, offset = 0): Product {
  const dayIndex = Math.floor(Date.parse(`${date}T00:00:00Z`) / 86400000);
  // Chỉ luân phiên sản phẩm có ít nhất 1 claim ĐÃ ĐƯỢC CHỦ PAGE DUYỆT (APPROVED_CLAIMS). Chưa duyệt claim nào -> dùng tất cả (bài không nêu công dụng).
  const approvedIds = new Set(approvedClaims().map((c) => c.productId));
  const eligible = PRODUCTS.filter((p) => approvedIds.has(p.id));
  const pool = eligible.length ? eligible : PRODUCTS;
  return pool[(dayIndex + offset) % pool.length];
}

export async function pickTopic(kind: "education" | "product", date: string, extraExclude: string[] = [], productOffset = 0): Promise<{ topic: Topic; claimIds: string[]; product?: Product; exhausted: boolean } | null> {
  const mem = await loadMemory(kind);
  const approved = approvedClaims().map((c) => c.id);
  const product = kind === "product" ? pickProduct(date, productOffset) : undefined;

  let pool: (Topic & { productId?: string; claimIds?: string[] })[] =
    kind === "education" ? EDU_TOPICS : PRODUCT_TOPICS.filter((t) => t.productId === product!.id);
  // chủ đề cần claim thì claim phải được chủ page duyệt
  pool = pool.filter((t) => (t.claimIds ?? []).every((c) => approved.includes(c)));
  pool = pool.filter((t) => !extraExclude.includes(t.id));

  const lastGroup = mem.lastGroup[product?.id ?? "edu"];
  let fresh = pool.filter((t) => !mem.used.includes(t.id));
  let exhausted = false;
  if (!fresh.length) { fresh = pool; exhausted = true; } // hết kho -> quay vòng (và báo chủ page bổ sung)
  const noRepeatGroup = fresh.filter((t) => t.group !== lastGroup);
  const candidates = noRepeatGroup.length ? noRepeatGroup : fresh;
  if (!candidates.length) return null;
  const topic = candidates[(Math.floor(Date.parse(`${date}T00:00:00Z`) / 86400000) + productOffset * 7) % candidates.length];
  return { topic, claimIds: (topic as { claimIds?: string[] }).claimIds ?? [], product, exhausted };
}

async function rememberTopic(kind: "education" | "product", topic: Topic, productId: string | undefined, caption: string, exhausted: boolean) {
  const mem = await loadMemory(kind);
  mem.used = exhausted ? [topic.id] : [...mem.used, topic.id];
  if (exhausted) mem.cycle++;
  mem.lastGroup[productId ?? "edu"] = topic.group;
  mem.recentCaptions = [caption, ...mem.recentCaptions].slice(0, 30);
  await getStore().set(memKey(kind), mem);
}

// ───────────────────────── Soạn + kiểm duyệt (tối đa 3 lần sửa) ─────────────────────────
export interface Composed {
  draft: Draft;
  title: string;
  fullCaption: string;
  usedClaimIds: string[];
  attempts: number;
  log: string[];
  ok: boolean;
}

export interface LlmImpl { writeDraft: typeof writeDraft; reviseDraft: typeof reviseDraft; reviewDraft: typeof reviewDraft }
const realLlm: LlmImpl = { writeDraft, reviseDraft, reviewDraft };

export async function composeAndCheck(ctx: DraftContext, allowedClaimIds: string[], recentCaptions: string[], llm: LlmImpl = realLlm): Promise<Composed> {
  const logLines: string[] = [];
  let draft = await llm.writeDraft(ctx);
  let attempts = 1;
  for (;;) {
    const title = draft.titles[draft.chosenIndex] ?? draft.titles[0] ?? "";
    const rule = checkContent({
      kind: ctx.kind, title, body: draft.body, hashtags: draft.hashtags, titles: draft.titles,
      product: ctx.product, approved: approvedClaims(), allowedClaimIds, recentCaptions,
    });
    let issues = [...rule.issues];
    if (!issues.length) {
      try {
        const ai = await llm.reviewDraft(ctx, title, draft.body, buildFooter(ctx.kind, ctx.product, BRAND.educationFooter));
        if (!ai.pass) issues = ai.issues.length ? ai.issues.map((i) => `[ai-review] ${i}`) : ["[ai-review] Không đạt kiểm duyệt (không nêu lý do)"];
      } catch (e) {
        issues = [`[ai-review] Không chạy được bước kiểm duyệt AI: ${(e as Error).message}`]; // lỗi kiểm duyệt = KHÔNG đăng
      }
    }
    logLines.push(`Lần ${attempts}: ${issues.length ? "KHÔNG ĐẠT — " + issues.join(" | ") : "ĐẠT"}`);
    if (!issues.length) {
      const footer = buildFooter(ctx.kind, ctx.product, BRAND.educationFooter);
      const tags = draft.hashtags.join(" ");
      return { draft, title, fullCaption: `${title}\n\n${draft.body}\n\n${footer}\n\n${tags}`, usedClaimIds: rule.usedClaimIds, attempts, log: logLines, ok: true };
    }
    if (attempts > MAX_REVISIONS) { // 1 lần viết + tối đa 3 lần sửa
      return { draft, title, fullCaption: "", usedClaimIds: [], attempts, log: logLines, ok: false };
    }
    draft = await llm.reviseDraft(ctx, draft, issues);
    attempts++;
  }
}

// ───────────────────────── Chuẩn bị 1 khung giờ ─────────────────────────
export interface PrepareOptions { slot: SlotId; dryRun?: boolean; now?: Date; force?: boolean }
export interface PrepareResult { status: "scheduled" | "draft" | "skipped" | "disabled" | "duplicate" | "failed"; post?: Post; reason?: string }

export async function prepareSlot(opts: PrepareOptions): Promise<PrepareResult> {
  const { slot } = opts;
  const dryRun = !!opts.dryRun;
  const at0 = opts.now ?? new Date();
  const settings = await getSettings();

  if (!dryRun && !settings.autoEnabled) {
    await log("info", "prepare", `[${slot}] Bỏ qua: chế độ đăng tự động đang TẮT`);
    return { status: "disabled", reason: "Chế độ đăng tự động đang tắt" };
  }

  const ch: ChannelId = SLOTS[slot].channel;
  if (!dryRun && !channelConfigured(ch)) {
    await log("info", "prepare", `[${slot}] Bỏ qua: chưa cấu hình Page ${CHANNELS[ch].name} (${CHANNELS[ch].pageIdEnv}/${CHANNELS[ch].tokenEnv})`);
    return { status: "disabled", reason: `Chưa cấu hình Page ${CHANNELS[ch].name}` };
  }

  const { date, at } = nextSlotInstant(at0, slot);
  const slotKind = SLOTS[slot].kind;
  if (slotKind === "video") return prepareVideoSlot({ slot, ch, date, at, at0, dryRun });
  const kind: "education" | "product" = slotKind;
  const leadMin = (at.getTime() - at0.getTime()) / 60000;

  if (!dryRun && leadMin < MIN_LEAD_MIN) {
    // Không đăng bù, không đăng vội: bỏ lượt và báo.
    await log("warn", "prepare", `[${slot}] Quá sát giờ (${Math.round(leadMin)} phút) – bỏ lượt ${date}`);
    await notify("warn", `Bỏ lượt ${SLOTS[slot].label} ${date}`, `Cron chạy quá muộn (còn ${Math.round(leadMin)} phút tới giờ đăng, cần ≥ ${MIN_LEAD_MIN}). Hệ thống KHÔNG đăng bù.`, `late:${date}:${slot}`);
    return { status: "skipped", reason: "Quá sát giờ đăng" };
  }

  // Chống đăng trùng: mỗi (ngày, khung giờ) chỉ có đúng 1 lượt chuẩn bị.
  const lockKey = `slot:${date}:${slot}`;
  const postId = randomUUID();
  if (!dryRun) {
    const got = await getStore().setnx(lockKey, postId, 4 * 86400);
    if (!got) {
      await log("info", "prepare", `[${slot}] ${date} đã được chuẩn bị – bỏ qua (chống trùng)`);
      return { status: "duplicate", reason: "Khung giờ này đã có bài" };
    }
  }

  const base: Post = {
    id: postId, slot, channel: ch, kind, date, publishAt: at.toISOString(), status: "draft", dryRun,
    topicId: "", topicLabel: "", titles: [], title: "", caption: "", hashtags: [], claimIds: [],
    imageKind: kind, attempts: 0, complianceLog: [], createdAt: now(), updatedAt: now(),
  };

  const fail = async (status: "skipped" | "failed", reason: string, extra?: Partial<Post>): Promise<PrepareResult> => {
    const p: Post = { ...base, ...extra, status, error: reason };
    await savePost(p);
    // Lỗi kỹ thuật (chưa hẹn được gì) -> mở khoá để có thể chạy lại thủ công. Bài bị loại kiểm duyệt giữ khoá.
    if (!dryRun && status === "failed" && !p.fbPostId) await getStore().del(lockKey);
    await log(status === "failed" ? "error" : "warn", "prepare", `[${slot}] ${date} ${status}: ${reason}`);
    if (!dryRun) await notify(status === "failed" ? "error" : "warn", `${status === "failed" ? "LỖI" : "Bỏ lượt"} ${SLOTS[slot].label} ${date}`, reason, `${status}:${date}:${slot}`);
    return { status, post: p, reason };
  };

  try {
    // 07:00 lệch thêm 1 so với 19:00 để 2 bài bán hàng cùng ngày của Sống Khỏe nói về 2 sản phẩm khác nhau
    const pick = await pickTopic(kind, date, [], CHANNELS[ch].productOffset + (slot === "0700" ? 1 : 0));
    if (!pick) return fail("skipped", "Không còn chủ đề hợp lệ (có thể do claim chưa được duyệt). Cần bổ sung chủ đề hoặc duyệt claim trong APPROVED_CLAIMS.");
    if (pick.exhausted && !dryRun) await notify("warn", "Kho chủ đề đã dùng hết một vòng", `Nhóm ${kind}: hệ thống quay vòng chủ đề. Hãy bổ sung chủ đề mới trong lib/catalog.ts để tránh lặp lại.`, `exhausted:${kind}`);

    const claims = approvedClaims().filter((c) => pick.claimIds.includes(c.id));
    const ctx: DraftContext = {
      kind, topic: pick.topic, product: pick.product, claims, cta: ch === "sk" && kind === "product",
      dateLabel: `${date.split("-").reverse().join("/")} (${SLOTS[slot].label})`,
    };
    const mem = await loadMemory(kind);
    const composed = await composeAndCheck(ctx, pick.claimIds, mem.recentCaptions);

    const common: Partial<Post> = {
      topicId: pick.topic.id, topicLabel: pick.topic.label, productId: pick.product?.id,
      titles: composed.draft.titles, title: composed.title, hashtags: composed.draft.hashtags,
      attempts: composed.attempts, complianceLog: composed.log,
    };
    if (!composed.ok) return fail("skipped", `Không đạt kiểm duyệt sau ${composed.attempts} lần soạn/sửa. ${composed.log.at(-1)}`, common);

    const publicBase = env("PUBLIC_BASE_URL").replace(/\/$/, "");
    // Mọi bài ảnh: thẻ chữ lớn + 2 ảnh thật của sản phẩm (kiểu nhiều ảnh trên Facebook); thiếu ảnh -> bài 1 ảnh như cũ
    const dayNo = Math.floor(Date.parse(`${date}T00:00:00Z`) / 86400000);
    const photos = pickPhotos(kind === "product" ? pick.product?.id : productForGroup(pick.topic.group, dayNo), dayNo + SLOTS[slot].hour, kind === "product") ?? undefined;
    const imgBase = publicBase ? `${publicBase}/api/image/${postId}.png` : undefined;
    const post: Post = {
      ...base, ...common, caption: composed.fullCaption, claimIds: composed.usedClaimIds,
      imageUrl: imgBase && photos ? `${imgBase}?part=card` : imgBase,
      photos,
      extraImageUrls: imgBase && photos ? [`${imgBase}?part=a`, `${imgBase}?part=b`] : undefined,
    } as Post;

    if (dryRun) {
      post.status = "draft";
      await savePost(post);
      await log("info", "dry-run", `[${slot}] Bản nháp ${pick.topic.id} đạt kiểm duyệt sau ${composed.attempts} lần`);
      return { status: "draft", post };
    }

    // Lưu trước khi gọi Meta để ảnh có dữ liệu render.
    post.status = "failed"; // mặc định lỗi cho tới khi Meta xác nhận
    await savePost(post);

    if (!post.imageUrl) return fail("failed", "Thiếu PUBLIC_BASE_URL – Facebook không tải được ảnh", { ...common, caption: composed.fullCaption });
    for (const u of [post.imageUrl, ...(post.extraImageUrls ?? [])]) {
      const img = env("SKIP_IMAGE_CHECK") === "1" ? ({ ok: true, status: 200, headers: new Headers({ "content-type": "image/png" }) } as Response) : await fetch(u, { cache: "no-store" }).catch(() => null);
      if (!img || !img.ok || !(img.headers.get("content-type") ?? "").includes("image")) {
        return fail("failed", `Ảnh không tạo được/không truy cập công khai (${img?.status ?? "no response"}): ${u}`, { ...common, caption: composed.fullCaption, imageUrl: post.imageUrl });
      }
    }

    // Kiểm tra lại trạng thái ngay trước khi hẹn: người dùng có thể vừa TẮT.
    if (!(await getSettings()).autoEnabled) { post.status = "cancelled"; post.error = "Bị tắt trong lúc chuẩn bị"; await savePost(post); return { status: "disabled", post }; }

    const match = await meta.inChannel(ch, () => meta.checkTokenMatchesPage());
    if (!match.ok) {
      await notify("error", `Token sai Page – ${CHANNELS[ch].name}`, `${match.detail}
Sửa biến trên Vercel rồi Redeploy.`, `token-mismatch:${ch}`);
      return fail("failed", `Token không khớp Page: ${match.detail}`, { ...common, caption: composed.fullCaption, imageUrl: post.imageUrl });
    }
    const imageUrl = post.imageUrl;
    const extraImageUrls = post.extraImageUrls;
    const res = await meta.inChannel(ch, () => meta.schedulePhoto({ imageUrl, extraImageUrls, message: post.caption, publishAt: at }));
    post.fbPostId = res.fbPostId;
    post.status = "scheduled";
    post.error = undefined;
    await savePost(post);
    await rememberTopic(kind, pick.topic, pick.product?.id, composed.draft.body, pick.exhausted);
    const s2 = await getSettings();
    s2.lastPrepare = { ...(s2.lastPrepare ?? {}), [slot]: now() };
    await saveSettings(s2);
    await log("info", "prepare", `[${slot}] ${date} đã hẹn giờ trên Facebook (đã xác minh trong danh sách lên lịch, cách: ${res.method}): ${res.fbPostId}`, { topic: pick.topic.id });
    await notify("info", `Đã hẹn ${SLOTS[slot].label} ${date}`, `Tiêu đề: ${post.title}\nChủ đề: ${post.topicLabel}\nFacebook Post ID: ${res.fbPostId}\nGiờ đăng: ${at.toISOString()} (${date} ${String(SLOTS[slot].hour).padStart(2, "0")}:00 giờ VN)`);
    return { status: "scheduled", post };
  } catch (e) {
    const err = e as Error;
    if (e instanceof meta.MetaError && e.isTokenError) {
      await notify("error", "Token Facebook lỗi/hết hạn", `Meta trả lỗi ${e.code}: ${e.message}. Cần tạo lại Page Access Token.`, "token-error");
    }
    return fail("failed", `Lỗi: ${err.message}`);
  }
}

// ───────────────────────── Video đã dựng (Page Sống Khỏe) ─────────────────────────
interface VideoSlotArgs { slot: SlotId; ch: ChannelId; date: string; at: Date; at0: Date; dryRun: boolean }

/** Chuẩn bị 1 khung giờ VIDEO: lấy video kế tiếp trong hàng chờ, kiểm duyệt caption, kiểm tra link Drive, hẹn giờ trên Facebook. */
async function prepareVideoSlot(a: VideoSlotArgs): Promise<PrepareResult> {
  const { slot, ch, date, at, at0, dryRun } = a;
  const label = SLOTS[slot].label;
  const leadMin = (at.getTime() - at0.getTime()) / 60000;
  if (!dryRun && leadMin < MIN_LEAD_MIN) {
    await log("warn", "prepare", `[${slot}] Quá sát giờ (${Math.round(leadMin)} phút) – bỏ lượt ${date}`);
    await notify("warn", `Bỏ lượt ${label} ${date}`, `Cron chạy quá muộn (còn ${Math.round(leadMin)} phút). Hệ thống KHÔNG đăng bù.`, `late:${date}:${slot}`);
    return { status: "skipped", reason: "Quá sát giờ đăng" };
  }

  const lockKey = `slot:${date}:${slot}`;
  const postId = randomUUID();
  if (!dryRun && !(await getStore().setnx(lockKey, postId, 4 * 86400))) {
    await log("info", "prepare", `[${slot}] ${date} đã được chuẩn bị – bỏ qua (chống trùng)`);
    return { status: "duplicate", reason: "Khung giờ này đã có bài" };
  }
  if (!dryRun) await getStore().setnx(`lockat:${postId}`, at0.getTime(), 4 * 86400); // để nhận ra khoá bị bỏ dở

  const queue = await pendingVideos();
  if (!queue.length) {
    if (!dryRun) await getStore().del(lockKey); // hàng chờ trống là bình thường; khi có video mới, lượt sau sẽ nhận
    await log("info", "prepare", `[${slot}] ${date}: hàng chờ video trống – không có gì để đăng`);
    return { status: "skipped", reason: "Hàng chờ video trống (chưa có video mới)" };
  }

  const base: Post = {
    id: postId, slot, channel: ch, kind: "video", date, publishAt: at.toISOString(), status: "draft", dryRun,
    topicId: "", topicLabel: "", titles: [], title: "", caption: "", hashtags: [], claimIds: [],
    imageKind: "education", attempts: 0, complianceLog: [], createdAt: now(), updatedAt: now(),
  };
  const fail = async (status: "skipped" | "failed", reason: string, extra?: Partial<Post>): Promise<PrepareResult> => {
    const p: Post = { ...base, ...extra, status, error: reason };
    await savePost(p);
    if (!dryRun && !p.fbPostId) await getStore().del(lockKey);
    await log(status === "failed" ? "error" : "warn", "prepare", `[${slot}] ${date} ${status}: ${reason}`);
    if (!dryRun) await notify(status === "failed" ? "error" : "warn", `${status === "failed" ? "LỖI" : "Bỏ lượt"} ${label} ${date}`, reason, `${status}:${date}:${slot}`);
    return { status, post: p, reason };
  };

  let claimKey: string | null = null; // khoá giữ chỗ video đang được hẹn (chặn 2 lượt chạy song song cùng chọn 1 video)
  try {
    // Chọn video đầu hàng chờ có caption đạt kiểm duyệt; caption không đạt thì chặn video đó (kèm báo) rồi xét video kế tiếp
    let chosen: VideoEntry | null = null;
    let caption = "";
    let chk: { ok: boolean; detail: string } = { ok: false, detail: "" };
    let firstLinkFail: { v: VideoEntry; detail: string } | null = null;
    // Không cần theo thứ tự: khung trống thì lấy video MỚI NHẤT chưa lên lịch; video lỗi link/bị chặn thì bỏ qua, thử video khác
    for (const v of [...queue].reverse()) {
      const rule = checkContent({
        kind: "education", title: v.title, body: v.caption, hashtags: v.hashtags, approved: approvedClaims(), allowedClaimIds: [], recentCaptions: [],
      });
      if (rule.issues.length) {
        if (!dryRun) {
          await setVideoState(v.id, { status: "blocked", reason: rule.issues.join(" | "), at: now() });
          await notify("error", `Video bị chặn: ${v.fileName}`, `Caption không đạt kiểm duyệt nên video KHÔNG được đăng:\n${rule.issues.join("\n")}\nHãy nhờ Claude sửa caption rồi thêm lại.`, `vblocked:${v.id}`);
        }
        await log("warn", "prepare", `[${slot}] Video ${v.id} bị chặn: ${rule.issues.join(" | ")}`);
        continue;
      }
      // Video lỗi link (chưa chia sẻ / file đã xoá) KHÔNG được chặn cả hàng chờ: ghi nhận rồi thử video kế tiếp
      const probe = await checkVideoUrl(driveDirectUrl(v.driveFileId));
      if (!probe.ok) {
        firstLinkFail ??= { v, detail: probe.detail };
        const prev = await getVideoRec(v.id);
        if (!dryRun) await setVideoState(v.id, { status: "retry", attempts: (prev && prev.status === "retry" ? prev.attempts : 0) + 1, reason: probe.detail, at: now() });
        await log("warn", "prepare", `[${slot}] Video ${v.id} link không tải được (${probe.detail}) – thử video kế tiếp`);
        continue;
      }
      if (!dryRun && (await meta.inChannel(ch, () => meta.hasVideoWithTitle(v.title)))) {
        await setVideoState(v.id, { status: "scheduled", slot, date, fbVideoId: "", at: now() });
        await log("warn", "prepare", `[${slot}] Video ${v.id} đã có trên Page – không đăng lại`);
        continue;
      }
      if (!dryRun) {
        if (!(await getStore().setnx(`vclaim:${v.id}`, slot, 900))) { await log("info", "prepare", `[${slot}] Video ${v.id} đang được lượt khác hẹn – chọn video kế tiếp`); continue; }
        claimKey = `vclaim:${v.id}`;
      }
      chk = probe;
      chosen = v;
      caption = videoCaption(v);
      break;
    }
    if (!chosen && firstLinkFail) {
      const f = firstLinkFail;
      return fail("failed", `Link video không tải được (${f.v.fileName}): ${f.detail}. Kiểm tra file Drive đã chia sẻ "bất kỳ ai có link" và còn tồn tại; các video khác trong hàng chờ cũng lỗi.`, { videoId: f.v.id, driveFileId: f.v.driveFileId, topicId: f.v.id, topicLabel: f.v.fileName, title: f.v.title });
    }
    if (!chosen) {
      if (!dryRun) await getStore().del(lockKey);
      return dryRun ? { status: "skipped", reason: "Mọi video trong hàng chờ đều bị chặn kiểm duyệt" } : fail("skipped", "Mọi video trong hàng chờ đều bị chặn kiểm duyệt – cần sửa caption");
    }

    const fileUrl = driveDirectUrl(chosen.driveFileId);
    const common: Partial<Post> = { topicId: chosen.id, topicLabel: chosen.fileName, videoId: chosen.id, driveFileId: chosen.driveFileId, titles: [chosen.title], title: chosen.title, hashtags: chosen.hashtags, caption, attempts: 1, complianceLog: ["Caption video đạt bộ luật kiểm duyệt giáo dục"] };

    if (dryRun) {
      const post: Post = { ...base, ...common, status: "draft" } as Post;
      await savePost(post);
      return { status: "draft", post };
    }

    if (!(await getSettings()).autoEnabled) { await getStore().del(lockKey); return { status: "disabled", reason: "Bị tắt trong lúc chuẩn bị" }; }
    const match = await meta.inChannel(ch, () => meta.checkTokenMatchesPage());
    if (!match.ok) {
      await notify("error", `Token sai Page – ${CHANNELS[ch].name}`, `${match.detail}\nSửa biến trên Vercel rồi Redeploy.`, `token-mismatch:${ch}`);
      return fail("failed", `Token không khớp Page: ${match.detail}`, common);
    }

    const picked = chosen;
    const publicBase = env("PUBLIC_BASE_URL").replace(/\/$/, "");
    const coverUrl = publicBase ? `${publicBase}/covers/${picked.id}.jpg` : undefined;
    // Đánh dấu TRƯỚC khi gửi: máy chủ bị cắt ngang hay mất phản hồi thì video này cũng không bị gửi lần hai.
    await setVideoState(picked.id, { status: "scheduled", slot, date, fbVideoId: "", at: now() });
    let res: Awaited<ReturnType<typeof meta.scheduleVideo>>;
    try {
      res = await meta.inChannel(ch, () => meta.scheduleVideo({ fileUrl, description: caption, title: picked.title, publishAt: at, coverUrl }));
    } catch (e) {
      if (meta.isDefiniteRejection(e)) { await clearVideoState(picked.id); throw e; } // Facebook từ chối -> lượt sau thử lại được
      const reason = `Không rõ Facebook đã nhận video hay chưa (${(e as Error).message}). Hệ thống KHÔNG tự gửi lại để tránh đăng trùng – kiểm tra trong Meta Business Suite.`;
      await savePost({ ...base, ...common, status: "failed", error: reason } as Post); // giữ khoá khung giờ
      await log("error", "prepare", `[${slot}] ${date} ${reason}`);
      await notify("error", `Kiểm tra Facebook: ${label} ${date}`, `${picked.fileName}\n${reason}`, `vunknown:${picked.id}`);
      return { status: "failed", reason };
    }
    if (res.cover === "none") await log("warn", "prepare", `[${slot}] ${picked.id}: chưa gắn được ảnh bìa (thiếu public/covers/${picked.id}.jpg hoặc Facebook từ chối) – video dùng khung hình tự chọn`);
    // Facebook đã trả mã video -> coi là đã hẹn; chưa đọc lại được thì watchdog đối soát sau (không gửi lại)
    const stt = await meta.inChannel(ch, () => meta.getVideoState(res.videoId)).catch(() => null);
    if (!stt?.exists) await log("warn", "prepare", `[${slot}] ${picked.id}: chưa đọc lại được video ${res.videoId} trên Facebook`);

    const post: Post = { ...base, ...common, fbPostId: res.videoId, status: "scheduled" } as Post;
    await savePost(post);
    await setVideoState(picked.id, { status: "scheduled", slot, date, fbVideoId: res.videoId, at: now() });
    await mirrorToKtd([post], at0); // cùng video lên Khoẻ Trẻ Đẹp, trễ 10 phút
    await syncCrossPosts([post], at0); // TikTok qua Buffer (không ném lỗi; chưa cấu hình thì bỏ qua)
    const left = (await pendingVideos()).length;
    const s2 = await getSettings();
    s2.lastPrepare = { ...(s2.lastPrepare ?? {}), [slot]: now() };
    await saveSettings(s2);
    await log("info", "prepare", `[${slot}] ${date} đã hẹn video ${picked.fileName} (${chk.detail}): ${res.videoId}`);
    const hh = String(SLOTS[slot].hour).padStart(2, "0");
    const mm = String(SLOTS[slot].minute).padStart(2, "0");
    await notify(left ? "info" : "warn", `Đã hẹn ${label} ${date}`, `Video: ${picked.fileName}\nTiêu đề: ${picked.title}\nFacebook Video ID: ${res.videoId}\nGiờ đăng: ${date} ${hh}:${mm} giờ VN\n${left ? `Còn ${left} video trong hàng chờ.` : "⚠️ Hàng chờ video đã HẾT – hãy đưa video mới vào Drive để lượt sau có bài."}`);
    return { status: "scheduled", post };
  } catch (e) {
    const err = e as Error;
    if (e instanceof meta.MetaError && e.isTokenError) await notify("error", "Token Facebook lỗi/hết hạn", `Meta trả lỗi ${e.code}: ${e.message}.`, `token-error:${ch}`);
    return fail("failed", `Lỗi: ${err.message}`);
  } finally {
    if (claimKey) await getStore().del(claimKey);
  }
}

// ───────────────────────── Video đăng lại lên Khoẻ Trẻ Đẹp ─────────────────────────
const mirrorKey = (videoId: string) => `vktd:${videoId}`;
/** Bản đăng lại của video trên Page Khoẻ Trẻ Đẹp (bản chính là Page Sống Khỏe). */
const isMirror = (p: Post) => p.kind === "video" && p.channel === "ktd";
const postLabel = (p: Post) => (isMirror(p) ? `Khoẻ Trẻ Đẹp – Video (khung ${p.slot.slice(0, 2)}:${p.slot.slice(2)} +${KTD_VIDEO_DELAY_MIN} phút)` : SLOTS[p.slot].label);

/**
 * Mỗi video đã hẹn trên Sống Khỏe được hẹn thêm trên Khoẻ Trẻ Đẹp, trễ 10 phút. Mỗi video chỉ đăng lại đúng 1 lần.
 * TikTok/YouTube là tài khoản chung nên không đăng thêm. Không ném lỗi: bản chính đã hẹn xong.
 */
export async function mirrorToKtd(posts: Post[], at0: Date = new Date()): Promise<string[]> {
  const out: string[] = [];
  if (!channelConfigured("ktd") || !(await getSettings()).autoEnabled) return out;
  for (const src of posts) {
    if (src.kind !== "video" || src.channel !== "sk" || src.status !== "scheduled" || src.dryRun || !src.videoId || !src.driveFileId) continue;
    const when = new Date(Date.parse(src.publishAt) + KTD_VIDEO_DELAY_MIN * 60000);
    if ((when.getTime() - at0.getTime()) / 60000 < MIN_LEAD_MIN) continue; // đã qua giờ: không đăng bù
    const key = mirrorKey(src.videoId);
    if (!(await getStore().setnx(key, when.toISOString(), 60 * 86400))) continue;
    const post: Post = { ...src, id: randomUUID(), channel: "ktd", publishAt: when.toISOString(), status: "scheduled", fbPostId: undefined, fbPermalink: undefined, error: undefined, createdAt: now(), updatedAt: now() };
    try {
      const match = await meta.inChannel("ktd", () => meta.checkTokenMatchesPage());
      if (!match.ok) throw new meta.MetaError(190, undefined, match.detail);
      if (await meta.inChannel("ktd", () => meta.hasVideoWithTitle(src.title))) { out.push(`${src.videoId}: đã có trên Khoẻ Trẻ Đẹp`); continue; }
      const publicBase = env("PUBLIC_BASE_URL").replace(/\/$/, "");
      const res = await meta.inChannel("ktd", () => meta.scheduleVideo({
        fileUrl: driveDirectUrl(src.driveFileId!), description: src.caption, title: src.title, publishAt: when,
        coverUrl: publicBase ? `${publicBase}/covers/${src.videoId}.jpg` : undefined,
      }));
      post.fbPostId = res.videoId;
      await savePost(post);
      await log("info", "mirror", `Khoẻ Trẻ Đẹp: đã hẹn ${src.topicLabel} lúc ${when.toISOString()}: ${res.videoId}`);
      out.push(`Khoẻ Trẻ Đẹp ${src.slot} ${src.date}: đã hẹn`);
    } catch (e) {
      const msg = (e as Error).message;
      // Facebook từ chối rõ ràng hoặc lỗi token -> lượt sau thử lại; không rõ đã nhận hay chưa -> KHÔNG gửi lại
      const retry = meta.isDefiniteRejection(e) || (e instanceof meta.MetaError && e.isTokenError);
      if (retry) await getStore().del(key);
      await savePost({ ...post, status: "failed", error: msg });
      await log("error", "mirror", `Khoẻ Trẻ Đẹp: không hẹn được ${src.topicLabel}: ${msg}`);
      await notify("error", `Video chưa lên Khoẻ Trẻ Đẹp: ${src.topicLabel}`, retry ? `${msg}\nHệ thống sẽ thử lại.` : `${msg}\nKhông rõ Facebook đã nhận chưa – kiểm tra trong Meta Business Suite.`, `mirror:${src.videoId}`);
      out.push(`Khoẻ Trẻ Đẹp ${src.slot} ${src.date}: lỗi ${msg}`);
    }
  }
  return out;
}

/**
 * Đăng bù video cũ (82–104) lên Khoẻ Trẻ Đẹp: mỗi video 1 lần, vào các khung 08:00/14:00/20:00 giờ VN từ ngày mai.
 * Mỗi lượt hẹn tối đa vài video để không quá thời gian chạy. Không ném lỗi.
 */
export async function backfillKtd(at: Date = new Date()): Promise<string[]> {
  const out: string[] = [];
  if (!channelConfigured("ktd") || !(await getSettings()).autoEnabled) return out;
  const cands = loadQueue().filter((v) => { const n = Number(v.id.split("-").pop()); return n >= KTD_BACKFILL_FROM && n <= KTD_BACKFILL_TO; });
  const store = getStore();
  let done = 0;
  for (const v of cands) {
    if (done >= KTD_BACKFILL_PER_RUN) break;
    if (await store.get(mirrorKey(v.id))) continue;
    // khung trống kế tiếp
    let when: Date | null = null;
    for (let d = 0; d < 40 && !when; d++) {
      for (const h of KTD_BACKFILL_HOURS) {
        const day = ictParts(new Date(at.getTime() + d * 86400000)).date;
        const cand = new Date(`${day}T${String(h).padStart(2, "0")}:00:00+07:00`);
        if (cand.getTime() - at.getTime() < 60 * 60000) continue;
        if (await store.get(`kbf:${cand.toISOString()}`)) continue;
        when = cand; break;
      }
    }
    if (!when) { out.push("Khoẻ Trẻ Đẹp: hết khung đăng bù"); break; }
    if (!(await store.setnx(`kbf:${when.toISOString()}`, v.id, 60 * 86400))) continue;
    if (!(await store.setnx(mirrorKey(v.id), when.toISOString(), 60 * 86400))) { await store.del(`kbf:${when.toISOString()}`); continue; }
    const date = ictParts(when).date;
    const post: Post = {
      id: randomUUID(), slot: "0915", channel: "ktd", kind: "video", date, publishAt: when.toISOString(), status: "scheduled", dryRun: false,
      topicId: v.id, topicLabel: v.title, titles: [v.title], title: v.title, caption: videoCaption(v), hashtags: v.hashtags, claimIds: [],
      imageKind: "education", videoId: v.id, driveFileId: v.driveFileId, attempts: 0, complianceLog: [], createdAt: now(), updatedAt: now(),
    };
    try {
      const match = await meta.inChannel("ktd", () => meta.checkTokenMatchesPage());
      if (!match.ok) throw new meta.MetaError(190, undefined, match.detail);
      if (await meta.inChannel("ktd", () => meta.hasVideoWithTitle(v.title))) { out.push(`${v.id}: đã có trên Khoẻ Trẻ Đẹp`); continue; }
      const publicBase = env("PUBLIC_BASE_URL").replace(/\/$/, "");
      const res = await meta.inChannel("ktd", () => meta.scheduleVideo({
        fileUrl: driveDirectUrl(v.driveFileId), description: videoCaption(v), title: v.title, publishAt: when!,
        coverUrl: publicBase ? `${publicBase}/covers/${v.id}.jpg` : undefined,
      }));
      post.fbPostId = res.videoId;
      await savePost(post);
      done++;
      await log("info", "mirror", `Khoẻ Trẻ Đẹp: đăng bù ${v.id} lúc ${when.toISOString()}: ${res.videoId}`);
      out.push(`Khoẻ Trẻ Đẹp ${date} ${String(ictParts(when).hour).padStart(2, "0")}:00: đã hẹn đăng bù ${v.id}`);
    } catch (e) {
      const msg = (e as Error).message;
      const retry = meta.isDefiniteRejection(e) || (e instanceof meta.MetaError && e.isTokenError);
      if (retry) { await store.del(mirrorKey(v.id)); await store.del(`kbf:${when.toISOString()}`); }
      await savePost({ ...post, status: "failed", error: msg });
      await log("error", "mirror", `Khoẻ Trẻ Đẹp: không đăng bù được ${v.id}: ${msg}`);
      out.push(`Khoẻ Trẻ Đẹp đăng bù ${v.id}: lỗi ${msg}`);
      break;
    }
  }
  return out;
}

// ───────────────────────── Đăng thử (cần xác nhận của chủ page) ─────────────────────────
export async function publishTestPost(id: string): Promise<Post> {
  const p = await getPost(id);
  if (!p) throw new Error("Không thấy bài");
  if (p.status !== "draft") throw new Error("Chỉ đăng thử được bản nháp đã đạt kiểm duyệt");
  if (!p.imageUrl) throw new Error("Thiếu PUBLIC_BASE_URL");
  const imageUrl = p.imageUrl;
  const res = await meta.inChannel(p.channel, () => meta.publishPhotoNow({ imageUrl, message: p.caption }));
  p.fbPostId = res.fbPostId;
  p.status = "posted";
  p.dryRun = false;
  await savePost(p);
  const st = await getSettings();
  st.testPostOkAt = now();
  await saveSettings(st);
  await log("info", "test-post", `Đăng thử thành công: ${res.fbPostId}`);
  return p;
}

// ───────────────────────── Tắt tự động: huỷ bài đã hẹn ─────────────────────────
export async function cancelScheduled(): Promise<number> {
  const posts = await listPosts(60);
  let n = 0;
  for (const p of posts) {
    if (p.status === "scheduled" && new Date(p.publishAt).getTime() > Date.now() && p.fbPostId) {
      try { const fid = p.fbPostId; await meta.inChannel(p.channel, () => meta.deleteRemote(fid)); p.status = "cancelled"; await savePost(p); n++; if (isMirror(p)) { await getStore().del(mirrorKey(p.videoId!)); continue; } await getStore().del(`slot:${p.date}:${p.slot}`); if (p.kind === "video" && p.videoId) { await clearVideoState(p.videoId); await removeCrossPosts(p.videoId, p.topicLabel); } }
      catch (e) { await log("error", "cancel", `Không huỷ được ${p.fbPostId}: ${(e as Error).message}`); }
    }
  }
  await cancelYoutube();
  return n;
}

/** Huỷ MỌI video đã hẹn giờ (chưa đến giờ) rồi để fillVideoSlots xếp lại theo hàng chờ hiện tại. */
export async function resetVideoSchedule(): Promise<string[]> {
  const out: string[] = [];
  const posts = await listPosts(60);
  for (const p of posts) {
    if (p.kind === "video" && p.status === "scheduled" && p.fbPostId && new Date(p.publishAt).getTime() > Date.now() + 5 * 60000) {
      try {
        const fid = p.fbPostId;
        await meta.inChannel(p.channel, () => meta.deleteRemote(fid));
        p.status = "cancelled"; await savePost(p);
        if (isMirror(p)) { await getStore().del(mirrorKey(p.videoId!)); out.push(`Đã huỷ Khoẻ Trẻ Đẹp ${p.slot} ${p.date}: ${p.topicLabel}`); continue; }
        await getStore().del(`slot:${p.date}:${p.slot}`);
        if (p.videoId) { await clearVideoState(p.videoId); await removeCrossPosts(p.videoId, p.topicLabel); }
        out.push(`Đã huỷ ${p.slot} ${p.date}: ${p.topicLabel}`);
      } catch (e) { out.push(`KHÔNG huỷ được ${p.slot} ${p.date} (${p.fbPostId}): ${(e as Error).message}`); }
    }
  }
  return out;
}

// ───────────────────────── Watchdog: đối soát, token, cảnh báo ─────────────────────────
const FILL_BUDGET_MS = 180_000;
const ABANDONED_AFTER_MS = 6 * 60000; // dài hơn thời gian chạy tối đa của máy chủ (300 giây)

/**
 * Khoá khung giờ còn đó nhưng không có bài nào được lưu = lượt chuẩn bị bị máy chủ cắt ngang.
 * Chỉ mở khoá khi đã quá thời gian chạy tối đa VÀ Facebook không có bài nào đang hẹn đúng giờ đó (tránh đăng trùng).
 */
async function releaseAbandonedLock(lockKey: string, postId: string, ch: ChannelId, when: Date, at: Date): Promise<boolean> {
  if (await getPost(postId)) return false;
  const started = await getStore().get<number>(`lockat:${postId}`);
  if (started && at.getTime() - started < ABANDONED_AFTER_MS) return false;
  try {
    const list = await meta.inChannel(ch, () => meta.listScheduled());
    const ms = (v: number | string | undefined) => (v === undefined ? NaN : /^\d+$/.test(String(v)) ? Number(v) * 1000 : Date.parse(String(v)));
    if (list.some((x) => Math.abs(ms(x.scheduled_publish_time) - when.getTime()) < 60000)) {
      await notify("warn", "Facebook có bài hẹn mà hệ thống chưa ghi nhận", `Khung ${when.toISOString()}: lượt chuẩn bị bị ngắt sau khi đã gửi lên Facebook. Kiểm tra trong Meta Business Suite.`, `orphan:${lockKey}`);
      return false;
    }
  } catch (e) {
    await log("warn", "prepare", `Không kiểm tra được lịch Facebook cho ${lockKey}: ${(e as Error).message}`);
    return false;
  }
  await getStore().del(lockKey);
  await log("warn", "prepare", `Mở khoá bị bỏ dở ${lockKey}`);
  return true;
}

/**
 * Lấp lịch video: với mỗi khung video SẮP TỚI (trong 24h) chưa có lượt chuẩn bị, lấy video chưa lên lịch kế tiếp trong hàng chờ
 * (đúng thứ tự tải lên) và hẹn giờ. Duyệt theo thứ tự thời gian nên video cũ nhất vào khung gần nhất. Khung đã có video thì bỏ qua.
 */
export async function fillVideoSlots(at: Date = new Date()): Promise<string[]> {
  const startedAt = Date.now();
  const out: string[] = [];
  const settings = await getSettings();
  if (!settings.autoEnabled) return ["Chế độ tự động đang TẮT"];
  const slots = ALL_SLOTS.filter((s) => SLOTS[s].kind === "video" && channelConfigured(SLOTS[s].channel))
    .map((s) => ({ s, ...nextSlotInstant(at, s) }))
    .sort((a, b) => a.at.getTime() - b.at.getTime());
  for (const { s, date, at: when } of slots) {
    const lockKey = `slot:${date}:${s}`;
    const held = await getStore().get<string>(lockKey);
    if (held) {
      if (!(await releaseAbandonedLock(lockKey, held, SLOTS[s].channel, when, at))) { out.push(`${s} ${date}: đã có video`); continue; }
      out.push(`${s} ${date}: lượt trước bị ngắt giữa chừng, chưa có video – xếp lại`);
    }
    if ((when.getTime() - at.getTime()) / 60000 < MIN_LEAD_MIN) { out.push(`${s} ${date}: quá sát giờ`); continue; }
    if (!(await pendingVideos()).length) { out.push("Hàng chờ video trống"); break; }
    // Dừng sớm trước khi máy chủ cắt ngang (tối đa 300 giây); khung còn lại để lượt sau
    if (Date.now() - startedAt > FILL_BUDGET_MS) { out.push("Gần hết thời gian chạy – khung còn lại sẽ được xếp ở lượt sau"); break; }
    try {
      const r = await prepareSlot({ slot: s, now: at });
      out.push(`${s} ${date}: ${r.status}${r.reason ? " – " + r.reason : ""}`);
    } catch (e) { out.push(`${s} ${date}: lỗi ${(e as Error).message}`); }
  }
  out.push(...(await mirrorToKtd(await listPosts(60), at)));
  out.push(...(await backfillKtd(at)));
  out.push(...(await syncCrossPosts(await listPosts(60), at)));
  out.push(...(await fillYoutubeSlots(at)));
  out.push(...(await backfillTiktok(at)));
  return out;
}

export async function watchdog(at: Date = new Date()) {
  const report: string[] = [];
  // 1) Token từng Page đã cấu hình
  for (const ch of Object.keys(CHANNELS) as ChannelId[]) {
    if (!channelConfigured(ch)) continue;
    const nm = CHANNELS[ch].name;
    try {
      const t = await meta.inChannel(ch, () => meta.tokenHealth());
      if (!t.valid) { report.push(`Token ${nm} KHÔNG hợp lệ`); await notify("error", `Token Facebook không hợp lệ – ${nm}`, t.note ?? "Hãy tạo lại Page Access Token.", `token-invalid:${ch}`); }
      else if (t.daysLeft !== null && t.daysLeft <= 7) { report.push(`Token ${nm} còn ${t.daysLeft} ngày`); await notify("warn", `Token Facebook sắp hết hạn – ${nm}`, `Còn ${t.daysLeft} ngày.`, `token-expiring:${ch}`); }
      else {
        const m = await meta.inChannel(ch, () => meta.checkTokenMatchesPage());
        if (!m.ok) { report.push(`Token ${nm} SAI PAGE`); await notify("error", `Token sai Page – ${nm}`, `${m.detail}
Sửa biến trên Vercel rồi Redeploy.`, `token-mismatch:${ch}`); }
        else report.push(`Token ${nm} ổn`);
      }
    } catch (e) { report.push(`Không kiểm tra được token ${nm}: ${(e as Error).message}`); }
  }

  // 2) Đối soát bài đã hẹn
  const posts = await listPosts(40);
  for (const p of posts) {
    if (!p.fbPostId) continue;
    const due = new Date(p.publishAt).getTime();
    // Bài đang hẹn đã quá giờ, HOẶC bài bị đánh "thất bại" trong 72h qua (có thể do báo nhầm trước đây) -> đối soát lại
    const recheckFailed = p.status === "failed" && at.getTime() - due < 72 * 3600000;
    if (p.status !== "scheduled" && !recheckFailed) continue;
    if (due > at.getTime()) continue;
    try {
      const fid = p.fbPostId;
      if (p.kind === "video") {
        const v = await meta.inChannel(p.channel, () => meta.getVideoState(fid));
        if (v.exists && v.published) {
          p.status = "posted"; p.fbPermalink = v.permalink; p.error = undefined; await savePost(p);
          if (p.videoId && !isMirror(p)) await setVideoState(p.videoId, { status: "posted", fbVideoId: fid, permalink: v.permalink, at: now() });
          report.push(`Đã đăng video ${p.slot} ${p.date}`);
          await notify("info", `Đã đăng ${postLabel(p)} ${p.date}`, `${p.title}\nVideo ID: ${fid}${v.permalink ? "\n" + v.permalink : ""}`);
        } else if (v.error || !v.exists || at.getTime() - due > 30 * 60000) {
          p.status = "failed"; p.error = v.error ?? (v.exists ? "Quá giờ 30 phút mà Facebook chưa đăng video" : "Video hẹn giờ không còn trên Facebook"); await savePost(p);
          // KHÔNG đưa về hàng chờ: Facebook có thể vẫn đăng muộn, gửi lại sẽ bị trùng
          report.push(`THẤT BẠI video ${p.slot} ${p.date}`);
          await notify("error", `Đăng video thất bại ${postLabel(p)} ${p.date}`, `${p.error}\nVideo ID: ${fid}. Hệ thống KHÔNG tự gửi lại video này để tránh đăng trùng; kiểm tra trong Meta Business Suite.`, `postfail:${p.id}`);
        }
        continue;
      }
      const r = await meta.inChannel(p.channel, () => meta.findRemotePost(fid, { title: p.title, publishAt: p.publishAt }));
      if (r.exists && r.published) {
        const wasFailed = p.status === "failed";
        p.status = "posted"; p.fbPermalink = r.permalink; p.error = undefined; if (r.postId) p.fbPostId = r.postId; await savePost(p);
        report.push(`Đã đăng ${p.slot} ${p.date}`);
        await log("info", "watchdog", `Xác nhận đã đăng ${p.fbPostId}${wasFailed ? " (sửa báo nhầm thất bại)" : ""}`);
        await notify("info", `Đã đăng ${SLOTS[p.slot].label} ${p.date}${wasFailed ? " (cảnh báo thất bại trước đó là báo nhầm)" : ""}`, `${p.title}\nPost ID: ${p.fbPostId}${r.permalink ? "\n" + r.permalink : ""}`);
      } else if (recheckFailed || r.unknown) {
        continue; // không chắc chắn -> không báo thêm lỗi, đợi lượt sau
      } else if (at.getTime() - due > 20 * 60000) {
        p.status = "failed"; p.error = r.exists ? "Quá giờ 20 phút mà Facebook chưa đăng" : "Bài hẹn giờ không còn trên Facebook"; await savePost(p);
        report.push(`THẤT BẠI ${p.slot} ${p.date}`);
        await notify("error", `Đăng thất bại ${SLOTS[p.slot].label} ${p.date}`, `${p.error}\nPost ID: ${p.fbPostId}. Hệ thống KHÔNG tự đăng bù.`, `postfail:${p.id}`);
      }
    } catch (e) { report.push(`Lỗi đối soát ${p.fbPostId}: ${(e as Error).message}`); }
  }

  // 2b) Tự lấp lịch video cho các khung sắp tới (phòng khi cron chuẩn bị không chạy/bị lỗi)
  try { for (const l of await fillVideoSlots(at)) report.push(`Lấp lịch video: ${l}`); } catch (e) { report.push(`Lỗi lấp lịch video: ${(e as Error).message}`); }

  // 3) Phát hiện hệ thống bỏ lỡ khâu chuẩn bị: khung giờ sắp tới < 3h mà chưa có bài
  const settings = await getSettings();
  if (settings.autoEnabled) {
    for (const slot of ALL_SLOTS) {
      if (!channelConfigured(SLOTS[slot].channel)) continue;
      if (SLOTS[slot].kind === "video" && !(await pendingVideos()).length) continue; // hàng chờ trống là bình thường
      const { date, at: when } = nextSlotInstant(at, slot);
      const hours = (when.getTime() - at.getTime()) / 3600000;
      if (hours < 3 && !(await getStore().get(`slot:${date}:${slot}`))) {
        report.push(`Chưa có bài cho ${slot} ${date}`);
        await notify("error", `Chưa có bài cho ${SLOTS[slot].label} ${date}`, "Cron chuẩn bị chưa chạy hoặc bị lỗi. Kiểm tra Vercel > Logs. Hệ thống sẽ không đăng bù.", `missing:${date}:${slot}`);
      }
    }
  }
  await getStore().set("heartbeat", { at: now(), report });
  await log("info", "watchdog", report.join(" · ") || "ok");
  return report;
}

export function describeNow() { const p = ictParts(new Date()); return `${p.date} ${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")} (giờ VN)`; }
export { productById };
