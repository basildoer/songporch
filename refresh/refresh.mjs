#!/usr/bin/env node
/**
 * Charlotte Live Music — refresh script (hosting package).
 *
 * Re-checks every venue's own events page and updates data/shows.json,
 * data/venues.json and data/meta.json. Designed to run as a scheduled job
 * (GitHub Actions — see .github/workflows/refresh.yml — or any cron that
 * can run Node).
 *
 * How it extracts listings (in order, per venue page):
 *  1. schema.org JSON-LD Event / MusicEvent blocks. This covers most
 *     WordPress "The Events Calendar" venue sites (Petra's, Middle C Jazz,
 *     Amos' Southend), Eventbrite event pages and Ticketmaster pages.
 *  2. Collection pages: if a venue page links to individual event pages on
 *     the same platform (Eventbrite /event/ links, Ticketmaster /event/
 *     links, The Events Calendar /event/ links), the script follows a
 *     bounded number of those links and extracts JSON-LD from each.
 *  3. Venue adapters where the generic extraction is not enough:
 *     Snug Harbor's homepage is WordPress block markup with date headers
 *     ("WEDNESDAY, DECEMBER 9") followed by the headliner and supports.
 *     Visulite Theatre's homepage lists one `.show-id` block per show
 *     (headliner, supports, date, doors/show times, prices).
 *     Anne Springs Close Greenway has two location adapters: the
 *     Comporium Amphitheater series page is read only for an explicit
 *     named-act Rooted Rhythm lineup, and the Greenway Canteen page is
 *     read only for its explicit month/date singer-songwriter lineup
 *     (plus a named Fresh Air Hour lineup at the same Canteen when one
 *     is published). Coming-soon and finished-season pages produce no
 *     shows. Symphony Park's Summer Pops page is read only for
 *     future, explicitly dated concerts outside its Past Concerts
 *     section. TD Amp Ballantyne's JSON-LD timestamps are converted to
 *     Eastern time, and movie nights / other non-music events are
 *     excluded.
 *  4. Anything else: the venue is flagged "unparsed" in
 *     data/refresh-report.json and its existing listings are kept.
 *
 * Rules the script never breaks:
 *  - Never invents a show, genre or description. Genre is set only when a
 *    source explicitly states one (almost never in structured data, so it
 *    stays null unless the source provides it).
 *  - A failed fetch never deletes listings. Only shows whose date is past
 *    are dropped.
 *  - Descriptions are filled in only from a fetched event page (JSON-LD
 *    description, meta description, or a paragraph mentioning the act),
 *    stored with the source URL. Nothing is made up.
 *  - DJ-only parties, karaoke, comedy, theater, sports and dance
 *    productions are excluded where the source makes that identifiable.
 *
 * Chunking (on-demand serverless triggers only):
 *   The scheduled refresh (GitHub Actions, .github/workflows/refresh.yml)
 *   runs the FULL refresh in one go — Actions has no 60-second function
 *   limit, so no chunking is needed there. The --chunk / --chunks flags
 *   remain for the on-demand endpoints (Vercel /api/refresh and the
 *   Netlify function), which still cap out well under a full 37-venue run
 *   (Vercel Hobby: 60 seconds; Netlify free: ~30 seconds). For those, the
 *   daily refresh is split into 4 chunks of 9–10 venues. Venues are
 *   assigned round-robin over the venues.json order, which spreads the
 *   URL-bearing venues (and the heavy collection-page ones) across chunks.
 *   The assignment is deterministic and self-adjusts when venues are
 *   added or removed, so the exact membership is not listed here.
 *   One on-demand run per chunk covers a slice of the venues; repeated
 *   taps rotate through the chunks (see rotatingChunk). A chunk run also
 *   enriches descriptions only for its own venues' shows (still capped
 *   at --limit fetches) and merges its per-venue results into the shared
 *   data/refresh-report.json, so the report always reflects the latest
 *   run of every chunk.
 *
 * Usage:
 *   node refresh/refresh.mjs --data ./data [--venues "Petra's,Snug Harbor"]
 *                              [--limit 25] [--dry-run]
 *                              [--chunk 2] [--chunks 4]
 *
 *   --data      data directory (default: ../data relative to this file)
 *   --venues    comma-separated venue names to check (default: all;
 *               intersects with --chunk when both are given)
 *   --limit     max description-enrichment fetches per run (default 25)
 *   --dry-run   fetch and parse, print the report, write nothing
 *   --chunk     1-based chunk to run (default: all venues). Also via
 *               REFRESH_CHUNK env var.
 *   --chunks    number of chunks (default 4). Also via REFRESH_CHUNKS.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  cleanDescription, extractDescriptionFromHtml, backfillDescriptions,
  applyDescriptionCache, recordVenueDescription, emptyDescriptionCache,
  normalizeActName, DESCRIPTION_EXTRACTOR_VERSION,
} from "./descriptions.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UA = "CharlotteLiveMusicRefresh/1.0 (scheduled listing refresh)";
const FETCH_TIMEOUT_MS = 20000;
const VENUE_CONCURRENCY = 4;
const COLLECTION_LINK_LIMIT = 40;
const DESCRIPTION_MAX_CHARS = 400;

const EXCLUDED_RE = /\b(karaoke|comedy|ballet|nutcracker|trivia|yoga|sip\s*&\s*stitch|run\s+club|market|movie night|film screening|movie screening|ice skating|skating rink|open mic|bingo|drag show|silent disco|basketball|hockey|wrestling|monster truck|globetrotters|disney on ice|storyslam|burlesque|vaudeville|book expo|dance party|zumba|day party)\b/i;
const DJ_ONLY_RE = /\bDJ\b/;

/* ------------------------------------------------------------------ */
/* small helpers                                                       */
/* ------------------------------------------------------------------ */

function parseArgs(argv) {
  const out = {
    dataDir: path.join(__dirname, "..", "data"),
    venues: null, limit: 25, backfillLimit: null, dryRun: false,
    chunk: process.env.REFRESH_CHUNK ? parseInt(process.env.REFRESH_CHUNK, 10) : null,
    chunks: process.env.REFRESH_CHUNKS ? parseInt(process.env.REFRESH_CHUNKS, 10) : 4,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--data") out.dataDir = argv[++i];
    else if (a === "--venues") out.venues = argv[++i].split(",").map((s) => s.trim()).filter(Boolean);
    else if (a === "--limit") out.limit = parseInt(argv[++i], 10) || 0;
    else if (a === "--backfill-limit") out.backfillLimit = parseInt(argv[++i], 10) || 0;
    else if (a === "--no-backfill") out.backfillLimit = 0;
    else if (a === "--dry-run") out.dryRun = true;
    else if (a === "--chunk") out.chunk = parseInt(argv[++i], 10) || null;
    else if (a === "--chunks") out.chunks = parseInt(argv[++i], 10) || 4;
  }
  return out;
}

// Chunk assignment: venues are dealt round-robin over the venues.json
// order, so the URL-bearing venues (and the heavy collection-page ones)
// spread evenly across chunks. Deterministic, and self-adjusts when
// venues are added or removed. No --chunk means "all venues" (the
// pre-chunking behavior, used for local full runs).
function selectChunk(venues, chunk, chunks) {
  if (!chunk) return venues;
  if (!Number.isInteger(chunks) || chunks < 1) throw new Error(`--chunks must be >= 1 (got ${chunks})`);
  if (!Number.isInteger(chunk) || chunk < 1 || chunk > chunks) {
    throw new Error(`--chunk must be between 1 and ${chunks} (got ${chunk})`);
  }
  return venues.filter((_, i) => (i % chunks) + 1 === chunk);
}

// Rotating chunk for on-demand triggers (Refresh button / background
// check): picks a different chunk each UTC hour so repeated taps spread
// the work instead of re-checking the same venues.
function rotatingChunk(chunks, now = new Date()) {
  return (now.getUTCHours() % chunks) + 1;
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function decodeEntities(s) {
  return s
    .replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(parseInt(n, 10)));
}

function stripTags(s) {
  return decodeEntities(s.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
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
  // The audience is in Charlotte: "today" is the Eastern date, not the
  // server's local date. Vercel runs on UTC, so after 7 PM ET the UTC
  // date is already tomorrow — using it here dropped tonight's shows as
  // "past" on every evening refresh.
  return new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });
}

function normalizeAct(act) {
  return act.toLowerCase().replace(/[–—]/g, "-").replace(/[^a-z0-9]+/g, " ").trim();
}

function showKey(act, date, venue, city = "charlotte") {
  return `${city}|${normalizeAct(act)}|${date}|${venue}`;
}

function formatTime12(iso) {
  const m = iso.match(/T(\d{2}):(\d{2})/);
  if (!m) return null;
  let h = parseInt(m[1], 10);
  const min = m[2];
  const ap = h >= 12 ? "PM" : "AM";
  h = h % 12 || 12;
  return `${h}:${min} ${ap}`;
}

// Convert a structured-data start timestamp to the Charlotte (Eastern)
// calendar date and wall-clock time. Timestamps with an explicit zone
// (Z or an offset) are instants, so they must be converted — TD Amp
// Ballantyne publishes UTC, and slicing the string would put an 8 PM
// Eastern show on the next UTC date at midnight. A timestamp with no
// zone is already the venue's local wall time, so it is kept as stated.
function easternDateTime(start) {
  const s = String(start).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return { date: s, time: null };
  if (!/^\d{4}-\d{2}-\d{2}T/.test(s)) return null;
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(s)) {
    const instant = new Date(s);
    if (Number.isNaN(instant.getTime())) return null;
    return {
      date: instant.toLocaleDateString("en-CA", { timeZone: "America/New_York" }),
      time: instant.toLocaleTimeString("en-US", {
        timeZone: "America/New_York",
        hour: "numeric",
        minute: "2-digit",
        hour12: true,
      }).toUpperCase(),
    };
  }
  return { date: s.slice(0, 10), time: formatTime12(s) };
}

function truncateDescription(text, act = "") {
  // Quality gate lives in descriptions.mjs: boilerplate/logistics/junk
  // becomes null, real bios are capped at ~600 chars on a sentence break.
  return cleanDescription(text, act);
}

/* ------------------------------------------------------------------ */
/* fetching                                                            */
/* ------------------------------------------------------------------ */

async function fetchText(url, retries = 2) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(url, { headers: { "user-agent": UA, accept: "text/html,application/json" }, signal: ctrl.signal });
      clearTimeout(timer);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } catch (err) {
      clearTimeout(timer);
      if (attempt === retries) throw err;
      await sleep(800);
    }
  }
}

/* ------------------------------------------------------------------ */
/* extraction                                                          */
/* ------------------------------------------------------------------ */

// schema.org Event / MusicEvent blocks. Returns normalized events.
function extractJsonLdEvents(html, pageUrl) {
  const events = [];
  const blocks = html.match(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi) || [];
  for (const block of blocks) {
    const inner = block.replace(/<script[^>]*>/i, "").replace(/<\/script>/i, "");
    let data;
    try { data = JSON.parse(inner); } catch { continue; }
    const items = Array.isArray(data) ? data : (data["@graph"] || [data]);
    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      const type = String(item["@type"] || "");
      if (!/Event/i.test(type) || /ScreeningEvent/i.test(type)) continue;
      const name = item.name && String(item.name).trim();
      const start = item.startDate && String(item.startDate);
      if (!name || !start || EXCLUDED_RE.test(name)) continue;
      const when = easternDateTime(start);
      if (!when) continue;
      events.push({
        act: name,
        date: when.date,
        time: when.time,
        url: (item.url && String(item.url)) || pageUrl,
        price: priceFromOffers(item.offers),
        description: item.description ? truncateDescription(String(item.description), name) : null,
        genre: item.genre ? String(item.genre) : null,
      });
    }
  }
  return events;
}

function priceFromOffers(offers) {
  if (!offers) return null;
  const list = Array.isArray(offers) ? offers : [offers];
  const prices = [];
  for (const o of list) {
    if (!o || typeof o !== "object") continue;
    if (o.price === 0 || o.price === "0" || /free/i.test(String(o.availability || ""))) return "Free";
    const p = parseFloat(o.price);
    if (!Number.isNaN(p)) prices.push(p);
    else if (o.price) return String(o.price);
  }
  if (!prices.length) return null;
  const low = Math.min(...prices);
  const high = Math.max(...prices);
  const fmt = (n) => "$" + (Number.isInteger(n) ? String(n) : n.toFixed(2));
  return low === high ? fmt(low) : `${fmt(low)} - ${fmt(high)}`;
}

// Links from a collection page to individual event pages on the same
// platform (Eventbrite, Ticketmaster, The Events Calendar).
function extractEventLinks(html, baseUrl) {
  const base = new URL(baseUrl);
  const out = new Set();
  const hrefs = html.match(/href=["']([^"']+)["']/gi) || [];
  for (const h of hrefs) {
    const m = h.match(/href=["']([^"']+)["']/i);
    if (!m) continue;
    let u;
    try { u = new URL(m[1], base); } catch { continue; }
    if (u.origin !== base.origin) continue;
    if (/\/(e|event)\//.test(u.pathname) && !u.pathname.endsWith("/events") && !u.pathname.endsWith("/events/")) {
      u.search = "";
      u.hash = "";
      out.add(u.toString());
    }
  }
  return [...out].slice(0, COLLECTION_LINK_LIMIT);
}

// Visulite Theatre homepage: one <div class="show-id"> per show, e.g.
//   <h3 class="text-primary">SOUTHERN CULTURE ON THE SKIDS</h3>
//   <p class="text-primary">with THE FALLING PEBBLES</p>
//   <h3 class="mb-4">Friday, December 11, 2026 at ...</h3>
//   <p>Doors open at 07:00 PM / Show starts at 08:00 PM</p>
//   <p>Tickets are <a>$20.00 advanced</a> / $25.00 day of show</p>
function extractVisuliteEvents(html, pageUrl) {
  const months = { January: 1, February: 2, March: 3, April: 4, May: 5, June: 6, July: 7, August: 8, September: 9, October: 10, November: 11, December: 12 };
  const events = [];
  const blocks = html.split('<div class="show-id"');
  for (const block of blocks.slice(1)) {
    const headliner = block.match(/<h3 class="text-primary">([^<]+)<\/h3>/i);
    const support = block.match(/<p class="text-primary">with ([^<]+)<\/p>/i);
    const dateM = block.match(/<h3 class="mb-4">\s*\w+,\s+(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2}),\s+(\d{4})/i);
    if (!headliner || !dateM) continue;
    const date = `${dateM[3]}-${String(months[dateM[1]]).padStart(2, "0")}-${String(parseInt(dateM[2], 10)).padStart(2, "0")}`;
    const timeM = block.match(/Show starts at\s+(\d{1,2}):(\d{2})\s*([AP]M)/i);
    const time = timeM ? `${parseInt(timeM[1], 10)}:${timeM[2]} ${timeM[3].toUpperCase()}` : null;
    const priceM = block.match(/Tickets are\s*<a[^>]*>([^<]+)<\/a>/i);
    const idM = block.match(/\/shows\/details\/showID\/(\d+)/i);
    let act = stripTags(headliner[1]).trim();
    if (support) act += " with " + stripTags(support[1]).trim();
    if (EXCLUDED_RE.test(act)) continue;
    events.push({
      act, date, time,
      url: idM ? `https://visulite.com/shows/details/showID/${idM[1]}` : pageUrl,
      price: priceM ? stripTags(priceM[1]).trim() : null,
      description: null, genre: null,
    });
  }
  return events;
}

// Snug Harbor homepage: WordPress block markup, e.g.
//   <p><strong>WEDNESDAY, DECEMBER 9</strong></p>
//   <p class="...has-x-large-font-size...">“HEADLINER”</p>
//   <p><strong>w/ Support</strong></p>
//   <p><strong>Another Support</strong></p>
//   <p><a ...>TICKETS</a> – <strong>21+</strong></p>
//
// Each show's block runs from its date header to the next date header.
// Date headers carry no year, so the year rolls over when the month number
// drops (December -> January). Supports are the <strong> lines inside the
// block (before the TICKETS link), excluding age markers.
function extractSnugEvents(html, venueName) {
  const months = { JANUARY: 1, FEBRUARY: 2, MARCH: 3, APRIL: 4, MAY: 5, JUNE: 6, JULY: 7, AUGUST: 8, SEPTEMBER: 9, OCTOBER: 10, NOVEMBER: 11, DECEMBER: 12 };
  const dateRe = /<strong>(MONDAY|TUESDAY|WEDNESDAY|THURSDAY|FRIDAY|SATURDAY|SUNDAY),\s+(JANUARY|FEBRUARY|MARCH|APRIL|MAY|JUNE|JULY|AUGUST|SEPTEMBER|OCTOBER|NOVEMBER|DECEMBER)\s+(\d{1,2})(?:,\s*(\d{4}))?<\/strong>/gi;
  const headers = [...html.matchAll(dateRe)];
  const events = [];
  let year = new Date().getFullYear();
  let prevMonth = null;
  for (let i = 0; i < headers.length; i++) {
    const m = headers[i];
    const month = months[m[2].toUpperCase()];
    if (prevMonth !== null && month < prevMonth) year++;
    prevMonth = month;
    if (m[4]) year = parseInt(m[4], 10);
    const day = parseInt(m[3], 10);
    const date = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    const blockStart = m.index + m[0].length;
    const blockEnd = i + 1 < headers.length ? headers[i + 1].index : Math.min(html.length, blockStart + 4000);
    const blockFull = html.slice(blockStart, blockEnd);
    const ticket = blockFull.match(/href=["']([^"']+)["'][^>]*>\s*TICKETS/i);
    let block = blockFull;
    const ticketsAt = blockFull.search(/TICKETS/i);
    if (ticketsAt !== -1) block = blockFull.slice(0, ticketsAt);
    const headliner = block.match(/has-x-large-font-size[^>]*>(?:<[^>]+>)?([^<]+)/i);
    if (!headliner) continue;
    let act = stripTags(headliner[1]).replace(/[“”"]/g, "").trim();
    const supports = [...block.matchAll(/<strong>([^<]+)<\/strong>/gi)]
      .map((s) => stripTags(s[1]).trim().replace(/[“”"]/g, "").replace(/^w\/\s*/i, "").replace(/^&\s*/i, ""))
      .filter((s) => s && s !== act && !/^(21\+|18\+|all ages|all-ages)/i.test(s));
    if (supports.length) act += " with " + supports.join(", ");
    // Skip DJ-only entries and non-music entries, matching the app's rules.
    if (DJ_ONLY_RE.test(act) || EXCLUDED_RE.test(act)) continue;
    events.push({ act, date, time: null, url: ticket ? ticket[1] : null, price: null, description: null, genre: null });
  }
  return events;
}

// Visible text lines from an HTML page, preserving block boundaries.
// Script/style content is dropped so structured data and tracking code
// cannot masquerade as a published lineup.
function htmlToLines(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, "\n")
    .replace(/<style[\s\S]*?<\/style>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|li|div|h[1-6]|tr|section|article)>/gi, "\n")
    .split(/\n+/)
    .map((line) => stripTags(line))
    .filter(Boolean);
}

const MONTHS = {
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6,
  july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
};

function isoDate(year, monthName, day) {
  const month = MONTHS[String(monthName).toLowerCase()];
  if (!month) return null;
  return `${year}-${String(month).padStart(2, "0")}-${String(parseInt(day, 10)).padStart(2, "0")}`;
}

// TD Amp Ballantyne's calendar JSON-LD names each concert and price but
// does not carry the show's own URL. The calendar page does link each
// concert to Tixr, the venue's official ticketing partner, so match a
// concert to its Tixr event link by title slug. A link is used only on
// an exact normalized-title match or a near-complete token match; the
// calendar URL remains the fallback.
function tdAmpTicketUrl(html, act) {
  const urls = html.match(/https?:\/\/[^"'<>\s]*tixr\.com\/groups\/ampballantyne\/events\/[^"'<>\s]+/gi) || [];
  const title = normalizeAct(act);
  const titleTokens = new Set(title.split(" ").filter(Boolean));
  let best = null;
  let bestScore = 0;
  for (const rawUrl of urls) {
    const url = decodeEntities(rawUrl.replace(/\\\//g, "/")).replace(/[),.;]+$/, "");
    const slug = url.split("/events/")[1]?.split(/[?#]/)[0].replace(/-\d+$/, "") || "";
    const slugTitle = normalizeAct(slug.replace(/-/g, " "));
    if (!slugTitle) continue;
    if (slugTitle === title) return url;
    const slugTokens = new Set(slugTitle.split(" ").filter(Boolean));
    const overlap = [...titleTokens].filter((token) => slugTokens.has(token)).length;
    const score = overlap / Math.min(titleTokens.size, slugTokens.size);
    if (overlap >= 4 && score > bestScore) {
      best = url;
      bestScore = score;
    }
  }
  return bestScore >= 0.9 ? best : null;
}

// Anne Springs Close Greenway — Rooted Rhythm Concert Series page.
// The page announces a Thursday-evening series before it names any acts
// ("2027 ... Lineup Coming Soon!"), so this adapter reads ONLY an
// explicit lineup section and ONLY lines of the form
// "May 21: Act Name" / "May 21 – Act Name (stated genre)". A coming-soon
// page therefore yields zero shows rather than generic series listings.
// When a named lineup is published in that established format, the
// future dated acts are collected; past dates are not resurrected.
function extractAnneSpringsEvents(html, pageUrl) {
  const lines = htmlToLines(html);
  const headingAt = lines.findIndex((line) =>
    /lineup/i.test(line) && /rooted rhythm|concert series/i.test(line));
  if (headingAt === -1) return [];

  const heading = lines[headingAt];
  const pageText = lines.join("\n");
  const yearMatch =
    heading.match(/\b(20\d{2})\b/) ||
    pageText.match(/\b(?:May|June|July)\s+\d{1,2}\s*[-–—]\s*(?:May|June|July)\s+\d{1,2},?\s+(20\d{2})\b/i) ||
    pageText.match(/\b(20\d{2})\s+Rooted Rhythm/i);
  if (!yearMatch) return [];
  const year = parseInt(yearMatch[1], 10);

  let end = lines.length;
  for (let i = headingAt + 1; i < lines.length; i++) {
    if (/^(event info|admission|pricing|underwriting circle)$/i.test(lines[i])) {
      end = i;
      break;
    }
  }

  const time = /\b6\s*[-–—]\s*9\s*pm\b/i.test(pageText) ? "6:00 PM" : null;
  const adult = pageText.match(/\$(\d+(?:\.\d{2})?)\s+per adult/i);
  const youth = pageText.match(/\$(\d+(?:\.\d{2})?)\s+per youth/i);
  const priceParts = [];
  if (adult) priceParts.push(`$${adult[1]} adult`);
  if (youth) priceParts.push(`$${youth[1]} youth`);
  if (/free for (?:greenway )?members/i.test(pageText)) priceParts.push("free for members");
  const price = priceParts.length ? priceParts.join(" / ") : null;

  const events = [];
  const seen = new Set();
  const entryRe = /^(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2})(?:st|nd|rd|th)?\s*(?::|[-–—])\s+(.+)$/i;
  for (const line of lines.slice(headingAt + 1, end)) {
    const m = line.match(entryRe);
    if (!m) continue;
    let act = m[3].trim();
    if (/^(january|february|march|april|may|june|july|august|september|october|november|december)\b/i.test(act)) continue;
    if (/coming soon|no concert|rescheduled|to be announced|^tba\b/i.test(act)) continue;
    let genre = null;
    const genreMatch = act.match(/^(.*?)\s*\(([^()]*)\)\s*$/);
    if (genreMatch && genreMatch[1].trim() && genreMatch[2].trim()) {
      act = genreMatch[1].trim();
      genre = genreMatch[2].trim();
    }
    const date = isoDate(year, m[1], m[2]);
    if (!date || date < todayIso() || EXCLUDED_RE.test(act)) continue;
    const key = `${date}|${normalizeAct(act)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    events.push({
      act, date, time,
      url: pageUrl,
      price,
      description: null,
      genre,
    });
  }
  return events;
}

// Anne Springs Close Greenway — Live Music at the Greenway Canteen.
// This is a different entrance/address from Comporium Amphitheater and
// runs Friday/Saturday evenings from March through early November. The
// official recurring-event page lists named acts by month as
// "- 5/1 – Act Name", with explicit "No live music" dates. The season
// year must be explicit in the page or its year-bearing event slug;
// without one, no dates are inferred. Past-season entries are dropped,
// so the finished 2026 page yields zero future shows in December 2026
// instead of being rolled into 2027.
function extractGreenwayCanteenEvents(html, pageUrl) {
  const lines = htmlToLines(html);
  const pageText = lines.join("\n");
  if (!/live music at the greenway canteen/i.test(pageText)) return [];

  const yearMatch =
    pageText.match(/\brepeating until\s+(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},?\s+(20\d{2})\b/i) ||
    pageText.match(/\b(?:March|April|May|June|July|August|September|October|November)\s+\d{1,2}\s*[-–—]\s*(?:March|April|May|June|July|August|September|October|November)\s+\d{1,2},?\s+(20\d{2})\b/i) ||
    String(pageUrl).match(/greenway-canteen-(20\d{2})\b/i);
  if (!yearMatch) return [];
  const year = parseInt(yearMatch[1], 10);

  const timeMatch = pageText.match(/\b(\d{1,2}):(\d{2})\s*pm\s*[-–—]\s*\d{1,2}:\d{2}\s*pm\b/i);
  const time = timeMatch ? `${parseInt(timeMatch[1], 10)}:${timeMatch[2]} PM` : "6:00 PM";
  const entryRe = /^[-•]?\s*(\d{1,2})\/(\d{1,2})(?:\/(20\d{2}))?\s*(?::|[-–—])\s+(.+)$/;
  const events = [];
  const seen = new Set();

  for (const line of lines) {
    const m = line.match(entryRe);
    if (!m) continue;
    const month = parseInt(m[1], 10);
    const day = parseInt(m[2], 10);
    if (month < 1 || month > 12 || day < 1 || day > 31) continue;
    let act = m[4].replace(/\*/g, "").trim();
    if (/^no live music\b/i.test(act)) continue;
    if (/coming soon|to be announced|^tba\b/i.test(act)) continue;
    let genre = null;
    const genreMatch = act.match(/^(.*?)\s*\(([^()]*)\)\s*$/);
    if (genreMatch && genreMatch[1].trim() && genreMatch[2].trim()) {
      act = genreMatch[1].trim();
      genre = genreMatch[2].trim();
    }
    const entryYear = m[3] ? parseInt(m[3], 10) : year;
    const date = `${entryYear}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    if (date < todayIso() || EXCLUDED_RE.test(act)) continue;
    const key = `${date}|${normalizeAct(act)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    events.push({
      act, date, time,
      url: pageUrl,
      // Entrance is free for members, but non-members pay daily
      // admission, so this must not be labeled simply "Free".
      price: null,
      description: null,
      genre,
    });
  }
  return events;
}

// Fresh Air Hour is also at the Greenway Canteen (first Thursday
// monthly, except June/July). It is included only as a secondary
// Canteen source and only when a named-act lineup is published; the
// generic recurring-event JSON-LD is never turned into shows. The
// official page says non-members attend at no cost, so named Fresh
// Air Hour acts may honestly carry price "Free".
function extractFreshAirHourEvents(html, pageUrl) {
  const lines = htmlToLines(html);
  const pageText = lines.join("\n");
  if (!/fresh air hour/i.test(pageText)) return [];
  const headingAt = lines.findIndex((line) => /live music lineup/i.test(line));
  if (headingAt === -1 || /lineup coming soon/i.test(lines[headingAt])) return [];

  const yearMatch =
    String(pageUrl).match(/fresh-air-hour-(20\d{2})\b/i) ||
    pageText.match(/\b(?:January|February|March|April|May|August|September|October|November|December)\s+\d{1,2},?\s+(20\d{2})\b/i);
  if (!yearMatch) return [];
  const year = parseInt(yearMatch[1], 10);

  const events = [];
  const seen = new Set();
  const numericRe = /^[-•]?\s*(\d{1,2})\/(\d{1,2})(?:\/(20\d{2}))?\s*(?::|[-–—])\s+(.+)$/;
  const namedRe = /^[-•]?\s*(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(20\d{2}))?\s*(?::|[-–—])\s+(.+)$/i;

  for (const line of lines.slice(headingAt + 1)) {
    if (/^(venue|greenway canteen at lake haigler entrance|phone)\b/i.test(line)) break;
    let month;
    let day;
    let entryYear = year;
    let act;
    const numeric = line.match(numericRe);
    const named = line.match(namedRe);
    if (numeric) {
      month = parseInt(numeric[1], 10);
      day = parseInt(numeric[2], 10);
      if (numeric[3]) entryYear = parseInt(numeric[3], 10);
      act = numeric[4];
    } else if (named) {
      month = MONTHS[named[1].toLowerCase()];
      day = parseInt(named[2], 10);
      if (named[3]) entryYear = parseInt(named[3], 10);
      act = named[4];
    } else {
      continue;
    }
    act = act.replace(/\*/g, "").trim();
    if (!month || /^no live music\b/i.test(act)) continue;
    if (/coming soon|to be announced|^tba\b/i.test(act)) continue;
    let genre = null;
    const genreMatch = act.match(/^(.*?)\s*\(([^()]*)\)\s*$/);
    if (genreMatch && genreMatch[1].trim() && genreMatch[2].trim()) {
      act = genreMatch[1].trim();
      genre = genreMatch[2].trim();
    }
    const date = `${entryYear}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    if (date < todayIso() || EXCLUDED_RE.test(act)) continue;
    const key = `${date}|${normalizeAct(act)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    events.push({
      act, date, time: "5:30 PM",
      url: pageUrl,
      price: "Free",
      description: null,
      genre,
    });
  }
  return events;
}

// Symphony Park — Charlotte Symphony Summer Pops page.
// The page can keep listing a finished season under "Past Concerts"
// (June 2026, with no year on each date line), and the park's renovation
// means a future season must not be assumed. This adapter therefore:
//   * ignores everything from the Past Concerts heading onward;
//   * requires an explicit year (on the date line or in a Summer Pops
//     season heading) instead of inferring one;
//   * drops any date that is already past.
// If a future season is published in the same title/date format, its
// dated concerts are collected; otherwise the venue stays unparsed and
// its existing listings are kept.
function extractSymphonyParkEvents(html, pageUrl) {
  const pastAt = html.search(/>\s*Past Concerts\s*</i);
  const currentHtml = pastAt === -1 ? html : html.slice(0, pastAt);
  const lines = htmlToLines(currentHtml);
  const pageText = lines.join("\n");
  const seasonYearMatch =
    pageText.match(/\b(20\d{2})\s+Summer Pops\b/i) ||
    pageText.match(/\bSummer Pops\s+(20\d{2})\b/i);
  const seasonYear = seasonYearMatch ? parseInt(seasonYearMatch[1], 10) : null;

  const dateRe = /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),?\s+(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2})(?:,?\s+(20\d{2}))?\s*(?:\||[-–—])\s*(\d{1,2}):(\d{2})\s*([AP]M)\b/i;
  const events = [];
  const seen = new Set();
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(dateRe);
    if (!m) continue;
    const year = m[3] ? parseInt(m[3], 10) : seasonYear;
    if (!year) continue;
    const date = isoDate(year, m[1], m[2]);
    if (!date || date < todayIso()) continue;

    // The concert title is the nearest preceding heading-like line.
    let title = null;
    for (let j = i - 1; j >= Math.max(0, i - 3); j--) {
      const candidate = lines[j].trim();
      if (!candidate) continue;
      if (/^(presented by|summer pops|past concerts|upcoming concerts|concerts)$/i.test(candidate)) continue;
      if (/fill your summer|pack a basket|join us on sundays/i.test(candidate)) continue;
      title = candidate;
      break;
    }
    if (!title || /coming soon|to be announced|^tba\b/i.test(title)) continue;

    const act = /^charlotte symphony\b/i.test(title)
      ? title
      : `Charlotte Symphony: ${title}`;
    if (EXCLUDED_RE.test(act)) continue;
    const time = `${parseInt(m[4], 10)}:${m[5]} ${m[6].toUpperCase()}`;

    // A short sourced description may follow the venue line. Only a
    // substantial paragraph is used; otherwise the description stays
    // null rather than borrowing generic series copy.
    let description = null;
    for (let j = i + 1; j < Math.min(lines.length, i + 5); j++) {
      if (/symphony park|southpark mall/i.test(lines[j])) continue;
      if (lines[j].length > 80) {
        description = truncateDescription(lines[j], act);
        break;
      }
    }

    const key = `${date}|${normalizeAct(act)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    events.push({
      act, date, time,
      url: pageUrl,
      price: null,
      description,
      genre: null,
    });
  }
  return events;
}

// For the seasonal-series venues, generic JSON-LD must not create
// series-level or past listings. Named future acts from structured data
// may supplement the adapters, deduplicated against them.
function namedFutureSeriesEvents(events) {
  const today = todayIso();
  return events.filter((event) =>
    event.date >= today &&
    !/^(rooted rhythm|summer concert series|summer pops|live music at the greenway canteen|fresh air hour)\b/i.test(event.act) &&
    !/lineup coming soon/i.test(event.act));
}

function dedupeEvents(events) {
  const seen = new Set();
  return events.filter((event) => {
    const title = event.act.replace(/^Charlotte Symphony:\s*/i, "");
    const key = `${event.date}|${normalizeAct(title)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// Best description for an act from an event page's HTML: venue-page
// extraction (JSON-LD / og: / meta / bio paragraph) with the quality
// gate, implemented in descriptions.mjs.
function extractDescription(html, act) {
  return extractDescriptionFromHtml(html, act);
}

/* ------------------------------------------------------------------ */
/* merge                                                               */
/* ------------------------------------------------------------------ */

function headlinerOf(act) {
  return act.split(/\s+with\s+/i)[0].split(/\s+w\/\s+/i)[0].trim();
}

function mergeShows(existing, found, venueName, city = "charlotte") {
  const byKey = new Map(existing.map((s) => [showKey(s.act, s.date, s.venue, s.city || "charlotte"), s]));
  // Secondary index: same date + venue + headliner. Venue pages often list
  // supports ("HEADLINER with SUPPORT") while the stored listing has the
  // headliner only; without this the same show would be added twice.
  const byHeadliner = new Map();
  for (const s of existing) {
    const k = `${s.city || "charlotte"}|${s.date}|${s.venue}|${normalizeAct(headlinerOf(s.act))}`;
    if (!byHeadliner.has(k)) byHeadliner.set(k, s);
  }
  let added = 0, updated = 0;
  for (const f of found) {
    if (f.venue !== venueName) f.venue = venueName;
    if (EXCLUDED_RE.test(f.act) || DJ_ONLY_RE.test(f.act)) continue;
    const key = showKey(f.act, f.date, f.venue, city);
    let cur = byKey.get(key);
    if (!cur) {
      cur = byHeadliner.get(`${city}|${f.date}|${f.venue}|${normalizeAct(headlinerOf(f.act))}`);
    }
    if (!cur) {
      existing.push({
        act: f.act, date: f.date, time: f.time || null, venue: f.venue, city,
        genre: f.genre || null, price: f.price || null, url: f.url || null,
        description: cleanDescription(f.description, f.act), descriptionSourceUrl: cleanDescription(f.description, f.act) && f.url ? f.url : null,
      });
      byKey.set(key, existing[existing.length - 1]);
      added++;
    } else {
      let changed = false;
      for (const field of ["time", "price", "url", "genre"]) {
        if (f[field] && !cur[field]) { cur[field] = f[field]; changed = true; }
      }
      const foundDesc = cleanDescription(f.description, f.act);
      if (foundDesc && !cur.description) {
        cur.description = foundDesc;
        cur.descriptionSourceUrl = f.url || null;
        changed = true;
      }
      if (changed) updated++;
    }
  }
  return { added, updated };
}

/* ------------------------------------------------------------------ */
/* per-venue check                                                     */
/* ------------------------------------------------------------------ */

async function checkGreenwayCanteen(venue) {
  const result = { venue: venue.name, status: "unparsed", found: 0, added: 0, updated: 0, error: null };
  let events = [];
  let primaryError = null;
  let fetchedAny = false;

  try {
    const html = await fetchText(venue.events_url);
    fetchedAny = true;
    events = extractGreenwayCanteenEvents(html, venue.events_url);
  } catch (err) {
    primaryError = String(err.message || err);
  }

  // The Canteen event slug is year-bearing. When the stored season has
  // ended and produced no future acts, check whether the next season
  // has been published under the following year's slug. A candidate is
  // used only if it fetches successfully and parses as the Canteen
  // lineup; a 404 simply means that season is not published yet.
  if (events.length === 0) {
    const slugYearMatch = String(venue.events_url).match(/greenway-canteen-(20\d{2})\b/i);
    if (slugYearMatch) {
      const slugYear = parseInt(slugYearMatch[1], 10);
      const currentYear = parseInt(todayIso().slice(0, 4), 10);
      const candidateYears = [...new Set([slugYear + 1, currentYear, currentYear + 1])]
        .filter((year) => year > slugYear)
        .sort((a, b) => a - b);
      for (const year of candidateYears) {
        const candidateUrl = venue.events_url.replace(
          /greenway-canteen-20\d{2}/i,
          `greenway-canteen-${year}`,
        );
        try {
          const html = await fetchText(candidateUrl);
          fetchedAny = true;
          const candidateEvents = extractGreenwayCanteenEvents(html, candidateUrl);
          if (candidateEvents.length) {
            events = candidateEvents;
            break;
          }
        } catch {
          // Next season not published yet, or temporarily unreachable.
        }
      }
    }
  }

  // Fresh Air Hour shares the Canteen location. Check its official
  // recurring-event page as a secondary source, but collect only a
  // named-act lineup. Failure here does not erase Canteen results.
  const today = todayIso();
  const currentYear = parseInt(today.slice(0, 4), 10);
  const currentMonth = parseInt(today.slice(5, 7), 10);
  const freshAirYears = currentMonth >= 11
    ? [currentYear + 1, currentYear]
    : [currentYear, currentYear + 1];
  for (const year of freshAirYears) {
    const freshAirUrl = `https://www.ascgreenway.org/event/fresh-air-hour-${year}/all/`;
    try {
      const html = await fetchText(freshAirUrl);
      fetchedAny = true;
      const freshAirEvents = extractFreshAirHourEvents(html, freshAirUrl);
      if (freshAirEvents.length) {
        events = dedupeEvents([...events, ...freshAirEvents]);
        break;
      }
    } catch {
      // That year's Fresh Air Hour page is not published/reachable.
    }
  }

  if (events.length) {
    result.status = "ok";
    result.found = events.length;
  } else if (!fetchedAny && primaryError) {
    result.status = "failed";
    result.error = primaryError;
  }
  return { result, events };
}

// RHP Events (Rockhouse) list markup, used by several Asheville venues
// (The Orange Peel, The Grey Eagle, Asheville Music Hall, Pisgah Brewing):
// one .eventMainWrapper block per show with "Fri, Dec 11" date, title link
// to /event/<slug>/<venue-slug>/, "Show: 8 pm", venue name and CTA state.
// The venue slug in the event URL identifies sub-venues (Hellbender,
// The One Stop, Taproom Stage) so shows land on the right directory entry.
const RHP_VENUE_SLUGS = {
  "hellbender-by-the-orange-peel": "Hellbender",
  "the-one-stop": "The One Stop",
  "asheville-music-hall-live-music": "Asheville Music Hall",
};
function extractRhpEvents(html, pageUrl) {
  const months = { Jan: 1, Feb: 2, Mar: 3, Apr: 4, May: 5, Jun: 6, Jul: 7, Aug: 8, Sep: 9, Oct: 10, Nov: 11, Dec: 12 };
  const blocks = (html.includes("eventMainWrapper")
    ? html.split("eventMainWrapper")
    : html.split("rhpSingleEvent")).slice(1);
  const events = [];
  const today = todayIso();
  let year = parseInt(today.slice(0, 4), 10);
  let prevMonth = null;
  for (const block of blocks) {
    const titleM = block.match(/<a[^>]+href=["']([^"']*\/event\/[^"']+)["'][^>]*title=["']([^"']+)["']/i) ||
      block.match(/<a[^>]+title=["']([^"']+)["'][^>]*href=["']([^"']*\/event\/[^"']+)["']/i);
    if (!titleM) continue;
    const url = titleM[1].includes("/event/") ? titleM[1] : titleM[2];
    const act = stripTags(titleM[1].includes("/event/") ? titleM[2] : titleM[1]);
    const dateM = block.match(/\b(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(\d{1,2})\b/);
    if (!act || !dateM) continue;
    const month = months[dateM[1]];
    if (prevMonth !== null && month < prevMonth) year++;
    prevMonth = month;
    const date = `${year}-${String(month).padStart(2, "0")}-${String(parseInt(dateM[2], 10)).padStart(2, "0")}`;
    if (date < today) continue;
    if (EXCLUDED_RE.test(act) || DJ_ONLY_RE.test(act)) continue;
    if (/^closed\b|private event/i.test(act)) continue;
    const showM = block.match(/Show:\s*(\d{1,2})(?::(\d{2}))?\s*([ap]m)/i);
    const time = showM ? `${parseInt(showM[1], 10)}:${showM[2] || "00"} ${showM[3].toUpperCase()}` : null;
    const subM = block.match(/eventSubHeader[^>]*>([\s\S]*?)<\/h4>/i);
    const support = subM ? stripTags(subM[1]) : "";
    let fullAct = act;
    if (support && DJ_ONLY_RE.test(support)) continue;
    if (support && !/^(ages|all ages|at\s|featuring\b|feat\.?\b)/i.test(support) && support.length < 80) {
      fullAct += " with " + support.replace(/^with\s+/i, "");
    }
    if (/sold\s*out/i.test(block) && !/sold out/i.test(fullAct)) fullAct += " - SOLD OUT";
    const priceM = block.match(/\$(\d+(?:\.\d{2})?)/);
    const freeShow = /free show|no cover/i.test(block);
    const venueSlug = (url.match(/\/event\/[^/]+\/([^/]+)\/?/) || [])[1] || "";
    events.push({
      act: fullAct, date, time,
      url,
      price: priceM ? `$${priceM[1]}` : (freeShow ? "Free" : null),
      description: null, genre: null,
      venue: RHP_VENUE_SLUGS[venueSlug] || null,
    });
  }
  return events;
}

// Squarespace events collections (Barley's Taproom, Bold Rock Mills River):
// ?format=json exposes upcoming events with epoch startDate.
async function fetchSquarespaceEvents(venue) {
  const sep = venue.events_url.includes("?") ? "&" : "?";
  let data;
  try {
    data = JSON.parse(await fetchText(`${venue.events_url}${sep}format=json`, 0));
  } catch { return []; }
  if (!data || !Array.isArray(data.upcoming)) return [];
  const events = [];
  for (const item of data.upcoming) {
    let act = item.title ? stripTags(String(item.title)) : "";
    if (!act || !item.startDate) continue;
    // Bold Rock lists non-music taproom events too; only its explicit
    // "Live Music: artist" entries count there.
    if (/bold rock/i.test(venue.name)) {
      const m = act.match(/^live music:\s*(.+)$/i);
      if (!m) continue;
      act = m[1].trim();
    }
    if (EXCLUDED_RE.test(act) || DJ_ONLY_RE.test(act)) continue;
    const instant = new Date(item.startDate);
    if (Number.isNaN(instant.getTime())) continue;
    const date = instant.toLocaleDateString("en-CA", { timeZone: "America/New_York" });
    if (date < todayIso()) continue;
    const time = instant.toLocaleTimeString("en-US", {
      timeZone: "America/New_York", hour: "numeric", minute: "2-digit", hour12: true,
    }).toUpperCase();
    let url = venue.events_url;
    try { url = new URL(item.fullUrl || "", venue.events_url).toString(); } catch { /* keep calendar */ }
    events.push({ act, date, time, url, price: null, description: null, genre: null });
  }
  return events;
}

function seasonalSeriesVenueCheck(venue) {
  return /^Anne Springs Close Greenway\b/.test(venue.name) || venue.name === "Symphony Park";
}

async function fetchTribeEvents(venue) {
  let origin;
  try { origin = new URL(venue.events_url).origin; } catch { return []; }
  const url = `${origin}/wp-json/tribe/events/v1/events?per_page=50&start_date=${todayIso()}`;
  let data;
  try {
    data = JSON.parse(await fetchText(url, 0));
  } catch { return []; }
  if (!data || !Array.isArray(data.events)) return [];
  const events = [];
  for (const ev of data.events) {
    const act = ev.title ? stripTags(String(ev.title)).replace(/\s+LIVE\s+@.*$/i, "").trim() : "";
    const start = ev.start_date ? String(ev.start_date).replace(" ", "T") : "";
    if (!act || !start || EXCLUDED_RE.test(act) || DJ_ONLY_RE.test(act)) continue;
    const when = easternDateTime(start);
    if (!when) continue;
    // Category guard: when categories exist, keep music-ish ones only.
    const cats = (ev.categories || []).map((c) => String(c.name || "").toLowerCase());
    if (cats.length && !cats.some((c) => /music|concert|live|band|jazz|bluegrass/.test(c)) &&
        cats.some((c) => /trivia|yoga|market|comedy|karaoke|bingo|class|workshop/.test(c))) continue;
    let price = null;
    if (ev.cost) {
      const cost = stripTags(String(ev.cost));
      price = /free/i.test(cost) ? "Free" : cost || null;
    }
    events.push({
      act, date: when.date, time: ev.all_day ? null : when.time,
      url: ev.url || venue.events_url,
      price,
      description: ev.description ? truncateDescription(String(ev.description), act) : null,
      genre: null,
    });
  }
  return events;
}

async function checkVenue(venue) {
  const result = { venue: venue.name, status: "unparsed", found: 0, added: 0, updated: 0, error: null };
  if (!venue.events_url) {
    result.status = "no-url";
    return { result, events: [] };
  }
  if (/greenway canteen/i.test(venue.name)) {
    return checkGreenwayCanteen(venue);
  }
  let html;
  try {
    html = await fetchText(venue.events_url);
  } catch (err) {
    result.status = "failed";
    result.error = String(err.message || err);
    return { result, events: [] };
  }

  let events = extractJsonLdEvents(html, venue.events_url);
  if (events.length === 0 && (html.includes("eventMainWrapper") || html.includes("rhpSingleEvent"))) {
    events = extractRhpEvents(html, venue.events_url);
  }

  if (venue.name === "TD Amp Ballantyne") {
    events = events.map((event) => ({
      ...event,
      url: tdAmpTicketUrl(html, event.act) || event.url,
    }));
  }

  // Snug Harbor's homepage uses block markup instead of JSON-LD.
  if (venue.name === "Snug Harbor") {
    events = events.concat(extractSnugEvents(html, venue.name));
  }

  // Visulite Theatre's homepage uses one .show-id block per show.
  if (venue.name === "Visulite Theatre") {
    events = events.concat(extractVisuliteEvents(html, venue.events_url));
  }

  // Seasonal series pages need their guards: generic structured data
  // must not turn a coming-soon series or a finished season into dated
  // shows. Named future acts may supplement each adapter.
  if (/^Anne Springs Close Greenway(?: \((?:Summer Concert Series|Comporium Amphitheater)\))?$/.test(venue.name)) {
    events = dedupeEvents([
      ...extractAnneSpringsEvents(html, venue.events_url),
      ...namedFutureSeriesEvents(events),
    ]);
  }
  if (venue.name === "Symphony Park") {
    events = dedupeEvents([
      ...extractSymphonyParkEvents(html, venue.events_url),
      ...namedFutureSeriesEvents(events),
    ]);
  }

  // The Events Calendar REST fallback (Asheville brewery calendars often
  // have no JSON-LD on the list page). Only when nothing else parsed, and
  // non-music titles are filtered by EXCLUDED_RE / DJ rule in merge.
  if (events.length === 0 && !seasonalSeriesVenueCheck(venue)) {
    const tribeEvents = await fetchTribeEvents(venue);
    if (tribeEvents.length) events = tribeEvents;
  }
  if (events.length === 0 && !seasonalSeriesVenueCheck(venue)) {
    const sqspEvents = await fetchSquarespaceEvents(venue);
    if (sqspEvents.length) events = sqspEvents;
  }

  // Collection page: follow links to individual event pages. The
  // seasonal-series venues are excluded here so a generic series event
  // page cannot bypass their adapters' guards.
  const seasonalSeriesVenue =
    /^Anne Springs Close Greenway\b/.test(venue.name) || venue.name === "Symphony Park";
  if (events.length === 0 && !seasonalSeriesVenue) {
    const links = extractEventLinks(html, venue.events_url);
    if (links.length) {
      const pages = await Promise.allSettled(links.map((u) => fetchText(u)));
      for (const p of pages) {
        if (p.status === "fulfilled") events = events.concat(extractJsonLdEvents(p.value, venue.events_url));
      }
    }
  }

  if (events.length === 0) {
    result.status = "unparsed";
    return { result, events: [] };
  }
  result.status = "ok";
  result.found = events.length;
  return { result, events };
}

/* ------------------------------------------------------------------ */
/* description enrichment                                              */
/* ------------------------------------------------------------------ */

async function enrichDescriptions(shows, limit, venueNames = null, cache = null) {
  // In a chunked run only the chunk's own venues are enriched, so the
  // fetch count stays bounded per run; a full run enriches all venues.
  // One fetch per act: a found description propagates to every show by
  // that act and is cached in data/descriptions.json.
  const targets = [];
  const seen = new Set();
  for (const s of shows) {
    if (s.description || !s.url || (venueNames && !venueNames.has(s.venue))) continue;
    const key = normalizeActName(s.act);
    if (seen.has(key)) continue;
    seen.add(key);
    targets.push({ act: s.act, url: s.url });
  }
  // Then re-check venue-sourced descriptions extracted by an older
  // extractor version, so stored fragments/junk self-heal over a few
  // runs (same per-run fetch bound; missing descriptions go first).
  if (cache) {
    for (const s of shows) {
      if (!s.description || (venueNames && !venueNames.has(s.venue))) continue;
      const key = normalizeActName(s.act);
      if (seen.has(key)) continue;
      const entry = cache.entries[key];
      if (entry?.status === "found" && entry.source === "venue" &&
          (entry.extractorVersion || 1) < DESCRIPTION_EXTRACTOR_VERSION &&
          entry.sourceUrl) {
        seen.add(key);
        targets.push({ act: s.act, url: entry.sourceUrl });
      }
    }
  }
  let enriched = 0;
  for (const target of targets.slice(0, limit)) {
    try {
      const html = await fetchText(target.url);
      const desc = extractDescription(html, target.act);
      if (desc && cache) {
        enriched += recordVenueDescription(shows, cache, target.act, desc, target.url);
      } else if (desc) {
        for (const s of shows) {
          if (!s.description && normalizeActName(s.act) === normalizeActName(target.act)) {
            s.description = desc; s.descriptionSourceUrl = target.url; enriched++;
          }
        }
      }
    } catch { /* leave null; backfill sources get their turn */ }
    await sleep(300);
  }
  return enriched;
}

/* ------------------------------------------------------------------ */
/* main run                                                            */
/* ------------------------------------------------------------------ */

export async function runRefresh(opts = {}) {
  const dataDir = opts.dataDir || path.join(__dirname, "..", "data");
  const venueFilter = opts.venues || null;
  const enrichLimit = opts.limit ?? 25;
  const dryRun = !!opts.dryRun;
  const chunks = opts.chunks || 4;
  const chunk = opts.chunk || null;
  const startedAt = new Date().toISOString();

  const shows = loadJson(path.join(dataDir, "shows.json"), []);
  const venues = loadJson(path.join(dataDir, "venues.json"), []);
  const meta = loadJson(path.join(dataDir, "meta.json"), {});
  const descCache = loadJson(path.join(dataDir, "descriptions.json"), emptyDescriptionCache());
  if (!descCache.entries) descCache.entries = {};
  // Quality gate on descriptions already on file: junk (ticket
  // boilerplate, act-name repeats) becomes honestly empty, then the
  // cache / venue extraction / backfill refill from real sources.
  let clearedJunk = 0;
  for (const show of shows) {
    if (!show.description) continue;
    // Gate only clears junk; surviving text is kept verbatim (the
    // gate admits candidates, it does not rewrite admitted bios).
    if (!cleanDescription(show.description, show.act)) {
      show.description = null; show.descriptionSourceUrl = null; clearedJunk++;
    }
  }
  applyDescriptionCache(shows, descCache);

  // Chunk first, then the --venues filter, so the two intersect.
  const chunkVenues = selectChunk(venues, chunk, chunks);
  const selected = venueFilter
    ? chunkVenues.filter((v) => venueFilter.includes(v.name))
    : chunkVenues;

  const report = {
    startedAt,
    chunk: chunk || null,
    chunks,
    venuesChecked: selected.length,
    perVenue: [],
    added: 0, updated: 0, enriched: 0,
    droppedPast: 0,
    errors: [],
  };

  // Check venues in small parallel batches.
  const queue = [...selected];
  const workers = Array.from({ length: Math.min(VENUE_CONCURRENCY, queue.length) }, async () => {
    while (queue.length) {
      const venue = queue.shift();
      const { result, events } = await checkVenue(venue);
      const city = venue.city || "charlotte";
      const knownVenues = new Set(venues.filter((v) => (v.city || "charlotte") === city).map((v) => v.name));
      const byVenue = new Map();
      for (const ev of events) {
        const target = ev.venue && knownVenues.has(ev.venue) ? ev.venue : venue.name;
        if (!byVenue.has(target)) byVenue.set(target, []);
        byVenue.get(target).push(ev);
      }
      let added = 0, updated = 0;
      for (const [target, evs] of byVenue) {
        const merged = mergeShows(shows, evs, target, city);
        added += merged.added;
        updated += merged.updated;
      }
      const merged = { added, updated };
      result.added = merged.added;
      result.updated = merged.updated;
      report.added += merged.added;
      report.updated += merged.updated;
      report.perVenue.push(result);
      await sleep(400);
    }
  });
  await Promise.all(workers);

  // Drop only past shows; never drop on fetch failure.
  const t = todayIso();
  const before = shows.length;
  const kept = shows.filter((s) => s.date >= t);
  report.droppedPast = before - kept.length;
  shows.length = 0;
  shows.push(...kept);
  shows.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : (a.time || "").localeCompare(b.time || "")));

  // Fill in descriptions for shows that have a link and no description yet.
  // In a chunked run only this chunk's venues are enriched (still capped
  // at --limit fetches), so the run stays inside the function time limit.
  report.enriched = await enrichDescriptions(
    shows, enrichLimit, new Set(selected.map((v) => v.name)), descCache,
  );
  // Wikipedia -> MusicBrainz backfill (+ band-website link discovery,
  // act-site bio only as last-resort fill) for acts still missing one
  // (strict matching, cached in data/descriptions.json). Bounded per
  // run so serverless chunks stay inside their time limit; the daily
  // full run works through the backlog.
  const backfillLimit = opts.backfillLimit ?? (chunk ? 4 : 40); // chunk: stay inside serverless time limit
  report.descriptionBackfill = backfillLimit > 0
    ? await backfillDescriptions(shows, descCache, { limit: backfillLimit })
    : null;
  report.clearedJunkDescriptions = clearedJunk;

  // Refresh per-venue show counts.
  const counts = {};
  for (const s of shows) {
    const k = `${s.city || "charlotte"}|${s.venue}`;
    counts[k] = (counts[k] || 0) + 1;
  }
  for (const v of venues) v.showCount = counts[`${v.city || "charlotte"}|${v.name}`] || 0;

  const finishedAt = new Date().toISOString();
  report.finishedAt = finishedAt;
  report.totalShows = shows.length;

  if (!dryRun) {
    writeJsonAtomic(path.join(dataDir, "shows.json"), shows);
    writeJsonAtomic(path.join(dataDir, "descriptions.json"), descCache);
    writeJsonAtomic(path.join(dataDir, "venues.json"), venues);
    writeJsonAtomic(path.join(dataDir, "meta.json"), {
      ...meta,
      lastRefreshedAt: finishedAt,
      today: t,
      generatedAt: finishedAt,
      source: "hosting refresh script (venues' own pages)",
      showCount: shows.length,
      venueCount: venues.length,
      cities: Object.fromEntries(
        [...new Set(venues.map((v) => v.city || "charlotte"))].map((c) => [c, {
          venues: venues.filter((v) => (v.city || "charlotte") === c).length,
          shows: shows.filter((s) => (s.city || "charlotte") === c).length,
        }]),
      ),
      lastChunk: chunk || null,
    });
    // A chunked run merges its per-venue results into the shared report
    // (see mergeChunkReport), so refresh-report.json always reflects the
    // latest run of every chunk. A full run replaces it outright.
    const reportToWrite = chunk
      ? mergeChunkReport(loadJson(path.join(dataDir, "refresh-report.json"), null), report)
      : report;
    writeJsonAtomic(path.join(dataDir, "refresh-report.json"), reportToWrite);
    return reportToWrite;
  }

  return report;
}

// Combine one chunk's report with the previous combined report: keep the
// latest entry for every venue, replace the entries this run checked,
// and sum added/updated/enriched across chunks. Replacing by venue (not
// only by chunk) keeps the report correct when adding a venue shifts
// round-robin chunk assignments. Each per-venue entry is tagged with
// its chunk, and chunkRuns records when each chunk last ran, so a stale
// chunk is visible in the file.
function mergeChunkReport(previous, report) {
  const prev = previous && Array.isArray(previous.perVenue)
    ? previous
    : { perVenue: [], enrichedByChunk: {}, chunkRuns: {} };
  const currentVenues = new Set(report.perVenue.map((e) => e.venue));
  const perVenue = prev.perVenue.filter((e) => !currentVenues.has(e.venue));
  for (const e of report.perVenue) perVenue.push({ ...e, chunk: report.chunk });
  perVenue.sort((a, b) => a.venue.localeCompare(b.venue));
  const enrichedByChunk = { ...(prev.enrichedByChunk || {}), [report.chunk]: report.enriched };
  const chunkRuns = { ...(prev.chunkRuns || {}), [report.chunk]: report.startedAt };
  return {
    ...report,
    perVenue,
    added: perVenue.reduce((n, e) => n + (e.added || 0), 0),
    updated: perVenue.reduce((n, e) => n + (e.updated || 0), 0),
    enriched: Object.values(enrichedByChunk).reduce((n, v) => n + v, 0),
    enrichedByChunk,
    chunkRuns,
  };
}

/* ------------------------------------------------------------------ */
/* CLI                                                                 */
/* ------------------------------------------------------------------ */

// Pure helpers are exported for testing and for the platform wrappers.
export {
  extractJsonLdEvents, extractVisuliteEvents, extractSnugEvents,
  extractAnneSpringsEvents, extractGreenwayCanteenEvents,
  extractFreshAirHourEvents, extractSymphonyParkEvents, extractRhpEvents, easternDateTime,
  tdAmpTicketUrl,
  extractDescription, mergeShows, selectChunk, rotatingChunk,
};

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  runRefresh(opts)
    .then((report) => {
      console.log(JSON.stringify(report, null, 2));
      const failed = report.perVenue.filter((v) => v.status === "failed" || v.status === "unparsed");
      if (failed.length) {
        console.log(`\n${failed.length} venue(s) need attention (listings kept as-is):`);
        for (const f of failed) console.log(` - ${f.venue}: ${f.status}${f.error ? " (" + f.error + ")" : ""}`);
      }
    })
    .catch((err) => {
      console.error("Refresh failed:", err);
      process.exit(1);
    });
}
