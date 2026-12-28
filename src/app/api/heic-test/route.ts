// TEMPORARY, for one preview deployment (PRD 47 s1): does the photo converter
// work on Vercel? It converts a made-up sample, or a photo picked in the browser,
// in memory. It reads and writes no database and no storage, and keeps nothing.
// This branch is never merged.
import fs from "node:fs/promises";
import path from "node:path";

import { DISPLAY, PhotoError, THUMB, reencodePhoto } from "@/lib/media/reencode";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

const SAMPLES = ["sideways-wide-color", "made-up-12mp-detailed", "made-up-48mp", "over-50-megapixels"];
const off = () => process.env.VERCEL_ENV === "production";

const PAGE = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Photo Converter Test</title>
<style>body{font:16px system-ui;margin:24px;max-width:640px}img{max-width:100%;margin:8px 0}pre{white-space:pre-wrap;background:#eee;padding:8px}</style>
<h1>Photo converter test</h1>
<p>Photos are converted in memory and nothing is kept. Each has to be under 4.5 MB.</p>
<p><button id="s">Run the Made-Up Samples</button></p>
<p>Or pick photos: <input id="f" type="file" multiple accept=".heic,.heif,image/heic,image/heif"></p>
<div id="out"></div>
<script>
const out=document.getElementById("out");
async function show(name,go){const d=document.createElement("div");const h=document.createElement("h3");h.textContent=name;const p=document.createElement("pre");p.textContent="Working...";d.append(h,p);out.append(d);const t=Date.now();
try{const r=await go();const text=await r.text();let j;try{j=JSON.parse(text)}catch{p.textContent="HTTP "+r.status+" "+text.slice(0,200);return}
const image=j.image;delete j.image;p.textContent=JSON.stringify({...j,round_trip_ms:Date.now()-t},null,1);if(image){const i=new Image();i.src="data:image/jpeg;base64,"+image;d.append(i)}}catch(e){p.textContent=String(e)}}
document.getElementById("s").onclick=async()=>{for(const n of ${JSON.stringify(SAMPLES)})await show(n,()=>fetch("?sample="+n))};
document.getElementById("f").onchange=async(e)=>{for(const f of e.target.files)await show(f.name+" ("+(f.size/1048576).toFixed(1)+" MB)",()=>fetch("",{method:"POST",body:f}))};
</script>`;

async function convert(bytes: Buffer): Promise<Response> {
  const start = Date.now();
  let peak = 0;
  const watch = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss)), 20);
  const about = () => ({
    server_ms: Date.now() - start,
    peak_memory_mb: Math.round(peak / 1048576),
    memory_limit_mb: process.env.AWS_LAMBDA_FUNCTION_MEMORY_SIZE ?? null,
    node: process.version,
  });
  try {
    const r = await reencodePhoto(bytes, [DISPLAY, THUMB]);
    return Response.json({
      type: r.type, width: r.width, height: r.height,
      copies: r.images.map((i) => `${i.width}x${i.height}, ${Math.round(i.data.length / 1024)} KB`),
      ...about(), image: r.images[0].data.toString("base64"),
    });
  } catch (err) {
    return Response.json({ refused: err instanceof PhotoError ? err.problem : "failed", ...about() });
  } finally {
    clearInterval(watch);
  }
}

export async function GET(req: Request): Promise<Response> {
  if (off()) return new Response("Not found", { status: 404 });
  const sample = new URL(req.url).searchParams.get("sample");
  if (!sample) return new Response(PAGE, { headers: { "content-type": "text/html; charset=utf-8" } });
  if (!SAMPLES.includes(sample)) return new Response("Not found", { status: 404 });
  return convert(await fs.readFile(path.join(process.cwd(), "evals/agent-connector/photos", `${sample}.heic`)));
}

export async function POST(req: Request): Promise<Response> {
  if (off()) return new Response("Not found", { status: 404 });
  return convert(Buffer.from(await req.arrayBuffer()));
}
