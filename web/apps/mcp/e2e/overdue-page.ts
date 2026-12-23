// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/** A page as Claude may write it: overdue bills by age, as chart and table. */
export const OVERDUE_PAGE = {
  title: "Überfällige Rechnungen",
  data: {
    overdue: {
      collection: "bills",
      filters: [{ field: "_synthetic.status", op: "==", value: "overdue" }],
      sort: { field: "created" },
      fields: ["_synthetic.number", "amount", "created", "userId", "_synthetic.days_since_issue"],
      limit: 200,
    },
  },
  html: `<!doctype html>
<html lang="de">
<head>
<style>
  body { font: 15px/1.5 system-ui, sans-serif; margin: 16px; color: #222; }
  h2 { font-size: 17px; margin: 20px 0 8px; }
  svg { width: 100%; max-width: 640px; height: auto; display: block; }
  rect { fill: #2a8c82; }
  text { font-size: 13px; fill: #222; }
  input[type=search] { font: inherit; padding: 6px 8px; width: 100%; max-width: 280px; box-sizing: border-box; }
  table { border-collapse: collapse; width: 100%; margin-top: 10px; }
  th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid #ddd; }
  td:last-child, th:last-child { text-align: right; font-variant-numeric: tabular-nums; }
  th button { all: unset; cursor: pointer; font-weight: 600; }
</style>
</head>
<body>
<h2>Tage seit Rechnung</h2>
<svg id="chart" role="img" aria-label="Tage seit Rechnung"></svg>
<h2>Rechnungen</h2>
<input type="search" id="filter" placeholder="Suchen" aria-label="Suchen">
<table>
  <thead><tr><th></th><th><button data-by="name">Person</button></th><th><button data-by="number">Rechnung</button></th><th><button data-by="amount">Betrag</button></th></tr></thead>
  <tbody id="rows"></tbody>
</table>
<script>
  const { columns, rows } = oww.data.overdue;
  const col = (name) => columns.findIndex((c) => c.name === name);
  const bills = rows.map((r) => ({
    handle: r[col("id")].handle,
    name: r[col("userId")]?.label ?? "–",
    number: r[col("_synthetic.number")],
    amount: r[col("amount")],
    days: r[col("_synthetic.days_since_issue")],
  }));

  const NS = "http://www.w3.org/2000/svg";
  const chart = document.getElementById("chart");
  const longest = Math.max(1, ...bills.map((b) => b.days));
  chart.setAttribute("viewBox", "0 0 640 " + bills.length * 34);
  const draw = (tag, attributes, text) => {
    const el = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attributes)) el.setAttribute(k, v);
    if (text !== undefined) el.textContent = text;
    chart.append(el);
  };
  [...bills].sort((a, b) => b.days - a.days).forEach((b, i) => {
    const width = (b.days / longest) * 400;
    draw("text", { x: 0, y: i * 34 + 20, class: "name" }, b.name);
    draw("rect", { x: 170, y: i * 34 + 4, width, height: 22, rx: 3 });
    draw("text", { x: 178 + width, y: i * 34 + 20 }, b.days);
  });

  let by = "days", up = false;
  const chosen = new Set();
  const show = () => {
    const wanted = document.getElementById("filter").value.toLowerCase();
    const list = bills
      .filter((b) => (b.name + " " + b.number).toLowerCase().includes(wanted))
      .sort((a, b) => (a[by] > b[by] ? 1 : -1) * (up ? 1 : -1));
    document.getElementById("rows").replaceChildren(...list.map((b) => {
      const tr = document.createElement("tr");
      const box = document.createElement("input");
      box.type = "checkbox";
      box.checked = chosen.has(b.handle);
      box.setAttribute("aria-label", b.number);
      box.onchange = () => {
        box.checked ? chosen.add(b.handle) : chosen.delete(b.handle);
        oww.select([...chosen]);
      };
      const cells = [box, b.name, b.number, "CHF " + b.amount.toFixed(2)];
      tr.append(...cells.map((c) => { const td = document.createElement("td"); td.append(c); return td; }));
      return tr;
    }));
  };
  document.getElementById("filter").oninput = show;
  for (const button of document.querySelectorAll("th button")) {
    button.onclick = () => { up = by === button.dataset.by ? !up : true; by = button.dataset.by; show(); };
  }
  show();
</script>
</body>
</html>`,
}
