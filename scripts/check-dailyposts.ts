// Kiểm tra bộ bài ảnh của một ngày trước khi đẩy lên (dùng cho tác vụ tự động).
// Chạy: npx tsx scripts/check-dailyposts.ts 2026-12-21 [ktd]   → exit 0 là đạt. Không ghi trang = Sống Khỏe (6 bài); ktd = 3 bài.
import { DAILY_POST_HOURS } from "../lib/config";
import { checkDailyPosts } from "../lib/dailycheck";
import { dailyPostsFor } from "../lib/dailyposts";

const date = process.argv[2] ?? "";
const ch = process.argv[3] === "ktd" ? "ktd" : "sk";
const errors = checkDailyPosts(dailyPostsFor(date, ch), ch, date, { checkImages: true });
if (errors.length) {
  console.log(errors.join("\n"));
  process.exit(1);
}
console.log(`ĐẠT: ${DAILY_POST_HOURS[ch].length} bài ${ch} ngày ${date}`);
