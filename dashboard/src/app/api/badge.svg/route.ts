import { collectFleetSnapshot } from "@/lib/metrics";

export const dynamic = "force-dynamic";

function escXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function measureTextPx(text: string): number {
  return Math.round(text.length * 6.4) + 16;
}

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const regionParam = searchParams.get("region")?.trim();
  const customLabel = searchParams.get("label")?.trim().slice(0, 32);

  const fleet = await collectFleetSnapshot();

  let label = customLabel || "atlify relays";
  let value = `${fleet.totals.nodes_online}/${fleet.totals.nodes_total} operational`;
  let color = "#10b981"; // emerald

  if (regionParam) {
    const node = fleet.nodes.find((n) => n.region === regionParam);
    label = customLabel || regionParam;
    if (!node) {
      value = "unknown";
      color = "#64748b";
    } else if (node.status === "operational") {
      value = `operational · ${node.relay.active_clients} active`;
      color = "#10b981";
    } else if (node.status === "quota_paused") {
      value = "quota paused";
      color = "#f59e0b";
    } else if (node.status === "degraded") {
      value = "degraded";
      color = "#f59e0b";
    } else {
      value = "unreachable";
      color = "#ef4444";
    }
  } else if (fleet.overall_status === "degraded") {
    value = `${fleet.totals.nodes_online}/${fleet.totals.nodes_total} degraded`;
    color = "#f59e0b";
  } else if (fleet.overall_status === "outage") {
    value = "outage";
    color = "#ef4444";
  }

  const lw = measureTextPx(label);
  const rw = measureTextPx(value);
  const totalW = lw + rw;

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${totalW}" height="20" role="img" aria-label="${escXml(label)}: ${escXml(value)}">
  <title>${escXml(label)}: ${escXml(value)}</title>
  <linearGradient id="s" x2="0" y2="100%">
    <stop offset="0" stop-color="#fff" stop-opacity=".1"/>
    <stop offset="1" stop-opacity=".1"/>
  </linearGradient>
  <clipPath id="r">
    <rect width="${totalW}" height="20" rx="3" fill="#fff"/>
  </clipPath>
  <g clip-path="url(#r)">
    <rect width="${lw}" height="20" fill="#18181b"/>
    <rect x="${lw}" width="${rw}" height="20" fill="${color}"/>
    <rect width="${totalW}" height="20" fill="url(#s)"/>
  </g>
  <g fill="#fff" text-anchor="middle" font-family="ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace" font-size="11">
    <text x="${(lw / 2).toFixed(1)}" y="14" fill="#e4e4e7">${escXml(label)}</text>
    <text x="${(lw + rw / 2).toFixed(1)}" y="14" font-weight="600">${escXml(value)}</text>
  </g>
</svg>`;

  return new Response(svg, {
    status: 200,
    headers: {
      "Content-Type": "image/svg+xml; charset=utf-8",
      "Cache-Control": "public, max-age=30, s-maxage=30, stale-while-revalidate=60",
    },
  });
}
