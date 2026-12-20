// Kiểm tra bộ bài ảnh của một ngày trước khi đẩy lên (dùng cho tác vụ tự động).
// Chạy: npx tsx scripts/check-dailyposts.ts 2026-12-21   → exit 0 là đạt.
import { existsSync } from "node:fs";
import { approvedClaims } from "../lib/catalog";
import { checkContent } from "../lib/compliance";
import { composeComment, composeMessage, dailyPostsFor } from "../lib/dailyposts";

const date = process.argv[2] ?? "";
const PRODUCT = /nano|rich\b|raydel|nattokinase|natto ?kinase|dha|epa|omega|coenzyme|q10|sụn vi cá|inulin fuji|fuji ff|policosanol/i;
const errors: string[] = [];
const posts = dailyPostsFor(date);
if (posts.length !== 6) errors.push(`Cần đúng 6 bài cho ${date}, đang có ${posts.length}`);

posts.forEach((p, i) => {
  const name = `Bài ${i + 1}`;
  if (!p.message?.trim()) errors.push(`${name}: thiếu nội dung bài chính`);
  if (p.manual && p.message.length > 130) errors.push(`${name}: câu mở đầu dài ${p.message.length} ký tự, phông nền Facebook chỉ nhận tối đa 130`);
  if (p.image && !existsSync(`public/posts/${p.image}`)) errors.push(`${name}: thiếu ảnh ${p.image}`);
  if (p.comments.length < 5 || p.comments.length > 6) errors.push(`${name}: cần 5–6 bình luận, đang có ${p.comments.length}`);
  [composeMessage(p), ...p.comments.map(composeComment)].forEach((text, k) => {
    const where = `${name} ${k === 0 ? "bài chính" : `bình luận ${k}`}`;
    const hit = text.match(PRODUCT);
    if (hit) errors.push(`${where}: nhắc sản phẩm/thành phần "${hit[0]}"`);
    const r = checkContent({ kind: "education", title: "x", body: text.padEnd(260, " "), hashtags: ["#a", "#b"], approved: approvedClaims(), allowedClaimIds: [], recentCaptions: [] });
    for (const issue of r.issues) {
      if (!/\[format\]|\[spelling\] Khoảng|\[tone\]/.test(issue)) errors.push(`${where}: ${issue}`);
    }
  });
});

if (errors.length) {
  console.log(errors.join("\n"));
  process.exit(1);
}
console.log(`ĐẠT: 6 bài ngày ${date}`);
