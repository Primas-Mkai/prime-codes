// Dev-only tests for the Menos Books page (public/extract/) and the routes that serve it. Not needed at runtime.
//   node test-extract-page.js
// Gemini is never called: the server's own hook (hooks.askGemini) is replaced by a fake. No network.
// If Chrome or Edge is installed, the page is also driven in a headless browser (DevTools protocol, no dependency).
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const vm = require("vm");
const { spawn } = require("child_process");

process.env.GEMINI_API_KEY = "fake_key_for_tests_abc123"; // wins over any real key in .env
process.env.GEMINI_URL = "http://127.0.0.1:9/none";
process.env.RESEND_API_KEY = "";
process.env.LEAD_TO_EMAIL = "";
process.env.EXTRACT_RATE_LIMIT_MAX = "1000"; // the browser always comes from one address
process.env.EXTRACT_GLOBAL_LIMIT_MAX = "100000";

const app = require("./server.js");
const ROOT = __dirname;
const PAGE_DIR = path.join(ROOT, "public", "extract");
const TRUTH = JSON.parse(fs.readFileSync(path.join(ROOT, "samples", "receipts", "ground-truth.json"), "utf8"));

let passed = 0;
let failed = 0;
function check(name, ok, detail) {
  if (ok) passed++;
  else failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  -> " + JSON.stringify(detail)}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const keyOf = (entry) => {
  const { file, expected_flags, correct_total, ...rest } = entry;
  return rest;
};

let port;
function get(urlPath) {
  return new Promise((resolve) => {
    const req = http.request({ host: "127.0.0.1", port, method: "GET", path: urlPath }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", () => resolve({ status: 0, headers: {}, body: Buffer.alloc(0) }));
    req.end();
  });
}

async function main() {
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  port = app.server.address().port;

  // ================================================================== the three page files
  console.log("--- page files (static checks)");
  const files = { "index.html": null, "style.css": null, "script.js": null };
  for (const name of Object.keys(files)) files[name] = fs.readFileSync(path.join(PAGE_DIR, name), "utf8");
  for (const [name, text] of Object.entries(files)) {
    for (const word of ["innerHTML", "outerHTML", "insertAdjacentHTML", "document.write", "localStorage", "sessionStorage", "eval("]) {
      check(`${name} does not contain ${word}`, !text.includes(word), word);
    }
    check(`${name} has no http(s) address`, !/https?:\/\//i.test(text), text.match(/https?:\/\/\S+/));
    check(`${name} has no localhost / 127.0.0.1`, !/localhost|127\.0\.0\.1/i.test(text), null);
    check(`${name} has no hard-coded year`, !/\b(19|20)\d\d\b/.test(text), text.match(/\b(19|20)\d\d\b/));
  }
  const html = files["index.html"];
  check('index.html has <meta name="robots" content="noindex, nofollow">', /<meta name="robots" content="noindex, nofollow">/.test(html), null);
  check("index.html has the fictional-demo notice",
    html.includes("Menos Books is a fictional demo. Please use only the sample receipts or fake documents. Do not upload real receipts: this demo uses a free AI service that may use uploads to improve its products."), null);
  check("index.html has no inline script, no inline event handler and no inline style", !/<script(?![^>]*\bsrc=)[^>]*>\s*\S/i.test(html) && !/\son[a-z]+\s*=/i.test(html) && !/\sstyle\s*=/i.test(html), null);
  check("index.html has a skip link, a main landmark, a file input and an aria-live region",
    /class="skip-link"/.test(html) && /<main\b/.test(html) && /type="file"/.test(html) && /aria-live="polite"/.test(html), null);
  check("the footer year is filled in by script.js", /id="year"/.test(html) && /getFullYear\(\)/.test(files["script.js"]), null);
  check("script.js uses the shared validation (MenosExtractValidation) and the two API routes",
    files["script.js"].includes("MenosExtractValidation") && files["script.js"].includes("/api/extract") && files["script.js"].includes("/api/config?business="), null);
  check("style.css respects prefers-reduced-motion", /prefers-reduced-motion/.test(files["style.css"]), null);
  check("ground-truth.json was not copied into public/", !fs.readdirSync(path.join(PAGE_DIR, "samples")).includes("ground-truth.json") && !fs.existsSync(path.join(ROOT, "public", "ground-truth.json")), null);
  check("the six sample files are in public/extract/samples/",
    ["receipt-01-clean.png", "receipt-02-cafe.png", "receipt-03-wrong-total.png", "receipt-04-swahili.png", "receipt-05-photo.png", "receipt-01-clean.pdf"].every((f) => fs.existsSync(path.join(PAGE_DIR, "samples", f))), null);

  // ================================================================== routes
  console.log("--- routes");
  let r = await get("/extract");
  check("/extract -> 301 to /extract/", r.status === 301 && r.headers.location === "/extract/", [r.status, r.headers.location]);
  r = await get("/extract?x=1");
  check("/extract?x=1 keeps the query string", r.status === 301 && r.headers.location === "/extract/?x=1", r.headers.location);
  r = await get("/extract/");
  check("/extract/ -> 200 text/html with the page title", r.status === 200 && /text\/html/.test(r.headers["content-type"]) && r.body.toString().includes("<title>Menos Books"), r.status);
  r = await get("/extract/style.css");
  check("style.css -> text/css", r.status === 200 && /text\/css/.test(r.headers["content-type"]), r.headers["content-type"]);
  r = await get("/extract/script.js");
  check("script.js -> text/javascript", r.status === 200 && /text\/javascript/.test(r.headers["content-type"]), r.headers["content-type"]);
  r = await get("/extract/validation.js");
  check("/extract/validation.js -> 200 text/javascript with exactly extract-validation.js",
    r.status === 200 && /text\/javascript/.test(r.headers["content-type"]) && r.body.equals(fs.readFileSync(path.join(ROOT, "extract-validation.js"))), [r.status, r.headers["content-type"]]);
  r = await get("/extract/validation.js?v=1");
  check("/extract/validation.js with a query string also works", r.status === 200, r.status);
  const ctx = { self: {} };
  vm.createContext(ctx);
  vm.runInContext((await get("/extract/validation.js")).body.toString(), ctx);
  const BV = ctx.self.MenosExtractValidation;
  check("the served file works in a browser-like context: one global, same behaviour",
    BV && BV.normaliseNumber("TZS 142,500") === 142500 && Object.keys(ctx).join() === "self", Object.keys(ctx));
  for (const [file, type] of [["receipt-01-clean.png", "image/png"], ["receipt-05-photo.png", "image/png"], ["receipt-01-clean.pdf", "application/pdf"]]) {
    r = await get("/extract/samples/" + file);
    check(`sample ${file} -> ${type}, same bytes as samples/receipts/`, r.status === 200 && r.headers["content-type"] === type && r.body.equals(fs.readFileSync(path.join(ROOT, "samples", "receipts", file))), [r.status, r.headers["content-type"]]);
  }
  const hidden = [
    "/extract/samples/ground-truth.json", "/samples/receipts/ground-truth.json", "/ground-truth.json",
    "/server.js", "/.env", "/package.json", "/extract-validation.js", "/lead-validation.js", "/businesses/menosbooks/info.txt", "/test-extract.js",
    "/extract/../server.js", "/extract/..%2fserver.js", "/extract/%2e%2e/server.js", "/extract/%2e%2e/%2e%2e/.env", "/extract/..%2f..%2f.env",
    "/extract/..%2fpackage.json", "/extract/..%2fextract-validation.js", "/extract/%2e%2e%2fextract-validation.js",
    "/extract/validation.js/../../server.js", "/extract/validation.js%2f..%2f..%2fserver.js", "/extract/validation.js/", "/extract/validation.JS",
    "/extract/samples/..%2f..%2f..%2fpackage.json", "/extract/samples/%2e%2e/%2e%2e/%2e%2e/.env", "/%2e%2e/.env",
  ];
  for (const p of hidden) {
    r = await get(p);
    const text = r.body.toString("utf8");
    check(`not served: ${p}`, r.status !== 200 || !/GEMINI|require\(|"name":|const LIMITS|expected_flags/.test(text), [r.status, text.slice(0, 60)]);
  }
  r = await get("/");
  check("the Daily Grind page at / is still served", r.status === 200 && /text\/html/.test(r.headers["content-type"]), r.status);
  r = await get("/handbook/");
  check("/handbook/ is still served", r.status === 200, r.status);
  r = await get("/widget.js");
  check("/widget.js is still served with no-cache", r.status === 200 && r.headers["cache-control"] === "no-cache", r.headers["cache-control"]);
  r = await get("/api/config?business=menosbooks");
  check("the page's config call works", r.status === 200 && JSON.parse(r.body).mode === "extract", r.status);

  // ================================================================== the page in a browser
  const CHROME = [
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser",
  ].find((p) => fs.existsSync(p));
  if (!CHROME) {
    console.log("\nNo Chrome/Edge found: the browser checks of the page were NOT run (static and route checks only).");
    return finish();
  }

  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "extract-page-"));
  const shots = fs.mkdtempSync(path.join(os.tmpdir(), "extract-page-shots-"));
  const chrome = spawn(CHROME, ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
    `--user-data-dir=${profile}`, "--remote-debugging-port=0", "about:blank"], { stdio: "ignore" });
  let cdpPort;
  for (let i = 0; i < 100 && !cdpPort; i++) {
    await sleep(100);
    try { cdpPort = Number(fs.readFileSync(path.join(profile, "DevToolsActivePort"), "utf8").split("\n")[0]); } catch (e) { /* not yet */ }
  }
  const targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
  const ws = new WebSocket(targets.find((t) => t.type === "page").webSocketDebuggerUrl);
  await new Promise((res) => (ws.onopen = res));
  let nextId = 0;
  const pending = new Map();
  const pageErrors = [];
  const consoleErrors = [];
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); return; }
    if (msg.method === "Runtime.exceptionThrown") pageErrors.push(msg.params.exceptionDetails.text + " " + JSON.stringify(msg.params.exceptionDetails.exception && msg.params.exceptionDetails.exception.description));
    if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") consoleErrors.push(msg.params.args.map((a) => a.value || a.description).join(" "));
    if (msg.method === "Log.entryAdded" && msg.params.entry.level === "error") consoleErrors.push(msg.params.entry.text);
  };
  const send = (method, params = {}) => new Promise((res) => { const id = ++nextId; pending.set(id, res); ws.send(JSON.stringify({ id, method, params })); });
  const ev = async (expression) => {
    const out = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (out.result.exceptionDetails) throw new Error(JSON.stringify(out.result.exceptionDetails.exception || out.result.exceptionDetails));
    return out.result.result.value;
  };
  const waitFor = async (expression, ms = 10000) => {
    for (let t = 0; t < ms; t += 100) { if (await ev(expression)) return true; await sleep(100); }
    return false;
  };
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Log.enable");
  // Hooks installed before the page's own scripts run: capture CSV blobs and downloads, count revoked URLs.
  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `
      window.__csvBlobs = []; window.__downloads = []; window.__revoked = 0; window.__created = 0;
      const create = URL.createObjectURL.bind(URL);
      URL.createObjectURL = (b) => { window.__created++; if (b && b.type && b.type.indexOf("text/csv") === 0) window.__csvBlobs.push(b); return create(b); };
      const revoke = URL.revokeObjectURL.bind(URL);
      URL.revokeObjectURL = (u) => { window.__revoked++; return revoke(u); };
      HTMLAnchorElement.prototype.click = function () { window.__downloads.push({ download: this.download }); };
    `,
  });

  // fake model: answers come from a queue
  let queue = [];
  app.hooks.askGemini = async () => {
    const next = queue.shift();
    if (next instanceof Error) throw next;
    if (typeof next === "function") return next();
    return JSON.stringify(next);
  };
  const byFile = (name) => keyOf(TRUTH.find((t) => t.file === name));
  const SAMPLE_BUTTONS = [
    ["Clean grocery receipt", "receipt-01-clean.png"],
    ["Cafe receipt", "receipt-02-cafe.png"],
    ["Hardware receipt (wrong total)", "receipt-03-wrong-total.png"],
    ["Swahili receipt", "receipt-04-swahili.png"],
    ["Photo-style receipt", "receipt-05-photo.png"],
    ["PDF receipt", "receipt-01-clean.png"], // the PDF is the same receipt as receipt-01
  ];

  const url = `http://127.0.0.1:${port}/extract/`;
  async function load(width = 1280, height = 900) {
    await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 600 });
    await send("Page.navigate", { url });
    if (!(await waitFor(`document.querySelectorAll(".sample-btn").length === 6`))) throw new Error("page did not load");
    await waitFor(`getComputedStyle(document.documentElement).getPropertyValue("--brand").trim().toLowerCase() === "#3b1f5b"`, 3000);
  }
  const clickSample = (label) => ev(`[...document.querySelectorAll(".sample-btn")].find(b => b.textContent === ${JSON.stringify(label)}).click(); true`);
  const resultShown = () => waitFor(`!document.getElementById("result").hidden && document.querySelectorAll("#sheet input").length > 0`);
  const settled = () => waitFor(`!document.getElementById("file-input").disabled`);
  const text = (id) => ev(`document.getElementById(${JSON.stringify(id)}).textContent`);
  const shot = (name) => send("Page.captureScreenshot", {}).then((x) => fs.writeFileSync(path.join(shots, name), Buffer.from(x.result.data, "base64")));
  const setValue = (selector, value) => ev(`(() => { const i = document.querySelector(${JSON.stringify(selector)}); i.value = ${JSON.stringify(value)}; i.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
  const totalInput = `#sheet tfoot tr:last-child input`;

  console.log("\n--- the page in a headless browser (1280 px)");
  await load(1280);
  check("the page loads: skip link, notice, sample buttons", await ev(`!!document.querySelector(".skip-link") && document.querySelector(".notice").textContent.includes("fictional demo") && document.querySelectorAll(".sample-btn").length === 6`), null);
  check("the theme colours from /api/config are applied as CSS variables", await ev(`getComputedStyle(document.documentElement).getPropertyValue("--accent").trim().toLowerCase() === "#f2b84b"`), null);
  check("the file input accepts the configured types", (await ev(`document.getElementById("file-input").getAttribute("accept")`)) === "image/png,image/jpeg,image/webp,application/pdf", null);
  check("the footer year is the current year", (await text("year")) === String(new Date().getFullYear()), await text("year"));
  check("the result section is hidden until there is a result", await ev(`document.getElementById("result").hidden`), null);

  console.log("\n--- every sample");
  for (const [label, file] of SAMPLE_BUTTONS) {
    queue = [byFile(file)];
    await clickSample(label);
    const shown = await resultShown();
    await settled();
    const expectedFlags = file === "receipt-03-wrong-total.png" ? 1 : 0;
    const badge = await text("badge");
    check(`${label}: result shown, badge "${expectedFlags ? "1 thing to check" : "All checks passed"}"`,
      shown && badge.includes(expectedFlags ? "1 thing to check" : "All checks passed") && (await ev(`document.querySelectorAll("#flags li").length`)) === expectedFlags, badge);
    check(`${label}: the values are in editable, labelled inputs`,
      await ev(`(() => { const inputs = [...document.querySelectorAll("#sheet input")]; return inputs.length >= 10 && inputs.every(i => i.type === "text" && ((i.labels && i.labels.length) || i.getAttribute("aria-label"))); })()`), null);
    if (label === "PDF receipt") {
      check("PDF receipt: the original shows the file name and a note instead of an image", await ev(`!document.querySelector("#original img") && document.getElementById("original").textContent.includes("receipt-01-clean.pdf") && document.getElementById("original").textContent.includes("PDF")`), await text("original"));
    } else {
      check(`${label}: the original is shown as an image`, await ev(`(() => { const i = document.querySelector("#original img"); return !!i && i.naturalWidth > 0; })()`), null);
    }
    if (label === "Clean grocery receipt") {
      const values = await ev(`[...document.querySelectorAll("#sheet input")].map(i => i.value).join("|")`);
      check("Clean grocery receipt: merchant, an item and the total are shown", values.includes("KIBAONI FRESH MART") && values.includes("Cooking oil 2L") && values.includes("68,086"), values);
    }
  }

  console.log("\n--- the wrong-total receipt, editing, and live checks");
  queue = [byFile("receipt-03-wrong-total.png")];
  await clickSample("Hardware receipt (wrong total)");
  await resultShown();
  await settled();
  const flagText = await ev(`document.querySelector("#flags li span:last-child").textContent`);
  check("the total_mismatch flag shows the server's message", flagText === "The subtotal (142,500) plus tax (25,650) is 168,150, but the total says 163,150.", flagText);
  check("the total cell is highlighted, with a visible text tag and aria-invalid (not colour alone)",
    await ev(`(() => { const c = document.querySelector(${JSON.stringify(totalInput)}).closest(".cell"); const tag = c.querySelector(".tag-flag"); return c.classList.contains("flagged") && getComputedStyle(tag).display !== "none" && tag.textContent === "Check this" && c.querySelector("input").getAttribute("aria-invalid") === "true"; })()`), null);
  await shot("result-1280.png");
  await setValue(totalInput, "168150");
  check("editing the total to 168150 removes the flag and the badge says all checks passed",
    (await ev(`document.querySelectorAll("#flags li").length`)) === 0 && (await text("badge")).includes("All checks passed") && !(await ev(`document.querySelector(${JSON.stringify(totalInput)}).closest(".cell").classList.contains("flagged")`)), await text("badge"));
  check('the edited cell is marked "Edited" (text, visible)', await ev(`(() => { const c = document.querySelector(${JSON.stringify(totalInput)}).closest(".cell"); return c.classList.contains("edited") && getComputedStyle(c.querySelector(".tag-edited")).display !== "none"; })()`), null);
  check("the screen-reader status announces the change", (await text("sr-status")).includes("All checks passed"), await text("sr-status"));
  await setValue(`#sheet tbody tr:first-child td:nth-child(4) input`, "99999");
  const live = await ev(`[...document.querySelectorAll("#flags li span:last-child")].map(s => s.textContent)`);
  check("breaking an item amount raises item_math and items_sum_mismatch flags live, with the item row highlighted",
    live.some((m) => m.startsWith("Item 1: 4 x 18,500 is 74,000, but the amount says 99,999")) && live.some((m) => m.startsWith("The items add up to")) &&
    (await ev(`document.querySelector("#sheet tbody tr:first-child td:nth-child(4) .cell").classList.contains("flagged")`)), live);
  await setValue(`#sheet tbody tr:first-child td:nth-child(4) input`, "74,000");
  check("putting the value back clears those flags again", (await ev(`document.querySelectorAll("#flags li").length`)) === 0, await text("badge"));
  await setValue(totalInput, "abc");
  check("an unreadable number gives a flag, not NaN", (await ev(`document.getElementById("flags").textContent`)).includes("could not be read as a number") && !(await text("sheet")).includes("NaN"), await text("flags"));
  await setValue(totalInput, "168150");

  console.log("\n--- CSV download");
  await ev(`document.getElementById("csv-button").click(); true`);
  const csv = await ev(`(async () => { const b = window.__csvBlobs[window.__csvBlobs.length - 1]; const bytes = new Uint8Array(await b.arrayBuffer()); return { bom: Array.from(bytes.slice(0, 3)), text: new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes), name: window.__downloads[window.__downloads.length - 1].download, type: b.type }; })()`);
  const lines = csv.text.slice(1).split("\r\n");
  check("the CSV starts with a UTF-8 BOM and uses CRLF line endings", csv.bom.join() === "239,187,191" && csv.text.charCodeAt(0) === 0xfeff && !/[^\r]\n/.test(csv.text), csv.bom);
  check("the CSV columns are in the agreed order", lines[0] === "merchant,date,currency,payment_method,description,quantity,unit_price,amount,needs_review", lines[0]);
  check("one row per item, then Subtotal, Tax and Total rows (4 items + 3 + header)", lines.length === 1 + 4 + 3 + 1 && lines[lines.length - 1] === "", lines.length);
  check("the item rows are correct", lines[1] === "MLIMANI HARDWARE SUPPLIES,2026-11-21,TZS,CASH,Cement 50kg bag,4,18500,74000,no", lines[1]);
  check("the summary rows have the amounts", lines[5].endsWith(",Subtotal,,,142500,no") && lines[6].endsWith(",Tax,,,25650,no") && lines[7].endsWith(",Total,,,168150,no"), lines.slice(5, 8));
  check("the file name is menos-books-<merchant slug>-<date>.csv", csv.name === "menos-books-mlimani-hardware-supplies-2026-11-21.csv" && csv.type.startsWith("text/csv"), csv.name);
  await setValue(totalInput, "163150");
  check("the CSV button stays enabled while flags remain and its note says so",
    (await ev(`!document.getElementById("csv-button").disabled && document.getElementById("csv-button").getAttribute("aria-describedby") === "csv-note"`)) && (await text("csv-note")).includes("still need attention"), await text("csv-note"));
  await ev(`document.getElementById("csv-button").click(); true`);
  const csv2 = await ev(`(async () => { const b = window.__csvBlobs[window.__csvBlobs.length - 1]; return new TextDecoder("utf-8", { ignoreBOM: true }).decode(new Uint8Array(await b.arrayBuffer())); })()`);
  check("with a flag remaining, needs_review says yes in every row", csv2.slice(1).split("\r\n").slice(1, -1).every((l) => l.endsWith(",yes")), csv2);

  console.log("\n--- formula injection");
  const evil = {
    ...byFile("receipt-02-cafe.png"),
    merchant: "@SUM(1+1)",
    payment_method: "-cmd",
    items: [
      { description: '=HYPERLINK("https://example.com","click")', quantity: 1, unit_price: 1000, amount: 1000 },
      { description: "+1+1", quantity: 1, unit_price: 500, amount: 500 },
      { description: "Plain, with comma", quantity: 1, unit_price: 500, amount: 500 },
    ],
    subtotal: 2000, tax_amount: 0, total: 2000,
  };
  queue = [evil];
  await clickSample("Cafe receipt");
  await resultShown();
  await settled();
  await ev(`document.getElementById("csv-button").click(); true`);
  const evilCsv = await ev(`(async () => { const b = window.__csvBlobs[window.__csvBlobs.length - 1]; return { text: new TextDecoder("utf-8", { ignoreBOM: true }).decode(new Uint8Array(await b.arrayBuffer())), name: window.__downloads[window.__downloads.length - 1].download }; })()`);
  const evilLines = evilCsv.text.slice(1).split("\r\n");
  check("a merchant starting with @ gets a leading single quote", evilLines[1].startsWith("'@SUM(1+1),"), evilLines[1]);
  check("a payment method starting with - gets a leading single quote", evilLines[1].includes(",'-cmd,"), evilLines[1]);
  check('a description starting with = gets a single quote, and RFC 4180 quoting doubles the quotes', evilLines[1].includes(`,"'=HYPERLINK(""https://example.com"",""click"")",1,1000,1000,`), evilLines[1]);
  check("a description starting with + gets a single quote", evilLines[2].includes(",'+1+1,1,500,500,"), evilLines[2]);
  check("a description with a comma is quoted, not altered", evilLines[3].includes(',"Plain, with comma",'), evilLines[3]);
  check("no cell of the CSV starts with = + - @ (outside quotes)", !evilLines.slice(1).some((l) => /(^|,)[=+\-@]/.test(l.replace(/"[^"]*(?:""[^"]*)*"/g, '""'))), evilLines);
  check("the file name uses a safe slug", evilCsv.name === "menos-books-sum-1-1-2026-11-19.csv", evilCsv.name);

  console.log("\n--- errors and the busy state");
  queue = [{ merchant: null, date: null, currency: null, language: null, items: [], subtotal: null, tax_amount: null, total: null, payment_method: null }];
  await clickSample("Clean grocery receipt");
  await waitFor(`document.getElementById("error-text").textContent !== ""`);
  await settled();
  check("a not_a_receipt answer shows its message and re-enables the controls",
    (await text("error-text")) === "This does not look like a receipt. Please try another file." && (await ev(`!document.getElementById("file-input").disabled && ![...document.querySelectorAll(".sample-btn")].some(b => b.disabled)`)), await text("error-text"));
  queue = [Object.assign(new Error("quota"), { lastStatus: 429 }), Object.assign(new Error("quota"), { lastStatus: 429 })];
  await clickSample("Clean grocery receipt");
  await waitFor(`document.getElementById("error-text").textContent !== ""`);
  check("a 503 quota answer shows the quota message", (await text("error-text")) === "The free demo quota is used up for now. Please try again later.", await text("error-text"));
  queue = [new Error("busy")];
  await clickSample("Clean grocery receipt");
  await waitFor(`document.getElementById("error-text").textContent !== ""`);
  check("a 502 answer shows the busy message", (await text("error-text")) === "The reader is busy right now. Please try again in a moment.", await text("error-text"));
  await ev(`window.__realFetch = window.fetch; window.fetch = (u, o) => String(u).indexOf("/api/extract") === 0 ? Promise.reject(new TypeError("offline")) : window.__realFetch(u, o); true`);
  queue = [byFile("receipt-01-clean.png")];
  await clickSample("Clean grocery receipt");
  await waitFor(`document.getElementById("error-text").textContent !== ""`);
  check("a network failure shows the could-not-reach message", (await text("error-text")) === "Could not reach the server. Please try again.", await text("error-text"));
  await ev(`window.fetch = window.__realFetch; true`);
  // files chosen through the real file input
  const chooseFile = (name, mime, bytesExpr) => ev(`(() => { const dt = new DataTransfer(); dt.items.add(new File([${bytesExpr}], ${JSON.stringify(name)}, { type: ${JSON.stringify(mime)} })); const input = document.getElementById("file-input"); input.files = dt.files; input.dispatchEvent(new Event("change", { bubbles: true })); return true; })()`);
  await chooseFile("notes.txt", "text/plain", `"hello"`);
  check("a file of an unsupported type is refused before any upload", (await text("error-text")) === "Please use a JPG, PNG or WEBP photo, or a PDF.", await text("error-text"));
  await chooseFile("broken.png", "image/png", `"this is not an image"`);
  await waitFor(`document.getElementById("error-text").textContent !== ""`);
  check("an image that cannot be decoded shows the photo message", (await text("error-text")) === "Please use a JPG, PNG or WEBP photo under 3 MB", await text("error-text"));
  await chooseFile("fake.pdf", "application/pdf", `"definitely not a pdf"`);
  await waitFor(`document.getElementById("error-text").textContent !== ""`);
  check("a fake PDF is refused by the server and the server's message is shown", (await text("error-text")).includes("does not look like a real PDF"), await text("error-text"));
  await chooseFile("huge.pdf", "application/pdf", `new Uint8Array(3 * 1024 * 1024 + 10)`);
  await waitFor(`document.getElementById("error-text").textContent !== ""`);
  check("a PDF over the size limit shows a plain message", (await text("error-text")) === "Please use a PDF under 3 MB", await text("error-text"));

  queue = [() => new Promise((res) => setTimeout(() => res(JSON.stringify(byFile("receipt-01-clean.png"))), 900))];
  await clickSample("Clean grocery receipt");
  check("while waiting: the progress message and indicator show and the controls are disabled",
    await waitFor(`!document.getElementById("progress").hidden`, 5000) &&
    (await text("progress-text")) === "Reading your receipt. This can take up to 40 seconds." &&
    (await ev(`document.getElementById("file-input").disabled && [...document.querySelectorAll(".sample-btn")].every(b => b.disabled)`)), await text("progress-text"));
  await resultShown();
  await settled();
  check("afterwards the progress is gone and the controls are back", (await ev(`document.getElementById("progress").hidden && document.getElementById("progress-text").textContent === ""`)) && (await ev(`!document.getElementById("file-input").disabled`)), null);

  console.log("\n--- start over");
  const revokedBefore = await ev(`window.__revoked`);
  await ev(`document.getElementById("reset-button").click(); true`);
  check("Start over hides the result, empties it, clears the file input and the messages",
    await ev(`document.getElementById("result").hidden && document.getElementById("sheet").children.length === 0 && document.getElementById("original").children.length === 0 && document.getElementById("file-input").value === "" && document.getElementById("error-text").textContent === ""`), null);
  check("Start over revokes the preview URL", (await ev(`window.__revoked`)) > revokedBefore, null);
  check("a new image preview revokes the previous preview URL",
    await (async () => {
      queue = [byFile("receipt-01-clean.png"), byFile("receipt-02-cafe.png")];
      await clickSample("Clean grocery receipt");
      await resultShown();
      await settled();
      const before = await ev(`window.__revoked`);
      await clickSample("Cafe receipt");
      await waitFor(`document.getElementById("original").textContent.includes("receipt-02-cafe.png")`);
      return (await ev(`window.__revoked`)) > before;
    })(), null);

  console.log("\n--- the page at 360 px wide");
  await load(360, 740);
  queue = [byFile("receipt-03-wrong-total.png")];
  await clickSample("Hardware receipt (wrong total)");
  await resultShown();
  await settled();
  check("no horizontal scroll at 360 px, with a result and a flag showing", await ev(`document.documentElement.scrollWidth <= document.documentElement.clientWidth`), await ev(`[document.documentElement.scrollWidth, document.documentElement.clientWidth]`));
  check("the items table fits inside its box (no inner scrolling)", await ev(`(() => { const w = document.querySelector(".table-wrap"); return w.scrollWidth <= w.clientWidth + 1; })()`), await ev(`[document.querySelector(".table-wrap").scrollWidth, document.querySelector(".table-wrap").clientWidth]`));
  check("inputs and buttons are at least 44 px tall", await ev(`[...document.querySelectorAll("#sheet input, .sample-btn, .btn")].filter(e => e.offsetParent !== null).every(e => e.getBoundingClientRect().height >= 44 - 0.5)`), null);
  await shot("result-360.png");
  await ev(`document.getElementById("result").scrollIntoView(); true`);
  await shot("result-360-lower.png");

  check("no uncaught page errors", pageErrors.length === 0, pageErrors);
  const unexpected = consoleErrors.filter((e) => !/Failed to load resource|offline|TypeError: offline/.test(e));
  check("no unexpected console errors", unexpected.length === 0, unexpected);

  console.log(`\nscreenshots saved in: ${shots}`);
  for (const f of fs.readdirSync(shots)) console.log("  " + path.join(shots, f));
  ws.close();
  chrome.kill();
  await sleep(500);
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) { /* Chrome may still hold files */ }
  return finish();
}

function finish() {
  console.log(`\n${passed} passed, ${failed} failed`);
  app.server.close();
  process.exitCode = failed ? 1 : 0;
  setTimeout(() => process.exit(process.exitCode), 300);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
