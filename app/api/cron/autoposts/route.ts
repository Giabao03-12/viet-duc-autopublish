import { NextResponse } from "next/server";
import { isCron } from "@/lib/auth";
import { ensureUpcoming } from "@/lib/autoposts";
import { notify } from "@/lib/notify";
import { scheduleTextPosts } from "@/lib/textposts";

export const runtime = "nodejs";
export const maxDuration = 300;
export const dynamic = "force-dynamic";

/** Tự soạn bài chữ cho hôm nay/ngày mai/ngày kia nếu chưa có, rồi hẹn giờ ngay. */
export async function GET(req: Request) {
  if (!isCron(req)) return new NextResponse("unauthorized", { status: 401 });
  try {
    const generated = await ensureUpcoming();
    return NextResponse.json({ generated, scheduled: await scheduleTextPosts() });
  } catch (e) {
    await notify("error", "Cron tự soạn bài chữ bị lỗi", (e as Error).message, "ap-cron-crash");
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
