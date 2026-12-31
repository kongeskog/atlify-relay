export interface SeriesPoint {
  ts: number;
  active_clients: number;
  tx_bps: number;
  rx_bps: number;
  relayed_bps: number;
  cpu_pct: number;
  mem_pct: number;
  packets_sent_ps?: number;
  packets_dropped_ps?: number;
  accepts_pm?: number;
}

export interface UptimeDay {
  date: string;
  ok: number;
  total: number;
  pct: number | null;
}

export interface DailyHistoryRow {
  date: string;
  month_tx_bytes: number;
  relay_sent_bytes: number;
  relay_recv_bytes: number;
  unique_clients: number;
}

export interface NodeSnapshot {
  region: string;
  label: string;
  location: string;
  hostname: string;
  url: string;
  status: "operational" | "degraded" | "quota_paused" | "unreachable";
  probe_ms: number | null;
  sampled_at: string;
  uptime_secs: number;
  error?: string;
  relay: {
    version: string;
    running: boolean;
    auth_mode: string;
    active_clients: number;
    accepts_total: number;
    disconnects_total: number;
    unique_client_keys: number;
    bytes_sent_total: number;
    bytes_recv_total: number;
    packets_sent_total: number;
    packets_dropped_total: number;
    ratelimited_bytes_total: number;
    ratelimited_conns_total: number;
    qad_incoming_total: number;
    qad_error_total: number;
    per_client_mbps: number;
    per_client_burst_mb: number;
  };
  quota: {
    month_utc: string;
    tx_bytes: number;
    soft_limit_bytes: number;
    aws_quota_bytes: number;
    pct_soft: number;
    pct_aws: number;
    projected_30d_bytes: number;
    peak_cap_mbps: number;
    paused: boolean;
  };
  host: {
    cpu_pct: number;
    load_1m: number;
    mem_used_mb: number;
    mem_total_mb: number;
    relay_rss_mb: number;
    max_fds: number;
  };
  tls: {
    expires_at: string | null;
    days_left: number | null;
  };
  series: SeriesPoint[];
  series_24h?: SeriesPoint[];
  daily_history: DailyHistoryRow[];
  uptime_days?: UptimeDay[];
}

export interface FleetSnapshot {
  fetched_at: string;
  overall_status: "operational" | "degraded" | "outage";
  totals: {
    nodes_online: number;
    nodes_total: number;
    active_clients: number;
    unique_client_keys: number;
    tx_bytes: number;
    soft_limit_bytes: number;
    aws_quota_bytes: number;
    projected_30d_bytes: number;
    relayed_bytes_total: number;
    current_tx_bps: number;
    current_rx_bps: number;
    current_relayed_bps: number;
    qad_incoming_total: number;
    qad_error_total: number;
    ratelimited_bytes_total: number;
  };
  nodes: NodeSnapshot[];
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let i = 0;
  while (value >= 1000 && i < units.length - 1) {
    value /= 1000;
    i++;
  }
  return `${value >= 100 || i === 0 ? value.toFixed(0) : value.toFixed(2)} ${units[i]}`;
}

export function formatBps(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return "0 B/s";
  const units = ["B/s", "KB/s", "MB/s", "GB/s"];
  let value = bytesPerSec;
  let i = 0;
  while (value >= 1000 && i < units.length - 1) {
    value /= 1000;
    i++;
  }
  return `${value >= 100 || i === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[i]}`;
}

export function formatUptime(secs: number): string {
  if (!secs || secs <= 0) return "—";
  const d = Math.floor(secs / 86400);
  const h = Math.floor((secs % 86400) / 3600);
  const m = Math.floor((secs % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

export function formatShortTime(ts: number): string {
  return new Date(ts).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}
