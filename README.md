# Songporch — public-hosting package (live music tonight in Charlotte)

**Prep only.** Nothing here is deployed, no accounts were created, no domain
was bought, and no money was spent. This is the deployable form of the
Charlotte Live Music app, rebuilt from its data model and behavior so it can
be hosted publicly and, later, wrapped for the app stores.

## What this is

A static site plus a scheduled listing refresh:

- **The site** (`index.html`, `styles.css`, `app.js`) lists live music at
  Charlotte venues and breweries, pulled from the venues' own pages. It opens
  instantly from the bundled listings, checks freshness in the background,
  and swaps fresh listings in when they arrive.
- **The data** (`data/shows.json`, `data/venues.json`, `data/meta.json`) is
  based on the public repo's Dec 11, 2026 refresh, with TD Amp Ballantyne,
  Anne Springs Close Greenway (Summer Concert Series and Greenway
  Canteen as separate locations) and Symphony Park added/corrected the
  same day, and Club West Brewing replacing the closed Sycamore Brewing:
  **279 shows across 37 venues/breweries,
  Dec 11, 2026 – Jul 25, 2027**.
  The last repo refresh in `meta.json` is 2026-12-11T20:15:15.187Z; the
  venue changes themselves were targeted, not a full refresh. The local seed
  files in the parent folder (`shows.json` / `venues.json`, 246 shows,
  Dec 8 – Feb 6) are stale.
- **The refresh** runs two ways that cover each other's gaps (see
  "Refresh architecture" below): a GitHub Actions workflow
  (`.github/workflows/refresh.yml`) runs `refresh/refresh.mjs` daily and
  commits fresh listings, and `refresh/muse-sync.mjs` merges in the Muse
  app's authoritative data for the venues the script cannot read.
  `api/refresh.js` (Vercel) and `netlify/functions/refresh.mjs` (Netlify)
  are only the on-demand endpoints for the site's Refresh button.

## How the site behaves

- Views: **Tonight / Tomorrow / This weekend / All dates**, plus a **Venues**
  directory. Search filters acts and venues; filter chips: All / Breweries /
  Venues / Free only.
- **Free only** trusts the listing price: a show counts as free only when
  its price says so. A missing price is *not* treated as free.
- Tap an act name for a detail card: date/time, venue + address, genre and
  price when the venue states them, ticket/details link, and a short
  description with its source link when one is on file. When no reliable
  description exists, the card says so honestly instead of inventing one.
- **Freshness:** the site opens from the bundled listings immediately. If
  they are more than 3 hours old it starts a background re-check (via
  `/api/refresh` when configured) and swaps fresh listings in when they
  arrive, with a "Fresh listings just came in" note. A failed background
  check is silent — cached listings stay on screen. The daily scheduled
  refresh is the backstop, and the Refresh button triggers an on-demand
  check. On plain static hosting with no functions, the button re-reads the
  data files and reports freshness instead.
- Descriptions are automated (Dec 11–12, 2026 decision): venue event
  pages first (JSON-LD / og: / meta description or a bio paragraph,
  extracted at refresh time), then Wikipedia, then MusicBrainz as
  backfill with strict matching — ambiguous matches are rejected,
  because a wrong band's bio is worse than none — and the act's own
  site bio only as a last-resort fill. Separately, the detail card
  shows a "Band's website" link when a reliable official page is
  discoverable (venue-page link, Wikipedia external link, or
  MusicBrainz official-homepage/Bandcamp relation — never a guessed
  domain; social only as the act's sole official presence), cached
  per act as `actUrl` in `data/descriptions.json`. Every description is stored with its
  source URL and capped at ~600 characters. A quality gate clears junk
  (ticket boilerplate, act-name repeats, beer releases) instead of
  showing it. Results cache in `data/descriptions.json` (including
  negatives, rechecked after 30 days) so refresh does not re-query.
  Genre is never auto-filled from these sources. Standalone run:
  `node refresh/backfill-descriptions.mjs --data ./data`.

## Preview locally

```bash
cd hosting
python3 -m http.server 8000
# open http://localhost:8000
```

To test the refresh without writing anything:

```bash
node refresh/refresh.mjs --data ./data --dry-run
# limit to a couple of venues:
node refresh/refresh.mjs --data ./data --venues "Petra's,Snug Harbor" --dry-run
```

## Deploy to Vercel

1. Push this `hosting/` folder to a GitHub repo you own (root directory =
   the `hosting/` folder, or set the repo root to it).
2. In Vercel (account in your name), **Add New → Project → Import** the repo.
3. Set environment variables on the project. These are only needed so the
   on-demand Refresh button can commit its results; the scheduled refresh
   uses the GitHub Actions workflow's built-in token instead:
   - `GITHUB_TOKEN` — a GitHub token with contents read/write on this repo
     (classic PAT with `repo` scope, or a fine-grained token for this repo).
     Never commit it; it lives only in Vercel's env settings.
   - `GITHUB_REPO` — `owner/repo`
   - `GITHUB_BRANCH` — `main` (or your default branch)
4. Deploy. The GitHub Actions workflow refreshes the listings daily at
   12:00 UTC (≈ 7 AM ET in winter) and commits them to the repo, which
   triggers an automatic redeploy with fresh listings. There is no Vercel
   Cron any more — Vercel only hosts the site.
5. Add a domain (see "Domain and DNS" below).

Notes:

- The 12:00 UTC schedule is 7:00 AM EST but 8:00 AM EDT in daylight
  time. To keep the check at ~7 AM year-round, change the cron in
  `.github/workflows/refresh.yml` to `0 11 * * *` when daylight time
  starts and back to `0 12 * * *` when it ends. GitHub may also start a
  scheduled run 10-30 minutes late at busy times.
- The old `maxDuration: 300` setting is gone, and it was never in
  `vercel.json` anyway — only this README mentioned it. The scheduled
  refresh runs on GitHub Actions, which has no 60-second function limit,
  so the refresh no longer needs chunking or a Pro plan. The 60-second
  Hobby cap still applies to the on-demand `/api/refresh` endpoint,
  which is why it refreshes one rotating chunk per tap.
- Vercel's Hobby plan is free and covers this traffic; the daily refresh
  costs nothing extra.

## Deploy to Netlify

1. Push this `hosting/` folder to a GitHub repo you own.
2. In Netlify (account in your name), **Add new site → Import an existing
   project** from the repo. Base directory is the `hosting/` folder;
   `netlify.toml` already sets the publish directory and functions.
3. Set the same three environment variables as for Vercel
   (`GITHUB_TOKEN`, `GITHUB_REPO`, `GITHUB_BRANCH`) in **Site settings →
   Environment variables**.
4. Deploy. The GitHub Actions workflow refreshes the listings daily and
   commits them to the repo, triggering a redeploy. There is no Netlify
   scheduled function any more — the old scheduled chunk functions were
   removed when the refresh moved to Actions. `netlify.toml` lists
   `data/**` and `refresh/**` under `[functions] included_files` so the
   on-demand function can read the listings at runtime — do not remove
   those lines.
5. Add a domain (see below).

Notes:

- The same daylight-saving caveat applies to the `0 12 * * *` schedule
  in `.github/workflows/refresh.yml`.
- The on-demand function (`netlify/functions/refresh.mjs`) is the same
  code path as the Vercel one; only the wrapper and the trigger differ.

## Domain and DNS

Still to do (needs the owner's accounts, so it was not done here):

1. Buy a domain (~$12/year at Namecheap, Cloudflare Registrar, or
   similar). Pick the name first — it goes in the Play Store listing later.
2. In the host dashboard, add the custom domain to the site and follow its
   DNS instructions (Vercel: an `A` record or `CNAME` as shown; Netlify:
   Netlify DNS or an external `CNAME`). HTTPS certificates are issued
   automatically by both hosts.
3. Update `manifest.webmanifest` (`start_url`, `scope`) if the site ends
   up under a subpath — on a root domain nothing changes.

## Refresh architecture

Two refreshes cover each other's gaps. Neither is the whole story alone.

**GitHub Actions — the workhorse.** `.github/workflows/refresh.yml`
runs `refresh/refresh.mjs` once a day (12:00 UTC ≈ 7 AM ET) and commits
the updated data files; the host redeploys on push. It checks the 27
venues with an events URL on file. Because Actions has no 60-second function
limit, the run is a full one — no chunking, no Pro plan. It uses the
workflow's built-in `GITHUB_TOKEN`, so no secret has to be configured
for it.

**Muse Sync — the gap-filler.** `refresh/muse-sync.mjs` merges the Muse
app's authoritative data into the same files. The Muse app's refresh
covers all 37 venues and is the only one that can read Middle C Jazz
(FAQ page, no calendar) and the 10 venues with no usable events URL,
remove a cancelled show, or enrich a description from a source the
script cannot parse. Run it after the Muse app's daily refresh; see
"Muse Sync: activation steps" below.

**Merge rule.** The two never fight, because each owns its venues:
- Muse-only venues (no `events_url` in `venues.json`, plus the names in
  `refresh/muse-only-venues.json` — currently just Middle C Jazz): Muse
  wins outright. The repo's shows for that venue are replaced wholesale
  with Muse's, so cancellations and removals land here. This is the only
  path that deletes a non-past show.
- Action-parsed venues: Muse's shows merge with the repo's using the
  same matcher as the refresh script (act + date + venue, falling back
  to date + venue + headliner). A matched show only ever gains missing
  fields (time, price, URL, genre, description); a Muse show with no
  match is added — the Action never deletes non-past shows, so an
  unmatched Muse show is one the script missed, not a cancellation.
  Nothing is deleted for a parsed venue.
- Past shows (date < today) are dropped by both paths.
- The sync never invents anything: it only copies Muse's stored
  descriptions, which themselves came from a venue page or the act's
  own bio.

**On-demand refresh.** The site's Refresh button calls `/api/refresh`
(Vercel) or `/.netlify/functions/refresh` (Netlify). Those endpoints
still run on serverless functions, so they refresh one rotating chunk
per tap to stay inside the Hobby 60-second / Netlify ~30-second caps.
The daily Actions run is the backstop that covers everything.

## Muse Sync: activation steps

The sync script is ready, but the sync itself cannot run until the
GitHub repo exists. Exact steps, in order:

1. **Create the repo** (see "Setup checklist" below) and push this
   `hosting/` folder to it. Suggested name: `charlotte-live-music`,
   public (public repos get unlimited Actions minutes; a private repo
   gets 2,000/month, which is still plenty for a daily few-minute run).
2. **Create a GitHub token** with contents read/write on that repo
   (classic PAT with `repo` scope, or a fine-grained token scoped to
   the repo). Never commit it. This is the token the Muse side uses to
   push the merged files; the Actions workflow itself needs no token.
3. **In Muse, set up a daily sync run after the app's ~7 AM ET refresh:**
   export the app's current listings (its `getBoard` action) into a
   directory as `shows.json` (and `venues.json` / `meta.json` if
   available), then run, from the repo checkout:
   ```bash
   GITHUB_TOKEN=<token> GITHUB_REPO=owner/charlotte-live-music \
     GITHUB_BRANCH=main \
     node refresh/muse-sync.mjs --muse-data <export-dir> --data ./data --push
   ```
   Without `--push` it writes the merged files locally only; with
   `--dry-run` it prints the report and writes nothing. If the Muse
   export is empty the script refuses to run (that would wipe every
   Muse-only venue) unless `--force` is passed.
4. **Check the first run's report** (printed as JSON, and stored in
   `data/refresh-report.json` under `museSync`): it lists the
   Muse-only venues synced and the shows added, updated, and removed.
   The push triggers a redeploy, so the site picks the merged listings
   up automatically.

## Setup checklist

Do these in order. Nothing here needs Muse — the first three are the
owner's accounts:

1. **GitHub repo** — create it in your name (suggested:
   `charlotte-live-music`, public recommended), then push this
   `hosting/` folder to it as the repo root.
2. **Host** — in Vercel or Netlify (account in your name), import the
   repo and deploy. Set `GITHUB_TOKEN`, `GITHUB_REPO`, `GITHUB_BRANCH`
   in the host's env settings so the on-demand Refresh button can
   commit (the scheduled Actions refresh needs no env vars).
3. **Domain** — buy it (~$12/year) and point DNS at the host (see
   "Domain and DNS" above).
4. **Muse Sync** — activate the daily sync per the steps above (needs
   the repo from step 1 and a token with contents:write).
5. **App icons** — generate 192×192 and 512×512 PNGs (plus a maskable
   icon) and update `manifest.webmanifest` before any store submission.
6. **Privacy policy page** — required for the Play Store listing, even
   though the site collects no user data.
7. **Play Store packaging** (Trusted Web Activity via Bubblewrap) and,
   for Apple, the Capacitor wrapper with native features — both need
   the public URL from this deploy.

## Refresh: what it can and can't do

The refresh script is a plain Node fetcher (zero dependencies, Node ≥ 18),
not the agent the Muse app uses. It extracts listings from:

1. **schema.org JSON-LD Event blocks** — covers WordPress "The Events
   Calendar" venue sites (Petra's, Amos' Southend), Eventbrite event
   pages, and Ticketmaster pages. Petra's homepage
   (`https://petrasbar.com/`, URL verified Dec 9, 2026) serves TEC
   listings with JSON-LD. Middle C Jazz's events page is a ticket FAQ
   with no dated calendar and no JSON-LD, so it stays "unparsed" (see
   below).
2. **Collection pages** — if a venue page links to individual event pages
   (Eventbrite `/e/…`, Ticketmaster `/event/…`, TEC `/event/…`), it follows
   up to 40 links and extracts JSON-LD from each. This is how the Evening
   Muse (Eventbrite month collections) and the Ticketmaster venues
   (Ovens, Bojangles Coliseum, Spectrum Center, Neighborhood Theatre)
   are covered.
3. **Snug Harbor adapter** — its homepage is WordPress block markup with
   date headers; the script parses those. DJ-only entries are skipped,
   matching the app's rules. Date headers carry no year, so the year
   rolls over when the month number drops (December → January).
4. **Visulite Theatre adapter** — its homepage (`https://visulite.com/`,
   URL and layout verified Dec 9, 2026) lists one `.show-id` block per
   show with headliner, supports, date, doors/show times and prices.
5. **Seasonal-series adapters** — Anne Springs Close Greenway's two
   locations are read separately: Comporium Amphitheater only for an
   explicit named-act Rooted Rhythm lineup, and Greenway Canteen only
   for its explicit Friday/Saturday month/date lineup (plus a named
   Fresh Air Hour lineup at the same Canteen when published). Coming-
   soon and finished-season pages yield no shows, and explicit "No live
   music" dates are excluded. Symphony Park is read only for future,
   explicitly dated Summer Pops concerts outside its Past Concerts
   section, so a finished season is never resurrected. TD Amp
   Ballantyne's UTC JSON-LD timestamps are converted to Eastern time,
   and movie nights / other non-music events are excluded.
6. **Everything else → "unparsed".** The venue is flagged in
   `data/refresh-report.json` and its existing listings are kept untouched.
   That includes Middle C Jazz (FAQ page, no calendar), Squarespace sites
   (The Milestone), SpotOn/SpotApps sites (Birdsong Brewing), and venues
   with no events URL on file (10 of 37 — Petra's and Visulite now have
   verified URLs). Those venues need either a dedicated adapter or the
   agent-driven check the Muse app performs. The report makes the gap
   visible every run.

**Merge rule:** a found show matches an existing one on act + date +
venue; if that fails, it also matches on date + venue + headliner (the
part before " with "), because venue pages usually list supports while
the stored listing often has the headliner only. Matched shows only ever
gain missing fields (time, price, URL, genre, description) — the stored
title is never overwritten, and nothing is deleted except past shows.

Other honest limits:

- **Free Range Brewing's events page returned HTTP 404** when checked
  Dec 9, 2026 (`https://freerangebrewing.com/events`). Its listings are
  kept as-is; check whether the URL moved before relying on it.
- **Anne Springs Close Greenway / Symphony Park:** Anne Springs'
  Comporium page checked Dec 11, 2026 says the 2027 Rooted Rhythm
  lineup is coming soon, and its Greenway Canteen page still lists the
  finished 2026 Friday/Saturday season with no verified 2027 lineup
  yet, so both locations correctly yield no dated shows yet. Fresh Air
  Hour at the Canteen is likewise lineup-coming-soon. Symphony Park's
  official Summer Pops page returned HTTP 403 to the refresh script the
  same day and otherwise lists only past June 2026 concerts; the venue
  stays in the directory with no shows until future dated concerts are
  published and reachable.
- **Anti-bot protection** (Ticketmaster, some Eventbrite pages) can block
  server-side fetches with a 403 or a challenge page. The script treats
  that as a failed check, keeps the old listings, and flags it. The Muse
  app's browser-based refresh gets through more often.
- **Genre is almost never in structured data**, so the script leaves genre
  null unless a source explicitly states one — same rule as the app.
- **Descriptions** are filled from a fetched venue event page first
  (JSON-LD / og: / meta description or a scored bio paragraph), then
  Wikipedia, then MusicBrainz, with the act's-own-site bio only as a
  last-resort fill; the same pass discovers the band-website link
  (`refresh/descriptions.mjs`), always with
  the source URL and a quality gate that rejects boilerplate. Venue
  enrichment is capped at 25 fetches per run by default; backfill checks
  40 acts per full run (4 per serverless chunk), cached in
  `data/descriptions.json`.
- **A failed Actions run never deletes listings.** Only shows whose date
  is past are dropped. That also means a show that disappears from a
  venue's page stays listed until it ages out — e.g. Snug Harbor's Dec 16
  Christmas Funk Jam and Dec 23 SCENE REPORT are in the current data
  but no longer appear on the Snug homepage (checked Dec 9, 2026). The
  Muse Sync is the path that corrects or removes those: for its venues,
  Muse's data replaces the repo's wholesale, deletions included.
- **The GitHub commit is what makes the refresh stick.** The function
  filesystem is ephemeral: if `GITHUB_TOKEN`/`GITHUB_REPO` are not set,
  the refresh runs and reports, but the deployed site keeps its previous
  listings. The response includes `commitConfigured: false` in that case.

## What remains before a real launch

See the "Setup checklist" above — it supersedes this list. In short:
repo, host, domain, Muse Sync activation, icons, privacy policy page,
then store packaging.

## Costs (at launch scale)

- Domain: ~$12/year.
- Vercel or Netlify: free tier covers this traffic; the daily refresh is
  one small Actions run a day, not a function invocation.
- GitHub: free for a public or private repo. Actions minutes: unlimited
  on a public repo, 2,000/month on a private repo — a daily run of a few
  minutes uses roughly 100-200 minutes a month.
- No other recurring cost until traffic grows.
