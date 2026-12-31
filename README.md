# atlify-relay

[![Atlify Relays](https://status.atlify.com/api/badge.svg)](https://status.atlify.com)

Self-hosted dual-region [Iroh](https://www.iroh.computer/) relay cluster on AWS Lightsail (`us-west-2` Oregon + `eu-central-1` Frankfurt) for Mudita Kompakt community apps.

## Architecture

- **Regions:** `us-west-2` (US West / PNW) and `eu-central-1` (EU / Central Europe)
- **Instances:** 2 × AWS Lightsail \$5/mo Linux (`512 MB RAM`, `2 vCPU`, `20 GB SSD`, `1 TB/mo` transfer, static IPv4) = **\$10/mo total**
- **Relay server:** `n0computer/iroh-relay` pinned to `v1.7.0` digest in `network_mode: host` (preserves real client IPv4/IPv6 for QUIC Address Discovery), `mem_limit: 256m`, `ulimits.nofile: 65536`
- **Kernel tuning:** `net.core.rmem_max` / `wmem_max = 7500000`, `tcp_congestion_control = bbr`, tuned TCP keepalives
- **Ports:**
  - `80/tcp` — Let's Encrypt HTTP-01 + redirect
  - `443/tcp` — HTTPS/TLS relay
  - `7842/udp` — QUIC Address Discovery (QAD) for NAT hole-punching
- **Access control & abuse/overage protection (4 layers):**
  - Bearer-token auth (`[access] shared_token = [...]` rendered from gitignored `state/tokens.env` with per-app tokens) — unauthenticated clients are rejected immediately
  - Native `iroh-relay` per-client cap (`2 MiB/s` sustained + `10 MiB` burst) and connection accept storm limit (`20/s`, burst `100`)
  - Host `tc` token-bucket ceiling at `50mbit` peak so real users get fast media transfers without link saturation
  - Monthly UTC TX-byte watchdog (`systemd` timer every 5 min) that stops `iroh-relay` at **900 GB/month** (90% of Lightsail's 1 TB quota) and automatically restarts it on the 1st of the next month — preventing AWS \$0.09/GB overages
- **Monitoring & Status Dashboard (`https://status.atlify.com`):**
  - `dashboard/` — Next.js + shadcn/ui + Recharts live telemetry dashboard hosted on Vercel (`status.atlify.com`), backed by AWS DynamoDB Always-Free tier (`atlify-relay-metrics`, `10 RCU / 15 WCU`, \$0/mo)
  - `metrics-agent/` — Rust non-root, systemd-sandboxed outbound HTTPS pusher on each relay node (`zero extra inbound ports`, ~2–5 MB RAM); pushes 15s aggregate metrics over TLS (`Authorization: Bearer`) to `/api/ingest`
  - `./scripts/status.sh` — CLI live fleet overview (TLS expiry, container RAM/CPU, FDs, Prometheus metrics, monthly quota)
  - `.github/workflows/status-monitor.yml` & `.github/workflows/healthcheck.yml` — automated GitHub Actions monitoring (15-min outage/TLS/quota monitor + 6-hour end-to-end relayed QUIC echo smoke test) and CI (`.github/workflows/ci.yml`)

## Usage

1. Provision Lightsail instances, static IPs, and firewall rules (defaults to `us-west-2` + `eu-central-1`, or pass specific regions such as `us-east-1`):
   ```bash
   ./scripts/provision-lightsail.sh
   # Add another region later:
   ./scripts/provision-lightsail.sh us-east-1
   ```
2. Point DNS `A` / `AAAA` records (`DNS-only` / no Cloudflare orange-cloud proxy):
   - `relay-us-west.atlify.com` → `us-west-2` static IP
   - `relay-eu-central.atlify.com` → `eu-central-1` static IP
   - *(Optional dynamic discovery)* `TXT` on `relays.atlify.com`: `v=1;relays=https://relay-us-west.atlify.com,https://relay-eu-central.atlify.com`
3. Deploy both relays:
   ```bash
   ./scripts/deploy-node.sh <US_WEST_IP> state/atlify-iroh-us-west-2.pem relay-us-west.atlify.com admin@atlify.com
   ./scripts/deploy-node.sh <EU_CENTRAL_IP> state/atlify-iroh-eu-central-1.pem relay-eu-central.atlify.com admin@atlify.com
   ```

## Connecting Iroh clients

```rust
use iroh::{Endpoint, RelayMap, RelayMode, RelayUrl, endpoint::presets};

let relays = RelayMap::from_iter([
    "https://relay-us-west.atlify.com".parse::<RelayUrl>()?,
    "https://relay-eu-central.atlify.com".parse::<RelayUrl>()?,
]);

let endpoint = Endpoint::builder(presets::N0)
    .relay_mode(RelayMode::Custom(relays))
    .bind()
    .await?;
```

## Smoke Test

Verify end-to-end relayed QUIC echo across both regions:

```bash
cargo run --manifest-path smoke-test/Cargo.toml
```
