import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/admin";
import { CHANNELS, channelConfigured, type ChannelId } from "@/lib/config";
import { inChannel, probeBackgroundPost } from "@/lib/meta";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

/** Thử gửi bài chữ có phông nền bằng Graph API: hẹn giờ xa rồi xoá ngay. Body: { ch: "sk"|"ktd", presets: string[] }. */
export async function POST(req: Request) {
  const d = requireAdmin(req); if (d) return d;
  const { ch, presets } = (await req.json().catch(() => ({}))) as { ch?: ChannelId; presets?: string[] };
  if (!ch || !(ch in CHANNELS) || !channelConfigured(ch)) return NextResponse.json({ error: "ch phải là sk hoặc ktd (đã cấu hình)" }, { status: 400 });
  const ids = (presets ?? []).filter((x) => /^\d{6,20}$/.test(x)).slice(0, 6);
  if (!ids.length) return NextResponse.json({ error: "Thiếu presets (dãy số)" }, { status: 400 });
  const results = [];
  for (const id of ids) results.push(await inChannel(ch, () => probeBackgroundPost("Bài thử phông nền – sẽ tự xoá ngay 👇", id)));
  return NextResponse.json({ results });
}
