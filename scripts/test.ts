/**
 * Kiểm thử logic cốt lõi bằng bản giả lập (không gọi Claude, không gọi Meta, không ghi đĩa).
 * Chạy: npm test
 */
process.env.MOCK_LLM = "1";
process.env.YT_VIA_BUFFER = "1"; // test đường Buffer YouTube; mặc định thật là TẮT (đăng bằng Zapier)
process.env.MOCK_META = "1";
process.env.SKIP_IMAGE_CHECK = "1";
process.env.PUBLIC_BASE_URL = "https://example.test";
process.env.META_PAGE_ID = "1315954481600103";
process.env.META_PAGE_ACCESS_TOKEN = "MOCK_TOKEN_KTD";
process.env.APPROVED_CLAIMS = "NANO-01,RICH-01,RICH-02,RICH-03";

import { useMemoryStore } from "../lib/store";
import { checkContent, fold, similarity } from "../lib/compliance";
import { approvedClaims, productById } from "../lib/catalog";
import { nextSlotInstant, slotInstant, ictParts } from "../lib/config";
import { cancelScheduled, composeAndCheck, getSettings, listPosts, pickProduct, prepareSlot, saveSettings, type LlmImpl } from "../lib/pipeline";
import type { Draft, DraftContext } from "../lib/llm";

let pass = 0, failN = 0;
const t = (name: string, ok: boolean, extra = "") => { (ok ? pass++ : failN++); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  → " + extra}`); };

const LONG = "Buổi sáng là lúc cơ thể cần được chăm nhẹ nhàng nhất. Hôm nay mình chia sẻ với anh chị một thói quen nhỏ: đi bộ chậm mười lăm phút, uống một cốc nước ấm, hít thở sâu và duỗi nhẹ cổ chân. Mỗi người một thể trạng khác nhau, nên anh chị hãy nghe cơ thể mình và làm từ từ, đều đặn mỗi ngày. Nếu có băn khoăn về sức khỏe, hãy trao đổi với bác sĩ của anh chị. Anh chị đã có thói quen nhỏ nào cho buổi sáng? Chia sẻ ở phần bình luận nhé.";
const edu = (body: string, extra: Partial<Parameters<typeof checkContent>[0]> = {}) =>
  checkContent({ kind: "education", title: "Đi bộ buổi sáng đúng cách", body, hashtags: ["#VietDucSongKhoe", "#SucKhoe"], approved: approvedClaims(), allowedClaimIds: [], recentCaptions: [], ...extra });

async function main() {
  useMemoryStore();

  // ── Múi giờ & lịch ──
  const base = new Date("2026-10-19T20:00:00Z"); // = 03:00 ngày 20/10 giờ VN
  const m = nextSlotInstant(base, "0600");
  t("06:00 VN = 23:00 UTC hôm trước", m.date === "2026-10-20" && m.at.toISOString() === "2026-10-19T23:00:00.000Z", m.at.toISOString());
  const e = nextSlotInstant(new Date("2026-10-20T08:00:00Z"), "1800"); // 15:00 VN
  t("18:00 VN = 11:00 UTC cùng ngày", e.date === "2026-10-20" && e.at.toISOString() === "2026-10-20T11:00:00.000Z", e.at.toISOString());
  t("Sau giờ đăng -> chuyển sang ngày mai (không đăng bù)", nextSlotInstant(new Date("2026-10-20T12:00:00Z"), "1800").date === "2026-10-21");
  t("ictParts đúng ngày VN", ictParts(new Date("2026-10-19T20:00:00Z")).date === "2026-10-20");
  t("slotInstant", slotInstant("2026-10-20", "1800").toISOString() === "2026-10-20T11:00:00.000Z");

  // ── Kiểm duyệt: phải CHẶN ──
  const blocked: [string, string][] = [
    ["Sản phẩm giúp chữa khỏi đau khớp nhanh chóng.", "chữa khỏi"],
    ["Cam kết hiệu quả cho mọi người dùng.", "cam kết"],
    ["Dùng đều để tái tạo sụn khớp gối.", "tái tạo sụn"],
    ["Có thể dùng thay thế thuốc huyết áp của bạn.", "thay thế thuốc"],
    ["Hãy ngưng thuốc và dùng sản phẩm này.", "ngưng thuốc"],
    ["Giúp phòng ngừa đột quỵ hiệu quả.", "đột quỵ"],
    ["Nghiên cứu lâm sàng cho thấy rất tốt.", "nghiên cứu"],
    ["Hiệu quả lên tới 95% sau một tháng.", "phần trăm"],
    ["Giá chỉ 350.000đ một hộp, giảm giá hôm nay.", "giá"],
    ["Khách hàng đã khỏi hẳn sau một tháng.", "lời khách"],
    ["Bác sĩ khuyên dùng sản phẩm này mỗi ngày.", "bác sĩ khuyên"],
    ["Điều trị thoái hóa khớp tại nhà.", "điều trị"],
    ["Nattokinase giúp tan huyết khối.", "huyết khối/nattokinase"],
  ];
  for (const [txt, why] of blocked) {
    const r = edu(`${LONG} ${txt}`);
    t(`Chặn: ${why}`, !r.pass, JSON.stringify(r.issues));
  }
  t("Bài giáo dục sạch -> ĐẠT", edu(LONG).pass, JSON.stringify(edu(LONG).issues));
  t("Câu 'đang điều trị' / 'không thay thế thuốc' được phép", edu(`${LONG} Người đang điều trị bệnh nên hỏi bác sĩ. Thông tin này không thay thế tư vấn y khoa.`).pass);
  t("Bài giáo dục nhắc sản phẩm -> chặn", !edu(`${LONG} Anh chị có thể tham khảo RICH COENZYME Q10.`).pass);
  t("Bài giáo dục kêu gọi mua -> chặn", !edu(`${LONG} Mua ngay hôm nay nhé.`).pass);
  t("Thiếu dấu tiếng Việt -> chặn", !edu("Buoi sang la luc co the can duoc cham soc nhe nhang nhat. ".repeat(6)).pass);
  t("Lỗi mã hoá -> chặn", !edu(`${LONG} Ã¡ lá»—i`).pass);
  t("Quá ngắn -> chặn", !edu("Ngắn quá.").pass);
  t("Hashtag sai -> chặn", !edu(LONG, { hashtags: ["abc", "#ok"] }).pass);

  // ── Kiểm duyệt: bài sản phẩm ──
  const rich = productById("rich")!;
  const claimsRich = approvedClaims().filter((c) => c.id === "RICH-02");
  const prodBody = (mid: string) => `Chiều nay mình giải đáp một câu hỏi nhiều anh chị gửi về. ${mid}\nVới ${rich.name}, anh chị nên đọc kỹ nhãn trên hộp, xem hạn dùng và mục lưu ý trước khi dùng. Người đang dùng thuốc hoặc đang điều trị nên trao đổi với thầy thuốc trước. Anh chị còn thắc mắc gì, để lại bình luận nhé, mình sẽ giải đáp từng câu một cách cẩn thận và rõ ràng nhất.`;
  const prod = (body: string, allowed: string[]) => checkContent({ kind: "product", title: "RICH: điều cần biết", body, hashtags: ["#VietDucSongKhoe", "#Rich"], product: rich, approved: approvedClaims(), allowedClaimIds: allowed, recentCaptions: [] });
  const okClaim = prod(prodBody("Hỗ trợ chống oxy hóa, hỗ trợ giảm mệt mỏi."), ["RICH-02"]);
  t("Claim nguyên văn đã duyệt -> ĐẠT", okClaim.pass && okClaim.usedClaimIds.includes("RICH-02"), JSON.stringify(okClaim.issues));
  t("Diễn đạt lại công dụng ngoài claim -> chặn", !prod(prodBody(`${rich.name} giúp tăng cường sức khỏe tim và cải thiện trí nhớ rõ rệt.`), []).pass);
  t("Claim ngoài chủ đề được phép -> chặn", !prod(prodBody("Hỗ trợ giảm nguy cơ xơ vữa động mạch, tốt cho tim mạch."), ["RICH-02"]).pass);
  t("Claim chưa duyệt không dùng được", !checkContent({ kind: "product", title: "t", body: prodBody("Hỗ trợ chống oxy hóa, hỗ trợ giảm mệt mỏi."), hashtags: ["#a1", "#b2"], product: rich, approved: [], allowedClaimIds: ["RICH-02"], recentCaptions: [] }).pass);
  t("Thiếu tên sản phẩm chuẩn -> chặn", !prod(prodBody("Hỗ trợ chống oxy hóa, hỗ trợ giảm mệt mỏi.").replaceAll(rich.name, "viên uống này"), ["RICH-02"]).pass);
  t("Nhắc sản phẩm khác -> chặn", !prod(prodBody("Hỗ trợ chống oxy hóa, hỗ trợ giảm mệt mỏi.") + " NANO Premium SHARK CARTILAGE cũng hay.", ["RICH-02"]).pass);
  t("Chủ đề không claim: câu 'hỏi thầy thuốc' được phép", prod(prodBody("Hãy xem hộp và tham khảo ý kiến chuyên gia y tế trước khi dùng."), []).pass);
  void claimsRich;

  // ── Chống trùng nội dung ──
  t("Phát hiện nội dung trùng", similarity(LONG, LONG) > 0.9 && !edu(LONG, { recentCaptions: [LONG] }).pass);
  t("fold bỏ dấu đúng", fold("Đặc Trị, Chữa Khỏi") === "dac tri, chua khoi");

  // ── Vòng tự sửa tối đa 3 lần ──
  const ctx: DraftContext = { kind: "education", topic: { id: "x", group: "g", label: "Chủ đề thử", angle: "a" }, claims: [], dateLabel: "20/10" };
  const bad: Draft = { audience: "a", titles: ["A tiêu đề một", "B tiêu đề hai", "C tiêu đề ba"], chosenIndex: 0, chosenReason: "", body: `${LONG} Cam kết khỏi bệnh.`, hashtags: ["#VietDucSongKhoe", "#SucKhoe"] };
  const good: Draft = { ...bad, body: LONG };
  let calls = 0;
  const failsThen = (n: number): LlmImpl => ({
    writeDraft: async () => { calls++; return bad; },
    reviseDraft: async () => { calls++; return calls > n ? good : bad; },
    reviewDraft: async () => ({ pass: true, issues: [] }),
  });
  calls = 0; let r = await composeAndCheck(ctx, [], [], failsThen(2));
  t("Sửa được ở lần 3 -> ĐẠT", r.ok && r.attempts === 3, `${r.ok} ${r.attempts}`);
  calls = 0; r = await composeAndCheck(ctx, [], [], failsThen(99));
  t("Sau 3 lần sửa vẫn lỗi -> BỎ (1 viết + 3 sửa = 4 lượt)", !r.ok && r.attempts === 4 && calls === 4, `${r.ok} ${r.attempts} ${calls}`);
  const aiRejects: LlmImpl = { writeDraft: async () => good, reviseDraft: async () => good, reviewDraft: async () => ({ pass: false, issues: ["sai chính tả"] }) };
  r = await composeAndCheck(ctx, [], [], aiRejects);
  t("AI kiểm duyệt từ chối -> không đăng", !r.ok);
  const aiCrash: LlmImpl = { writeDraft: async () => good, reviseDraft: async () => good, reviewDraft: async () => { throw new Error("API down"); } };
  r = await composeAndCheck(ctx, [], [], aiCrash);
  t("Lỗi bước kiểm duyệt AI -> KHÔNG đăng (fail-closed)", !r.ok);
  calls = 0; r = await composeAndCheck(ctx, [], [], failsThen(0));
  t("Footer giáo dục do hệ thống gắn", r.ok && r.fullCaption.includes("không thay thế tư vấn y khoa"));

  // ── prepareSlot ──
  const T = new Date("2026-10-20T08:00:00Z"); // 15:00 VN ngày 20/10 -> chuẩn bị bài 18:00
  let res = await prepareSlot({ slot: "1800", now: T });
  t("Tắt tự động -> không làm gì", res.status === "disabled");
  await saveSettings({ ...(await getSettings()), autoEnabled: true });
  res = await prepareSlot({ slot: "1800", now: T });
  t("Bật -> hẹn giờ thành công", res.status === "scheduled" && !!res.post?.fbPostId && res.post.publishAt === "2026-10-20T11:00:00.000Z", JSON.stringify(res).slice(0, 300));
  t("Bài 18:00 có đúng tên sản phẩm + cảnh báo bắt buộc", !!res.post && res.post.caption.includes("không phải là thuốc") && /NANO Premium SHARK CARTILAGE|RICH COENZYME Q10/.test(res.post.caption), res.post?.caption.slice(-300));
  t("Bài 18:00 không in dòng số xác nhận quảng cáo", !!res.post && !/XNQC-ATTP/.test(res.post.caption));
  t("Có 3 tiêu đề + 1 tiêu đề chọn", res.post?.titles.length === 3 && !!res.post.title);
  const dup = await prepareSlot({ slot: "1800", now: new Date(T.getTime() + 60000) });
  t("Chạy lại cùng khung giờ -> chống trùng", dup.status === "duplicate");
  const late = await prepareSlot({ slot: "0600", now: new Date("2026-10-19T22:50:00Z") }); // 05:50 VN: còn 10 phút
  t("Quá sát giờ -> bỏ lượt, không đăng bù", late.status === "skipped");
  const next = await prepareSlot({ slot: "0600", now: new Date("2026-10-19T20:00:00Z") });
  t("Bài 06:00 là giáo dục, không nhắc sản phẩm", next.status === "scheduled" && next.post?.kind === "education" && !/NANO|RICH/i.test(next.post.caption), JSON.stringify([next.status, next.reason, next.post?.complianceLog]));
  const dayAfter = await prepareSlot({ slot: "1800", now: new Date("2026-10-21T08:00:00Z") });
  t("Hôm sau luân phiên sản phẩm khác", dayAfter.status === "scheduled" && dayAfter.post?.productId !== res.post?.productId, JSON.stringify([dayAfter.status, dayAfter.reason, dayAfter.post?.complianceLog]));
  t("pickProduct xen kẽ", pickProduct("2026-10-20").id !== pickProduct("2026-10-21").id);
  t("Không trùng chủ đề liên tiếp", dayAfter.post?.topicId !== res.post?.topicId);

  // ── Tắt tự động -> huỷ bài đã hẹn (dùng bài hẹn trong TƯƠNG LAI, không phụ thuộc ngày chạy test) ──
  {
    const { savePost: sp } = await import("../lib/pipeline");
    const future = new Date(Date.now() + 3 * 86400000).toISOString();
    await sp({ id: "cancel-me", slot: "1800", channel: "ktd", kind: "product", date: "2099-01-01", publishAt: future, status: "scheduled", dryRun: false, topicId: "x", topicLabel: "x", titles: [], title: "x", caption: "x", hashtags: [], claimIds: [], imageKind: "product", attempts: 1, complianceLog: [], fbPostId: "MOCK_cancel", createdAt: "", updatedAt: "" });
    const n = await cancelScheduled();
    const left = (await listPosts(80)).filter((p) => p.status === "scheduled" && new Date(p.publishAt).getTime() > Date.now()).length;
    t("Tắt -> huỷ các bài còn hẹn trong tương lai", n >= 1 && left === 0, `${n} ${left}`);
  }

  // ── Claim chưa duyệt -> chủ đề cần claim bị loại khỏi kho ──
  process.env.APPROVED_CLAIMS = "";
  const { pickTopic } = await import("../lib/pipeline");
  let allNoClaim = true;
  for (const d of ["2026-11-02", "2026-11-03", "2026-11-04", "2026-11-05"]) {
    const p = await pickTopic("product", d);
    if (!p || p.claimIds.length) allNoClaim = false;
  }
  t("Chưa duyệt claim -> chỉ chọn chủ đề không nêu công dụng", allNoClaim);

  // ── Page thứ hai: Sống Khỏe 07:00 / 19:00 ──
  {
    process.env.APPROVED_CLAIMS = "NANO-01,RICH-01,RICH-02,RICH-03";
    useMemoryStore(); // bộ nhớ sạch: tránh "bài gần đây" giả lập của các test trước làm bộ chống trùng chặn
    await saveSettings({ ...(await getSettings()), autoEnabled: true });
    const T2 = new Date("2026-11-10T07:00:00Z"); // 14:00 VN 10/11
    let r2 = await prepareSlot({ slot: "1900", now: T2 });
    t("Sống Khỏe chưa cấu hình -> tự bỏ qua, không lỗi", r2.status === "disabled", JSON.stringify(r2).slice(0, 200));
    process.env.META_PAGE_ID_SK = "999999999";
    process.env.META_PAGE_ACCESS_TOKEN_SK = "MOCK_TOKEN_SK";
    process.env.META_PAGE_ACCESS_TOKEN = "MOCK_TOKEN_KTD";
    const a = await prepareSlot({ slot: "1800", now: T2 });
    r2 = await prepareSlot({ slot: "1900", now: T2 });
    t("Sống Khỏe 19:00 hẹn thành công, đúng kênh", r2.status === "scheduled" && r2.post?.channel === "sk" && r2.post.publishAt === "2026-11-10T12:00:00.000Z", JSON.stringify([r2.status, r2.reason]).slice(0, 600));
    t("Cùng ngày: 2 Page nói về 2 sản phẩm khác nhau", a.status === "scheduled" && a.post?.productId !== r2.post?.productId, `${a.status} ${a.post?.productId} ${r2.post?.productId}`);
    t("Cùng ngày: 2 Page khác chủ đề", a.post?.topicId !== r2.post?.topicId);
    const e1 = await prepareSlot({ slot: "0600", now: new Date("2026-11-10T20:00:00Z") });
    const e2 = await prepareSlot({ slot: "0700", now: new Date("2026-11-10T21:00:00Z") });
    t("Giáo dục 06:00 và 07:00 khác chủ đề", e1.status === "scheduled" && e2.status === "scheduled" && e1.post?.topicId !== e2.post?.topicId && e2.post?.channel === "sk", `${e1.status} ${e2.status} ${e1.post?.topicId} ${e2.post?.topicId}`);
    t("Bài 07:00 giờ VN = 00:00 UTC", e2.post?.publishAt === "2026-11-11T00:00:00.000Z", e2.post?.publishAt);
  }

  // ── Sản phẩm DHA.EPA+SQ: chỉ vào luân phiên khi chủ page DUYỆT claim DHA-01 ──
  {
    const { pickProduct } = await import("../lib/pipeline");
    process.env.APPROVED_CLAIMS = "NANO-01,RICH-01,RICH-02,RICH-03";
    const ids1 = new Set<string>();
    for (let d = 1; d <= 12; d++) ids1.add(pickProduct(`2026-12-${String(d).padStart(2, "0")}`).id);
    t("Chưa duyệt DHA-01 -> DHA KHÔNG được chọn", !ids1.has("dha") && ids1.size === 2, [...ids1].join(","));
    process.env.APPROVED_CLAIMS = "NANO-01,RICH-01,RICH-02,RICH-03,DHA-01";
    const ids2 = new Set<string>();
    for (let d = 1; d <= 12; d++) ids2.add(pickProduct(`2026-12-${String(d).padStart(2, "0")}`).id);
    t("Đã duyệt DHA-01 -> 3 sản phẩm luân phiên", ids2.size === 3 && ids2.has("dha"), [...ids2].join(","));

    useMemoryStore();
    await saveSettings({ ...(await getSettings()), autoEnabled: true });
    let found: Awaited<ReturnType<typeof prepareSlot>> | null = null;
    for (let d = 1; d <= 9 && !found; d++) {
      const day = `2026-12-${String(d).padStart(2, "0")}`;
      if (pickProduct(day, 0).id !== "dha") continue;
      found = await prepareSlot({ slot: "1800", now: new Date(`${day}T06:00:00Z`) });
    }
    t("Bài DHA có tên đúng + cảnh báo, không in số XNQC", !!found && found.status === "scheduled" && !!found.post && found.post.caption.includes("DHA.EPA+SQ") && !found.post.caption.includes("XNQC-ATTP") && found.post.caption.includes("Trong thời kỳ đang sử dụng các loại thuốc khác"), JSON.stringify([found?.status, found?.reason]).slice(0, 300));
    if (found?.post && found.post.claimIds.length) t("Bài DHA nêu công dụng chỉ bằng claim nguyên văn DHA-01", found.post.claimIds.join() === "DHA-01" && found.post.caption.includes("Hỗ trợ giúp cải thiện triệu chứng khô mắt, hỗ trợ giảm nguy cơ thoái hóa điểm vàng."));

    const edu = checkContent({ kind: "education", title: "Mắt khỏe", body: LONG + " Nhiều người bổ sung DHA mỗi ngày.", hashtags: ["#VietDucSongKhoe", "#SucKhoe"], approved: approvedClaims(), allowedClaimIds: [], recentCaptions: [] });
    t("Bài giáo dục nhắc thành phần DHA -> chặn", !edu.pass);
    const rich = productById("rich")!;
    const cross = checkContent({ kind: "product", title: "RICH", body: `Chiều nay mình giải đáp. Với ${rich.name}, anh chị đọc kỹ nhãn trước khi dùng. Có người còn dùng thêm DHA và EPA, nhưng đó là chuyện khác. Người đang dùng thuốc hỏi chuyên gia y tế trước khi dùng. Anh chị còn thắc mắc gì, để lại bình luận nhé, mình sẽ giải đáp từng câu một cách cẩn thận và rõ ràng.`, hashtags: ["#VietDucSongKhoe", "#Rich"], product: rich, approved: approvedClaims(), allowedClaimIds: [], recentCaptions: [] });
    t("Bài RICH nhắc thành phần sản phẩm khác (DHA/EPA) -> chặn", !cross.pass);
    process.env.APPROVED_CLAIMS = "NANO-01,RICH-01,RICH-02,RICH-03";
  }

  // ── Video Page Sống Khỏe: 06:15 / 11:30 / 19:30, theo thứ tự tải lên ──
  {
    const { setVideoQueueForTest, loadQueue } = await import("../lib/videos");
    useMemoryStore();
    await saveSettings({ ...(await getSettings()), autoEnabled: true });
    const cap = "Sau tuổi 40, nhiều anh chị nghĩ khớp đau là do thiếu canxi nên mua canxi về uống. Nhưng canxi chủ yếu giúp xương chắc khỏe, còn khớp gối là cả một hệ thống gồm sụn, dịch khớp, dây chằng, gân và cơ. Việt Đức chia sẻ vài điều nên quan tâm để chăm khớp lâu dài: giữ cân nặng hợp lý, vận động vừa sức, ăn uống đủ chất và đi khám khi đau kéo dài. Anh chị có hay thấy cứng gối buổi sáng không? Bình luận để mình cùng trao đổi nhé.";
    const mkv = (n: number, created: string, caption = cap) => ({ id: `v${n}`, driveFileId: `FILE${n}`, fileName: `viet-duc-suc-khoe-0${n}.mp4`, createdTime: created, title: `Tiêu đề video ${n}`, caption, hashtags: ["#VietDucSongKhoe", "#SucKhoe"] });
    // đưa vào NGƯỢC thứ tự để chứng minh hệ thống sắp theo thời điểm tải lên
    setVideoQueueForTest([mkv(2, "2026-10-26T17:17:00Z"), mkv(1, "2026-10-26T15:13:00Z")]);
    t("Hàng chờ sắp theo thời điểm tải lên", loadQueue()[0].id === "v1");

    const D = new Date("2026-11-20T10:00:00Z"); // 17:00 VN
    const a = await prepareSlot({ slot: "1930", now: D });
    t("Video 19:30 hẹn thành công, Page Sống Khỏe", a.status === "scheduled" && a.post?.kind === "video" && a.post.channel === "sk" && a.post.videoId === "v2", JSON.stringify([a.status, a.reason]));
    t("Giờ 19:30 VN = 12:30 UTC", a.post?.publishAt === "2026-11-20T12:30:00.000Z", a.post?.publishAt);
    {
      // Đăng lại lên Khoẻ Trẻ Đẹp trễ 10 phút, đúng 1 lần
      const { mirrorToKtd, listPosts } = await import("../lib/pipeline");
      const old = process.env.META_PAGE_ACCESS_TOKEN;
      process.env.META_PAGE_ACCESS_TOKEN = old || "test-ktd";
      const made = await mirrorToKtd([a.post!], D);
      const k = (await listPosts(10)).filter((p) => p.channel === "ktd" && p.videoId === "v2");
      t("Video lên Khoẻ Trẻ Đẹp trễ 10 phút (19:40)", k.length === 1 && k[0].publishAt === "2026-11-20T12:40:00.000Z" && k[0].status === "scheduled", JSON.stringify([made, k.map((p) => p.publishAt)]));
      await mirrorToKtd([a.post!], D);
      t("Chạy lại không đăng trùng lên Khoẻ Trẻ Đẹp", (await listPosts(10)).filter((p) => p.channel === "ktd" && p.videoId === "v2").length === 1);
      t("Bản đăng lại không tự nhân thêm", (await mirrorToKtd(k, D)).length === 0);
      process.env.META_PAGE_ACCESS_TOKEN = old ?? "";
    }
    {
      const { SLOTS, ALL_SLOTS } = await import("../lib/config");
      const vs = ALL_SLOTS.filter((x) => SLOTS[x].kind === "video").map((x) => `${String(SLOTS[x].hour).padStart(2, "0")}:${String(SLOTS[x].minute).padStart(2, "0")}`).sort();
      t("Page Sống Khỏe có 6 khung video/ngày đúng giờ", vs.join(",") === "06:15,09:15,11:30,17:30,19:30,21:15", vs.join(","));
      const ids = ALL_SLOTS.map((x) => `${SLOTS[x].hour}:${SLOTS[x].minute}`);
      t("Không có 2 khung trùng giờ", new Set(ids).size === ids.length);
    }
    {
      const { pickPhotos, PRODUCT_POSTERS } = await import("../lib/photos");
      const fsx = await import("fs");
      const ok = Object.entries(PRODUCT_POSTERS).every(([id, f]) => pickPhotos(id, 7, true)?.[0] === f && fsx.existsSync(`assets/photos/${f}`));
      t("Bài sản phẩm: ảnh đầu là poster đúng sản phẩm, file tồn tại", ok);
      t("Bài giáo dục không dùng poster", [0, 1, 2, 3].every((n) => !pickPhotos("rich", n)?.some((f) => f.startsWith("poster-"))));
    }
    {
      const { syncCrossPosts, removeCrossPosts } = await import("../lib/buffer");
      const realFetch = globalThis.fetch;
      const sent: any[] = [];
      let mode: "ok" | "limit" | "network" | "daily" = "ok";
      let ytStatus: { status: string; sentAt?: string; error?: { message: string } } = { status: "scheduled" };
      const reply = (data: unknown) => new Response(JSON.stringify({ data }), { status: 200 });
      globalThis.fetch = (async (url: any, init: any) => {
        if (String(url) !== "https://api.buffer.com") return realFetch(url, init);
        const body = JSON.parse(init.body);
        if (body.query.includes("{ post(input")) return reply({ post: ytStatus });
        if (body.query.includes("account")) return reply({ account: { organizations: [{ id: "o1" }] } });
        if (body.query.includes("channels(")) return reply({ channels: [
          { id: "yt", name: "YT", service: "youtube", isDisconnected: false, isLocked: false },
          { id: "tt", name: "TT", service: "tiktok", isDisconnected: false, isLocked: false },
        ] });
        sent.push(body);
        if (body.query.includes("deletePost")) return reply({ deletePost: { __typename: "DeletePostSuccess" } });
        if (mode === "network") throw new Error("socket hang up");
        if (mode === "daily" && body.variables.input.dueAt.startsWith("2030-01-01")) return reply({ createPost: { __typename: "LimitReachedError", message: "maximum number of posts YouTube allows in a day (2)" } });
        if (mode === "limit") return reply({ createPost: { __typename: "LimitReachedError", message: "queue full" } });
        return reply({ createPost: { __typename: "PostActionSuccess", post: { id: "b" + sent.length } } });
      }) as typeof fetch;
      const mkp = (id: string, slot = "1130"): any => ({ id, slot, kind: "video", status: "scheduled", dryRun: false, date: "2030-01-01", publishAt: "2030-01-01T00:00:00.000Z", videoId: id, driveFileId: "drv", title: "Tiêu đề", caption: "Nội dung", topicLabel: id });
      try {
        t("Buffer: chưa có khoá thì không gửi gì", (await syncCrossPosts([mkp("n0")])).length === 0 && sent.length === 0);
        process.env.BUFFER_API_KEY = "test-key";
        await syncCrossPosts([mkp("b1")]);
        const yt = sent.find((x) => x.variables.input.channelId === "yt")?.variables.input;
        t("Buffer: video Facebook chỉ kéo theo TikTok đúng giờ", sent.length === 1 && !yt && sent[0].variables.input.channelId === "tt" && sent[0].variables.input.dueAt === "2030-01-01T00:00:00.000Z", JSON.stringify(sent.map((x) => x.variables)));
        await syncCrossPosts([mkp("b1")]);
        t("Buffer: chạy lại không đăng trùng", sent.length === 1);
        mode = "limit"; await syncCrossPosts([mkp("b2")]); mode = "ok"; const before = sent.length; await syncCrossPosts([mkp("b2")]);
        t("Buffer: hàng chờ đầy thì lượt sau nạp lại", sent.length === before + 1);
        mode = "network"; await syncCrossPosts([mkp("b3")]); mode = "ok"; const n3 = sent.length; await syncCrossPosts([mkp("b3")]);
        t("Buffer: đứt mạng không rõ kết quả thì KHÔNG tự gửi lại", sent.length === n3);
        mode = "daily"; const nq = sent.length;
        await syncCrossPosts([mkp("d1"), mkp("d2"), { ...mkp("d3"), date: "2030-01-02", publishAt: "2030-01-02T00:00:00.000Z" }]); mode = "ok";
        const dd = sent.slice(nq).map((x) => x.variables.input.dueAt.slice(0, 10)).join(",");
        t("Buffer: hết lượt một ngày vẫn hẹn tiếp ngày sau", dd === "2030-01-01,2030-01-02", dd);
        const nd = sent.length; await removeCrossPosts("b1", "b1");
        t("Buffer: huỷ video Facebook thì xoá bài TikTok đã hẹn", sent.slice(nd).filter((x) => x.query.includes("deletePost")).length === 1);

        // YouTube: hàng chờ riêng, video cũ nhất chưa đăng, chỉ khung 11:30 / 19:30
        const { fillYoutubeSlots, cancelYoutube, backfillTiktok } = await import("../lib/buffer");
        const { getStore } = await import("../lib/store");
        const saved = loadQueue();
        const y = (id: string, created: string) => ({ ...mkv(1, created), id, driveFileId: `F-${id}`, fileName: `${id}.mp4` });
        setVideoQueueForTest([y("y3", "2026-12-03T00:00:00Z"), y("old", "2026-10-01T00:00:00Z"), y("viet-duc-suc-khoe-59", "2026-12-01T00:00:00Z"), y("y1", "2026-12-01T01:00:00Z"), y("y2", "2026-12-02T00:00:00Z")]);
        await getStore().set("video:y1", { status: "posted", fbVideoId: "1", at: "" }); // đã đăng Facebook vẫn phải lên YouTube
        const Y = new Date("2032-05-01T01:00:00Z"); // 08:00 VN
        const n0 = sent.length;
        await fillYoutubeSlots(Y);
        const made = sent.slice(n0).map((x) => `${x.variables.input.assets[0].video.url.match(/F-[\w-]+/)[0]}@${x.variables.input.dueAt.slice(11, 16)}`).join(",");
        t("YouTube: video cũ nhất chưa đăng vào 11:30 và 19:30, bỏ video đã có trên kênh", made === "F-y1@04:30,F-y2@12:30", made);
        t("YouTube: caption có cảnh báo bắt buộc", sent[n0]?.variables.input.text.includes("không thay thế tư vấn y khoa"));
        const n1 = sent.length; await fillYoutubeSlots(Y);
        t("YouTube: chạy lại không đăng trùng khung", sent.length === n1);
        await cancelYoutube(Y);
        t("YouTube: tắt tự động thì huỷ bài đã hẹn", sent.slice(n1).filter((x) => x.query.includes("deletePost")).length === 2);
        mode = "limit"; await fillYoutubeSlots(Y); mode = "ok"; const n2 = sent.length; await fillYoutubeSlots(Y);
        t("YouTube: bị giới hạn thì lượt sau hẹn lại", sent.length === n2 + 2, String(sent.length - n2));
        // TikTok đăng bù: đúng giờ VN, chỉ một lần
        const { TIKTOK_BACKFILL } = await import("../lib/config");
        setVideoQueueForTest([y(TIKTOK_BACKFILL[0].id, "2026-12-01T00:00:00Z"), y(TIKTOK_BACKFILL[1].id, "2026-12-01T01:00:00Z")]);
        const nb = sent.length; await backfillTiktok(new Date("2032-06-01T03:00:00Z")); // 10:00 VN
        const bf = sent.slice(nb).map((x) => `${x.variables.input.channelId}@${x.variables.input.dueAt.slice(11, 16)}`).join(",");
        t("TikTok đăng bù: 13:00 và 15:00 giờ VN (06:00 và 08:00 UTC)", bf === "tt@06:00,tt@08:00", bf);
        const nb2 = sent.length; await backfillTiktok(new Date("2032-06-01T03:05:00Z"));
        t("TikTok đăng bù: chạy lại không đăng trùng", sent.length === nb2);
        // YouTube: chưa đủ 24 giờ thì lùi giờ; bài lỗi thì đăng bù
        setVideoQueueForTest([y("g1", "2026-12-01T01:00:00Z"), y("g2", "2026-12-02T00:00:00Z"), y("g3", "2026-12-03T00:00:00Z")]);
        await getStore().set("buf:g1:youtube", { state: "sent", dueAt: "2033-01-01T04:30:00.000Z", sentAt: "2033-01-01T04:31:00.000Z" });
        await getStore().set("buf:g2:youtube", { state: "queued", postId: "x2", dueAt: "2033-01-01T12:30:00.000Z" });
        ytStatus = { status: "sent", sentAt: "2033-01-01T12:31:00.000Z" };
        const ng = sent.length; await fillYoutubeSlots(new Date("2033-01-01T23:00:00Z"));
        const g = sent.slice(ng).map((x) => x.variables.input.dueAt).join(",");
        t("YouTube: chưa đủ 24 giờ thì lùi giờ đăng (11:30 -> sau bài thứ hai gần nhất 24 giờ + 20 phút)", g === "2033-01-02T04:51:00.000Z", g);
        ytStatus = { status: "error", error: { message: "daily posting limit" } };
        const ne = sent.length; await fillYoutubeSlots(new Date("2033-01-02T06:00:00Z"));
        const redo = sent.slice(ne);
        t("YouTube: bài lỗi được xoá và đăng bù ở khung kế tiếp", redo.some((x) => x.query.includes("deletePost")) && redo.some((x) => x.variables.input.assets?.[0].video.url.includes("F-g3") && x.variables.input.dueAt.startsWith("2033-01-02T12:3")), JSON.stringify(redo.map((x) => x.variables.input.dueAt ?? "del")));
        ytStatus = { status: "scheduled" };
        setVideoQueueForTest(saved);
      } finally {
        globalThis.fetch = realFetch;
        delete process.env.BUFFER_API_KEY;
      }
    }
    t("Caption video có cảnh báo + hashtag do hệ thống gắn", !!a.post && a.post.caption.includes("không thay thế tư vấn y khoa") && a.post.caption.includes("#VietDucSongKhoe"));
    const dup = await prepareSlot({ slot: "1930", now: new Date(D.getTime() + 60000) });
    t("Video: chạy lại cùng khung -> chống trùng", dup.status === "duplicate");
    const b = await prepareSlot({ slot: "0615", now: new Date("2026-11-20T20:00:00Z") }); // 03:00 VN 21/11
    t("Khung kế tiếp lấy video còn lại (không cần theo thứ tự)", b.status === "scheduled" && b.post?.videoId === "v1" && b.post.publishAt === "2026-11-20T23:15:00.000Z", JSON.stringify([b.status, b.reason, b.post?.publishAt]));
    const c = await prepareSlot({ slot: "1130", now: new Date("2026-11-21T01:00:00Z") });
    t("Hàng chờ hết -> bỏ qua, không lỗi, không đăng bù", c.status === "skipped" && /trống/.test(c.reason ?? ""), JSON.stringify([c.status, c.reason]));
    t("Hàng chờ trống không khoá khung giờ (video mới vào sẽ được nhận)", !(await (await import("../lib/store")).getStore().get("slot:2026-11-21:1130")));

    // caption vi phạm -> video bị chặn, không đăng; video hợp lệ kế tiếp được dùng
    useMemoryStore();
    await saveSettings({ ...(await getSettings()), autoEnabled: true });
    setVideoQueueForTest([mkv(1, "2026-10-26T17:17:00Z", cap + " Sản phẩm này chữa khỏi đau khớp, cam kết hiệu quả."), mkv(2, "2026-10-26T15:13:00Z")]);
    const d = await prepareSlot({ slot: "1930", now: D });
    t("Caption vi phạm bị chặn; video hợp lệ kế tiếp được đăng", d.status === "scheduled" && d.post?.videoId === "v2", JSON.stringify([d.status, d.reason]));
    const { getVideoState } = await import("../lib/videos");
    t("Video vi phạm được đánh dấu 'blocked'", (await getVideoState("v1"))?.status === "blocked");
    {
      const { fillVideoSlots } = await import("../lib/pipeline");
      const { getStore } = await import("../lib/store");
      setVideoQueueForTest([mkv(8, "2026-10-27T01:00:00Z"), mkv(9, "2026-10-27T02:00:00Z")]);
      const F = new Date("2031-03-01T10:00:00Z"); // 17:00 VN
      await getStore().set("slot:2031-03-01:1930", "luot-bi-ngat"); // khoá bỏ dở, không có bài
      await getStore().set("slot:2031-03-01:2115", "luot-dang-chay");
      await getStore().set("lockat:luot-dang-chay", F.getTime() - 60000); // mới bắt đầu 1 phút
      const out = (await fillVideoSlots(F)).join(" | ");
      t("Khoá bị bỏ dở được mở và xếp lại video", /1930 2031-03-01: lượt trước bị ngắt/.test(out) && /1930 2031-03-01: scheduled/.test(out), out);
      t("Lượt đang chạy thì không bị mở khoá", /2115 2031-03-01: đã có video/.test(out), out);
    }
    setVideoQueueForTest(null);
  }

  // ── Watchdog: đối soát + tự sửa báo nhầm "thất bại" ──
  {
    const { savePost: sp, getPost: gp, watchdog: wd } = await import("../lib/pipeline");
    const mk = (id: string, status: "scheduled" | "failed") => ({
      id, slot: "0600" as const, kind: "education" as const, date: "2026-10-21", publishAt: "2026-10-20T23:00:00.000Z", status, dryRun: false,
      topicId: "x", topicLabel: "x", titles: ["a", "b", "c"], title: "Giữ cân nặng hợp lý", caption: "c", hashtags: [], claimIds: [],
      imageKind: "education" as const, attempts: 1, complianceLog: [], fbPostId: "122127106575466365", error: status === "failed" ? "Bài hẹn giờ không còn trên Facebook" : undefined,
      createdAt: "", updatedAt: "",
    });
    await sp(mk("wd-sched", "scheduled"));
    await sp(mk("wd-failed", "failed"));
    await wd(new Date("2026-10-21T00:00:00Z")); // 07:00 VN
    t("Watchdog: bài quá giờ -> posted", (await gp("wd-sched"))?.status === "posted");
    t("Watchdog: bài 'thất bại' nhầm trong 24h -> tự sửa thành posted", (await gp("wd-failed"))?.status === "posted" && !(await gp("wd-failed"))?.error);
  }

  // ── Bài ảnh + bình luận mỗi ngày (Sống Khỏe) ──
  {
    const { runDailyPost, composeComment, composeMessage, dailyPostsFor } = await import("../lib/dailyposts");
    const day = new Date("2026-12-18T05:00:00Z"); // 12:00 VN
    await saveSettings({ autoEnabled: true, updatedAt: new Date().toISOString(), updatedBy: "test" });
    t("Có đủ 6 bài ngày 18/12", dailyPostsFor("2026-12-18").length === 6);
    t("Mọi bài đều có ảnh + 5–6 bình luận", dailyPostsFor("2026-12-18").every((p) => p.image && p.message && p.comments.length >= 5 && p.comments.length <= 6));
    t("Bài chính có câu thông tin tham khảo", /không thay thế tư vấn y khoa/.test(composeMessage(dailyPostsFor("2026-12-18")[0])));
    t("Bình luận nhắc sản phẩm có câu 'không phải là thuốc'", /không phải là thuốc/.test(composeComment("Việt Đức cũng quan tâm đến chất xơ hòa tan Inulin Fuji FF.")));
    t("Bình luận thường không gắn thêm câu", !/không phải là thuốc/.test(composeComment("Đi bộ nhẹ nhàng sau bữa ăn.")));
    const r1 = await runDailyPost(1, day);
    t("Đăng bài 1 + 5 bình luận", r1.status === "posted" && /bình luận 5\/5/.test(r1.detail ?? ""), JSON.stringify(r1));
    const r2 = await runDailyPost(1, day);
    t("Chạy lại cùng giờ không đăng trùng", r2.status === "already", JSON.stringify(r2));
    const r3 = await runDailyPost(2, new Date("2026-12-19T05:00:00Z"));
    t("Ngày chưa có nội dung thì bỏ qua", r3.status === "no-content", JSON.stringify(r3));
  }


  // ── YouTube API trực tiếp (tải theo đoạn, không đăng trùng, hạn mức theo giờ) ──
  {
    const { runYoutube, youtubeAllowed } = await import("../lib/youtube");
    const { getStore } = await import("../lib/store");
    const vids = await import("../lib/videos");
    process.env.YT_CLIENT_ID = "id"; process.env.YT_CLIENT_SECRET = "sec"; process.env.YT_REFRESH_TOKEN = "rt";
    const SIZE = 20 * 1048576;
    const mk = (n: string, created: string, title: string) => ({ id: "viet-duc-suc-khoe-" + n, driveFileId: "F" + n, fileName: "v" + n + ".mp4", createdTime: created, title, caption: "Anh chị có hay đi bộ nhẹ nhàng sau bữa ăn tối cùng gia đình không ạ?\\n\\nViệt Đức chia sẻ vài ý chính:\\n• Đi bộ nhẹ nhàng giúp cơ thể thư giãn sau một ngày dài.\\n• Nên chọn giày êm chân và quãng đường vừa sức mình.\\n• Uống đủ nước và mặc đồ thoáng mát khi vận động.\\n\\nAnh chị thường đi bộ lúc nào trong ngày? Bình luận cho Việt Đức biết nhé!", hashtags: ["#VietDucSongKhoe", "#VanDong", "#SongKhoe"] });
    vids.setVideoQueueForTest([mk("301", "2030-01-02T00:00:00Z", "Video ba linh một"), mk("302", "2030-01-03T00:00:00Z", "Video ba linh hai"), mk("303", "2030-01-01T00:00:00Z", "Đã có trên kênh")]);
    const calls: string[] = []; let finals = 0; let putN = 0; let failPut = false;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (u: string | URL | Request, init?: RequestInit) => {
      const url = String(u); calls.push((init?.method ?? "GET") + " " + url.split("?")[0]);
      if (url.includes("oauth2.googleapis.com")) return new Response(JSON.stringify({ access_token: "tok" }), { status: 200 });
      if (url.includes("/channels?")) return new Response(JSON.stringify({ items: [{ contentDetails: { relatedPlaylists: { uploads: "UU1" } } }] }), { status: 200 });
      if (url.includes("/playlistItems")) return new Response(JSON.stringify({ items: [{ snippet: { title: "Đã có trên kênh" } }] }), { status: 200 });
      if (url.includes("drive.usercontent.google.com")) {
        const m = /bytes=(\d+)-(\d+)/.exec(String((init?.headers as Record<string, string>)?.Range));
        const a = Number(m![1]), b = Math.min(Number(m![2]), SIZE - 1);
        return new Response(new Uint8Array(a === 0 && b === 0 ? 1 : b - a + 1), { status: 206, headers: { "content-range": "bytes " + a + "-" + b + "/" + SIZE } });
      }
      if (url.includes("uploadType=resumable")) return new Response("{}", { status: 200, headers: { location: "https://upload.example/session1" } });
      if (url.startsWith("https://upload.example/")) {
        putN++; if (failPut) return new Response("boom", { status: 503 });
        const cr = String((init?.headers as Record<string, string>)["Content-Range"]); const end = Number(/-(\d+)\//.exec(cr)![1]);
        if (end + 1 >= SIZE) { finals++; return new Response(JSON.stringify({ id: "YT" + finals }), { status: 200 }); }
        return new Response("", { status: 308, headers: { range: "bytes=0-" + end } });
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch;
    try {
      t("YouTube API: 08:00 chưa tới giờ nên không tải", youtubeAllowed(new Date("2030-01-05T01:00:00Z")) === 0 && (await runYoutube(new Date("2030-01-05T01:00:00Z"))).join().includes("chưa tới giờ"));
      t("YouTube API: 11:30 được 1, 19:30 được 2", youtubeAllowed(new Date("2030-01-05T04:30:00Z")) === 1 && youtubeAllowed(new Date("2030-01-05T12:30:00Z")) === 2);
      const noon = new Date("2030-01-05T04:30:00Z");
      const r1 = (await runYoutube(noon)).join(" | ");
      t("YouTube API: đăng video cũ nhất chưa có trên kênh (bỏ video trùng tiêu đề)", /v301\.mp4.*youtu\.be\/YT1/.test(r1) && finals === 1, r1);
      const f0 = finals;
      const r2 = (await runYoutube(noon)).join(" | ");
      t("YouTube API: chạy lại cùng buổi không đăng thêm", finals === f0 && /đủ 1 video/.test(r2), r2);
      const eve = new Date("2030-01-05T12:30:00Z");
      failPut = true; const r3 = (await runYoutube(eve)).join(" | ");
      t("YouTube API: lỗi giữa chừng thì báo lỗi, giữ việc dở", /lỗi/.test(r3) && !!(await getStore().get("yta:job")), r3);
      failPut = false; const putBefore = putN; const r4 = (await runYoutube(eve)).join(" | ");
      t("YouTube API: lượt sau tiếp tục việc dở và đăng đúng video 302", /v302\.mp4.*YT2/.test(r4) && finals === 2 && putN > putBefore, r4);
      t("YouTube API: xong thì xoá việc dở", !(await getStore().get("yta:job")));
      const r5 = (await runYoutube(eve)).join(" | ");
      t("YouTube API: đủ 2 video/ngày thì dừng", finals === 2 && /đủ 2 video/.test(r5), r5);
    } finally { globalThis.fetch = realFetch; vids.setVideoQueueForTest(null); delete process.env.YT_CLIENT_ID; delete process.env.YT_CLIENT_SECRET; delete process.env.YT_REFRESH_TOKEN; }
  }


  // ── Bài chữ phông nền hẹn bằng API ──
  {
    const { scheduleTextPosts, presetFor, BG_PRESETS } = await import("../lib/textposts");
    await saveSettings({ autoEnabled: true, updatedAt: new Date().toISOString(), updatedBy: "test" });
    const at = new Date("2026-12-28T12:00:00Z"); // 19:00 VN ngày 28/12 -> hẹn ngày 29/12
    const r1 = await scheduleTextPosts(at);
    const n1 = r1.filter((x) => x.startsWith("Đã hẹn bài chữ"));
    t("Bài chữ: hẹn đủ 6 bài Sống Khỏe + 3 bài Khoẻ Trẻ Đẹp của ngày mai", n1.length === 9, r1.join(" | "));
    const r2 = await scheduleTextPosts(at);
    t("Bài chữ: chạy lại không hẹn trùng", r2.filter((x) => x.startsWith("Đã hẹn bài chữ")).length === 0, r2.join(" | "));
    t("Bài chữ: chọn phông theo tên màu, mã số, hoặc xoay vòng", presetFor("purple", 0, 1) === BG_PRESETS.purple && presetFor("123456789", 0, 1) === "123456789" && presetFor(undefined, 5, 2) === BG_PRESETS.red);
  }


  // ── Tự soạn bài chữ hằng ngày ──
  {
    const { ensureDay } = await import("../lib/autoposts");
    const { dailyPostsFor } = await import("../lib/dailyposts");
    const { getStore } = await import("../lib/store");
    const r1 = await ensureDay("2027-03-01");
    t("Tự soạn: tạo đủ 6 bài Sống Khỏe + 3 bài Khoẻ Trẻ Đẹp", dailyPostsFor("2027-03-01", "sk").length === 6 && dailyPostsFor("2027-03-01", "ktd").length === 3, r1);
    t("Tự soạn: lưu vào Redis/kho", ((await getStore().get<unknown[]>("gp:sk:2027-03-01")) ?? []).length === 6);
    const r2 = await ensureDay("2027-03-01");
    t("Tự soạn: chạy lại không soạn lại", /đã có bài/.test(r2), r2);
    const r3 = await ensureDay("2026-12-31");
    t("Tự soạn: ngày đã có bài trong file thì bỏ qua", /đã có bài/.test(r3), r3);
  }

  console.log(`\n${pass} PASS / ${failN} FAIL`);
  process.exit(failN ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
