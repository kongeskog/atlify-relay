"use client";

import * as React from "react";
import {
  Check,
  Copy,
  Pause,
  Play,
  RefreshCw,
} from "lucide-react";
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  XAxis,
  YAxis,
} from "recharts";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  type ChartConfig,
  ChartContainer,
  ChartLegend,
  ChartLegendContent,
  ChartTooltip,
  ChartTooltipContent,
} from "@/components/ui/chart";
import { Progress } from "@/components/ui/progress";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ThemeToggle } from "@/components/theme-toggle";
import { LatencyProbe } from "@/components/latency-probe";
import { RelayTopology } from "@/components/relay-topology";
import {
  type FleetSnapshot,
  type NodeSnapshot,
  type SeriesPoint,
  formatBps,
  formatBytes,
  formatUptime,
} from "@/lib/types";

const THROUGHPUT_CONFIG = {
  tx_kbps: { label: "Outbound", color: "var(--chart-1)" },
  rx_kbps: { label: "Inbound", color: "var(--chart-2)" },
  relayed_kbps: { label: "Relayed", color: "var(--chart-3)" },
} satisfies ChartConfig;

const CLIENTS_CONFIG = {
  active_clients: { label: "Active endpoints", color: "var(--chart-1)" },
} satisfies ChartConfig;

const RESOURCES_CONFIG = {
  cpu_pct: { label: "CPU %", color: "var(--chart-4)" },
  mem_pct: { label: "Memory %", color: "var(--chart-2)" },
} satisfies ChartConfig;

const HEALTH_CONFIG = {
  packets_sent_ps: { label: "Packets/s", color: "var(--chart-1)" },
  packets_dropped_ps: { label: "Dropped/s", color: "var(--chart-5)" },
  accepts_pm: { label: "Connects/min", color: "var(--chart-3)" },
} satisfies ChartConfig;

const DAILY_CONFIG = {
  us_mb: { label: "US West (MB/day)", color: "var(--chart-1)" },
  eu_mb: { label: "EU Central (MB/day)", color: "var(--chart-2)" },
} satisfies ChartConfig;

function formatAxisTime(ts: number): string {
  return new Date(ts).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
}

function StatusIndicator({
  status,
  label,
}: {
  status: NodeSnapshot["status"] | FleetSnapshot["overall_status"];
  label?: string;
}) {
  const dot =
    status === "operational"
      ? "bg-emerald-500"
      : status === "degraded" || status === "quota_paused"
        ? "bg-amber-500"
        : "bg-rose-500";
  const text =
    label ??
    (status === "operational"
      ? "Operational"
      : status === "quota_paused"
        ? "Quota paused"
        : status === "degraded"
          ? "Degraded"
          : "Unreachable");

  return (
    <span className="inline-flex items-center gap-2 text-xs font-medium text-foreground">
      <span className="relative flex h-2 w-2 shrink-0">
        {status === "operational" && (
          <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-60" />
        )}
        <span className={`relative inline-flex h-2 w-2 rounded-full ${dot}`} />
      </span>
      {text}
    </span>
  );
}

function findNearestPoint(series: SeriesPoint[], targetTs: number, maxGapMs: number): SeriesPoint | null {
  if (series.length === 0) return null;
  let lo = 0;
  let hi = series.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (series[mid].ts < targetTs) lo = mid + 1;
    else hi = mid;
  }
  let best = series[lo];
  let bestDiff = Math.abs(best.ts - targetTs);
  if (lo > 0) {
    const prev = series[lo - 1];
    const prevDiff = Math.abs(prev.ts - targetTs);
    if (prevDiff < bestDiff) {
      best = prev;
      bestDiff = prevDiff;
    }
  }
  return bestDiff <= maxGapMs ? best : null;
}

function buildMergedSeries(
  nodes: NodeSnapshot[],
  regionFilter: string,
  timeframe: "1h" | "24h",
) {
  const filtered =
    regionFilter === "all"
      ? nodes
      : nodes.filter((n) => n.region === regionFilter);

  const STEP_MS = timeframe === "24h" ? 300_000 : 15_000;
  const MAX_GAP_MS = timeframe === "24h" ? 480_000 : 25_000;

  // Sort each node's series and collect the unified bucket timeline.
  const perNode = filtered.map((node) => {
    const src =
      timeframe === "24h" && node.series_24h && node.series_24h.length > 0
        ? node.series_24h
        : node.series;
    return [...src].sort((a, b) => a.ts - b.ts);
  });

  const bucketSet = new Set<number>();
  for (const series of perNode) {
    for (const pt of series) {
      bucketSet.add(Math.round(pt.ts / STEP_MS) * STEP_MS);
    }
  }

  const timestamps = Array.from(bucketSet).sort((a, b) => a - b);

  return timestamps.map((ts) => {
    let active_clients = 0;
    let tx_bps = 0;
    let rx_bps = 0;
    let relayed_bps = 0;
    let cpu_sum = 0;
    let mem_sum = 0;
    let packets_sent_ps = 0;
    let packets_dropped_ps = 0;
    let accepts_pm = 0;
    let count = 0;

    // For each node, take its single nearest sample within ±25s so slight
    // sampling drift across regions never drops a node to 0 or double-counts it.
    for (const series of perNode) {
      const pt = findNearestPoint(series, ts, MAX_GAP_MS);
      if (!pt) continue;
      active_clients += pt.active_clients;
      tx_bps += pt.tx_bps;
      rx_bps += pt.rx_bps;
      relayed_bps += pt.relayed_bps;
      cpu_sum += pt.cpu_pct;
      mem_sum += pt.mem_pct;
      packets_sent_ps += pt.packets_sent_ps ?? 0;
      packets_dropped_ps += pt.packets_dropped_ps ?? 0;
      accepts_pm += pt.accepts_pm ?? 0;
      count += 1;
    }

    return {
      time: formatAxisTime(ts),
      ts,
      active_clients,
      tx_kbps: Number((tx_bps / 1000).toFixed(2)),
      rx_kbps: Number((rx_bps / 1000).toFixed(2)),
      relayed_kbps: Number((relayed_bps / 1000).toFixed(2)),
      cpu_pct: Number((cpu_sum / Math.max(count, 1)).toFixed(1)),
      mem_pct: Number((mem_sum / Math.max(count, 1)).toFixed(1)),
      packets_sent_ps: Number(packets_sent_ps.toFixed(2)),
      packets_dropped_ps: Number(packets_dropped_ps.toFixed(2)),
      accepts_pm: Number(accepts_pm.toFixed(2)),
    };
  });
}

function buildDailyHistory(nodes: NodeSnapshot[]) {
  const byDate = new Map<string, { date: string; us_mb: number; eu_mb: number }>();
  for (const node of nodes) {
    const sorted = [...node.daily_history].sort((a, b) => a.date.localeCompare(b.date));
    let prevMonth = "";
    let prevBytes = 0;
    for (const row of sorted) {
      const month = row.date.slice(0, 7);
      const deltaBytes =
        month === prevMonth && row.month_tx_bytes >= prevBytes
          ? row.month_tx_bytes - prevBytes
          : row.month_tx_bytes;
      prevMonth = month;
      prevBytes = row.month_tx_bytes;

      const entry = byDate.get(row.date) ?? { date: row.date, us_mb: 0, eu_mb: 0 };
      const mb = Number((deltaBytes / 1_000_000).toFixed(2));
      if (node.region.startsWith("us")) entry.us_mb = mb;
      else entry.eu_mb = mb;
      byDate.set(row.date, entry);
    }
  }
  return Array.from(byDate.values())
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(-14);
}

function niceCeil(value: number, minCeil: number): number {
  const v = Math.max(value, minCeil);
  const exp = Math.floor(Math.log10(v));
  const base = 10 ** exp;
  const frac = v / base;
  const nice = frac <= 1 ? 1 : frac <= 2 ? 2 : frac <= 5 ? 5 : 10;
  return nice * base;
}

export function RelayDashboard({ initialData }: { initialData: FleetSnapshot }) {
  const [data, setData] = React.useState<FleetSnapshot>(initialData);
  const [live, setLive] = React.useState(true);
  const [refreshing, setRefreshing] = React.useState(false);
  const [metricTab, setMetricTab] = React.useState<
    "throughput" | "clients" | "health" | "resources"
  >("throughput");
  const [timeframe, setTimeframe] = React.useState<"1h" | "24h">("1h");
  const [regionFilter, setRegionFilter] = React.useState<string>("all");
  const [lockScale, setLockScale] = React.useState(true);
  const [copiedHost, setCopiedHost] = React.useState<string | null>(null);
  const [browserRtts, setBrowserRtts] = React.useState<Record<string, number | null>>({});

  const fetchMetrics = React.useCallback(async () => {
    setRefreshing(true);
    try {
      const res = await fetch("/api/metrics", { cache: "no-store" });
      if (res.ok) {
        const next = (await res.json()) as FleetSnapshot;
        setData(next);
      }
    } catch {
      // keep last good snapshot
    } finally {
      setRefreshing(false);
    }
  }, []);

  React.useEffect(() => {
    if (!live) return;
    const id = setInterval(fetchMetrics, 10_000);
    return () => clearInterval(id);
  }, [live, fetchMetrics]);

  const allSeries = React.useMemo(
    () => buildMergedSeries(data.nodes, "all", timeframe),
    [data.nodes, timeframe],
  );
  const series = React.useMemo(
    () =>
      regionFilter === "all"
        ? allSeries
        : buildMergedSeries(data.nodes, regionFilter, timeframe),
    [allSeries, data.nodes, regionFilter, timeframe],
  );
  const dailyData = React.useMemo(() => buildDailyHistory(data.nodes), [data.nodes]);

  // Fixed fleet-wide Y-axis ceilings so switching All / US West / EU Central
  // keeps one consistent scale and never inflates quiet regions' noise.
  const yDomains = React.useMemo(() => {
    const ref = lockScale ? allSeries : series;
    const maxKbps = ref.reduce(
      (m, p) => Math.max(m, p.tx_kbps, p.rx_kbps, p.relayed_kbps),
      0,
    );
    const maxClients = ref.reduce((m, p) => Math.max(m, p.active_clients), 0);
    const maxHealth = ref.reduce(
      (m, p) => Math.max(m, p.packets_sent_ps, p.packets_dropped_ps, p.accepts_pm),
      0,
    );
    return {
      throughput: [0, niceCeil(maxKbps * 1.15, lockScale ? 10 : 1)] as [number, number],
      clients: [0, niceCeil(maxClients * 1.2, lockScale ? 10 : 2)] as [number, number],
      health: [0, niceCeil(maxHealth * 1.15, lockScale ? 10 : 2)] as [number, number],
    };
  }, [allSeries, series, lockScale]);

  const totalSoftPct =
    data.totals.soft_limit_bytes > 0
      ? (data.totals.tx_bytes / data.totals.soft_limit_bytes) * 100
      : 0;
  const qadTotal = data.totals.qad_incoming_total;
  const qadOkPct =
    qadTotal > 0
      ? (((qadTotal - data.totals.qad_error_total) / qadTotal) * 100).toFixed(1)
      : "100";

  const handleCopy = (url: string) => {
    navigator.clipboard?.writeText(url);
    setCopiedHost(url);
    setTimeout(() => setCopiedHost((c) => (c === url ? null : c)), 1500);
  };

  return (
    <div className="min-h-screen bg-background text-foreground">
      {/* Minimal shadcn Topbar */}
      <header className="sticky top-0 z-30 border-b bg-background/80 backdrop-blur-sm">
        <div className="mx-auto flex h-14 max-w-6xl items-center justify-between gap-4 px-4 sm:px-6">
          <div className="flex items-center gap-3">
            <span className="text-sm font-semibold tracking-tight">Atlify</span>
            <span className="text-muted-foreground/40">/</span>
            <span className="text-sm text-muted-foreground">Relay Status</span>
            <div className="hidden sm:block pl-1">
              <Badge variant="outline" className="h-6 rounded-full px-2.5 font-normal">
                <StatusIndicator
                  status={data.overall_status}
                  label={
                    data.overall_status === "operational"
                      ? "All systems operational"
                      : undefined
                  }
                />
              </Badge>
            </div>
          </div>

          <div className="flex items-center gap-1.5">
            <Button
              variant="ghost"
              size="sm"
              className="h-8 gap-1.5 px-2.5 text-xs text-muted-foreground hover:text-foreground"
              onClick={() => setLive((v) => !v)}
            >
              {live ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
              <span className="hidden sm:inline">{live ? "Live" : "Paused"}</span>
            </Button>

            <Button
              variant="ghost"
              size="icon"
              className="h-8 w-8 text-muted-foreground hover:text-foreground"
              onClick={fetchMetrics}
              disabled={refreshing}
              aria-label="Refresh metrics"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`} />
            </Button>

            <ThemeToggle />
          </div>
        </div>
      </header>

      <main className="mx-auto flex max-w-6xl flex-col gap-6 px-4 py-8 sm:px-6">
        {/* Page Heading */}
        <div className="flex flex-col gap-1 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight">Iroh Relay Cluster</h1>
            <p className="text-sm text-muted-foreground">
              End-to-end encrypted QUIC relay &amp; NAT traversal telemetry across{" "}
              {data.totals.nodes_total} regions.
            </p>
          </div>
          <p className="font-mono text-xs text-muted-foreground tabular-nums">
            Updated{" "}
            {new Date(data.fetched_at).toLocaleTimeString([], {
              hour: "2-digit",
              minute: "2-digit",
              second: "2-digit",
            })}
          </p>
        </div>

        {/* 4 Clean shadcn KPI Cards */}
        <section className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <Card className="gap-3 shadow-none">
            <CardHeader>
              <CardDescription>Active Endpoints</CardDescription>
              <CardTitle className="text-3xl font-semibold tabular-nums tracking-tight">
                {data.totals.active_clients}
              </CardTitle>
            </CardHeader>
            <CardContent className="mt-auto text-xs text-muted-foreground">
              {data.totals.unique_client_keys} unique keys · {data.totals.nodes_online}/
              {data.totals.nodes_total} regions online
            </CardContent>
          </Card>

          <Card className="gap-3 shadow-none">
            <CardHeader>
              <CardDescription>Monthly Egress</CardDescription>
              <CardTitle className="text-3xl font-semibold tabular-nums tracking-tight">
                {formatBytes(data.totals.tx_bytes)}
              </CardTitle>
            </CardHeader>
            <CardContent className="mt-auto flex flex-col gap-1.5 text-xs text-muted-foreground">
              <Progress value={Math.min(totalSoftPct, 100)} className="h-1 w-full" />
              <span className="tabular-nums">
                {totalSoftPct.toFixed(2)}% of {formatBytes(data.totals.soft_limit_bytes)} cutoff
              </span>
            </CardContent>
          </Card>

          <Card className="gap-3 shadow-none">
            <CardHeader>
              <CardDescription>Current Throughput</CardDescription>
              <CardTitle className="text-3xl font-semibold tabular-nums tracking-tight">
                {formatBps(data.totals.current_tx_bps)}
              </CardTitle>
            </CardHeader>
            <CardContent className="mt-auto text-xs text-muted-foreground tabular-nums">
              In {formatBps(data.totals.current_rx_bps)} · Relayed{" "}
              {formatBytes(data.totals.relayed_bytes_total)}
            </CardContent>
          </Card>

          <Card className="gap-3 shadow-none">
            <CardHeader>
              <CardDescription>NAT Traversal (QAD)</CardDescription>
              <CardTitle className="text-3xl font-semibold tabular-nums tracking-tight">
                {qadTotal}
              </CardTitle>
            </CardHeader>
            <CardContent className="mt-auto text-xs text-muted-foreground tabular-nums">
              {qadOkPct}% success · {formatBytes(data.totals.ratelimited_bytes_total)} throttled
            </CardContent>
          </Card>
        </section>

        {/* Live Animated Iroh Relay Topology & World Map */}
        <RelayTopology
          data={data}
          regionFilter={regionFilter}
          onSelectRegion={setRegionFilter}
          browserRtts={browserRtts}
        />

        {/* Client-side Live Browser RTT Probe */}
        <LatencyProbe nodes={data.nodes} onMeasured={setBrowserRtts} />

        {/* Full-Width Interactive Area Chart (shadcn dashboard-01 style) */}
        <Card className="shadow-none">
          <CardHeader className="flex flex-col gap-4 border-b pb-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="space-y-1">
              <CardTitle className="text-base font-medium">Realtime Telemetry</CardTitle>
              <CardDescription>
                {timeframe === "1h"
                  ? "Rolling 60-minute window sampled every 15 seconds"
                  : "Rolling 24-hour window aggregated in 5-minute buckets"}
              </CardDescription>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <Tabs
                value={metricTab}
                onValueChange={(v) => setMetricTab(v as typeof metricTab)}
              >
                <TabsList className="h-8">
                  <TabsTrigger value="throughput" className="text-xs px-2.5">
                    Throughput
                  </TabsTrigger>
                  <TabsTrigger value="clients" className="text-xs px-2.5">
                    Clients
                  </TabsTrigger>
                  <TabsTrigger value="health" className="text-xs px-2.5">
                    Health
                  </TabsTrigger>
                  <TabsTrigger value="resources" className="text-xs px-2.5">
                    Resources
                  </TabsTrigger>
                </TabsList>
              </Tabs>

              <Tabs
                value={timeframe}
                onValueChange={(v) => setTimeframe(v as "1h" | "24h")}
              >
                <TabsList className="h-8">
                  <TabsTrigger value="1h" className="text-xs px-2.5">
                    1h
                  </TabsTrigger>
                  <TabsTrigger value="24h" className="text-xs px-2.5">
                    24h
                  </TabsTrigger>
                </TabsList>
              </Tabs>

              <Tabs value={regionFilter} onValueChange={setRegionFilter}>
                <TabsList className="h-8">
                  <TabsTrigger value="all" className="text-xs px-2.5">
                    All
                  </TabsTrigger>
                  {data.nodes.map((n) => (
                    <TabsTrigger key={n.region} value={n.region} className="text-xs px-2.5">
                      {n.label}
                    </TabsTrigger>
                  ))}
                </TabsList>
              </Tabs>

              {regionFilter !== "all" && metricTab !== "resources" && (
                <Button
                  variant={lockScale ? "secondary" : "outline"}
                  size="sm"
                  className="h-8 px-2.5 font-mono text-[11px]"
                  onClick={() => setLockScale((v) => !v)}
                  title="Lock Y-axis to fleet scale for apples-to-apples regional comparison, or auto-zoom to this region"
                >
                  {lockScale ? "Scale: Fleet" : "Scale: Zoom"}
                </Button>
              )}
            </div>
          </CardHeader>

          <CardContent className="pt-6">
            {metricTab === "throughput" && (
              <ChartContainer config={THROUGHPUT_CONFIG} className="h-[260px] w-full">
                <AreaChart data={series} margin={{ left: 0, right: 8, top: 8, bottom: 0 }}>
                  <defs>
                    <linearGradient id="gTx" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="var(--color-tx_kbps)" stopOpacity={0.28} />
                      <stop offset="95%" stopColor="var(--color-tx_kbps)" stopOpacity={0.01} />
                    </linearGradient>
                    <linearGradient id="gRx" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="var(--color-rx_kbps)" stopOpacity={0.22} />
                      <stop offset="95%" stopColor="var(--color-rx_kbps)" stopOpacity={0.01} />
                    </linearGradient>
                    <linearGradient id="gRel" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="var(--color-relayed_kbps)" stopOpacity={0.22} />
                      <stop offset="95%" stopColor="var(--color-relayed_kbps)" stopOpacity={0.01} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid vertical={false} strokeDasharray="3 3" />
                  <XAxis
                    dataKey="time"
                    tickLine={false}
                    axisLine={false}
                    tickMargin={10}
                    minTickGap={40}
                  />
                  <YAxis
                    tickLine={false}
                    axisLine={false}
                    width={60}
                    domain={yDomains.throughput}
                    tickFormatter={(v) => `${v} KB/s`}
                  />
                  <ChartTooltip content={<ChartTooltipContent indicator="dot" />} />
                  <ChartLegend content={<ChartLegendContent />} />
                  <Area
                    dataKey="tx_kbps"
                    type="monotone"
                    fill="url(#gTx)"
                    stroke="var(--color-tx_kbps)"
                    strokeWidth={1.75}
                    isAnimationActive={false}
                  />
                  <Area
                    dataKey="rx_kbps"
                    type="monotone"
                    fill="url(#gRx)"
                    stroke="var(--color-rx_kbps)"
                    strokeWidth={1.75}
                    isAnimationActive={false}
                  />
                  <Area
                    dataKey="relayed_kbps"
                    type="monotone"
                    fill="url(#gRel)"
                    stroke="var(--color-relayed_kbps)"
                    strokeWidth={1.75}
                    isAnimationActive={false}
                  />
                </AreaChart>
              </ChartContainer>
            )}

            {metricTab === "clients" && (
              <ChartContainer config={CLIENTS_CONFIG} className="h-[260px] w-full">
                <AreaChart data={series} margin={{ left: 0, right: 8, top: 8, bottom: 0 }}>
                  <defs>
                    <linearGradient id="gClients" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="var(--color-active_clients)" stopOpacity={0.28} />
                      <stop offset="95%" stopColor="var(--color-active_clients)" stopOpacity={0.01} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid vertical={false} strokeDasharray="3 3" />
                  <XAxis
                    dataKey="time"
                    tickLine={false}
                    axisLine={false}
                    tickMargin={10}
                    minTickGap={40}
                  />
                  <YAxis
                    tickLine={false}
                    axisLine={false}
                    width={60}
                    domain={yDomains.clients}
                    allowDecimals={false}
                    tickFormatter={(v) => `${v} peers`}
                  />
                  <ChartTooltip content={<ChartTooltipContent indicator="line" />} />
                  <Area
                    dataKey="active_clients"
                    type="stepAfter"
                    fill="url(#gClients)"
                    stroke="var(--color-active_clients)"
                    strokeWidth={1.75}
                    isAnimationActive={false}
                  />
                </AreaChart>
              </ChartContainer>
            )}

            {metricTab === "health" && (
              <ChartContainer config={HEALTH_CONFIG} className="h-[260px] w-full">
                <AreaChart data={series} margin={{ left: 0, right: 8, top: 8, bottom: 0 }}>
                  <defs>
                    <linearGradient id="gPktsSent" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="var(--color-packets_sent_ps)" stopOpacity={0.28} />
                      <stop offset="95%" stopColor="var(--color-packets_sent_ps)" stopOpacity={0.01} />
                    </linearGradient>
                    <linearGradient id="gPktsDrop" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="var(--color-packets_dropped_ps)" stopOpacity={0.28} />
                      <stop offset="95%" stopColor="var(--color-packets_dropped_ps)" stopOpacity={0.01} />
                    </linearGradient>
                    <linearGradient id="gAccepts" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="var(--color-accepts_pm)" stopOpacity={0.22} />
                      <stop offset="95%" stopColor="var(--color-accepts_pm)" stopOpacity={0.01} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid vertical={false} strokeDasharray="3 3" />
                  <XAxis
                    dataKey="time"
                    tickLine={false}
                    axisLine={false}
                    tickMargin={10}
                    minTickGap={40}
                  />
                  <YAxis
                    tickLine={false}
                    axisLine={false}
                    width={60}
                    domain={yDomains.health}
                    tickFormatter={(v) => `${v}/s`}
                  />
                  <ChartTooltip content={<ChartTooltipContent indicator="dot" />} />
                  <ChartLegend content={<ChartLegendContent />} />
                  <Area
                    dataKey="packets_sent_ps"
                    type="monotone"
                    fill="url(#gPktsSent)"
                    stroke="var(--color-packets_sent_ps)"
                    strokeWidth={1.75}
                    isAnimationActive={false}
                  />
                  <Area
                    dataKey="packets_dropped_ps"
                    type="monotone"
                    fill="url(#gPktsDrop)"
                    stroke="var(--color-packets_dropped_ps)"
                    strokeWidth={1.75}
                    isAnimationActive={false}
                  />
                  <Area
                    dataKey="accepts_pm"
                    type="monotone"
                    fill="url(#gAccepts)"
                    stroke="var(--color-accepts_pm)"
                    strokeWidth={1.5}
                    isAnimationActive={false}
                  />
                </AreaChart>
              </ChartContainer>
            )}

            {metricTab === "resources" && (
              <ChartContainer config={RESOURCES_CONFIG} className="h-[260px] w-full">
                <AreaChart data={series} margin={{ left: 0, right: 8, top: 8, bottom: 0 }}>
                  <defs>
                    <linearGradient id="gCpu" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="var(--color-cpu_pct)" stopOpacity={0.26} />
                      <stop offset="95%" stopColor="var(--color-cpu_pct)" stopOpacity={0.01} />
                    </linearGradient>
                    <linearGradient id="gMem" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="var(--color-mem_pct)" stopOpacity={0.22} />
                      <stop offset="95%" stopColor="var(--color-mem_pct)" stopOpacity={0.01} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid vertical={false} strokeDasharray="3 3" />
                  <XAxis
                    dataKey="time"
                    tickLine={false}
                    axisLine={false}
                    tickMargin={10}
                    minTickGap={40}
                  />
                  <YAxis
                    tickLine={false}
                    axisLine={false}
                    width={60}
                    domain={[0, 100]}
                    tickFormatter={(v) => `${v}%`}
                  />
                  <ChartTooltip content={<ChartTooltipContent indicator="dot" />} />
                  <ChartLegend content={<ChartLegendContent />} />
                  <Area
                    dataKey="cpu_pct"
                    type="monotone"
                    fill="url(#gCpu)"
                    stroke="var(--color-cpu_pct)"
                    strokeWidth={1.75}
                    isAnimationActive={false}
                  />
                  <Area
                    dataKey="mem_pct"
                    type="monotone"
                    fill="url(#gMem)"
                    stroke="var(--color-mem_pct)"
                    strokeWidth={1.75}
                    isAnimationActive={false}
                  />
                </AreaChart>
              </ChartContainer>
            )}
          </CardContent>
        </Card>

        {/* Bottom Split: Regional Nodes + Monthly Quota & Guardrails */}
        <section className="grid gap-6 lg:grid-cols-5">
          {/* Regional Nodes */}
          <Card className="shadow-none lg:col-span-3">
            <CardHeader className="border-b pb-4">
              <CardTitle className="text-base font-medium">Relay Nodes</CardTitle>
              <CardDescription>
                Live regional health, TLS expiry, and per-node bandwidth quotas
              </CardDescription>
            </CardHeader>
            <CardContent className="divide-y p-0">
              {data.nodes.map((node) => (
                <div key={node.region} className="space-y-4 p-6">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="space-y-1">
                      <div className="flex items-center gap-2">
                        <span className="text-sm font-medium">
                          {node.label} · {node.location}
                        </span>
                        <span className="font-mono text-xs text-muted-foreground">
                          {node.region}
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={() => handleCopy(node.url)}
                        className="inline-flex items-center gap-1.5 font-mono text-xs text-muted-foreground transition-colors hover:text-foreground"
                      >
                        {node.url}
                        {copiedHost === node.url ? (
                          <Check className="h-3 w-3 text-emerald-500" />
                        ) : (
                          <Copy className="h-3 w-3 opacity-60" />
                        )}
                      </button>
                    </div>
                    <div className="flex items-center gap-3">
                      {node.probe_ms !== null && (
                        <span className="font-mono text-xs text-muted-foreground tabular-nums">
                          {node.probe_ms} ms
                        </span>
                      )}
                      <StatusIndicator status={node.status} />
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-x-6 gap-y-2 text-xs sm:grid-cols-4">
                    <div>
                      <div className="text-muted-foreground">Active / Keys</div>
                      <div className="mt-0.5 font-mono font-medium tabular-nums">
                        {node.relay.active_clients} / {node.relay.unique_client_keys}
                      </div>
                    </div>
                    <div>
                      <div className="text-muted-foreground">CPU / Relay RAM</div>
                      <div className="mt-0.5 font-mono font-medium tabular-nums">
                        {node.host.cpu_pct.toFixed(1)}% · {node.host.relay_rss_mb.toFixed(1)} MB
                      </div>
                    </div>
                    <div>
                      <div className="text-muted-foreground">TLS Cert</div>
                      <div className="mt-0.5 font-mono font-medium tabular-nums">
                        {node.tls.days_left ?? "—"} days
                      </div>
                    </div>
                    <div>
                      <div className="text-muted-foreground">Uptime · v{node.relay.version}</div>
                      <div className="mt-0.5 font-mono font-medium tabular-nums">
                        {formatUptime(node.uptime_secs)}
                      </div>
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-muted-foreground">Monthly egress</span>
                      <span className="font-mono text-muted-foreground tabular-nums">
                        {formatBytes(node.quota.tx_bytes)} / 900 GB ({node.quota.pct_soft.toFixed(2)}%)
                      </span>
                    </div>
                    <Progress value={Math.min(node.quota.pct_soft, 100)} className="h-1.5" />
                  </div>

                  {node.uptime_days && node.uptime_days.length > 0 && (() => {
                    const tracked = node.uptime_days.filter((d) => d.total > 0);
                    const okSum = tracked.reduce((s, d) => s + d.ok, 0);
                    const totSum = tracked.reduce((s, d) => s + d.total, 0);
                    const overallPct =
                      totSum > 0 ? ((okSum / totSum) * 100).toFixed(2) : "100.00";
                    return (
                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between text-xs">
                          <span className="text-muted-foreground">30-day uptime</span>
                          <span className="font-mono text-emerald-600 tabular-nums dark:text-emerald-400">
                            {overallPct}%
                          </span>
                        </div>
                        <div
                          className="flex h-4 items-stretch gap-[3px]"
                          aria-label={`30-day uptime for ${node.label}`}
                        >
                          {node.uptime_days.map((day) => {
                            const barColor =
                              day.pct === null
                                ? "bg-muted"
                                : day.pct >= 99
                                  ? "bg-emerald-500/85 hover:bg-emerald-400"
                                  : day.pct >= 95
                                    ? "bg-amber-500/85 hover:bg-amber-400"
                                    : "bg-rose-500/85 hover:bg-rose-400";
                            const tip =
                              day.pct === null
                                ? `${day.date} · No data`
                                : `${day.date} · ${day.pct}% operational (${day.ok}/${day.total} checks)`;
                            return (
                              <span
                                key={day.date}
                                title={tip}
                                className={`flex-1 rounded-[2px] transition-colors ${barColor}`}
                              />
                            );
                          })}
                        </div>
                        <div className="flex items-center justify-between font-mono text-[10px] text-muted-foreground">
                          <span>30 days ago</span>
                          <span>Today</span>
                        </div>
                      </div>
                    );
                  })()}
                </div>
              ))}
            </CardContent>
          </Card>

          {/* Daily Egress & Guardrails */}
          <Card className="shadow-none lg:col-span-2">
            <CardHeader className="border-b pb-4">
              <CardTitle className="text-base font-medium">Daily Usage &amp; Burn Rate</CardTitle>
              <CardDescription>
                Daily egress delta &amp; 30-day projection ({data.nodes[0]?.quota.month_utc})
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-5 pt-6">
              <ChartContainer config={DAILY_CONFIG} className="h-[150px] w-full">
                <BarChart data={dailyData} margin={{ left: 0, right: 0, top: 4, bottom: 0 }}>
                  <CartesianGrid vertical={false} strokeDasharray="3 3" />
                  <XAxis
                    dataKey="date"
                    tickLine={false}
                    axisLine={false}
                    tickFormatter={(d: string) => d.slice(5)}
                  />
                  <YAxis
                    tickLine={false}
                    axisLine={false}
                    width={44}
                    tickFormatter={(v) => `${v} MB`}
                  />
                  <ChartTooltip content={<ChartTooltipContent />} />
                  <ChartLegend content={<ChartLegendContent />} />
                  <Bar
                    dataKey="us_mb"
                    fill="var(--color-us_mb)"
                    radius={[4, 4, 0, 0]}
                    isAnimationActive={false}
                  />
                  <Bar
                    dataKey="eu_mb"
                    fill="var(--color-eu_mb)"
                    radius={[4, 4, 0, 0]}
                    isAnimationActive={false}
                  />
                </BarChart>
              </ChartContainer>

              {/* 30-Day Burn-Rate Projection */}
              {(() => {
                const projPct =
                  data.totals.soft_limit_bytes > 0
                    ? (data.totals.projected_30d_bytes / data.totals.soft_limit_bytes) * 100
                    : 0;
                return (
                  <div className="space-y-1.5 rounded-lg border bg-muted/30 p-3 text-xs">
                    <div className="flex items-center justify-between">
                      <span className="font-medium">Projected 30-day pace</span>
                      <span className="font-mono font-medium tabular-nums">
                        {formatBytes(data.totals.projected_30d_bytes)} /{" "}
                        {formatBytes(data.totals.soft_limit_bytes)}
                      </span>
                    </div>
                    <Progress value={Math.min(projPct, 100)} className="h-1.5" />
                    <div className="flex items-center justify-between text-[11px] text-muted-foreground tabular-nums">
                      <span>{projPct.toFixed(2)}% of auto-cutoff</span>
                      <span>AWS free pool: {formatBytes(data.totals.aws_quota_bytes)}</span>
                    </div>
                  </div>
                );
              })()}

              <dl className="divide-y text-xs">
                <div className="flex items-center justify-between py-2.5">
                  <dt className="text-muted-foreground">Access control</dt>
                  <dd className="font-mono font-medium">Per-app bearer token</dd>
                </div>
                <div className="flex items-center justify-between py-2.5">
                  <dt className="text-muted-foreground">Per-client limit</dt>
                  <dd className="font-mono font-medium">2 MiB/s · 10 MiB burst</dd>
                </div>
                <div className="flex items-center justify-between py-2.5">
                  <dt className="text-muted-foreground">Host rate ceiling</dt>
                  <dd className="font-mono font-medium">50 Mbit/s · TCP BBR</dd>
                </div>
                <div className="flex items-center justify-between py-2.5">
                  <dt className="text-muted-foreground">Monthly auto-cutoff</dt>
                  <dd className="font-mono font-medium">900 GB / node (1 TB AWS)</dd>
                </div>
                <div className="flex items-center justify-between py-2.5">
                  <dt className="text-muted-foreground">Discovery TXT</dt>
                  <dd className="font-mono font-medium">
                    <button
                      type="button"
                      onClick={() => handleCopy("relays.atlify.com")}
                      className="inline-flex items-center gap-1.5 transition-colors hover:text-foreground"
                      title="Copy DNS TXT discovery hostname"
                    >
                      relays.atlify.com
                      {copiedHost === "relays.atlify.com" ? (
                        <Check className="h-3 w-3 text-emerald-500" />
                      ) : (
                        <Copy className="h-3 w-3 opacity-60" />
                      )}
                    </button>
                  </dd>
                </div>
              </dl>
            </CardContent>
          </Card>
        </section>
      </main>

      <footer className="mt-8 border-t">
        <div className="mx-auto flex max-w-6xl flex-col items-center justify-between gap-2 px-4 py-6 text-xs text-muted-foreground sm:flex-row sm:px-6">
          <span>End-to-end TLS 1.3 encrypted QUIC · Aggregate operational metrics only</span>
          <div className="flex items-center gap-4 font-mono">
            <a
              href="/api/badge.svg"
              target="_blank"
              rel="noreferrer"
              className="hover:text-foreground"
            >
              badge.svg
            </a>
            <a
              href="https://github.com/kongeskog/atlify-relay"
              target="_blank"
              rel="noreferrer"
              className="hover:text-foreground"
            >
              kongeskog/atlify-relay
            </a>
          </div>
        </div>
      </footer>
    </div>
  );
}
