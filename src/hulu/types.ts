/**
 * Normalized domain types. camelCase, parsed numbers and dates, empty strings
 * collapsed to null. Open string unions keep autocompletion for known values
 * without rejecting new ones the API may add.
 */

type Open<T extends string> = T | (string & {});

export type MatchStatus = Open<"not_started" | "live" | "ended" | "cancelled" | "postponed">;
export type MarketStatus = Open<"active" | "suspended">;
export type DisplayLayout = Open<"twoway" | "threeway">;

export interface Competitor {
  id: number;
  name: string;
  abbreviation: string | null;
  countryCode: string | null;
}

export interface MatchClock {
  phase: string;
  phaseKind: string;
  stopped: boolean;
}

export interface HomeAway {
  home: number;
  away: number;
}

export interface Outcome {
  id: number;
  externalId: string;
  templateId: number;
  /** Resolved label, e.g. "Venezia". */
  name: string;
  /** Template label, e.g. "{home}". */
  templateName: string;
  /** Decimal odds. */
  odds: number;
  /** Odds string exactly as sent, for lossless display or storage. */
  oddsRaw: string;
  active: boolean;
}

export interface Market {
  id: number;
  externalId: string;
  templateId: number;
  name: string;
  /** e.g. { hcp: "2.5" }. Values are always strings. */
  specifiers: Readonly<Record<string, string>>;
  status: MarketStatus;
  inPlay: boolean;
  /** null when the API sends none, which live markets do. */
  expiresAt: Date | null;
  cashoutAvailable: boolean;
  outcomes: Outcome[];
}

/** Reported when parseMatch drops one market that failed validation. */
export interface SkippedMarketWarning {
  type: "skipped_market";
  /** Request URL, or the label passed to parseMatch. */
  source: string;
  /** Zod path of the first problem, e.g. "market_instances[3].outcome_instances[0].odds". */
  path: string;
  message: string;
  /** Raw id of the skipped market, if it had a usable one. */
  marketId: number | string | null;
  /** Raw id of the outcome the problem is in, if it is in one. */
  outcomeId: number | string | null;
  /** How many problems this market had in total. */
  issueCount: number;
}

/** Reported when parseConfig drops one entry of a list (sport types, templates, ...) that failed validation. */
export interface SkippedConfigItemWarning {
  type: "skipped_config_item";
  /** Request URL, or the label passed to parseConfig. */
  source: string;
  /** Zod path of the first problem, e.g. "market_templates[12].display_layout". */
  path: string;
  message: string;
  /** Raw id of the skipped entry (`key` for market groups), if it had a usable one. */
  itemId: number | string | null;
  /** How many problems this entry had in total. */
  issueCount: number;
}

export type ParseWarning = SkippedMarketWarning | SkippedConfigItemWarning;

export interface Match {
  id: number;
  externalId: string;
  sportTypeId: number;
  tournament: { id: number; name: string; categoryId: number };
  home: Competitor;
  away: Competitor;
  status: MatchStatus;
  kickoff: Date;
  isLive: boolean;
  score: HomeAway;
  clock: MatchClock | null;
  /** Only the numeric home/away counters (corners, yellow_cards, ...). */
  liveStatistics: Record<string, HomeAway>;
  /** Not yet observed populated; passed through untyped. */
  periodScores: unknown[];
  /**
   * Server-side summary counts. They can lag the markets actually returned
   * (e.g. outcomeCount 817 while 824 outcomes were sent), so count `markets`
   * yourself when you need an exact number.
   */
  marketCount: number;
  outcomeCount: number;
  lastMessageAt: Date;
  markets: Market[];
}

export interface EventCounts {
  prematchEventCount: number;
  liveEventCount: number;
}

export interface SportType extends EventCounts {
  id: number;
  name: string;
  isActive: boolean;
  order: number;
  logoUrl: string | null;
  tournamentCount: number;
}

export interface Category extends EventCounts {
  id: number;
  name: string;
  sportTypeId: number;
  order: number;
  logoUrl: string | null;
  tournamentCount: number;
}

export interface Tournament extends EventCounts {
  id: number;
  name: string;
  categoryId: number;
  sportTypeId: number;
  isActive: boolean;
  order: number;
  logoUrl: string | null;
}

export interface MarketGroup {
  key: string;
  name: string;
  order: number;
  isDerived: boolean;
}

export interface MarketTemplate {
  id: number;
  externalId: string;
  name: string;
  /** Parsed from the comma-separated `specifier_names`, e.g. ["hcp"]. */
  specifierNames: string[];
  groupKeys: string[];
  displayLayout: DisplayLayout;
  labelSource: string;
  identifier: string | null;
  /** null means the template applies to every sport. */
  sportTypeId: number | null;
  order: number;
  isActive: boolean;
  isMainMarket: boolean;
}

export interface OutcomeTemplate {
  id: number;
  externalId: string;
  marketTemplateId: number;
  name: string;
  identifier: string | null;
  order: number;
}

export interface SportConfig {
  sportTypes: SportType[];
  categories: Category[];
  tournaments: Tournament[];
  marketGroups: MarketGroup[];
  marketTemplates: MarketTemplate[];
  outcomeTemplates: OutcomeTemplate[];
  leagueLabel: string | null;
}
