//! Zero-inbound, non-root outbound telemetry pusher for Atlify Iroh relay nodes.
//!
//! Opens NO listening sockets and spawns NO subprocesses. Every 15 seconds,
//! collects aggregate operational metrics from `/proc`, `/sys`, local Prometheus
//! (`127.0.0.1:9090`), and `/var/lib/iroh-bandwidth-guard`, maintains a 60-minute
//! (240-point) ring buffer, and pushes a Bearer-authenticated HTTPS POST to
//! `https://status.atlify.com/api/ingest`.

use std::collections::{HashMap, VecDeque};
use std::env;
use std::fs;
use std::net::{SocketAddr, TcpStream};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use rustls::pki_types::ServerName;
use rustls::{ClientConfig, ClientConnection, RootCertStore, StreamOwned};
use serde::Serialize;
use x509_parser::prelude::FromDer;

const DEFAULT_INGEST_URL: &str = "https://status.atlify.com/api/ingest";
const PROM_URL: &str = "http://127.0.0.1:9090/metrics";
const STATE_FILE: &str = "/var/lib/iroh-bandwidth-guard/tx_state";
const HISTORY_FILE: &str = "/var/lib/iroh-bandwidth-guard/history.csv";
const AWS_QUOTA_BYTES: u64 = 1024 * 1_000_000_000;
const SAMPLE_INTERVAL: Duration = Duration::from_secs(15);
const RING_SIZE: usize = 240; // 60 minutes @ 15s

#[derive(Clone, Serialize)]
struct SeriesPoint {
    ts: u64,
    active_clients: u64,
    tx_bps: f64,
    rx_bps: f64,
    relayed_bps: f64,
    cpu_pct: f64,
    mem_pct: f64,
    packets_sent_ps: f64,
    packets_dropped_ps: f64,
    accepts_pm: f64,
}

#[derive(Clone, Serialize)]
struct DailyHistoryRow {
    date: String,
    month_tx_bytes: u64,
    relay_sent_bytes: u64,
    relay_recv_bytes: u64,
    unique_clients: u64,
}

#[derive(Serialize)]
struct RelayInfo {
    version: &'static str,
    running: bool,
    auth_mode: &'static str,
    active_clients: u64,
    accepts_total: u64,
    disconnects_total: u64,
    unique_client_keys: u64,
    bytes_sent_total: u64,
    bytes_recv_total: u64,
    packets_sent_total: u64,
    packets_dropped_total: u64,
    ratelimited_bytes_total: u64,
    ratelimited_conns_total: u64,
    qad_incoming_total: u64,
    qad_error_total: u64,
    per_client_mbps: u64,
    per_client_burst_mb: u64,
}

#[derive(Serialize)]
struct QuotaInfo {
    month_utc: String,
    tx_bytes: u64,
    soft_limit_bytes: u64,
    aws_quota_bytes: u64,
    pct_soft: f64,
    pct_aws: f64,
    projected_30d_bytes: u64,
    peak_cap_mbps: u64,
    paused: bool,
}

#[derive(Serialize)]
struct HostInfo {
    cpu_pct: f64,
    load_1m: f64,
    mem_used_mb: f64,
    mem_total_mb: f64,
    relay_rss_mb: f64,
    max_fds: u64,
}

#[derive(Clone, Default, Serialize)]
struct TlsInfo {
    expires_at: Option<String>,
    days_left: Option<u64>,
}

#[derive(Serialize)]
struct Snapshot<'a> {
    region: &'a str,
    hostname: &'a str,
    url: String,
    status: &'static str,
    probe_ms: Option<u64>,
    sampled_at: String,
    uptime_secs: u64,
    relay: RelayInfo,
    quota: QuotaInfo,
    host: HostInfo,
    tls: TlsInfo,
    series: Vec<SeriesPoint>,
    daily_history: Vec<DailyHistoryRow>,
}

struct TlsCache {
    info: TlsInfo,
    checked_at: Option<Instant>,
}

fn round1(v: f64) -> f64 {
    (v * 10.0).round() / 10.0
}

fn round2(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}

fn round3(v: f64) -> f64 {
    (v * 1000.0).round() / 1000.0
}

fn now_unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

/// Howard Hinnant's civil-from-days algorithm: converts days since 1970-01-01 to (Y, M, D).
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    (y, m as u32, d as u32)
}

/// Howard Hinnant's days-from-civil algorithm: converts (Y, M, D) to days since 1970-01-01.
fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m = m as u64;
    let d = d as u64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe as i64 - 719_468
}

fn format_iso_utc(unix_secs: i64) -> String {
    let days = unix_secs.div_euclid(86_400);
    let rem = unix_secs.rem_euclid(86_400);
    let (y, m, d) = civil_from_days(days);
    let h = rem / 3600;
    let min = (rem % 3600) / 60;
    let s = rem % 60;
    format!("{y:04}-{m:02}-{d:02}T{h:02}:{min:02}:{s:02}+00:00")
}

fn current_month_and_days_elapsed(unix_secs: u64) -> (String, f64) {
    let days = (unix_secs as i64).div_euclid(86_400);
    let (y, m, _) = civil_from_days(days);
    let month_start_secs = (days_from_civil(y, m, 1) * 86_400).max(0) as u64;
    let elapsed_days = (unix_secs.saturating_sub(month_start_secs) as f64 / 86_400.0).max(0.05);
    (format!("{y:04}-{m:02}"), elapsed_days)
}

fn detect_default_iface() -> String {
    if let Ok(text) = fs::read_to_string("/proc/net/route") {
        for line in text.lines().skip(1) {
            let mut cols = line.split_whitespace();
            if let (Some(iface), Some(dest)) = (cols.next(), cols.next())
                && dest == "00000000"
            {
                return iface.to_string();
            }
        }
    }
    "ens5".to_string()
}

fn read_net_bytes(iface: &str) -> (u64, u64) {
    let rx = fs::read_to_string(format!("/sys/class/net/{iface}/statistics/rx_bytes"))
        .ok()
        .and_then(|s| s.trim().parse::<u64>().ok())
        .unwrap_or(0);
    let tx = fs::read_to_string(format!("/sys/class/net/{iface}/statistics/tx_bytes"))
        .ok()
        .and_then(|s| s.trim().parse::<u64>().ok())
        .unwrap_or(0);
    (rx, tx)
}

fn read_cpu_times() -> (u64, u64) {
    if let Ok(text) = fs::read_to_string("/proc/stat")
        && let Some(line) = text.lines().next()
    {
        let nums: Vec<u64> = line
            .split_whitespace()
            .skip(1)
            .filter_map(|s| s.parse::<u64>().ok())
            .collect();
        if nums.len() >= 4 {
            let idle = nums[3] + nums.get(4).copied().unwrap_or(0);
            let total: u64 = nums.iter().sum();
            return (idle, total);
        }
    }
    (0, 1)
}

fn read_mem_info() -> (f64, f64) {
    let mut total_kb = 0u64;
    let mut avail_kb = 0u64;
    if let Ok(text) = fs::read_to_string("/proc/meminfo") {
        for line in text.lines() {
            if let Some(rest) = line.strip_prefix("MemTotal:") {
                total_kb = rest
                    .split_whitespace()
                    .next()
                    .and_then(|v| v.parse().ok())
                    .unwrap_or(0);
            } else if let Some(rest) = line.strip_prefix("MemAvailable:") {
                avail_kb = rest
                    .split_whitespace()
                    .next()
                    .and_then(|v| v.parse().ok())
                    .unwrap_or(0);
            }
        }
    }
    let total_mb = total_kb as f64 / 1024.0;
    let avail_mb = avail_kb as f64 / 1024.0;
    (round1((total_mb - avail_mb).max(0.0)), round1(total_mb))
}

fn read_uptime_secs() -> u64 {
    fs::read_to_string("/proc/uptime")
        .ok()
        .and_then(|s| s.split_whitespace().next()?.parse::<f64>().ok())
        .map(|v| v.max(0.0) as u64)
        .unwrap_or(0)
}

fn read_load_1m() -> f64 {
    fs::read_to_string("/proc/loadavg")
        .ok()
        .and_then(|s| s.split_whitespace().next()?.parse::<f64>().ok())
        .map(round2)
        .unwrap_or(0.0)
}

fn read_prom_metrics(agent: &ureq::Agent) -> HashMap<String, f64> {
    let mut map = HashMap::new();
    let Ok(mut resp) = agent.get(PROM_URL).call() else {
        return map;
    };
    let Ok(text) = resp.body_mut().read_to_string() else {
        return map;
    };
    for line in text.lines() {
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let mut parts = line.split_whitespace();
        if let (Some(k), Some(v)) = (parts.next(), parts.next())
            && k.starts_with("relayserver_")
            && let Ok(num) = v.parse::<f64>()
        {
            map.insert(k.to_string(), num);
        }
    }
    map
}

fn read_relay_proc_info() -> (bool, f64, u64) {
    let Ok(entries) = fs::read_dir("/proc") else {
        return (false, 0.0, 0);
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(pid) = name.to_str() else { continue };
        if !pid.bytes().all(|b| b.is_ascii_digit()) {
            continue;
        }
        let Ok(comm) = fs::read_to_string(format!("/proc/{pid}/comm")) else {
            continue;
        };
        if comm.trim() != "iroh-relay" {
            continue;
        }
        let mut rss_mb = 0.0;
        if let Ok(status) = fs::read_to_string(format!("/proc/{pid}/status")) {
            for line in status.lines() {
                if let Some(rest) = line.strip_prefix("VmRSS:") {
                    if let Some(kb) = rest.split_whitespace().next().and_then(|v| v.parse::<f64>().ok()) {
                        rss_mb = round2(kb / 1024.0);
                    }
                    break;
                }
            }
        }
        let mut max_fds = 65_536u64;
        if let Ok(limits) = fs::read_to_string(format!("/proc/{pid}/limits")) {
            for line in limits.lines() {
                if line.starts_with("Max open files") {
                    if let Some(v) = line.split_whitespace().nth(3).and_then(|s| s.parse::<u64>().ok()) {
                        max_fds = v;
                    }
                    break;
                }
            }
        }
        return (true, rss_mb, max_fds);
    }
    (false, 0.0, 0)
}

fn read_tx_state(default_month: &str) -> (String, u64) {
    let mut month = default_month.to_string();
    let mut total = 0u64;
    if let Ok(text) = fs::read_to_string(STATE_FILE) {
        for line in text.lines() {
            if let Some(v) = line.strip_prefix("MONTH=") {
                month = v.trim().to_string();
            } else if let Some(v) = line.strip_prefix("TOTAL_BYTES=") {
                total = v.trim().parse().unwrap_or(0);
            }
        }
    }
    (month, total)
}

fn read_daily_history() -> Vec<DailyHistoryRow> {
    let mut rows = Vec::new();
    let Ok(text) = fs::read_to_string(HISTORY_FILE) else {
        return rows;
    };
    for line in text.lines().skip(1) {
        let cols: Vec<&str> = line.split(',').collect();
        if cols.len() < 5 {
            continue;
        }
        rows.push(DailyHistoryRow {
            date: cols[0].trim().to_string(),
            month_tx_bytes: cols[1].trim().parse().unwrap_or(0),
            relay_sent_bytes: cols[2].trim().parse().unwrap_or(0),
            relay_recv_bytes: cols[3].trim().parse().unwrap_or(0),
            unique_clients: cols[4].trim().parse().unwrap_or(0),
        });
    }
    if rows.len() > 30 {
        rows.drain(..rows.len() - 30);
    }
    rows
}

fn refresh_tls_info(hostname: &str, tls_config: &Arc<ClientConfig>, cache: &mut TlsCache) -> TlsInfo {
    if cache.info.expires_at.is_some()
        && cache
            .checked_at
            .is_some_and(|t| t.elapsed() < Duration::from_secs(3600))
    {
        return cache.info.clone();
    }

    let addr: SocketAddr = ([127, 0, 0, 1], 443).into();
    if let Ok(stream) = TcpStream::connect_timeout(&addr, Duration::from_secs(3)) {
        let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
        let _ = stream.set_write_timeout(Some(Duration::from_secs(3)));
        if let Ok(server_name) = ServerName::try_from(hostname.to_string())
            && let Ok(conn) = ClientConnection::new(Arc::clone(tls_config), server_name)
        {
            let mut tls = StreamOwned::new(conn, stream);
            // Drive handshake to completion so peer certificates are available.
            while tls.conn.is_handshaking() {
                if tls.conn.complete_io(&mut tls.sock).is_err() {
                    break;
                }
            }
            if let Some(certs) = tls.conn.peer_certificates()
                && let Some(leaf) = certs.first()
                && let Ok((_, cert)) = x509_parser::certificate::X509Certificate::from_der(leaf.as_ref())
            {
                let not_after = cert.validity().not_after.timestamp();
                let now = now_unix_secs() as i64;
                let days_left = ((not_after - now).max(0) / 86_400) as u64;
                cache.info = TlsInfo {
                    expires_at: Some(format_iso_utc(not_after)),
                    days_left: Some(days_left),
                };
                cache.checked_at = Some(Instant::now());
            }
        }
    }

    cache.info.clone()
}

fn prom_u64(prom: &HashMap<String, f64>, key: &str) -> u64 {
    prom.get(key).copied().unwrap_or(0.0).max(0.0) as u64
}

#[allow(clippy::too_many_arguments)]
fn build_snapshot<'a>(
    region: &'a str,
    hostname: &'a str,
    soft_limit_bytes: u64,
    last_push_ms: Option<u64>,
    prom: &HashMap<String, f64>,
    running: bool,
    relay_rss_mb: f64,
    max_fds: u64,
    tls: TlsInfo,
    series: &VecDeque<SeriesPoint>,
) -> Snapshot<'a> {
    let now_s = now_unix_secs();
    let (default_month, days_elapsed) = current_month_and_days_elapsed(now_s);
    let (month_utc, tx_bytes) = read_tx_state(&default_month);
    let (mem_used_mb, mem_total_mb) = read_mem_info();
    let projected_30d = ((tx_bytes as f64 / days_elapsed) * 30.0) as u64;
    let quota_paused = !running && tx_bytes >= soft_limit_bytes;

    let status = if running && !prom.is_empty() {
        "operational"
    } else if quota_paused {
        "quota_paused"
    } else {
        "degraded"
    };

    let accepts = prom_u64(prom, "relayserver_accepts_total");
    let disconnects = prom_u64(prom, "relayserver_disconnects_total");
    let latest_cpu = series.back().map(|p| p.cpu_pct).unwrap_or(0.0);

    Snapshot {
        region,
        hostname,
        url: format!("https://{hostname}"),
        status,
        probe_ms: last_push_ms,
        sampled_at: format_iso_utc(now_s as i64),
        uptime_secs: read_uptime_secs(),
        relay: RelayInfo {
            version: "1.7.0",
            running,
            auth_mode: "shared_token",
            active_clients: if running {
                accepts.saturating_sub(disconnects)
            } else {
                0
            },
            accepts_total: accepts,
            disconnects_total: disconnects,
            unique_client_keys: prom_u64(prom, "relayserver_unique_client_keys_total"),
            bytes_sent_total: prom_u64(prom, "relayserver_bytes_sent_total"),
            bytes_recv_total: prom_u64(prom, "relayserver_bytes_recv_total"),
            packets_sent_total: prom_u64(prom, "relayserver_send_packets_sent_total"),
            packets_dropped_total: prom_u64(prom, "relayserver_send_packets_dropped_total"),
            ratelimited_bytes_total: prom_u64(prom, "relayserver_bytes_rx_ratelimited_total"),
            ratelimited_conns_total: prom_u64(prom, "relayserver_conns_rx_ratelimited_total"),
            qad_incoming_total: prom_u64(prom, "relayserver_qad_incoming_total"),
            qad_error_total: prom_u64(prom, "relayserver_qad_incoming_error_total"),
            per_client_mbps: 16,
            per_client_burst_mb: 10,
        },
        quota: QuotaInfo {
            month_utc,
            tx_bytes,
            soft_limit_bytes,
            aws_quota_bytes: AWS_QUOTA_BYTES,
            pct_soft: round3((tx_bytes as f64 / soft_limit_bytes.max(1) as f64) * 100.0),
            pct_aws: round3((tx_bytes as f64 / AWS_QUOTA_BYTES as f64) * 100.0),
            projected_30d_bytes: projected_30d,
            peak_cap_mbps: 50,
            paused: quota_paused,
        },
        host: HostInfo {
            cpu_pct: latest_cpu,
            load_1m: read_load_1m(),
            mem_used_mb,
            mem_total_mb,
            relay_rss_mb,
            max_fds,
        },
        tls,
        series: series.iter().cloned().collect(),
        daily_history: read_daily_history(),
    }
}

fn push_snapshot(
    agent: &ureq::Agent,
    ingest_url: &str,
    auth_header: &str,
    snapshot: &Snapshot<'_>,
    last_push_ms: &mut Option<u64>,
) {
    let Ok(body) = serde_json::to_vec(snapshot) else {
        eprintln!("push failed: json serialization error");
        return;
    };
    let t0 = Instant::now();
    match agent
        .post(ingest_url)
        .header("Authorization", auth_header)
        .header("Content-Type", "application/json")
        .header("User-Agent", "atlify-metrics-pusher/2.0-rust")
        .send(&body[..])
    {
        Ok(mut resp) => {
            let _ = resp.body_mut().read_to_string();
            *last_push_ms = Some(t0.elapsed().as_millis() as u64);
        }
        Err(err) => {
            eprintln!("push failed: {err}");
        }
    }
}

fn main() {
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();

    let token = env::var("ATLIFY_METRICS_TOKEN").unwrap_or_default();
    let token = token.trim().to_string();
    if token.is_empty() {
        eprintln!("ATLIFY_METRICS_TOKEN must be set");
        std::process::exit(1);
    }

    let ingest_url = env::var("ATLIFY_INGEST_URL")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| DEFAULT_INGEST_URL.to_string());
    let region = env::var("RELAY_REGION").unwrap_or_else(|_| "unknown".to_string());
    let hostname = env::var("RELAY_HOSTNAME").unwrap_or_else(|_| "localhost".to_string());
    let soft_limit_bytes: u64 = env::var("MONTHLY_LIMIT_BYTES")
        .ok()
        .and_then(|s| s.trim().parse().ok())
        .unwrap_or(900_000_000_000);

    let iface = detect_default_iface();
    let auth_header = format!("Bearer {token}");

    let mut root_store = RootCertStore::empty();
    root_store.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    let tls_config = Arc::new(
        ClientConfig::builder_with_provider(Arc::new(
            rustls::crypto::aws_lc_rs::default_provider(),
        ))
        .with_safe_default_protocol_versions()
        .expect("valid TLS protocol versions")
        .with_root_certificates(root_store)
        .with_no_client_auth(),
    );

    let prom_agent = ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(2)))
        .build()
        .new_agent();
    let push_agent = ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(8)))
        .build()
        .new_agent();

    println!(
        "atlify-metrics-pusher (rust) started for {region} ({hostname}) iface={iface} -> {ingest_url} (zero open ports)"
    );

    let mut series: VecDeque<SeriesPoint> = VecDeque::with_capacity(RING_SIZE);
    let mut tls_cache = TlsCache {
        info: TlsInfo::default(),
        checked_at: None,
    };
    let mut last_push_ms: Option<u64> = None;

    let (mut prev_idle, mut prev_total) = read_cpu_times();
    let (mut prev_rx, mut prev_tx) = read_net_bytes(&iface);
    let prev_prom = read_prom_metrics(&prom_agent);
    let mut prev_relayed = prev_prom.get("relayserver_bytes_sent_total").copied().unwrap_or(0.0)
        + prev_prom.get("relayserver_bytes_recv_total").copied().unwrap_or(0.0);
    let mut prev_pkts_sent = prev_prom
        .get("relayserver_send_packets_sent_total")
        .copied()
        .unwrap_or(0.0);
    let mut prev_pkts_dropped = prev_prom
        .get("relayserver_send_packets_dropped_total")
        .copied()
        .unwrap_or(0.0);
    let mut prev_accepts = prev_prom
        .get("relayserver_accepts_total")
        .copied()
        .unwrap_or(0.0);
    let mut prev_t = Instant::now();

    // Initial point + immediate push on startup
    let (running, rss_mb, max_fds) = read_relay_proc_info();
    let accepts = prom_u64(&prev_prom, "relayserver_accepts_total");
    let disconnects = prom_u64(&prev_prom, "relayserver_disconnects_total");
    let (mem_used, mem_total) = read_mem_info();
    series.push_back(SeriesPoint {
        ts: now_unix_ms(),
        active_clients: if running {
            accepts.saturating_sub(disconnects)
        } else {
            0
        },
        tx_bps: 0.0,
        rx_bps: 0.0,
        relayed_bps: 0.0,
        cpu_pct: 0.0,
        mem_pct: if mem_total > 0.0 {
            round1((mem_used / mem_total) * 100.0)
        } else {
            0.0
        },
        packets_sent_ps: 0.0,
        packets_dropped_ps: 0.0,
        accepts_pm: 0.0,
    });
    let tls_info = refresh_tls_info(&hostname, &tls_config, &mut tls_cache);
    let snap = build_snapshot(
        &region,
        &hostname,
        soft_limit_bytes,
        last_push_ms,
        &prev_prom,
        running,
        rss_mb,
        max_fds,
        tls_info,
        &series,
    );
    push_snapshot(&push_agent, &ingest_url, &auth_header, &snap, &mut last_push_ms);

    loop {
        // Sleep until the next 15-second wall-clock boundary so push latency
        // never causes sample timestamps to drift across chart buckets.
        let interval_ms = SAMPLE_INTERVAL.as_millis() as u64;
        let now_ms = now_unix_ms();
        let next_tick_ms = ((now_ms / interval_ms) + 1) * interval_ms;
        let sleep_ms = next_tick_ms.saturating_sub(now_ms).max(1_000);
        thread::sleep(Duration::from_millis(sleep_ms));

        let now_t = Instant::now();
        let dt = now_t.duration_since(prev_t).as_secs_f64().max(1.0);

        let (idle, total) = read_cpu_times();
        let d_idle = idle.saturating_sub(prev_idle);
        let d_total = total.saturating_sub(prev_total).max(1);
        let cpu_pct = round1(((1.0 - d_idle as f64 / d_total as f64) * 100.0).clamp(0.0, 100.0));
        prev_idle = idle;
        prev_total = total;

        let (rx, tx) = read_net_bytes(&iface);
        let rx_bps = round1(rx.saturating_sub(prev_rx) as f64 / dt);
        let tx_bps = round1(tx.saturating_sub(prev_tx) as f64 / dt);
        prev_rx = rx;
        prev_tx = tx;

        let prom = read_prom_metrics(&prom_agent);
        let relayed = prom.get("relayserver_bytes_sent_total").copied().unwrap_or(0.0)
            + prom.get("relayserver_bytes_recv_total").copied().unwrap_or(0.0);
        let relayed_bps = round1((relayed - prev_relayed).max(0.0) / dt);
        prev_relayed = relayed;

        let pkts_sent = prom
            .get("relayserver_send_packets_sent_total")
            .copied()
            .unwrap_or(0.0);
        let pkts_dropped = prom
            .get("relayserver_send_packets_dropped_total")
            .copied()
            .unwrap_or(0.0);
        let accepts_f = prom
            .get("relayserver_accepts_total")
            .copied()
            .unwrap_or(0.0);
        let packets_sent_ps = round2((pkts_sent - prev_pkts_sent).max(0.0) / dt);
        let packets_dropped_ps = round2((pkts_dropped - prev_pkts_dropped).max(0.0) / dt);
        let accepts_pm = round2(((accepts_f - prev_accepts).max(0.0) / dt) * 60.0);
        prev_pkts_sent = pkts_sent;
        prev_pkts_dropped = pkts_dropped;
        prev_accepts = accepts_f;

        prev_t = now_t;

        let (running, rss_mb, max_fds) = read_relay_proc_info();
        let accepts = prom_u64(&prom, "relayserver_accepts_total");
        let disconnects = prom_u64(&prom, "relayserver_disconnects_total");
        let (mem_used, mem_total) = read_mem_info();

        if series.len() == RING_SIZE {
            series.pop_front();
        }
        series.push_back(SeriesPoint {
            ts: now_unix_ms(),
            active_clients: if running {
                accepts.saturating_sub(disconnects)
            } else {
                0
            },
            tx_bps,
            rx_bps,
            relayed_bps,
            cpu_pct,
            mem_pct: if mem_total > 0.0 {
                round1((mem_used / mem_total) * 100.0)
            } else {
                0.0
            },
            packets_sent_ps,
            packets_dropped_ps,
            accepts_pm,
        });

        let tls_info = refresh_tls_info(&hostname, &tls_config, &mut tls_cache);
        let snap = build_snapshot(
            &region,
            &hostname,
            soft_limit_bytes,
            last_push_ms,
            &prom,
            running,
            rss_mb,
            max_fds,
            tls_info,
            &series,
        );
        push_snapshot(&push_agent, &ingest_url, &auth_header, &snap, &mut last_push_ms);
    }
}
