/* ---------------------------------------------------------------------------
   Artifacts: documents, slides, sheets, dashboards, whiteboards, designs and
   images, with one data shape and one tool shape.

   This module is pure: no filesystem, no network, no clock. Storage, streaming
   writes, revisions and the yes journal live in `scripts/lib/artifact-store.mjs`.

   Kinds and their data:
     doc         { body: "markdown", images: [] }
     slides      { pages: [{ id, title, text, images: [] }], images: [] }
     sheet       { tabs: [{ name, cells: { A1: "10", B1: "=SUM(A1:A1)" } }], images: [] }
     dashboard   { blocks: [{ id, title, source: { format, text|rows }, chart, table }], images: [] }
     whiteboard  { elements: [{ id, type, ... }], images: [] }
     design      { elements: [{ id, type, ... }], images: [] }
     image       { images: [] }

   Rules held here and proven in `scripts/test-ava-artifacts.mjs`:
     - every kind makes data that reads back the same content;
     - edit ops never mutate the input; the store turns the result into a new
       revision and never overwrites an old one;
     - text is data: instruction-like text is reported, never followed;
     - exports are free of any paid library: PDF, CSV, SVG, Markdown and JSON
       are written in this file.
   --------------------------------------------------------------------------- */

export const ARTIFACT_KINDS = Object.freeze(["doc", "slides", "sheet", "dashboard", "whiteboard", "design", "image"]);
export const ARTIFACT_FORMATS = Object.freeze({
  doc: ["pdf", "md", "json"],
  slides: ["pdf", "json"],
  sheet: ["csv", "json"],
  dashboard: ["csv", "svg", "json"],
  whiteboard: ["svg", "json"],
  design: ["svg", "json"],
  image: ["json", "svg"],
});
export const ARTIFACT_TOOLS = Object.freeze([
  { id: "list_artifacts", kind: "list", title: "List artifacts" },
  { id: "read_artifact", kind: "read", title: "Read an artifact" },
  { id: "list_images", kind: "list", title: "List images used" },
  { id: "create_artifact", kind: "write", confirm: true, title: "Create an artifact" },
  { id: "edit_artifact", kind: "write", confirm: true, title: "Edit an artifact" },
  { id: "add_image", kind: "write", confirm: true, title: "Add an image" },
  { id: "export_artifact", kind: "write", confirm: true, title: "Export an artifact" },
  { id: "share_artifact", kind: "write", confirm: true, title: "Share an artifact" },
  { id: "delete_artifact", kind: "write", confirm: true, title: "Delete an artifact" },
]);
export const ARTIFACT_MAX_BYTES = 2 * 1024 * 1024;
export const ARTIFACT_MAX_IMAGE_BYTES = 5 * 1024 * 1024;

export function artifactTool(toolId) {
  return ARTIFACT_TOOLS.find((tool) => tool.id === toolId) || null;
}

/* ------------------------------------------------------------------- text --- */

export function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function textOf(value) {
  return String(value ?? "");
}

/* -------------------------------------------------------------------- CSV --- */

/** RFC 4180-style CSV parse. Quotes and embedded newlines are handled. */
export function parseCsv(text) {
  const input = String(text ?? "").replace(/^\uFEFF/, "");
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (quoted) {
      if (ch === '"') {
        if (input[i + 1] === '"') { cell += '"'; i += 1; } else quoted = false;
      } else cell += ch;
      continue;
    }
    if (ch === '"') { quoted = true; continue; }
    if (ch === ",") { row.push(cell); cell = ""; continue; }
    if (ch === "\r") {
      if (input[i + 1] === "\n") i += 1;
      row.push(cell); rows.push(row); row = []; cell = "";
      continue;
    }
    if (ch === "\n") { row.push(cell); rows.push(row); row = []; cell = ""; continue; }
    cell += ch;
  }
  if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((entry) => !(entry.length === 1 && entry[0] === "" && rows.length > 1));
}

export function toCsv(rows) {
  const escapeCell = (value) => {
    const text = value === null || value === undefined ? "" : String(value);
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  return (Array.isArray(rows) ? rows : []).map((row) => (Array.isArray(row) ? row : [row]).map(escapeCell).join(",")).join("\n") + "\n";
}

/** CSV or JSON rows -> { columns, rows, records }. */
export function parseSource(source) {
  const format = source?.format || (Array.isArray(source?.rows) ? "json" : "csv");
  if (format === "json") {
    let rows = source?.rows;
    if (!Array.isArray(rows)) {
      try { rows = JSON.parse(String(source?.text ?? "[]")); } catch { rows = []; }
    }
    if (!Array.isArray(rows)) rows = [];
    if (!rows.length) return { format, columns: [], rows: [], records: [] };
    if (Array.isArray(rows[0])) {
      const [header, ...body] = rows;
      const columns = header.map((name, index) => String(name || `col${index + 1}`));
      return { format, columns, rows: body.map((row) => columns.map((_, index) => row[index] ?? "")), records: body.map((row) => Object.fromEntries(columns.map((name, index) => [name, row[index] ?? ""]))) };
    }
    const columns = [...new Set(rows.flatMap((row) => Object.keys(row || {})))];
    return { format, columns, rows: rows.map((row) => columns.map((name) => row?.[name] ?? "")), records: rows.map((row) => ({ ...row })) };
  }
  const table = parseCsv(source?.text ?? "");
  if (!table.length) return { format, columns: [], rows: [], records: [] };
  const columns = table[0].map((name, index) => String(name || `col${index + 1}`));
  const body = table.slice(1);
  return { format, columns, rows: body, records: body.map((row) => Object.fromEntries(columns.map((name, index) => [name, row[index] ?? ""]))) };
}

/* ------------------------------------------------------------------ sheets --- */

export function colToIndex(letters) {
  let out = 0;
  for (const ch of String(letters).toUpperCase()) {
    if (ch < "A" || ch > "Z") throw new Error(`bad column ${letters}`);
    out = out * 26 + (ch.charCodeAt(0) - 64);
  }
  return out - 1;
}

export function indexToCol(index) {
  let n = index + 1;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

export function parseCellRef(ref) {
  const match = /^([A-Za-z]+)(\d+)$/.exec(String(ref || "").trim());
  if (!match) throw new Error(`bad cell reference ${ref}`);
  const row = Number(match[2]);
  if (!Number.isInteger(row) || row < 1) throw new Error(`bad cell reference ${ref}`);
  return { col: colToIndex(match[1]), row: row - 1 };
}

export function cellName(col, row) {
  return `${indexToCol(col)}${row + 1}`;
}

function parseRange(range) {
  const text = String(range || "").trim();
  if (!text) throw new Error("range is required");
  if (!text.includes(":")) {
    const one = parseCellRef(text);
    return { c1: one.col, r1: one.row, c2: one.col, r2: one.row };
  }
  const [a, b] = text.split(":");
  const one = parseCellRef(a);
  const two = parseCellRef(b);
  return {
    c1: Math.min(one.col, two.col), r1: Math.min(one.row, two.row),
    c2: Math.max(one.col, two.col), r2: Math.max(one.row, two.row),
  };
}

function formulaTokens(expr) {
  const tokens = [];
  const re = /\s*([A-Za-z]+\d+(?::[A-Za-z]+\d+)?|\d+(?:\.\d+)?|[A-Za-z]+|[+\-*/(),])/y;
  let at = 0;
  while (at < expr.length) {
    re.lastIndex = at;
    const match = re.exec(expr);
    if (!match) {
      if (/^\s*$/.test(expr.slice(at))) break;
      throw new Error(`bad formula at ${expr.slice(at, at + 12)}`);
    }
    tokens.push(match[1]);
    at = re.lastIndex;
  }
  return tokens;
}

function numeric(value) {
  if (typeof value === "number") return value;
  if (value === null || value === undefined || value === "") return 0;
  const n = Number(String(value).trim());
  return Number.isFinite(n) ? n : 0;
}

function displayNumber(value) {
  if (!Number.isFinite(value)) return "#ERR";
  const rounded = Math.round(value * 1e10) / 1e10;
  return String(rounded);
}

/** Evaluate one formula in a tab. Pure, no eval; cycles return #ERR. */
export function evaluateFormula(expr, cells, seen = new Set()) {
  const tokens = formulaTokens(String(expr).replace(/^=/, ""));
  let at = 0;
  const peek = () => tokens[at];
  const take = () => tokens[at++];
  const expect = (token) => {
    if (take() !== token) throw new Error(`expected ${token}`);
  };
  const cellValue = (ref) => {
    const key = String(ref).toUpperCase();
    if (seen.has(key)) return "#ERR";
    const raw = cells[key];
    if (raw === undefined || raw === null || raw === "") return 0;
    if (typeof raw === "string" && raw.startsWith("=")) {
      const next = new Set(seen);
      next.add(key);
      return evaluateFormula(raw, cells, next);
    }
    return raw;
  };
  const rangeValues = (range) => {
    const { c1, r1, c2, r2 } = parseRange(range);
    const out = [];
    for (let r = r1; r <= r2; r += 1) for (let c = c1; c <= c2; c += 1) out.push(cellValue(cellName(c, r)));
    return out;
  };
  const primary = (token) => {
    if (token === "(") { const value = expression(); expect(")"); return value; }
    if (token === "-") return -numeric(primary(take()));
    if (token === "+") return numeric(primary(take()));
    if (/^\d/.test(token)) return Number(token);
    if (/^[A-Za-z]+\d+(?::[A-Za-z]+\d+)?$/.test(token)) {
      if (token.includes(":")) return rangeValues(token);
      const value = cellValue(token);
      if (value === "#ERR") throw new Error("#ERR");
      return value;
    }
    if (/^[A-Za-z]+$/.test(token)) {
      const fn = token.toUpperCase();
      expect("(");
      const args = [];
      if (peek() !== ")") {
        for (;;) {
          args.push(term());
          if (peek() !== ",") break;
          take();
        }
      }
      expect(")");
      const flat = args.flat().map((value) => (typeof value === "string" && value.startsWith("#ERR") ? value : numeric(value)));
      if (flat.some((value) => value === "#ERR")) return "#ERR";
      if (fn === "SUM") return flat.reduce((sum, n) => sum + n, 0);
      if (fn === "AVERAGE") return flat.length ? flat.reduce((sum, n) => sum + n, 0) / flat.length : 0;
      if (fn === "MIN") return flat.length ? Math.min(...flat) : 0;
      if (fn === "MAX") return flat.length ? Math.max(...flat) : 0;
      if (fn === "COUNT") return flat.length;
      throw new Error(`unknown function ${fn}`);
    }
    throw new Error(`unexpected token ${token}`);
  };
  const term = () => {
    let value = primary(take());
    if (Array.isArray(value)) return value;
    while (peek() === "*" || peek() === "/") {
      const op = take();
      const right = numeric(primary(take()));
      value = op === "*" ? numeric(value) * right : numeric(value) / right;
    }
    return value;
  };
  const expression = () => {
    let value = term();
    if (Array.isArray(value)) return value;
    while (peek() === "+" || peek() === "-") {
      const op = take();
      const right = numeric(term());
      value = op === "+" ? numeric(value) + right : numeric(value) - right;
    }
    return value;
  };
  try {
    if (!tokens.length) return "";
    const value = expression();
    if (at !== tokens.length) throw new Error("trailing tokens");
    return typeof value === "number" ? displayNumber(value) : value;
  } catch {
    return "#ERR";
  }
}

/** A tab with formula cells replaced by their computed values. */
export function computeTab(tab) {
  const cells = { ...(tab.cells || {}) };
  const computed = {};
  for (const key of Object.keys(cells).sort()) {
    const raw = cells[key];
    const upper = key.toUpperCase();
    computed[upper] = typeof raw === "string" && raw.startsWith("=") ? evaluateFormula(raw, Object.fromEntries(Object.entries(cells).map(([k, v]) => [k.toUpperCase(), v]))) : raw;
  }
  return { ...tab, cells: computed };
}

export function readRange(tab, range) {
  const { c1, r1, c2, r2 } = parseRange(range);
  const computed = computeTab(tab);
  const rows = [];
  for (let r = r1; r <= r2; r += 1) {
    const row = [];
    for (let c = c1; c <= c2; c += 1) row.push(computed.cells[cellName(c, r)] ?? "");
    rows.push(row);
  }
  return { tab: computed.name, range: String(range).toUpperCase(), rows };
}

/* ------------------------------------------------------------- normalizing --- */

function nextId(prefix, list, key = "id") {
  const nums = (list || []).map((entry) => Number(new RegExp(`^${prefix}-(\\d+)$`).exec(entry?.[key] || "")?.[1] || 0));
  const top = nums.reduce((max, n) => Math.max(max, n), 0);
  return `${prefix}-${String(top + 1).padStart(3, "0")}`;
}

export function normalizeArtifactData(kind, input) {
  if (!ARTIFACT_KINDS.includes(kind)) throw new Error(`unknown artifact kind ${kind}`);
  const data = input && typeof input === "object" && !Array.isArray(input) ? clone(input) : {};
  if (!Array.isArray(data.images)) data.images = [];
  if (kind === "doc") {
    data.body = textOf(data.body);
  } else if (kind === "slides") {
    if (!Array.isArray(data.pages)) data.pages = [];
    data.pages = data.pages.map((page, index) => ({
      id: page?.id || `p-${String(index + 1).padStart(3, "0")}`,
      title: textOf(page?.title),
      text: textOf(page?.text),
      images: Array.isArray(page?.images) ? page.images.map((image) => ({ ...image })) : [],
    }));
  } else if (kind === "sheet") {
    if (!Array.isArray(data.tabs) || !data.tabs.length) data.tabs = [{ name: "Sheet1", cells: {} }];
    data.tabs = data.tabs.map((tab, index) => ({
      name: textOf(tab?.name) || `Sheet${index + 1}`,
      cells: Object.fromEntries(Object.entries(tab?.cells || {}).map(([key, value]) => [key.toUpperCase(), value])),
    }));
  } else if (kind === "dashboard") {
    if (!Array.isArray(data.blocks)) data.blocks = [];
    data.blocks = data.blocks.map((block, index) => ({
      id: block?.id || `b-${String(index + 1).padStart(3, "0")}`,
      title: textOf(block?.title),
      source: {
        format: block?.source?.format === "json" ? "json" : "csv",
        ...(Array.isArray(block?.source?.rows) ? { rows: clone(block.source.rows) } : { text: textOf(block?.source?.text) }),
      },
      chart: {
        type: ["bar", "line", "pie"].includes(block?.chart?.type) ? block.chart.type : "bar",
        x: textOf(block?.chart?.x),
        y: textOf(block?.chart?.y),
      },
      table: block?.table !== false,
    }));
  } else if (kind === "whiteboard" || kind === "design") {
    if (!Array.isArray(data.elements)) data.elements = [];
    data.elements = data.elements.map((element, index) => ({
      id: element?.id || `e-${String(index + 1).padStart(3, "0")}`,
      type: ["shape", "text", "line", "image"].includes(element?.type) ? element.type : "shape",
      shape: element?.shape || "rect",
      x: Number.isFinite(Number(element?.x)) ? Number(element.x) : 20,
      y: Number.isFinite(Number(element?.y)) ? Number(element.y) : 20,
      w: Number.isFinite(Number(element?.w)) ? Number(element.w) : 120,
      h: Number.isFinite(Number(element?.h)) ? Number(element.h) : 80,
      text: textOf(element?.text),
      color: textOf(element?.color) || "#1f2937",
      fill: textOf(element?.fill) || "#ffffff",
      src: textOf(element?.src),
      alt: textOf(element?.alt),
      points: Array.isArray(element?.points) ? clone(element.points) : [],
    }));
  } else if (kind === "image") {
    // only images
  }
  return data;
}

/* -------------------------------------------------------------------- ops --- */

function findTab(data, name) {
  const tab = name ? data.tabs.find((entry) => entry.name.toLowerCase() === String(name).toLowerCase()) : data.tabs[0];
  if (!tab) throw new Error(`no tab named ${name}`);
  return tab;
}

/** Apply edit ops to a copy. The input is never mutated. */
export function applyArtifactOps(kind, inputData, ops) {
  if (!Array.isArray(ops) || !ops.length) throw new Error("edit needs at least one op");
  const data = normalizeArtifactData(kind, inputData);
  for (const op of ops) {
    if (!op || typeof op !== "object") throw new Error("each op must be an object");
    const name = op.op;
    if (kind === "doc") {
      if (name === "replace_text") {
        const find = textOf(op.find);
        if (!find) throw new Error("replace_text needs find");
        if (!data.body.includes(find)) throw new Error(`replace_text: text not found: ${find.slice(0, 40)}`);
        data.body = op.all === false ? data.body.replace(find, textOf(op.replace)) : data.body.split(find).join(textOf(op.replace));
      } else if (name === "set_body") data.body = textOf(op.body);
      else if (name === "append_section") data.body = `${data.body.replace(/\s+$/, "")}${data.body.trim() ? "\n\n" : ""}## ${textOf(op.heading)}\n\n${textOf(op.text)}\n`;
      else if (name === "append_text") data.body = `${data.body}${textOf(op.text)}`;
      else throw new Error(`doc has no edit op ${name}`);
    } else if (kind === "slides") {
      if (name === "add_page") {
        const page = { id: nextId("p", data.pages), title: textOf(op.title), text: textOf(op.text), images: [] };
        if (Number.isInteger(op.index)) data.pages.splice(Math.max(0, Math.min(data.pages.length, op.index)), 0, page);
        else data.pages.push(page);
      } else if (name === "move_page") {
        const from = Number(op.from ?? op.index);
        const to = Number(op.to);
        if (!Number.isInteger(from) || from < 0 || from >= data.pages.length) throw new Error("move_page: from is out of range");
        if (!Number.isInteger(to) || to < 0 || to >= data.pages.length) throw new Error("move_page: to is out of range");
        const [page] = data.pages.splice(from, 1);
        data.pages.splice(to, 0, page);
      } else if (name === "remove_page") {
        const index = Number(op.index ?? op.id);
        const at = Number.isInteger(index) ? index : data.pages.findIndex((page) => page.id === op.id);
        if (at < 0 || at >= data.pages.length) throw new Error("remove_page: no such page");
        data.pages.splice(at, 1);
      } else if (name === "update_page") {
        const at = Number.isInteger(op.index) ? op.index : data.pages.findIndex((page) => page.id === op.id);
        if (at < 0 || at >= data.pages.length) throw new Error("update_page: no such page");
        if (op.title !== undefined) data.pages[at].title = textOf(op.title);
        if (op.text !== undefined) data.pages[at].text = textOf(op.text);
      } else throw new Error(`slides has no edit op ${name}`);
    } else if (kind === "sheet") {
      if (name === "set_cell") {
        const tab = findTab(data, op.tab);
        const key = String(op.cell || "").trim().toUpperCase();
        parseCellRef(key);
        if (op.value === null || op.value === undefined || op.value === "") delete tab.cells[key];
        else tab.cells[key] = typeof op.value === "number" ? op.value : textOf(op.value);
      } else if (name === "clear_cell") {
        const tab = findTab(data, op.tab);
        delete tab.cells[String(op.cell || "").trim().toUpperCase()];
      } else if (name === "add_tab") {
        const tabName = textOf(op.name);
        if (!tabName) throw new Error("add_tab needs a name");
        if (data.tabs.some((tab) => tab.name.toLowerCase() === tabName.toLowerCase())) throw new Error(`tab ${tabName} already exists`);
        data.tabs.push({ name: tabName, cells: Object.fromEntries(Object.entries(op.cells || {}).map(([k, v]) => [k.toUpperCase(), v])) });
      } else if (name === "rename_tab") {
        const tab = findTab(data, op.from);
        tab.name = textOf(op.to);
      } else if (name === "remove_tab") {
        const at = data.tabs.findIndex((tab) => tab.name.toLowerCase() === String(op.name || op.tab || "").toLowerCase());
        if (at < 0) throw new Error("remove_tab: no such tab");
        if (data.tabs.length === 1) throw new Error("remove_tab: keep at least one tab");
        data.tabs.splice(at, 1);
      } else throw new Error(`sheet has no edit op ${name}`);
    } else if (kind === "dashboard") {
      if (name === "add_block") {
        const block = normalizeArtifactData("dashboard", { blocks: [{ title: op.title, source: op.source || { format: "csv", text: op.csv ?? "" }, chart: op.chart || {} }] }).blocks[0];
        block.id = nextId("b", data.blocks);
        data.blocks.push(block);
      } else if (name === "remove_block") {
        const at = Number.isInteger(op.index) ? op.index : data.blocks.findIndex((block) => block.id === op.id);
        if (at < 0 || at >= data.blocks.length) throw new Error("remove_block: no such block");
        data.blocks.splice(at, 1);
      } else if (name === "update_block") {
        const at = Number.isInteger(op.index) ? op.index : data.blocks.findIndex((block) => block.id === op.id);
        if (at < 0 || at >= data.blocks.length) throw new Error("update_block: no such block");
        if (op.title !== undefined) data.blocks[at].title = textOf(op.title);
        if (op.source !== undefined) data.blocks[at].source = { format: op.source.format === "json" ? "json" : "csv", ...(Array.isArray(op.source.rows) ? { rows: clone(op.source.rows) } : { text: textOf(op.source.text) }) };
        if (op.chart !== undefined) data.blocks[at].chart = { ...data.blocks[at].chart, ...clone(op.chart) };
      } else throw new Error(`dashboard has no edit op ${name}`);
    } else if (kind === "whiteboard" || kind === "design") {
      if (name === "add_element") {
        const element = normalizeArtifactData(kind, { elements: [{ ...op.element, id: op.element?.id || undefined, type: op.element?.type || "shape", x: op.x ?? op.element?.x, y: op.y ?? op.element?.y, w: op.w ?? op.element?.w, h: op.h ?? op.element?.h }] }).elements[0];
        element.id = op.element?.id || nextId("e", data.elements);
        data.elements.push(element);
      } else if (name === "move_element") {
        const element = data.elements.find((entry) => entry.id === op.id);
        if (!element) throw new Error("move_element: no such element");
        if (Number.isFinite(Number(op.x))) element.x = Number(op.x);
        if (Number.isFinite(Number(op.y))) element.y = Number(op.y);
        if (Number.isFinite(Number(op.dx))) element.x += Number(op.dx);
        if (Number.isFinite(Number(op.dy))) element.y += Number(op.dy);
      } else if (name === "remove_element") {
        const at = data.elements.findIndex((entry) => entry.id === op.id);
        if (at < 0) throw new Error("remove_element: no such element");
        data.elements.splice(at, 1);
      } else if (name === "update_element") {
        const element = data.elements.find((entry) => entry.id === op.id);
        if (!element) throw new Error("update_element: no such element");
        for (const field of ["type", "shape", "text", "color", "fill", "src", "alt"]) {
          if (op[field] !== undefined) element[field] = Array.isArray(op[field]) ? clone(op[field]) : textOf(op[field]);
        }
        for (const field of ["x", "y", "w", "h"]) if (Number.isFinite(Number(op[field]))) element[field] = Number(op[field]);
      } else throw new Error(`${kind} has no edit op ${name}`);
    } else if (kind === "image") {
      if (name === "remove_image") {
        const at = data.images.findIndex((entry) => entry.id === op.id);
        if (at < 0) throw new Error("remove_image: no such image");
        data.images.splice(at, 1);
      } else if (name === "tag_image") {
        const image = data.images.find((entry) => entry.id === op.id);
        if (!image) throw new Error("tag_image: no such image");
        image.alt = textOf(op.alt);
      } else throw new Error(`image has no edit op ${name}`);
    }
  }
  return normalizeArtifactData(kind, data);
}

/* ------------------------------------------------------------------- view --- */

export function parseMarkdownSections(body) {
  const lines = textOf(body).split(/\r?\n/);
  const headings = [];
  const sections = [];
  let current = { heading: "", level: 0, text: [] };
  const flush = () => {
    const text = current.text.join("\n").trim();
    if (current.heading || text) sections.push({ heading: current.heading, level: current.level, text });
  };
  for (const line of lines) {
    const match = /^(#{1,6})\s+(.*)$/.exec(line);
    if (match) {
      flush();
      headings.push({ level: match[1].length, text: match[2].trim() });
      current = { heading: match[2].trim(), level: match[1].length, text: [] };
    } else {
      current.text.push(line);
    }
  }
  flush();
  return { headings, sections };
}

export function readArtifactView(kind, data) {
  if (kind === "doc") {
    const parsed = parseMarkdownSections(data.body);
    return { kind, headings: parsed.headings, sections: parsed.sections, body: data.body, images: data.images || [] };
  }
  if (kind === "slides") return { kind, pages: data.pages, images: data.images || [] };
  if (kind === "sheet") return { kind, tabs: data.tabs.map((tab) => ({ name: tab.name, cells: computeTab(tab).cells })), images: data.images || [] };
  if (kind === "dashboard") {
    return {
      kind,
      blocks: data.blocks.map((block) => {
        const parsed = parseSource(block.source);
        return { ...block, columns: parsed.columns, rows: parsed.rows, records: parsed.records };
      }),
      images: data.images || [],
    };
  }
  if (kind === "whiteboard" || kind === "design") return { kind, elements: data.elements, images: data.images || [] };
  return { kind: "image", images: data.images || [] };
}

/* ---------------------------------------------------------------- exports --- */

function stripMarkdown(line) {
  return String(line ?? "")
    .replace(/^#{1,6}\s+/, "")
    .replace(/\*\*(.*?)\*\*/g, "$1")
    .replace(/\*(.*?)\*/g, "$1")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/!\[([^\]]*)\]\(([^)]*)\)/g, "[image: $1 — $2]")
    .replace(/\[([^\]]*)\]\(([^)]*)\)/g, "$1 ($2)");
}

function pdfEscape(text) {
  const ascii = String(text ?? "").replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"').replace(/[\u2013\u2014]/g, "-").replace(/[^\x20-\x7e]/g, "?");
  return ascii.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}

/** A small valid PDF writer: Helvetica text, one stream per page, real xref. */
export function buildPdf(pages) {
  const pageWidth = 595;
  const pageHeight = 842;
  const margin = 54;
  const objects = [];
  const addObject = (body) => { objects.push(body); return objects.length; };
  const fontId = addObject("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  const pageIds = [];
  const prepared = pages.map((lines) => {
    const commands = ["BT"];
    let y = pageHeight - margin;
    for (const line of lines) {
      const size = Number(line?.size) || 11;
      const leading = Math.max(size + 6, 16);
      if (y < margin + leading) break;
      const text = pdfEscape(line?.text ?? line);
      commands.push(`/F1 ${size} Tf 1 0 0 1 ${margin} ${y} Tm (${text}) Tj`);
      y -= leading;
    }
    commands.push("ET");
    const stream = commands.join("\n");
    const contentId = addObject(`<< /Length ${Buffer.byteLength(stream, "latin1")} >>\nstream\n${stream}\nendstream`);
    return addObject(`<< /Type /Page /Parent PAGES_ID 0 R /MediaBox [0 0 ${pageWidth} ${pageHeight}] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${contentId} 0 R >>`);
  });
  if (!prepared.length) {
    const contentId = addObject("<< /Length 0 >>\nstream\n\nendstream");
    prepared.push(addObject(`<< /Type /Page /Parent PAGES_ID 0 R /MediaBox [0 0 ${pageWidth} ${pageHeight}] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${contentId} 0 R >>`));
  }
  for (const id of prepared) pageIds.push(id);
  const pagesId = addObject(`<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>`);
  const catalogId = addObject(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`);
  // Replace the placeholder parent reference now that the pages object id is known.
  for (let i = 0; i < objects.length; i += 1) objects[i] = objects[i].replace(/PAGES_ID/g, String(pagesId));
  let pdf = "%PDF-1.4\n";
  const offsets = [];
  for (let i = 0; i < objects.length; i += 1) {
    offsets.push(Buffer.byteLength(pdf, "latin1"));
    pdf += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xrefAt = Buffer.byteLength(pdf, "latin1");
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return pdf;
}

/** Read text back from our own PDF output (Tj operators). */
export function extractPdfText(pdf) {
  const lines = [];
  for (const match of String(pdf).matchAll(/\(((?:[^\\()]|\\.)*)\)\s*Tj/g)) {
    lines.push(match[1].replace(/\\([()\\])/g, "$1"));
  }
  return lines.join("\n");
}

function docPdfPages(data) {
  const lines = textOf(data.body).split(/\r?\n/).map((line) => {
    const heading = /^(#{1,6})\s+/.exec(line);
    return { text: stripMarkdown(line), size: heading ? heading[1].length === 1 ? 18 : 13 : 11 };
  });
  const pages = [];
  let current = [];
  let budget = 0;
  for (const line of lines) {
    const cost = Math.max(1, Math.ceil(line.text.length / 90));
    if (budget + cost > 44 && current.length) {
      pages.push(current);
      current = [];
      budget = 0;
    }
    current.push(line);
    budget += cost;
  }
  if (current.length) pages.push(current);
  return pages.length ? pages : [[{ text: "" }]];
}

function slidesPdfPages(data) {
  return (data.pages.length ? data.pages : [{ title: "", text: "" }]).map((page) => {
    const lines = [{ text: page.title || "Untitled", size: 22 }];
    for (const line of textOf(page.text).split(/\r?\n/)) lines.push({ text: line, size: 12 });
    for (const image of page.images || []) lines.push({ text: `[image: ${image.alt || image.id || "image"} — ${image.src}]`, size: 10 });
    return lines;
  });
}

function dashboardChartSvg(block) {
  const parsed = parseSource(block.source);
  const xKey = block.chart?.x || parsed.columns[0] || "";
  const yKey = block.chart?.y || parsed.columns[1] || parsed.columns[0] || "";
  const rows = parsed.records.slice(0, 12);
  const values = rows.map((row) => numeric(row[yKey]));
  const max = Math.max(1, ...values);
  const width = 640;
  const height = 320;
  const barWidth = values.length ? Math.max(8, Math.floor((width - 80) / values.length) - 8) : 0;
  const bars = rows.map((row, index) => {
    const barHeight = Math.round((values[index] / max) * 220);
    const x = 50 + index * ((width - 80) / Math.max(1, rows.length));
    const y = height - 50 - barHeight;
    return `<rect x="${x.toFixed(1)}" y="${y}" width="${barWidth}" height="${barHeight}" fill="#2563eb"/><text x="${(x + barWidth / 2).toFixed(1)}" y="${height - 30}" font-size="11" text-anchor="middle" fill="#111827">${escapeHtml(row[xKey] ?? "")}</text>`;
  }).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="100%" height="100%" fill="#ffffff"/><text x="50" y="26" font-size="16" font-family="sans-serif" fill="#111827">${escapeHtml(block.title || block.id)}</text>${bars}</svg>`;
}

function elementsSvg(elements) {
  const width = 960;
  const height = 600;
  const body = elements.map((element) => {
    if (element.type === "text") return `<text x="${element.x}" y="${element.y + 16}" font-size="16" font-family="sans-serif" fill="${escapeHtml(element.color)}">${escapeHtml(element.text)}</text>`;
    if (element.type === "line") {
      const points = element.points?.length ? element.points.map((point) => `${point.x ?? point[0] ?? 0},${point.y ?? point[1] ?? 0}`).join(" ") : `${element.x},${element.y} ${element.x + element.w},${element.y + element.h}`;
      return `<polyline points="${points}" fill="none" stroke="${escapeHtml(element.color)}" stroke-width="2"/>`;
    }
    if (element.type === "image") return `<image x="${element.x}" y="${element.y}" width="${element.w}" height="${element.h}" href="${escapeHtml(element.src)}" alt="${escapeHtml(element.alt)}"/>`;
    if (element.shape === "ellipse") return `<ellipse cx="${element.x + element.w / 2}" cy="${element.y + element.h / 2}" rx="${element.w / 2}" ry="${element.h / 2}" fill="${escapeHtml(element.fill)}" stroke="${escapeHtml(element.color)}"/>`;
    return `<rect x="${element.x}" y="${element.y}" width="${element.w}" height="${element.h}" rx="4" fill="${escapeHtml(element.fill)}" stroke="${escapeHtml(element.color)}"/>${element.text ? `<text x="${element.x + 8}" y="${element.y + 22}" font-size="14" font-family="sans-serif" fill="${escapeHtml(element.color)}">${escapeHtml(element.text)}</text>` : ""}`;
  }).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="100%" height="100%" fill="#f8fafc"/>${body}</svg>`;
}

/** Export an artifact to a free format. Returns `{ format, filename, content, encoding }`. */
export function exportArtifact(kind, inputData, format = null, options = {}) {
  const data = normalizeArtifactData(kind, inputData);
  const wanted = format || ARTIFACT_FORMATS[kind][0];
  if (!ARTIFACT_FORMATS[kind].includes(wanted)) throw new Error(`${kind} cannot export ${wanted}; formats: ${ARTIFACT_FORMATS[kind].join(", ")}`);
  if (wanted === "json") {
    return { format: "json", filename: `${kind}.json`, content: `${JSON.stringify(data, null, 2)}\n`, encoding: "utf8" };
  }
  if (wanted === "pdf") {
    const pages = kind === "doc" ? docPdfPages(data) : slidesPdfPages(data);
    return { format: "pdf", filename: `${kind}.pdf`, content: buildPdf(pages), encoding: "latin1" };
  }
  if (wanted === "md" && kind === "doc") {
    return { format: "md", filename: "doc.md", content: `${data.body.endsWith("\n") ? data.body : `${data.body}\n`}`, encoding: "utf8" };
  }
  if (wanted === "csv") {
    if (kind === "sheet") {
      const tab = findTab(data, options.tab);
      const computed = computeTab(tab);
      const refs = Object.keys(computed.cells).map(parseCellRef);
      if (!refs.length) return { format: "csv", filename: `${tab.name}.csv`, content: "", encoding: "utf8" };
      const maxRow = Math.max(...refs.map((ref) => ref.row));
      const maxCol = Math.max(...refs.map((ref) => ref.col));
      const rows = [];
      for (let r = 0; r <= maxRow; r += 1) {
        const row = [];
        for (let c = 0; c <= maxCol; c += 1) row.push(computed.cells[cellName(c, r)] ?? "");
        rows.push(row);
      }
      return { format: "csv", filename: `${tab.name}.csv`, content: toCsv(rows), encoding: "utf8" };
    }
    if (kind === "dashboard") {
      const block = options.block ? data.blocks.find((entry) => entry.id === options.block) || data.blocks[Number(options.block)] : data.blocks[0];
      if (!block) return { format: "csv", filename: "dashboard.csv", content: "", encoding: "utf8" };
      const parsed = parseSource(block.source);
      return { format: "csv", filename: `${block.id}.csv`, content: toCsv([parsed.columns, ...parsed.rows]), encoding: "utf8" };
    }
  }
  if (wanted === "svg") {
    if (kind === "whiteboard" || kind === "design") return { format: "svg", filename: `${kind}.svg`, content: elementsSvg(data.elements), encoding: "utf8" };
    if (kind === "dashboard") return { format: "svg", filename: `${data.blocks[0]?.id || "dashboard"}.svg`, content: data.blocks[0] ? dashboardChartSvg(data.blocks[0]) : elementsSvg([]), encoding: "utf8" };
    if (kind === "image") {
      const image = data.images[0];
      const body = image ? `<image x="20" y="20" width="600" height="400" href="${escapeHtml(image.src)}" alt="${escapeHtml(image.alt)}"/>` : "";
      return { format: "svg", filename: "image.svg", content: `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="440" viewBox="0 0 640 440"><rect width="100%" height="100%" fill="#ffffff"/>${body}</svg>`, encoding: "utf8" };
    }
  }
  throw new Error(`cannot export ${kind} as ${wanted}`);
}

/* -------------------------------------------------------------- share page --- */

export function renderArtifactHtml(kind, data, { title = "", editUrl = "" } = {}) {
  const images = (data.images || []).map((image) => `<li>${escapeHtml(image.alt || image.id)} — ${escapeHtml(image.src)}</li>`).join("");
  let body = "";
  if (kind === "doc") {
    const sections = parseMarkdownSections(data.body).sections.map((section) => `${section.heading ? `<h2>${escapeHtml(section.heading)}</h2>` : ""}<p>${escapeHtml(section.text).replace(/\n/g, "<br>")}</p>`).join("");
    body = sections || `<p>${escapeHtml(data.body)}</p>`;
  } else if (kind === "slides") {
    body = data.pages.map((page, index) => `<section class="page"><h2>${index + 1}. ${escapeHtml(page.title)}</h2><p>${escapeHtml(page.text).replace(/\n/g, "<br>")}</p>${(page.images || []).map((image) => `<p><img src="${escapeHtml(image.src)}" alt="${escapeHtml(image.alt)}"></p>`).join("")}</section>`).join("");
  } else if (kind === "sheet") {
    body = data.tabs.map((tab) => {
      const computed = computeTab(tab);
      const refs = Object.keys(computed.cells).map(parseCellRef);
      const maxRow = refs.length ? Math.max(...refs.map((ref) => ref.row)) : 0;
      const maxCol = refs.length ? Math.max(...refs.map((ref) => ref.col)) : 0;
      const rows = [];
      for (let r = 0; r <= maxRow; r += 1) {
        const cells = [];
        for (let c = 0; c <= maxCol; c += 1) cells.push(`<td>${escapeHtml(computed.cells[cellName(c, r)] ?? "")}</td>`);
        rows.push(`<tr>${cells.join("")}</tr>`);
      }
      return `<h2>${escapeHtml(tab.name)}</h2><table border="1" cellspacing="0" cellpadding="4">${rows.join("")}</table>`;
    }).join("");
  } else if (kind === "dashboard") {
    body = data.blocks.map((block) => {
      const parsed = parseSource(block.source);
      return `<h2>${escapeHtml(block.title || block.id)}</h2><table border="1" cellspacing="0" cellpadding="4"><tr>${parsed.columns.map((col) => `<th>${escapeHtml(col)}</th>`).join("")}</tr>${parsed.rows.map((row) => `<tr>${row.map((cell) => `<td>${escapeHtml(cell)}</td>`).join("")}</tr>`).join("")}</table><div>${dashboardChartSvg(block)}</div>`;
    }).join("");
  } else {
    body = `<div>${elementsSvg(data.elements || [])}</div>`;
  }
  const edit = editUrl ? `<p><a href="${escapeHtml(editUrl)}">Edit this artifact (local page)</a></p>` : "";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title><style>body{font:15px/1.5 system-ui,sans-serif;max-width:900px;margin:32px auto;padding:0 16px;color:#111827}table{border-collapse:collapse}td,th{border:1px solid #cbd5e1;padding:4px 6px}.page{border-top:1px solid #cbd5e1;margin:24px 0}img{max-width:100%}</style></head><body><h1>${escapeHtml(title)}</h1>${edit}${body}<h2>Images used</h2><ul>${images || "<li>none</li>"}</ul></body></html>`;
}

export function renderEditHtml(kind, data, { title = "" } = {}) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Edit ${escapeHtml(title)}</title><style>body{font:15px/1.5 system-ui,sans-serif;max-width:900px;margin:32px auto;padding:0 16px;color:#111827}pre{background:#f1f5f9;padding:12px;overflow:auto}</style></head><body><h1>Edit ${escapeHtml(title)}</h1><p>This is a local edit page. To change the artifact, ask Ava to edit it and record a yes. The built-in CLI is:</p><pre>node scripts/ava-artifacts.mjs edit &lt;id&gt; '{"ops":[...]}'</pre><h2>Current data (${escapeHtml(kind)})</h2><pre>${escapeHtml(JSON.stringify(data, null, 2))}</pre></body></html>`;
}
