# Connect Minty to ChatGPT

Minty has a separate MCP Worker for the household's existing D1 database. The dashboard deploy does not deploy it. The Worker uses Cloudflare Access Managed OAuth and verifies the signed Access assertion for the MCP application's audience on every request.

## Set up the connection

1. Deploy the dashboard update so it applies the merchant category and budget migrations. Copy `wrangler.mcp.example.jsonc` to the gitignored `wrangler.mcp.jsonc` and fill in the dashboard's D1 name and ID. Configure a dedicated Worker custom domain such as `mcp.example.com`.
2. In Cloudflare Zero Trust, create an Access application for the MCP domain. Enable Managed OAuth, apply your household email allowlist, and configure the ChatGPT connection's OAuth redirect URI as shown by ChatGPT. [Cloudflare Managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/)
3. Set `ACCESS_TEAM_DOMAIN` and the MCP application's `ACCESS_AUD` on the MCP Worker. Set `ALLOWED_LOGINS` to the household allowlist and copy `MINTY_USERS` from the dashboard so owners resolve the same way. Deploy with `npx wrangler deploy --config wrangler.mcp.jsonc`. The Worker does not need the dashboard's Plaid credentials or token key.
4. In an eligible ChatGPT workspace on the web, open **Plugins**, choose **Add custom MCP server**, enter `https://mcp.example.com/mcp` with OAuth, and sign in through Access. For the edit tools, choose the permission setting that asks before making changes. [OpenAI connection instructions](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt) · [App permissions](https://help.openai.com/en/articles/20001495-managing-app-permissions-in-chatgpt)

## What you can ask

| Example | Tool |
|---|---|
| “What are my account balances now and at the start of this month?” | `account_balances` |
| “Show weekly category totals from November 1 through November 30.” | `category_totals` |
| “Am I over my Groceries budget this month?” | `category_budgets` |
| “Set the Groceries budget to $600 per month starting in December.” | `set_category_budget` |
| “Categorize Whole Foods Market as Groceries.” | `find_merchants`, `set_merchant_category` |
| “Categorize Zelle payments to Riley as Childcare.” | `find_zelle_recipients`, `set_zelle_recipient_category` |
| “Find the November Costco purchases and tag those charges Household.” | `search_transactions`, `update_transaction_tags` |
| “Update the manual mortgage balance to $200,000 as of November 30.” | `account_balances`, `update_manual_balance` |

Budgets are household-wide in USD. A budget carries forward from its effective month until you set a new amount or end it. Reports use posted spending after refunds, apply Minty's audit exclusions, and reflect merchant category changes across the transaction history. Account month boundaries follow the UTC snapshot dates. If no balance was recorded before a boundary, Minty shows it as missing.

Zelle categories apply to outgoing payments whose bank descriptions name the recipient. Payments to that recipient use the saved category in spending and budget reports.
