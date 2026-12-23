// Run: npm test   (no network: a local fake API answers)
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

process.env.CARD_INTEL_TEST_IMPORT = "1";
const { evidenceText, parseArgs, parseList, userCode } = await import("../bin/card-intel.mjs");
const BIN = fileURLToPath(new URL("../bin/card-intel.mjs", import.meta.url));

function fakeApi(handler) {
  return new Promise((resolve) => {
    const seen = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        seen.push({ method: req.method, url: req.url, headers: req.headers, body });
        const [status, payload] = handler(req, body);
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(payload === null ? "" : JSON.stringify(payload));
      });
    });
    server.listen(0, "127.0.0.1", () => resolve({ server, seen, url: `http://127.0.0.1:${server.address().port}` }));
  });
}

function run(args, env, input) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { env: { ...process.env, CARD_INTEL_TEST_IMPORT: "", ...env } });
    let out = ""; let err = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    if (input !== undefined) { child.stdin.write(input); child.stdin.end(); }
    child.on("close", (code) => resolve({ code, out, err }));
  });
}

test("user code matches the server's algorithm (routes_agent.cli_user_code)", () => {
  // Python: cli_user_code("0"*64) -> "AAAA-AAAA"; "f"*16 -> digits from the top of the alphabet
  assert.equal(userCode("0".repeat(64)), "AAAA-AAAA");
  assert.equal(userCode("f".repeat(64)), "9999-9999");
});

test("list parsing keeps grade and quantity apart from the card words", () => {
  assert.deepEqual(parseList("card, grade, quantity\ncharizard base set 4/102, PSA 10, 2\n# comment\nblack lotus alpha"), [
    { query: "charizard base set 4/102", grade: "PSA 10", quantity: 2 },
    { query: "black lotus alpha", grade: undefined, quantity: 1 },
  ]);
  assert.deepEqual(parseArgs(["luka", "--grade", "PSA 10", "--json"]), { flags: { grade: "PSA 10", json: true }, rest: ["luka"] });
});

test("402 exits 4 and prints the upgrade link the API gave", async () => {
  const api = await fakeApi((req) => {
    if (req.url.startsWith("/api/v1/cards/search")) return [200, { results: [{ card_id: "0a0b0c0d-aaaa-bbbb-cccc-0d0c0b0a0f0e", match: { exact: true, not_matched: [] } }], understood: {} }];
    return [402, { error: "free_daily_limit", message: "The free plan's 10 cards for today are used. Start it: https://app.card-intel.com/upgrade?plan=collector&src=api&acct=abc", upgrade_url: "https://app.card-intel.com/upgrade?plan=collector&src=api&acct=abc" }];
  });
  const dir = mkdtempSync(join(tmpdir(), "ci-"));
  const r = await run(["price", "charizard"], { CARD_INTEL_API_URL: api.url, CARD_INTEL_API_KEY: "ci_live_test", CARD_INTEL_CONFIG_DIR: dir });
  api.server.close();
  assert.equal(r.code, 4);
  assert.match(r.err, /upgrade\?plan=collector/);
  assert.equal(api.seen[1].headers.authorization, "Bearer ci_live_test");
  assert.equal(api.seen[1].headers["x-card-intel-client"], "cli/0.1.7");
});

test("no key: exit 3 and says how to sign in", async () => {
  const api = await fakeApi(() => [401, { error: "api_key_required", message: "Price tools need a free Card Intel API key." }]);
  const dir = mkdtempSync(join(tmpdir(), "ci-"));
  const r = await run(["me"], { CARD_INTEL_API_URL: api.url, CARD_INTEL_API_KEY: "", CARD_INTEL_CONFIG_DIR: dir });
  api.server.close();
  assert.equal(r.code, 3);
  assert.match(r.err, /card-intel login/);
});

test("--json prints the API body for scripts", async () => {
  const body = { results: [], hint: "No card matched.", understood: {} };
  const api = await fakeApi(() => [200, body]);
  const r = await run(["search", "zzz", "--json"], { CARD_INTEL_API_URL: api.url, CARD_INTEL_CONFIG_DIR: mkdtempSync(join(tmpdir(), "ci-")) });
  api.server.close();
  assert.equal(r.code, 0);
  assert.deepEqual(JSON.parse(r.out), body);
});

test("mcp bridge relays each line, passes the key, stays quiet on 202", async () => {
  const api = await fakeApi((req, body) => {
    const msg = JSON.parse(body);
    if (msg.id === undefined) return [202, null];
    return [200, { jsonrpc: "2.0", id: msg.id, result: { ok: true } }];
  });
  const input = `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`;
  const r = await run(["mcp"], { CARD_INTEL_API_URL: api.url, CARD_INTEL_API_KEY: "ci_live_k", CARD_INTEL_CONFIG_DIR: mkdtempSync(join(tmpdir(), "ci-")) }, input);
  api.server.close();
  const lines = r.out.trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => l.id), [1, 2]);
  assert.equal(api.seen.length, 3);
  assert.equal(api.seen[0].headers.authorization, "Bearer ci_live_k");
  assert.equal(api.seen[0].headers["x-card-intel-client"], "mcp-local/0.1.7");
});

test("mcp bridge without a key uses the no-account try", async () => {
  const api = await fakeApi((req, body) => [200, { jsonrpc: "2.0", id: JSON.parse(body).id, result: { ok: true } }]);
  const input = `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`;
  const r = await run(["mcp"], { CARD_INTEL_API_URL: api.url, CARD_INTEL_CONFIG_DIR: mkdtempSync(join(tmpdir(), "ci-")) }, input);
  api.server.close();
  assert.equal(JSON.parse(r.out.trim()).id, 1);
  assert.equal(api.seen[0].url, "/mcp/try");
  assert.equal(api.seen[0].headers.authorization, undefined);
});

test("mcp bridge answers with a JSON-RPC error when the service is down", async () => {
  const input = `${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list" })}\n`;
  const r = await run(["mcp"], { CARD_INTEL_API_URL: "http://127.0.0.1:9", CARD_INTEL_CONFIG_DIR: mkdtempSync(join(tmpdir(), "ci-")) }, input);
  const line = JSON.parse(r.out.trim());
  assert.equal(line.id, 7);
  assert.equal(line.error.code, -32000);
});

test("evidence fields print as given; absent ones read 'evidence unknown'", () => {
  assert.equal(evidenceText(undefined), "evidence unknown");
  const text = evidenceText({ kind: "sold", as_of: "2026-11-02T00:00:00Z", sources: ["fanatics_collect"], sales_count: 3 });
  assert.match(text, /kind: sold; as_of: 2026-11-02T00:00:00Z; sources: fanatics_collect; sales_count: 3; sales_count_30d: evidence unknown/);
  assert.equal(text.split("evidence unknown").length - 1, 4);
});

test("value sends the list to the website's Price a list route (FR-C2 slice 4)", async () => {
  const api = await fakeApi((req) => {
    if (req.url === "/api/v1/price-list") return [200, { rows: [{ row: 1, input: "charizard, PSA 10, 2", quantity: 2, grade: "PSA 10", version: "base", card: { card_id: "c", name: "Charizard", set: "Base", number: "4" }, recent_price: { amount: "1550.00", currency: "USD" }, sold_at: "2026-11-20T00:00:00Z", venue: "Auction", sales_90d: 4, line_value_cents: "310000", check: null }], rows_priced: 1, rows_allowed: 5, rows_received: 6, cut: true, plan_line: "A free account prices 5 rows per list. Collector prices 500.", total_cents: "310000" }];
    return [500, { error: "unexpected" }];
  });
  const dir = mkdtempSync(join(tmpdir(), "ci-"));
  const file = join(dir, "list.csv");
  writeFileSync(file, "charizard, PSA 10, 2\n");
  const r = await run(["value", file], { CARD_INTEL_API_URL: api.url, CARD_INTEL_API_KEY: "ci_live_test", CARD_INTEL_CONFIG_DIR: dir });
  api.server.close();
  assert.equal(r.code, 0, r.err);
  assert.equal(api.seen.length, 1);
  assert.deepEqual(JSON.parse(api.seen[0].body), { text: "charizard, PSA 10, 2\n" });
  assert.match(r.out, /2× Charizard, Base #4 — \$1550\.00 \(PSA 10, 2026-11-20, Auction\)/);
  assert.match(r.out, /Total: \$3100\.00 for 1 of 1 rows/);
  assert.match(r.out, /Checked the first 5 of 6 rows; 1 had a recent sale\. A free account prices 5 rows per list/);
});

test("value falls back to one card at a time where the list route is off", async () => {
  const api = await fakeApi((req) => {
    if (req.url === "/api/v1/price-list") return [404, { error: "price_list_unavailable", message: "Price a list is not available.", status: 404 }];
    if (req.url.startsWith("/api/v1/cards/search")) return [200, { results: [{ card_id: "0a0b0c0d-aaaa-bbbb-cccc-0d0c0b0a0f0e", match: { exact: true, not_matched: [] } }], understood: {} }];
    return [200, { card: { name: "Charizard" }, sold: { by_grade: [] }, asking: { rows: [] } }];
  });
  const dir = mkdtempSync(join(tmpdir(), "ci-"));
  const file = join(dir, "list.csv");
  writeFileSync(file, "charizard, PSA 10, 2\n");
  const r = await run(["value", file, "--json"], { CARD_INTEL_API_URL: api.url, CARD_INTEL_API_KEY: "ci_live_test", CARD_INTEL_CONFIG_DIR: dir });
  api.server.close();
  assert.equal(r.code, 0, r.err);
  assert.equal(api.seen.length, 3);
  assert.match(api.seen[2].url, /^\/api\/v1\/cards\/0a0b0c0d-aaaa-bbbb-cccc-0d0c0b0a0f0e\/prices/);
});

test("value does not fall back on an error that is not a 404", async () => {
  const api = await fakeApi((req) => {
    if (req.url === "/api/v1/price-list") return [422, { error: "price_list_unavailable", message: "Send text.", status: 404 }];
    return [200, {}];
  });
  const dir = mkdtempSync(join(tmpdir(), "ci-"));
  const file = join(dir, "list.csv");
  writeFileSync(file, "charizard, PSA 10, 2\n");
  const r = await run(["value", file], { CARD_INTEL_API_URL: api.url, CARD_INTEL_API_KEY: "ci_live_test", CARD_INTEL_CONFIG_DIR: dir });
  api.server.close();
  assert.equal(r.code, 1);
  assert.equal(api.seen.length, 1);
});

test("price, history and comps say when the card is a guess or one of several, also with --json", async (t) => {
  let exact = false;
  const card = { card_id: "0a0b0c0d-aaaa-bbbb-cccc-0d0c0b0a0f0e", name: "Narset", number: "61s", set: "War of the Spark" };
  const twin = { ...card, card_id: "1a0b0c0d-aaaa-bbbb-cccc-0d0c0b0a0f0e", number: "61s★" };
  const api = await fakeApi((req) => {
    if (req.url.startsWith("/api/v1/cards/search")) {
      const match = { exact, not_matched: exact ? [] : ["61s★"] };
      return [200, { results: [{ ...card, match }, { ...twin, match }] }];
    }
    return [200, { card, sold: { by_grade: [] }, asking: { rows: [] } }];
  });
  t.after(() => api.server.close());
  const env = { CARD_INTEL_API_URL: api.url, CARD_INTEL_CONFIG_DIR: mkdtempSync(join(tmpdir(), "ci-")) };
  for (const command of ["price", "history", "comps"]) {
    exact = false;
    const guess = await run([command, "narset 61s★", "--json"], env);
    assert.equal(guess.code, 0, guess.err);
    assert.match(guess.err, /Closest match \(not matched: 61s★\)/);
    assert.equal(JSON.parse(guess.out).card.number, "61s");
    exact = true;
    const several = await run([command, "narset", "--json"], env);
    assert.match(several.err, /Other cards match these words too: .*61s★.*1a0b0c0d/);
    const byId = await run([command, card.card_id, "--json"], env);
    assert.equal(byId.err, "");
  }
});

test("price, comps and history say a sale that is kept out once, and never deny it", async (t) => {
  const text = "1 sale of this card in the last 90 days is not shown: its label is CGC Pristine 10, which we keep out of the plain 10 price. It is not in any price here.";
  const card = { card_id: "0a0b0c0d-aaaa-bbbb-cccc-0d0c0b0a0f0e", name: "Charmander", number: "97", set: "Expedition", url: "https://card-intel.com/x" };
  const usd = (amount) => ({ amount, currency: "USD" });
  const row = { grade: "CGC 10", printing: "base", sales: 1, median: usd("100.00"), low: usd("100.00"), high: usd("100.00"), last_sale: { date: "2026-12-01", price: usd("100.00") }, sources: ["Auction"] };
  let shown = true;
  let not_shown = { count: 1, label_apart: 1, text };
  const api = await fakeApi((req) => {
    const hidden = not_shown ? { not_shown } : {};
    const none = not_shown ? `No sale we can price in the last 90 days. ${text}` : "No admitted sales in the last 90 days.";
    const base = { window_days: 90, evidence_through: "2026-12-05", ...hidden };
    if (req.url.includes("/history")) return [200, { card, history: { ...base, grade: "CGC 10", currency: "USD", weeks: shown ? [{ week_start: "2026-11-30", median: usd("100.00"), sales: 1 }] : [] } }];
    if (req.url.includes("/sales")) return [200, { card, sold: { ...base, total_sales: shown ? 1 : 0, sales: shown ? [{ date: "2026-12-01", price: usd("100.00"), grade: "CGC 10", printing: "base", source: "Auction" }] : [], more: 0 } }];
    return [200, { card, sold: { ...base, by_grade: shown ? [row] : [], note: shown ? "Each line is one grade." : none }, asking: { rows: [] } }];
  });
  t.after(() => api.server.close());
  const env = { CARD_INTEL_API_URL: api.url, CARD_INTEL_CONFIG_DIR: mkdtempSync(join(tmpdir(), "ci-")) };
  for (const command of ["price", "comps", "history"]) {
    for (shown of [true, false]) {
      not_shown = { count: 1, label_apart: 1, text };
      const said = await run([command, card.card_id], env);
      assert.equal(said.code, 0, said.err);
      assert.equal(said.out.split(text).length - 1, 1, `${command} shown=${shown}: ${said.out}`);
      assert.doesNotMatch(said.out, /No admitted sales/);
      not_shown = null;
      assert.doesNotMatch((await run([command, card.card_id], env)).out, /not shown|we can price/);
    }
  }
});

test("help names no plan number: the allowance follows the server", async () => {
  const r = await run(["help"], {});
  assert.equal(r.code, 0);
  assert.match(r.out, /developer page/);
  assert.doesNotMatch(r.out, /\d[\d,]*\s+(different\s+)?cards?\s+(a|per)\s+day/i);
  assert.doesNotMatch(r.out, /\d+\s+hours?\s+delayed/i);
});
