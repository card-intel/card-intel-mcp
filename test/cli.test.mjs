// Run: node --test test/   (no network: a local fake API answers)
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
    if (req.url.startsWith("/api/v1/cards/search")) return [200, { results: [{ card_id: "11111111-1111-1111-1111-111111111111", match: { exact: true, not_matched: [] } }], understood: {} }];
    return [402, { error: "free_daily_limit", message: "The free plan's 10 cards for today are used. Start it: https://app.card-intel.com/upgrade?plan=collector&src=api&acct=abc", upgrade_url: "https://app.card-intel.com/upgrade?plan=collector&src=api&acct=abc" }];
  });
  const dir = mkdtempSync(join(tmpdir(), "ci-"));
  const r = await run(["price", "charizard"], { CARD_INTEL_API_URL: api.url, CARD_INTEL_API_KEY: "ci_live_test", CARD_INTEL_CONFIG_DIR: dir });
  api.server.close();
  assert.equal(r.code, 4);
  assert.match(r.err, /upgrade\?plan=collector/);
  assert.equal(api.seen[1].headers.authorization, "Bearer ci_live_test");
  assert.equal(api.seen[1].headers["x-card-intel-client"], "cli/0.1.3");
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
  assert.equal(api.seen[0].headers["x-card-intel-client"], "mcp-local/0.1.3");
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
