import { z } from "zod";
import { ValidationError } from "./errors.js";
import {
  RawConfigSchema,
  RawEventSchema,
  type RawConfig,
  type RawEvent,
  type RawMarket,
  type RawOutcome,
} from "./schemas.js";
import type { Competitor, HomeAway, Market, Match, Outcome, SportConfig } from "./types.js";

/**
 * Validates and normalizes a match payload. `source` (usually the request URL)
 * is attached to any ValidationError so failures are traceable.
 */
export function parseMatch(json: unknown, source = "match"): Match {
  return normalizeMatch(validate(RawEventSchema, json, source));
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

export function normalizeMatch(raw: RawEvent): Match {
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
    markets: raw.market_instances.map(normalizeMarket),
  };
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
