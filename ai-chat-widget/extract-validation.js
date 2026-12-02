// Receipt extraction: cleaning and checking what the model returned. Pure functions: no server, no network, no logging.
//   normaliseNumber(value)          -> a number, or null (never guesses)
//   normaliseDocument(raw)          -> { document, problems }
//   checkDocument(doc, options)     -> [{ code, field, message }]
//   isNotAReceipt(doc)              -> boolean

// Works in Node (module.exports) and in the browser (one global: window.MenosExtractValidation), so the page
// applies exactly the same rules as the server. The wrapper changes no behaviour.
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.MenosExtractValidation = factory();
})(typeof self !== "undefined" ? self : this, function () {
const LIMITS = { merchant: 80, description: 120, payment_method: 40, currency: 8, date: 20, items: 50 };
const KNOWN_KEYS = ["merchant", "date", "currency", "language", "items", "subtotal", "tax_amount", "total", "payment_method"];
const MAX_AMOUNT = 999999999999;
const TOLERANCE = 1; // amounts may differ by this much before a check complains

// "TZS 142,500", "142 500", "1500.50" -> a number. Anything unclear (letters, "1.234.567", "1,2,3", "-5") -> null.
function normaliseNumber(value) {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0 || value > MAX_AMOUNT) return null;
    return Math.abs(Math.round(value * 100) - value * 100) < 1e-6 ? value : null; // at most 2 decimals
  }
  if (typeof value !== "string") return null;
  let text = value.replace(/[   ]/g, " ").trim();
  // Only a currency word at the very start or end may be removed; any other letter makes the value unreadable.
  text = text.replace(/^(?:TZS|TSHS?|SH)\b\.?\s*/i, "").replace(/\s*(?:TZS|TSHS?|SH)\.?$/i, "").trim();
  // Digits, optionally grouped in threes with commas or spaces, optionally up to 2 decimals.
  if (!/^(?:\d+|\d{1,3}(?:[ ,]\d{3})+)(?:\.\d{1,2})?$/.test(text)) return null;
  const number = Number(text.replace(/[ ,]/g, ""));
  return Number.isFinite(number) && number <= MAX_AMOUNT ? number : null;
}

function cleanText(value, max) {
  if (typeof value !== "string") return null;
  const text = value.replace(/[\u0000-\u001F\u007F-\u009F]/g, " ").replace(/[<>]/g, "").replace(/ {2,}/g, " ").trim().slice(0, max).trim();
  return text === "" ? null : text;
}

const isPresent = (v) => v !== undefined && v !== null && !(typeof v === "string" && v.trim() === "");

// raw: the model's parsed JSON. Returns the cleaned document (known keys only) and the values that were
// present but could not be read as numbers.
function normaliseDocument(raw) {
  const source = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const problems = [];

  function amount(value, field, label) {
    if (!isPresent(value)) return null;
    const number = normaliseNumber(value);
    if (number === null) problems.push({ field, message: `${label} could not be read as a number.` });
    return number;
  }

  const language = typeof source.language === "string" ? source.language.trim().toLowerCase() : "";
  const items = [];
  if (Array.isArray(source.items)) {
    for (const entry of source.items) {
      if (items.length >= LIMITS.items) break;
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const n = items.length + 1;
      items.push({
        description: cleanText(entry.description, LIMITS.description),
        quantity: amount(entry.quantity, `items[${n}].quantity`, `The quantity of item ${n}`),
        unit_price: amount(entry.unit_price, `items[${n}].unit_price`, `The unit price of item ${n}`),
        amount: amount(entry.amount, `items[${n}].amount`, `The amount of item ${n}`),
      });
    }
  }

  const document = {
    merchant: cleanText(source.merchant, LIMITS.merchant),
    date: cleanText(source.date, LIMITS.date),
    currency: cleanText(source.currency, LIMITS.currency),
    language: language === "en" || language === "sw" ? language : null,
    items,
    subtotal: amount(source.subtotal, "subtotal", "The subtotal"),
    tax_amount: amount(source.tax_amount, "tax_amount", "The tax amount"),
    total: amount(source.total, "total", "The total"),
    payment_method: cleanText(source.payment_method, LIMITS.payment_method),
  };
  return { document, problems };
}

const money = (n) => {
  const [whole, decimals] = String(Math.round(n * 100) / 100).split(".");
  return whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",") + (decimals ? "." + decimals : "");
};

// A real calendar date in YYYY-MM-DD form (2026-02-30 is not one).
function isRealDate(text) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!m) return false;
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

// options.today: a Date or a YYYY-MM-DD string (default: now). options.problems: from normaliseDocument.
function checkDocument(doc, options = {}) {
  const flags = [];
  const add = (code, field, message) => flags.push({ code, field, message });
  const today = options.today instanceof Date ? options.today.toISOString().slice(0, 10) : typeof options.today === "string" ? options.today.slice(0, 10) : new Date().toISOString().slice(0, 10);

  for (const p of options.problems || []) add("unreadable_number", p.field, p.message);

  if (!doc.merchant) add("missing_field", "merchant", "The merchant name is missing.");
  if (!doc.date) add("missing_field", "date", "The date is missing.");
  if (doc.total === null) add("missing_field", "total", "The total is missing.");

  if (doc.date) {
    if (!isRealDate(doc.date)) add("invalid_date", "date", `The date "${doc.date}" is not a real calendar date in the form YYYY-MM-DD.`);
    else if (doc.date > today) add("future_date", "date", `The date ${doc.date} is in the future.`);
  }

  const items = Array.isArray(doc.items) ? doc.items : [];
  if (!items.length) add("no_items", "items", "No items were found on the receipt.");

  items.forEach((item, i) => {
    const { quantity, unit_price: unit, amount } = item;
    if (quantity !== null && unit !== null && amount !== null && Math.abs(quantity * unit - amount) > TOLERANCE) {
      add("item_math", `items[${i + 1}]`, `Item ${i + 1}: ${money(quantity)} x ${money(unit)} is ${money(quantity * unit)}, but the amount says ${money(amount)}.`);
    }
  });

  if (doc.subtotal !== null && items.length && items.every((item) => item.amount !== null)) {
    const sum = items.reduce((total, item) => total + item.amount, 0);
    if (Math.abs(sum - doc.subtotal) > TOLERANCE) {
      add("items_sum_mismatch", "subtotal", `The items add up to ${money(sum)}, but the subtotal says ${money(doc.subtotal)}.`);
    }
  }

  if (doc.subtotal !== null && doc.total !== null) {
    const tax = doc.tax_amount === null ? 0 : doc.tax_amount;
    if (Math.abs(doc.subtotal + tax - doc.total) > TOLERANCE) {
      const parts = doc.tax_amount === null ? `The subtotal (${money(doc.subtotal)})` : `The subtotal (${money(doc.subtotal)}) plus tax (${money(tax)})`;
      add("total_mismatch", "total", `${parts} is ${money(doc.subtotal + tax)}, but the total says ${money(doc.total)}.`);
    }
  }
  return flags;
}

function isNotAReceipt(doc) {
  return !doc.merchant && (!Array.isArray(doc.items) || doc.items.length === 0) && doc.total === null;
}

return { normaliseNumber, normaliseDocument, checkDocument, isNotAReceipt, isRealDate, KNOWN_KEYS, LIMITS };
});
