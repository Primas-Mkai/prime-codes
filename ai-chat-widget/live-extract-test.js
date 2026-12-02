// Live test of receipt extraction with Gemini. Dev-only; nothing here is used by the server.
//   node live-extract-test.js              all files in samples/receipts/
//   node live-extract-test.js receipt-03   only files whose name contains "receipt-03"
//   node live-extract-test.js --selftest   offline check of the comparison and arithmetic code (no network, no key)
// It sends each image (and the PDF) to the same Gemini OpenAI-compatible endpoint, with the same model order,
// 503/429 fallback and JSON mode as server.js, and compares the answer with samples/receipts/ground-truth.json.
// It never prints the API key or the image data, and it writes no files.
const fs = require("fs");
const path = require("path");
const { normaliseDocument, checkDocument } = require("./extract-validation"); // the same cleaning and checks the server uses

const SELFTEST = process.argv.includes("--selftest");
const FILTER = process.argv.slice(2).find((a) => !a.startsWith("--")) || "";

// --- same settings as server.js ------------------------------------------------
const GEMINI_URL = process.env.GEMINI_URL || "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions";
const MODELS = ["gemini-3.6-flash", "gemini-3.5-flash", "gemini-3.5-flash-lite"]; // tried in this order
const MAX_ROUNDS = 2; // if every model fails with a retryable error, wait and go through the list once more
const ROUND_PAUSE_MS = 1500;
const ATTEMPT_TIMEOUT_MS = 45000;
const TEMPERATURE = 0.1;

const SAMPLES_DIR = path.join(__dirname, "samples", "receipts");
const SYSTEM_PROMPT =
  "You extract data from photos of receipts. Return ONLY a JSON object with these keys: merchant (string), date (string, YYYY-MM-DD), currency (string), language (en or sw), items (array of { description, quantity, unit_price, amount }), subtotal, tax_amount, total, payment_method. All amounts are plain integers in the receipt's currency with no separators. Copy every number EXACTLY as printed on the receipt, even if it looks wrong. Never calculate, correct or guess a value. If a value is missing or unreadable, use null. Do not add any text outside the JSON.";

// --- tiny .env loader, same logic as server.js (it only runs for a real test, never for --selftest) ---
function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return;
  const lines = fs.readFileSync(filePath, "utf8").split("\n");
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex === -1) continue;
    const key = trimmed.slice(0, eqIndex).trim();
    const value = trimmed.slice(eqIndex + 1).trim();
    if (!(key in process.env)) process.env[key] = value;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Talking to Gemini
// ---------------------------------------------------------------------------
class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status; // HTTP status when there was one
  }
}

// A short, single-line error text that can never contain the API key.
function shortMessage(data, text) {
  let msg = "";
  const first = Array.isArray(data) ? data[0] : data;
  if (first && first.error && typeof first.error.message === "string") msg = first.error.message;
  else if (first && typeof first.message === "string") msg = first.message;
  else msg = text || "";
  msg = msg.replace(/\s+/g, " ").trim().slice(0, 200);
  const key = process.env.GEMINI_API_KEY;
  if (key) msg = msg.split(key).join("***");
  return msg || "(no message)";
}

async function callGemini(messages) {
  let last = "unknown";
  for (let round = 1; round <= MAX_ROUNDS; round++) {
    for (const model of MODELS) {
      let response, text, data;
      try {
        response = await fetch(GEMINI_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.GEMINI_API_KEY}` },
          body: JSON.stringify({ model, messages, temperature: TEMPERATURE, response_format: { type: "json_object" } }),
          signal: AbortSignal.timeout(ATTEMPT_TIMEOUT_MS),
        });
        text = await response.text();
        try { data = JSON.parse(text); } catch (e) { data = null; }
      } catch (err) {
        // timeout or network error: try the next model, like server.js
        last = err && err.name ? err.name : "network error";
        console.log(`    ${model}: ${last}, trying the next model`);
        continue;
      }
      if (response.ok) {
        const content = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
        return { content, usage: data && data.usage, model };
      }
      last = `HTTP ${response.status}`;
      // Only 503 (overloaded) and 429 (rate limit) are worth trying another model for.
      if (response.status !== 503 && response.status !== 429) {
        throw new ApiError(shortMessage(data, text), response.status);
      }
      console.log(`    ${model}: HTTP ${response.status}, trying the next model`);
    }
    if (round < MAX_ROUNDS) {
      console.log("    all models busy, retrying in 1.5s");
      await sleep(ROUND_PAUSE_MS);
    }
  }
  throw new ApiError(`all models were busy or unreachable (last: ${last})`, null);
}

function buildMessages(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const mime = ext === ".pdf" ? "application/pdf" : ext === ".png" ? "image/png" : "image/jpeg";
  const dataUrl = `data:${mime};base64,${fs.readFileSync(filePath).toString("base64")}`;
  return [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: [{ type: "text", text: "Extract the data from this receipt." }, { type: "image_url", image_url: { url: dataUrl } }] },
  ];
}

// ---------------------------------------------------------------------------
// Reading the answer
// ---------------------------------------------------------------------------
// Accepts plain JSON or JSON inside a code fence; returns an object or null.
function parseJson(raw) {
  if (typeof raw !== "string") return null;
  let text = raw.trim().replace(/^```[a-zA-Z]*\s*/, "").replace(/\s*```$/, "").trim();
  const attempts = [text];
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start > 0 && end > start) attempts.push(text.slice(start, end + 1));
  for (const candidate of attempts) {
    try {
      const value = JSON.parse(candidate);
      if (value && typeof value === "object" && !Array.isArray(value)) return value;
    } catch (e) { /* try the next candidate */ }
  }
  return null;
}

const norm = (s) => String(s === undefined || s === null ? "" : s).toLowerCase().replace(/\s+/g, " ").trim();
// Whole numbers only: a number, or text made of digits. Anything else is "not a number" (NaN).
function toNumber(v) {
  if (typeof v === "number") return v;
  if (typeof v === "string" && /^\d+$/.test(v.trim())) return Number(v.trim());
  return NaN;
}
const show = (v) => (v === undefined ? "undefined" : JSON.stringify(v));

// ---------------------------------------------------------------------------
// Comparing with the answer key
// ---------------------------------------------------------------------------
function compareWithTruth(got, truth) {
  const lines = [];
  let right = 0;
  let total = 0;
  function field(name, ok, expected, received) {
    total++;
    if (ok) {
      right++;
      lines.push(`  PASS  ${name}`);
    } else {
      lines.push(`  FAIL  ${name}: expected ${show(expected)}, received ${show(received)}`);
    }
  }
  field("merchant", norm(got.merchant) === norm(truth.merchant), truth.merchant, got.merchant);
  field("date", got.date === truth.date, truth.date, got.date);
  field("subtotal", toNumber(got.subtotal) === truth.subtotal, truth.subtotal, got.subtotal);
  field("tax_amount", toNumber(got.tax_amount) === truth.tax_amount, truth.tax_amount, got.tax_amount);
  field("total", toNumber(got.total) === truth.total, truth.total, got.total);

  const gotItems = Array.isArray(got.items) ? got.items : [];
  field("number of items", gotItems.length === truth.items.length, truth.items.length, Array.isArray(got.items) ? gotItems.length : got.items);

  truth.items.forEach((expected, i) => {
    const item = gotItems[i] && typeof gotItems[i] === "object" ? gotItems[i] : {};
    const parts = [];
    const checks = [
      ["description", norm(item.description) === norm(expected.description), expected.description, item.description],
      ["quantity", toNumber(item.quantity) === expected.quantity, expected.quantity, item.quantity],
      ["unit_price", toNumber(item.unit_price) === expected.unit_price, expected.unit_price, item.unit_price],
      ["amount", toNumber(item.amount) === expected.amount, expected.amount, item.amount],
    ];
    for (const [name, ok, exp, rec] of checks) {
      total++;
      if (ok) right++;
      parts.push(ok ? `${name} PASS` : `${name} FAIL (expected ${show(exp)}, received ${show(rec)})`);
    }
    lines.push(`  item ${i + 1}: ${parts.join(", ")}`);
  });
  return { lines, right, total };
}

// ---------------------------------------------------------------------------
// One file
// ---------------------------------------------------------------------------
// call(messages) -> { content, usage, model }. Returns a result row for the summary table.
async function runOne(name, truth, call, buildMsgs) {
  console.log(`\n=== ${name} ===`);
  const row = { name, ran: false, right: 0, total: 0, flags: 0, flagsAsExpected: null, usage: null, note: "" };
  const isPdf = name.toLowerCase().endsWith(".pdf");

  if (!truth) {
    console.log("  No entry in ground-truth.json for this file; skipped.");
    row.note = "no answer key";
    return row;
  }

  let result;
  const started = Date.now();
  try {
    result = await call(buildMsgs());
  } catch (err) {
    if (isPdf && err instanceof ApiError && err.status && err.status !== 503 && err.status !== 429) {
      console.log(`  PDF not accepted by this endpoint: HTTP ${err.status} ${err.message}`);
      row.note = `PDF not accepted (HTTP ${err.status})`;
    } else if (isPdf) {
      console.log(`  PDF request failed (temporary or network problem, not a rejection): ${err.message}`);
      row.note = "PDF request failed";
    } else {
      console.log(`  FAIL  could not get an answer: ${err.status ? `HTTP ${err.status} ` : ""}${err.message}`);
      row.note = "no answer";
    }
    return row;
  }
  row.ran = true;

  const usage = result.usage && typeof result.usage === "object" ? result.usage : null;
  const prompt = usage && Number.isFinite(usage.prompt_tokens) ? usage.prompt_tokens : null;
  const completion = usage && Number.isFinite(usage.completion_tokens) ? usage.completion_tokens : null;
  if (prompt !== null && completion !== null) row.usage = { prompt, completion };
  console.log(`  model: ${result.model}   tokens: prompt ${prompt === null ? "n/a" : prompt}, completion ${completion === null ? "n/a" : completion}   time: ${((Date.now() - started) / 1000).toFixed(1)}s`);

  const parsed = parseJson(result.content);
  if (!parsed) {
    console.log("  FAIL  the answer could not be read as JSON");
    row.note = "unreadable JSON";
    return row;
  }

  // Numbers such as "142,500" are cleaned first (exactly as the server does), then compared with the answer key.
  const { document: got, problems } = normaliseDocument(parsed);
  const cmp = compareWithTruth(got, truth);
  cmp.lines.forEach((l) => console.log(l));
  row.right = cmp.right;
  row.total = cmp.total;

  const flags = checkDocument(got, { today: new Date(), problems });
  console.log("  Checks on the cleaned values (checkDocument):");
  if (!flags.length) console.log("    no flags");
  flags.forEach((f) => console.log(`    FLAG ${f.code}: ${f.message}`));
  row.flags = flags.length;

  const expectedFlags = Array.isArray(truth.expected_flags) ? truth.expected_flags : [];
  const raisedCodes = [...new Set(flags.map((f) => f.code))].sort();
  row.flagsAsExpected = JSON.stringify(raisedCodes) === JSON.stringify([...expectedFlags].sort());
  row.expectedFlags = expectedFlags;
  row.expectedRaised = expectedFlags.every((code) => raisedCodes.includes(code));
  if (expectedFlags.length) {
    console.log(row.expectedRaised
      ? `    (expected: the printed total on this receipt is wrong on purpose, so the ${expectedFlags.join(", ")} flag SHOULD be raised, and it was)`
      : `    (expected the ${expectedFlags.join(", ")} flag on this receipt, but it was NOT raised)`);
  } else if (!row.flagsAsExpected) {
    console.log("    (this receipt should have raised no flags)");
  }
  console.log(`  Result: ${cmp.right}/${cmp.total} fields correct, ${flags.length} flag(s)`);
  return row;
}

function printSummary(rows) {
  console.log("\n================ SUMMARY ================");
  const w = Math.max(4, ...rows.map((r) => r.name.length));
  console.log(`${"file".padEnd(w)}  fields correct  flags  flags as expected  ran`);
  for (const r of rows) {
    const fields = r.ran && r.total ? `${r.right}/${r.total}` : "-";
    const expected = r.flagsAsExpected === null ? "-" : r.flagsAsExpected ? "yes" : "NO";
    console.log(`${r.name.padEnd(w)}  ${fields.padEnd(14)}  ${String(r.flags).padEnd(5)}  ${expected.padEnd(17)}  ${r.ran ? "yes" : "NO" + (r.note ? " (" + r.note + ")" : "")}`);
  }
  const withUsage = rows.filter((r) => r.usage);
  if (withUsage.length) {
    const avg = (key) => Math.round(withUsage.reduce((s, r) => s + r.usage[key], 0) / withUsage.length);
    console.log(`\nAverage tokens per file (over ${withUsage.length} file(s)): prompt ${avg("prompt")}, completion ${avg("completion")}`);
  } else {
    console.log("\nNo token usage was reported.");
  }
  const withExpected = rows.filter((r) => r.ran && r.expectedFlags && r.expectedFlags.length);
  for (const r of withExpected) {
    console.log(`${r.name}: the expected ${r.expectedFlags.join(", ")} flag was ${r.expectedRaised ? "raised" : "NOT raised"}.`);
  }
}

// ---------------------------------------------------------------------------
// Offline self-test: fake answers, no network, no key, no .env
// ---------------------------------------------------------------------------
async function selftest(truths) {
  console.log("SELFTEST: no network, no API key, no .env. The model is replaced by fake answers.\n");
  const stripped = (t) => {
    const { file, expected_flags, correct_total, ...rest } = t;
    return rest;
  };
  const byFile = (f) => truths.find((t) => t.file === f);
  const fakeCall = (answer) => async () => ({ content: "```json\n" + JSON.stringify(answer) + "\n```", usage: { prompt_tokens: 1500, completion_tokens: 350 }, model: "fake-model" });
  const noMessages = () => [];

  const t1 = byFile("receipt-01-clean.png");
  const t3 = byFile("receipt-03-wrong-total.png");
  const t2 = byFile("receipt-02-cafe.png");
  const wrong = JSON.parse(JSON.stringify(stripped(t2)));
  wrong.date = "2026-11-18";
  wrong.items[1].amount = 15500;
  wrong.total = 53000;

  const rows = [];
  console.log("Case A: the fake answer equals the answer key for receipt-01 (everything should PASS, no flags)");
  rows.push(await runOne("receipt-01-clean.png (fake, equals the key)", t1, fakeCall(stripped(t1)), noMessages));
  console.log("\nCase B: the fake answer equals the key for receipt-03, whose printed total is wrong on purpose (everything PASSes, and a total_mismatch FLAG is correct)");
  rows.push(await runOne("receipt-03-wrong-total.png (fake, equals the key)", t3, fakeCall(stripped(t3)), noMessages));
  console.log("\nCase C: a deliberately WRONG fake answer for receipt-02 (a wrong date, item amount and total) to show that FAIL and FLAG lines work");
  rows.push(await runOne("receipt-02-cafe.png (fake, deliberately wrong)", t2, fakeCall(wrong), noMessages));
  console.log("\nCase E: numbers returned as TEXT with separators (cleaned first, so they count as correct)");
  const asText = JSON.parse(JSON.stringify(stripped(t1)));
  asText.subtotal = "57,700";
  asText.tax_amount = "TZS 10,386";
  asText.total = "68 086";
  asText.items.forEach((it) => { it.unit_price = String(it.unit_price).replace(/\B(?=(\d{3})+(?!\d))/g, ","); it.amount = "TZS " + it.amount; });
  rows.push(await runOne("receipt-01-clean.png (fake, numbers as text)", t1, fakeCall(asText), noMessages));
  console.log("\nCase D: a fake answer that is not JSON");
  rows.push(await runOne("receipt-04-swahili.png (fake, not JSON)", byFile("receipt-04-swahili.png"), async () => ({ content: "Sorry, I cannot read this.", usage: null, model: "fake-model" }), noMessages));

  printSummary(rows);

  const ok =
    rows[0].ran && rows[0].right === rows[0].total && rows[0].flags === 0 && rows[0].flagsAsExpected === true &&
    rows[1].right === rows[1].total && rows[1].flags === 1 && rows[1].flagsAsExpected === true &&
    rows[2].right < rows[2].total && rows[2].flags >= 1 &&
    rows[3].right === rows[3].total && rows[3].flags === 0 &&
    rows[4].ran && rows[4].total === 0;
  console.log(ok ? "\nSELFTEST OK: comparison, arithmetic flags, JSON-fence parsing and the summary all behave as expected." : "\nSELFTEST FAILED: see the output above.");
  process.exitCode = ok ? 0 : 1;
}

// ---------------------------------------------------------------------------
async function main() {
  const truthPath = path.join(SAMPLES_DIR, "ground-truth.json");
  if (!fs.existsSync(truthPath)) {
    console.error("samples/receipts/ground-truth.json is missing. Nothing to compare with; stopping.");
    process.exit(1);
  }
  const truths = JSON.parse(fs.readFileSync(truthPath, "utf8"));
  if (SELFTEST) return selftest(truths);

  loadEnvFile(path.join(__dirname, ".env"));
  if (!process.env.GEMINI_API_KEY) {
    console.error("GEMINI_API_KEY is not set (put it in .env or set it in the environment). Stopping.");
    process.exit(1);
  }

  const files = fs.readdirSync(SAMPLES_DIR).filter((f) => /\.(png|jpe?g|pdf)$/i.test(f) && f.includes(FILTER)).sort();
  if (!files.length) {
    console.error(`No receipt files match "${FILTER}" in samples/receipts/.`);
    process.exit(1);
  }
  console.log(`Endpoint: ${GEMINI_URL}`);
  console.log(`Models, in order: ${MODELS.join(", ")}  (temperature ${TEMPERATURE}, JSON mode, ${ATTEMPT_TIMEOUT_MS / 1000}s per attempt)`);
  console.log(`Files: ${files.join(", ")}`);

  const rows = [];
  for (const file of files) {
    // The PDF is the same receipt as the PNG with the same name, so it uses that answer key.
    const truth = truths.find((t) => t.file.replace(/\.[^.]+$/, "") === file.replace(/\.[^.]+$/, ""));
    rows.push(await runOne(file, truth, callGemini, () => buildMessages(path.join(SAMPLES_DIR, file))));
  }
  printSummary(rows);
}

main().catch((err) => {
  console.error("Unexpected error:", err && err.message);
  process.exit(1);
});
