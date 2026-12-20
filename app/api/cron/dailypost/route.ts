import { NextResponse } from "next/server";
import { isCron } from "@/lib/auth";
import { DAILY_POST_HOURS, ictParts, type ChannelId } from "@/lib/config";
import { resumeDailyComments, runDailyPost } from "@/lib/dailyposts";
import { notify } from "@/lib/notify";

export const runtime = "nodejs";
export const maxDuration = 300;
export const dynamic = "force-dynamic";

/** Xử lý bài thứ n trong ngày của một Page (ch=sk mặc định, hoặc ktd) rồi bình luận bù cho cả hai Page. Gọi bởi cron Vercel. */
export async function GET(req: Request) {
  if (!isCron(req)) return new NextResponse("unauthorized", { status: 401 });
  const q = new URL(req.url).searchParams;
  const n = Number(q.get("n"));
  const ch: ChannelId = q.get("ch") === "ktd" ? "ktd" : "sk";
  const max = DAILY_POST_HOURS[ch].length;
  if (!Number.isInteger(n) || n < 1 || n > max) return NextResponse.json({ error: `n phải từ 1 đến ${max}` }, { status: 400 });
  try {
    const r = await runDailyPost(n, new Date(), ch);
    const today = ictParts(new Date()).date;
    const resumed = [...(await resumeDailyComments(today, "sk")), ...(await resumeDailyComments(today, "ktd"))];
    return NextResponse.json({ ...r, resumed });
  } catch (e) {
    await notify("error", "Cron bài ảnh bị lỗi", (e as Error).message, `cron-crash:dailypost:${n}`);
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
