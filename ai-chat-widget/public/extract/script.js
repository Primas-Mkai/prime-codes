// Menos Books demo page. Same-origin: /api/config and /api/extract.
// The checking rules are the server's own (window.MenosExtractValidation, served from /extract/validation.js).
// Everything is built with createElement and textContent. Nothing is stored anywhere.
(function () {
  "use strict";

  var V = window.MenosExtractValidation;
  var BUSINESS = "menosbooks";
  var COLOR_RE = /^#[0-9a-fA-F]{6}$/;
  var MAX_SIDE = 1600; // longest side of a shrunk image, in pixels
  var JPEG_QUALITY = 0.85;
  var REQUEST_TIMEOUT_MS = 60000;

  var SAMPLES = [
    { file: "receipt-01-clean.png", label: "Clean grocery receipt", mime: "image/png" },
    { file: "receipt-02-cafe.png", label: "Cafe receipt", mime: "image/png" },
    { file: "receipt-03-wrong-total.png", label: "Hardware receipt (wrong total)", mime: "image/png" },
    { file: "receipt-04-swahili.png", label: "Swahili receipt", mime: "image/png" },
    { file: "receipt-05-photo.png", label: "Photo-style receipt", mime: "image/png" },
    { file: "receipt-01-clean.pdf", label: "PDF receipt", mime: "application/pdf" }
  ];
  var DETAIL_FIELDS = [["merchant", "Merchant"], ["date", "Date"], ["currency", "Currency"], ["payment_method", "Payment method"]];

  var settings = { mimeTypes: ["image/png", "image/jpeg", "image/webp", "application/pdf"], maxFileBytes: 3145728 };
  var state = { busy: false, previewUrl: null, language: null, flags: [], flagSignature: "", info: null };
  var cells = {}; // field key -> .cell element (merchant, date, currency, payment_method, subtotal, tax_amount, total)
  var rowCells = []; // per item: { description, quantity, unit_price, amount } -> .cell elements
  var itemsWrap = null;

  function $(id) { return document.getElementById(id); }
  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }
  function fmtNumber(n) {
    var parts = String(n).split(".");
    return parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ",") + (parts[1] ? "." + parts[1] : "");
  }
  function megabytes() { return Math.max(1, Math.round(settings.maxFileBytes / 1024 / 1024)); }

  // ---------- start-up: theme, accepted types, footer year ----------
  $("year").textContent = String(new Date().getFullYear());

  function loadConfig() {
    fetch("/api/config?business=" + BUSINESS).then(function (res) {
      if (!res.ok) throw new Error("config");
      return res.json();
    }).then(function (cfg) {
      var theme = cfg.theme || {};
      var map = { primary: "--brand", primaryText: "--brand-text", accent: "--accent", accentText: "--accent-text" };
      Object.keys(map).forEach(function (key) {
        if (typeof theme[key] === "string" && COLOR_RE.test(theme[key])) document.documentElement.style.setProperty(map[key], theme[key]);
      });
      if (cfg.extract && Array.isArray(cfg.extract.mimeTypes) && cfg.extract.mimeTypes.length) {
        settings.mimeTypes = cfg.extract.mimeTypes.filter(function (m) { return typeof m === "string"; });
        $("file-input").setAttribute("accept", settings.mimeTypes.join(","));
      }
      if (cfg.extract && Number.isInteger(cfg.extract.maxFileBytes) && cfg.extract.maxFileBytes > 0) settings.maxFileBytes = cfg.extract.maxFileBytes;
      $("drop-hint").textContent = "JPG, PNG, WEBP or PDF, under " + megabytes() + " MB.";
    }).catch(function () { /* the page works with its default colours and settings */ });
  }

  // ---------- messages and the busy state ----------
  function clearMessages() {
    $("error-text").textContent = "";
    $("progress-text").textContent = "";
    $("progress").hidden = true;
  }
  function showError(text) {
    $("progress-text").textContent = "";
    $("progress").hidden = true;
    $("error-text").textContent = text;
  }
  function setBusy(busy) {
    state.busy = busy;
    $("file-input").disabled = busy;
    $("file-label").setAttribute("aria-disabled", String(busy));
    Array.prototype.forEach.call(document.querySelectorAll(".sample-btn, #csv-button, #reset-button"), function (b) { b.disabled = busy; });
    if (busy) {
      $("error-text").textContent = "";
      $("progress-text").textContent = "Reading your receipt. This can take up to 40 seconds.";
      $("progress").hidden = false;
    } else {
      $("progress-text").textContent = "";
      $("progress").hidden = true;
    }
  }
  function messageForStatus(status, json) {
    if (status === 400 || status === 413) return json && typeof json.message === "string" && json.message ? json.message : "That file could not be used.";
    if (status === 422) return "This does not look like a receipt. Please try another file.";
    if (status === 429) return "Too many uploads right now. Please try again later.";
    if (status === 502) return "The reader is busy right now. Please try again in a moment.";
    if (status === 503) return "The free demo quota is used up for now. Please try again later.";
    return "Something went wrong. Please try again.";
  }

  // ---------- preparing the file ----------
  function shrinkImage(file) {
    return createImageBitmap(file, { imageOrientation: "from-image" }).catch(function () {
      return createImageBitmap(file); // older browsers do not know the option
    }).then(function (bitmap) {
      var scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
      var w = Math.max(1, Math.round(bitmap.width * scale));
      var h = Math.max(1, Math.round(bitmap.height * scale));
      var canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      var ctx = canvas.getContext("2d");
      ctx.fillStyle = "#ffffff"; // JPEG has no transparency
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(bitmap, 0, 0, w, h);
      if (bitmap.close) bitmap.close();
      return new Promise(function (resolve) { canvas.toBlob(resolve, "image/jpeg", JPEG_QUALITY); });
    }).catch(function () { return null; });
  }

  // Base64 in chunks of a multiple of 3 bytes, so the pieces join into one valid string without building huge strings.
  function toBase64(blob) {
    return blob.arrayBuffer().then(function (buffer) {
      var bytes = new Uint8Array(buffer);
      var step = 3 * 8192;
      var parts = [];
      for (var i = 0; i < bytes.length; i += step) {
        parts.push(btoa(String.fromCharCode.apply(null, bytes.subarray(i, i + step))));
      }
      return parts.join("");
    });
  }

  // ---------- one flow for uploads, drops and samples ----------
  function processFile(file, name) {
    if (state.busy) return;
    clearMessages();
    var type = (file.type || "").toLowerCase();
    if (settings.mimeTypes.indexOf(type) === -1) {
      showError("Please use a JPG, PNG or WEBP photo, or a PDF.");
      return;
    }
    setBusy(true);
    var isPdf = type === "application/pdf";
    var prepare;
    if (isPdf) {
      prepare = file.size > settings.maxFileBytes ? Promise.resolve(null) : Promise.resolve({ mime: "application/pdf", blob: file });
    } else {
      prepare = shrinkImage(file).then(function (blob) {
        return blob && blob.size <= settings.maxFileBytes ? { mime: "image/jpeg", blob: blob } : null;
      });
    }
    prepare.then(function (prepared) {
      if (!prepared) {
        showError(isPdf ? "Please use a PDF under " + megabytes() + " MB" : "Please use a JPG, PNG or WEBP photo under " + megabytes() + " MB");
        setBusy(false);
        return null;
      }
      return toBase64(prepared.blob).then(function (data) { return send(prepared.mime, data); }).then(function (answer) {
        if (!answer) return;
        showResult(answer.document, answer.flags, { file: file, name: name || file.name, isPdf: isPdf });
      });
    }).catch(function () {
      showError("Please use a JPG, PNG or WEBP photo under " + megabytes() + " MB");
      setBusy(false);
    });
  }

  // Resolves with { document, flags } on success; shows a friendly message and resolves null otherwise.
  function send(mime, data) {
    var controller = new AbortController();
    var timer = setTimeout(function () { controller.abort(); }, REQUEST_TIMEOUT_MS);
    return fetch("/api/extract", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ business: BUSINESS, file: { mime: mime, data: data } }),
      signal: controller.signal
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (json) {
        clearTimeout(timer);
        setBusy(false);
        if (res.ok && json && json.ok === true && json.document) return { document: json.document, flags: Array.isArray(json.flags) ? json.flags : [] };
        showError(messageForStatus(res.status, json));
        return null;
      });
    }, function () {
      clearTimeout(timer);
      setBusy(false);
      showError("Could not reach the server. Please try again.");
      return null;
    });
  }

  // ---------- the result ----------
  function renderOriginal(info) {
    var box = $("original");
    box.textContent = "";
    if (state.previewUrl) {
      URL.revokeObjectURL(state.previewUrl);
      state.previewUrl = null;
    }
    if (!info.isPdf) {
      state.previewUrl = URL.createObjectURL(info.file);
      var img = el("img");
      img.src = state.previewUrl;
      img.alt = "The receipt you chose";
      box.appendChild(img);
      box.appendChild(el("p", "file-name", info.name));
    } else {
      box.appendChild(el("p", "file-name", info.name));
      box.appendChild(el("p", "file-note", "This is a PDF. A preview is not shown here, but the reader still reads it."));
    }
  }

  var cellCounter = 0;
  function makeCell(key, value, numeric, ariaLabel, forId) {
    var wrap = el("div", "cell");
    var input = el("input", numeric ? "num" : "");
    input.type = "text";
    input.autocomplete = "off";
    input.spellcheck = false;
    if (numeric) input.inputMode = "decimal";
    input.id = forId || "cell-" + (++cellCounter);
    if (ariaLabel) input.setAttribute("aria-label", ariaLabel);
    var text = value === null || value === undefined ? "" : numeric ? fmtNumber(value) : String(value);
    input.value = text;
    input.setAttribute("data-original", text);
    input.addEventListener("input", recompute);
    input.addEventListener("blur", function () {
      if (numeric && input.value.trim() !== "") {
        var n = V.normaliseNumber(input.value);
        if (n !== null) input.value = fmtNumber(n);
      }
      refreshEdited();
    });
    wrap.appendChild(input);
    wrap.appendChild(el("span", "tag tag-flag", "Check this"));
    wrap.appendChild(el("span", "tag tag-edited", "Edited"));
    return wrap;
  }

  function buildSheet(doc) {
    var sheet = $("sheet");
    sheet.textContent = "";
    cells = {};
    rowCells = [];

    var fields = el("div", "fields");
    DETAIL_FIELDS.forEach(function (f) {
      var box = el("div", "field");
      var label = el("label", "", f[1]);
      label.setAttribute("for", "field-" + f[0]);
      box.appendChild(label);
      cells[f[0]] = makeCell(f[0], doc[f[0]], false, null, "field-" + f[0]);
      box.appendChild(cells[f[0]]);
      fields.appendChild(box);
    });
    sheet.appendChild(fields);

    itemsWrap = el("div", "table-wrap");
    var table = el("table");
    table.appendChild(el("caption", "sr-only", "Items on the receipt"));
    var cols = el("colgroup");
    ["c-desc", "c-qty", "c-unit", "c-amt"].forEach(function (c) { cols.appendChild(el("col", c)); });
    table.appendChild(cols);
    var head = el("thead");
    var headRow = el("tr");
    [["Description", ""], ["Qty", "n"], ["Unit price", "n"], ["Amount", "n"]].forEach(function (h) {
      var th = el("th", h[1], h[0]);
      th.setAttribute("scope", "col");
      headRow.appendChild(th);
    });
    head.appendChild(headRow);
    table.appendChild(head);

    var body = el("tbody");
    (doc.items || []).forEach(function (item, i) {
      var n = i + 1;
      var row = el("tr");
      var set = {
        description: makeCell("description", item.description, false, "Item " + n + " description"),
        quantity: makeCell("quantity", item.quantity, true, "Item " + n + " quantity"),
        unit_price: makeCell("unit_price", item.unit_price, true, "Item " + n + " unit price"),
        amount: makeCell("amount", item.amount, true, "Item " + n + " amount")
      };
      ["description", "quantity", "unit_price", "amount"].forEach(function (k) {
        var td = el("td");
        td.appendChild(set[k]);
        row.appendChild(td);
      });
      rowCells.push(set);
      body.appendChild(row);
    });
    table.appendChild(body);

    var foot = el("tfoot");
    [["subtotal", "Subtotal"], ["tax_amount", "Tax"], ["total", "Total"]].forEach(function (t) {
      var row = el("tr");
      var th = el("th", "", t[1]);
      th.setAttribute("scope", "row");
      th.setAttribute("colspan", "3");
      row.appendChild(th);
      var td = el("td");
      cells[t[0]] = makeCell(t[0], doc[t[0]], true, t[1]);
      td.appendChild(cells[t[0]]);
      row.appendChild(td);
      foot.appendChild(row);
    });
    table.appendChild(foot);
    itemsWrap.appendChild(table);
    sheet.appendChild(itemsWrap);
  }

  function inputOf(cell) { return cell.querySelector("input"); }
  function allCells() {
    var list = Object.keys(cells).map(function (k) { return cells[k]; });
    rowCells.forEach(function (r) { Object.keys(r).forEach(function (k) { list.push(r[k]); }); });
    return list;
  }

  // The cells a flag points to. A flag with no single cell points to the whole group (the items table).
  function targetsFor(field) {
    if (cells[field]) return [cells[field]];
    var m = /^items\[(\d+)\]\.(quantity|unit_price|amount)$/.exec(field);
    if (m && rowCells[m[1] - 1]) return [rowCells[m[1] - 1][m[2]]];
    m = /^items\[(\d+)\]$/.exec(field);
    if (m && rowCells[m[1] - 1]) {
      var r = rowCells[m[1] - 1];
      return [r.quantity, r.unit_price, r.amount];
    }
    if (field === "items") return [itemsWrap];
    return [];
  }

  function readDocument() {
    var raw = {
      merchant: inputOf(cells.merchant).value,
      date: inputOf(cells.date).value,
      currency: inputOf(cells.currency).value,
      language: state.language,
      payment_method: inputOf(cells.payment_method).value,
      subtotal: inputOf(cells.subtotal).value,
      tax_amount: inputOf(cells.tax_amount).value,
      total: inputOf(cells.total).value,
      items: rowCells.map(function (r) {
        return { description: inputOf(r.description).value, quantity: inputOf(r.quantity).value, unit_price: inputOf(r.unit_price).value, amount: inputOf(r.amount).value };
      })
    };
    return V.normaliseDocument(raw);
  }

  function refreshEdited() {
    allCells().forEach(function (c) {
      var input = inputOf(c);
      c.classList.toggle("edited", input.value !== input.getAttribute("data-original"));
    });
  }

  function applyFlags(flags) {
    state.flags = flags;
    allCells().forEach(function (c) {
      c.classList.remove("flagged");
      inputOf(c).removeAttribute("aria-invalid");
    });
    itemsWrap.classList.remove("flagged");

    var list = $("flags");
    list.textContent = "";
    flags.forEach(function (f) {
      var li = el("li");
      li.appendChild(el("span", "flag-icon", "!")).setAttribute("aria-hidden", "true");
      li.appendChild(el("span", "", f.message));
      list.appendChild(li);
      targetsFor(f.field).forEach(function (target) {
        if (target === itemsWrap) {
          itemsWrap.classList.add("flagged");
        } else {
          target.classList.add("flagged");
          inputOf(target).setAttribute("aria-invalid", "true");
        }
      });
    });

    var badge = $("badge");
    var summary = flags.length ? flags.length + (flags.length === 1 ? " thing to check" : " things to check") : "All checks passed";
    badge.textContent = (flags.length ? "! " : "✓ ") + summary;
    badge.className = "badge " + (flags.length ? "warn" : "good");
    var signature = flags.map(function (f) { return f.code + f.field; }).join("|");
    if (signature !== state.flagSignature) {
      $("sr-status").textContent = summary; // announced only when the set of flags changes
      state.flagSignature = signature;
    }
    $("csv-note").textContent = flags.length
      ? "Some checks still need attention. You can still download the CSV: its needs_review column will say yes."
      : "All checks passed. The CSV's needs_review column will say no.";
  }

  function recompute() {
    var read = readDocument();
    applyFlags(V.checkDocument(read.document, { today: new Date(), problems: read.problems }));
    refreshEdited();
  }

  function showResult(doc, flags, info) {
    state.info = info;
    state.language = doc.language || null;
    renderOriginal(info);
    buildSheet(doc);
    state.flagSignature = "";
    applyFlags(flags);
    $("result").hidden = false;
    var title = $("result-title");
    title.setAttribute("tabindex", "-1");
    title.focus();
  }

  function resetAll() {
    if (state.busy) return;
    if (state.previewUrl) {
      URL.revokeObjectURL(state.previewUrl);
      state.previewUrl = null;
    }
    $("original").textContent = "";
    $("sheet").textContent = "";
    $("flags").textContent = "";
    $("badge").textContent = "";
    $("sr-status").textContent = "";
    $("csv-note").textContent = "";
    cells = {};
    rowCells = [];
    itemsWrap = null;
    state.flags = [];
    state.flagSignature = "";
    state.info = null;
    $("result").hidden = true;
    $("file-input").value = "";
    clearMessages();
    var title = $("upload-title");
    title.setAttribute("tabindex", "-1");
    title.focus();
  }

  // ---------- CSV ----------
  // A text cell that starts with = + - @ (or a tab or carriage return) could run as a formula in a spreadsheet,
  // so it gets a single quote in front.
  function textCell(value) {
    if (value === null || value === undefined) return "";
    var text = String(value);
    if (/^[\t\r]/.test(text) || /^\s*[=+\-@]/.test(text)) text = "'" + text;
    return text;
  }
  function numberCell(value) { return value === null || value === undefined ? "" : String(value); }
  function csvField(text) {
    return /[",\r\n]/.test(text) || /^\s|\s$/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
  }

  function buildCsv(doc, needsReview) {
    var review = needsReview ? "yes" : "no";
    var meta = [textCell(doc.merchant), textCell(doc.date), textCell(doc.currency), textCell(doc.payment_method)];
    var rows = [["merchant", "date", "currency", "payment_method", "description", "quantity", "unit_price", "amount", "needs_review"]];
    doc.items.forEach(function (item) {
      rows.push(meta.concat([textCell(item.description), numberCell(item.quantity), numberCell(item.unit_price), numberCell(item.amount), review]));
    });
    [["Subtotal", doc.subtotal], ["Tax", doc.tax_amount], ["Total", doc.total]].forEach(function (t) {
      rows.push(meta.concat([t[0], "", "", numberCell(t[1]), review]));
    });
    return "﻿" + rows.map(function (cellsInRow) { return cellsInRow.map(csvField).join(","); }).join("\r\n") + "\r\n";
  }

  function slug(text) {
    var s = String(text || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/g, "");
    return s || "receipt";
  }

  function downloadCsv() {
    if (state.busy || $("result").hidden) return;
    var read = readDocument();
    var doc = read.document;
    var flags = V.checkDocument(doc, { today: new Date(), problems: read.problems });
    var csv = buildCsv(doc, flags.length > 0);
    var date = /^\d{4}-\d{2}-\d{2}$/.test(doc.date || "") ? doc.date : "undated";
    var url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    var link = el("a");
    link.href = url;
    link.download = "menos-books-" + slug(doc.merchant) + "-" + date + ".csv";
    link.style.display = "none";
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  // ---------- wiring ----------
  function startSample(sample) {
    if (state.busy) return;
    clearMessages();
    setBusy(true);
    fetch("/extract/samples/" + encodeURIComponent(sample.file)).then(function (res) {
      if (!res.ok) throw new Error("sample");
      return res.blob();
    }).then(function (blob) {
      setBusy(false);
      processFile(new File([blob], sample.file, { type: sample.mime }), sample.file);
    }).catch(function () {
      setBusy(false);
      showError("Could not load that sample. Please try again.");
    });
  }

  function init() {
    if (!V) {
      showError("This page could not load its checking code. Please reload the page.");
      return;
    }
    var list = $("sample-list");
    SAMPLES.forEach(function (sample) {
      var li = el("li");
      var button = el("button", "sample-btn", sample.label);
      button.type = "button";
      button.addEventListener("click", function () { startSample(sample); });
      li.appendChild(button);
      list.appendChild(li);
    });

    $("file-input").addEventListener("change", function (e) {
      var file = e.target.files && e.target.files[0];
      if (file) processFile(file);
    });

    var zone = $("dropzone");
    ["dragenter", "dragover"].forEach(function (type) {
      zone.addEventListener(type, function (e) {
        e.preventDefault();
        if (!state.busy) zone.classList.add("dragging");
      });
    });
    ["dragleave", "drop"].forEach(function (type) {
      zone.addEventListener(type, function () { zone.classList.remove("dragging"); });
    });
    zone.addEventListener("drop", function (e) {
      e.preventDefault();
      var file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (file) processFile(file);
    });
    // A file dropped outside the zone must not make the browser leave the page.
    window.addEventListener("dragover", function (e) { e.preventDefault(); });
    window.addEventListener("drop", function (e) { e.preventDefault(); });

    $("csv-button").addEventListener("click", downloadCsv);
    $("reset-button").addEventListener("click", resetAll);
    loadConfig();
  }

  init();
})();
