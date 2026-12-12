#!/usr/bin/env node
/**
 * Charlotte Live Music — Muse Sync (hosting package).
 *
 * Merges the Muse app's authoritative listing data into the hosted data
 * files. The Muse app's daily refresh covers all 37 venues — including
 * the ones the GitHub Actions refresh cannot read (Middle C Jazz, whose
 * events page is a ticket FAQ with no calendar, and the 10 venues with no
 * usable events URL) — and it is the only refresh that can remove a
 * cancelled show. The Actions refresh is the workhorse for the venues it
 * can parse; this script is the gap-filler that keeps the rest honest.
 *
 * Input: a directory of JSON files exported from the Muse app
 * (e.g. via its getBoard action): shows.json (an array, or {shows: [...]})
 * and optionally venues.json and meta.json. Same show shape as the hosted
 * data: {act, date, time, venue, genre, price, url, description,
 * descriptionSourceUrl}.
 *
 * Merge rule (see README, "Refresh architecture"):
 *  - Muse-only venues (no events_url in venues.json, plus the names in
 *    refresh/muse-only-venues.json): Muse wins outright. The repo's shows
 *    for that venue are replaced wholesale with Muse's, so cancellations
 *    and removals land here. This is the ONLY path that deletes a
 *    non-past show.
 *  - Action-parsed venues: Muse's shows are merged with the repo's using
 *    the same matcher as the refresh script (act + date + venue, falling
 *    back to date + venue + headliner). A matched show only ever GAINS
 *    missing fields (time, price, URL, genre, description); a Muse show
 *    with no match is added — the Action never deletes non-past shows, so
 *    an unmatched Muse show is one the script missed, not a cancellation.
 *    Nothing is ever deleted for a parsed venue.
 *  - Past shows (date < today) are dropped from the merged set, matching
 *    the refresh script.
 *  - Descriptions are never invented: only Muse's stored descriptions
 *    (which themselves came from a venue page or the act's own bio) are
 *    copied in.
 *
 * Safety: the sync refuses a partial export. If a Muse-only venue has
 * shows in the repo but none at all in the export, the run aborts —
 * that is an incomplete export, not a mass cancellation. Pass --force
 * only when the export is known to be complete and a venue really has
 * gone quiet. An empty Muse shows list is likewise refused without
 * --force.
 *
 * Usage:
 *   node refresh/muse-sync.mjs --muse-data <dir> --data ./data [--dry-run] [--push] [--force]
 *
 *   --muse-data   directory holding the Muse export (shows.json required)
 *   --data        hosted data directory (default: ../data relative to this file)
 *   --dry-run     print the report, write nothing, commit nothing
 *   --push        also commit the updated files to the GitHub repo
 *                 (needs GITHUB_TOKEN, GITHUB_REPO, GITHUB_BRANCH in env)
 *   --force       allow an empty Muse shows list, or an export missing
 *                 a Muse-only venue entirely (normally refused: either
 *                 would wipe real listings)
 *
 * Activation: this script does nothing on its own — it is run by the Muse
 * side after its daily refresh, once the GitHub repo exists. See the README
 * ("Muse Sync: activation steps") for the exact steps. Until the repo
 * exists, --push has nowhere to go and the sync stays a local dry run.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mergeShows } from "./refresh.mjs";
import { commitFiles, githubConfigFromEnv } from "./github.mjs";
import { cleanDescription } from "./descriptions.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const out = {
    dataDir: path.join(__dirname, "..", "data"),
    museDataDir: null,
    dryRun: false,
    push: false,
    force: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--data") out.dataDir = argv[++i];
    else if (a === "--muse-data") out.museDataDir = argv[++i];
    else if (a === "--dry-run") out.dryRun = true;
    else if (a === "--push") out.push = true;
    else if (a === "--force") out.force = true;
  }
  return out;
}

function loadJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); }
  catch { return fallback; }
}

function writeJsonAtomic(file, value) {
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, file);
}

function todayIso() {
  const n = new Date();
  const p = (x) => String(x).padStart(2, "0");
  return `${n.getFullYear()}-${p(n.getMonth() + 1)}-${p(n.getDate())}`;
}

function normalizeShow(s) {
  return {
    act: s.act, date: s.date, time: s.time || null, venue: s.venue,
    genre: s.genre || null, price: s.price || null, url: s.url || null,
    // Same quality gate as the refresh: junk descriptions never land.
    description: cleanDescription(s.description, s.act),
    descriptionSourceUrl: cleanDescription(s.description, s.act)
      ? (s.descriptionSourceUrl || s.url || null) : null,
    actUrl: s.actUrl || null,
  };
}

function asShows(raw) {
  if (Array.isArray(raw)) return raw;
  if (raw && Array.isArray(raw.shows)) return raw.shows;
  if (raw && Array.isArray(raw.venues)) return raw.venues;
  return null;
}

function normalizeActLocal(act) {
  return act.toLowerCase().replace(/[–—]/g, "-").replace(/[^a-z0-9]+/g, " ").trim();
}

function showKeyLocal(act, date, venue) {
  return `${normalizeActLocal(act)}|${date}|${venue}`;
}

function sortShows(shows) {
  shows.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : (a.time || "").localeCompare(b.time || "")));
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.museDataDir) {
    console.error("Usage: node refresh/muse-sync.mjs --muse-data <dir> --data ./data [--dry-run] [--push] [--force]");
    process.exit(2);
  }
  const museShowsRaw = loadJson(path.join(opts.museDataDir, "shows.json"), null);
  const museShows = asShows(museShowsRaw);
  if (!museShows) {
    console.error(`No usable shows.json in ${opts.museDataDir} (need an array, or {shows: [...]})`);
    process.exit(1);
  }
  if (museShows.length === 0 && !opts.force) {
    console.error("Refusing to sync an empty Muse shows list: it would wipe every Muse-only venue. Pass --force if that is really intended.");
    process.exit(1);
  }
  const museVenueList = asShows(loadJson(path.join(opts.museDataDir, "venues.json"), null)) || [];

  // Safety: a partial Muse export must never wipe venues it does not
  // cover. If a Muse-only venue has shows in the repo but none at all in
  // the export, refuse — that is an incomplete export, not a mass
  // cancellation. --force overrides (use it only when the export is
  // known to be complete and a venue really has gone quiet).
  const museVenueNames = new Set(museShows.map((s) => s.venue));
  const repoShows = loadJson(path.join(opts.dataDir, "shows.json"), []);
  const repoVenues = loadJson(path.join(opts.dataDir, "venues.json"), []);
  const repoMeta = loadJson(path.join(opts.dataDir, "meta.json"), {});
  const prevReport = loadJson(path.join(opts.dataDir, "refresh-report.json"), null);

  // Muse-only venues: no events_url on file, plus the explicit list for
  // venues whose page exists but cannot be parsed (e.g. Middle C Jazz).
  const extraMuseOnly = loadJson(path.join(__dirname, "muse-only-venues.json"), []);
  const museOnly = new Set([
    ...repoVenues.filter((v) => !v.events_url).map((v) => v.name),
    ...(Array.isArray(extraMuseOnly) ? extraMuseOnly : []),
  ]);

  if (!opts.force) {
    const missing = [...museOnly]
      .filter((name) => repoShows.some((s) => s.venue === name) && !museVenueNames.has(name))
      .sort();
    if (missing.length) {
      console.error(`Refusing to sync: the Muse export has no shows at all for these venues that do have listings in the repo: ${missing.join(", ")}. That looks like a partial export. Re-export the full listing set, or pass --force if these venues really have gone quiet.`);
      process.exit(1);
    }
  }

  const today = todayIso();
  const startedAt = new Date().toISOString();
  const report = {
    ranAt: startedAt,
    museOnlyVenues: [...museOnly].sort(),
    added: 0, updated: 0, removed: 0, descriptionsFilled: 0,
    perVenue: [],
  };
  const descriptionsBefore = repoShows.filter((s) => s.description).length;

  // 1. Muse-only venues: wholesale replace (Muse wins, including deletions).
  const museByVenue = new Map();
  for (const s of museShows) {
    if (!museByVenue.has(s.venue)) museByVenue.set(s.venue, []);
    museByVenue.get(s.venue).push(s);
  }
  let kept = repoShows.filter((s) => !museOnly.has(s.venue));
  for (const name of [...museOnly].sort()) {
    const repoHere = repoShows.filter((s) => s.venue === name);
    const incoming = (museByVenue.get(name) || [])
      .filter((s) => s.date >= today)
      .map(normalizeShow);
    // Report the true diff, not the wholesale counts: removed = repo shows
    // Muse no longer lists (cancellations), added = Muse shows the repo
    // did not have, updated = shows in both where Muse fills a description
    // the repo lacked.
    const repoKeys = new Map(repoHere.map((s) => [showKeyLocal(s.act, s.date, s.venue), s]));
    const museKeys = new Map(incoming.map((s) => [showKeyLocal(s.act, s.date, s.venue), s]));
    let removed = 0, added = 0, updated = 0;
    for (const [k, s] of repoKeys) if (!museKeys.has(k)) removed++;
    for (const [k, s] of museKeys) {
      if (!repoKeys.has(k)) added++;
      else if (s.description && !repoKeys.get(k).description) updated++;
    }
    kept.push(...incoming);
    report.removed += removed;
    report.added += added;
    report.updated += updated;
    report.perVenue.push({ venue: name, mode: "muse-only", removed, added, updated });
  }

  // 2. Action-parsed venues: merge with the refresh script's matcher.
  //    Matched shows only gain missing fields; unmatched Muse shows are
  //    added (the Action never deletes, so these are script misses).
  //    Nothing is deleted here.
  const parsedMuseByVenue = new Map();
  for (const s of museShows) {
    if (museOnly.has(s.venue)) continue;
    if (!parsedMuseByVenue.has(s.venue)) parsedMuseByVenue.set(s.venue, []);
    parsedMuseByVenue.get(s.venue).push(s);
  }
  for (const [venueName, found] of [...parsedMuseByVenue.entries()].sort()) {
    const { added, updated } = mergeShows(kept, found.map(normalizeShow), venueName);
    report.added += added;
    report.updated += updated;
    report.perVenue.push({ venue: venueName, mode: "merge", added, updated });
  }

  // 3. Drop past shows and sort, matching the refresh script.
  const before = kept.length;
  kept = kept.filter((s) => s.date >= today);
  report.droppedPast = before - kept.length;
  sortShows(kept);
  report.descriptionsFilled = kept.filter((s) => s.description).length - descriptionsBefore;
  report.totalShows = kept.length;

  // 4. Venue records: for Muse-only venues take Muse's record wholesale
  //    when present (address/note); everything else keeps the repo record.
  //    Recompute show counts either way.
  const counts = {};
  for (const s of kept) counts[s.venue] = (counts[s.venue] || 0) + 1;
  const museVenueByName = new Map(museVenueList.map((v) => [v.name, v]));
  const venues = repoVenues.map((v) => {
    if (museOnly.has(v.name) && museVenueByName.has(v.name)) {
      const mv = museVenueByName.get(v.name);
      return { ...mv, showCount: counts[v.name] || 0 };
    }
    return { ...v, showCount: counts[v.name] || 0 };
  });
  // A Muse-only venue missing from the repo directory gets added from Muse.
  for (const v of museVenueList) {
    if (museOnly.has(v.name) && !venues.some((x) => x.name === v.name)) {
      venues.push({ ...v, showCount: counts[v.name] || 0 });
    }
  }

  const finishedAt = new Date().toISOString();
  report.finishedAt = finishedAt;

  const meta = {
    ...repoMeta,
    lastMuseSyncAt: finishedAt,
    showCount: kept.length,
    venueCount: venues.length,
  };
  const reportFile = {
    ...(prevReport && typeof prevReport === "object" ? prevReport : {}),
    museSync: report,
  };

  if (!opts.dryRun) {
    writeJsonAtomic(path.join(opts.dataDir, "shows.json"), kept);
    writeJsonAtomic(path.join(opts.dataDir, "venues.json"), venues);
    writeJsonAtomic(path.join(opts.dataDir, "meta.json"), meta);
    writeJsonAtomic(path.join(opts.dataDir, "refresh-report.json"), reportFile);
  }

  let committed = null;
  let commitError = null;
  if (opts.push && !opts.dryRun) {
    const gh = githubConfigFromEnv(process.env);
    if (!gh) {
      commitError = "GITHUB_TOKEN/GITHUB_REPO not set; files written locally but not committed.";
    } else {
      try {
        const files = ["shows.json", "venues.json", "meta.json", "refresh-report.json"].map((name) => ({
          path: `data/${name}`,
          content: fs.readFileSync(path.join(opts.dataDir, name), "utf8"),
        }));
        committed = await commitFiles({ ...gh, files, message: "Muse Sync: merge authoritative listings" });
      } catch (err) {
        commitError = String(err.message || err);
      }
    }
  }

  console.log(JSON.stringify({ ...report, committed: committed || [], commitError }, null, 2));
}

main().catch((err) => { console.error(err); process.exit(1); });
