import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { checkAccess } from "./access";
import { loadConfig } from "./config";
import type { Env } from "./env";
import { HttpError, json, jsonBody } from "./http";
import { COUNT_ABOVE_ROWS, budgetRefusal, countingDb, rateLimited, recordReads } from "./limits";
import * as categories from "./routes/categories";
import * as data from "./routes/data";
import * as manual from "./routes/manual";

const day = z.iso.date();
const month = z.string().regex(/^(?!0000)\d{4}-(0[1-9]|1[0-2])$/).describe("Month as YYYY-MM");
const owner = z.string().max(80).optional().describe("Minty person key. Omit for the household.");
const categoryName = z.string().trim().min(1).max(64);
const cents = z.number().int();
const read = { readOnlyHint: true, openWorldHint: false };
const write = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };
const toolUrl = (path: string, params: Record<string, string | number | undefined>) => {
  const url = new URL(path, "https://minty.internal");
  for (const [key, value] of Object.entries(params)) if (value !== undefined) url.searchParams.set(key, String(value));
  return url;
};
const body = (data: object) => new Request("https://minty.internal", {
  method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(data),
});

type Reading = { balance: number; date: string } | null;
type Account = { id: number; owner: string; name: string; type: string; currency: string | null; bank: string | null;
  is_manual: number; left_out: number; in_net_worth: number; balance_current: number | null;
  balance_as_of: string | null; updated_at: string; balance_opening: Reading; balance_closing: Reading };

function netWorth(accounts: Account[], value: (a: Account) => number | null) {
  let total = 0, known = 0, missing_accounts = 0;
  for (const a of accounts) {
    if (!a.in_net_worth || a.left_out) continue;
    const balance = value(a);
    if (balance === null) { missing_accounts++; continue; }
    known++;
    total += Math.round(balance * 100) * (a.type === "credit" || a.type === "loan" ? -1 : 1);
  }
  return { cents: known ? total : null, missing_accounts };
}

function makeServer(env: Env) {
  const config = loadConfig(env);
  const server = new McpServer({ name: "Minty", version: "1.0.0" });

  async function run<T>(operation: () => Promise<Response>, project?: (result: T) => unknown, heavy = false) {
    try {
      if (heavy) {
        const refusal = await budgetRefusal(env);
        if (refusal) throw new HttpError(429, refusal);
      }
      const response = await operation();
      const result = await response.json<T>();
      return { content: [{ type: "text" as const, text: JSON.stringify(project ? project(result) : result) }] };
    } catch (error) {
      if (!(error instanceof HttpError)) console.error("Minty MCP operation failed");
      return { isError: true, content: [{ type: "text" as const, text: error instanceof HttpError ? error.detail : "Minty could not complete the operation." }] };
    }
  }

  server.registerTool("account_balances", {
    description: "Read current, month-opening, and historical month-closing balances and USD net worth. Totals disclose missing accounts.",
    inputSchema: { month: month.optional(), owner }, annotations: read,
  }, ({ month, owner }) => {
    const current = new Date().toISOString().slice(0, 7);
    const selected = month ?? current;
    const url = toolUrl("/accounts", { view: "all", manual: 1, members: 0, balance_month: selected, owner });
    return run(() => data.accounts(env, url), (accounts: Account[]) => ({
      month: selected,
      net_worth_usd: { current: netWorth(accounts, a => a.balance_current), opening: netWorth(accounts, a => a.balance_opening?.balance ?? null),
        closing: selected === current ? null : netWorth(accounts, a => a.balance_closing?.balance ?? null) },
      accounts: accounts.map(a => ({ id: a.id, owner: a.owner, name: a.name, type: a.type, bank: a.bank,
        currency: a.currency ?? "USD", manual: Boolean(a.is_manual), included_in_net_worth: Boolean(a.in_net_worth && !a.left_out),
        current: a.balance_current, current_date: a.is_manual ? a.balance_as_of : a.updated_at.slice(0, 10),
        opening: a.balance_opening, closing: a.balance_closing })),
    }), true);
  });

  server.registerTool("category_totals", {
    description: "Sum posted spending after refunds in USD by category over an inclusive date range. Group by day, Monday-based week, month, or the whole range. Amounts are in cents.",
    inputSchema: { from: day, to: day, group: z.enum(["range", "day", "week", "month"]).optional(), owner }, annotations: read,
  }, params => run(() => categories.categoryTotals(env, config, toolUrl("/transactions/category-totals", params)), undefined, true));

  server.registerTool("category_budgets", {
    description: "Check household USD budget, posted spending, amount remaining, and whether spending is over budget in a month. Omit category to list all categories. Amounts are in cents.",
    inputSchema: { month: month.optional(), category: categoryName.optional() }, annotations: read,
  }, params => run(() => categories.categoryBudgets(env, toolUrl("/transactions/category-budgets", params)), undefined, true));

  server.registerTool("find_merchants", {
    description: "Find merchants by name and return the saved category and merchant key for each match.",
    inputSchema: { q: z.string().min(1).max(200) }, annotations: read,
  }, params => run(() => categories.merchants(env, toolUrl("/transactions/merchants", params)), undefined, true));

  server.registerTool("find_zelle_recipients", {
    description: "Find named recipients of outgoing Zelle payments and their saved categories. Omit q to list recipients.",
    inputSchema: { q: z.string().max(200).optional() }, annotations: read,
  }, params => run(() => categories.zelleRecipients(env, toolUrl("/transactions/zelle-recipients", params)), undefined, true));

  server.registerTool("search_transactions", {
    description: "Find dashboard transactions and their Minty IDs for reviewing or editing tags. Amounts are in the transaction currency, with positive amounts for money out.",
    inputSchema: { q: z.string().max(48).optional(), owner, start: day.optional(), end: day.optional(),
      account_id: z.number().int().positive().optional(), limit: z.number().int().min(1).max(50).default(20),
      before: z.string().regex(/^\d{4}-\d{2}-\d{2}:\d+$/).optional() }, annotations: read,
  }, params => run(() => data.transactions(env, toolUrl("/transactions", params)),
    (rows: { id: number; owner: string; account_id: number; date: string; amount: number; currency: string | null;
      name: string; merchant_name: string | null; tags: string[]; pending: boolean }[]) => rows.map(t => ({
      id: t.id, owner: t.owner, account_id: t.account_id, date: t.date, amount: t.amount, currency: t.currency,
      merchant: t.merchant_name || t.name, tags: t.tags, pending: t.pending,
    })), true));

  server.registerTool("set_merchant_category", {
    description: "Change the category used in spending and budget reports for this merchant's past and future transactions. Use null to restore the default. Confirm the merchant and category with the user before calling.",
    inputSchema: { merchant: z.string().min(1).max(500), category: categoryName.nullable() }, annotations: write,
  }, params => run(() => categories.setMerchantCategory(env, body(params))));

  server.registerTool("set_zelle_recipient_category", {
    description: "Change the spending and budget category for outgoing Zelle payments to a named recipient. Use null to restore the default. Confirm the recipient and category before calling.",
    inputSchema: { recipient: z.string().min(1).max(500), category: categoryName.nullable() }, annotations: write,
  }, params => run(() => categories.setZelleCategory(env, body(params))));

  server.registerTool("set_category_budget", {
    description: "Set a recurring monthly household budget in USD cents from the specified month. A later entry supersedes it. Use null to end the budget from that month. Confirm the category, amount, and month before calling.",
    inputSchema: { category: categoryName, month, budget_cents: cents.nonnegative().nullable() }, annotations: write,
  }, params => run(() => categories.setCategoryBudget(env, body(params))));

  server.registerTool("update_transaction_tags", {
    description: "Add or remove tags on the listed Minty transaction IDs. Confirm the transaction IDs and tag changes with the user before calling.",
    inputSchema: { ids: z.array(z.number().int().positive()).min(1).max(500),
      add: z.array(z.string().min(1).max(64)).max(50).optional(), remove: z.array(z.string().min(1).max(64)).max(50).optional() }, annotations: write,
  }, params => run(() => data.bulkTags(env, body(params))));

  server.registerTool("update_manual_balance", {
    description: "Set a manual account's balance in its own currency, in whole cents, as of the specified date. Confirm the account, amount, and date before calling.",
    inputSchema: { account_id: z.number().int().positive(), balance_cents: cents, balance_as_of: day }, annotations: write,
  }, ({ account_id, ...params }) => run(() => manual.update(env, config, body(params), account_id)));

  return server;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== "/mcp") return json({ detail: "not found" }, 404);
    const origin = request.headers.get("origin");
    if ((origin && origin !== url.origin) || request.headers.get("sec-fetch-site") === "cross-site") {
      return json({ detail: "cross-site request refused" }, 403);
    }
    const auth = await checkAccess(request, { ...env, MINTY_DEV_NO_AUTH: undefined });
    if (!auth.ok) return json({ detail: auth.detail }, 403);
    if (await rateLimited(env, auth.email, request.method, url)) return json({ detail: "Too many requests" }, 429);

    const counted = countingDb(env.DB);
    try {
      const parsedBody = request.method === "POST" ? await jsonBody(request) : undefined;
      const server = makeServer({ ...env, DB: counted.db });
      const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
      await server.connect(transport);
      return await transport.handleRequest(request, { parsedBody });
    } catch (error) {
      if (error instanceof HttpError) return json({ detail: error.detail }, error.status);
      if (error instanceof SyntaxError) return json({ detail: "invalid JSON" }, 400);
      console.error("Minty MCP request failed");
      return json({ detail: "internal error" }, 500);
    } finally {
      if (counted.rows() > COUNT_ABOVE_ROWS) {
        ctx.waitUntil(recordReads(env.DB, counted.rows()).catch(() => console.error("Minty MCP read counting failed")));
      }
    }
  },
};
