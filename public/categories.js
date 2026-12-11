(function () {
  const dialog = document.getElementById("merchantCategories");
  if (!dialog) return;
  const search = document.getElementById("merchantSearch"), matches = document.getElementById("merchantMatches");
  const report = document.getElementById("merchantReport"), totals = document.getElementById("merchantTotals");
  const status = document.getElementById("merchantReportStatus");
  const budgetPanel = document.getElementById("categoryBudgetPanel"), budgetMonth = document.getElementById("categoryBudgetMonth");
  const budgetEdit = document.getElementById("categoryBudgetEdit"), budgetResults = document.getElementById("categoryBudgetResults");
  const budgetStatus = document.getElementById("categoryBudgetStatus");
  const assignmentRoutes = { merchant: "merchants", recipient: "zelle-recipients" };
  const createDialog = document.getElementById("newTxnCategory");
  const createForm = document.getElementById("newTxnCategoryForm");
  const createStatus = document.getElementById("newTxnCategoryStatus");
  let createFor = null;
  let openCategory = null;
  let assignments = [], searchId = 0, reportId = 0, budgetId = 0;

  async function api(route, body) {
    const r = await fetch(`/transactions/${route}`, body ? {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    } : undefined);
    const data = await r.json();
    if (!r.ok) throw new Error(data.detail || `Request failed (${r.status})`);
    return data;
  }

  search.addEventListener("submit", async event => {
    event.preventDefault();
    const id = ++searchId;
    const kind = search.elements.kind.value;
    const subject = kind === "recipient" ? "Zelle recipients" : "merchants";
    matches.textContent = `Finding ${subject}…`;
    try {
      const results = await api(`${assignmentRoutes[kind]}?q=${encodeURIComponent(search.elements.q.value)}`);
      if (id !== searchId) return;
      assignments = results;
      matches.innerHTML = results.length ? results.map((assignment, i) => `<form class="mc-controls" data-kind="${kind}" data-index="${i}">
        <label>${escapeHtml(assignment.name)} <input name="category" maxlength="64" value="${escapeAttr(assignment.category ?? "")}" placeholder="Default category"></label>
        <button class="pill" type="submit">Save category</button><span role="status"></span></form>`).join("") : `No matching ${subject}.`;
    } catch (error) { if (id === searchId) matches.textContent = error.message; }
  });

  search.elements.kind.addEventListener("change", () => {
    search.elements.q.value = "";
    search.requestSubmit();
  });

  matches.addEventListener("submit", async event => {
    event.preventDefault();
    const form = event.target;
    const feedback = form.querySelector('[role="status"]');
    const category = form.elements.category.value.trim();
    const { kind, index } = form.dataset;
    const button = form.querySelector("button");
    button.disabled = true;
    try {
      await api(assignmentRoutes[kind], { [kind]: assignments[Number(index)][kind], category: category || null });
      feedback.textContent = !category ? "Default category restored." : kind === "recipient" ?
        "Saved for payments to this Zelle recipient." : "Saved for all transactions from this merchant.";
      refreshCategories();
      load();
      await showTotals();
      if (budgetPanel.open) await showBudgets();
    } catch (error) { feedback.textContent = error.message; }
    finally { button.disabled = false; }
  });

  async function saveTransactionCategory(txn, category) {
    const kind = txn.zelle_recipient ? "recipient" : "merchant";
    const name = txn.zelle_recipient || txn.merchant_name || txn.name;
    await api(assignmentRoutes[kind], { [kind]: name, category });
    await Promise.all([refreshCategories(), load()]);
  }

  function finishAssignment(txn, text) {
    const row = [...feed.querySelectorAll(".txn")].find(el => el.dataset.txnid === txn.plaid_txn_id);
    const message = row?.querySelector(".txn-category-message");
    if (!message) { notice(text); return; }
    message.textContent = text;
    row.querySelector(".txn-category select").focus({ preventScroll: true });
  }

  feed.addEventListener("submit", async event => {
    const form = event.target;
    if (!form.matches(".txn-category")) return;
    event.preventDefault();
    const txn = txnFromEl(form);
    const category = form.elements.category.value || null;
    const button = form.querySelector('[type="submit"]');
    button.disabled = true;
    try {
      await saveTransactionCategory(txn, category);
      finishAssignment(txn, category ? "Category saved." : "Default category restored.");
    } catch (error) { form.querySelector(".txn-category-message").textContent = error.message; }
    finally { button.disabled = false; }
  });

  feed.addEventListener("click", event => {
    const add = event.target.closest("[data-new-category]");
    if (!add) return;
    createFor = txnFromEl(add);
    createForm.reset();
    createStatus.textContent = "";
    const subject = createFor.zelle_recipient ? `payments to ${createFor.zelle_recipient}` : `transactions from ${createFor.merchant_name || createFor.name}`;
    document.getElementById("newTxnCategorySubject").textContent = `Assign the new category to ${subject}.`;
    createDialog.showModal();
  });

  createForm.addEventListener("submit", async event => {
    event.preventDefault();
    const txn = createFor, category = createForm.elements.category.value.trim();
    if (!category) { createStatus.textContent = "Enter a category name."; return; }
    if (categoryNames().some(name => name.toLowerCase() === category.toLowerCase())) {
      createStatus.textContent = "This category already exists. Select it from the dropdown.";
      return;
    }
    const button = createForm.querySelector('[type="submit"]');
    button.disabled = true;
    try {
      await saveTransactionCategory(txn, category);
      if (createDialog.open && createFor === txn) createDialog.close();
      if (!createDialog.open) finishAssignment(txn, "Category created and assigned.");
    } catch (error) { if (createFor === txn) createStatus.textContent = error.message; }
    finally { button.disabled = false; }
  });

  function table(label, categories, from, to, owner) {
    const rows = [...categories].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    const total = rows.reduce((sum, row) => sum + row[1], 0);
    return `<table><caption>${escapeHtml(label)}</caption><thead><tr><th scope="col">Category</th><th scope="col">Net spending</th></tr></thead>
      <tbody>${rows.map(([name, cents]) => `<tr><th scope="row"><button type="button" class="cfa-catlink" aria-expanded="false"
        data-category="${escapeAttr(name)}" data-from="${from}" data-to="${to}" data-owner="${escapeAttr(owner ?? "")}" title="Show transactions">${escapeHtml(name)}</button></th>
        <td class="num">${fmt.format(cents / 100)}</td></tr>`).join("")}</tbody>
      <tfoot><tr><th scope="row">Total</th><td class="num">${fmt.format(total / 100)}</td></tr></tfoot></table>`;
  }

  function periodEnd(period, group) {
    if (group === "day") return period;
    const date = new Date(`${period}T00:00:00Z`);
    if (group === "week") date.setUTCDate(date.getUTCDate() + 6);
    else date.setUTCMonth(date.getUTCMonth() + 1, 0);
    return date.toISOString().slice(0, 10);
  }

  function closeCategory() {
    if (!openCategory) return;
    openCategory.button.setAttribute("aria-expanded", "false");
    openCategory.row.remove();
    openCategory = null;
  }

  totals.addEventListener("click", event => {
    if (event.target.closest("[data-ct-close]")) {
      const button = openCategory?.button;
      closeCategory();
      button?.focus();
      return;
    }
    const button = event.target.closest("[data-category]");
    if (!button || !window.MintyCategory) return;
    const close = openCategory?.button === button;
    closeCategory();
    if (close) return;
    const { category, from, to, owner } = button.dataset;
    const row = document.createElement("tr");
    row.innerHTML = '<td colspan="2" data-category-detail><div class="cfa-ct"></div></td>';
    button.closest("tr").after(row);
    button.setAttribute("aria-expanded", "true");
    openCategory = { row, button };
    const params = new URLSearchParams({ category, from, to, ...(owner ? { owner } : {}) });
    window.MintyCategory.show(row.querySelector(".cfa-ct"), { categories: [category], title: category, from, to, label: labelOf,
      url: `/transactions/category-transactions?${params}` });
  });

  async function showTotals() {
    const id = ++reportId;
    const params = new URLSearchParams(new FormData(report));
    if (state.owner !== "all") params.set("owner", state.owner);
    status.textContent = "Loading totals…";
    closeCategory();
    totals.textContent = "";
    try {
      const data = await api(`category-totals?${params}`);
      if (id !== reportId) return;
      const periods = new Map();
      for (const row of data.rows) {
        if (!periods.has(row.period)) periods.set(row.period, []);
        periods.get(row.period).push([row.category, row.cents]);
      }
      status.textContent = data.rows.length ? "" : "No spending in this date range.";
      if (!data.rows.length) return;
      const prefix = data.group === "week" ? "Week of " : "";
      const owner = params.get("owner");
      totals.innerHTML = table(`${data.from} to ${data.to}`, data.totals.map(r => [r.category, r.cents]), data.from, data.to, owner) +
        (data.group === "range" ? "" : [...periods].map(([period, categories]) => {
          const start = period < data.from ? data.from : period;
          const end = periodEnd(period, data.group);
          return table(prefix + (data.group === "month" ? period.slice(0, 7) : period), categories, start, end > data.to ? data.to : end, owner);
        }).join(""));
    } catch (error) { if (id === reportId) status.textContent = error.message; }
  }

  async function showBudgets(saved = false) {
    const id = ++budgetId;
    budgetStatus.textContent = "Loading budgets…";
    budgetResults.textContent = "";
    try {
      const data = await api(`category-budgets?${new URLSearchParams(new FormData(budgetMonth))}`);
      if (id !== budgetId) return;
      budgetStatus.textContent = saved ? "Budget saved." : data.categories.length ? "" : "No categories for this month yet.";
      document.getElementById("budgetCategoryNames").innerHTML = data.categories.map(r => `<option value="${escapeAttr(r.category)}"></option>`).join("");
      if (!data.categories.length) return;
      const value = cents => cents === null ? "—" : fmt.format(cents / 100);
      budgetResults.innerHTML = `<table><caption>${escapeHtml(data.month)}</caption>
        <thead><tr><th scope="col">Category</th><th scope="col">Spent</th><th scope="col">Budget</th><th scope="col">Status</th></tr></thead>
        <tbody>${data.categories.map(r => `<tr><th scope="row">${escapeHtml(r.category)}</th><td>${value(r.spent_cents)}</td><td>${value(r.budget_cents)}</td>
          <td>${r.remaining_cents === null ? "—" : `${value(Math.abs(r.remaining_cents))} ${r.over_budget ? "over" : "left"}`}</td></tr>`).join("")}</tbody></table>`;
    } catch (error) { if (id === budgetId) budgetStatus.textContent = error.message; }
  }

  budgetPanel.addEventListener("toggle", () => { if (budgetPanel.open && dialog.open) showBudgets(); });
  budgetMonth.addEventListener("submit", event => { event.preventDefault(); showBudgets(); });
  budgetEdit.addEventListener("submit", async event => {
    event.preventDefault();
    if (!budgetMonth.reportValidity()) return;
    const { category, amount } = budgetEdit.elements;
    const button = budgetEdit.querySelector("button");
    button.disabled = true;
    try {
      await api("category-budgets", { category: category.value, month: budgetMonth.elements.month.value,
        budget_cents: amount.value === "" ? null : Math.round(amount.valueAsNumber * 100) });
      await showBudgets(true);
    } catch (error) { budgetStatus.textContent = error.message; }
    finally { button.disabled = false; }
  });

  function open() {
    if (dialog.open) return;
    const today = new Date().toISOString().slice(0, 10);
    report.elements.from.value = state.start || `${today.slice(0, 7)}-01`;
    report.elements.to.value = state.end || today;
    budgetMonth.elements.month.value = today.slice(0, 7);
    dialog.showModal();
    showTotals();
    if (budgetPanel.open) showBudgets();
  }

  report.addEventListener("submit", event => { event.preventDefault(); showTotals(); });
  document.addEventListener("click", event => { if (event.target.closest("[data-open-categories]")) open(); });
  dialog.addEventListener("click", event => { if (event.target === dialog) dialog.close(); });
  if (new URLSearchParams(location.search).has("merchant-categories")) open();
})();
