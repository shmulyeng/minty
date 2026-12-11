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
      await showTotals();
      if (budgetPanel.open) await showBudgets();
    } catch (error) { feedback.textContent = error.message; }
    finally { button.disabled = false; }
  });

  function table(label, categories) {
    const rows = [...categories].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    const total = rows.reduce((sum, row) => sum + row[1], 0);
    return `<table><caption>${escapeHtml(label)}</caption><thead><tr><th scope="col">Category</th><th scope="col">Net spending</th></tr></thead>
      <tbody>${rows.map(([name, cents]) => `<tr><th scope="row">${escapeHtml(name)}</th><td class="num">${fmt.format(cents / 100)}</td></tr>`).join("")}</tbody>
      <tfoot><tr><th scope="row">Total</th><td class="num">${fmt.format(total / 100)}</td></tr></tfoot></table>`;
  }

  async function showTotals() {
    const id = ++reportId;
    const params = new URLSearchParams(new FormData(report));
    if (state.owner !== "all") params.set("owner", state.owner);
    status.textContent = "Loading totals…";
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
      totals.innerHTML = table(`${data.from} to ${data.to}`, data.totals.map(r => [r.category, r.cents])) + (data.group === "range" ? "" :
        [...periods].map(([period, categories]) => table(prefix + (data.group === "month" ? period.slice(0, 7) : period), categories)).join(""));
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
