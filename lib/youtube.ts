/**
 * Đăng video lên YouTube THẲNG bằng YouTube Data API v3 (không qua Zapier/Buffer).
 * Cần 3 biến môi trường: YT_CLIENT_ID, YT_CLIENT_SECRET, YT_REFRESH_TOKEN (quyền https://www.googleapis.com/auth/youtube).
 *
 * - Tải lên theo từng đoạn (resumable upload): Drive -> Vercel -> YouTube, trạng thái lưu trong store,
 *   hết thời gian một lượt thì lượt cron sau tiếp tục đúng chỗ cũ (không tải lại từ đầu, không đăng trùng).
 * - Hạn mức: ngày VN từ 11:00 được 1 video, từ 19:00 được 2 video. Mỗi video chỉ một bản ghi `yta:done:{id}`.
 * - Chọn video cũ nhất trong hàng chờ chưa lên YouTube; bỏ qua video đã có (danh sách + đối chiếu tiêu đề trên kênh).
 * Chưa đặt đủ 3 biến => toàn bộ phần này tự bỏ qua.
 */
import { approvedClaims } from "./catalog";
import { checkContent } from "./compliance";
import { YT_ALREADY_POSTED, YT_HOLD, YT_QUEUE_FROM, env, ictParts } from "./config";
import { log } from "./log";
import { notify } from "./notify";
import { getStore } from "./store";
import { driveDirectUrl, getVideoState, loadQueue, videoCaption } from "./videos";

const CHUNK = 16 * 1024 * 1024; // bội số của 256 KB theo yêu cầu YouTube
const BUDGET_MS = 240_000; // máy chủ cắt ở 300 giây
const DEADLINE_HOURS = [11, 19]; // giờ VN mở hạn mức 1 và 2 video trong ngày

export const youtubeApiConfigured = () => !!(env("YT_CLIENT_ID") && env("YT_CLIENT_SECRET") && env("YT_REFRESH_TOKEN"));

interface Job { id: string; session: string; size: number; offset: number; startedAt: string; title: string }
const jobKey = "yta:job";
const doneKey = (id: string) => `yta:done:${id}`;
const countKey = (date: string) => `yta:count:${date}`;

async function accessToken(): Promise<string> {
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: env("YT_CLIENT_ID"), client_secret: env("YT_CLIENT_SECRET"), refresh_token: env("YT_REFRESH_TOKEN"), grant_type: "refresh_token" }),
    signal: AbortSignal.timeout(20000),
  });
  const j = (await r.json().catch(() => ({}))) as { access_token?: string; error?: string; error_description?: string };
  if (!r.ok || !j.access_token) throw new Error(`Google OAuth ${r.status}: ${j.error ?? ""} ${j.error_description ?? ""}`.trim());
  return j.access_token;
}

/** Tiêu đề các video đang có trên kênh (playlist "uploads", 1 đơn vị hạn mức/trang) để không đăng trùng. */
async function channelTitles(token: string): Promise<Set<string>> {
  const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
  const titles = new Set<string>();
  const ch = await fetch("https://www.googleapis.com/youtube/v3/channels?part=contentDetails&mine=true", { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20000) });
  const cj = (await ch.json().catch(() => ({}))) as { items?: { contentDetails?: { relatedPlaylists?: { uploads?: string } } }[]; error?: { message?: string } };
  const pl = cj.items?.[0]?.contentDetails?.relatedPlaylists?.uploads;
  if (!ch.ok || !pl) throw new Error(`Không đọc được kênh YouTube: ${cj.error?.message ?? ch.status}`);
  let page = "";
  for (let i = 0; i < 4; i++) { // 200 video gần nhất là đủ
    const r = await fetch(`https://www.googleapis.com/youtube/v3/playlistItems?part=snippet&maxResults=50&playlistId=${pl}${page ? "&pageToken=" + page : ""}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20000) });
    const j = (await r.json().catch(() => ({}))) as { items?: { snippet?: { title?: string } }[]; nextPageToken?: string };
    if (!r.ok) throw new Error(`Không đọc được danh sách video kênh: HTTP ${r.status}`);
    for (const it of j.items ?? []) if (it.snippet?.title) titles.add(norm(it.snippet.title));
    if (!j.nextPageToken) break;
    page = j.nextPageToken;
  }
  return new Set([...titles]);
}
const normTitle = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

async function openSession(token: string, v: { title: string; description: string }, size: number): Promise<string> {
  const r = await fetch("https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json; charset=UTF-8", "X-Upload-Content-Length": String(size), "X-Upload-Content-Type": "video/mp4" },
    body: JSON.stringify({
      snippet: { title: v.title.slice(0, 100), description: v.description, categoryId: "26" },
      status: { privacyStatus: "public", selfDeclaredMadeForKids: false },
    }),
    signal: AbortSignal.timeout(30000),
  });
  const loc = r.headers.get("location");
  if (!r.ok || !loc) throw new Error(`YouTube không mở được phiên tải lên: HTTP ${r.status} ${(await r.text().catch(() => "")).slice(0, 200)}`);
  return loc;
}

async function driveSize(url: string): Promise<number> {
  const r = await fetch(url, { headers: { Range: "bytes=0-0" }, signal: AbortSignal.timeout(30000) });
  const m = /\/(\d+)$/.exec(r.headers.get("content-range") ?? "");
  await r.arrayBuffer().catch(() => null);
  if (r.status !== 206 || !m) throw new Error(`Link Drive không trả về dung lượng (HTTP ${r.status})`);
  return Number(m[1]);
}

/** Tải tiếp từ job.offset; trả về id video YouTube khi xong, hoặc null nếu còn dở. */
async function pump(job: Job, url: string, token: string): Promise<string | null> {
  const t0 = Date.now();
  while (job.offset < job.size) {
    if (Date.now() - t0 > BUDGET_MS - 60_000) return null; // chừa thời gian cho đoạn cuối
    const end = Math.min(job.offset + CHUNK, job.size) - 1;
    const dr = await fetch(url, { headers: { Range: `bytes=${job.offset}-${end}` }, signal: AbortSignal.timeout(90_000) });
    if (dr.status !== 206 && dr.status !== 200) throw new Error(`Drive trả HTTP ${dr.status} khi đọc đoạn ${job.offset}`);
    const buf = Buffer.from(await dr.arrayBuffer());
    if (buf.length !== end - job.offset + 1) throw new Error(`Drive trả sai độ dài đoạn (${buf.length})`);
    const ur = await fetch(job.session, {
      method: "PUT",
      headers: { "Content-Length": String(buf.length), "Content-Range": `bytes ${job.offset}-${end}/${job.size}`, "Content-Type": "video/mp4" },
      body: buf,
      signal: AbortSignal.timeout(120_000),
    });
    if (ur.status === 308) {
      const m = /bytes=0-(\d+)/.exec(ur.headers.get("range") ?? "");
      job.offset = m ? Number(m[1]) + 1 : job.offset;
      await getStore().set(jobKey, job);
      continue;
    }
    if (ur.status === 200 || ur.status === 201) {
      const j = (await ur.json().catch(() => ({}))) as { id?: string };
      if (!j.id) throw new Error("YouTube báo xong nhưng không trả id video");
      return j.id;
    }
    throw new Error(`YouTube nhận đoạn ${job.offset} lỗi HTTP ${ur.status} ${(await ur.text().catch(() => "")).slice(0, 200)}`);
  }
  return null;
}

/** Số video được phép đã đăng trong ngày VN tại thời điểm `now`. */
export const youtubeAllowed = (now: Date): number => DEADLINE_HOURS.filter((h) => ictParts(now).hour >= h).length;

/** Một lượt: tiếp tục việc dở hoặc bắt đầu video mới nếu còn hạn mức. Không bao giờ ném lỗi. */
export async function runYoutube(now: Date = new Date()): Promise<string[]> {
  if (!youtubeApiConfigured()) return [];
  const out: string[] = [];
  const store = getStore();
  const date = ictParts(now).date;
  try {
    let job = await store.get<Job>(jobKey);
    let token = await accessToken();
    let video = job ? loadQueue().find((x) => x.id === job!.id) : undefined;

    if (!job) {
      const done = (await store.get<number>(countKey(date))) ?? 0;
      if (done >= youtubeAllowed(now)) return [`YouTube: chưa tới giờ hoặc đã đủ ${done} video hôm nay`];
      const posted = new Set(YT_ALREADY_POSTED);
      const onChannel = await channelTitles(token);
      const queue = loadQueue().filter((v) => Date.parse(v.createdTime) >= Date.parse(YT_QUEUE_FROM) && !posted.has(v.id) && !YT_HOLD.includes(v.id) && !onChannel.has(normTitle(v.title)));
      queue.sort((a, b) => Date.parse(a.createdTime) - Date.parse(b.createdTime));
      for (const v of queue) {
        if (await store.get(doneKey(v.id))) continue;
        if ((await getVideoState(v.id))?.status === "blocked") continue;
        const rule = checkContent({ kind: "education", title: v.title, body: v.caption, hashtags: v.hashtags, approved: approvedClaims(), allowedClaimIds: [], recentCaptions: [] });
        if (rule.issues.length) { await log("warn", "youtube", `Bỏ qua ${v.id}: ${rule.issues.join(" | ")}`); continue; }
        video = v;
        break;
      }
      if (!video) return [...out, "YouTube: không còn video nào chưa đăng"];
      const url = driveDirectUrl(video.driveFileId);
      const size = await driveSize(url);
      const session = await openSession(token, { title: video.title, description: videoCaption(video).slice(video.title.length + 2) }, size);
      job = { id: video.id, session, size, offset: 0, startedAt: now.toISOString(), title: video.title };
      await store.set(jobKey, job);
      out.push(`YouTube: bắt đầu tải ${video.fileName} (${Math.round(size / 1048576)} MB)`);
    }
    if (!video) { await store.del(jobKey); return [...out, "YouTube: video của việc dở không còn trong hàng chờ – bỏ việc"]; }

    // phiên tải lên YouTube sống 1 tuần; quá 6 ngày thì bỏ để mở lại
    if (Date.parse(job.startedAt) < now.getTime() - 6 * 86400000) { await store.del(jobKey); return [...out, "YouTube: phiên tải quá cũ, sẽ mở lại"]; }

    let ytId: string | null = null;
    try {
      ytId = await pump(job, driveDirectUrl(video.driveFileId), token);
    } catch (e) {
      token = await accessToken().catch(() => token); // thử làm mới token cho lượt sau
      throw e;
    }
    if (!ytId) {
      await store.set(jobKey, job);
      out.push(`YouTube: đã tải ${Math.round((job.offset / job.size) * 100)}% ${video.fileName}, lượt sau tiếp tục`);
      return out;
    }
    await store.set(doneKey(video.id), { ytId, at: now.toISOString() });
    await store.set(countKey(date), ((await store.get<number>(countKey(date))) ?? 0) + 1);
    await store.del(jobKey);
    out.push(`Đã đăng YouTube ${video.fileName}: https://youtu.be/${ytId}`);
    await log("info", "youtube", `Đã đăng YouTube ${video.fileName} (${ytId})`);
    await notify("info", "Đã đăng YouTube", `${video.title}\nhttps://youtu.be/${ytId}\nThêm "${video.id.split("-").pop()}" vào YT_ALREADY_POSTED trong lib/config.ts cho gọn.`, `yt-done:${video.id}`);
  } catch (e) {
    const msg = (e as Error).message;
    out.push(`YouTube lỗi: ${msg}`);
    await log("error", "youtube", msg);
    await notify("error", "YouTube đăng lỗi", `${msg}\nLượt sau sẽ thử lại (tiếp tục đoạn dở nếu có).`, "yt-api-fail");
  }
  return out;
}
