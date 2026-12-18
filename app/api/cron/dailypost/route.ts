import { NextResponse } from "next/server";
import { isCron } from "@/lib/auth";
import { ictParts } from "@/lib/config";
import { resumeDailyComments, runDailyPost } from "@/lib/dailyposts";
import { notify } from "@/lib/notify";

export const runtime = "nodejs";
export const maxDuration = 300;
export const dynamic = "force-dynamic";

/** Đăng bài ảnh thứ n trong ngày (1–6) rồi bình luận. Gọi bởi cron Vercel. */
export async function GET(req: Request) {
  if (!isCron(req)) return new NextResponse("unauthorized", { status: 401 });
  const n = Number(new URL(req.url).searchParams.get("n"));
  if (!Number.isInteger(n) || n < 1 || n > 6) return NextResponse.json({ error: "n phải từ 1 đến 6" }, { status: 400 });
  try {
    const r = await runDailyPost(n);
    const resumed = await resumeDailyComments(ictParts(new Date()).date);
    return NextResponse.json({ ...r, resumed });
  } catch (e) {
    await notify("error", "Cron bài ảnh bị lỗi", (e as Error).message, `cron-crash:dailypost:${n}`);
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
