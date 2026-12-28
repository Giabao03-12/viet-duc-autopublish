import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/admin";
import { runYoutube, youtubeApiConfigured } from "@/lib/youtube";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/** Chạy một lượt đăng YouTube ngay (như cron): tiếp tục việc dở hoặc bắt đầu video mới nếu còn hạn mức trong ngày. */
export async function POST(req: Request) {
  const d = requireAdmin(req); if (d) return d;
  if (!youtubeApiConfigured()) return NextResponse.json({ error: "Thiếu YT_CLIENT_ID / YT_CLIENT_SECRET / YT_REFRESH_TOKEN" }, { status: 400 });
  return NextResponse.json({ report: await runYoutube() });
}
