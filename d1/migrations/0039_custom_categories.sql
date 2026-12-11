CREATE TABLE custom_categories (
    category_key TEXT PRIMARY KEY,
    category TEXT NOT NULL
) WITHOUT ROWID;

INSERT INTO custom_categories (category_key, category)
SELECT lower(category), min(category) FROM (
    SELECT category FROM merchant_categories
    UNION SELECT category FROM zelle_recipient_categories
    UNION SELECT category FROM category_budgets
) GROUP BY lower(category);
