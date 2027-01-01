/**
 * Tự soạn bài chữ hằng ngày (Sống Khỏe 6 bài + Khoẻ Trẻ Đẹp 3 bài) bằng Claude, thay cho tác vụ soạn trên máy chủ page.
 * Bài qua đúng bộ kiểm tra của scripts/check-dailyposts (lib/dailycheck.ts) rồi lưu Redis `gp:<kênh>:<ngày>`.
 * Nếu content/dailyposts*.json đã có bài của ngày đó thì KHÔNG soạn (bài soạn tay luôn được ưu tiên).
 */
import { askClaude } from "./llm";
import { DAILY_POST_HOURS, ictParts, isMockLLM, type ChannelId } from "./config";
import { checkDailyPosts } from "./dailycheck";
import { dailyPostsFor, genKey, preloadGenerated, setGenerated, type DailyPost } from "./dailyposts";
import { log } from "./log";
import { notify } from "./notify";
import { getStore } from "./store";
import postsFile from "../content/dailyposts.json";
import ktdFile from "../content/dailyposts-ktd.json";

const ALL = { sk: postsFile, ktd: ktdFile } as unknown as Record<ChannelId, Record<string, DailyPost[]>>;
const MAX_TRIES = 3;

const SYSTEM = `Bạn viết bài đăng Facebook ngắn về thói quen sống khoẻ cho người Việt trung niên – cao tuổi. Giọng ấm áp, gần gũi, xưng "anh chị". Chỉ trả về MỘT đối tượng JSON, không kèm chữ nào khác.
LUẬT CỨNG:
- message: một câu mở đầu TỐI ĐA 120 ký tự, gợi mở, KẾT THÚC bằng emoji 👇.
- comments: đúng 5 bình luận giải thích, mỗi bình luận 1–3 câu; bình luận thứ 5 là câu hỏi mời anh chị chia sẻ, kết bằng "cho Việt Đức nhé".
- Chỉ nói về thói quen sinh hoạt, ăn uống, vận động, chăm da nhẹ nhàng. KHÔNG nhắc tên sản phẩm, thành phần, thực phẩm chức năng, thuốc; KHÔNG hứa chữa bệnh hay công dụng; KHÔNG nêu tên bệnh; KHÔNG dùng số phần trăm hay số liệu; KHÔNG dùng lời chứng thực, KHÔNG dùng các từ "khỏi", "chữa", "điều trị", "đặc trị".
- Nếu nhắc vận động hoặc thức uống, thêm ý "nếu thấy không khoẻ nên hỏi ý kiến bác sĩ" ở một bình luận.
- Mỗi bài một chủ đề khác hẳn nhau và khác các câu đã đăng gần đây. Tiếng Việt chuẩn, đủ dấu.`;

function prompt(date: string, want: { sk: number; ktd: number }, recent: string[], issues: string[]): string {
  return `Soạn bài cho ngày ${date}. Trả JSON dạng {"sk":[{"message":"...","comments":["..","..","..","..",".."]}, ... ${want.sk} phần tử],"ktd":[... ${want.ktd} phần tử]}.
- "sk" (trang Việt Đức – Sống Khỏe): ${want.sk} bài về thói quen sống khoẻ, ăn uống thanh đạm, vận động nhẹ, giấc ngủ, tinh thần.
- "ktd" (trang Việt Đức – Khoẻ Trẻ Đẹp): ${want.ktd} bài về chăm sóc da, giấc ngủ, uống nước, ăn uống cho vẻ tươi tắn (nhẹ nhàng, không hứa hẹn).
Các câu mở đầu đã dùng gần đây, TRÁNH trùng chủ đề:\n${recent.slice(0, 40).map((m) => `- ${m}`).join("\n")}${issues.length ? `\n\nBản trước bị loại vì các lỗi sau, sửa TẤT CẢ:\n${issues.slice(0, 20).map((i) => `- ${i}`).join("\n")}` : ""}`;
}

function recentMessages(): string[] {
  const out: string[] = [];
  for (const ch of ["sk", "ktd"] as ChannelId[]) {
    const days = Object.keys(ALL[ch]).sort().slice(-8);
    for (const d of days) out.push(...ALL[ch][d].map((p) => p.message));
  }
  return out.reverse();
}

function parse(text: string): { sk: DailyPost[]; ktd: DailyPost[] } {
  const a = text.indexOf("{"), b = text.lastIndexOf("}");
  if (a < 0 || b < a) throw new Error("Phản hồi không có JSON");
  const j = JSON.parse(text.slice(a, b + 1)) as Record<string, { message: string; comments: string[] }[]>;
  const fix = (arr: { message: string; comments: string[] }[] = []): DailyPost[] =>
    arr.map((p) => ({ message: String(p.message ?? "").replace(/\s+/g, " ").trim(), manual: true, comments: (p.comments ?? []).map((c) => String(c).trim()) }));
  return { sk: fix(j.sk), ktd: fix(j.ktd) };
}

function mock(date: string, want: { sk: number; ktd: number }): { sk: DailyPost[]; ktd: DailyPost[] } {
  const mk = (tag: string, n: number): DailyPost[] => Array.from({ length: n }, (_, i) => ({
    message: `Thói quen nhẹ nhàng ${["đầu","hai","ba","tư","năm","sáu"][i]} ${tag} ngày ${date} giúp anh chị thấy thoải mái hơn 👇`,
    manual: true,
    comments: ["Đây là thói quen đơn giản, anh chị có thể thử từ từ.", "Làm đều đặn và vừa sức là đủ, không cần cố gắng quá mức.", "Chọn thời điểm trong ngày mà anh chị thấy thuận tiện nhất.", "Nếu thấy không khoẻ, anh chị nên dừng lại và hỏi ý kiến bác sĩ.", "Anh chị thường làm việc này lúc nào? Chia sẻ cho Việt Đức nhé."],
  }));
  return { sk: mk("sống khoẻ", want.sk), ktd: mk("chăm da", want.ktd) };
}

/** Soạn và lưu bài cho một ngày (nếu chưa có). Trả về câu báo cáo. */
export async function ensureDay(date: string): Promise<string> {
  const store = getStore();
  await preloadGenerated([date]);
  const want = { sk: DAILY_POST_HOURS.sk.length, ktd: DAILY_POST_HOURS.ktd.length };
  const have = { sk: dailyPostsFor(date, "sk").length >= want.sk, ktd: dailyPostsFor(date, "ktd").length >= want.ktd };
  if (have.sk && have.ktd) return `${date}: đã có bài`;
  if (!(await store.setnx(`gp:lock:${date}`, 1, 600))) return `${date}: đang soạn`;
  let issues: string[] = [];
  let got: { sk: DailyPost[]; ktd: DailyPost[] } | null = null;
  try {
    for (let k = 1; k <= MAX_TRIES; k++) {
      const res = isMockLLM() ? mock(date, want) : parse(await askClaude(SYSTEM, prompt(date, want, recentMessages(), issues), 12000));
      issues = [
        ...(have.sk ? [] : checkDailyPosts(res.sk, "sk", date).map((e) => `[sk] ${e}`)),
        ...(have.ktd ? [] : checkDailyPosts(res.ktd, "ktd", date).map((e) => `[ktd] ${e}`)),
      ];
      if (!issues.length) { got = res; break; }
      await log("warn", "autoposts", `Soạn bài ${date} lần ${k} bị loại: ${issues.slice(0, 3).join(" | ")}`);
    }
    if (!got) {
      await notify("error", "Tự soạn bài chữ không đạt", `Ngày ${date}: sau ${MAX_TRIES} lần vẫn còn lỗi (${issues.slice(0, 2).join("; ")}). Cần soạn tay.`, `ap-fail:${date}`);
      return `${date}: soạn không đạt (${issues.length} lỗi)`;
    }
    for (const ch of ["sk", "ktd"] as ChannelId[]) {
      if (have[ch]) continue;
      await store.set(genKey(ch, date), got[ch]);
      setGenerated(ch, date, got[ch]);
    }
    await log("info", "autoposts", `Đã tự soạn bài ngày ${date}: sk ${have.sk ? 0 : want.sk}, ktd ${have.ktd ? 0 : want.ktd}`);
    return `${date}: đã soạn ${have.sk ? 0 : want.sk} + ${have.ktd ? 0 : want.ktd} bài`;
  } catch (e) {
    await notify("error", "Tự soạn bài chữ bị lỗi", `Ngày ${date}: ${(e as Error).message}`, `ap-err:${date}`);
    return `${date}: lỗi ${(e as Error).message}`;
  } finally {
    await store.del(`gp:lock:${date}`);
  }
}

/** Đảm bảo có bài cho hôm nay, ngày mai và ngày kia. */
export async function ensureUpcoming(now: Date = new Date(), days = 3): Promise<string[]> {
  const out: string[] = [];
  for (let i = 0; i < days; i++) out.push(await ensureDay(ictParts(new Date(now.getTime() + i * 86400000)).date));
  return out;
}
