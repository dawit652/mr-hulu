import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { ValidationError, parseConfig, parseMatch, type ParseWarning } from "../src/hulu/index.js";

const fixture = (name: string): any =>
  JSON.parse(readFileSync(new URL(`../fixtures/${name}`, import.meta.url), "utf8"));

describe("parseMatch", () => {
  const raw = fixture("match-82451.json");

  it("normalizes the saved fixture", () => {
    const match = parseMatch(raw);

    expect(match).toMatchObject({
      id: 82451,
      externalId: "13980699",
      sportTypeId: 2,
      tournament: { id: 69, name: "Italy Serie A", categoryId: 47 },
      home: { id: 603, name: "Venezia", abbreviation: null, countryCode: null },
      away: { id: 240, name: "Sassuolo" },
      isLive: false,
      score: { home: 0, away: 0 },
      clock: { phase: "not_started", phaseKind: "pre", stopped: true },
    });
    expect(match.kickoff.toISOString()).toBe("2026-12-07T17:30:00.000Z");
    expect(match.markets).toHaveLength(raw.market_instances.length);
    expect(match.markets.flatMap((m) => m.outcomes)).toHaveLength(
      raw.market_instances.reduce((n: number, m: any) => n + m.outcome_instances.length, 0),
    );
  });

  it("parses odds and specifiers", () => {
    const match = parseMatch(raw);
    const threeWay = match.markets.find((m) => m.name === "3 way");
    expect(threeWay?.outcomes.map((o) => [o.name, o.odds, o.oddsRaw])).toEqual([
      ["Venezia", 2.3, "2.3000"],
      ["Draw", 3.4, "3.4000"],
      ["Sassuolo", 3.2, "3.2000"],
    ]);

    for (const market of match.markets) {
      expect(Object.values(market.specifiers).every((v) => typeof v === "string")).toBe(true);
      for (const outcome of market.outcomes) expect(outcome.odds).toBeGreaterThanOrEqual(1);
    }
  });

  it("keeps only numeric home/away live statistics", () => {
    const { liveStatistics } = parseMatch(raw);
    expect(liveStatistics.corners).toEqual({ home: 0, away: 0 });
    expect(liveStatistics).not.toHaveProperty("phase");
  });

  it("ignores unknown extra fields", () => {
    expect(() => parseMatch({ ...raw, brand_new_field: { x: 1 } })).not.toThrow();
  });

  it("rejects a payload missing a required field, with the path in the issues", () => {
    const { home_competitor: _, ...broken } = raw;
    const err = catchError(() => parseMatch(broken, "https://example.test/match"));
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as ValidationError).url).toBe("https://example.test/match");
    expect((err as ValidationError).issues[0]?.path).toEqual(["home_competitor"]);
  });

  it("skips only a market with malformed odds, warning with the exact path and raw ids", () => {
    const broken = structuredClone(raw);
    broken.market_instances[3].outcome_instances[0].odds = "N/A";
    const warnings: ParseWarning[] = [];
    const match = parseMatch(broken, "https://example.test/match", { onWarning: (w) => warnings.push(w) });

    expect(match.markets).toHaveLength(raw.market_instances.length - 1);
    expect(match.markets.map((m) => m.id)).not.toContain(raw.market_instances[3].id);
    expect(warnings).toEqual([
      {
        type: "skipped_market",
        source: "https://example.test/match",
        path: "market_instances[3].outcome_instances[0].odds",
        message: expect.any(String),
        marketId: raw.market_instances[3].id,
        outcomeId: raw.market_instances[3].outcome_instances[0].id,
        issueCount: 1,
      },
    ]);
  });

  it("skips a market that is not even an object, reporting a null id", () => {
    const broken = structuredClone(raw);
    broken.market_instances[5] = "garbage";
    const warnings: ParseWarning[] = [];
    const match = parseMatch(broken, "match", { onWarning: (w) => warnings.push(w) });
    expect(match.markets).toHaveLength(raw.market_instances.length - 1);
    expect(warnings).toMatchObject([{ path: "market_instances[5]", marketId: null, outcomeId: null }]);
  });

  it("throws instead of returning no markets when every market fails (payload shape changed)", () => {
    const broken = structuredClone(raw);
    for (const market of broken.market_instances) delete market.status;
    const onWarning = vi.fn();
    const err = catchError(() => parseMatch(broken, "match", { onWarning })) as ValidationError;
    expect(err).toBeInstanceOf(ValidationError);
    expect(err.message).toContain("market_instances[0].status");
    expect(err.issues).toHaveLength(raw.market_instances.length);
    expect(onWarning).not.toHaveBeenCalled();
  });

  it("still throws when market_instances itself is not an array", () => {
    const err = catchError(() => parseMatch({ ...raw, market_instances: {} })) as ValidationError;
    expect(err).toBeInstanceOf(ValidationError);
    expect(err.issues[0]?.path).toEqual(["market_instances"]);
  });

  it("returns an empty market list, without warnings, for a match that has no markets", () => {
    const onWarning = vi.fn();
    expect(parseMatch({ ...raw, market_instances: [] }, "match", { onWarning }).markets).toEqual([]);
    expect(onWarning).not.toHaveBeenCalled();
  });

  it("warns through console.warn when no onWarning is given, so drops are never silent", () => {
    const broken = structuredClone(raw);
    broken.market_instances[3].outcome_instances[0].odds = "N/A";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      parseMatch(broken);
      expect(warn).toHaveBeenCalledWith(
        "[hulu] skipped invalid market",
        expect.objectContaining({ path: "market_instances[3].outcome_instances[0].odds" }),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("accepts a null expiry_utc, as live markets send, alongside dated markets", () => {
    const mixed = structuredClone(raw);
    mixed.market_instances[0].expiry_utc = null;
    const [first, second] = parseMatch(mixed).markets;
    expect(first?.expiresAt).toBeNull();
    expect(second?.expiresAt).toEqual(new Date(raw.market_instances[1].expiry_utc));
  });

  it("skips a market whose expiry_utc is neither null nor a datetime, with no outcome id", () => {
    const broken = structuredClone(raw);
    broken.market_instances[0].expiry_utc = "soon";
    const warnings: ParseWarning[] = [];
    const match = parseMatch(broken, "match", { onWarning: (w) => warnings.push(w) });
    expect(match.markets[0]?.id).toBe(raw.market_instances[1].id);
    expect(warnings).toMatchObject([
      { path: "market_instances[0].expiry_utc", marketId: raw.market_instances[0].id, outcomeId: null },
    ]);
  });

  it("rejects a kickoff that is not an ISO datetime", () => {
    expect(() => parseMatch({ ...raw, kickoff: "tonight" })).toThrow(ValidationError);
  });
});

describe("parseConfig", () => {
  const raw = fixture("config.json");

  it("normalizes the saved fixture", () => {
    const config = parseConfig(raw);
    expect(config.sportTypes.length).toBe(raw.sport_types.length);
    expect(config.tournaments.length).toBe(raw.tournaments.length);
    expect(config.marketTemplates.length).toBe(raw.market_templates.length);
    expect(config.outcomeTemplates.length).toBe(raw.outcome_templates.length);
    expect(config.sportTypes.find((s) => s.id === 2)).toMatchObject({ name: "Football", isActive: true });
    expect(config.leagueLabel).toBe("league");
  });

  it("splits specifier names and nulls empty identifiers", () => {
    const config = parseConfig(raw);
    const totals = config.marketTemplates.find((t) => t.id === 30);
    expect(totals).toMatchObject({ name: "Total Games Over/Under", specifierNames: ["hcp"], sportTypeId: 1 });
    const noSpecifiers = config.marketTemplates.find((t) => t.specifierNames.length === 0);
    expect(noSpecifiers).toBeDefined();
    expect(config.outcomeTemplates.find((o) => o.id === 3)?.identifier).toBeNull();
  });

  it("rejects a payload whose arrays are the wrong type", () => {
    expect(() => parseConfig({ ...raw, tournaments: "nope" })).toThrow(ValidationError);
  });

  it("skips only an invalid market template, warning with its exact path and id", () => {
    const broken = structuredClone(raw);
    broken.market_templates[12].display_layout = 5;
    const warnings: ParseWarning[] = [];
    const config = parseConfig(broken, "https://example.test/config", { onWarning: (w) => warnings.push(w) });

    expect(config.marketTemplates).toHaveLength(raw.market_templates.length - 1);
    expect(config.marketTemplates.map((t) => t.id)).not.toContain(raw.market_templates[12].id);
    expect(warnings).toEqual([
      {
        type: "skipped_config_item",
        source: "https://example.test/config",
        path: "market_templates[12].display_layout",
        message: expect.any(String),
        itemId: raw.market_templates[12].id,
        issueCount: 1,
      },
    ]);
  });

  it("skips invalid entries in every list, using `key` as the id for market groups", () => {
    const broken = structuredClone(raw);
    broken.outcome_templates[0].name = null;
    broken.tournaments[3].category_id = "x";
    broken.market_groups[2].is_derived = "no";
    const warnings: ParseWarning[] = [];
    const config = parseConfig(broken, "config", { onWarning: (w) => warnings.push(w) });

    expect(config.outcomeTemplates).toHaveLength(raw.outcome_templates.length - 1);
    expect(config.tournaments).toHaveLength(raw.tournaments.length - 1);
    expect(config.marketGroups).toHaveLength(raw.market_groups.length - 1);
    expect(warnings).toMatchObject([
      { path: "tournaments[3].category_id", itemId: raw.tournaments[3].id },
      { path: "market_groups[2].is_derived", itemId: raw.market_groups[2].key },
      { path: "outcome_templates[0].name", itemId: raw.outcome_templates[0].id },
    ]);
  });

  it("throws, without partial warnings, when every entry of one list fails", () => {
    const broken = structuredClone(raw);
    for (const template of broken.market_templates) delete template.name;
    broken.tournaments[3].category_id = "x"; // would be a warning, but the throw wins
    const onWarning = vi.fn();
    const err = catchError(() => parseConfig(broken, "config", { onWarning })) as ValidationError;
    expect(err).toBeInstanceOf(ValidationError);
    expect(err.message).toContain("market_templates[0].name");
    expect(err.issues).toHaveLength(raw.market_templates.length);
    expect(onWarning).not.toHaveBeenCalled();
  });

  it("warns through console.warn when no onWarning is given", () => {
    const broken = structuredClone(raw);
    broken.market_templates[12].display_layout = 5;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      parseConfig(broken);
      expect(warn).toHaveBeenCalledWith(
        "[hulu] skipped invalid config entry",
        expect.objectContaining({ path: "market_templates[12].display_layout" }),
      );
    } finally {
      warn.mockRestore();
    }
  });
});

function catchError(fn: () => unknown): unknown {
  try {
    fn();
  } catch (err) {
    return err;
  }
  throw new Error("expected function to throw");
}
