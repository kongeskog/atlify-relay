import { ImageResponse } from "next/og";
import { collectFleetSnapshot } from "@/lib/metrics";
import { formatBytes } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const alt = "Atlify Relay Status — Live Dual-Region Iroh Network Telemetry";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

export default async function Image() {
  const fleet = await collectFleetSnapshot();
  const statusColor =
    fleet.overall_status === "operational"
      ? "#34d399"
      : fleet.overall_status === "degraded"
        ? "#fbbf24"
        : "#f87171";
  const statusLabel =
    fleet.overall_status === "operational"
      ? `ALL SYSTEMS OPERATIONAL (${fleet.totals.nodes_online}/${fleet.totals.nodes_total})`
      : fleet.overall_status === "degraded"
        ? `PARTIAL DEGRADATION (${fleet.totals.nodes_online}/${fleet.totals.nodes_total})`
        : "CLUSTER OFFLINE";

  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
          backgroundColor: "#090c12",
          backgroundImage:
            "radial-gradient(circle at 22% 24%, rgba(56,189,248,0.16), transparent 45%), radial-gradient(circle at 78% 24%, rgba(52,211,153,0.14), transparent 45%)",
          padding: "56px 64px",
          color: "#f8fafc",
          fontFamily: "ui-sans-serif, system-ui, sans-serif",
        }}
      >
        {/* Top Row */}
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <div style={{ display: "flex", alignItems: "center", gap: "14px" }}>
            <div
              style={{
                width: "14px",
                height: "14px",
                borderRadius: "9999px",
                backgroundColor: "#34d399",
              }}
            />
            <span style={{ fontSize: "24px", fontWeight: 700, letterSpacing: "-0.02em" }}>
              atlify / relay status
            </span>
          </div>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: "10px",
              padding: "10px 20px",
              borderRadius: "9999px",
              border: "1px solid #243045",
              backgroundColor: "#111622",
              fontSize: "16px",
              fontFamily: "ui-monospace, monospace",
              color: statusColor,
            }}
          >
            <div
              style={{
                width: "10px",
                height: "10px",
                borderRadius: "9999px",
                backgroundColor: statusColor,
              }}
            />
            {statusLabel}
          </div>
        </div>

        {/* Center Title + Region Cards */}
        <div style={{ display: "flex", flexDirection: "column", gap: "32px" }}>
          <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
            <div style={{ fontSize: "52px", fontWeight: 700, letterSpacing: "-0.03em" }}>
              Iroh 1.7 Relay Cluster
            </div>
            <div style={{ fontSize: "22px", color: "#94a3b8" }}>
              End-to-end encrypted QUIC relay &amp; NAT traversal telemetry across{" "}
              {fleet.totals.nodes_total} AWS Lightsail regions.
            </div>
          </div>

          <div style={{ display: "flex", gap: "24px" }}>
            {fleet.nodes.slice(0, 2).map((node) => {
              const c =
                node.status === "operational"
                  ? "#34d399"
                  : node.status === "unreachable"
                    ? "#f87171"
                    : "#fbbf24";
              return (
                <div
                  key={node.region}
                  style={{
                    flex: 1,
                    display: "flex",
                    flexDirection: "column",
                    gap: "14px",
                    padding: "24px 28px",
                    borderRadius: "16px",
                    backgroundColor: "#101522",
                    border: "1px solid #243045",
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                    <span style={{ fontSize: "22px", fontWeight: 600 }}>
                      {node.label} · {node.location}
                    </span>
                    <span
                      style={{
                        fontSize: "14px",
                        fontFamily: "ui-monospace, monospace",
                        color: c,
                      }}
                    >
                      {node.status.toUpperCase()}
                    </span>
                  </div>
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      fontSize: "17px",
                      fontFamily: "ui-monospace, monospace",
                      color: "#cbd5e1",
                    }}
                  >
                    <span>{node.relay.active_clients} active endpoints</span>
                    <span>{formatBytes(node.quota.tx_bytes)} / 900 GB</span>
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* Footer */}
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            borderTop: "1px solid #1e293b",
            paddingTop: "20px",
            fontSize: "17px",
            fontFamily: "ui-monospace, monospace",
            color: "#64748b",
          }}
        >
          <span>status.atlify.com</span>
          <span>TLS 1.3 · Zero PII · 0 extra inbound ports</span>
        </div>
      </div>
    ),
    { ...size },
  );
}
