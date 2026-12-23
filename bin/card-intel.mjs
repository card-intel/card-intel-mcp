#!/usr/bin/env node
// Card Intel command line and local MCP server. No dependencies; Node 18+.
// Every command talks to the Card Intel API (https://app.card-intel.com) with
// your key. `card-intel mcp` is a stdio MCP server that relays to the hosted one.

import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { spawn } from "node:child_process";

const VERSION = "0.1.7";
const BASE = (process.env.CARD_INTEL_API_URL || "https://app.card-intel.com").replace(/\/+$/, "");
const CLIENT = `cli/${VERSION}`;
const CONFIG_DIR = process.env.CARD_INTEL_CONFIG_DIR || join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "card-intel");
const CONFIG_FILE = join(CONFIG_DIR, "config.json");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EXIT = { ok: 0, error: 1, usage: 2, auth: 3, allowance: 4 };

const HELP = `card-intel ${VERSION} — sold comps for sports cards and trading card games

Usage: card-intel <command> [arguments] [--json]

  login [--key]               sign in (opens the browser) or paste an API key
  logout                      forget the stored key on this computer
  search <card words>         find the exact card: "charizard base set 4/102"
  price  <card words | id>    sold comps per grade + asking prices   [--grade "PSA 10"] [--days 90]
  comps  <card words | id>    the individual sales, newest first     [--grade] [--limit 10]
  history <card words | id>   weekly median sold price               [--grade] [--days 180]
  value  <file>               value a list: one card per line, optional ", grade" ", quantity"
  watch  <card words | id>    track a card, alert on a price          [--below 250] [--above 400] [--grade]
  collection | alerts | me    your account's cards, alerts, plan and free cards left today
  mcp                         run as a local MCP server (stdio) for Claude Desktop, Cursor, ...

  --json                      print the API's JSON (for scripts and agents)

Key: CARD_INTEL_API_KEY, or the one stored by \`card-intel login\`.
Free account: the developer page says how many cards a day you get and how fresh
the prices are; each answer's plan line shows yours. Search is free.
Docs: ${BASE}/developers`;

// ------------------------------------------------------------------ config

function storedKey() {
  try {
    return JSON.parse(readFileSync(CONFIG_FILE, "utf8")).key || null;
  } catch {
    return null;
  }
}

function apiKey() {
  return (process.env.CARD_INTEL_API_KEY || "").trim() || storedKey();
}

function saveKey(key, account) {
  mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  writeFileSync(CONFIG_FILE, JSON.stringify({ key, account: account || null, saved_at: new Date().toISOString() }, null, 2), { mode: 0o600 });
  try { chmodSync(CONFIG_FILE, 0o600); } catch { /* best effort on non-POSIX */ }
}

// ------------------------------------------------------------------ http

class CliError extends Error {
  constructor(message, code = EXIT.error, body = null, status = null) {
    super(message);
    this.code = code;
    this.body = body;
    this.status = status;
  }
}

async function call(method, path, { body, key = apiKey(), client = CLIENT } = {}) {
  const headers = { Accept: "application/json", "X-Card-Intel-Client": client, "User-Agent": `card-intel/${VERSION}` };
  if (key) headers.Authorization = `Bearer ${key}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  let res;
  try {
    res = await fetch(`${BASE}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30000) });
  } catch (err) {
    throw new CliError(`Could not reach ${BASE} (${err.cause?.code || err.name}). Check your connection and try again.`);
  }
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { message: text.slice(0, 300) }; }
  if (res.ok || res.status === 202) return { status: res.status, data };
  const message = data?.message || data?.detail?.message || (typeof data?.detail === "string" ? data.detail : null) || `HTTP ${res.status}`;
  if (res.status === 401) throw new CliError(`${message}\nNext: run \`card-intel login\`, or set CARD_INTEL_API_KEY.`, EXIT.auth, data, 401);
  if (res.status === 402) throw new CliError(message, EXIT.allowance, data, 402);
  if (res.status === 429) throw new CliError(`Too many requests. Wait a minute and try again.`, EXIT.error, data, 429);
  if (res.status >= 500) throw new CliError(`Card Intel had a problem (${res.status}). Try again in a minute; if it persists, the status and contact are at ${BASE}/developers.`, EXIT.error, data, res.status);
  throw new CliError(message, EXIT.error, data, res.status);
}

// ------------------------------------------------------------------ args

function parseArgs(argv) {
  const flags = {};
  const rest = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") flags.json = true;
    else if (arg === "-h" || arg === "--help") flags.help = true;
    else if (arg === "-v" || arg === "--version") flags.version = true;
    else if (arg.startsWith("--")) {
      const [name, inline] = arg.slice(2).split("=", 2);
      if (inline !== undefined) flags[name] = inline;
      else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith("--")) flags[name] = argv[++i];
      else flags[name] = true;
    } else rest.push(arg);
  }
  return { flags, rest };
}

const qs = (params) => {
  const s = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== true && v !== "") s.set(k, String(v));
  const out = s.toString();
  return out ? `?${out}` : "";
};

// ------------------------------------------------------------------ output

const money = (p) => (p ? ({ USD: "$", EUR: "€", GBP: "£" }[p.currency] ? `${{ USD: "$", EUR: "€", GBP: "£" }[p.currency]}${p.amount}` : `${p.amount} ${p.currency}`) : "n/a");

function cardLine(c) {
  return [c.name, c.set, c.year, c.number ? `#${c.number}` : null, c.game || c.sport].filter(Boolean).join(" · ");
}

function printAccount(a) {
  if (!a) return;
  let line = `Plan: ${a.plan} (prices ${a.prices}).`;
  if (a.trial) line += ` ${a.trial}.`;
  if (a.free_cards_today) line += ` Free cards left today: ${a.free_cards_today.left} of ${a.free_cards_today.limit}.`;
  console.log(line);
  if (a.upgrade && (!a.free_cards_today || a.free_cards_today.left <= 3)) console.log(`Live prices: ${a.upgrade.plan} → ${a.upgrade.url}`);
}

const EVIDENCE = ["kind", "as_of", "sources", "sales_count", "sales_count_30d", "confidence", "stale", "scope"];
function evidenceText(ev) {
  if (!ev || typeof ev !== "object") return "evidence unknown";
  return EVIDENCE.map((k) => (ev[k] === undefined || ev[k] === null || (Array.isArray(ev[k]) && !ev[k].length)
    ? `${k}: evidence unknown` : `${k}: ${Array.isArray(ev[k]) ? ev[k].join(", ") : ev[k]}`)).join("; ");
}

function printPrices(d) {
  console.log(`${cardLine(d.card)}\n${d.card.url}`);
  console.log(`\nSold, last ${d.sold.window_days} days (evidence through ${d.sold.evidence_through}):`);
  if (!d.sold.by_grade.length) console.log(`  ${d.sold.note}`);
  else if (d.sold.not_shown) console.log(`  ${d.sold.not_shown.text}`);
  for (const g of d.sold.by_grade) {
    console.log(`  ${g.grade}${g.printing && g.printing !== "base" ? ` ${g.printing}` : ""}: median ${money(g.median)} from ${g.sales} sale(s), ${money(g.low)}–${money(g.high)}; last ${money(g.last_sale.price)} on ${g.last_sale.date}; ${g.sources.join(", ")}${g.recency ? `. ${g.recency}` : ""}`);
    console.log(`    evidence: ${evidenceText(g.price_evidence)}`);
  }
  if (d.asking.rows.length) {
    console.log("\nAsking prices (listings, not sales):");
    for (const a of d.asking.rows) {
      console.log(`  ${a.marketplace} ${a.region || ""} ${a.printing} ${a.statistic}: ${money(a.price)} as of ${a.as_of}`.replace(/ +/g, " "));
      console.log(`    evidence: ${evidenceText(a.price_evidence)}`);
    }
  }
  console.log("");
  printAccount(d.account);
}

// ------------------------------------------------------------------ card resolution

async function resolveCard(words, flags) {
  const text = words.join(" ").trim();
  if (!text) throw new CliError("Say which card, e.g. card-intel price charizard base set 4/102", EXIT.usage);
  if (UUID.test(text)) return { card_id: text, picked: null, others: [] };
  const { data } = await call("GET", `/api/v1/cards/search${qs({ q: text, game: flags.game, limit: 3 })}`);
  const top = data.results?.[0];
  if (!top) throw new CliError(data.hint || `No card matched "${text}".`);
  const others = data.results.slice(1).filter((card) => card.match?.exact);
  return { card_id: top.card_id, picked: top, others, grade: data.understood?.grade };
}

// ------------------------------------------------------------------ commands

async function cmdSearch(rest, flags) {
  const q = rest.join(" ").trim();
  if (!q) throw new CliError("Usage: card-intel search <card words>", EXIT.usage);
  const { data } = await call("GET", `/api/v1/cards/search${qs({ q, game: flags.game, limit: flags.limit || 5 })}`);
  if (flags.json) return console.log(JSON.stringify(data, null, 2));
  if (!data.results.length) return console.log(data.hint || "No card matched.");
  data.results.forEach((c, i) => console.log(`${i + 1}. ${cardLine(c)}\n   id ${c.card_id} · ${c.evidence.sales_90d} sales in 90 days · ${c.evidence.asking_prices} asking prices${c.match.exact ? "" : ` · not matched: ${c.match.not_matched.join(", ")}`}`));
  if (data.hint) console.log(data.hint);
}

async function cmdCard(kind, rest, flags) {
  const { card_id, picked, others, grade } = await resolveCard(rest, flags);
  const g = flags.grade || grade;
  const path = {
    price: `/api/v1/cards/${card_id}/prices${qs({ grade: g, days: flags.days, detail: flags.full ? "full" : undefined })}`,
    comps: `/api/v1/cards/${card_id}/sales${qs({ grade: g, days: flags.days, limit: flags.limit })}`,
    history: `/api/v1/cards/${card_id}/history${qs({ grade: g, days: flags.days })}`,
  }[kind];
  const { data } = await call("GET", path);
  // On stderr, so --json stays clean and a script still learns it is not the card it asked for.
  if (picked && !picked.match.exact) console.error(`Closest match (not matched: ${picked.match.not_matched.join(", ")}). Add the set, year or number, or pass a card id.`);
  else if (others.length) console.error(`Other cards match these words too: ${others.map((c) => `${cardLine(c)} (id ${c.card_id})`).join("; ")}. Pass a card id for one of them.`);
  if (flags.json) return console.log(JSON.stringify(data, null, 2));
  if (kind === "price") return printPrices(data);
  console.log(`${cardLine(data.card)}\n${data.card.url}\n`);
  if (kind === "comps") {
    const s = data.sold;
    console.log(`${s.total_sales} sale(s)${s.not_shown ? " we can price" : ""}, last ${s.window_days} days (evidence through ${s.evidence_through}):`);
    for (const r of s.sales) console.log(`  ${r.date}  ${money(r.price).padStart(10)}  ${r.grade}${r.printing !== "base" ? ` ${r.printing}` : ""}  ${r.source}${r.repeat_of_same_day_price ? "  (same day and price as another sale)" : ""}`);
    if (s.more) console.log(`  … ${s.more} more (--limit up to 50)`);
    if (s.not_shown) console.log(s.not_shown.text);
  } else {
    const h = data.history;
    if (!h.weeks.length) console.log(h.not_shown ? `No sale we can price in the last ${h.window_days} days. ${h.not_shown.text}` : `No admitted sales in the last ${h.window_days} days.`);
    else {
      console.log(`Weekly median sold, ${h.grade}${h.printing && h.printing !== "base" ? ` ${h.printing}` : ""}, ${h.currency} (through ${h.evidence_through}):`);
      for (const w of h.weeks) console.log(`  ${w.week_start}  ${money(w.median).padStart(10)}  ${w.sales} sale(s)`);
      if (h.other_grades_with_sales) console.log(`Other grades with sales: ${h.other_grades_with_sales.join(", ")}`);
      if (h.not_shown) console.log(h.not_shown.text);
    }
  }
  console.log("");
  printAccount(data.account);
}

const HEADER = /^\s*(card|cards|name|query|player)\s*([,\t;]\s*(grade|qty|quantity|count)\s*)*$/i;

function parseList(text) {
  return text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith("#") && !HEADER.test(line)).map((line) => {
    const parts = line.split(/[,\t;]/).map((p) => p.trim());
    let quantity = 1;
    let grade;
    while (parts.length > 1) {
      const last = parts[parts.length - 1];
      if (/^\d+$/.test(last)) { quantity = Number(last); parts.pop(); }
      else if (/^(raw|ungraded|(psa|bgs|cgc|sgc|beckett)\s*-?\s*\d+(\.5)?)$/i.test(last)) { grade = last; parts.pop(); }
      else break;
    }
    return { query: parts.join(" "), grade, quantity };
  }).filter((row) => !/^(card|name|query)$/i.test(row.query));
}

async function cmdValue(rest, flags) {
  const file = rest[0];
  if (!file) throw new CliError("Usage: card-intel value <file>  (one card per line; optional ', PSA 10' and ', 2' for quantity)", EXIT.usage);
  if (!existsSync(file)) throw new CliError(`No file at ${file}.`, EXIT.usage);
  const listText = readFileSync(file, "utf8");
  // The website's Price a list route (one rule for both); the old row-by-row path
  // only where that route is not on.
  try {
    const { data } = await call("POST", "/api/v1/price-list", { body: { text: listText } });
    return printPriceList(data, flags);
  } catch (err) {
    // Only a real 404 (the route is off or absent) falls back to the old path.
    if (!(err instanceof CliError) || err.status !== 404) throw err;
  }
  const rows = parseList(listText);
  const out = [];
  let stopped = null;
  for (const row of rows) {
    try {
      const { card_id, picked, grade } = await resolveCard([row.query], flags);
      if (picked && !picked.match.exact) {
        // Do not spend a free card on a guess: ask for set, year or number instead.
        out.push({ input: row.query, quantity: row.quantity, error: `no exact match (closest: ${cardLine(picked)}; not matched: ${picked.match.not_matched.join(", ")}). Add the set, year or number.` });
        continue;
      }
      const g = row.grade || flags.grade || grade;
      const { data } = await call("GET", `/api/v1/cards/${card_id}/prices${qs({ grade: g, days: flags.days })}`);
      const line = data.sold.by_grade[0] || null;
      const ask = data.asking.rows[0] || null;
      out.push({
        input: row.query, quantity: row.quantity, card: data.card, exact: picked ? picked.match.exact : true,
        grade: line ? line.grade : g || null,
        sold_median: line ? line.median : null, sales: line ? line.sales : 0,
        last_sale: line ? line.last_sale : null, sources: line ? line.sources : [],
        confidence: line && line.price_evidence ? line.price_evidence.confidence ?? null : null,
        asking: ask ? { marketplace: ask.marketplace, price: ask.price, as_of: ask.as_of } : null,
      });
    } catch (err) {
      if (err.code === EXIT.allowance || err.code === EXIT.auth) { stopped = err; break; }
      out.push({ input: row.query, quantity: row.quantity, error: err.message });
    }
  }
  const totals = {};
  for (const r of out) if (r.sold_median) totals[r.sold_median.currency] = (totals[r.sold_median.currency] || 0) + Number(r.sold_median.amount) * r.quantity;
  const result = { rows: out, totals_by_currency_sold_median: Object.fromEntries(Object.entries(totals).map(([c, v]) => [c, v.toFixed(2)])), unpriced: out.filter((r) => !r.sold_median).length, stopped: stopped ? stopped.body || { message: stopped.message } : null };
  if (flags.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    for (const r of out) {
      if (r.error) { console.log(`✗ ${r.input}: ${r.error}`); continue; }
      const sold = r.sold_median ? `${money(r.sold_median)} median of ${r.sales} sale(s) (${r.grade}, last ${r.last_sale.date}, ${r.sources.join(", ")})` : "no recent sale";
      const ask = r.asking ? `; asking ${money(r.asking.price)} at ${r.asking.marketplace} (${r.asking.as_of})` : "";
      console.log(`${r.quantity > 1 ? `${r.quantity}× ` : ""}${cardLine(r.card)}${r.exact ? "" : " (closest match)"} — ${sold}${ask}`);
    }
    const t = Object.entries(result.totals_by_currency_sold_median).map(([c, v]) => money({ currency: c, amount: v })).join(" + ");
    console.log(`\nTotal of sold medians: ${t || "n/a"} · ${result.unpriced} card(s) without a recent sale (not counted; asking prices are not sales).`);
  }
  if (stopped) {
    console.error(`\nStopped after ${out.length} of ${rows.length}: ${stopped.message}`);
    process.exitCode = stopped.code;
  }
}

function printPriceList(data, flags) {
  if (flags.json) return console.log(JSON.stringify(data, null, 2));
  for (const r of data.rows) {
    const qty = r.quantity > 1 ? `${r.quantity}× ` : "";
    if (!r.card) { console.log(`✗ ${r.input}: no card matched. Add the set, year or number.`); continue; }
    const name = `${r.card.name}${r.card.set ? `, ${r.card.set}` : ""}${r.card.number ? ` #${r.card.number}` : ""}`;
    // Why a row has no price comes from its check reason; "no sale" only for a resolved line.
    const version = r.version && r.version !== "base" ? ` ${r.version}` : "";
    const why = {
      version_ambiguous: "two versions share this name; add the print run, e.g. /99",
      print_run_not_found: "this card has no version with that print run",
      version_not_named: `${r.grade} sold only in another version; name the version`,
    };
    const price = r.recent_price ? `$${r.recent_price.amount} (${r.grade}${version}, ${r.sold_at.slice(0, 10)}, ${r.venue})` : why[r.check] || `no sale of ${r.grade}${version} in 90 days`;
    console.log(`${qty}${name} — ${price}${r.check ? `  [check: ${r.check.replace(/_/g, " ")}]` : ""}`);
  }
  const total = data.total_cents === null ? "n/a" : `$${(Number(data.total_cents) / 100).toFixed(2)}`;
  console.log(`\nTotal: ${total} for ${data.rows_priced} of ${data.rows.length} rows (last sale of each exact grade).`);
  if (data.cut) console.log(`Checked the first ${data.rows_allowed} of ${data.rows_received} rows; ${data.rows_priced} had a recent sale. ${data.plan_line}`);
}

async function cmdWatch(rest, flags) {
  const { card_id } = await resolveCard(rest, flags);
  const body = { card_id, grade: flags.grade, below: flags.below ? Number(flags.below) : undefined, above: flags.above ? Number(flags.above) : undefined };
  const { data } = await call("POST", "/api/v1/watch", { body });
  if (flags.json) return console.log(JSON.stringify(data, null, 2));
  console.log(`Watching ${cardLine(data.watching)} (${data.grade}).`);
  for (const a of data.alerts) console.log(`  Alert when ${a.direction} ${money(a.price)}.`);
  if (data.alert_not_set) console.log(data.alert_not_set);
  console.log(`Manage: ${data.manage}`);
}

async function cmdSimple(path, flags, print) {
  const { data } = await call("GET", path);
  if (flags.json) return console.log(JSON.stringify(data, null, 2));
  print(data);
}

function openBrowser(url) {
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  try {
    const child = spawn(cmd, args, { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
  } catch { /* the URL is printed anyway */ }
}

function prompt(question) {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    rl.question(question, (answer) => { rl.close(); resolve(answer.trim()); });
  });
}

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
function userCode(hash) {
  let n = BigInt(`0x${hash.slice(0, 16)}`);
  let out = "";
  for (let i = 0; i < 8; i += 1) { out += ALPHABET[Number(n % 32n)]; n /= 32n; }
  return `${out.slice(0, 4)}-${out.slice(4)}`;
}

async function verifyAndSave(key) {
  const { data } = await call("GET", "/api/v1/me", { key });
  saveKey(key, data.account);
  return data;
}

async function cmdLogin(rest, flags) {
  if (flags.key && flags.key !== true) {
    const data = await verifyAndSave(String(flags.key).trim());
    console.log(`Signed in as ${data.account || "this key's account"} · plan ${data.plan}. Key stored in ${CONFIG_FILE}.`);
    return;
  }
  if (flags.key === true || flags.paste) {
    const key = await prompt("Paste your Card Intel API key (from https://app.card-intel.com/account#api-keys): ");
    const data = await verifyAndSave(key);
    console.log(`Signed in as ${data.account || "this key's account"} · plan ${data.plan}. Key stored in ${CONFIG_FILE}.`);
    return;
  }
  const secret = randomBytes(32).toString("base64url");
  const hash = createHash("sha256").update(secret).digest("hex");
  const url = `${BASE}/connect?c=${hash}`;
  console.log(`Open this page and approve the code ${userCode(hash)}:\n\n  ${url}\n\n(No account yet? The page makes a free one.) Waiting for approval… Ctrl-C to stop; \`card-intel login --key\` to paste a key instead.`);
  if (!flags["no-browser"]) openBrowser(url);
  const deadline = Date.now() + 10 * 60 * 1000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2500));
    let res;
    try {
      res = await call("POST", "/api/v1/cli/token", { body: { secret, label: `command line (${process.platform})` }, key: null });
    } catch (err) {
      if (err.body?.status === "pending") continue;
      throw err;
    }
    if (res.status === 202) continue;
    saveKey(res.data.key, res.data.account);
    const me = await call("GET", "/api/v1/me", { key: res.data.key });
    console.log(`Signed in as ${res.data.account || "your account"} · plan ${me.data.plan}. Key stored in ${CONFIG_FILE} (revoke it any time at ${BASE}/account#api-keys).`);
    return;
  }
  throw new CliError("The sign-in code expired after 10 minutes. Run `card-intel login` again.", EXIT.auth);
}

// ------------------------------------------------------------------ stdio MCP bridge

async function cmdMcp() {
  const key = apiKey();
  const rl = createInterface({ input: process.stdin, terminal: false });
  const write = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
  let chain = Promise.resolve();
  rl.on("line", (line) => {
    const text = line.trim();
    if (!text) return;
    chain = chain.then(async () => {
      let message;
      try { message = JSON.parse(text); } catch {
        write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
        return;
      }
      const ids = (Array.isArray(message) ? message : [message]).filter((m) => m && m.id !== undefined).map((m) => m.id);
      try {
        // Without a key the relay uses the no-account try (a few cards a day per address).
        const res = await fetch(`${BASE}${key ? "/mcp" : "/mcp/try"}`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            "X-Card-Intel-Client": `mcp-local/${VERSION}`,
            "User-Agent": `card-intel-mcp/${VERSION}`,
            ...(key ? { Authorization: `Bearer ${key}` } : {}),
          },
          body: text,
          signal: AbortSignal.timeout(60000),
        });
        if (res.status === 202) return;
        const body = await res.text();
        if (!body) return;
        process.stdout.write(`${body.replace(/\n/g, "")}\n`);
      } catch (err) {
        for (const id of ids) write({ jsonrpc: "2.0", id, error: { code: -32000, message: `Card Intel is not reachable (${err.cause?.code || err.name}). Check the connection and try again.` } });
      }
    });
  });
  rl.on("close", () => { chain.then(() => process.exit(0)); });
}

// ------------------------------------------------------------------ main

async function main() {
  const [command, ...argv] = process.argv.slice(2);
  const { flags, rest } = parseArgs(argv);
  if (!command || command === "help" || command === "--help" || command === "-h") return console.log(HELP);
  if (command === "--version" || command === "-v" || command === "version") return console.log(VERSION);
  if (flags.help) return console.log(HELP);
  switch (command) {
    case "login": return cmdLogin(rest, flags);
    case "logout":
      rmSync(CONFIG_FILE, { force: true });
      return console.log(`Forgot the stored key. To revoke it everywhere: ${BASE}/account#api-keys`);
    case "search": case "find": return cmdSearch(rest, flags);
    case "price": case "prices": case "value-of": return cmdCard("price", rest, flags);
    case "comps": case "sales": case "sold": return cmdCard("comps", rest, flags);
    case "history": return cmdCard("history", rest, flags);
    case "value": return cmdValue(rest, flags);
    case "watch": return cmdWatch(rest, flags);
    case "me": case "account": return cmdSimple("/api/v1/me", flags, (d) => { console.log(`Account: ${d.account || "key without an account"}`); printAccount(d); console.log(`Keys: ${d.manage_keys}`); });
    case "collection": return cmdSimple(`/api/v1/collection${qs({ limit: flags.limit })}`, flags, (d) => { console.log(`${d.count} tracked card(s):`); for (const i of d.items) console.log(`  ${cardLine(i.card)} — ${i.grade}, qty ${i.quantity}${i.watching ? ", watching" : ""}`); if (d.note) console.log(d.note); });
    case "alerts": return cmdSimple(`/api/v1/alerts${qs({ limit: flags.limit })}`, flags, (d) => { console.log(`${d.alerts.length} alert(s):`); for (const a of d.alerts) console.log(`  ${a.card} (${a.grade}): ${a.when}${a.enabled ? "" : " — off"}`); for (const e of d.recent_events) console.log(`  fired ${e.at.slice(0, 10)}: ${e.card} ${money(e.observed)} ${e.direction} ${money(e.threshold)}`); });
    case "mcp": case "serve": return cmdMcp();
    default:
      throw new CliError(`Unknown command "${command}". Run \`card-intel help\`.`, EXIT.usage);
  }
}

if (!process.env.CARD_INTEL_TEST_IMPORT) main().catch((err) => {
  if (err instanceof CliError) {
    if (process.argv.includes("--json")) console.log(JSON.stringify(err.body || { error: "cli_error", message: err.message }, null, 2));
    console.error(err.message);
    process.exitCode = err.code;
  } else {
    console.error(`Unexpected error: ${err?.message || err}`);
    process.exitCode = EXIT.error;
  }
});

export { evidenceText, parseArgs, parseList, userCode };
