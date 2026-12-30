import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/admin";
import { scheduleTextPosts } from "@/lib/textposts";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

/** Hẹn ngay các bài chữ phông nền còn thiếu (như cron textposts). */
export async function POST(req: Request) {
  const d = requireAdmin(req); if (d) return d;
  return NextResponse.json({ report: await scheduleTextPosts() });
}
