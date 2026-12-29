// TEMPORARY, for one preview deployment (PRD 47 s2): what does YouTube's oEmbed
// address answer for each kind of video, asked from Vercel? It takes links typed
// into the page, uses only each one's video id, and asks only YouTube. It reads
// and writes no database, and logs and keeps nothing. This branch is never merged.
import { parseYouTubeId } from "@/lib/youtube/ids";
import { checkYouTubeVideo } from "@/lib/youtube/oembed";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const off = () => process.env.VERCEL_ENV === "production";

const KINDS = ["Unlisted", "Private", "Deleted", "Embedding turned off", "Still processing", "Age-restricted (optional)"];
const PAGE = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>YouTube Check Test</title>
<style>body{font:16px system-ui;margin:24px;max-width:640px}label{display:block;margin:12px 0 4px}input{width:100%;font:inherit;padding:8px;box-sizing:border-box}button{font:inherit;padding:8px 14px;margin:16px 8px 0 0}pre{white-space:pre-wrap;background:#eee;padding:8px}</style>
<h1>YouTube check test</h1>
<p>Paste a link for each kind you have, and leave the rest empty. The results don't include the links, titles or channel names, so they're safe to copy.</p>
<form id="f">${KINDS.map((k, i) => `<label for="k${i}">${k}</label><input id="k${i}" data-kind="${k}" autocomplete="off">`).join("")}
<button>Check</button><button type="button" id="c">Copy Results</button></form>
<pre id="out"></pre>
<script>
const out=document.getElementById("out");
const ask=async(kind,link)=>{const r=await fetch("",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({link})});let a;try{a=await r.json()}catch{a={http:r.status}}out.textContent+=kind+": "+JSON.stringify(a)+"\\n"};
document.getElementById("f").onsubmit=async(e)=>{e.preventDefault();out.textContent="";
await ask("Made-up id","AAAAAAAAAAA");await ask("Public sample","dQw4w9WgXcQ");
for(const i of document.querySelectorAll("input"))if(i.value.trim())await ask(i.dataset.kind,i.value)};
document.getElementById("c").onclick=()=>navigator.clipboard.writeText(out.textContent);
</script>`;

export async function GET(): Promise<Response> {
  if (off()) return new Response("Not found", { status: 404 });
  return new Response(PAGE, { headers: { "content-type": "text/html; charset=utf-8" } });
}

export async function POST(req: Request): Promise<Response> {
  if (off()) return new Response("Not found", { status: 404 });
  const { link } = (await req.json()) as { link?: unknown };
  const id = typeof link === "string" ? parseYouTubeId(link) : null;
  if (!id) return Response.json({ error: "not a link to one video" });
  const url = new URL("https://www.youtube.com/oembed");
  url.searchParams.set("format", "json");
  url.searchParams.set("url", `https://www.youtube.com/watch?v=${id}`);
  const start = Date.now();
  let raw: Record<string, unknown>;
  try {
    const res = await fetch(url, { redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(5000) });
    const text = (await res.text()).slice(0, 20_000);
    raw = { status: res.status, type: res.headers.get("content-type"), redirected: res.headers.has("location"), bytes: text.length };
    if (res.status === 200) {
      const answer = JSON.parse(text) as Record<string, unknown>;
      raw = { ...raw, video_type: answer.type, fields: Object.keys(answer).join(" ") };
    } else raw.body = text.slice(0, 80).replaceAll(id, "ID");
  } catch (err) {
    raw = { failed: err instanceof Error ? err.name : "unknown" };
  }
  return Response.json({ ...raw, ms: Date.now() - start, site_would_say: (await checkYouTubeVideo(id)).state });
}
