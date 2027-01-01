import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/admin";
import { ensureUpcoming } from "@/lib/autoposts";
import { scheduleTextPosts } from "@/lib/textposts";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/** Chạy ngay bộ tự soạn bài chữ rồi hẹn giờ (như cron autoposts). */
export async function POST(req: Request) {
  const d = requireAdmin(req); if (d) return d;
  const generated = await ensureUpcoming();
  return NextResponse.json({ generated, scheduled: await scheduleTextPosts() });
}
