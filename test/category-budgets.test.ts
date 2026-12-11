import { env } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { beforeEach, expect, it } from "vitest";
import type { Env } from "../src/env";
import mcp from "../src/mcp";
import { accessToken, getJson, loadFixture } from "./helpers";

const put = (path: string, body: object) => getJson(path, { method: "PUT", body: JSON.stringify(body) });
const range = "/transactions/category-totals?from=2026-09-14&to=2026-09-30";
const budgets = "/transactions/category-budgets";
const merchants = "/transactions/merchants";
const recipients = "/transactions/zelle-recipients";

beforeEach(async () => {
  await loadFixture();
  await env.DB.batch(["merchant_categories", "category_budgets", "zelle_recipient_categories", "custom_categories"].map(table => env.DB.prepare(`DELETE FROM ${table}`)));
});

it("applies saved merchant categories to the whole date range, including refunds, without counting pending rows", async () => {
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO transactions (owner, account_id, plaid_txn_id, amount_cents, currency, date, name, merchant_name, category)
      VALUES ('me', 10, 'refund', -412, 'USD', '2026-09-21', 'Refund', 'whole foods market', 'GENERAL_MERCHANDISE'),
             ('me', 10, 'foreign', 1000, 'EUR', '2026-09-21', 'Foreign', 'Whole Foods Market', 'GENERAL_MERCHANDISE'),
             ('me', 10, 'other-month', 1000, 'USD', '2026-10-01', 'Shopping', 'Whole Foods Market', 'GENERAL_MERCHANDISE')`),
  ]);
  expect((await put(merchants, { merchant: "Whole Foods Market", category: "Groceries" })).status).toBe(200);
  expect((await getJson(`${merchants}?q=whole`)).body).toEqual([{ merchant: "WHOLE FOODS MARKET", name: "Whole Foods Market", category: "Groceries" }]);
  for (const [group, period] of [["day", "2026-09-20"], ["week", "2026-09-14"], ["month", "2026-09-01"], ["range", "2026-09-14"]]) {
    const { status, body } = await getJson(`${range}&group=${group}&owner=me`);
    expect(status).toBe(200);
    expect(body.totals).toEqual([{ category: "Groceries", cents: 8000 }]);
    expect(body.rows).toContainEqual({ category: "Groceries", period, cents: group === "day" || group === "week" ? 8412 : 8000 });
  }
  expect((await put(merchants, { merchant: "whole foods market", category: null })).status).toBe(200);
  expect((await getJson(range)).body.totals).toContainEqual({ category: "Food & drink", cents: 8412 });
  expect((await getJson("/transactions/category-totals?from=2026-02-30&to=2026-03-02")).status).toBe(422);
});

it("carries a budget forward, starts changes in the specified month, and reports overages", async () => {
  expect((await put(merchants, { merchant: "Whole Foods Market", category: "Groceries" })).status).toBe(200);
  expect((await put(budgets, { category: "Groceries", month: "2026-08", budget_cents: 7000 })).status).toBe(200);
  expect((await put(budgets, { category: "groceries", month: "2026-10", budget_cents: 10000 })).status).toBe(200);
  expect((await getJson(`${budgets}?month=2026-09&category=GROCERIES`)).body.categories).toEqual([
    { category: "Groceries", spent_cents: 8412, budget_cents: 7000, effective_month: "2026-08", remaining_cents: -1412, over_budget: true },
  ]);
  expect((await getJson(`${budgets}?month=2026-10&category=Groceries`)).body.categories[0]).toMatchObject({
    budget_cents: 10000, remaining_cents: 10000, over_budget: false,
  });
  await put(budgets, { category: "Groceries", month: "2026-11", budget_cents: null });
  expect((await getJson(`${budgets}?month=2026-11&category=Groceries`)).body.categories[0]).toMatchObject({ budget_cents: null, over_budget: null });
});

it("filters the dashboard by effective category and drills into the transactions behind a total", async () => {
  await env.DB.prepare(`INSERT INTO transactions (owner, account_id, plaid_txn_id, amount_cents, currency, date, name, merchant_name, category, pending)
    VALUES ('me', 10, 'refund-feed', -412, 'USD', '2026-09-21', 'Refund', 'Whole Foods Market', 'GENERAL_MERCHANDISE', 0),
           ('me', 10, 'foreign-feed', 1000, 'EUR', '2026-09-21', 'Foreign', 'Whole Foods Market', 'FOOD_AND_DRINK', 0),
           ('me', 10, 'pending-feed', 1000, 'USD', '2026-09-21', 'Pending', 'Whole Foods Market', 'FOOD_AND_DRINK', 1)`).run();
  await put(merchants, { merchant: "Whole Foods Market", category: "Épicerie" });
  expect((await getJson("/transactions/categories")).body).toContain("Épicerie");
  const query = new URLSearchParams({ effective_category: "épicerie", tag: "groceries", account_id: "10", limit: "1" });
  const { body: feed } = await getJson(`/transactions?${query}`);
  expect(feed).toMatchObject([{ id: 100, category: "FOOD_AND_DRINK", effective_category: "Épicerie", merchant_category: "Épicerie" }]);
  expect((await getJson("/transactions?effective_category=Food%20%26%20drink")).body).toEqual([]);

  const drill = new URLSearchParams({ category: "épicerie", from: "2026-09-20", to: "2026-09-21", owner: "me" });
  expect((await getJson(`/transactions/category-transactions?${drill}`)).body).toMatchObject({
    count: 2, total_cents: 8000, more: false, transactions: [{ amount_cents: -412 }, { id: 100, account_name: "Sapphire" }],
  });
  drill.set("to", "2026-09-20");
  expect((await getJson(`/transactions/category-transactions?${drill}`)).body).toMatchObject({ count: 1, total_cents: 8412 });

  await put(merchants, { merchant: "Whole Foods Market", category: null });
  expect((await getJson("/transactions/categories")).body).toContain("Épicerie");
  expect((await getJson(`/transactions?${query}`)).body).toEqual([]);
});

it("uses distinct Zelle recipients across payment descriptions, totals, and budgets", async () => {
  await env.DB.prepare(`INSERT INTO transactions (owner, account_id, plaid_txn_id, amount_cents, currency, date, name, merchant_name, category, pending)
    VALUES ('me', 11, 'z1', 3500, 'USD', '2026-09-18', 'Zelle payment to Riley Fox Conf# 9802M', 'Zelle', 'TRANSFER_OUT', 0),
           ('me', 11, 'z2', 4200, 'USD', '2026-09-19', 'Zelle® to Riley  Fox on 09/19 REF #9875', NULL, 'TRANSFER_OUT', 0),
           ('me', 11, 'z3', 2000, 'USD', '2026-09-19', 'ZELLE PMT TO: Morgan Lee 8479120912', 'Zelle', 'TRANSFER_OUT', 0),
           ('me', 11, 'z4', 100, 'USD', '2026-09-20', 'Zelle payment', 'Zelle', 'TRANSFER_OUT', 0),
           ('me', 11, 'z5', -600, 'USD', '2026-09-20', 'Zelle from Riley Fox', NULL, 'TRANSFER_IN', 0),
           ('me', 11, 'z6', 5400, 'USD', '2026-09-20', 'Zelle transfer to Riley Fox', 'Zelle', 'TRANSFER_OUT', 1),
           ('me', 11, 'z7', 300, 'USD', '2026-09-20', 'Shop purchase', 'Riley Fox', 'GENERAL_MERCHANDISE', 0),
           ('me', 11, 'z8', 900, 'USD', '2026-09-20', 'Payment', 'Zelle sent to Morgan Lee', 'TRANSFER_OUT', 0)`).run();

  expect((await getJson(recipients)).body).toEqual([
    { recipient: "MORGAN LEE", name: "Morgan Lee", category: null }, { recipient: "RILEY FOX", name: "Riley Fox", category: null },
  ]);
  await put(merchants, { merchant: "Zelle", category: "Other transfers" });
  await put(merchants, { merchant: "Riley Fox", category: "Retail" });
  expect((await put(recipients, { recipient: "riley  fox", category: "Childcare" })).status).toBe(200);
  expect((await put(recipients, { recipient: "Morgan Lee", category: "Rent" })).status).toBe(200);
  expect((await getJson(`${recipients}?q=riley`)).body).toEqual([{ recipient: "RILEY FOX", name: "Riley Fox", category: "Childcare" }]);

  const totals = () => getJson(`${range}&owner=me`);
  expect((await totals()).body.totals).toEqual(expect.arrayContaining([
    { category: "Childcare", cents: 7700 }, { category: "Rent", cents: 2900 },
    { category: "Retail", cents: 300 }, { category: "Other transfers", cents: 100 },
  ]));
  expect((await getJson("/transactions?effective_category=Childcare&limit=1")).body).toMatchObject([
    { zelle_recipient: "Riley Fox", effective_category: "Childcare", recipient_category: "Childcare" },
  ]);
  await put(budgets, { category: "Childcare", month: "2026-09", budget_cents: 7000 });
  expect((await getJson(`${budgets}?month=2026-09&category=Childcare`)).body.categories[0]).toMatchObject({ spent_cents: 7700, over_budget: true });
  await put(recipients, { recipient: "RILEY FOX", category: null });
  expect((await totals()).body.totals).not.toContainEqual({ category: "Childcare", cents: 7700 });
});

it("reads the latest balance strictly before each boundary and keeps current and unknown balances distinct", async () => {
  await env.DB.prepare(`INSERT INTO balance_snapshots (account_id, date, current_cents, available_cents) VALUES
    (10, '2026-08-30', 100, NULL), (10, '2026-08-31', NULL, 900), (10, '2026-09-01', 400, NULL),
    (10, '2026-09-30', 0, NULL), (10, '2026-10-01', 600, NULL)`).run();
  const result = await getJson("/accounts?view=all&manual=1&members=0&owner=me&balance_month=2026-09");
  expect(result.status).toBe(200);
  expect(result.body.find((a: { id: number }) => a.id === 10)).toMatchObject({
    balance_opening: { date: "2026-08-30", balance: 1 }, balance_closing: { date: "2026-09-30", balance: 0 }, balance_current: 1284.55,
  });
  expect(result.body.find((a: { id: number }) => a.id === 11)).toMatchObject({ balance_opening: null, balance_closing: null });
  const current = new Date().toISOString().slice(0, 7);
  const live = await getJson(`/accounts?members=0&balance_month=${current}`);
  expect(live.body.find((a: { id: number }) => a.id === 10).balance_closing).toBeNull();
});

async function requestMcp(method: string, params?: object, token?: string) {
  const headers = new Headers({ accept: "application/json, text/event-stream", "content-type": "application/json" });
  if (token) headers.set("cf-access-jwt-assertion", token);
  const ctx = createExecutionContext();
  const response = await mcp.fetch(new Request("https://mcp.example.com/mcp", {
    method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  }), env as unknown as Env, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

it("requires the MCP Access audience and exposes budget queries and writes over Streamable HTTP", async () => {
  expect((await requestMcp("tools/list")).status).toBe(403);
  expect((await requestMcp("tools/list", {}, await accessToken(undefined, { aud: "another-app" }))).status).toBe(403);
  const token = await accessToken();
  const init = await requestMcp("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } }, token);
  expect(init.status).toBe(200);
  const tools = await (await requestMcp("tools/list", {}, token)).json<any>();
  expect(tools.result.tools).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: "category_totals", annotations: expect.objectContaining({ readOnlyHint: true }) }),
    expect.objectContaining({ name: "set_category_budget", annotations: expect.objectContaining({ readOnlyHint: false }) }),
  ]));
  const tool = async (name: string, args: object) => {
    const response = await requestMcp("tools/call", { name, arguments: args }, token);
    expect(response.status).toBe(200);
    const { result } = await response.json<any>();
    expect(result.isError).toBeUndefined();
    return JSON.parse(result.content[0].text);
  };
  expect(await tool("set_category_budget", { category: "Food & drink", month: "2026-09", budget_cents: 8000 })).toMatchObject({ budget_cents: 8000 });
  expect((await tool("category_budgets", { category: "Food & drink", month: "2026-09" })).categories[0]).toMatchObject({ over_budget: true });
  await env.DB.prepare(`INSERT INTO transactions (owner, account_id, plaid_txn_id, amount_cents, currency, date, name, category)
    VALUES ('me', 11, 'mcp-zelle', 2300, 'USD', '2026-09-18', 'Zelle to Jordan', 'TRANSFER_OUT')`).run();
  expect(await tool("find_zelle_recipients", { q: "jordan" })).toEqual([{ recipient: "JORDAN", name: "Jordan", category: null }]);
  expect(await tool("set_zelle_recipient_category", { recipient: "JORDAN", category: "Pet care" })).toEqual({ category: "Pet care" });
  expect((await tool("category_totals", { from: "2026-09-18", to: "2026-09-18" })).totals).toContainEqual({ category: "Pet care", cents: 2300 });
});
