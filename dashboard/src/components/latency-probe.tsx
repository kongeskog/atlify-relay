"use client";

import * as React from "react";
import { RefreshCw, Wifi } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import type { NodeSnapshot } from "@/lib/types";

interface LatencyProbeProps {
  nodes: NodeSnapshot[];
  onMeasured?: (rtts: Record<string, number | null>) => void;
}

async function measureNodeRtt(url: string): Promise<number | null> {
  const endpoint = `${url.replace(/\/$/, "")}/ping`;
  try {
    // Warm up TLS/HTTP connection once so RTT reflects steady-state round-trip
    await fetch(`${endpoint}?w=${Date.now()}`, {
      cache: "no-store",
      mode: "cors",
    });

    const samples: number[] = [];
    for (let i = 0; i < 2; i++) {
      const t0 = performance.now();
      const res = await fetch(`${endpoint}?t=${Date.now()}-${i}`, {
        cache: "no-store",
        mode: "cors",
      });
      if (res.ok) {
        samples.push(Math.round(performance.now() - t0));
      }
    }
    if (samples.length === 0) return null;
    return Math.min(...samples);
  } catch {
    return null;
  }
}

export function LatencyProbe({ nodes, onMeasured }: LatencyProbeProps) {
  const [rtts, setRtts] = React.useState<Record<string, number | null>>({});
  const [testing, setTesting] = React.useState(false);

  const nodeKey = nodes.map((n) => `${n.region}:${n.url}`).join(",");

  const runProbe = React.useCallback(async () => {
    if (nodes.length === 0) return;
    setTesting(true);
    const entries = await Promise.all(
      nodes.map(async (n) => [n.region, await measureNodeRtt(n.url)] as const),
    );
    const next: Record<string, number | null> = {};
    for (const [region, ms] of entries) {
      next[region] = ms;
    }
    setRtts(next);
    onMeasured?.(next);
    setTesting(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nodeKey, onMeasured]);

  React.useEffect(() => {
    runProbe();
  }, [runProbe]);

  const validRtts = nodes
    .map((n) => ({ node: n, ms: rtts[n.region] }))
    .filter((x): x is { node: NodeSnapshot; ms: number } => typeof x.ms === "number");

  const sorted = [...validRtts].sort((a, b) => a.ms - b.ms);
  const fastest = sorted[0];
  const second = sorted[1];
  const maxMs = Math.max(...validRtts.map((x) => x.ms), 120);

  return (
    <Card className="shadow-none">
      <CardContent className="flex flex-col gap-3 py-3.5 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-2.5">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border bg-muted/50 text-muted-foreground">
            <Wifi className="h-4 w-4" />
          </div>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-medium">Your Latency to Atlify Relays</span>
              {fastest && (
                <Badge
                  variant="secondary"
                  className="h-5 gap-1 bg-emerald-500/10 px-2 font-mono text-[10px] font-medium text-emerald-600 dark:text-emerald-400"
                >
                  Closest: {fastest.node.label} ({fastest.ms} ms)
                  {second ? ` · ${second.ms - fastest.ms} ms faster` : ""}
                </Badge>
              )}
            </div>
            <p className="text-xs text-muted-foreground">
              Measured directly from your browser via <code className="font-mono">/ping</code> ·
              never logged
            </p>
          </div>
        </div>

        <div className="flex flex-1 flex-wrap items-center justify-end gap-4 sm:max-w-lg">
          <div className="grid flex-1 grid-cols-1 gap-2 sm:grid-cols-2">
            {nodes.map((node) => {
              const ms = rtts[node.region];
              const isFastest = fastest?.node.region === node.region;
              const pct =
                typeof ms === "number"
                  ? Math.max(8, Math.min(100, (ms / maxMs) * 100))
                  : 0;
              return (
                <div key={node.region} className="space-y-1">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-medium">{node.label}</span>
                    <span
                      className={`font-mono tabular-nums ${
                        isFastest
                          ? "font-semibold text-emerald-600 dark:text-emerald-400"
                          : "text-muted-foreground"
                      }`}
                    >
                      {typeof ms === "number"
                        ? `${ms} ms`
                        : testing
                          ? "…"
                          : "—"}
                    </span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                    <div
                      className={`h-full rounded-full transition-all duration-300 ${
                        isFastest ? "bg-emerald-500" : "bg-sky-500/70"
                      }`}
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                </div>
              );
            })}
          </div>

          <Button
            variant="outline"
            size="sm"
            className="h-8 gap-1.5 px-2.5 text-xs"
            onClick={runProbe}
            disabled={testing}
          >
            <RefreshCw className={`h-3 w-3 ${testing ? "animate-spin" : ""}`} />
            Re-test
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
