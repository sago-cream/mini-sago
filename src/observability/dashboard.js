const $ = (s) => document.querySelector(s);
const number = (n) => n.toLocaleString("en-US", { maximumFractionDigits: 5 });
const make = (parent, tag, text) => {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  parent.append(node);
  return node;
};
let data = [],
  credit;
function showCredit() {
  const box = $("#credit");
  box.replaceChildren();
  box.hidden = !credit;
  if (!credit) return;
  const {
    monthlyUSD,
    from,
    resets,
    estimatedPercent,
    partial,
    estimatedRemainingPercent,
    projectedExhaustion,
    unpricedRequests,
  } = credit;
  make(
    box,
    "small",
    "ALL GUILDS + DMs · $" + monthlyUSD + " MONTHLY · " + from + " → " + resets,
  );
  make(
    box,
    "h2",
    estimatedPercent === null
      ? "No priced requests recorded"
      : number(estimatedPercent) + "% of monthly credit · estimated",
  );
  if (estimatedPercent !== null) {
    const bar = make(box, "progress");
    bar.max = 100;
    bar.value = estimatedPercent;
    bar.style.width = "100%";
    bar.style.accentColor = "#147469";
  }
  make(
    box,
    "p",
    partial
      ? "Partial cycle or missing prices. " +
          unpricedRequests +
          " unpriced requests. Remaining balance unavailable."
      : estimatedRemainingPercent === null
        ? "No usage estimate yet."
        : number(estimatedRemainingPercent) +
          "% estimated remaining" +
          (projectedExhaustion
            ? " · projected exhaustion " + projectedExhaustion
            : ""),
  );
}
function group(rows, key) {
  const map = new Map();
  for (const row of rows) {
    const name =
      row[key] || (key === "model" ? "Direct HTTP" : "Shared / no tool");
    if (!map.has(name))
      map.set(name, {
        name,
        requests: 0,
        tools: 0,
        tokens: 0,
        input: 0,
        cached: 0,
        output: 0,
        failures: 0,
        ms: 0,
        missing: 0,
        cost: 0,
        priced: 0,
        calls: 0,
      });
    const g = map.get(name);
    g[row.service === "tool" ? "tools" : "requests"] += row.calls;
    if (credit) g.percent = ((g.cost + row.cost) * 100) / credit.monthlyUSD;
    g.tokens += row.input + row.output;
    for (const k of [
      "input",
      "cached",
      "output",
      "failures",
      "ms",
      "missing",
      "cost",
      "priced",
      "calls",
    ])
      g[k] += row[k];
  }
  const metric = $("#metric").value;
  return [...map.values()].sort((a, b) => b[metric] - a[metric]);
}
function render() {
  const rows = data.filter((row) =>
    ["guild", "model", "service"].every(
      (key) => !$("#" + key).value || row[key] === $("#" + key).value,
    ),
  );
  $("main").hidden = false;
  for (const id of ["totals", "tables", "dates", "chart", "legend"])
    $("#" + id).replaceChildren();
  $("#status").textContent = rows.length
    ? ""
    : "No usage recorded for this selection.";
  if (!rows.length) return;
  const total = group(rows, "all")[0];
  for (const [label, value] of [
    ...(credit
      ? [
          [
            "Selection · monthly credit",
            total.priced ? number(total.percent) + "%" : "—",
          ],
        ]
      : []),
    ["API requests", total.requests],
    ["Reported tokens", total.tokens],
    ["Tool calls", total.tools],
    ["Missing token reports", total.missing],
    [
      "Estimated USD · " + total.priced + " priced",
      total.priced ? total.cost : "—",
    ],
  ]) {
    const cell = make($("#totals"), "div", label);
    make(cell, "b", number(value));
  }
  const metric = $("#metric").value;
  $("#daily").textContent =
    metric === "percent"
      ? "Daily share of monthly credit by guild (%)"
      : "Daily " +
        $("#metric").selectedOptions[0].text.toLowerCase() +
        " by guild";
  if ((metric === "cost" || metric === "percent") && !total.priced)
    $("#status").textContent = "No token pricing recorded for this selection.";
  const colors = [
    "#197c72",
    "#d19936",
    "#6274c5",
    "#c87266",
    "#66abbc",
    "#8d679a",
    "#9daaa9",
  ];
  const columns = group(rows, "guild");
  const byDay = Map.groupBy(rows, (row) => row.day);
  const byTool = Map.groupBy(rows, (row) => row.tool || "Shared / no tool");
  const guilds = columns.slice(0, 6).map((g) => g.name);
  const days = credit?.days ?? Number($("#days").value);
  const date = (i) =>
    new Date(Date.now() + 28800000 - i * 86400000).toISOString().slice(0, 10);
  const max = Math.max(1e-10, ...group(rows, "day").map((g) => g[metric]));
  for (let i = days - 1; i >= 0; i--) {
    const day = date(i),
      bar = make($("#chart"), "div");
    bar.title = day;
    let daily = 0;
    for (const g of group(byDay.get(day) ?? [], "guild")) {
      daily += g[metric];
      const part = make(bar, "div");
      part.style.height = (g[metric] / max) * 145 + "px";
      part.style.background = colors[guilds.indexOf(g.name)] ?? colors[6];
      bar.title += "\n" + g.name + " · " + number(g[metric]);
    }
    if (days <= 7)
      make(
        bar,
        "small",
        Intl.NumberFormat("en", { notation: "compact" }).format(daily),
      );
  }
  for (const d of new Set([date(days - 1), date(0)]))
    make($("#dates"), "small", d);
  if (columns.length > 6) guilds.push("Others");
  guilds.forEach((name, i) => {
    const item = make($("#legend"), "span");
    make(item, "i").style.background = colors[i];
    make(item, "span", name);
  });
  for (const [key, title] of [
    ["purpose", "Source"],
    ["guild", "Guild"],
    ["service", "API or tool execution"],
    ["feature", "Feature"],
    ["tool", "Tool"],
    ["model", "Model"],
  ]) {
    const block = make($("#tables"), "section");
    make(block, "h2", title);
    const table = make(block, "table"),
      head = make(table, "tr");
    for (const label of [
      title,
      ...(credit ? ["Credit %"] : []),
      "Requests",
      "Tool calls",
      "Tokens",
      "Input",
      "Cached",
      "Output",
      "Failed",
      "Avg ms",
      "Est. USD",
    ])
      make(head, "th", label);
    const groups = key === "guild" ? columns : group(rows, key);
    for (const g of groups) {
      const tr = make(table, "tr");
      for (const v of [
        g.name,
        ...(credit ? [g.priced ? number(g.percent) + "%" : "—"] : []),
        g.requests,
        g.tools,
        g.tokens,
        g.input,
        g.cached,
        g.output,
        g.failures,
        Math.round(g.ms / g.calls),
        g.priced ? g.cost : "—",
      ])
        make(tr, "td", number(v));
      tr.firstChild.style.background =
        "linear-gradient(90deg,#d8f1e9 " +
        (100 * g[metric]) / (groups[0][metric] || 1) +
        "%,transparent 0)";
    }
  }
  const block = make($("#tables"), "section");
  make(block, "h2", "Guild × tool · " + $("#metric").selectedOptions[0].text);
  const table = make(block, "table"),
    head = make(table, "tr");
  make(head, "th", "Tool");

  for (const g of columns) make(head, "th", g.name);
  const cells = group(rows, "tool").map((t) => [
    t.name,
    new Map(
      group(byTool.get(t.name) ?? [], "guild").map((g) => [g.name, g[metric]]),
    ),
  ]);
  const peak = Math.max(1e-10, ...cells.flatMap(([, v]) => [...v.values()]));
  for (const [name, values] of cells) {
    const tr = make(table, "tr");
    make(tr, "td", name);
    for (const g of columns) {
      const n = values.get(g.name) || 0;
      make(tr, "td", number(n)).style.background =
        "rgba(39,167,141," + 0.48 * Math.sqrt(n / peak) + ")";
    }
  }
}
async function load(e) {
  e.preventDefault();
  $("main").hidden = true;
  $("#status").textContent = "Loading…";
  try {
    const response = await fetch("/api/usage?days=" + $("#days").value, {
      headers: { Authorization: "Bearer " + $("input").value },
    });
    if (!response.ok)
      throw Error(
        response.status === 503
          ? "Usage dashboard disabled."
          : response.status === 401
            ? "Check the owner token."
            : "Usage unavailable.",
      );
    const result = await response.json();
    data = result.rows ?? result;
    credit = result.credit;
    showCredit();
    $("#metric option[value=percent]").disabled = !credit;
    if (!credit && $("#metric").value === "percent")
      $("#metric").value = "tokens";
    if (credit && e.target.id === "days") $("#metric").value = "percent";
    for (const key of ["guild", "model", "service"]) {
      const menu = $("#" + key),
        previous = menu.value;
      menu.replaceChildren(new Option("All", ""));
      for (const value of [...new Set(data.map((row) => row[key]))]
        .filter(Boolean)
        .sort())
        menu.add(new Option(value, value));
      menu.value = previous;
      if (!menu.value) menu.value = "";
    }
    render();
  } catch (error) {
    $("#status").textContent = error.message;
  }
}
$("form").onsubmit = load;
$("#days").onchange = load;
for (const key of ["guild", "model", "service", "metric"])
  $("#" + key).onchange = render;
