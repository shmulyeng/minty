import type { Env } from "./env";

export const DEFAULT_CATEGORY_NAMES: Record<string, string> = {
  FOOD_AND_DRINK: "Food & drink", GENERAL_MERCHANDISE: "Shopping", RENT_AND_UTILITIES: "Rent & utilities",
  TRANSPORTATION: "Transportation", GENERAL_SERVICES: "Services", HOME_IMPROVEMENT: "Home",
  GOVERNMENT_AND_NON_PROFIT: "Government & giving", BANK_FEES: "Fees", INTEREST: "Interest charged",
  TRANSFER_OUT: "Transfers out (not matched)", OTHER: "Other", INCOME: "Income", TRANSFER_IN: "Transfer in",
  LOAN_PAYMENTS: "Loan payments", TRAVEL: "Travel", ENTERTAINMENT: "Entertainment", MEDICAL: "Medical",
  PERSONAL_CARE: "Personal care", CREDITS: "Credits",
};

const labels = Object.entries(DEFAULT_CATEGORY_NAMES).map(([key, name]) => `WHEN '${key}' THEN '${name}'`).join(" ");
export const merchantName = (t: string) => `trim(coalesce(nullif(${t}.merchant_name, ''), ${t}.name, ''))`;

/** Use the same source category for a fee, credit or interest charge in the feed and the audit. */
export const sourceCategory = (category: string, amount: string, name: string) => `CASE
  WHEN ${amount} < 0 AND ${category} = 'BANK_FEES' THEN 'CREDITS'
  WHEN ${amount} > 0 AND ${category} = 'BANK_FEES' AND upper(${name}) LIKE '%INTEREST%' THEN 'INTEREST'
  ELSE coalesce(nullif(${category}, ''), 'OTHER') END`;

export const categoryJoins = (merchant: string, recipient: string) => `
  LEFT JOIN merchant_categories mc ON mc.merchant = upper(${merchant})
  LEFT JOIN zelle_recipient_categories zc ON zc.recipient = upper(${recipient})`;

export const categoryLabel = (category: string) => `coalesce(zc.category, mc.category, CASE ${category} ${labels}
  ELSE upper(substr(${category}, 1, 1)) || replace(lower(substr(${category}, 2)), '_', ' ') END)`;

export async function assignedCategoryNames(env: Env): Promise<string[]> {
  const { results } = await env.DB.prepare(`SELECT category FROM merchant_categories
    UNION SELECT category FROM zelle_recipient_categories`).all<{ category: string }>();
  return results.map(r => r.category);
}

/** SQLite's lower() folds ASCII only. Expand saved labels with the same Unicode case folding as the reports. */
export async function categoryFilterValues(env: Env, names: string[]): Promise<string> {
  const selected = new Set(names.map(n => n.toLowerCase()));
  const variants = (await assignedCategoryNames(env)).filter(n => selected.has(n.toLowerCase()));
  return JSON.stringify([...new Set([...names, ...variants])]);
}
