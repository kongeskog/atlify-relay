<div align="center">

# atlify-relay

**Self-hosted, authenticated dual-region [Iroh 1.7](https://www.iroh.computer/) QUIC relay cluster + zero-inbound live telemetry dashboard.**

[![Atlify Relays](https://status.atlify.com/api/badge.svg)](https://status.atlify.com)
[![US West](https://status.atlify.com/api/badge.svg?region=us-west-2)](https://status.atlify.com)
[![EU Central](https://status.atlify.com/api/badge.svg?region=eu-central-1)](https://status.atlify.com)
[![CI](https://github.com/kongeskog/atlify-relay/actions/workflows/ci.yml/badge.svg)](https://github.com/kongeskog/atlify-relay/actions/workflows/ci.yml)
[![Relay Healthcheck](https://github.com/kongeskog/atlify-relay/actions/workflows/healthcheck.yml/badge.svg)](https://github.com/kongeskog/atlify-relay/actions/workflows/healthcheck.yml)

[Live Status Dashboard](https://status.atlify.com) · [Architecture](#architecture) · [Client Integration](#connecting-an-iroh-17-client) · [Self-Hosting Guide](#self-hosting-quickstart) · [Operations](#operations-cheatsheet)

<br />

<a href="https://status.atlify.com">
  <img src="https://status.atlify.com/opengraph-image" alt="Atlify Relay Status Dashboard" width="760" />
</a>

</div>

---

## Why This Exists

Peer-to-peer apps built on [Iroh](https://www.iroh.computer/) — including [Skriv](https://github.com/kongeskog/skriv) and [Chess++](https://github.com/kongeskog/chess-plus-plus) for the Mudita Kompakt — use relays only for **initial peer discovery, QUIC Address Discovery (NAT hole-punching), and end-to-end encrypted fallback** before upgrading straight to direct P2P QUIC.

This repository packages everything needed to run a **production-hardened, private, multi-region Iroh relay fleet** for a flat **10 USD/mo total**:

- **Dual-region coverage:** `us-west-2` (Oregon) and `eu-central-1` (Frankfurt) on dual-stack IPv4/IPv6 AWS Lightsail, easily expandable to `us-east-1` or `ap-northeast-1`.
- **Zero-overage guarantee:** 4-layer rate limiting + a hard 900 GB/month auto-cutoff watchdog per node so AWS never bills overage fees.
- **Zero-inbound telemetry:** A tiny ~2 MB Rust agent pushes aggregate metrics over outbound HTTPS to `status.atlify.com` (Vercel + Always-Free DynamoDB) — **no extra inbound ports** on relay nodes and **zero PII** collected.

---

## Architecture

```mermaid
flowchart LR
  subgraph Peers["End-to-End Encrypted Iroh 1.7 Peers (TLS 1.3)"]
    A["Endpoint A"]
    B["Endpoint B"]
  end

  subgraph Relays["AWS Lightsail Relays (Only 80/443 TCP + 7842 UDP open)"]
    US["relay-us-west.atlify.com<br/>Oregon · iroh-relay v1.7.0<br/>+ Rust metrics pusher (~2 MB)"]
    EU["relay-eu-central.atlify.com<br/>Frankfurt · iroh-relay v1.7.0<br/>+ Rust metrics pusher (~2 MB)"]
    US <-. "relays.atlify.com TXT" .-> EU
  end

  subgraph Telemetry["Zero-Inbound Status Stack (0 USD/mo)"]
    ING["status.atlify.com/api/ingest<br/>Vercel · Timing-safe Bearer Auth"]
    DDB[("AWS DynamoDB<br/>Always-Free 10 RCU / 15 WCU")]
    UI["status.atlify.com<br/>Next.js + shadcn/ui + Recharts"]
  end

  A <-->|"QUIC + Bearer Auth"| US
  B <-->|"QUIC + Bearer Auth"| EU
  A <==>|"Direct P2P QUIC<br/>(after QAD hole-punch)"| B

  US -->|"15s Outbound HTTPS Push"| ING
  EU -->|"15s Outbound HTTPS Push"| ING
  ING --> DDB --> UI
```

### Cost Breakdown

| Component | Tier / Specs | Monthly Cost |
|---|---|---:|
| `relay-us-west.atlify.com` (`us-west-2`) | Lightsail `nano_3_0` (512 MB RAM, 2 vCPU, 1 TB/mo, static IPv4 + IPv6) | **$5.00** |
| `relay-eu-central.atlify.com` (`eu-central-1`) | Lightsail `nano_3_0` (512 MB RAM, 2 vCPU, 1 TB/mo, static IPv4 + IPv6) | **$5.00** |
| Telemetry store (`atlify-relay-metrics`) | AWS DynamoDB Standard Provisioned (`10 RCU / 15 WCU`, Always-Free pool: 25/25) | **$0.00** |
| Status dashboard (`status.atlify.com`) | Vercel Hobby (Next.js App Router, `/api/ingest`, `/api/badge.svg`, `/opengraph-image`) | **$0.00** |
| Monitoring & CI | GitHub Actions (15-min monitor, 6-hour QUIC echo smoke test, push/PR CI) | **$0.00** |
| **Total** | **2 TB/mo included transfer across US + EU** | **$10.00/mo** |

---

## Security, Privacy & Abuse Guardrails

### 4-Layer Relay Protection
1. **Per-app bearer authentication** — `config.toml` renders `[access] shared_token = [...]` from a gitignored `state/tokens.env` so each app gets an independent revocable/rotatable token. Unauthenticated clients are rejected immediately.
2. **Native Iroh rate limiting** — per-client cap (`2 MiB/s` sustained, `10 MiB` burst) and connection accept storm limiter (`20/s`, burst `100`).
3. **Host traffic shaping** — Linux `tc` token-bucket ceiling at `50 Mbit/s` peak with TCP BBR and `7.5 MB` UDP socket buffers (`rmem_max`/`wmem_max`) for lossy mobile/cellular links.
4. **Monthly egress auto-cutoff** — `systemd` timer (`bandwidth-guard.sh`) tracks `/sys/class/net/<iface>/statistics/tx_bytes` every 5 minutes, stops `iroh-relay` at **900 GB/month** (90% of Lightsail's 1 TB allowance), and automatically resumes on the 1st of the next UTC month.

### Zero-Inbound, Zero-PII Telemetry
- **Firewall lockdown:** Lightsail exposes only `22/tcp` (SSH), `80/tcp` (ACME HTTP-01), `443/tcp` (TLS relay), and `7842/udp` (QUIC Address Discovery). No inbound metrics port exists.
- **Sandboxed Rust pusher:** `metrics-agent/` runs as non-root `ubuntu` under `MemoryMax=16M`, `NoNewPrivileges=yes`, `ProtectSystem=strict`, `ProtectHome=yes`, `PrivateTmp=yes`, and `PrivateDevices=yes`, pushing aligned 15-second snapshots to `POST /api/ingest`.
- **Aggregate counters only:** The public `/api/metrics` feed never collects or exposes client IP addresses, EndpointIds, peer lists, device types, auth tokens, or payloads.

---

## Status Dashboard Features

Live at **[status.atlify.com](https://status.atlify.com)**:

- **Live Animated Topology & Dotted World Map** — real-time SVG visualization scaling with active endpoints and throughput, clickable region filtering, true-coordinate World Map view, and an interactive **How Iroh Upgrades** (`Relay Handshake → QAD Hole-Punch → Direct QUIC`) explainer.
- **Client-Side Browser Latency Probe** — measures RTT directly from the visitor's browser to each relay's CORS-enabled `/ping` endpoint (never logged) to show which region Iroh will pick.
- **Realtime Telemetry (`1h | 24h`)** — `Throughput`, `Clients`, `Health` (packets/s, dropped/s, connects/min), and `Resources` (CPU/RAM), with restart-safe 60-minute merging and 24-hour 5-minute rollups in DynamoDB.
- **30-Day Uptime Strips & Burn-Rate Projection** — daily operational check bars per region, daily egress deltas, and projected 30-day quota pace against the 900 GB cutoff.
- **Embeddable Live SVG Badges:**
  ```markdown
  [![Atlify Relays](https://status.atlify.com/api/badge.svg)](https://status.atlify.com)
  [![US West](https://status.atlify.com/api/badge.svg?region=us-west-2)](https://status.atlify.com)
  ```

---

## Connecting an Iroh 1.7 Client

Apps pass their bearer token via `ATLIFY_RELAY_TOKEN` (runtime env var or compile-time `option_env!`) and fall back cleanly to `RelayMode::Default` when built from source without a token:

```rust
use iroh::{
    Endpoint, RelayConfig, RelayMap, RelayMode, RelayUrl,
    endpoint::presets,
};

fn build_relay_mode() -> RelayMode {
    let token = std::env::var("ATLIFY_RELAY_TOKEN")
        .ok()
        .or_else(|| option_env!("ATLIFY_RELAY_TOKEN").map(str::to_string))
        .filter(|t| !t.trim().is_empty());

    let Some(token) = token else {
        return RelayMode::Default;
    };

    let urls = [
        "https://relay-us-west.atlify.com",
        "https://relay-eu-central.atlify.com",
    ];
    let configs = urls.into_iter().filter_map(|u| {
        let url: RelayUrl = u.parse().ok()?;
        Some(RelayConfig::new(url, None).with_auth_token(token.clone()))
    });

    RelayMode::Custom(RelayMap::from_iter(configs))
}

let endpoint = Endpoint::builder(presets::N0)
    .relay_mode(build_relay_mode())
    .bind()
    .await?;
```

---

## Repository Layout

| Path | Description |
|---|---|
| [`dashboard/`](./dashboard) | Next.js 16 + shadcn/ui + Recharts status dashboard, `/api/ingest`, `/api/metrics`, `/api/badge.svg`, `/api/alerts/check`, and `/opengraph-image` |
| [`metrics-agent/`](./metrics-agent) | Native Rust zero-inbound telemetry pusher (`ureq` + `rustls` + `x509-parser`, ~2 MB cgroup RAM, zero subprocesses) |
| [`smoke-test/`](./smoke-test) | End-to-end Rust Iroh 1.7 relayed QUIC echo test + unauthenticated rejection verifier (`--verify-auth`) |
| [`scripts/provision-lightsail.sh`](./scripts/provision-lightsail.sh) | Idempotent AWS Lightsail provisioning (keypair, dual-stack instance, static IP, locked-down firewall) |
| [`scripts/deploy-node.sh`](./scripts/deploy-node.sh) | Renders `config.toml`, installs Docker + kernel tuning + bandwidth guard, disables unused Ubuntu cloud daemons (~110 MB RAM saved), starts `iroh-relay` |
| [`scripts/deploy-metrics-agent.sh`](./scripts/deploy-metrics-agent.sh) | Builds path-remapped Rust `atlify-metrics-agent`, privacy-scans binary, installs hardened systemd unit |
| [`scripts/bandwidth-guard.sh`](./scripts/bandwidth-guard.sh) | Host `tc` 50 Mbit/s cap + 900 GB/month UTC auto-cutoff watchdog + daily CSV history |
| [`scripts/status.sh`](./scripts/status.sh) | SSH fleet overview CLI (TLS expiry, container RSS/CPU, FDs, Prometheus counters, quota) |
| [`scripts/setup-aws-alerts.sh`](./scripts/setup-aws-alerts.sh) | Configures AWS monthly cost budget + Lightsail status/CPU/egress email alarms |
| [`.github/workflows/`](./.github/workflows) | `ci.yml` (dashboard + Rust + hygiene), `status-monitor.yml` (15-min outage/TLS/quota check), `healthcheck.yml` (6h live QUIC echo) |

---

## Self-Hosting Quickstart

1. **Provision Lightsail nodes** (defaults to `us-west-2` and `eu-central-1`):
   ```bash
   ./scripts/provision-lightsail.sh
   ```
2. **Configure DNS** (`DNS-only`, no HTTP reverse proxy in front of QUIC/TLS):
   - `A` / `AAAA` for `relay-us-west.atlify.com` and `relay-eu-central.atlify.com`
   - Optional `TXT` on `relays.atlify.com`:
     `v=1;relays=https://relay-us-west.atlify.com,https://relay-eu-central.atlify.com`
3. **Create local gitignored token files** (`chmod 600`):
   ```bash
   # state/tokens.env — one bearer token per app/service
   ATLIFY_TOKEN_APP1="atlify_app_<32-hex>"
   ATLIFY_TOKEN_HEALTHCHECK="atlify_hc_<32-hex>"

   # state/metrics.env — separate bearer token for dashboard /api/ingest
   ATLIFY_METRICS_TOKEN="atlify_metrics_<32-hex>"
   ```
4. **Deploy relays and the Rust telemetry pusher:**
   ```bash
   ./scripts/deploy-node.sh <US_WEST_IP> state/atlify-iroh-us-west-2.pem relay-us-west.atlify.com admin@example.com
   ./scripts/deploy-node.sh <EU_CENTRAL_IP> state/atlify-iroh-eu-central-1.pem relay-eu-central.atlify.com admin@example.com

   ./scripts/deploy-metrics-agent.sh <US_WEST_IP> state/atlify-iroh-us-west-2.pem us-west-2 relay-us-west.atlify.com
   ./scripts/deploy-metrics-agent.sh <EU_CENTRAL_IP> state/atlify-iroh-eu-central-1.pem eu-central-1 relay-eu-central.atlify.com
   ```
5. **Run the end-to-end relayed QUIC smoke test:**
   ```bash
   ATLIFY_RELAY_TOKEN="<your-token>" cargo run --manifest-path smoke-test/Cargo.toml -- --verify-auth
   ```

---

## Operations Cheatsheet

- **Add a new region later** (e.g. US East):
  ```bash
  ./scripts/provision-lightsail.sh us-east-1
  ./scripts/deploy-node.sh <US_EAST_IP> state/atlify-iroh-us-east-1.pem relay-us-east.atlify.com admin@example.com
  ./scripts/deploy-metrics-agent.sh <US_EAST_IP> state/atlify-iroh-us-east-1.pem us-east-1 relay-us-east.atlify.com
  ```
- **Rotate an app token with zero downtime:** add `ATLIFY_TOKEN_<APP>_V2` alongside the old token in `state/tokens.env`, re-run `deploy-node.sh` across nodes, ship the app update, then remove the old token once clients upgrade.
- **Inspect live fleet over SSH:** `./scripts/status.sh`
- **Enable instant push alerts (Discord / Slack / ntfy):** set `ALERT_WEBHOOK_URL` as a GitHub Actions secret (for `.github/workflows/status-monitor.yml`) and/or a Vercel environment variable (for `/api/alerts/check`).
- **Teardown all Lightsail resources:** `./scripts/teardown-lightsail.sh`
