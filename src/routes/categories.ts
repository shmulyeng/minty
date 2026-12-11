import { accountMaps, USD_CATEGORY_ROWS } from "../audit/totals";
import { ACCOUNT_NAME } from "../accounts";
import { assignedCategoryNames, categoryFilterValues, categoryJoins, categoryLabel, DEFAULT_CATEGORY_NAMES, merchantName } from "../category-labels";
import type { Config } from "../config";
import type { Env } from "../env";
import { HttpError, json, jsonBody, unprocessable } from "../http";
import { zelleRecipient } from "../zelle";

type Assignment = "merchant" | "recipient";
const categoryTable = (kind: Assignment) => kind === "merchant" ? "merchant_categories" : "zelle_recipient_categories";

async function assignments(env: Env, url: URL, kind: Assignment): Promise<Response> {
  const query = (url.searchParams.get("q") ?? "").trim();
  if (query.length > 200) throw unprocessable(`${kind} search must be at most 200 characters`);
  const name = kind === "merchant" ? merchantName("t") :
    zelleRecipient("t.name", "t.merchant_name", "t.amount_cents");
  const filter = kind === "recipient" ? `WHERE t.amount_cents > 0
    AND (instr(upper(t.name), 'ZELLE') > 0 OR instr(upper(t.merchant_name), 'ZELLE') > 0)` : "";
  const { results } = await env.DB.prepare(`WITH names AS ${kind === "recipient" ? "MATERIALIZED " : ""}(
    SELECT ${name} AS label FROM transactions t ${filter}
  ), matches AS (
    SELECT upper(label) AS ${kind}, min(label) AS name FROM names
    WHERE label <> '' AND instr(upper(label), upper(?)) > 0
    GROUP BY upper(label) ORDER BY ${kind} LIMIT 50
  )
  SELECT m.${kind}, m.name, c.category FROM matches m LEFT JOIN ${categoryTable(kind)} c USING (${kind})
  ORDER BY m.${kind}`).bind(query).all();
  return json(results);
}

async function setAssignment(env: Env, request: Request, kind: Assignment): Promise<Response> {
  let body: unknown;
  try { body = await jsonBody(request); }
  catch (error) { if (error instanceof HttpError) throw error; }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw unprocessable("body must be a JSON object");
  const { [kind]: name, category } = body as Record<string, unknown>;
  if (typeof name !== "string" || !name.trim() || name.length > 500) throw unprocessable(`give a ${kind} name of up to 500 characters`);
  if (category !== null && (typeof category !== "string" || !category.trim() || category.length > 64)) {
    throw unprocessable("give a category of up to 64 characters, or null to restore the default");
  }
  const key = kind === "recipient" ? name.trim().replace(/\s+/g, " ") : name.trim();
  const table = categoryTable(kind);
  if (category === null) {
    await env.DB.prepare(`DELETE FROM ${table} WHERE ${kind} = upper(?)`).bind(key).run();
  } else {
    const label = category.trim();
    await env.DB.batch([
      env.DB.prepare("INSERT OR IGNORE INTO custom_categories (category_key, category) VALUES (?, ?)").bind(label.toLowerCase(), label),
      env.DB.prepare(`INSERT INTO ${table} (${kind}, category) VALUES (upper(?), ?)
        ON CONFLICT (${kind}) DO UPDATE SET category = excluded.category`).bind(key, label),
    ]);
  }
  return json({ category: category?.trim() ?? null });
}

export const merchants = (env: Env, url: URL) => assignments(env, url, "merchant");
export const zelleRecipients = (env: Env, url: URL) => assignments(env, url, "recipient");
export const setMerchantCategory = (env: Env, request: Request) => setAssignment(env, request, "merchant");
export const setZelleCategory = (env: Env, request: Request) => setAssignment(env, request, "recipient");

export async function categoryOptions(env: Env): Promise<Response> {
  const [assigned, saved] = await Promise.all([assignedCategoryNames(env), env.DB.prepare(`SELECT category FROM custom_categories
    UNION SELECT category FROM category_budgets`).all<{ category: string }>()]);
  const options = [...Object.values(DEFAULT_CATEGORY_NAMES), ...saved.results.map(r => r.category), ...assigned];
  return json([...new Map(options.map(name => [name.toLowerCase(), name])).values()]);
}

const PERIODS = {
  range: "?6",
  day: "s.date",
  week: "date(s.date, '-6 days', 'weekday 1')",
  month: "date(s.date, 'start of month')",
} as const;
const realDate = (date: string) => /^\d{4}-\d{2}-\d{2}$/.test(date) &&
  Number.isFinite(Date.parse(date)) && new Date(date).toISOString().slice(0, 10) === date;

const SPENDING = `WITH spending AS (${USD_CATEGORY_ROWS}), categorized AS (
  SELECT s.id, s.owner, s.date, s.amount_cents, ${categoryLabel("s.category")} AS category,
    CASE WHEN s.zelle_recipient IS NOT NULL THEN 'Zelle to ' || s.zelle_recipient ELSE s.label END AS name
  FROM spending s ${categoryJoins("trim(s.merchant)", "s.zelle_recipient")}
  WHERE s.bucket = 'spend'
)`;

type Group = keyof typeof PERIODS;
async function spending(env: Env, from: string, to: string, group: Group, owner: string | null = null) {
  const { results } = await env.DB.prepare(`${SPENDING}
    SELECT ${PERIODS[group]} AS period, s.category, sum(s.amount_cents) AS cents
    FROM categorized s ${owner ? " WHERE s.owner = ?8" : ""}
    GROUP BY 1, 2 ORDER BY 1 DESC, cents DESC, 2`)
    .bind(from, ...await accountMaps(env), from, to, ...(owner ? [owner] : []))
    .all<{ period: string; category: string; cents: number }>();
  return results;
}

function aggregate(rows: { period: string; category: string; cents: number }[]) {
  const totals = new Map<string, (typeof rows)[number]>();
  for (const row of rows) {
    const key = `${row.period}/${row.category.toLowerCase()}`;
    const previous = totals.get(key);
    if (previous) previous.cents += row.cents;
    else totals.set(key, { ...row });
  }
  return [...totals.values()];
}

function reportRange(config: Config, { searchParams }: URL) {
  const from = searchParams.get("from") ?? "", to = searchParams.get("to") ?? "";
  if (!realDate(from) || !realDate(to) || from > to) throw unprocessable("give valid from and to dates (YYYY-MM-DD), in order");
  if (Date.parse(to) - Date.parse(from) > 800 * 864e5) throw unprocessable("choose a date range of at most 800 days");
  const owner = searchParams.get("owner");
  if (owner !== null && !config.users.has(owner)) throw unprocessable("unknown owner");
  return { from, to, owner };
}

export async function categoryTotals(env: Env, config: Config, url: URL): Promise<Response> {
  const { from, to, owner } = reportRange(config, url);
  const group = url.searchParams.get("group") ?? "range";
  if (!Object.hasOwn(PERIODS, group)) throw unprocessable("group must be range, day, week, or month");
  const rows = aggregate(await spending(env, from, to, group as Group, owner));
  const totals = aggregate(rows.map(row => ({ ...row, period: from }))).map(({ category, cents }) => ({ category, cents }));
  return json({ from, to, group, currency: "USD", rows, totals });
}

export async function categoryTransactions(env: Env, config: Config, url: URL): Promise<Response> {
  const { from, to, owner } = reportRange(config, url);
  const category = url.searchParams.get("category")?.trim();
  if (!category || category.length > 64) throw unprocessable("give a category name of at most 64 characters");
  const [maps, labels] = await Promise.all([accountMaps(env), categoryFilterValues(env, [category])]);
  const limit = 500;
  const { results } = await env.DB.prepare(`${SPENDING}, matched AS (
    SELECT s.*, count(*) OVER () AS count, sum(s.amount_cents) OVER () AS total_cents FROM categorized s
    WHERE s.category COLLATE NOCASE IN (SELECT value FROM json_each(?8))${owner ? " AND s.owner = ?9" : ""}
    ORDER BY s.date DESC, s.id DESC LIMIT ${limit}
  )
  SELECT m.*, ${ACCOUNT_NAME("accounts")} AS account_name, accounts.mask AS account_mask, i.institution_name
  FROM matched m JOIN transactions t ON t.id = m.id JOIN accounts ON accounts.id = t.account_id
  LEFT JOIN items i ON i.id = accounts.item_id ORDER BY m.date DESC, m.id DESC`)
    .bind(from, ...maps, from, to, labels, ...(owner ? [owner] : [])).all<{ count: number; total_cents: number }>();
  const { count = 0, total_cents = 0 } = results[0] ?? {};
  return json({ count, total_cents, more: count > limit, transactions: results.map(({ count, total_cents, ...row }) => row) });
}

const monthPattern = /^(?!0000)\d{4}-(0[1-9]|1[0-2])$/;

export async function categoryBudgets(env: Env, url: URL): Promise<Response> {
  const today = new Date().toISOString().slice(0, 10);
  const month = url.searchParams.get("month") ?? today.slice(0, 7);
  if (!monthPattern.test(month)) throw unprocessable("month must be YYYY-MM");
  const from = `${month}-01`;
  const end = new Date(`${from}T00:00:00Z`);
  end.setUTCMonth(end.getUTCMonth() + 1, 0);
  const to = end.toISOString().slice(0, 10);
  const filter = url.searchParams.get("category")?.trim().toLowerCase();
  const [budgets, rows] = await Promise.all([
    env.DB.prepare(`SELECT b.category, b.month, b.budget_cents FROM category_budgets b
      WHERE b.month = (SELECT max(x.month) FROM category_budgets x WHERE x.category_key = b.category_key AND x.month <= ?)
      ORDER BY b.category_key`).bind(month).all<{ category: string; month: string; budget_cents: number | null }>(),
    from <= today ? spending(env, from, to < today ? to : today, "range") : [],
  ]);
  const byCategory = new Map(aggregate(rows).map(r => [r.category.toLowerCase(), { category: r.category, spent_cents: r.cents }]));
  for (const b of budgets.results) {
    const key = b.category.toLowerCase();
    if (b.budget_cents !== null && !byCategory.has(key)) byCategory.set(key, { category: b.category, spent_cents: 0 });
  }
  if (filter && !byCategory.has(filter)) byCategory.set(filter, { category: url.searchParams.get("category")!.trim(), spent_cents: 0 });
  const limits = new Map(budgets.results.map(b => [b.category.toLowerCase(), b]));
  const categories = [...byCategory].filter(([key]) => !filter || key === filter).map(([key, row]) => {
    const budget = limits.get(key), cap = budget?.budget_cents ?? null;
    const remaining = cap === null ? null : cap - row.spent_cents;
    return { ...row, budget_cents: cap, effective_month: cap === null ? null : budget!.month,
      remaining_cents: remaining, over_budget: remaining === null ? null : remaining < 0 };
  }).sort((a, b) => a.category.localeCompare(b.category));
  return json({ month, currency: "USD", categories });
}

export async function setCategoryBudget(env: Env, request: Request): Promise<Response> {
  let body: unknown;
  try { body = await jsonBody(request); }
  catch (error) { if (error instanceof HttpError) throw error; }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw unprocessable("body must be a JSON object");
  const { category, month, budget_cents: cents } = body as Record<string, unknown>;
  if (typeof category !== "string" || !category.trim() || category.length > 64) throw unprocessable("give a category of up to 64 characters");
  if (typeof month !== "string" || !monthPattern.test(month)) throw unprocessable("month must be YYYY-MM");
  if (cents !== null && (typeof cents !== "number" || !Number.isSafeInteger(cents) || cents < 0)) {
    throw unprocessable("budget_cents must be a nonnegative integer or null to end the budget from this month");
  }
  const name = category.trim();
  await env.DB.prepare(`INSERT INTO category_budgets (category_key, category, month, budget_cents) VALUES (?, ?, ?, ?)
    ON CONFLICT (category_key, month) DO UPDATE SET category = excluded.category, budget_cents = excluded.budget_cents`)
    .bind(name.toLowerCase(), name, month, cents).run();
  return json({ category: name, month, budget_cents: cents });
}
