import { createServer, type Server } from "node:http";
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isRecord } from "./utils.js";

export async function collectStats(sidecarRoot = ".jev-sidecar") {
  const root = resolve(sidecarRoot);
  const [decisions, plans, compactions, outcomes] = await Promise.all([
    readJsonDir(join(root, "decisions")),
    readJsonDir(join(root, "plans")),
    readJsonDir(join(root, "compactions")),
    readJsonDir(join(root, "outcomes")),
  ]);

  const byStatus = countBy(decisions.map((d) => String(d.status ?? "unknown")));
  const byProvider = countBy(
    decisions.map((d) => (isRecord(d.provenance) ? String(d.provenance.jev_provider ?? "unknown") : "unknown")),
  );
  const outcomeByStatus = countBy(outcomes.map((o) => String(o.status ?? "unknown")));
  const avgReduction =
    compactions.length > 0
      ? Number(
          (
            compactions.reduce(
              (sum, c) => sum + (isRecord(c.stats) && typeof c.stats.reductionRatio === "number" ? c.stats.reductionRatio : 0),
              0,
            ) / compactions.length
          ).toFixed(3),
        )
      : null;

  return {
    generated_at: new Date().toISOString(),
    root,
    decisions: { total: decisions.length, by_status: byStatus, by_provider: byProvider },
    plans: { total: plans.length },
    compactions: { total: compactions.length, avg_reduction_ratio: avgReduction },
    outcomes: { total: outcomes.length, by_status: outcomeByStatus },
  };
}

export async function startDashboard(sidecarRoot = ".jev-sidecar", port = 8789): Promise<Server> {
  const server = createServer(async (req, res) => {
    try {
      if (req.method !== "GET") {
        res.writeHead(405, { "content-type": "application/json" });
        return res.end(JSON.stringify({ error: "method_not_allowed" }));
      }
      if (req.url === "/api/stats") {
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        return res.end(JSON.stringify(await collectStats(sidecarRoot), null, 2));
      }
      if (req.url === "/" || req.url === "/index.html") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        return res.end(renderHtml());
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
    } catch (error) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    }
  });
  await new Promise<void>((res, rej) => {
    server.once("error", rej);
    server.listen(port, "127.0.0.1", () => res());
  });
  return server;
}

async function readJsonDir(dir: string): Promise<Array<Record<string, unknown>>> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const items: Array<Record<string, unknown>> = [];
  for (const name of names.filter((n) => n.endsWith(".json")).sort()) {
    try {
      const parsed = JSON.parse(await readFile(join(dir, name), "utf8")) as unknown;
      if (isRecord(parsed)) items.push(parsed);
    } catch {
      // Skip malformed receipt
    }
  }
  return items;
}

function countBy(values: string[]): Record<string, number> {
  return values.reduce<Record<string, number>>((acc, v) => {
    acc[v] = (acc[v] ?? 0) + 1;
    return acc;
  }, {});
}

function renderHtml(): string {
  return `<!doctype html><html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Jev Sidecar Dashboard</title><style>
:root{color-scheme:dark;font:15px/1.5 system-ui,sans-serif;background:#0b0d12;color:#eef0f5}
body{max-width:960px;margin:0 auto;padding:32px 20px}
h1{margin:0 0 4px} .muted{color:#9ca3af}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:12px;margin:20px 0}
.card{background:#141820;border:1px solid #283040;border-radius:12px;padding:16px}
.val{font-size:28px;font-weight:700;margin-top:6px}
pre{background:#11151d;border:1px solid #283040;border-radius:10px;padding:14px;overflow:auto;font-size:13px}
</style></head><body>
<h1>Jev Sidecar</h1><p class="muted">Local Routing, Compaction & Execution Outcome Dashboard</p>
<div id="app">Loading…</div>
<script>
async function load(){
  const s = await fetch('/api/stats').then(r=>r.json());
  const red = s.compactions.avg_reduction_ratio === null ? '—' : Math.round(s.compactions.avg_reduction_ratio*100)+'%';
  document.getElementById('app').innerHTML =
    '<div class="grid">' +
      '<div class="card"><div class="muted">Decisions</div><div class="val">'+s.decisions.total+'</div></div>' +
      '<div class="card"><div class="muted">Plans</div><div class="val">'+s.plans.total+'</div></div>' +
      '<div class="card"><div class="muted">Compactions</div><div class="val">'+s.compactions.total+'</div></div>' +
      '<div class="card"><div class="muted">Avg Compaction</div><div class="val">'+red+'</div></div>' +
      '<div class="card"><div class="muted">Reported Outcomes</div><div class="val">'+s.outcomes.total+'</div></div>' +
    '</div>' +
    '<pre>'+JSON.stringify(s, null, 2)+'</pre>';
}
load(); setInterval(load, 5000);
</script></body></html>`;
}
