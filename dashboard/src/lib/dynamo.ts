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
  let finalSnapshot = snapshot;

  try {
    const existing = await client.send(
      new GetItemCommand({
        TableName: tableName,
        Key: { region: { S: region } },
        ProjectionExpression: needsSeriesMerge ? "uptime_days, payload" : "uptime_days",
      }),
    );

    if (existing.Item?.uptime_days?.S) {
      try {
        uptimeDays = JSON.parse(existing.Item.uptime_days.S) as UptimeDayCounts;
      } catch {
        uptimeDays = {};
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
      },
    }),
  );
}

export interface StoredNodeRecord {
  region: string;
  receivedAt: number;
  snapshot: NodeSnapshot;
  uptimeDays: UptimeDayCounts;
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
    const payload = item.payload?.S;
    const receivedAt = Number(item.received_at?.N ?? 0);
    if (!region || !payload) continue;
    let uptimeDays: UptimeDayCounts = {};
    if (item.uptime_days?.S) {
      try {
        uptimeDays = JSON.parse(item.uptime_days.S) as UptimeDayCounts;
      } catch {
        uptimeDays = {};
      }
    }
    try {
      const snapshot = JSON.parse(payload) as NodeSnapshot;
      out.push({ region, receivedAt, snapshot, uptimeDays });
    } catch {
      // skip corrupted record
    }
  }
  return out;
}
