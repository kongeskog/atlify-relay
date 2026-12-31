"use client";

import * as React from "react";
import { Card } from "@/components/ui/card";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { type FleetSnapshot, type NodeSnapshot, formatBps } from "@/lib/types";
import { REGION_COORDS, WORLD_DOTS, projectLatLon } from "@/lib/world-dots";

type VizMode = "live" | "map" | "lifecycle";

interface RelayTopologyProps {
  data: FleetSnapshot;
  regionFilter: string;
  onSelectRegion: (region: string) => void;
  browserRtts?: Record<string, number | null>;
}

const LIFECYCLE_PHASES = [
  {
    id: 0,
    label: "1. Relay Handshake",
    badge: "RELAYED · TLS 1.3",
    color: "#38bdf8",
    caption:
      "Endpoints connect through the closest Atlify relay over end-to-end encrypted QUIC while exchanging signed peer addresses.",
    duration: 4200,
  },
  {
    id: 1,
    label: "2. QAD Hole-Punch",
    badge: "QAD · HOLE-PUNCHING",
    color: "#fbbf24",
    caption:
      "Relays report observed external UDP ports (7842/udp) so both peers fire simultaneous NAT traversal probes with zero interruption.",
    duration: 3600,
  },
  {
    id: 2,
    label: "3. Direct QUIC",
    badge: "DIRECT P2P · QUIC",
    color: "#34d399",
    caption:
      "A direct peer-to-peer QUIC tunnel locks in across both NATs. The Atlify relay drops to standby while traffic streams device-to-device.",
    duration: 4600,
  },
] as const;

function nodeStatusColor(status: NodeSnapshot["status"] | undefined): string {
  if (status === "operational") return "#34d399";
  if (status === "degraded" || status === "quota_paused") return "#fbbf24";
  return "#f87171";
}

function nodeStatusBorder(
  status: NodeSnapshot["status"] | undefined,
  selected: boolean,
  active: boolean,
): string {
  if (selected) return "#38bdf8";
  if (status === "unreachable") return "#7f1d1d";
  if (status === "degraded" || status === "quota_paused") return "#78350f";
  return active ? "#1d4ed8" : "#243045";
}

function latestThroughputBps(node: NodeSnapshot | undefined): number {
  if (!node || node.series.length === 0) return 0;
  const last = node.series[node.series.length - 1];
  return (last.tx_bps || 0) + (last.rx_bps || 0);
}

export function RelayTopology({
  data,
  regionFilter,
  onSelectRegion,
  browserRtts = {},
}: RelayTopologyProps) {
  const [mode, setMode] = React.useState<VizMode>("live");
  const [phase, setPhase] = React.useState<number>(0);
  const autoCycleRef = React.useRef<boolean>(true);
  const phaseStartRef = React.useRef<number>(0);

  const svgRef = React.useRef<SVGSVGElement | null>(null);
  const packetLayerRef = React.useRef<SVGGElement | null>(null);

  const usNode =
    data.nodes.find((n) => n.region === "us-west-2") ?? data.nodes[0];
  const euNode =
    data.nodes.find((n) => n.region === "eu-central-1") ?? data.nodes[1];

  const usActive = (usNode?.relay.active_clients ?? 0) > 0;
  const euActive = (euNode?.relay.active_clients ?? 0) > 0;
  const usOk = usNode?.status === "operational";
  const euOk = euNode?.status === "operational";

  const usBps = latestThroughputBps(usNode);
  const euBps = latestThroughputBps(euNode);

  const qadTotal = data.totals.qad_incoming_total;
  const qadOkPct =
    qadTotal > 0
      ? (
          ((qadTotal - data.totals.qad_error_total) / qadTotal) *
          100
        ).toFixed(1)
      : "100.0";

  // Precompute projected coordinates for all active nodes on the world map
  const mapNodes = React.useMemo(
    () =>
      data.nodes.map((node) => {
        const coord = REGION_COORDS[node.region] ?? {
          lat: 20,
          lon: 0,
          shortName: node.label,
        };
        const pt = projectLatLon(coord.lat, coord.lon);
        return { node, coord, x: pt.x, y: pt.y };
      }),
    [data.nodes],
  );

  // Great-circle style arc between Oregon and Frankfurt on the World Map
  const mapArcPath = React.useMemo(() => {
    if (mapNodes.length < 2) return "";
    const a = mapNodes[0];
    const b = mapNodes[1];
    const midX = (a.x + b.x) / 2;
    const midY = Math.min(a.y, b.y) - 52;
    return `M ${a.x} ${a.y} Q ${midX.toFixed(1)} ${midY.toFixed(1)}, ${b.x} ${b.y}`;
  }, [mapNodes]);

  const animStateRef = React.useRef({
    mode,
    phase,
    usOk,
    euOk,
    usActive,
    euActive,
    usClients: usNode?.relay.active_clients ?? 0,
    euClients: euNode?.relay.active_clients ?? 0,
    usBps,
    euBps,
    regionFilter,
  });

  React.useEffect(() => {
    animStateRef.current = {
      mode,
      phase,
      usOk,
      euOk,
      usActive,
      euActive,
      usClients: usNode?.relay.active_clients ?? 0,
      euClients: euNode?.relay.active_clients ?? 0,
      usBps,
      euBps,
      regionFilter,
    };
  }, [
    mode,
    phase,
    usOk,
    euOk,
    usActive,
    euActive,
    usNode?.relay.active_clients,
    euNode?.relay.active_clients,
    usBps,
    euBps,
    regionFilter,
  ]);

  React.useEffect(() => {
    const svg = svgRef.current;
    const layer = packetLayerRef.current;
    if (!svg || !layer) return;

    const reducedMotion = window.matchMedia(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    if (reducedMotion) {
      autoCycleRef.current = false;
      return;
    }

    const svgNS = "http://www.w3.org/2000/svg";
    const getPath = (id: string) =>
      svg.querySelector(`#${id}`) as SVGPathElement | null;

    const POOL_SIZE = 22;
    const dots: SVGCircleElement[] = [];
    while (layer.firstChild) layer.removeChild(layer.firstChild);
    for (let i = 0; i < POOL_SIZE; i++) {
      const c = document.createElementNS(svgNS, "circle");
      c.setAttribute("r", "3.2");
      c.setAttribute("opacity", "0");
      layer.appendChild(c);
      dots.push(c);
    }

    const place = (
      idx: number,
      path: SVGPathElement | null,
      t: number,
      color: string,
      filter: string,
      radius = 3.2,
      opacity = 1,
    ) => {
      if (!path || idx >= dots.length) return;
      const len = path.getTotalLength();
      if (len <= 0) return;
      const clamped = ((t % 1) + 1) % 1;
      const pt = path.getPointAtLength(clamped * len);
      const el = dots[idx];
      el.setAttribute("cx", pt.x.toFixed(1));
      el.setAttribute("cy", pt.y.toFixed(1));
      el.setAttribute("r", String(radius));
      el.setAttribute("fill", color);
      el.setAttribute("filter", filter);
      el.setAttribute("opacity", opacity.toFixed(2));
    };

    phaseStartRef.current = performance.now();
    let rafId = 0;

    const tick = (now: number) => {
      const st = animStateRef.current;

      if (st.mode === "lifecycle" && autoCycleRef.current) {
        const curDur = LIFECYCLE_PHASES[st.phase]?.duration ?? 4200;
        if (now - phaseStartRef.current > curDur) {
          phaseStartRef.current = now;
          const next = (st.phase + 1) % LIFECYCLE_PHASES.length;
          animStateRef.current.phase = next;
          setPhase(next);
        }
      }

      const sec = now / 1000;
      const pulsePhase = (sec * 0.55) % 1;
      const pulseR = (4 + pulsePhase * 9).toFixed(1);
      const pulseOp = ((1 - pulsePhase) * 0.55).toFixed(2);

      for (const d of dots) d.setAttribute("opacity", "0");
      let cursor = 0;

      if (st.mode === "map") {
        // Animate world map sonar rings & transatlantic great-circle packets
        const mHalo0 = svg.querySelector("#mapHalo0") as SVGCircleElement | null;
        const mHalo1 = svg.querySelector("#mapHalo1") as SVGCircleElement | null;
        const mapPulseR = (5 + pulsePhase * 16).toFixed(1);
        if (mHalo0) {
          mHalo0.setAttribute("r", st.usOk ? mapPulseR : "5");
          mHalo0.setAttribute("opacity", st.usOk ? pulseOp : "0");
        }
        if (mHalo1) {
          mHalo1.setAttribute("r", st.euOk ? mapPulseR : "5");
          mHalo1.setAttribute("opacity", st.euOk ? pulseOp : "0");
        }

        const pArc = getPath("pMapArc");
        if (pArc && st.usOk && st.euOk) {
          place(cursor++, pArc, sec * 0.28, "#38bdf8", "url(#glowCyan)", 3.4, 0.95);
          place(
            cursor++,
            pArc,
            1 - ((sec * 0.24 + 0.5) % 1),
            "#34d399",
            "url(#glowGreen)",
            3.2,
            0.9,
          );
        }

        // Subtle regional feeder arcs into Oregon & Frankfurt
        const pFeedUs = getPath("pMapFeedUs");
        const pFeedEu = getPath("pMapFeedEu");
        if (pFeedUs && st.usOk) {
          place(
            cursor++,
            pFeedUs,
            sec * 0.34,
            "#38bdf8",
            "url(#glowCyan)",
            st.usActive ? 3.1 : 2.3,
            st.usActive ? 0.9 : 0.35,
          );
        }
        if (pFeedEu && st.euOk) {
          place(
            cursor++,
            pFeedEu,
            sec * 0.32 + 0.35,
            "#38bdf8",
            "url(#glowCyan)",
            st.euActive ? 3.1 : 2.3,
            st.euActive ? 0.9 : 0.35,
          );
        }

        rafId = requestAnimationFrame(tick);
        return;
      }

      const haloUs = svg.querySelector("#haloUs") as SVGCircleElement | null;
      const haloEu = svg.querySelector("#haloEu") as SVGCircleElement | null;
      if (haloUs) {
        haloUs.setAttribute("r", st.usOk ? pulseR : "4");
        haloUs.setAttribute("opacity", st.usOk ? pulseOp : "0");
      }
      if (haloEu) {
        haloEu.setAttribute("r", st.euOk ? pulseR : "4");
        haloEu.setAttribute("opacity", st.euOk ? pulseOp : "0");
      }

      const usPeers = [getPath("pUs0"), getPath("pUs1"), getPath("pUs2")];
      const euPeers = [getPath("pEu0"), getPath("pEu1"), getPath("pEu2")];
      const pMesh = getPath("pMesh");
      const pDirect = getPath("pDirect");
      const pPunchL = getPath("pPunchL");
      const pPunchR = getPath("pPunchR");
      const pTelemUs = getPath("pTelemUs");
      const pTelemEu = getPath("pTelemEu");

      if (st.mode === "live") {
        const usDim =
          st.regionFilter !== "all" && st.regionFilter !== "us-west-2";
        const euDim =
          st.regionFilter !== "all" && st.regionFilter !== "eu-central-1";

        const usSpeed =
          0.26 + Math.min(Math.log10(st.usBps + 10) * 0.07, 0.34);
        const euSpeed =
          0.26 + Math.min(Math.log10(st.euBps + 10) * 0.07, 0.34);

        if (st.usOk && !usDim) {
          const litPeers = st.usActive
            ? Math.min(Math.max(st.usClients, 1), 3)
            : 1;
          for (let i = 0; i < litPeers; i++) {
            const op = st.usActive ? 0.95 : 0.32;
            const offset = i * 0.31;
            place(
              cursor++,
              usPeers[i],
              sec * usSpeed + offset,
              "#38bdf8",
              "url(#glowCyan)",
              st.usActive ? 3.3 : 2.4,
              op,
            );
            if (st.usActive && i < 2) {
              place(
                cursor++,
                usPeers[i],
                1 - ((sec * usSpeed * 0.9 + offset + 0.45) % 1),
                "#60a5fa",
                "url(#glowCyan)",
                2.8,
                0.85,
              );
            }
          }
        }

        if (st.euOk && !euDim) {
          const litPeers = st.euActive
            ? Math.min(Math.max(st.euClients, 1), 3)
            : 1;
          for (let i = 0; i < litPeers; i++) {
            const op = st.euActive ? 0.95 : 0.28;
            const offset = i * 0.33 + 0.17;
            place(
              cursor++,
              euPeers[i],
              sec * euSpeed + offset,
              "#38bdf8",
              "url(#glowCyan)",
              st.euActive ? 3.3 : 2.3,
              op,
            );
            if (st.euActive && i < 2) {
              place(
                cursor++,
                euPeers[i],
                1 - ((sec * euSpeed * 0.9 + offset + 0.5) % 1),
                "#60a5fa",
                "url(#glowCyan)",
                2.8,
                0.85,
              );
            }
          }
        }

        if (st.usOk && st.euOk && st.regionFilter === "all") {
          place(
            cursor++,
            pMesh,
            sec * 0.22,
            "#94a3b8",
            "url(#glowCyan)",
            2.4,
            0.55,
          );
        }

        if ((st.usActive || st.euActive) && st.regionFilter === "all") {
          place(
            cursor++,
            pDirect,
            sec * 0.28,
            "#34d399",
            "url(#glowGreen)",
            3.1,
            0.85,
          );
          place(
            cursor++,
            pDirect,
            1 - ((sec * 0.28 + 0.5) % 1),
            "#34d399",
            "url(#glowGreen)",
            3.1,
            0.85,
          );
        }

        if (st.usOk && !usDim) {
          const tPulse = (sec * 0.24) % 1;
          if (tPulse < 0.72) {
            place(
              cursor++,
              pTelemUs,
              tPulse / 0.72,
              "#a78bfa",
              "url(#glowViolet)",
              2.6,
              0.8,
            );
          }
        }
        if (st.euOk && !euDim) {
          const tPulse = (sec * 0.24 + 0.5) % 1;
          if (tPulse < 0.72) {
            place(
              cursor++,
              pTelemEu,
              tPulse / 0.72,
              "#a78bfa",
              "url(#glowViolet)",
              2.6,
              0.8,
            );
          }
        }
      } else {
        const p = st.phase;
        if (p === 0 || p === 1) {
          const s = p === 0 ? 0.42 : 0.36;
          for (let k = 0; k < 2; k++) {
            const u = (sec * s + k * 0.5) % 1;
            if (u < 0.36) {
              place(cursor++, usPeers[2], u / 0.36, "#38bdf8", "url(#glowCyan)", 3.6, 0.98);
            } else if (u < 0.64) {
              place(cursor++, pMesh, (u - 0.36) / 0.28, "#38bdf8", "url(#glowCyan)", 3.6, 0.98);
            } else {
              place(
                cursor++,
                euPeers[2],
                1 - (u - 0.64) / 0.36,
                "#38bdf8",
                "url(#glowCyan)",
                3.6,
                0.98,
              );
            }
          }
        }
        if (p === 1) {
          place(cursor++, pPunchL, (sec * 0.85) % 1, "#fbbf24", "url(#glowAmber)", 3.6, 0.98);
          place(cursor++, pPunchR, (sec * 0.85) % 1, "#fbbf24", "url(#glowAmber)", 3.6, 0.98);
        }
        if (p === 2) {
          place(cursor++, pDirect, (sec * 0.55) % 1, "#34d399", "url(#glowGreen)", 3.8, 1);
          place(cursor++, pDirect, (sec * 0.55 + 0.5) % 1, "#34d399", "url(#glowGreen)", 3.8, 1);
          place(
            cursor++,
            pDirect,
            1 - ((sec * 0.55 + 0.25) % 1),
            "#34d399",
            "url(#glowGreen)",
            3.8,
            1,
          );
          place(
            cursor++,
            pDirect,
            1 - ((sec * 0.55 + 0.75) % 1),
            "#34d399",
            "url(#glowGreen)",
            3.8,
            1,
          );
        }
      }

      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, []);

  const handleNodeClick = (region: string) => {
    onSelectRegion(regionFilter === region ? "all" : region);
  };

  const usSelected = regionFilter === "us-west-2";
  const euSelected = regionFilter === "eu-central-1";
  const usDimmed = regionFilter !== "all" && !usSelected;
  const euDimmed = regionFilter !== "all" && !euSelected;

  const isLifecycle = mode === "lifecycle";
  const isMap = mode === "map";
  const currentPhase = LIFECYCLE_PHASES[phase] ?? LIFECYCLE_PHASES[0];

  const badgeText = isLifecycle
    ? currentPhase.badge
    : data.overall_status === "operational"
      ? `LIVE · ${data.totals.nodes_online}/${data.totals.nodes_total} RELAYS UP`
      : data.overall_status === "degraded"
        ? "CLUSTER DEGRADED"
        : "CLUSTER OFFLINE";

  const badgeColor = isLifecycle
    ? currentPhase.color
    : data.overall_status === "operational"
      ? "#34d399"
      : data.overall_status === "degraded"
        ? "#fbbf24"
        : "#f87171";

  const usPeerCount = usNode?.relay.active_clients ?? 0;
  const euPeerCount = euNode?.relay.active_clients ?? 0;

  const leftPeers = [
    { label: "Endpoint #1", sub: "QUIC · E2EE", x: 30, y: 58 },
    { label: "Endpoint #2", sub: "QUIC · E2EE", x: 18, y: 112 },
    { label: "Endpoint #3", sub: "QUIC · E2EE", x: 30, y: 166 },
  ];
  const rightPeers = [
    { label: "Endpoint #1", sub: "QUIC · E2EE", x: 814, y: 58 },
    { label: "Endpoint #2", sub: "QUIC · E2EE", x: 826, y: 112 },
    { label: "Endpoint #3", sub: "QUIC · E2EE", x: 814, y: 166 },
  ];

  const directHighlighted = isLifecycle ? phase === 2 : usActive || euActive;
  const punching = isLifecycle && phase === 1;
  const relayHighlighted = !isLifecycle || phase === 0 || phase === 1;

  return (
    <Card className="gap-0 overflow-hidden py-0 shadow-none">
      {/* Dark Technical Blueprint Stage */}
      <div
        className="relative border-b border-border/60 bg-[#090c12] px-3 py-3 sm:px-5 sm:py-4"
        style={{
          backgroundImage:
            "radial-gradient(rgba(148, 163, 184, 0.14) 1px, transparent 1px)",
          backgroundSize: "20px 20px",
        }}
      >
        <svg
          ref={svgRef}
          viewBox="0 0 960 338"
          xmlns="http://www.w3.org/2000/svg"
          role="img"
          aria-label="Live animated topology of Atlify dual-region Iroh relay cluster"
          className="block h-auto w-full select-none"
        >
          <defs>
            <filter id="glowCyan" x="-50%" y="-50%" width="200%" height="200%">
              <feGaussianBlur stdDeviation="3.2" result="b" />
              <feMerge>
                <feMergeNode in="b" />
                <feMergeNode in="SourceGraphic" />
              </feMerge>
            </filter>
            <filter id="glowGreen" x="-50%" y="-50%" width="200%" height="200%">
              <feGaussianBlur stdDeviation="3.4" result="b" />
              <feMerge>
                <feMergeNode in="b" />
                <feMergeNode in="SourceGraphic" />
              </feMerge>
            </filter>
            <filter id="glowAmber" x="-50%" y="-50%" width="200%" height="200%">
              <feGaussianBlur stdDeviation="3" result="b" />
              <feMerge>
                <feMergeNode in="b" />
                <feMergeNode in="SourceGraphic" />
              </feMerge>
            </filter>
            <filter id="glowViolet" x="-50%" y="-50%" width="200%" height="200%">
              <feGaussianBlur stdDeviation="2.8" result="b" />
              <feMerge>
                <feMergeNode in="b" />
                <feMergeNode in="SourceGraphic" />
              </feMerge>
            </filter>

            <radialGradient id="ambientUs" cx="50%" cy="50%" r="50%">
              <stop
                offset="0%"
                stopColor={nodeStatusColor(usNode?.status)}
                stopOpacity={usOk ? 0.16 : 0.08}
              />
              <stop offset="100%" stopColor="#090c12" stopOpacity="0" />
            </radialGradient>
            <radialGradient id="ambientEu" cx="50%" cy="50%" r="50%">
              <stop
                offset="0%"
                stopColor={nodeStatusColor(euNode?.status)}
                stopOpacity={euOk ? 0.14 : 0.08}
              />
              <stop offset="100%" stopColor="#090c12" stopOpacity="0" />
            </radialGradient>
          </defs>

          {/* Top bar metadata inside canvas */}
          <text
            x="18"
            y="24"
            fill="#64748b"
            fontFamily="var(--font-geist-mono), ui-monospace, monospace"
            fontSize="10.5"
            letterSpacing="0.08em"
          >
            {isMap
              ? "GLOBAL RELAY NETWORK · AWS LIGHTSAIL · DUAL-REGION"
              : "IROH 1.7 · DUAL-REGION RELAY TOPOLOGY · TLS 1.3"}
          </text>

          <g transform="translate(744, 8)">
            <rect
              width="198"
              height="24"
              rx="12"
              fill="#111622"
              stroke="#243045"
              strokeWidth="1"
            />
            <circle cx="15" cy="12" r="3.5" fill={badgeColor} />
            <text
              x="27"
              y="15.5"
              fill="#cbd5e1"
              fontFamily="var(--font-geist-mono), ui-monospace, monospace"
              fontSize="10.5"
            >
              {badgeText}
            </text>
          </g>

          {isMap ? (
            /* === DOTTED WORLD MAP VIEW === */
            <g>
              {/* Subtle latitude/longitude graticule */}
              <g stroke="#1e293b" strokeWidth="0.6" strokeDasharray="2 6" opacity="0.45">
                <line x1="36" y1="195" x2="924" y2="195" />
                <line x1="36" y1="104" x2="924" y2="104" />
                <line x1="36" y1="276" x2="924" y2="276" />
                <line x1="467" y1="42" x2="467" y2="308" />
              </g>

              {/* Dotted continent silhouette */}
              <g fill="#334155" opacity="0.62">
                {WORLD_DOTS.map(([x, y], i) => (
                  <circle key={i} cx={x} cy={y} r="2.1" />
                ))}
              </g>

              {/* Ambient status halos at real coordinates */}
              {mapNodes.map((m, idx) => (
                <circle
                  key={`glow-${m.node.region}`}
                  cx={m.x}
                  cy={m.y}
                  r="64"
                  fill={idx === 0 ? "url(#ambientUs)" : "url(#ambientEu)"}
                />
              ))}

              {/* Subtle regional feeder arcs (West Coast / Europe) */}
              {mapNodes[0] && (
                <path
                  id="pMapFeedUs"
                  d={`M 238 156 Q 214 114, ${mapNodes[0].x} ${mapNodes[0].y}`}
                  fill="none"
                  stroke="#38bdf8"
                  strokeWidth="1.2"
                  strokeDasharray="3 4"
                  strokeOpacity="0.45"
                />
              )}
              {mapNodes[1] && (
                <path
                  id="pMapFeedEu"
                  d={`M 556 142 Q 528 106, ${mapNodes[1].x} ${mapNodes[1].y}`}
                  fill="none"
                  stroke="#38bdf8"
                  strokeWidth="1.2"
                  strokeDasharray="3 4"
                  strokeOpacity="0.45"
                />
              )}

              {/* Transatlantic great-circle arc */}
              {mapArcPath && (
                <path
                  id="pMapArc"
                  d={mapArcPath}
                  fill="none"
                  stroke="#38bdf8"
                  strokeWidth="1.8"
                  strokeDasharray="4 4"
                  strokeOpacity="0.72"
                />
              )}

              {/* Pins & clickable live callout cards */}
              {mapNodes.map((m, idx) => {
                const ok = m.node.status === "operational";
                const color = nodeStatusColor(m.node.status);
                const selected = regionFilter === m.node.region;
                const rtt = browserRtts[m.node.region];
                const cardX = idx === 0 ? 52 : 536;
                const cardY = idx === 0 ? 202 : 178;
                return (
                  <g
                    key={m.node.region}
                    className="cursor-pointer"
                    onClick={() => handleNodeClick(m.node.region)}
                  >
                    {/* Leader line from pin to callout */}
                    <path
                      d={`M ${m.x} ${m.y} L ${idx === 0 ? cardX + 94 : cardX} ${cardY + 12}`}
                      fill="none"
                      stroke="#334155"
                      strokeWidth="1"
                      strokeDasharray="2 3"
                    />
                    <circle
                      id={`mapHalo${idx}`}
                      cx={m.x}
                      cy={m.y}
                      r="5"
                      fill="none"
                      stroke={color}
                      strokeWidth="1.4"
                      opacity="0"
                    />
                    <circle
                      cx={m.x}
                      cy={m.y}
                      r="5"
                      fill={color}
                      filter={ok ? "url(#glowGreen)" : undefined}
                    />
                    <circle cx={m.x} cy={m.y} r="2" fill="#090c12" />

                    {/* Floating map callout */}
                    <g transform={`translate(${cardX}, ${cardY})`}>
                      <rect
                        width="196"
                        height="68"
                        rx="10"
                        fill="#0f1522"
                        fillOpacity="0.94"
                        stroke={selected ? "#38bdf8" : "#243045"}
                        strokeWidth={selected ? "1.6" : "1.1"}
                      />
                      <circle cx="14" cy="18" r="3.5" fill={color} />
                      <text
                        x="24"
                        y="21.5"
                        fill="#f8fafc"
                        fontFamily="var(--font-geist-mono), ui-monospace, monospace"
                        fontSize="11"
                        fontWeight="600"
                      >
                        {m.coord.shortName} · {m.node.region}
                      </text>
                      <text
                        x="14"
                        y="39"
                        fill="#cbd5e1"
                        fontFamily="var(--font-geist-mono), ui-monospace, monospace"
                        fontSize="10"
                      >
                        {m.node.relay.active_clients} active ·{" "}
                        {formatBps(latestThroughputBps(m.node))}
                      </text>
                      <text
                        x="14"
                        y="55"
                        fill="#94a3b8"
                        fontFamily="var(--font-geist-mono), ui-monospace, monospace"
                        fontSize="9.5"
                      >
                        {typeof rtt === "number"
                          ? `Your RTT: ${rtt} ms · TLS ${m.node.tls.days_left ?? "—"}d`
                          : `Push ${m.node.probe_ms ?? "—"} ms · TLS ${m.node.tls.days_left ?? "—"}d`}
                      </text>
                    </g>
                  </g>
                );
              })}

              {/* Coordinates caption bottom-right */}
              <text
                x="942"
                y="324"
                textAnchor="end"
                fill="#475569"
                fontFamily="var(--font-geist-mono), ui-monospace, monospace"
                fontSize="9"
              >
                US-WEST (45.6°N 121.2°W) · EU-CENTRAL (50.1°N 8.7°E)
              </text>
            </g>
          ) : (
            /* === LIVE TOPOLOGY & IROH LIFECYCLE VIEW === */
            <g>
              {/* Subtle meridian coordinate arcs in backdrop */}
              <g stroke="#1e293b" strokeWidth="0.75" fill="none" opacity="0.45">
                <path d="M 80 310 Q 480 24 880 310" strokeDasharray="3 6" />
                <path d="M 180 316 Q 480 120 780 316" strokeDasharray="2 7" />
              </g>

              {/* Ambient glows behind the two relay regions */}
              <circle
                cx="322"
                cy="126"
                r="118"
                fill="url(#ambientUs)"
                opacity={usDimmed ? 0.2 : 1}
              />
              <circle
                cx="638"
                cy="126"
                r="118"
                fill="url(#ambientEu)"
                opacity={euDimmed ? 0.2 : 1}
              />

              {/* US West peer -> relay curves */}
              <g opacity={usDimmed ? 0.14 : 1}>
                <path
                  id="pUs0"
                  d="M 146 77 C 178 77, 188 104, 218 108"
                  fill="none"
                  stroke={usOk ? "#38bdf8" : "#ef4444"}
                  strokeWidth={usActive && relayHighlighted ? 1.8 : 1.1}
                  strokeOpacity={
                    usActive && relayHighlighted ? 0.65 : usOk ? 0.22 : 0.25
                  }
                  strokeDasharray={usActive ? undefined : "3 5"}
                />
                <path
                  id="pUs1"
                  d="M 134 131 C 168 131, 184 126, 218 126"
                  fill="none"
                  stroke={usOk ? "#38bdf8" : "#ef4444"}
                  strokeWidth={usActive && relayHighlighted ? 1.9 : 1.1}
                  strokeOpacity={
                    usActive && relayHighlighted ? 0.7 : usOk ? 0.22 : 0.25
                  }
                  strokeDasharray={usActive ? undefined : "3 5"}
                />
                <path
                  id="pUs2"
                  d="M 146 182 C 178 182, 188 148, 218 144"
                  fill="none"
                  stroke={usOk ? "#38bdf8" : "#ef4444"}
                  strokeWidth={
                    (usPeerCount >= 3 || isLifecycle) && relayHighlighted ? 2.1 : 1.1
                  }
                  strokeOpacity={
                    (usPeerCount >= 3 || isLifecycle) && relayHighlighted
                      ? 0.8
                      : usOk
                        ? 0.22
                        : 0.25
                  }
                  strokeDasharray={usPeerCount >= 3 || isLifecycle ? undefined : "3 5"}
                />
              </g>

              {/* EU Central peer -> relay curves */}
              <g opacity={euDimmed ? 0.14 : 1}>
                <path
                  id="pEu0"
                  d="M 814 77 C 782 77, 772 104, 742 108"
                  fill="none"
                  stroke={euOk ? "#38bdf8" : "#ef4444"}
                  strokeWidth={euActive && relayHighlighted ? 1.8 : 1.1}
                  strokeOpacity={
                    euActive && relayHighlighted ? 0.65 : euOk ? 0.22 : 0.25
                  }
                  strokeDasharray={euActive ? undefined : "3 5"}
                />
                <path
                  id="pEu1"
                  d="M 826 131 C 792 131, 776 126, 742 126"
                  fill="none"
                  stroke={euOk ? "#38bdf8" : "#ef4444"}
                  strokeWidth={euActive && relayHighlighted ? 1.9 : 1.1}
                  strokeOpacity={
                    euActive && relayHighlighted ? 0.7 : euOk ? 0.22 : 0.25
                  }
                  strokeDasharray={euActive ? undefined : "3 5"}
                />
                <path
                  id="pEu2"
                  d="M 814 182 C 782 182, 772 148, 742 144"
                  fill="none"
                  stroke={euOk ? "#38bdf8" : "#ef4444"}
                  strokeWidth={
                    (euPeerCount >= 3 || isLifecycle) && relayHighlighted ? 2.1 : 1.1
                  }
                  strokeOpacity={
                    (euPeerCount >= 3 || isLifecycle) && relayHighlighted
                      ? 0.8
                      : euOk
                        ? 0.22
                        : 0.25
                  }
                  strokeDasharray={euPeerCount >= 3 || isLifecycle ? undefined : "3 5"}
                />
              </g>

              {/* Transatlantic inter-region relay link */}
              <path
                id="pMesh"
                d="M 426 126 Q 480 98, 534 126"
                fill="none"
                stroke={isLifecycle && relayHighlighted ? "#38bdf8" : "#475569"}
                strokeWidth={isLifecycle && relayHighlighted ? 1.8 : 1.25}
                strokeDasharray="4 4"
                strokeOpacity={
                  regionFilter === "all"
                    ? isLifecycle && relayHighlighted
                      ? 0.85
                      : 0.6
                    : 0.15
                }
              />
              <text
                x="480"
                y="99"
                textAnchor="middle"
                fill="#64748b"
                fontFamily="var(--font-geist-mono), ui-monospace, monospace"
                fontSize="9"
                letterSpacing="0.08em"
                opacity={regionFilter === "all" ? 0.85 : 0.25}
              >
                MESH
              </text>

              {/* Direct P2P / QAD tunnel connecting Left Endpoint #3 <-> Right Endpoint #3 */}
              <path
                id="pDirect"
                d="M 146 193 C 168 193, 168 244, 192 244 L 768 244 C 792 244, 792 193, 814 193"
                fill="none"
                stroke="#34d399"
                strokeWidth={directHighlighted ? 2.1 : 1.3}
                strokeOpacity={
                  regionFilter === "all"
                    ? directHighlighted
                      ? isLifecycle
                        ? 0.88
                        : 0.48
                      : 0.14
                    : 0.08
                }
              />

              {/* NAT hole-punching probes originating from both Endpoint #3 cards */}
              <path
                id="pPunchL"
                d="M 146 193 C 168 193, 168 244, 192 244 L 382 244"
                fill="none"
                stroke="#fbbf24"
                strokeWidth="2"
                strokeDasharray="6 5"
                strokeOpacity={punching ? 0.92 : 0}
              />
              <path
                id="pPunchR"
                d="M 814 193 C 792 193, 792 244, 768 244 L 578 244"
                fill="none"
                stroke="#fbbf24"
                strokeWidth="2"
                strokeDasharray="6 5"
                strokeOpacity={punching ? 0.92 : 0}
              />

              {/* Endpoint-to-Direct port anchor dots */}
              <g opacity={regionFilter === "all" ? (directHighlighted || punching ? 0.95 : 0.35) : 0.15}>
                <circle
                  cx="146"
                  cy="193"
                  r="3"
                  fill={punching ? "#fbbf24" : "#34d399"}
                />
                <circle
                  cx="814"
                  cy="193"
                  r="3"
                  fill={punching ? "#fbbf24" : "#34d399"}
                />
              </g>

              {/* NAT firewall markers */}
              <g
                stroke="#334155"
                strokeWidth="1.2"
                fill="none"
                opacity={regionFilter === "all" ? 0.7 : 0.2}
              >
                <path d="M 192 222 L 192 266" strokeDasharray="3 4" />
                <text
                  x="192"
                  y="279"
                  textAnchor="middle"
                  fill="#64748b"
                  fontFamily="var(--font-geist-mono), ui-monospace, monospace"
                  fontSize="9"
                >
                  NAT
                </text>
                <path d="M 768 222 L 768 266" strokeDasharray="3 4" />
                <text
                  x="768"
                  y="279"
                  textAnchor="middle"
                  fill="#64748b"
                  fontFamily="var(--font-geist-mono), ui-monospace, monospace"
                  fontSize="9"
                >
                  NAT
                </text>
              </g>

              {/* Outbound HTTPS Telemetry Push curves */}
              <path
                id="pTelemUs"
                d="M 322 174 C 322 232, 360 296, 386 303"
                fill="none"
                stroke="#8b5cf6"
                strokeWidth="1.2"
                strokeDasharray="2 5"
                strokeOpacity={usDimmed || isLifecycle ? 0.12 : 0.5}
              />
              <path
                id="pTelemEu"
                d="M 638 174 C 638 232, 600 296, 574 303"
                fill="none"
                stroke="#8b5cf6"
                strokeWidth="1.2"
                strokeDasharray="2 5"
                strokeOpacity={euDimmed || isLifecycle ? 0.12 : 0.5}
              />

              {/* Left Peers */}
              <g opacity={usDimmed ? 0.2 : 1}>
                {leftPeers.map((peer, idx) => {
                  const lit =
                    (isLifecycle && idx === 2) ||
                    (!isLifecycle && usPeerCount > idx);
                  return (
                    <g
                      key={peer.label}
                      transform={`translate(${peer.x}, ${peer.y})`}
                    >
                      <rect
                        width="116"
                        height="38"
                        rx="9"
                        fill="#0f1420"
                        stroke={lit ? "#1e40af" : "#1e293b"}
                        strokeWidth={lit ? "1.3" : "1"}
                      />
                      <circle
                        cx="14"
                        cy="19"
                        r="3"
                        fill={lit ? "#38bdf8" : "#334155"}
                      />
                      <text
                        x="24"
                        y="16.5"
                        fill={lit ? "#e2e8f0" : "#64748b"}
                        fontFamily="var(--font-geist-mono), ui-monospace, monospace"
                        fontSize="10"
                        fontWeight="600"
                      >
                        {peer.label}
                      </text>
                      <text
                        x="24"
                        y="29.5"
                        fill={lit ? "#94a3b8" : "#475569"}
                        fontFamily="var(--font-geist-mono), ui-monospace, monospace"
                        fontSize="9"
                      >
                        {lit ? peer.sub : "Standby"}
                      </text>
                    </g>
                  );
                })}
                {!isLifecycle && usPeerCount > 3 && (
                  <g transform="translate(46, 212)">
                    <rect
                      width="84"
                      height="20"
                      rx="10"
                      fill="#0f172a"
                      stroke="#1e3a5f"
                      strokeWidth="1"
                    />
                    <text
                      x="42"
                      y="13"
                      textAnchor="middle"
                      fill="#7dd3fc"
                      fontFamily="var(--font-geist-mono), ui-monospace, monospace"
                      fontSize="9.5"
                    >
                      +{usPeerCount - 3} endpoints
                    </text>
                  </g>
                )}
              </g>

              {/* Right Peers */}
              <g opacity={euDimmed ? 0.2 : 1}>
                {rightPeers.map((peer, idx) => {
                  const lit =
                    (isLifecycle && idx === 2) ||
                    (!isLifecycle && euPeerCount > idx);
                  return (
                    <g
                      key={peer.label}
                      transform={`translate(${peer.x}, ${peer.y})`}
                    >
                      <rect
                        width="116"
                        height="38"
                        rx="9"
                        fill="#0f1420"
                        stroke={lit ? "#1e40af" : "#1e293b"}
                        strokeWidth={lit ? "1.3" : "1"}
                      />
                      <circle
                        cx="14"
                        cy="19"
                        r="3"
                        fill={lit ? "#38bdf8" : "#334155"}
                      />
                      <text
                        x="24"
                        y="16.5"
                        fill={lit ? "#e2e8f0" : "#64748b"}
                        fontFamily="var(--font-geist-mono), ui-monospace, monospace"
                        fontSize="10"
                        fontWeight="600"
                      >
                        {peer.label}
                      </text>
                      <text
                        x="24"
                        y="29.5"
                        fill={lit ? "#94a3b8" : "#475569"}
                        fontFamily="var(--font-geist-mono), ui-monospace, monospace"
                        fontSize="9"
                      >
                        {lit ? peer.sub : "Standby"}
                      </text>
                    </g>
                  );
                })}
                {!isLifecycle && euPeerCount > 3 && (
                  <g transform="translate(830, 212)">
                    <rect
                      width="84"
                      height="20"
                      rx="10"
                      fill="#0f172a"
                      stroke="#1e3a5f"
                      strokeWidth="1"
                    />
                    <text
                      x="42"
                      y="13"
                      textAnchor="middle"
                      fill="#7dd3fc"
                      fontFamily="var(--font-geist-mono), ui-monospace, monospace"
                      fontSize="9.5"
                    >
                      +{euPeerCount - 3} endpoints
                    </text>
                  </g>
                )}
              </g>

              {/* US West Relay Card */}
              <g
                transform="translate(218, 78)"
                opacity={usDimmed ? 0.35 : 1}
                className="cursor-pointer"
                onClick={() => handleNodeClick("us-west-2")}
              >
                <rect
                  width="208"
                  height="96"
                  rx="12"
                  fill="#101522"
                  stroke={nodeStatusBorder(
                    usNode?.status,
                    usSelected,
                    usActive && relayHighlighted,
                  )}
                  strokeWidth={usSelected ? "1.8" : "1.3"}
                />
                <circle
                  id="haloUs"
                  cx="18"
                  cy="22"
                  r="4"
                  fill="none"
                  stroke={nodeStatusColor(usNode?.status)}
                  strokeWidth="1.2"
                  opacity="0"
                />
                <circle
                  cx="18"
                  cy="22"
                  r="4"
                  fill={nodeStatusColor(usNode?.status)}
                />
                <text
                  x="30"
                  y="25.5"
                  fill="#f8fafc"
                  fontFamily="var(--font-geist-mono), ui-monospace, monospace"
                  fontSize="11.5"
                  fontWeight="600"
                >
                  relay-us-west
                </text>
                <text
                  x="194"
                  y="25"
                  textAnchor="end"
                  fill={nodeStatusColor(usNode?.status)}
                  fontFamily="var(--font-geist-mono), ui-monospace, monospace"
                  fontSize="9"
                  letterSpacing="0.04em"
                >
                  {usOk
                    ? "UP"
                    : usNode?.status === "unreachable"
                      ? "DOWN"
                      : "WARN"}
                </text>
                <text
                  x="16"
                  y="44"
                  fill="#94a3b8"
                  fontFamily="var(--font-geist-mono), ui-monospace, monospace"
                  fontSize="10"
                >
                  Oregon · us-west-2
                </text>
                <line
                  x1="14"
                  y1="57"
                  x2="194"
                  y2="57"
                  stroke="#1e293b"
                  strokeWidth="1"
                />
                <text
                  x="16"
                  y="74"
                  fill="#e2e8f0"
                  fontFamily="var(--font-geist-mono), ui-monospace, monospace"
                  fontSize="10.5"
                >
                  {usPeerCount} active · {formatBps(usBps)}
                </text>
                <text
                  x="16"
                  y="88"
                  fill="#64748b"
                  fontFamily="var(--font-geist-mono), ui-monospace, monospace"
                  fontSize="9.5"
                >
                  RAM {usNode?.host.relay_rss_mb.toFixed(1) ?? "0.0"} MB ·{" "}
                  {usNode?.probe_ms != null ? `${usNode.probe_ms} ms` : "—"} ·
                  TLS {usNode?.tls.days_left ?? "—"}d
                </text>
              </g>

              {/* EU Central Relay Card */}
              <g
                transform="translate(534, 78)"
                opacity={euDimmed ? 0.35 : 1}
                className="cursor-pointer"
                onClick={() => handleNodeClick("eu-central-1")}
              >
                <rect
                  width="208"
                  height="96"
                  rx="12"
                  fill="#101522"
                  stroke={nodeStatusBorder(
                    euNode?.status,
                    euSelected,
                    euActive && relayHighlighted,
                  )}
                  strokeWidth={euSelected ? "1.8" : "1.3"}
                />
                <circle
                  id="haloEu"
                  cx="18"
                  cy="22"
                  r="4"
                  fill="none"
                  stroke={nodeStatusColor(euNode?.status)}
                  strokeWidth="1.2"
                  opacity="0"
                />
                <circle
                  cx="18"
                  cy="22"
                  r="4"
                  fill={nodeStatusColor(euNode?.status)}
                />
                <text
                  x="30"
                  y="25.5"
                  fill="#f8fafc"
                  fontFamily="var(--font-geist-mono), ui-monospace, monospace"
                  fontSize="11.5"
                  fontWeight="600"
                >
                  relay-eu-central
                </text>
                <text
                  x="194"
                  y="25"
                  textAnchor="end"
                  fill={nodeStatusColor(euNode?.status)}
                  fontFamily="var(--font-geist-mono), ui-monospace, monospace"
                  fontSize="9"
                  letterSpacing="0.04em"
                >
                  {euOk
                    ? "UP"
                    : euNode?.status === "unreachable"
                      ? "DOWN"
                      : "WARN"}
                </text>
                <text
                  x="16"
                  y="44"
                  fill="#94a3b8"
                  fontFamily="var(--font-geist-mono), ui-monospace, monospace"
                  fontSize="10"
                >
                  Frankfurt · eu-central-1
                </text>
                <line
                  x1="14"
                  y1="57"
                  x2="194"
                  y2="57"
                  stroke="#1e293b"
                  strokeWidth="1"
                />
                <text
                  x="16"
                  y="74"
                  fill="#e2e8f0"
                  fontFamily="var(--font-geist-mono), ui-monospace, monospace"
                  fontSize="10.5"
                >
                  {euPeerCount} active · {formatBps(euBps)}
                </text>
                <text
                  x="16"
                  y="88"
                  fill="#64748b"
                  fontFamily="var(--font-geist-mono), ui-monospace, monospace"
                  fontSize="9.5"
                >
                  RAM {euNode?.host.relay_rss_mb.toFixed(1) ?? "0.0"} MB ·{" "}
                  {euNode?.probe_ms != null ? `${euNode.probe_ms} ms` : "—"} ·
                  TLS {euNode?.tls.days_left ?? "—"}d
                </text>
              </g>

              {/* Outbound HTTPS Telemetry Collector Pill */}
              <g
                transform="translate(386, 286)"
                opacity={isLifecycle ? 0.35 : 0.95}
              >
                <rect
                  width="188"
                  height="34"
                  rx="10"
                  fill="#101420"
                  stroke="#2e2348"
                  strokeWidth="1.1"
                />
                <circle cx="15" cy="17" r="3" fill="#a78bfa" />
                <text
                  x="26"
                  y="14.5"
                  fill="#e2e8f0"
                  fontFamily="var(--font-geist-mono), ui-monospace, monospace"
                  fontSize="9.5"
                  fontWeight="600"
                >
                  status.atlify.com
                </text>
                <text
                  x="26"
                  y="26.5"
                  fill="#94a3b8"
                  fontFamily="var(--font-geist-mono), ui-monospace, monospace"
                  fontSize="8.8"
                >
                  HTTPS push · 0 inbound ports
                </text>
              </g>
            </g>
          )}

          {/* Animated Glowing Packet Layer */}
          <g ref={packetLayerRef} />

          {/* Direct QUIC / QAD center pill rendered ABOVE packets on the y=244 axis */}
          {!isMap && (
            <g
              opacity={
                regionFilter === "all"
                  ? directHighlighted || punching
                    ? 1
                    : 0.72
                  : 0.2
              }
            >
              <rect
                x="384"
                y="232"
                width="192"
                height="24"
                rx="12"
                fill="#090c12"
                stroke={
                  punching
                    ? "#d97706"
                    : directHighlighted
                      ? "#15803d"
                      : "#1e293b"
                }
                strokeWidth="1.1"
              />
              <text
                x="480"
                y="247.5"
                textAnchor="middle"
                fill={
                  punching
                    ? "#fde68a"
                    : directHighlighted
                      ? "#6ee7b7"
                      : "#94a3b8"
                }
                fontFamily="var(--font-geist-mono), ui-monospace, monospace"
                fontSize="10"
              >
                {punching
                  ? "UDP 7842 · HOLE-PUNCHING"
                  : isLifecycle && phase === 2
                    ? "DIRECT P2P · QUIC UPGRADED"
                    : `DIRECT QUIC · QAD ${qadOkPct}%`}
              </text>
            </g>
          )}
        </svg>
      </div>

      {/* Bottom Interactive Control & Legend Bar */}
      <div className="flex flex-col gap-3 bg-card px-4 py-3 sm:px-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <Tabs
              value={mode}
              onValueChange={(v) => {
                const next = v as VizMode;
                setMode(next);
                if (next === "lifecycle") {
                  autoCycleRef.current = true;
                  phaseStartRef.current = performance.now();
                }
              }}
            >
              <TabsList className="h-8">
                <TabsTrigger value="live" className="px-2.5 text-xs">
                  Live Topology
                </TabsTrigger>
                <TabsTrigger value="map" className="px-2.5 text-xs">
                  World Map
                </TabsTrigger>
                <TabsTrigger value="lifecycle" className="px-2.5 text-xs">
                  How Iroh Upgrades
                </TabsTrigger>
              </TabsList>
            </Tabs>

            {isLifecycle && (
              <div className="flex flex-wrap items-center gap-1.5">
                {LIFECYCLE_PHASES.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      autoCycleRef.current = false;
                      phaseStartRef.current = performance.now();
                      setPhase(item.id);
                    }}
                    className={`rounded-md border px-2 py-1 font-mono text-[11px] transition-colors ${
                      phase === item.id
                        ? "border-foreground bg-foreground text-background"
                        : "border-border text-muted-foreground hover:border-foreground/40 hover:text-foreground"
                    }`}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-[11px] text-muted-foreground">
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-full bg-sky-400" />
              Relay TLS 1.3
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-full bg-emerald-400" />
              Direct QUIC / QAD
            </span>
            {!isMap && (
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2 w-2 rounded-full bg-violet-400" />
                15s HTTPS Push
              </span>
            )}
          </div>
        </div>

        <p className="text-xs text-muted-foreground">
          {isLifecycle
            ? currentPhase.caption
            : isMap
              ? "Dual-region AWS Lightsail footprint plotted at true coordinates. Click either region to filter telemetry."
              : regionFilter === "all"
                ? "Live flow scales with active endpoints and real-time throughput. Click either relay node above to filter the dashboard by region."
                : `Filtering view to ${regionFilter}. Click the node again to show all regions.`}
        </p>
      </div>
    </Card>
  );
}
