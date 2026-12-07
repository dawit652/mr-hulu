import { z } from "zod";
import { ValidationError } from "./errors.js";
import {
  RawConfigSchema,
  RawEventSchema,
  RawMarketSchema,
  type RawConfig,
  type RawEvent,
  type RawMarket,
  type RawOutcome,
} from "./schemas.js";
import type {
  Competitor,
  HomeAway,
  Market,
  Match,
  Outcome,
  SkippedMarketWarning,
  SportConfig,
} from "./types.js";

export interface ParseOptions {
  /** Called once per skipped market. Defaults to console.warn so dropped data is never silent. */
  onWarning?: (warning: SkippedMarketWarning) => void;
}

/**
 * Validates and normalizes a match payload. `source` (usually the request URL)
 * is attached to any ValidationError or warning so failures are traceable.
 *
 * A market that fails validation is skipped and reported via `onWarning`; the
 * rest are returned. Problems outside the markets still throw ValidationError.
 */
export function parseMatch(json: unknown, source = "match", options: ParseOptions = {}): Match {
  return normalizeMatch(validate(RawEventSchema, json, source), source, options);
}

export function parseConfig(json: unknown, source = "config"): SportConfig {
  return normalizeConfig(validate(RawConfigSchema, json, source));
}

function validate<S extends z.ZodType>(schema: S, json: unknown, source: string): z.output<S> {
  const result = schema.safeParse(json);
  if (!result.success) {
    throw new ValidationError(
      `Unexpected payload from ${source}:\n${z.prettifyError(result.error)}`,
      source,
      result.error.issues,
    );
  }
  return result.data;
}

export function normalizeMatch(raw: RawEvent, source = "match", options: ParseOptions = {}): Match {
  return {
    id: raw.id,
    externalId: raw.external_event_id,
    sportTypeId: raw.sport_type_id,
    tournament: {
      id: raw.tournament.id,
      name: raw.tournament.name,
      categoryId: raw.tournament.category_id,
    },
    home: normalizeCompetitor(raw.home_competitor),
    away: normalizeCompetitor(raw.away_competitor),
    status: raw.status,
    kickoff: new Date(raw.kickoff),
    isLive: raw.is_live,
    score: { home: raw.home_score ?? 0, away: raw.away_score ?? 0 },
    clock: raw.clock
      ? { phase: raw.clock.phase, phaseKind: raw.clock.phase_kind, stopped: raw.clock.stopped }
      : null,
    liveStatistics: normalizeLiveStatistics(raw.live_statistics),
    periodScores: raw.period_scores,
    marketCount: raw.market_count,
    outcomeCount: raw.outcome_count,
    lastMessageAt: new Date(raw.last_message_timestamp),
    markets: parseMarkets(raw.market_instances, source, options.onWarning ?? warnToConsole),
  };
}

/**
 * Validates markets one at a time. A market is skipped whole when its own
 * fields or any of its outcomes are invalid: a market missing an outcome
 * would show misleading odds.
 *
 * If every market fails, that is a change in the payload's shape rather than
 * one stray item (the null expiry_utc case was exactly this), so it throws
 * instead of quietly returning a match with no markets.
 */
function parseMarkets(
  items: unknown[],
  source: string,
  onWarning: (warning: SkippedMarketWarning) => void,
): Market[] {
  const markets: Market[] = [];
  const warnings: SkippedMarketWarning[] = [];
  const issues: z.core.$ZodIssue[] = [];

  items.forEach((item, index) => {
    const result = RawMarketSchema.safeParse(item);
    if (result.success) {
      markets.push(normalizeMarket(result.data));
      return;
    }
    const itemIssues = result.error.issues.map((issue) => ({
      ...issue,
      path: ["market_instances", index, ...issue.path],
    })) as z.core.$ZodIssue[];
    issues.push(...itemIssues);
    const first = itemIssues[0]!;
    warnings.push({
      type: "skipped_market",
      source,
      path: formatPath(first.path),
      message: first.message,
      marketId: idOf(item),
      outcomeId: outcomeIdAt(item, first.path),
      issueCount: itemIssues.length,
    });
  });

  if (items.length > 0 && markets.length === 0) {
    throw new ValidationError(
      `Every market from ${source} failed validation (${items.length}); first at ${warnings[0]!.path}: ${warnings[0]!.message}`,
      source,
      issues,
    );
  }
  warnings.forEach(onWarning);
  return markets;
}

function warnToConsole(warning: SkippedMarketWarning): void {
  console.warn("[hulu] skipped invalid market", warning);
}

/** ["market_instances", 3, "outcome_instances", 0, "odds"] -> "market_instances[3].outcome_instances[0].odds" */
function formatPath(path: readonly PropertyKey[]): string {
  return path.reduce<string>(
    (out, key) => (typeof key === "number" ? `${out}[${key}]` : out ? `${out}.${String(key)}` : String(key)),
    "",
  );
}

function idOf(value: unknown): number | string | null {
  if (typeof value !== "object" || value === null || !("id" in value)) return null;
  return typeof value.id === "number" || typeof value.id === "string" ? value.id : null;
}

/** The outcome id when the path points inside market_instances[i].outcome_instances[j]. */
function outcomeIdAt(market: unknown, path: readonly PropertyKey[]): number | string | null {
  const [, , field, index] = path;
  if (field !== "outcome_instances" || typeof index !== "number") return null;
  if (typeof market !== "object" || market === null || !("outcome_instances" in market)) return null;
  const outcomes = market.outcome_instances;
  return Array.isArray(outcomes) ? idOf(outcomes[index]) : null;
}

function normalizeCompetitor(raw: RawEvent["home_competitor"]): Competitor {
  return {
    id: raw.id,
    name: raw.name,
    abbreviation: emptyToNull(raw.abbreviation),
    countryCode: emptyToNull(raw.country_code),
  };
}

function normalizeMarket(raw: RawMarket): Market {
  return {
    id: raw.id,
    externalId: raw.external_instance_id,
    templateId: raw.market_template_id,
    name: raw.market_template_name,
    specifiers: Object.fromEntries(Object.entries(raw.specifiers).map(([k, v]) => [k, String(v)])),
    status: raw.status,
    inPlay: raw.is_in_play,
    expiresAt: raw.expiry_utc === null ? null : new Date(raw.expiry_utc),
    cashoutAvailable: raw.cashout_available,
    outcomes: raw.outcome_instances.map(normalizeOutcome),
  };
}

function normalizeOutcome(raw: RawOutcome): Outcome {
  return {
    id: raw.id,
    externalId: raw.external_instance_id,
    templateId: raw.outcome_template_id,
    name: raw.name,
    templateName: raw.outcome_template_name,
    odds: Number(raw.odds),
    oddsRaw: raw.odds,
    active: raw.active,
  };
}

/** Keeps entries shaped like `{home: number, away: number}`; drops e.g. `phase: "PreMatch"`. */
function normalizeLiveStatistics(raw: Record<string, unknown> | null | undefined): Record<string, HomeAway> {
  const stats: Record<string, HomeAway> = {};
  for (const [key, value] of Object.entries(raw ?? {})) {
    if (isHomeAway(value)) stats[key] = { home: value.home, away: value.away };
  }
  return stats;
}

function isHomeAway(value: unknown): value is HomeAway {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as HomeAway).home === "number" &&
    typeof (value as HomeAway).away === "number"
  );
}

export function normalizeConfig(raw: RawConfig): SportConfig {
  return {
    sportTypes: raw.sport_types.map((s) => ({
      id: s.id,
      name: s.name,
      isActive: s.is_active,
      order: s.order,
      logoUrl: s.logo_url,
      tournamentCount: s.tournament_count,
      prematchEventCount: s.prematch_event_count,
      liveEventCount: s.live_event_count,
    })),
    categories: raw.categories.map((c) => ({
      id: c.id,
      name: c.name,
      sportTypeId: c.sport_type_id,
      order: c.order,
      logoUrl: c.logo_url,
      tournamentCount: c.tournament_count,
      prematchEventCount: c.prematch_event_count,
      liveEventCount: c.live_event_count,
    })),
    tournaments: raw.tournaments.map((t) => ({
      id: t.id,
      name: t.name,
      categoryId: t.category_id,
      sportTypeId: t.sport_type_id,
      isActive: t.is_active,
      order: t.order,
      logoUrl: t.logo_url,
      prematchEventCount: t.prematch_event_count,
      liveEventCount: t.live_event_count,
    })),
    marketGroups: raw.market_groups.map((g) => ({
      key: g.key,
      name: g.name,
      order: g.order,
      isDerived: g.is_derived,
    })),
    marketTemplates: raw.market_templates.map((m) => ({
      id: m.id,
      externalId: m.external_market_id,
      name: m.name,
      specifierNames: splitList(m.specifier_names),
      groupKeys: m.group_keys,
      displayLayout: m.display_layout,
      labelSource: m.label_source,
      identifier: emptyToNull(m.identifier),
      sportTypeId: m.sport_type_id,
      order: m.order,
      isActive: m.is_active,
      isMainMarket: m.is_main_market,
    })),
    outcomeTemplates: raw.outcome_templates.map((o) => ({
      id: o.id,
      externalId: o.external_outcome_id,
      marketTemplateId: o.market_template_id,
      name: o.name,
      identifier: emptyToNull(o.identifier),
      order: o.order,
    })),
    leagueLabel: raw.display.league_label ?? null,
  };
}

function emptyToNull(value: string | null | undefined): string | null {
  return value ? value : null;
}

function splitList(value: string): string[] {
  return value
    .split(/[,|]/)
    .map((s) => s.trim())
    .filter(Boolean);
}
