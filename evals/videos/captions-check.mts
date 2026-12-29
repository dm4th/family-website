// Checks for fetched captions that need no network (PRD 41 s2b): when to ask,
// which track to take, and reading the file.
//
//   npx tsx evals/videos/captions-check.mts

import { VISIT_CHECKS_MAX, captionText, captionsDue, needsReview, pickTrack, type CaptionTrack, type CaptionsRow } from "@/lib/videos/captions";

let failed = 0, count = 0;
function eq(label: string, got: unknown, want: unknown) {
  count++;
  if (JSON.stringify(got) === JSON.stringify(want)) return;
  failed++;
  console.error(`FAIL ${label}\n  got  ${JSON.stringify(got)}\n  want ${JSON.stringify(want)}`);
}

// ---- When
const NOW = Date.parse("2027-01-01T00:00:00Z");
const row = (over: Partial<CaptionsRow> = {}, minutesAgo?: number): CaptionsRow => ({
  transcript: null, transcript_source: null, processing_status: "ready", captions_status: null, captions_checks: 0,
  captions_checked_at: minutesAgo === undefined ? null : new Date(NOW - minutesAgo * 60_000).toISOString(), ...over,
});
const due = (r: CaptionsRow, byHand = false) => captionsDue(r, byHand, NOW);
eq("never checked: yes", due(row()), true);
eq("has a transcript: no", [due(row({ transcript: "x", transcript_source: "manual" })), due(row({ transcript: "x", transcript_source: "auto" }), true)], [false, false]);
eq("a person removed it: no, even by hand", [due(row({ transcript_source: "manual" })), due(row({ transcript_source: "manual" }), true)], [false, false]);
eq("still processing: no", due(row({ processing_status: "processing" }), true), false);
eq("another channel: no", due(row({ captions_status: "other_channel" }, 99999), true), false);
const waiting = (checks: number, ago: number) => row({ captions_status: "waiting", captions_checks: checks }, ago);
eq("each wait is longer", [[1, 9], [1, 10], [2, 59], [2, 60], [3, 359], [3, 360], [4, 1439], [4, 1440]].map(([c, m]) => due(waiting(c, m))), [false, true, false, true, false, true, false, true]);
eq("visits stop asking in the end", [due(waiting(VISIT_CHECKS_MAX - 1, 1e6)), due(waiting(VISIT_CHECKS_MAX, 1e6)), due(waiting(VISIT_CHECKS_MAX, 1e6), true)], [true, false, true]);
eq("by hand: not twice in 15 minutes", [due(waiting(1, 14), true), due(waiting(1, 15), true)], [false, true]);
eq("to review: only by hand", [due(row({ captions_status: "review", captions_checks: 1 }, 1e6)), due(row({ captions_status: "review", captions_checks: 1 }, 2), true)], [false, true]);

// ---- Which
const t = (id: string, kind: string, language: string, over: Partial<CaptionTrack> = {}): CaptionTrack => ({ id, kind, language, status: "serving", isDraft: false, ...over });
eq("someone's own before automatic", pickTrack([t("a", "asr", "en"), t("b", "standard", "en-US")])?.id, "b");
eq("English first", pickTrack([t("a", "asr", "es"), t("b", "asr", "en")])?.id, "b");
eq("any capitals", pickTrack([t("a", "ASR", "en"), t("b", "standard", "fr")])?.id, "b");
eq("not a draft, a failed one, or one not ready", pickTrack([t("a", "asr", "en", { status: "syncing" }), t("b", "standard", "en", { isDraft: true }), t("c", "standard", "en", { status: "failed" }), t("d", "forced", "en")]), null);
eq("none", pickTrack([]), null);

// ---- Reading the file
const SRT = "\uFEFF1\r\n00:00:00,120 --> 00:00:03,000\r\nturn the burners\r\noff\r\n\r\n2\r\n00:00:03,000 --> 00:00:05,000\r\n<font color=\"#fff\">scrape &amp; brush</font>\r\n\r\n3\r\n00:00:05,000 --> 00:00:06,000\r\nscrape &amp; brush\r\n\r\n4\r\n01:02:03,000 --> 01:02:04,000\r\ndone\r\n";
eq("times and words, as a pasted one", captionText(SRT), "0:00\nturn the burners off\n0:03\nscrape & brush\n1:02:03\ndone");
eq("escaped once only", captionText("1\n00:00:00,000 --> 00:00:01,000\n&amp;lt;b&amp;gt;"), "0:00\n&lt;b&gt;");
eq("not captions", [captionText(""), captionText("<html>no</html>"), captionText('{"error": 1}')], ["", "", ""]);
eq("a code across two lines is noticed", needsReview("0:01\nthe garage door code is\n0:04\n4 4 4 4"), true);
eq("an ordinary one isn't", needsReview("0:01\nturn the burners off\n0:04\nwait twenty minutes"), false);
const started = Date.now();
captionText("<".repeat(1_000_000));
captionText(`1\n00:00:00,000 --> 00:00:01,000\n${"<".repeat(1_900_000)}`);
eq("a hostile file is read quickly", Date.now() - started < 1_000, true);

console.log(`${count} checks, ${failed} failed`);
process.exit(failed ? 1 : 0);
