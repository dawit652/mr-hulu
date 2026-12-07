/**
 * Zod schemas for the raw API payloads, as observed on 2026-12-07.
 *
 * Fields we expose are required; fields that were only ever seen empty or null
 * (period scores, results, reporting) are accepted as `unknown` so a change in
 * their shape does not break parsing. Unknown extra fields are stripped.
 */
import { z } from "zod";

const id = z.number().int();
const count = z.number().int().nonnegative();
/** Decimal odds arrive as strings like "2.3000". */
const decimalOdds = z.string().regex(/^\d+(\.\d+)?$/, "expected a decimal string");
/** e.g. "2026-12-07T20:30:00+03:00" */
const dateTime = z.iso.datetime({ offset: true });

// ---------- /player/sport/events/{id}/ ----------

export const RawOutcomeSchema = z.object({
  id,
  external_instance_id: z.string(),
  outcome_template_id: id,
  external_outcome_id: z.string(),
  name: z.string(),
  odds: decimalOdds,
  active: z.boolean(),
  outcome_template_name: z.string(),
});

export const RawMarketSchema = z.object({
  id,
  external_instance_id: z.string(),
  market_template_id: id,
  external_market_id: z.string(),
  market_template_name: z.string(),
  specifiers: z.record(z.string(), z.union([z.string(), z.number()])),
  status: z.string(),
  is_in_play: z.boolean(),
  /** null on every live market observed so far, and on a few prematch ones. */
  expiry_utc: dateTime.nullable(),
  cashout_available: z.boolean(),
  outcome_instances: z.array(RawOutcomeSchema),
});

const RawCompetitorSchema = z.object({
  id,
  name: z.string(),
  abbreviation: z.string().nullish(),
  country_code: z.string().nullish(),
});

export const RawEventSchema = z.object({
  id,
  external_event_id: z.string(),
  sport_type_id: id,
  tournament: z.object({ id, name: z.string(), category_id: id }),
  home_competitor: RawCompetitorSchema,
  away_competitor: RawCompetitorSchema,
  status: z.string(),
  kickoff: dateTime,
  home_score: z.number().nullish(),
  away_score: z.number().nullish(),
  clock: z.object({ phase: z.string(), stopped: z.boolean(), phase_kind: z.string() }).nullish(),
  match_status: z.unknown(),
  period_scores: z.array(z.unknown()).default([]),
  live_statistics: z.record(z.string(), z.unknown()).nullish(),
  match_results: z.array(z.unknown()).default([]),
  is_live: z.boolean(),
  market_count: count,
  outcome_count: count,
  last_message_timestamp: z.number(),
  /** Each item is checked against RawMarketSchema on its own in parseMatch, so one bad market cannot sink the match. */
  market_instances: z.array(z.unknown()),
});

// ---------- /player/sport/config/ ----------

const eventCounts = {
  prematch_event_count: count,
  live_event_count: count,
};

export const RawSportTypeSchema = z.object({
  id,
  name: z.string(),
  is_active: z.boolean(),
  order: z.number(),
  logo_url: z.string().nullable(),
  tournament_count: count,
  ...eventCounts,
});

export const RawCategorySchema = z.object({
  id,
  name: z.string(),
  sport_type_id: id,
  order: z.number(),
  logo_url: z.string().nullable(),
  tournament_count: count,
  ...eventCounts,
});

export const RawTournamentSchema = z.object({
  id,
  name: z.string(),
  category_id: id,
  sport_type_id: id,
  is_active: z.boolean(),
  order: z.number(),
  logo_url: z.string().nullable(),
  ...eventCounts,
});

export const RawMarketGroupSchema = z.object({
  key: z.string(),
  name: z.string(),
  order: z.number(),
  is_derived: z.boolean(),
});

export const RawMarketTemplateSchema = z.object({
  id,
  external_market_id: z.string(),
  name: z.string(),
  specifier_names: z.string(),
  group_keys: z.array(z.string()),
  display_layout: z.string(),
  label_source: z.string(),
  identifier: z.string(),
  sport_type_id: id.nullable(),
  order: z.number(),
  is_active: z.boolean(),
  is_main_market: z.boolean(),
});

export const RawOutcomeTemplateSchema = z.object({
  id,
  external_outcome_id: z.string(),
  market_template_id: id,
  name: z.string(),
  identifier: z.string(),
  order: z.number(),
});

/** Each list's entries are checked against their own schema in parseConfig, so one bad entry cannot sink the config. */
export const RawConfigSchema = z.object({
  sport_types: z.array(z.unknown()),
  categories: z.array(z.unknown()),
  tournaments: z.array(z.unknown()),
  market_groups: z.array(z.unknown()),
  market_templates: z.array(z.unknown()),
  outcome_templates: z.array(z.unknown()),
  display: z.object({ league_label: z.string() }).partial().default({}),
});

export type RawEvent = z.output<typeof RawEventSchema>;
export type RawMarket = z.output<typeof RawMarketSchema>;
export type RawOutcome = z.output<typeof RawOutcomeSchema>;
export type RawConfig = z.output<typeof RawConfigSchema>;
