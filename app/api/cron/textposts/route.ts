import { NextResponse } from "next/server";
import { isCron } from "@/lib/auth";
import { notify } from "@/lib/notify";
import { scheduleTextPosts } from "@/lib/textposts";

export const runtime = "nodejs";
export const maxDuration = 120;
export const dynamic = "force-dynamic";

/** Hẹn giờ bài chữ có phông nền còn thiếu của hôm nay và ngày mai (Sống Khỏe + Khoẻ Trẻ Đẹp). */
export async function GET(req: Request) {
  if (!isCron(req)) return new NextResponse("unauthorized", { status: 401 });
  try { return NextResponse.json({ report: await scheduleTextPosts() }); }
  catch (e) {
    await notify("error", "Cron hẹn bài chữ bị lỗi", (e as Error).message, "tp-cron-crash");
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
