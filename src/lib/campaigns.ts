import type { ClickPair, ConversionLog, GoogleClick, LandingInfo, MetaClick, Visitor } from "./firestore.js";
import { channelOf, type Channel } from "./analytics.js";
import { pickEligibleClick } from "./matcher.js";

/**
 * Campaign analytics: which ad campaign (UTM values of the ad click's landing
 * page) brought each visitor, store visit and order. Pure (no Firestore); the
 * route loads the rows and passes them in.
 *
 * Every order belongs to exactly one row, so the rows add up to the totals.
 */

export type CampaignModel = "first" | "last";
export type CampaignGroup = "campaign" | "source" | "content" | "term";
export type CampaignPlatform = "google" | "meta" | "none";

type Clicks = Pick<Visitor, "click_ids">;

/** Which campaign something is credited to. `name` is null when the click had no such UTM. */
export interface CampaignRef {
  key: string;
  platform: CampaignPlatform;
  name: string | null;
}

export interface CampaignRow extends CampaignRef {
  visitors: number;
  store_visits: number;
  orders: number;
  store_orders: number;
  online_orders: number;
  value: number;
}

export interface CampaignOrder {
  key: string;
  order_id: string;
  event_time_ms: number;
  store: string;
  channel: Channel;
  amount: number;
  currency: string;
}

export interface CampaignSummary {
  rows: CampaignRow[];
  orders: CampaignOrder[];
}

const NO_CLICK: CampaignRef = { key: "none", platform: "none", name: null };

/** UTM values arrive with "+" for spaces (the tracker does not decode it). */
function clean(s?: string): string | null {
  return s?.replace(/\+/g, " ").replace(/\s+/g, " ").trim() || null;
}

function groupName(l: LandingInfo | undefined, group: CampaignGroup): string | null {
  switch (group) {
    case "source":
      return [clean(l?.utm_source), clean(l?.utm_medium)].filter(Boolean).join(" / ") || null;
    case "content":
      return clean(l?.utm_content);
    case "term":
      return clean(l?.utm_term);
    default:
      return clean(l?.utm_campaign);
  }
}

/**
 * The one click to credit, across both platforms and all of a person's visitor
 * docs. With a sale time, only clicks before it and inside the window count
 * (same rule as the matcher).
 */
export function campaignOf(
  visitors: Clicks[],
  model: CampaignModel,
  group: CampaignGroup,
  sale?: { ms: number; windowMs: number }
): CampaignRef {
  let best: { platform: "google" | "meta"; ms: number; landing?: LandingInfo } | null = null;
  for (const v of visitors) {
    for (const platform of ["google", "meta"] as const) {
      const pair: ClickPair<GoogleClick | MetaClick> | undefined = v.click_ids?.[platform];
      const click = sale
        ? pickEligibleClick(pair, model, sale.ms, sale.windowMs)?.click
        : model === "first"
          ? pair?.first ?? pair?.last
          : pair?.last ?? pair?.first;
      if (!click) continue;
      const ms = click.captured_at.toMillis();
      if (!best || (model === "first" ? ms < best.ms : ms > best.ms)) {
        best = { platform, ms, landing: click.landing };
      }
    }
  }
  if (!best) return NO_CLICK;
  const name = groupName(best.landing, group);
  // Case-insensitive, so "FB" and "fb" are one row.
  return { key: `${best.platform}:${name?.toLowerCase() ?? ""}`, platform: best.platform, name };
}

export function summarizeCampaigns(
  /** Visitors first seen in the range. */
  visitors: Clicks[],
  /** Orders and store visits in the range, each with its matched visitor docs. */
  events: Array<{ log: ConversionLog; visitors: Clicks[] }>,
  opts: { model: CampaignModel; group: CampaignGroup; windowMs: number; channel?: Channel }
): CampaignSummary {
  const rows = new Map<string, CampaignRow>();
  const rowFor = (ref: CampaignRef): CampaignRow => {
    let r = rows.get(ref.key);
    if (!r) {
      r = { ...ref, visitors: 0, store_visits: 0, orders: 0, store_orders: 0, online_orders: 0, value: 0 };
      rows.set(ref.key, r);
    }
    return r;
  };

  for (const v of visitors) rowFor(campaignOf([v], opts.model, opts.group)).visitors++;

  const orders: CampaignOrder[] = [];
  for (const { log, visitors: matched } of events) {
    const ms = log.event_time.toMillis();
    const channel = channelOf(log);
    const isVisit = log.event_type === "store_visit";
    // The channel filter is about orders; store visits are always offline.
    if (!isVisit && opts.channel && channel !== opts.channel) continue;

    const ref = campaignOf(matched, opts.model, opts.group, { ms, windowMs: opts.windowMs });
    const row = rowFor(ref);
    if (isVisit) {
      row.store_visits++;
      continue;
    }
    const amount = Number(log.order_amount) || 0;
    row.orders++;
    row.value += amount;
    if (channel === "online") row.online_orders++;
    else row.store_orders++;
    orders.push({
      key: ref.key,
      order_id: log.order_id,
      event_time_ms: ms,
      store: log.store_name || "(no store)",
      channel,
      amount,
      currency: log.currency,
    });
  }

  return {
    rows: [...rows.values()]
      .map((r) => ({ ...r, value: Math.round(r.value * 100) / 100 }))
      .sort((a, b) => b.value - a.value || b.orders - a.orders || b.visitors - a.visitors),
    orders: orders.sort((a, b) => b.event_time_ms - a.event_time_ms),
  };
}
