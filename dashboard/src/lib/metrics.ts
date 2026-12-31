import { scanNodeSnapshots, type UptimeDayCounts } from "@/lib/dynamo";
import type { DailyHistoryRow, FleetSnapshot, NodeSnapshot, UptimeDay } from "@/lib/types";

function buildUptimeStrip(
  uptimeDays: UptimeDayCounts,
  dailyHistory: DailyHistoryRow[],
  isCurrentlyOperational: boolean,
): UptimeDay[] {
  const historyDates = new Set(dailyHistory.map((r) => r.date));
  const now = new Date();
  const todayUtc = now.toISOString().slice(0, 10);
  const days: UptimeDay[] = [];

  for (let offset = 29; offset >= 0; offset--) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - offset));
    const date = d.toISOString().slice(0, 10);
    const rec = uptimeDays[date];
    if (rec && rec.total > 0) {
      days.push({
        date,
        ok: rec.ok,
        total: rec.total,
        pct: Number(((rec.ok / rec.total) * 100).toFixed(2)),
      });
    } else if (historyDates.has(date) || (date === todayUtc && isCurrentlyOperational)) {
      days.push({
        date,
        ok: 1,
        total: 1,
        pct: 100,
      });
    } else {
      days.push({ date, ok: 0, total: 0, pct: null });
    }
  }
  return days;
}

const STALE_AFTER_MS = 90_000;

const REGION_META: Record<
  string,
  { label: string; location: string; hostname: string; order: number }
> = {
  "us-west-2": {
    label: "US West",
    location: "Oregon, USA",
    hostname: "relay-us-west.atlify.com",
    order: 1,
  },
  "us-east-1": {
    label: "US East",
    location: "Virginia, USA",
    hostname: "relay-us-east.atlify.com",
    order: 2,
  },
  "eu-central-1": {
    label: "EU Central",
    location: "Frankfurt, Germany",
    hostname: "relay-eu-central.atlify.com",
    order: 3,
  },
};

function emptyPlaceholder(region: string): NodeSnapshot {
  const meta = REGION_META[region] ?? {
    label: region,
    location: region,
    hostname: `relay-${region}.atlify.com`,
    order: 99,
  };
  return {
    region,
    label: meta.label,
    location: meta.location,
    hostname: meta.hostname,
    url: `https://${meta.hostname}`,
    status: "unreachable",
    probe_ms: null,
    sampled_at: new Date().toISOString(),
    uptime_secs: 0,
    error: "No telemetry received yet",
    relay: {
      version: "1.7.0",
      running: false,
      auth_mode: "shared_token",
      active_clients: 0,
      accepts_total: 0,
      disconnects_total: 0,
      unique_client_keys: 0,
      bytes_sent_total: 0,
      bytes_recv_total: 0,
      packets_sent_total: 0,
      packets_dropped_total: 0,
      ratelimited_bytes_total: 0,
      ratelimited_conns_total: 0,
      qad_incoming_total: 0,
      qad_error_total: 0,
      per_client_mbps: 16,
      per_client_burst_mb: 10,
    },
    quota: {
      month_utc: new Date().toISOString().slice(0, 7),
      tx_bytes: 0,
      soft_limit_bytes: 900_000_000_000,
      aws_quota_bytes: 1_024_000_000_000,
      pct_soft: 0,
      pct_aws: 0,
      projected_30d_bytes: 0,
      peak_cap_mbps: 50,
      paused: false,
    },
    host: {
      cpu_pct: 0,
      load_1m: 0,
      mem_used_mb: 0,
      mem_total_mb: 0,
      relay_rss_mb: 0,
      max_fds: 0,
    },
    tls: {
      expires_at: null,
      days_left: null,
    },
    series: [],
    daily_history: [],
  };
}

export async function collectFleetSnapshot(): Promise<FleetSnapshot> {
  const now = Date.now();
  const byRegion = new Map<string, NodeSnapshot>();

  // Always show our primary regions even if a node hasn't reported yet
  for (const r of ["us-west-2", "eu-central-1"]) {
    byRegion.set(r, emptyPlaceholder(r));
  }

  try {
    const records = await scanNodeSnapshots();
    for (const rec of records) {
      const meta = REGION_META[rec.region] ?? {
        label: rec.region,
        location: rec.region,
        hostname: rec.snapshot.hostname || `relay-${rec.region}.atlify.com`,
        order: 99,
      };
      const ageMs = now - rec.receivedAt;
      const stale = ageMs > STALE_AFTER_MS;
      byRegion.set(rec.region, {
        ...rec.snapshot,
        label: meta.label,
        location: meta.location,
        status: stale ? "unreachable" : rec.snapshot.status,
        probe_ms: rec.snapshot.probe_ms ?? null,
        error: stale ? `Last heartbeat ${Math.round(ageMs / 1000)}s ago` : undefined,
        series_24h: rec.series24h.length > 0 ? rec.series24h : rec.snapshot.series,
        uptime_days: buildUptimeStrip(
          rec.uptimeDays,
          rec.snapshot.daily_history ?? [],
          !stale && rec.snapshot.status === "operational",
        ),
      });
    }
  } catch {
    // Return placeholders if DynamoDB is temporarily unreachable
  }

  const nodes = Array.from(byRegion.values()).sort(
    (a, b) =>
      (REGION_META[a.region]?.order ?? 99) - (REGION_META[b.region]?.order ?? 99) ||
      a.region.localeCompare(b.region),
  );

  const nodesOnline = nodes.filter((n) => n.status === "operational").length;
  const overallStatus: FleetSnapshot["overall_status"] =
    nodesOnline === nodes.length
      ? "operational"
      : nodesOnline > 0
        ? "degraded"
        : "outage";

  const totals = nodes.reduce(
    (acc, n) => {
      const latest = n.series[n.series.length - 1];
      acc.active_clients += n.relay.active_clients;
      acc.unique_client_keys += n.relay.unique_client_keys;
      acc.tx_bytes += n.quota.tx_bytes;
      acc.soft_limit_bytes += n.quota.soft_limit_bytes;
      acc.aws_quota_bytes += n.quota.aws_quota_bytes;
      acc.projected_30d_bytes += n.quota.projected_30d_bytes;
      acc.relayed_bytes_total +=
        n.relay.bytes_sent_total + n.relay.bytes_recv_total;
      acc.current_tx_bps += latest?.tx_bps ?? 0;
      acc.current_rx_bps += latest?.rx_bps ?? 0;
      acc.current_relayed_bps += latest?.relayed_bps ?? 0;
      acc.qad_incoming_total += n.relay.qad_incoming_total;
      acc.qad_error_total += n.relay.qad_error_total;
      acc.ratelimited_bytes_total += n.relay.ratelimited_bytes_total;
      return acc;
    },
    {
      nodes_online: nodesOnline,
      nodes_total: nodes.length,
      active_clients: 0,
      unique_client_keys: 0,
      tx_bytes: 0,
      soft_limit_bytes: 0,
      aws_quota_bytes: 0,
      projected_30d_bytes: 0,
      relayed_bytes_total: 0,
      current_tx_bps: 0,
      current_rx_bps: 0,
      current_relayed_bps: 0,
      qad_incoming_total: 0,
      qad_error_total: 0,
      ratelimited_bytes_total: 0,
    },
  );

  return {
    fetched_at: new Date().toISOString(),
    overall_status: overallStatus,
    totals,
    nodes,
  };
}
