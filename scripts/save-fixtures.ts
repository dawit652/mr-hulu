/**
 * Fetches live responses and saves them, byte-for-byte, as test fixtures.
 * Each payload is validated first, so a saved fixture is always parseable.
 *
 *   npm run fixtures                    # match 82451 + config
 *   npm run fixtures -- 82451 83000     # several matches
 *   npm run fixtures -- --locale am 82451
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { HuluClient, parseConfig, parseMatch, type JsonResponse } from "../src/hulu/index.js";

const FIXTURES_DIR = new URL("../fixtures/", import.meta.url);

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    locale: { type: "string", default: "en" },
    "skip-config": { type: "boolean", default: false },
  },
});

const matchIds = (positionals.length ? positionals : ["82451"]).map(Number);
const client = new HuluClient({
  locale: values.locale,
  onRetry: ({ attempt, delayMs, error }) =>
    console.warn(`  retry #${attempt} in ${delayMs}ms (${error.message})`),
});

interface ManifestEntry {
  file: string;
  url: string;
  fetchedAt: string;
  lastModified: string | null;
  bytes: number;
}
const MANIFEST = new URL("manifest.json", FIXTURES_DIR);
// Keyed by file name, so partial runs (e.g. --skip-config) keep earlier entries.
const manifest = new Map<string, ManifestEntry>(
  await readFile(MANIFEST, "utf8").then(
    (text) => (JSON.parse(text) as ManifestEntry[]).map((e) => [e.file, e] as const),
    () => [],
  ),
);

async function save(file: string, res: JsonResponse): Promise<void> {
  await writeFile(new URL(file, FIXTURES_DIR), res.text);
  manifest.set(file, {
    file,
    url: res.url,
    fetchedAt: new Date().toISOString(),
    lastModified: res.headers.get("last-modified"),
    bytes: Buffer.byteLength(res.text),
  });
  console.log(`saved fixtures/${file} (${(Buffer.byteLength(res.text) / 1024).toFixed(0)} kB)`);
}

await mkdir(FIXTURES_DIR, { recursive: true });

for (const id of matchIds) {
  const res = await client.getMatchResponse(id);
  const match = parseMatch(res.data, res.url);
  console.log(`match ${id}: ${match.home.name} vs ${match.away.name}, ${match.markets.length} markets`);
  await save(`match-${id}.json`, res);
}

if (!values["skip-config"]) {
  const res = await client.getConfigResponse();
  const config = parseConfig(res.data, res.url);
  console.log(`config: ${config.sportTypes.length} sports, ${config.marketTemplates.length} market templates`);
  await save("config.json", res);
}

const entries = [...manifest.values()].sort((a, b) => a.file.localeCompare(b.file));
await writeFile(MANIFEST, JSON.stringify(entries, null, 2) + "\n");
