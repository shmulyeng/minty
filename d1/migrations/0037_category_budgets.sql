-- A budget stays in effect until the next entry for that category. NULL ends it from that month.
CREATE TABLE category_budgets (
    category_key TEXT NOT NULL,
    category TEXT NOT NULL,
    month TEXT NOT NULL,
    budget_cents INTEGER CHECK (budget_cents >= 0),
    PRIMARY KEY (category_key, month)
) WITHOUT ROWID;
