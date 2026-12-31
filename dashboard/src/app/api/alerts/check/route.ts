import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { getAlertState, putAlertState } from "@/lib/dynamo";
import { collectFleetSnapshot } from "@/lib/metrics";

export const dynamic = "force-dynamic";

const REMINDER_INTERVAL_MS = 6 * 60 * 60 * 1000; // Re-notify persistent incident every 6h

function tokenMatches(authHeader: string | null, expected: string): boolean {
  if (!authHeader || !expected || !authHeader.startsWith("Bearer ")) {
    return false;
  }
  const provided = authHeader.slice(7).trim();
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

async function sendWebhook(url: string, title: string, message: string): Promise<boolean> {
  try {
    if (url.includes("discord.com/api/webhooks")) {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: `**${title}**\n${message}\nhttps://status.atlify.com` }),
      });
      return res.ok;
    }
    if (url.includes("hooks.slack.com")) {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: `*${title}*\n${message}\nhttps://status.atlify.com` }),
      });
      return res.ok;
    }
    if (url.includes("ntfy.sh") || url.includes("/ntfy")) {
      const res = await fetch(url, {
        method: "POST",
        headers: { Title: title, Click: "https://status.atlify.com" },
        body: message,
      });
      return res.ok;
    }
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title, message, url: "https://status.atlify.com" }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function GET(request: Request) {
  const expected =
    process.env.CRON_SECRET?.trim() || process.env.ATLIFY_METRICS_TOKEN?.trim() || "";
  if (!tokenMatches(request.headers.get("authorization"), expected)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const fleet = await collectFleetSnapshot();
  const alerts: string[] = [];

  for (const node of fleet.nodes) {
    if (node.status !== "operational") {
      alerts.push(`${node.region}: status=${node.status}${node.error ? ` (${node.error})` : ""}`);
    }
    if (node.tls.days_left !== null && node.tls.days_left < 14) {
      alerts.push(`${node.region}: TLS cert expires in ${node.tls.days_left} days`);
    }
    if (node.quota.pct_soft >= 80) {
      alerts.push(`${node.region}: monthly egress at ${node.quota.pct_soft.toFixed(1)}% of 900 GB cutoff`);
    }
  }

  const webhookUrl = process.env.ALERT_WEBHOOK_URL?.trim() || "";
  const activeKey = alerts.join(" | ");
  const now = Date.now();
  let notified = false;

  if (webhookUrl) {
    const prev = await getAlertState();
    if (alerts.length > 0) {
      const changed = !prev || prev.activeKey !== activeKey;
      const reminderDue = !prev || now - prev.lastSentAt >= REMINDER_INTERVAL_MS;
      if (changed || reminderDue) {
        notified = await sendWebhook(
          webhookUrl,
          `Atlify Relay Alert (${fleet.totals.nodes_online}/${fleet.totals.nodes_total} online)`,
          alerts.map((a) => `• ${a}`).join("\n"),
        );
        if (notified) {
          await putAlertState({ activeKey, lastSentAt: now });
        }
      }
    } else if (prev && prev.activeKey) {
      notified = await sendWebhook(
        webhookUrl,
        `Atlify Relays Recovered (${fleet.totals.nodes_online}/${fleet.totals.nodes_total} online)`,
        "All relay regions are operational, TLS certificates healthy, and egress within quota.",
      );
      await putAlertState({ activeKey: "", lastSentAt: now });
    }
  }

  return NextResponse.json(
    {
      ok: alerts.length === 0,
      overall_status: fleet.overall_status,
      nodes_online: fleet.totals.nodes_online,
      nodes_total: fleet.totals.nodes_total,
      alerts,
      notified,
    },
    { status: alerts.length === 0 ? 200 : 503 },
  );
}
