import { NextResponse } from "next/server";
import { isCron } from "@/lib/auth";
import { runYoutube, youtubeApiConfigured } from "@/lib/youtube";
import { notify } from "@/lib/notify";

export const runtime = "nodejs";
export const maxDuration = 300; // tải video ~200 MB từ Drive lên YouTube theo từng đoạn
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  if (!isCron(req)) return new NextResponse("unauthorized", { status: 401 });
  if (!youtubeApiConfigured()) return NextResponse.json({ report: ["YouTube API chưa cấu hình (YT_CLIENT_ID / YT_CLIENT_SECRET / YT_REFRESH_TOKEN)"] });
  try {
    return NextResponse.json({ report: await runYoutube() });
  } catch (e) {
    await notify("error", "Cron YouTube bị lỗi", (e as Error).message, "yt-cron-crash");
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
