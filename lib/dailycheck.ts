import { existsSync } from "node:fs";
import { approvedClaims } from "./catalog";
import { checkContent } from "./compliance";
import { DAILY_POST_HOURS, type ChannelId } from "./config";
import { composeComment, composeMessage, type DailyPost } from "./dailyposts";

const PRODUCT = /nano|rich\b|raydel|nattokinase|natto ?kinase|dha|epa|omega|coenzyme|q10|sụn vi cá|inulin fuji|fuji ff|policosanol/i;

/** Kiểm tra bộ bài của một ngày (dùng cho script kiểm tra và cho bộ soạn bài tự động). Trả về danh sách lỗi, rỗng là đạt. */
export function checkDailyPosts(posts: DailyPost[], ch: ChannelId, date: string, opts: { checkImages?: boolean } = {}): string[] {
  const want = DAILY_POST_HOURS[ch].length;
  const errors: string[] = [];
  if (posts.length !== want) errors.push(`Cần đúng ${want} bài cho ${date}, đang có ${posts.length}`);
  posts.forEach((p, i) => {
    const name = `Bài ${i + 1}`;
    if (!p.message?.trim()) errors.push(`${name}: thiếu nội dung bài chính`);
    if (p.manual && p.message.length > 130) errors.push(`${name}: câu mở đầu dài ${p.message.length} ký tự, phông nền Facebook chỉ nhận tối đa 130`);
    if (opts.checkImages && p.image && !existsSync(`public/posts/${p.image}`)) errors.push(`${name}: thiếu ảnh ${p.image}`);
    if (!Array.isArray(p.comments) || p.comments.length < 5 || p.comments.length > 6) errors.push(`${name}: cần 5–6 bình luận, đang có ${p.comments?.length ?? 0}`);
    [composeMessage(p), ...(p.comments ?? []).map(composeComment)].forEach((text, k) => {
      const where = `${name} ${k === 0 ? "bài chính" : `bình luận ${k}`}`;
      const hit = text.match(PRODUCT);
      if (hit) errors.push(`${where}: nhắc sản phẩm/thành phần "${hit[0]}"`);
      const r = checkContent({ kind: "education", title: "x", body: text.padEnd(260, " "), hashtags: ["#a", "#b"], approved: approvedClaims(), allowedClaimIds: [], recentCaptions: [] });
      for (const issue of r.issues) {
        if (!/\[format\]|\[spelling\] Khoảng|\[tone\]/.test(issue)) errors.push(`${where}: ${issue}`);
      }
    });
  });
  return errors;
}
