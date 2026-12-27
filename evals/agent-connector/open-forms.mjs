// The site's own forms, in a real browser, while something else changes the same
// property (PRD 43 s2b): SUITES="open-forms" parity.sh. Needs Playwright, found
// globally or in the project; it isn't a dependency.
import { createRequire } from "node:module";
import { execSync } from "node:child_process";
import { BASE, cookie, id, sql } from "./stack.mjs";

const require = createRequire(import.meta.url);
let playwright;
try { playwright = require("playwright"); } catch { playwright = require(`${execSync("npm root -g", { encoding: "utf8" }).trim()}/playwright`); }
let failed = 0, count = 0;
function check(ok, name, extra) {
  count++; if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : `  ${JSON.stringify(extra)}`}`);
}
const P1 = id(2, 1), PLUMBER = id(8, 3);
const col = (c) => sql(`select ${c} from properties where id = '${P1}'`).replaceAll("\r", "");
const set = (s) => sql(`update properties set ${s} where id = '${P1}'`);
set(`how_to = 'Old text.', guidelines = 'Strip the beds.', address = '1 Old Road', wifi_network = 'Old-Net', wifi_password = 'old'`);

const browser = await playwright.chromium.launch();
const context = await browser.newContext({ viewport: { width: 1100, height: 1000 } });
await context.addCookies(cookie(2).split("; ").map((c) => ({ name: c.slice(0, c.indexOf("=")), value: c.slice(c.indexOf("=") + 1), url: BASE })));
const page = await context.newPage();
const problems = [];
page.on("pageerror", (e) => problems.push(String(e)));
const open = async (path) => { await page.goto(`${BASE}${path}`, { waitUntil: "networkidle" }); };
const shot = (name) => process.env.SHOTS && page.screenshot({ path: `${process.env.SHOTS}/${name}.png`, fullPage: true });

// ---- The edit form
await open("/properties/p43-one/edit");
const main = page.locator("form").filter({ has: page.locator("#how_to") });
const save = main.getByRole("button", { name: "Save Changes" });
const says = (text, where = main) => where.getByText(text).waitFor({ timeout: 10000 }).then(() => true, () => false);
set(`how_to = 'Old text.' || chr(10) || chr(10) || '## Cleaning' || chr(10) || chr(10) || 'Mop.'`);
await page.fill("#address", "2 New Road");
await save.click();
check(await says("Saved.") && col("address") === "2 New Road" && col("how_to").includes("Mop."), "edit form: saving the address keeps what was added meanwhile", [col("address"), col("how_to")]);
check((await page.inputValue("#how_to")).includes("Mop.") && (await page.inputValue("#address")) === "2 New Road", "and the form now shows both");
await page.fill("#how_to", `${await page.inputValue("#how_to")}\n\nMine.`);
await save.click();
await page.waitForFunction(() => !document.querySelector("fieldset[disabled]"));
check(col("how_to").endsWith("Mop.\n\nMine.") && await says("Saved."), "saving again without a reload works", col("how_to"));

set(`how_to = 'Someone else''s.'`);
await page.fill("#how_to", "My long text.\n\nWith two lines.");
await page.fill("#name", "Renamed");
await page.fill("#max_guests", "5");
await page.getByRole("button", { name: "Add Peak Period" }).click();
await main.getByPlaceholder("07-01").last().fill("12-20");
await main.getByPlaceholder("08-31").last().fill("12-31");
const peaks = await page.inputValue("input[name=peak_period_ranges]");
await save.click();
check(await says(/How things work here changed while you had this page open, so nothing was saved/), "edit form: someone else changed the same thing, and it says so");
check((await page.inputValue("#how_to")) === "My long text.\n\nWith two lines." && (await page.inputValue("#name")) === "Renamed" && (await page.inputValue("#max_guests")) === "5" && (await page.inputValue("input[name=peak_period_ranges]")) === peaks, "everything typed is still there");
check(col("how_to") === "Someone else's." && col("name") === "Property One", "nothing was saved");
await shot("edit-refused");
await save.click();
await page.waitForFunction(() => !document.querySelector("fieldset[disabled]"));
check(col("how_to") === "Someone else's.", "pressing Save again doesn't force it");
await page.reload({ waitUntil: "networkidle" });
check((await page.inputValue("#how_to")) === "Someone else's." && (await page.inputValue("#name")) === "Property One", "a reload shows what's there now");

// ---- A contact
const row = page.locator("form").filter({ has: page.locator(`[id="${PLUMBER}-phone"]`) });
const box = (f) => page.locator(`[id="${PLUMBER}-${f}"]`);
const contact = (f) => sql(`select ${f} from property_contacts where id = '${PLUMBER}'`);
sql(`update property_contacts set phone = '555-0170' where id = '${PLUMBER}'`);
await box("notes").fill("Call first");
await row.getByRole("button", { name: "Save" }).click();
check(await says("Saved.", row) && contact("phone") === "555-0170" && contact("notes") === "Call first" && (await box("phone").inputValue()) === "555-0170", "contact: saving the notes keeps the new phone, and shows it");
sql(`update property_contacts set phone = '555-0171' where id = '${PLUMBER}'`);
await box("phone").fill("555-0999");
await box("name").fill("Paz");
await box("kind").selectOption("emergency");
await row.getByRole("button", { name: "Save" }).click();
check(await says(/^Phone changed while you had this page open/, row) && (await box("phone").inputValue()) === "555-0999" && (await box("name").inputValue()) === "Paz" && (await box("kind").inputValue()) === "emergency" && contact("phone") === "555-0171" && contact("name") === "Pat Plumber", "contact: the same detail changed: says so, saves nothing, keeps what's typed");

// ---- Smart Intake's review forms
await open("/properties/p43-one/edit/intake?mode=paste");
await page.fill("#paste-text", "Bins go out on Monday. Shoes off indoors. Wi-Fi is Test-Net, password test-pass.");
await page.getByRole("button", { name: "Sort This Out" }).click();
await page.waitForSelector("#intake-how_to", { timeout: 15000 });
set(`address = '3 Newer Road', guidelines = 'Changed since.'`);
await page.getByRole("button", { name: "Save How to" }).click();
await page.getByText("Saved to Property One.").first().waitFor({ timeout: 10000 });
check(col("how_to") === "Someone else's.\n\nBins go out on Monday." && col("address") === "3 Newer Road" && col("guidelines") === "Changed since.", "intake: saving one part leaves the rest of the page alone", [col("how_to"), col("address")]);
await page.waitForLoadState("networkidle");
const typed = `${await page.inputValue("#intake-guidelines")}\nAnd mine.`;
await page.fill("#intake-guidelines", typed);
await page.getByRole("button", { name: "Save Guidelines" }).click();
check(await says(/House rules changed while you had this page open/, page) && (await page.inputValue("#intake-guidelines")) === typed && col("guidelines") === "Changed since.", "intake: the same part changed: says so, saves nothing, keeps what's typed");
await shot("intake-refused");
await page.getByRole("button", { name: "Save Wi-Fi" }).click();
await page.getByText(/now shows the network/).waitFor({ timeout: 10000 });
check(col("wifi_network") === "Test-Net" && col("wifi_password") === "test-pass" && col("guidelines") === "Changed since.", "intake: Wi-Fi saves on its own");
check(problems.length === 0, "no errors in the browser", problems);

await browser.close();
console.log(`${count} checks, ${failed ? `${failed} FAILED` : "ALL PASSED"}`);
process.exit(failed ? 1 : 0);
