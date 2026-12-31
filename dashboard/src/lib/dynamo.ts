import {
  DynamoDBClient,
  GetItemCommand,
  PutItemCommand,
  ScanCommand,
} from "@aws-sdk/client-dynamodb";
import type { NodeSnapshot, SeriesPoint } from "@/lib/types";

let cachedClient: DynamoDBClient | null = null;

function getClient(): DynamoDBClient {
  if (cachedClient) return cachedClient;
  const region = process.env.METRICS_AWS_REGION?.trim() || "us-west-2";
  const accessKeyId = process.env.METRICS_AWS_ACCESS_KEY_ID?.trim() || "";
  const secretAccessKey = process.env.METRICS_AWS_SECRET_ACCESS_KEY?.trim() || "";
  cachedClient = new DynamoDBClient({
    region,
    credentials:
      accessKeyId && secretAccessKey
        ? { accessKeyId, secretAccessKey }
        : undefined,
  });
  return cachedClient;
}

function getTableName(): string {
  return process.env.METRICS_DYNAMODB_TABLE?.trim() || "atlify-relay-metrics";
}

export type UptimeDayCounts = Record<string, { ok: number; total: number }>;

const MAX_SERIES_POINTS = 240;
const SERIES_WINDOW_MS = 65 * 60 * 1000;
const BUCKET_24H_MS = 5 * 60 * 1000; // 5-minute rollup buckets
const MAX_24H_POINTS = 288; // 24 hours
const WINDOW_24H_MS = 24 * 60 * 60 * 1000;

function mergeSeries(existing: SeriesPoint[], incoming: SeriesPoint[]): SeriesPoint[] {
  if (incoming.length >= MAX_SERIES_POINTS || existing.length === 0) {
    return incoming.slice(-MAX_SERIES_POINTS);
  }
  const now = Date.now();
  const earliestIncoming = incoming[0]?.ts ?? now;
  const preserved = existing.filter(
    (pt) => pt.ts >= now - SERIES_WINDOW_MS && pt.ts < earliestIncoming - 5_000,
  );
  return [...preserved, ...incoming]
    .sort((a, b) => a.ts - b.ts)
    .slice(-MAX_SERIES_POINTS);
}

function mergeSeries24h(existing: SeriesPoint[], fineSeries: SeriesPoint[]): SeriesPoint[] {
  const byBucket = new Map<number, SeriesPoint>();
  const cutoff = Date.now() - WINDOW_24H_MS;

  for (const pt of existing) {
    if (pt.ts >= cutoff) {
      const b = Math.floor(pt.ts / BUCKET_24H_MS) * BUCKET_24H_MS;
      byBucket.set(b, { ...pt, ts: b });
    }
  }

  // Group incoming fine-grained points into 5-minute buckets
  const grouped = new Map<number, SeriesPoint[]>();
  for (const pt of fineSeries) {
    if (pt.ts < cutoff) continue;
    const b = Math.floor(pt.ts / BUCKET_24H_MS) * BUCKET_24H_MS;
    const list = grouped.get(b);
    if (list) list.push(pt);
    else grouped.set(b, [pt]);
  }

  for (const [b, pts] of grouped.entries()) {
    const n = pts.length;
    let maxClients = 0;
    let txSum = 0;
    let rxSum = 0;
    let relSum = 0;
    let cpuSum = 0;
    let memSum = 0;
    let pktSentSum = 0;
    let pktDropSum = 0;
    let accSum = 0;
    for (const p of pts) {
      if (p.active_clients > maxClients) maxClients = p.active_clients;
      txSum += p.tx_bps;
      rxSum += p.rx_bps;
      relSum += p.relayed_bps;
      cpuSum += p.cpu_pct;
      memSum += p.mem_pct;
      pktSentSum += p.packets_sent_ps ?? 0;
      pktDropSum += p.packets_dropped_ps ?? 0;
      accSum += p.accepts_pm ?? 0;
    }
    byBucket.set(b, {
      ts: b,
      active_clients: maxClients,
      tx_bps: Number((txSum / n).toFixed(1)),
      rx_bps: Number((rxSum / n).toFixed(1)),
      relayed_bps: Number((relSum / n).toFixed(1)),
      cpu_pct: Number((cpuSum / n).toFixed(1)),
      mem_pct: Number((memSum / n).toFixed(1)),
      packets_sent_ps: Number((pktSentSum / n).toFixed(2)),
      packets_dropped_ps: Number((pktDropSum / n).toFixed(2)),
      accepts_pm: Number((accSum / n).toFixed(2)),
    });
  }

  return Array.from(byBucket.values())
    .sort((a, b) => a.ts - b.ts)
    .slice(-MAX_24H_POINTS);
}

function trimUptimeDays(map: UptimeDayCounts): UptimeDayCounts {
  const keys = Object.keys(map).sort();
  if (keys.length <= 35) return map;
  const trimmed: UptimeDayCounts = {};
  for (const k of keys.slice(-35)) {
    trimmed[k] = map[k];
  }
  return trimmed;
}

export async function putNodeSnapshot(
  region: string,
  snapshot: NodeSnapshot,
): Promise<void> {
  const client = getClient();
  const tableName = getTableName();
  const receivedAt = Date.now();
  const needsSeriesMerge = snapshot.series.length < MAX_SERIES_POINTS;

  let uptimeDays: UptimeDayCounts = {};
  let existing24h: SeriesPoint[] = [];
  let finalSnapshot = snapshot;

  try {
    const existing = await client.send(
      new GetItemCommand({
        TableName: tableName,
        Key: { region: { S: region } },
        ProjectionExpression: needsSeriesMerge
          ? "uptime_days, series_24h, payload"
          : "uptime_days, series_24h",
      }),
    );

    if (existing.Item?.uptime_days?.S) {
      try {
        uptimeDays = JSON.parse(existing.Item.uptime_days.S) as UptimeDayCounts;
      } catch {
        uptimeDays = {};
      }
    }

    if (existing.Item?.series_24h?.S) {
      try {
        existing24h = JSON.parse(existing.Item.series_24h.S) as SeriesPoint[];
      } catch {
        existing24h = [];
      }
    }

    if (needsSeriesMerge && existing.Item?.payload?.S) {
      try {
        const prev = JSON.parse(existing.Item.payload.S) as NodeSnapshot;
        if (Array.isArray(prev.series) && prev.series.length > 0) {
          finalSnapshot = {
            ...snapshot,
            series: mergeSeries(prev.series, snapshot.series),
          };
        }
      } catch {
        // ignore corrupted prior payload
      }
    }
  } catch {
    // Proceed with fresh write if GetItem fails transiently
  }

  const series24h = mergeSeries24h(existing24h, finalSnapshot.series);

  const todayUtc = new Date(receivedAt).toISOString().slice(0, 10);
  const curDay = uptimeDays[todayUtc] ?? { ok: 0, total: 0 };
  uptimeDays[todayUtc] = {
    ok: curDay.ok + (snapshot.status === "operational" ? 1 : 0),
    total: curDay.total + 1,
  };
  uptimeDays = trimUptimeDays(uptimeDays);

  await client.send(
    new PutItemCommand({
      TableName: tableName,
      Item: {
        region: { S: region },
        received_at: { N: String(receivedAt) },
        payload: { S: JSON.stringify(finalSnapshot) },
        uptime_days: { S: JSON.stringify(uptimeDays) },
        series_24h: { S: JSON.stringify(series24h) },
      },
    }),
  );
}

export interface AlertStateRecord {
  activeKey: string;
  lastSentAt: number;
}

const ALERT_META_KEY = "_alerts_meta";

export async function getAlertState(): Promise<AlertStateRecord | null> {
  try {
    const res = await getClient().send(
      new GetItemCommand({
        TableName: getTableName(),
        Key: { region: { S: ALERT_META_KEY } },
      }),
    );
    const activeKey = res.Item?.active_key?.S ?? "";
    const lastSentAt = Number(res.Item?.last_sent_at?.N ?? 0);
    return { activeKey, lastSentAt };
  } catch {
    return null;
  }
}

export async function putAlertState(state: AlertStateRecord): Promise<void> {
  await getClient().send(
    new PutItemCommand({
      TableName: getTableName(),
      Item: {
        region: { S: ALERT_META_KEY },
        active_key: { S: state.activeKey },
        last_sent_at: { N: String(state.lastSentAt) },
      },
    }),
  );
}

export interface StoredNodeRecord {
  region: string;
  receivedAt: number;
  snapshot: NodeSnapshot;
  uptimeDays: UptimeDayCounts;
  series24h: SeriesPoint[];
}

export async function scanNodeSnapshots(): Promise<StoredNodeRecord[]> {
  const client = getClient();
  const res = await client.send(
    new ScanCommand({
      TableName: getTableName(),
      Limit: 32,
    }),
  );
  const out: StoredNodeRecord[] = [];
  for (const item of res.Items ?? []) {
    const region = item.region?.S;
    if (!region || region.startsWith("_")) continue;
    const payload = item.payload?.S;
    const receivedAt = Number(item.received_at?.N ?? 0);
    if (!payload) continue;
    let uptimeDays: UptimeDayCounts = {};
    if (item.uptime_days?.S) {
      try {
        uptimeDays = JSON.parse(item.uptime_days.S) as UptimeDayCounts;
      } catch {
        uptimeDays = {};
      }
    }
    let series24h: SeriesPoint[] = [];
    if (item.series_24h?.S) {
      try {
        series24h = JSON.parse(item.series_24h.S) as SeriesPoint[];
      } catch {
        series24h = [];
      }
    }
    try {
      const snapshot = JSON.parse(payload) as NodeSnapshot;
      out.push({ region, receivedAt, snapshot, uptimeDays, series24h });
    } catch {
      // skip corrupted record
    }
  }
  return out;
}
