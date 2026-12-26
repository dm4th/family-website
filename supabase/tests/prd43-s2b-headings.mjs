// PRD 43 s2b: md_headings() in the database against the parser the property
// page renders with (remark + GFM). Both must find the same headings, at the
// same place, in hand-made awkward text and in random documents built from
// awkward pieces.
//   node supabase/tests/prd43-s2b-headings.mjs <scratch-db> [how-many] [seed]
import { execFileSync } from "node:child_process";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

const [db, many = "30000", seed = "43"] = process.argv.slice(2);
const parser = unified().use(remarkParse).use(remarkGfm);
/** Offsets as the database counts them: characters, not UTF-16 units. */
const chars = (doc, at) => [...doc.slice(0, at)].length;
const onPage = (doc) =>
  parser.parse(doc).children.filter((c) => c.type === "heading")
    .map((h) => [chars(doc, h.position.start.offset - (h.position.start.column - 1)), h.depth, doc.slice(h.position.start.offset, h.position.end.offset).includes("\n")]);

const CASES = [
  "", "no headings\nat all", "## A\n## A\ntext", "# A\n### B\n## C", "```\n# not\n```\n# yes", "~~~~\n# not\n~~~\n# not\n~~~~\n## yes",
  "```\n# never closed", "## A  \ntext  \n\n\n## B", "A\n===\nB\n---\n", "para\n\n---\n\n# x", "- item\n  # in list\n# out", "- item\n---\n# x",
  "1. a\n\n   ```\n   # x\n   ```\n\n## y", "> # quoted\n# x", "> q\nlazy\n---\n# x", "<!--\n# hidden\n-->\n# x", "<div>\n# hidden\n\n# x", "    # code\n# x",
  "\t# code\n# x", "#nospace\n#\n# x", "####### seven\n###### six", "| a | b |\n|---|---|\n| c | d |\n---\n# x", "\r\n## A\r\n\r\ntext\r\n## B\r\n", "## Trash 🗑️\n## Ünïcode\nx\n## C",
  "text\n    # still text\n# x", "two\nlines\n---\nx", "* * *\n# x", "- a\n\n\n- b\n\n# x", "  ## indented\n   ### more", "## closed ##\n## C# \n", "a\n-\nb", "- \n  # x\n# y", "[a]: http://x.test\n---\n# x",
];
const PIECES = [
  "# One", "## Two", "### Three ###", "#", " ## In one", "    # In four", "\t# Tab", "text", "more text  ", "", "", "", "---", "===", "-", "- item", "- ", "  # nested", "  text", "1. first", "2. second", "   ### deep",
  "```", "````", "~~~", "```js", "  ```", "> quote", "> # q", "* * *", "<!--", "-->", "<div>", "</div>", "<b>x</b> y", "<!-- x -->", "| a | b |", "|---|---|", "Trash day:", "**Bold**", "#hash", "\\# escaped", "🗑️ bins", "+ plus", "- - two", "-\tx", "a | b", "--- | ---",
];
let state = Number(seed);
const random = (n) => {
  state = (state + 0x6d2b79f5) | 0;
  let t = Math.imul(state ^ (state >>> 15), 1 | state);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
};
const docs = [...CASES];
for (let i = 0; i < Number(many); i++) {
  docs.push(Array.from({ length: 2 + random(9) }, () => PIECES[random(PIECES.length)]).join(random(4) ? "\n" : "\r\n"));
}

const out = execFileSync("psql", ["-X", "-d", db, "-v", "ON_ERROR_STOP=1", "-At"], {
  encoding: "utf8", maxBuffer: 1 << 28,
  input: docs.map((d, i) => `select ${i}, coalesce((select json_agg(json_build_array(starts, level) order by n) from public.md_headings(convert_from(decode('${Buffer.from(d).toString("base64")}', 'base64'), 'UTF8'))), '[]');`).join("\n"),
});
let wrong = 0, wrongCases = 0;
const lines = out.trim().split("\n");
lines.forEach((line, i) => {
  const got = line.slice(line.indexOf("|") + 1).replace(/\s/g, "");
  const want = JSON.stringify(onPage(docs[i]).map(([at, level]) => [at, level]));
  if (got !== want) {
    wrong++; if (i < CASES.length) wrongCases++;
    if (wrong <= Number(process.env.SHOW ?? 5)) console.log("DIFFERS", JSON.stringify(docs[i]), "database", got, "page", want);
  }
});
console.log(`${docs.length} documents (${CASES.length} by hand), ${docs.length - wrong} the same, ${wrong} different (${wrongCases} by hand)`);
process.exit(wrong ? 1 : 0);
