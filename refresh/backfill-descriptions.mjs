#!/usr/bin/env node
/**
 * Standalone band-description backfill for Songporch.
 *
 * Description order: venue event pages first, then Wikipedia, then
 * MusicBrainz (strict matching; ambiguous matches rejected), with
 * the act's-own-site bio only as a last-resort fill. The same pass
 * discovers each act's band-website link (venue-page links /
 * Wikipedia extlinks / MusicBrainz URL relations; social only as
 * sole official presence) and caches it as entry.actUrl. Results are cached in
 * data/descriptions.json so the daily refresh reuses them and does not
 * re-query. Junk descriptions already on file (ticket boilerplate,
 * act-name repeats, beer releases) are cleared by the quality gate and
 * refilled from a real source or left honestly empty.
 *
 * Usage:
 *   node refresh/backfill-descriptions.mjs [--data ./data]
 *        [--venue-limit 400] [--limit 500] [--dry-run] [--force]
 *        [--refresh-venue] [--act-url-only]
 *   --act-url-only only discover band links for acts missing one
 *                  (descriptions untouched)
 *   --venue-limit  max venue-page fetches (default 400; 0 skips)
 *   --limit        max acts checked against Wikipedia/MusicBrainz
 *   --force        ignore negative-cache freshness
 *   --refresh-venue re-fetch every venue-sourced description and
 *                  replace stored fragments/junk with a better
 *                  extraction (earlier start / fuller text)
 *   --regate       re-run the quality gate over every cached
 *                  description; failures are venue-re-extracted,
 *                  then Wikipedia/MusicBrainz strict fallback via
 *                  the normal backfill, else honest none
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  cleanDescription, extractDescriptionFromHtml, backfillDescriptions,
  applyDescriptionCache, recordVenueDescription, descriptionCoverage,
  emptyDescriptionCache, normalizeActName, sleep, shouldReplaceDescription,
  DESCRIPTION_EXTRACTOR_VERSION, lookupWikipedia, lookupMusicBrainz, actCandidates,
} from "./descriptions.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UA = "Songporch/1.0 (https://songporch.app; live-music listings refresh)";

function parseArgs(argv) {
  const out = { dataDir: path.join(__dirname, "..", "data"), venueLimit: 400, limit: 500, dryRun: false, force: false, refreshVenue: false, regate: false, actUrlOnly: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--data") out.dataDir = argv[++i];
    else if (argv[i] === "--venue-limit") out.venueLimit = parseInt(argv[++i], 10) || 0;
    else if (argv[i] === "--limit") out.limit = parseInt(argv[++i], 10) || 0;
    else if (argv[i] === "--dry-run") out.dryRun = true;
    else if (argv[i] === "--force") out.force = true;
    else if (argv[i] === "--refresh-venue") out.refreshVenue = true;
    else if (argv[i] === "--regate") out.regate = true;
    else if (argv[i] === "--act-url-only") out.actUrlOnly = true;
  }
  return out;
}

function loadJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; }
}
function writeJsonAtomic(file, value) {
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, file);
}

async function fetchText(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  try {
    const res = await fetch(url, { headers: { "user-agent": UA, accept: "text/html" }, signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally { clearTimeout(timer); }
}

export async function runBackfill(opts = {}) {
  const dataDir = opts.dataDir || path.join(__dirname, "..", "data");
  const shows = loadJson(path.join(dataDir, "shows.json"), []);
  const cache = loadJson(path.join(dataDir, "descriptions.json"), emptyDescriptionCache());
  if (!cache.entries) cache.entries = {};
  if (opts.force) {
    for (const e of Object.values(cache.entries)) if (e.status !== "found") e.checkedAt = "1970-01-01T00:00:00Z";
  }
  const before = descriptionCoverage(shows);

  // Quality gate on what's already on file: junk becomes honestly empty.
  let cleared = 0;
  for (const show of shows) {
    if (show.description && !cleanDescription(show.description, show.act)) {
      show.description = null;
      show.descriptionSourceUrl = null;
      cleared++;
    }
    // Surviving text kept verbatim: gate admits, does not rewrite.
  }
  applyDescriptionCache(shows, cache);

  // 0a) Optional: re-gate every cached description (gate strengthened
  //     after some entries were stored). Failures get a venue
  //     re-extraction first; remaining failures are cleared so the
  //     Wikipedia/MusicBrainz backfill below can refill them under
  //     strict matching, or leave them honestly empty.
  const regate = { failed: 0, replacedVenue: 0, clearedActs: 0, clearedShows: 0, failedActs: [],
    cleanedInPlace: 0, revalidated: 0, sourceMismatchFixed: 0 };
  if (opts.regate) {
    // Cleaned-in-place: stored text the strengthened gate can clean
    // itself (badge/logistics prefix, trailing ticket sentence,
    // fragment opener) is replaced by its cleaned form, same source.
    for (const [key, entry] of Object.entries(cache.entries)) {
      if (entry.status !== "found" || !entry.description) continue;
      const cleaned = cleanDescription(entry.description, entry.act);
      if (cleaned && cleaned !== entry.description &&
          (/^(?:all ages|standing|seated|get tickets|listen\b|\w+day\s+\d|\d{1,2}:\d{2}|eulogy presents)/i.test(entry.description) ||
           /get tickets|directions (&|and) parking|presented by/i.test(entry.description) ||
           cleaned.length < entry.description.length)) {
        const old = entry.description;
        entry.description = cleaned;
        entry.extractorVersion = DESCRIPTION_EXTRACTOR_VERSION;
        entry.checkedAt = new Date().toISOString();
        for (const show of shows) {
          if (normalizeActName(show.act) === key && show.description === old) {
            show.description = cleaned;
          }
        }
        regate.cleanedInPlace++;
        if (opts.log) opts.log(`  regate cleaned in place: ${entry.act}`);
      }
    }
    // Show/cache consistency: seeded show descriptions enter the
    // cache; divergent show text syncs to the cached text.
    for (const show of shows) {
      if (!show.description) continue;
      const key = normalizeActName(show.act);
      const entry = cache.entries[key];
      if (!entry || entry.status !== "found") {
        if (cleanDescription(show.description, show.act) && show.descriptionSourceUrl) {
          cache.entries[key] = { act: show.act, status: "found",
            description: show.description, sourceUrl: show.descriptionSourceUrl,
            source: "venue", extractorVersion: DESCRIPTION_EXTRACTOR_VERSION,
            checkedAt: new Date().toISOString() };
          regate.sourceMismatchFixed++;
        }
      } else if (entry.description !== show.description) {
        show.description = entry.description;
        show.descriptionSourceUrl = entry.sourceUrl;
        regate.sourceMismatchFixed++;
      }
    }
    const failures = [];
    for (const [key, entry] of Object.entries(cache.entries)) {
      if (entry.status !== "found" || !entry.description) continue;
      if (!cleanDescription(entry.description, entry.act)) {
        failures.push({ key, ...entry, reason: "gate" });
        continue;
      }
      // Re-validate Wikipedia/MusicBrainz matches under current strict
      // rules (diacritic identity, genre-tag agreement): a match that
      // no longer validates is cleared for strict backfill.
      if (entry.source === "wikipedia" || entry.source === "musicbrainz") {
        regate.revalidated++;
        const candidate = actCandidates(entry.act)[0] || entry.act;
        const show = shows.find((x) => normalizeActName(x.act) === key);
        try {
          const found = entry.source === "wikipedia"
            ? await lookupWikipedia(candidate)
            : (await lookupMusicBrainz(candidate, show?.genre || null)).result;
          if (!found || found.sourceUrl !== entry.sourceUrl) {
            failures.push({ key, ...entry, reason: "revalidation" });
          }
        } catch { /* API error: keep stored entry */ }
        await sleep(150);
      }
    }
    regate.failed = failures.length;
    regate.failedActs = failures.map((f) => f.act).sort();
    const queue = [...failures];
    const workers = Array.from({ length: 4 }, async () => {
      while (queue.length) {
        const f = queue.shift();
        let replaced = false;
        if (f.source === "venue" && f.sourceUrl) {
          try {
            const html = await fetchText(f.sourceUrl);
            const desc = extractDescriptionFromHtml(html, f.act);
            if (desc && desc !== f.description) {
              recordVenueDescription(shows, cache, f.act, desc, f.sourceUrl);
              regate.replacedVenue++;
              replaced = true;
              if (opts.log) opts.log(`  regate replaced (venue): ${f.act}`);
            }
          } catch { /* fall through to clear + backfill */ }
        }
        if (!replaced) {
          delete cache.entries[f.key];
          regate.clearedActs++;
          for (const show of shows) {
            if (normalizeActName(show.act) === f.key && show.description === f.description) {
              show.description = null;
              show.descriptionSourceUrl = null;
              regate.clearedShows++;
            }
          }
          if (opts.log) opts.log(`  regate cleared: ${f.act}`);
        }
        await sleep(120);
      }
    });
    await Promise.all(workers);
  }

  // 0) Optional: re-extract every venue-sourced description. Stored
  //    text is only replaced by a demonstrably better extraction
  //    (starts at the bio's beginning, fuller, or stored junk yields
  //    to clean text); unchanged entries are stamped current.
  const refreshVenue = { fetched: 0, failed: 0, changedActs: 0, changedShows: 0, unchanged: 0, noExtraction: 0, changed: [] };
  if (opts.refreshVenue) {
    const targets = [];
    for (const [key, entry] of Object.entries(cache.entries)) {
      if (entry.status === "found" && entry.source === "venue" && entry.sourceUrl) {
        targets.push({ key, act: entry.act, url: entry.sourceUrl, old: entry.description });
      }
    }
    const htmlCache = new Map();
    const queue = [...targets];
    const workers = Array.from({ length: 4 }, async () => {
      while (queue.length) {
        const t = queue.shift();
        try {
          if (!htmlCache.has(t.url)) {
            htmlCache.set(t.url, await fetchText(t.url));
            refreshVenue.fetched++;
          }
          const desc = extractDescriptionFromHtml(htmlCache.get(t.url), t.act);
          if (!desc) { refreshVenue.noExtraction++; continue; }
          if (shouldReplaceDescription(desc, t.old, t.act)) {
            const n = recordVenueDescription(shows, cache, t.act, desc, t.url);
            refreshVenue.changedActs++;
            refreshVenue.changedShows += n;
            refreshVenue.changed.push(t.act);
            if (opts.log) opts.log(`  refreshed: ${t.act}`);
          } else {
            const entry = cache.entries[t.key];
            if (entry) {
              entry.extractorVersion = DESCRIPTION_EXTRACTOR_VERSION;
              entry.checkedAt = new Date().toISOString();
            }
            refreshVenue.unchanged++;
          }
        } catch { refreshVenue.failed++; }
        await sleep(120);
      }
    });
    await Promise.all(workers);
    refreshVenue.changed.sort();
  }

  // 1) Venue event pages. Dedupe fetches by URL; one description
  //    propagates to every show by the same act.
  let venueFetched = 0, venueFilled = 0;
  if ((opts.venueLimit ?? 400) > 0) {
    const targets = [];
    const seenAct = new Set();
    for (const show of shows) {
      if (show.description || !show.url) continue;
      const key = normalizeActName(show.act);
      if (seenAct.has(key)) continue;
      seenAct.add(key);
      targets.push(show);
    }
    const htmlCache = new Map();
    const queue = targets.slice(0, opts.venueLimit ?? 400);
    const workers = Array.from({ length: 4 }, async () => {
      while (queue.length) {
        const show = queue.shift();
        try {
          if (!htmlCache.has(show.url)) {
            htmlCache.set(show.url, await fetchText(show.url));
            venueFetched++;
          }
          const desc = extractDescriptionFromHtml(htmlCache.get(show.url), show.act);
          if (desc) venueFilled += recordVenueDescription(shows, cache, show.act, desc, show.url);
        } catch { /* blocked/dead page: backfill sources get their turn */ }
        await sleep(120);
      }
    });
    await Promise.all(workers);
  }

  // 2) Wikipedia -> MusicBrainz (+ band link; act-site bio last-resort) for the rest.
  const stats = await backfillDescriptions(shows, cache, {
    limit: opts.limit ?? 500,
    actUrlOnly: !!opts.actUrlOnly,
    log: opts.log || null,
    // Checkpoint so a long/throttled run keeps its progress.
    onCheckpoint: opts.dryRun ? null : async () => {
      writeJsonAtomic(path.join(dataDir, "shows.json"), shows);
      writeJsonAtomic(path.join(dataDir, "descriptions.json"), cache);
    },
  });

  const after = descriptionCoverage(shows);
  const report = { before, after, clearedJunk: cleared, regate, refreshVenue, venueFetched, venueFilledShows: venueFilled, backfill: stats };
  if (!opts.dryRun) {
    writeJsonAtomic(path.join(dataDir, "shows.json"), shows);
    writeJsonAtomic(path.join(dataDir, "descriptions.json"), cache);
  }
  return report;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  runBackfill({ ...parseArgs(process.argv.slice(2)), log: (m) => console.log(m) })
    .then((r) => console.log(JSON.stringify(r, null, 2)))
    .catch((err) => { console.error("Backfill failed:", err); process.exit(1); });
}
