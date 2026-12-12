/* Songporch — static build (live music tonight).
 *
 * Behavior mirrors the live app:
 * - Opens instantly from cached/bundled listings.
 * - When listings are older than `staleHours`, starts a background re-check
 *   via the configured refresh endpoint and swaps fresh listings in when
 *   they arrive. A failed background check is silent: cached listings stay.
 * - The daily scheduled refresh is the backstop; the Refresh button triggers
 *   an on-demand check when an endpoint is configured.
 * - Genre is shown only when the venue states it. Descriptions come only
 *   from a sourced description on the show record; otherwise the detail card
 *   says honestly that no description was found.
 */
(function () {
  "use strict";

  var CONFIG = window.CLM_CONFIG || {};
  var REFRESH_ENDPOINT = CONFIG.refreshEndpoint || null;
  var STALE_MS = (CONFIG.staleHours || 3) * 60 * 60 * 1000;
  var CACHE_KEY = "clm-cache-v1";
  var FAV_KEY = "clm-favorite-venues-v1";
  var CITY_KEY = "clm-city-v1";
  var CITIES = {
    charlotte: { label: "Charlotte" },
    asheville: { label: "Asheville" }
  };
  var POLL_MS = 15000;
  var POLL_MAX = 20;
  var SHARE_URL = "https://songporch.app";
  var SHARE_TAGGED_URL = SHARE_URL + "/?utm_source=songporch&utm_medium=share";
  var CALENDAR_TAGGED_URL = SHARE_URL + "/?utm_source=songporch&utm_medium=calendar";

  // Anonymous, cookieless usage stats (Umami). Guarded: if the script is
  // blocked or hasn't loaded, tracking is a silent no-op. Properties stay
  // low-cardinality — city and venue only, never act names.
  function track(name, props) {
    try {
      if (window.umami && typeof window.umami.track === "function") {
        window.umami.track(name, props || {});
      }
    } catch (e) { /* analytics must never break the app */ }
  }
  function trackAttr(eventName, city, venue) {
    return ' data-track="' + eventName + '" data-track-city="' + esc(city) +
      '" data-track-venue="' + esc(venue) + '"';
  }

  // Directions via Google Maps search (name + address): opens the native
  // maps app on phones, Google Maps on desktop.
  function directionsLinkHTML(name, address, city) {
    var query = name + (address ? ", " + address : "");
    return '<a class="directions-link" href="https://www.google.com/maps/search/?api=1&query=' +
      encodeURIComponent(query) + '" target="_blank" rel="noopener"' +
      trackAttr("directions_click", city, name) + '>Directions</a>';
  }

  // Favorite venues persist on the device, no account needed.
  function loadFavorites() {
    try {
      var raw = JSON.parse(localStorage.getItem(FAV_KEY) || "[]");
      if (Array.isArray(raw)) return raw.filter(function (n) { return typeof n === "string"; });
    } catch (e) { /* storage may be unavailable */ }
    return [];
  }

  function saveFavorites(list) {
    try { localStorage.setItem(FAV_KEY, JSON.stringify(list)); } catch (e) { /* best-effort */ }
  }

  function loadCity() {
    try {
      var c = localStorage.getItem(CITY_KEY);
      if (c && CITIES[c]) return c;
    } catch (e) { /* storage may be unavailable */ }
    return "charlotte";
  }

  var state = {
    city: loadCity(),
    shows: [],
    venues: [],
    venueByName: {},
    meta: null,
    view: "tonight",
    filter: "all",
    query: "",
    checking: false,
    pollTimer: null,
    pollToken: 0,
    favorites: loadFavorites()
  };

  var $ = function (id) { return document.getElementById(id); };
  var showsEl = $("showsList");
  var venuesEl = $("venuesList");
  var emptyEl = $("emptyState");
  var statusEl = $("statusLine");

  /* ---------- dates ---------- */

  function parseDate(s) {
    var p = s.split("-");
    return new Date(parseInt(p[0], 10), parseInt(p[1], 10) - 1, parseInt(p[2], 10));
  }

  function isoDate(d) {
    function pad(n) { return (n < 10 ? "0" : "") + n; }
    return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
  }

  function addDays(d, n) {
    var c = new Date(d.getTime());
    c.setDate(c.getDate() + n);
    return c;
  }

  // "Today" for the views. Tests can pin it with window.CLM_TODAY = "YYYY-MM-DD".
  function today() {
    if (window.CLM_TODAY) return parseDate(window.CLM_TODAY);
    var n = new Date();
    return new Date(n.getFullYear(), n.getMonth(), n.getDate());
  }

  function weekendDates(t) {
    var day = t.getDay(); // 0 Sun .. 6 Sat
    if (day === 0) return [isoDate(t)];
    if (day === 6) return [isoDate(t), isoDate(addDays(t, 1))];
    var sat = addDays(t, (6 - day + 7) % 7);
    return [isoDate(sat), isoDate(addDays(sat, 1))];
  }

  function fmtDateHeading(iso) {
    var d = parseDate(iso);
    return d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
  }

  function fmtDateLong(iso) {
    var d = parseDate(iso);
    return d.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric" });
  }

  function timeMinutes(t) {
    if (!t) return 24 * 60 + 1; // unknown times sort last
    var m = t.match(/(\d+):(\d+)\s*([AP]M)/i);
    if (!m) return 24 * 60;
    var h = parseInt(m[1], 10) % 12;
    if (/pm/i.test(m[3])) h += 12;
    return h * 60 + parseInt(m[2], 10);
  }

  /* ---------- data ---------- */

  function isFree(show) {
    // Free means the listing says so. A price with a dollar amount is
    // never free — even at venues that are usually free (The Evening
    // Muse's Eventbrite collections mix free and ticketed shows; 15 of
    // its 38 listings are paid). A missing price is "not listed", not free.
    return !!show.price && /free/i.test(show.price);
  }

  function showCity(s) { return s.city || "charlotte"; }
  function venueCity(v) { return v.city || "charlotte"; }
  function cityLabel() { return CITIES[state.city].label; }

  function venueFor(city, name) {
    return state.venueByName[city + "|" + name] || null;
  }

  function venueKind(city, name) {
    var v = venueFor(city, name);
    return v ? v.kind : null;
  }

  // Favorite keys: Charlotte venues keep their legacy plain-name keys so
  // existing on-device favorites keep working; other cities are prefixed
  // ("asheville::The Grey Eagle") so same-named venues never collide.
  function favKey(city, name) {
    return city === "charlotte" ? name : city + "::" + name;
  }

  function isFavorite(city, name) {
    return state.favorites.indexOf(favKey(city, name)) !== -1;
  }

  function toggleFavorite(city, name) {
    var key = favKey(city, name);
    var i = state.favorites.indexOf(key);
    if (i === -1) state.favorites.push(key);
    else state.favorites.splice(i, 1);
    saveFavorites(state.favorites);
    track("favorite_toggle", { city: city, venue: name, action: i === -1 ? "add" : "remove" });
  }

  // Star button for a venue: filled when favorited, outline otherwise.
  function favBtnHTML(city, name) {
    var fav = isFavorite(city, name);
    return '<button class="fav-btn' + (fav ? " is-fav" : "") + '" type="button" data-fav-venue="' + esc(name) +
      '" data-fav-city="' + esc(city) +
      '" aria-label="' + (fav ? "Remove " : "Favorite ") + esc(name) +
      '" title="' + (fav ? "Remove from favorites" : "Favorite this venue") + '">' +
      (fav ? "★" : "☆") + "</button>";
  }

  function applyData(data) {
    state.shows = data.shows || [];
    state.venues = data.venues || [];
    state.meta = data.meta || null;
    state.venueByName = {};
    state.venues.forEach(function (v) { state.venueByName[venueCity(v) + "|" + v.name] = v; });
    state.shows.sort(function (a, b) {
      if (a.date !== b.date) return a.date < b.date ? -1 : 1;
      return timeMinutes(a.time) - timeMinutes(b.time);
    });
  }

  function fetchJSON(url) {
    return fetch(url, { cache: "no-store" }).then(function (r) {
      if (!r.ok) throw new Error("HTTP " + r.status + " for " + url);
      return r.json();
    });
  }

  function loadData() {
    // 1) Paint instantly from the local cache when we have one.
    try {
      var cached = JSON.parse(localStorage.getItem(CACHE_KEY) || "null");
      if (cached && cached.shows && cached.venues) {
        applyData(cached);
        render();
        updateStatus();
      }
    } catch (e) { /* cache is best-effort */ }

    // 2) Then fetch the bundled data files and re-render if they differ.
    return Promise.all([
      fetchJSON("data/shows.json"),
      fetchJSON("data/venues.json"),
      fetchJSON("data/meta.json").catch(function () { return null; })
    ]).then(function (parts) {
      var data = { shows: parts[0], venues: parts[1], meta: parts[2] };
      applyData(data);
      try {
        localStorage.setItem(CACHE_KEY, JSON.stringify({
          shows: data.shows, venues: data.venues, meta: data.meta,
          savedAt: new Date().toISOString()
        }));
      } catch (e) { /* storage may be unavailable */ }
      render();
      updateStatus();
      return data;
    }).catch(function (err) {
      if (!state.shows.length) {
        showsEl.innerHTML = "";
        emptyEl.hidden = false;
        emptyEl.textContent = "Couldn't load listings. Check your connection and try again.";
        statusEl.textContent = "Listings unavailable.";
      }
      throw err;
    });
  }

  /* ---------- filtering & rendering ---------- */

  function visibleShows() {
    var t = today();
    var tIso = isoDate(t);
    var dates = null;
    if (state.view === "tonight") dates = [tIso];
    else if (state.view === "tomorrow") dates = [isoDate(addDays(t, 1))];
    else if (state.view === "weekend") dates = weekendDates(t);
    // "all": every upcoming date (date >= today)

    var q = state.query.trim().toLowerCase();
    return state.shows.filter(function (s) {
      if (showCity(s) !== state.city) return false;
      if (s.date < tIso) return false;
      if (dates && dates.indexOf(s.date) === -1) return false;
      if (state.filter === "brewery" && venueKind(showCity(s), s.venue) !== "brewery") return false;
      if (state.filter === "venue" && venueKind(showCity(s), s.venue) !== "venue") return false;
      if (state.filter === "free" && !isFree(s)) return false;
      if (state.filter === "favorites" && !isFavorite(showCity(s), s.venue)) return false;
      if (q && s.act.toLowerCase().indexOf(q) === -1 &&
          s.venue.toLowerCase().indexOf(q) === -1) return false;
      return true;
    });
  }

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  function showRowHTML(s, idx) {
    var genre = s.genre ? '<span class="genre-chip">' + esc(s.genre) + "</span>" : "";
    var meta = esc(s.venue) + '<span class="sep">·</span>' +
      (s.time ? esc(s.time) : "Time not listed") +
      '<span class="sep">·</span>' + (s.price ? esc(s.price) : "Price not listed");
    return '<div class="show-row">' +
      '<button class="act-btn" type="button" data-show-idx="' + idx + '">' + esc(s.act) + "</button>" +
      favBtnHTML(showCity(s), s.venue) +
      genre +
      '<p class="show-meta">' + meta + "</p>" +
      "</div>";
  }

  function renderShows() {
    var list = visibleShows();
    // Favorites first within each date, then by time.
    list.sort(function (a, b) {
      if (a.date !== b.date) return a.date < b.date ? -1 : 1;
      var fa = isFavorite(showCity(a), a.venue) ? 0 : 1;
      var fb = isFavorite(showCity(b), b.venue) ? 0 : 1;
      if (fa !== fb) return fa - fb;
      return timeMinutes(a.time) - timeMinutes(b.time);
    });
    var html = "";
    var currentDate = null;
    list.forEach(function (s) {
      if (s.date !== currentDate) {
        currentDate = s.date;
        html += '<h2 class="date-heading">' + esc(fmtDateHeading(s.date)) + "</h2>";
      }
      html += showRowHTML(s, state.shows.indexOf(s));
    });
    showsEl.innerHTML = html;
    emptyEl.hidden = list.length > 0;
    if (!list.length) emptyEl.textContent = "No shows match. Try a different search or filter.";
  }

  function visibleVenues() {
    var q = state.query.trim().toLowerCase();
    return state.venues.filter(function (v) {
      if (venueCity(v) !== state.city) return false;
      if (state.filter === "brewery" && v.kind !== "brewery") return false;
      if (state.filter === "venue" && v.kind !== "venue") return false;
      if (state.filter === "favorites" && !isFavorite(venueCity(v), v.name)) return false;
      if (q && v.name.toLowerCase().indexOf(q) === -1 &&
          (v.address || "").toLowerCase().indexOf(q) === -1 &&
          (v.note || "").toLowerCase().indexOf(q) === -1) return false;
      return true;
    });
  }

  function renderVenues() {
    var list = visibleVenues();
    // Favorite venues first, otherwise keep the directory order.
    list.sort(function (a, b) {
      return (isFavorite(venueCity(a), a.name) ? 0 : 1) - (isFavorite(venueCity(b), b.name) ? 0 : 1);
    });
    var html = list.map(function (v) {
      var badge = v.kind === "brewery" ? "Brewery" : "Venue";
      var venuePageUrl = v.events_url || v.venue_url;
      var link = '<p class="venue-links">' + (venuePageUrl
        ? '<a href="' + esc(venuePageUrl) + '" target="_blank" rel="noopener"' + trackAttr("venue_click", venueCity(v), v.name) + '>Venue events page</a> · '
        : 'No events page on file. · ') +
        directionsLinkHTML(v.name, v.address, venueCity(v)) + '</p>';
      return '<article class="venue-card">' +
        "<h3>" + favBtnHTML(venueCity(v), v.name) + esc(v.name) + '<span class="kind-badge">' + badge + "</span></h3>" +
        '<p class="venue-addr">' + esc(v.address || "") + "</p>" +
        '<p class="venue-note">' + esc(v.note || "") + "</p>" +
        "<p class=\"venue-note\"><strong>" + (v.showCount || 0) + "</strong> show" +
        ((v.showCount || 0) === 1 ? "" : "s") + " listed</p>" +
        link +
        "</article>";
    }).join("");
    venuesEl.innerHTML = html;
    emptyEl.hidden = list.length > 0;
    if (!list.length) emptyEl.textContent = "No venues match. Try a different search or filter.";
  }

  function render() {
    var venuesView = state.view === "venues";
    $("showsSection").hidden = venuesView;
    $("venuesSection").hidden = !venuesView;
    if (venuesView) renderVenues(); else renderShows();
  }

  /* ---------- status line ---------- */

  function fmtChecked(ts) {
    try {
      return new Intl.DateTimeFormat("en-US", {
        timeZone: "America/New_York",
        month: "short", day: "numeric", year: "numeric",
        hour: "numeric", minute: "2-digit"
      }).format(new Date(ts));
    } catch (e) {
      return new Date(ts).toLocaleString();
    }
  }

  function updateStatus(note) {
    if (note) { statusEl.textContent = note; return; }
    if (state.meta && state.meta.lastRefreshedAt) {
      statusEl.textContent = "Listings last checked " + fmtChecked(state.meta.lastRefreshedAt) + " ET";
    } else {
      statusEl.textContent = "Listings checked daily from the venues' own pages.";
    }
  }


  /* ---------- sharing ---------- */

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text);
    }
    return new Promise(function (resolve, reject) {
      var ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      try {
        if (document.execCommand("copy")) resolve();
        else reject(new Error("copy failed"));
      } catch (e) { reject(e); }
      document.body.removeChild(ta);
    });
  }

  function flashButton(btn, label) {
    if (!btn) return;
    var original = btn.textContent;
    btn.textContent = label;
    setTimeout(function () { btn.textContent = original; }, 2000);
  }

  // Web Share API where available (most phones), copy-to-clipboard
  // fallback everywhere else. A cancelled share sheet is not an error.
  function shareContent(content, btn) {
    track("share_click", content.trackProps || { city: state.city });
    var payload = { title: content.title, text: content.text, url: SHARE_TAGGED_URL };
    if (navigator.share && (!navigator.canShare || navigator.canShare(payload))) {
      return navigator.share(payload).catch(function (err) {
        if (err && err.name === "AbortError") return;
        return copyText(content.text + "\n" + SHARE_TAGGED_URL).then(function () {
          flashButton(btn, "Copied!");
          updateStatus("Share text copied — paste it anywhere.");
        });
      });
    }
    return copyText(content.text + "\n" + SHARE_TAGGED_URL).then(function () {
      flashButton(btn, "Copied!");
      updateStatus("Share text copied — paste it anywhere.");
    }).catch(function () {
      updateStatus("Couldn't copy. The link is " + SHARE_TAGGED_URL);
    });
  }

  function appShareContent() {
    var when = state.view === "weekend" ? "this weekend"
      : state.view === "tomorrow" ? "tomorrow"
      : state.view === "tonight" ? "tonight" : "coming up";
    return {
      title: "Songporch — Live Music Tonight in " + cityLabel(),
      text: "Songporch: live music in " + cityLabel() + " " + when + " — every venue and brewery in one list:",
      trackProps: { city: state.city }
    };
  }

  function showShareContent(show) {
    return {
      title: show.act + " — Songporch",
      text: show.act + " at " + show.venue + ", " + fmtDateLong(show.date) +
        (show.time ? " at " + show.time : "") + ". Found via Songporch:",
      trackProps: { city: showCity(show), venue: show.venue }
    };
  }


  /* ---------- add to calendar ---------- */

  // Calendar export is generated entirely in the browser: a Google
  // Calendar template link, and a downloadable .ics for Apple/Outlook.
  // Listings rarely state an end time, so timed events get a default
  // two-hour block and the description says so rather than claiming an
  // exact end. No listed start time means an all-day event that date.
  var CAL_TZ = "America/New_York";

  function calPad(n) { return (n < 10 ? "0" : "") + n; }

  function calCompactDate(iso) { return iso.replace(/-/g, ""); }

  function calNextDate(iso) { return isoDate(addDays(parseDate(iso), 1)); }

  // Strict "h:mm AM/PM" parse; null when the listing has no usable time.
  function calStartMinutes(t) {
    if (!t) return null;
    var m = String(t).match(/(\d{1,2}):(\d{2})\s*([AP]M)/i);
    if (!m) return null;
    var h = parseInt(m[1], 10) % 12;
    if (/pm/i.test(m[3])) h += 12;
    return h * 60 + parseInt(m[2], 10);
  }

  // Wall-clock stamp "YYYYMMDDTHHMMSS" for a date plus minutes into the
  // day; minutes may roll past midnight into the next date.
  function calStamp(iso, minutes) {
    var p = iso.split("-");
    var d = new Date(Date.UTC(parseInt(p[0], 10), parseInt(p[1], 10) - 1,
      parseInt(p[2], 10), 0, minutes, 0));
    return d.getUTCFullYear() + calPad(d.getUTCMonth() + 1) + calPad(d.getUTCDate()) +
      "T" + calPad(d.getUTCHours()) + calPad(d.getUTCMinutes()) + "00";
  }

  function calendarEvent(show) {
    var v = venueFor(showCity(show), show.venue) || {};
    var venuePageUrl = v.events_url || v.venue_url || show.url || null;
    var startMin = calStartMinutes(show.time);
    var lines = [];
    if (show.genre) lines.push("Genre: " + show.genre);
    lines.push("Price: " + (show.price || "Not listed"));
    if (startMin === null) {
      lines.push("Start time not listed — check the venue page before heading out.");
    } else {
      lines.push("End time not listed; this calendar block defaults to 2 hours.");
    }
    if (show.url) lines.push("Tickets/details: " + show.url);
    else if (venuePageUrl) lines.push("Venue page: " + venuePageUrl);
    var cityName = (CITIES[showCity(show)] || {}).label || "Charlotte";
    lines.push("Found via Songporch \u2014 live music tonight in " + cityName + ": " + CALENDAR_TAGGED_URL);
    var ev = {
      title: show.act + " at " + show.venue,
      location: show.venue + (v.address ? ", " + v.address : ""),
      details: lines.join("\n"),
      url: show.url || venuePageUrl || CALENDAR_TAGGED_URL,
      allDay: startMin === null
    };
    if (ev.allDay) {
      ev.start = calCompactDate(show.date);
      ev.end = calCompactDate(calNextDate(show.date));
    } else {
      ev.start = calStamp(show.date, startMin);
      ev.end = calStamp(show.date, startMin + 120);
    }
    return ev;
  }

  function googleCalendarUrl(show) {
    var ev = calendarEvent(show);
    return "https://calendar.google.com/calendar/render?action=TEMPLATE" +
      "&text=" + encodeURIComponent(ev.title) +
      "&dates=" + ev.start + "/" + ev.end +
      "&ctz=" + encodeURIComponent(CAL_TZ) +
      "&details=" + encodeURIComponent(ev.details) +
      "&location=" + encodeURIComponent(ev.location);
  }

  function icsEscape(text) {
    return String(text).replace(/\\/g, "\\\\").replace(/;/g, "\\;")
      .replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
  }

  // RFC 5545 line folding: no physical line over 75 octets, continuation
  // lines start with a single space.
  function icsFold(line) {
    var enc = new TextEncoder();
    if (enc.encode(line).length <= 75) return line;
    var out = [], cur = "", curBytes = 0, limit = 75;
    for (var i = 0; i < line.length; i++) {
      var ch = line[i], n = enc.encode(ch).length;
      if (curBytes + n > limit) {
        out.push(cur);
        cur = " " + ch;
        curBytes = 1 + n;
        limit = 75;
      } else {
        cur += ch;
        curBytes += n;
      }
    }
    out.push(cur);
    return out.join("\r\n");
  }

  function icsContent(show) {
    var ev = calendarEvent(show);
    var now = new Date();
    var dtstamp = now.getUTCFullYear() + calPad(now.getUTCMonth() + 1) +
      calPad(now.getUTCDate()) + "T" + calPad(now.getUTCHours()) +
      calPad(now.getUTCMinutes()) + calPad(now.getUTCSeconds()) + "Z";
    var uid = (show.act + "-" + show.venue + "-" + show.date + "-" +
      (show.time || "allday")).toLowerCase().replace(/[^a-z0-9]+/g, "-") +
      "@songporch.app";
    var lines = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//Songporch//Live Music Tonight//EN",
      "CALSCALE:GREGORIAN",
      "METHOD:PUBLISH"
    ];
    if (!ev.allDay) {
      lines.push(
        "BEGIN:VTIMEZONE",
        "TZID:" + CAL_TZ,
        "BEGIN:DAYLIGHT",
        "TZOFFSETFROM:-0500",
        "TZOFFSETTO:-0400",
        "TZNAME:EDT",
        "DTSTART:19700308T020000",
        "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU",
        "END:DAYLIGHT",
        "BEGIN:STANDARD",
        "TZOFFSETFROM:-0400",
        "TZOFFSETTO:-0500",
        "TZNAME:EST",
        "DTSTART:19701101T020000",
        "RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU",
        "END:STANDARD",
        "END:VTIMEZONE"
      );
    }
    lines.push("BEGIN:VEVENT", "UID:" + uid, "DTSTAMP:" + dtstamp);
    if (ev.allDay) {
      lines.push("DTSTART;VALUE=DATE:" + ev.start, "DTEND;VALUE=DATE:" + ev.end);
    } else {
      lines.push("DTSTART;TZID=" + CAL_TZ + ":" + ev.start,
        "DTEND;TZID=" + CAL_TZ + ":" + ev.end);
    }
    lines.push(
      "SUMMARY:" + icsEscape(ev.title),
      "LOCATION:" + icsEscape(ev.location),
      "DESCRIPTION:" + icsEscape(ev.details),
      "URL:" + ev.url,
      "END:VEVENT",
      "END:VCALENDAR"
    );
    return lines.map(icsFold).join("\r\n") + "\r\n";
  }

  function downloadIcs(show) {
    var blob = new Blob([icsContent(show)], { type: "text/calendar;charset=utf-8" });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url;
    a.download = (show.act + " at " + show.venue).toLowerCase()
      .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") + ".ics";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  /* ---------- detail card ---------- */

  function openDetail(show) {
    var v = venueFor(showCity(show), show.venue) || {};
    // Every card links out to the venue: its events page when we have one,
    // otherwise the venue's own page (homepage/Facebook noticeboard), and
    // finally the show's own listing URL.
    var venuePageUrl = v.events_url || v.venue_url || show.url || null;
    var body = "<h2 id=\"modalTitle\">" + esc(show.act) + "</h2>";
    body += '<p class="detail-when">' + esc(fmtDateLong(show.date)) +
      (show.time ? " · " + esc(show.time) : " · Time not listed") + "</p>";
    body += "<p>" + favBtnHTML(showCity(show), show.venue) + "<strong>" + esc(show.venue) + "</strong>" +
      (v.address ? "<br>" + esc(v.address) : "") +
      "<br>" + directionsLinkHTML(show.venue, v.address, showCity(show)) + "</p>";
    if (show.genre) body += "<p>Genre: <strong>" + esc(show.genre) + "</strong></p>";
    body += "<p>Price: <strong>" + (show.price ? esc(show.price) : "Not listed") + "</strong></p>";
    if (show.description) {
      body += '<p class="detail-desc">' + esc(show.description) + "</p>";
      if (show.descriptionSourceUrl) {
        body += '<p class="detail-source">Description source: <a href="' + esc(show.descriptionSourceUrl) +
          '" target="_blank" rel="noopener">' + esc(show.descriptionSourceUrl) + "</a></p>";
      }
    } else if (venuePageUrl) {
      body += '<p class="detail-desc missing">No description found for this act yet — the listing didn\u2019t include one, and no reliable bio turned up. <a href="' +
        esc(venuePageUrl) + '" target="_blank" rel="noopener"' + trackAttr("venue_click", showCity(show), show.venue) + '>Check the venue\u2019s page for details</a>.</p>';
    } else {
      body += '<p class="detail-desc missing">No description found for this act yet — the listing didn\u2019t include one, and no reliable bio turned up.</p>';
    }
    // The ticket link is the main call to action, with the venue's page
    // always alongside it. When the listing has no ticket URL (free shows,
    // unnamed series nights), the venue's page is the button instead.
    var links = "";
    if (show.url && show.url !== venuePageUrl) {
      links += '<a class="detail-cta" href="' + esc(show.url) + '" target="_blank" rel="noopener"' + trackAttr("ticket_click", showCity(show), show.venue) + '>Get tickets</a>';
      if (venuePageUrl) links += '<a href="' + esc(venuePageUrl) + '" target="_blank" rel="noopener"' + trackAttr("venue_click", showCity(show), show.venue) + '>Venue events page</a>';
    } else if (venuePageUrl) {
      links += '<a class="detail-cta" href="' + esc(venuePageUrl) + '" target="_blank" rel="noopener"' + trackAttr("venue_click", showCity(show), show.venue) + '>Venue events page</a>';
    }
    // The band's own page, when a reliable official link is on file
    // (discovered via the venue page / Wikipedia / MusicBrainz — never
    // a guessed domain). Label names the destination honestly.
    if (show.actUrl && show.actUrl !== venuePageUrl) {
      var actLabel = "Band\u2019s website";
      if (/bandcamp\.com/i.test(show.actUrl)) actLabel = "Band on Bandcamp";
      else if (/facebook\.com/i.test(show.actUrl)) actLabel = "Band on Facebook";
      else if (/instagram\.com/i.test(show.actUrl)) actLabel = "Band on Instagram";
      else if (/youtube\.com/i.test(show.actUrl)) actLabel = "Band on YouTube";
      links += '<a href="' + esc(show.actUrl) + '" target="_blank" rel="noopener"' + trackAttr("band_click", showCity(show), show.venue) + '>' + actLabel + '</a>';
    }
    links += '<button class="share-btn" type="button" data-share-show-idx="' +
      state.shows.indexOf(show) + '"><svg class="btn-icon" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v13"/><path d="m7 8 5-5 5 5"/><path d="M5 15v4a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-4"/></svg> Share this show</button>';
    body += '<p class="detail-links">' + links + "</p>";
    body += '<p class="detail-calendar">Add to calendar: <a class="google-cal-btn" data-cal-show-idx="' +
      state.shows.indexOf(show) + '" href="' +
      esc(googleCalendarUrl(show)) + '" target="_blank" rel="noopener">Google Calendar</a>' +
      ' · <button class="ics-btn" type="button" data-ics-show-idx="' +
      state.shows.indexOf(show) + '">Apple / Outlook (.ics)</button></p>';
    var reportSubject = "Songporch listing: " + show.act + " at " + show.venue + " " + show.date;
    var reportBody = "Hi Songporch,\n\nAbout this listing (" + show.act + " at " + show.venue + ", " +
      fmtDateLong(show.date) + (show.time ? " at " + show.time : "") + "):\n\n" +
      "[What's wrong or missing? Wrong time/date, cancelled, missing description or band link…]\n";
    body += '<p class="detail-report"><a href="mailto:hello@songporch.app?subject=' +
      encodeURIComponent(reportSubject) + "&body=" + encodeURIComponent(reportBody) +
      '">Report this listing</a></p>';
    $("modalBody").innerHTML = body;
    $("modalOverlay").hidden = false;
    $("modalClose").focus();
  }

  function closeDetail() {
    $("modalOverlay").hidden = true;
    $("modalBody").innerHTML = "";
  }

  /* ---------- background refresh ---------- */

  function isStale() {
    if (!state.meta || !state.meta.lastRefreshedAt) return true;
    return Date.now() - Date.parse(state.meta.lastRefreshedAt) > STALE_MS;
  }

  // Polls data/meta.json for a newer lastRefreshedAt. The poll token lets a
  // fast-failing trigger cancel polling early; a slow trigger keeps polling
  // while the refresh runs server-side.
  function pollForFresh(baselineTs, triesLeft, token) {
    if (token !== state.pollToken || triesLeft <= 0) {
      if (token === state.pollToken) {
        state.checking = false;
        $("refreshBtn").disabled = false;
        updateStatus();
      }
      return;
    }
    state.pollTimer = setTimeout(function () {
      fetchJSON("data/meta.json?t=" + Date.now()).then(function (meta) {
        if (token !== state.pollToken) return;
        if (meta && meta.lastRefreshedAt && meta.lastRefreshedAt !== baselineTs) {
          state.checking = false;
          $("refreshBtn").disabled = false;
          loadData().then(function () {
            updateStatus("Fresh listings just came in.");
          });
        } else {
          pollForFresh(baselineTs, triesLeft - 1, token);
        }
      }).catch(function () {
        // Silent: a failed background check leaves cached listings in place.
        if (token !== state.pollToken) return;
        state.checking = false;
        $("refreshBtn").disabled = false;
        updateStatus();
      });
    }, POLL_MS);
  }

  function cancelPoll() {
    state.pollToken++;
    if (state.pollTimer) { clearTimeout(state.pollTimer); state.pollTimer = null; }
    state.checking = false;
    $("refreshBtn").disabled = false;
    updateStatus();
  }

  function triggerRefresh(manual) {
    if (state.checking) return;
    if (!REFRESH_ENDPOINT) {
      // Plain static hosting: no endpoint to call. Just re-read the data
      // files and report freshness.
      loadData().then(function () {
        updateStatus((state.meta && state.meta.lastRefreshedAt)
          ? "Listings last checked " + fmtChecked(state.meta.lastRefreshedAt) + " ET. Automatic checks run daily."
          : "Listings checked daily from the venues' own pages.");
      });
      return;
    }
    state.checking = true;
    $("refreshBtn").disabled = true;
    updateStatus("Checking for fresher listings…");
    var baseline = state.meta && state.meta.lastRefreshedAt;
    var token = ++state.pollToken;
    // Fire the trigger without awaiting it: the refresh may take a while
    // server-side. If the endpoint answers with an error right away, stop
    // polling; otherwise poll for the fresh timestamp.
    fetch(REFRESH_ENDPOINT + "?trigger=" + (manual ? "manual" : "auto"), { method: "GET" })
      .then(function (r) { if (!r.ok) cancelPoll(); })
      .catch(function () { cancelPoll(); });
    pollForFresh(baseline, POLL_MAX, token);
  }

  function maybeBackgroundRefresh() {
    if (isStale()) triggerRefresh(false);
  }

  /* ---------- wiring ---------- */

  document.querySelectorAll(".view-tab").forEach(function (btn) {
    btn.addEventListener("click", function () {
      document.querySelectorAll(".view-tab").forEach(function (b) { b.classList.remove("is-active"); });
      btn.classList.add("is-active");
      state.view = btn.getAttribute("data-view");
      render();
    });
  });

  document.querySelectorAll(".filter-chip").forEach(function (btn) {
    btn.addEventListener("click", function () {
      document.querySelectorAll(".filter-chip").forEach(function (b) { b.classList.remove("is-active"); });
      btn.classList.add("is-active");
      state.filter = btn.getAttribute("data-filter");
      render();
    });
  });

  $("searchInput").addEventListener("input", function (e) {
    state.query = e.target.value;
    render();
  });

  showsEl.addEventListener("click", function (e) {
    var fav = e.target.closest ? e.target.closest(".fav-btn") : null;
    if (fav) {
      toggleFavorite(fav.getAttribute("data-fav-city") || state.city, fav.getAttribute("data-fav-venue"));
      render();
      return;
    }
    var btn = e.target.closest ? e.target.closest(".act-btn") : null;
    if (!btn) return;
    var show = state.shows[parseInt(btn.getAttribute("data-show-idx"), 10)];
    if (show) openDetail(show);
  });

  venuesEl.addEventListener("click", function (e) {
    var fav = e.target.closest ? e.target.closest(".fav-btn") : null;
    if (!fav) return;
    toggleFavorite(fav.getAttribute("data-fav-city") || state.city, fav.getAttribute("data-fav-venue"));
    render();
  });

  $("modalBody").addEventListener("click", function (e) {
    var gcal = e.target.closest ? e.target.closest(".google-cal-btn") : null;
    if (gcal) {
      var gShow = state.shows[parseInt(gcal.getAttribute("data-cal-show-idx"), 10)];
      if (gShow) track("calendar_add", { type: "google", city: showCity(gShow), venue: gShow.venue });
      return; // let the link open normally
    }
    var ics = e.target.closest ? e.target.closest(".ics-btn") : null;
    if (ics) {
      var icsShow = state.shows[parseInt(ics.getAttribute("data-ics-show-idx"), 10)];
      if (icsShow) {
        track("calendar_add", { type: "ics", city: showCity(icsShow), venue: icsShow.venue });
        downloadIcs(icsShow);
      }
      return;
    }
    var share = e.target.closest ? e.target.closest(".share-btn") : null;
    if (share) {
      var show = state.shows[parseInt(share.getAttribute("data-share-show-idx"), 10)];
      if (show) shareContent(showShareContent(show), share);
      return;
    }
    var fav = e.target.closest ? e.target.closest(".fav-btn") : null;
    if (!fav) return;
    var name = fav.getAttribute("data-fav-venue");
    var favCity = fav.getAttribute("data-fav-city") || state.city;
    toggleFavorite(favCity, name);
    var isFav = isFavorite(favCity, name);
    fav.classList.toggle("is-fav", isFav);
    fav.textContent = isFav ? "★" : "☆";
    fav.setAttribute("aria-label", (isFav ? "Remove " : "Favorite ") + name);
    render();
  });

  $("modalClose").addEventListener("click", closeDetail);
  $("modalOverlay").addEventListener("click", function (e) {
    if (e.target === $("modalOverlay")) closeDetail();
  });
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && !$("modalOverlay").hidden) closeDetail();
  });

  // Outbound ticket/venue/band clicks (detail card + venue directory).
  document.addEventListener("click", function (e) {
    var el = e.target.closest ? e.target.closest("[data-track]") : null;
    if (!el) return;
    track(el.getAttribute("data-track"), {
      city: el.getAttribute("data-track-city") || state.city,
      venue: el.getAttribute("data-track-venue") || ""
    });
  });

  $("refreshBtn").addEventListener("click", function () { triggerRefresh(true); });
  $("shareBtn").addEventListener("click", function (e) {
    shareContent(appShareContent(), e.currentTarget);
  });

  /* ---------- city picker ---------- */

  function applyCityChrome() {
    document.title = "Songporch — Live Music Tonight in " + cityLabel();
    var tag = document.querySelector(".tagline");
    if (tag) {
      tag.textContent = "Live music tonight in " + cityLabel() +
        " — every venue & brewery, pulled from the venues' own pages.";
    }
    var meta = document.querySelector('meta[name="description"]');
    if (meta) {
      meta.setAttribute("content", "Songporch — live music tonight in " + cityLabel() +
        ". Every venue and brewery in one list, pulled from the venues' own pages and updated daily. Charlotte and Asheville.");
    }
    var sel = $("citySelect");
    if (sel) sel.value = state.city;
  }

  var citySelectEl = $("citySelect");
  if (citySelectEl) {
    citySelectEl.addEventListener("change", function (e) {
      if (!CITIES[e.target.value]) return;
      state.city = e.target.value;
      try { localStorage.setItem(CITY_KEY, state.city); } catch (err) { /* best-effort */ }
      track("city_switch", { city: state.city });
      applyCityChrome();
      render();
    });
  }
  applyCityChrome();

  // Boot: paint instantly, then check staleness in the background.
  loadData().then(maybeBackgroundRefresh).catch(function () { /* loadData already reported */ });

  // Test hooks (also used by the render verification).
  window.CLM_APP = {
    state: state,
    render: render,
    openDetail: openDetail,
    visibleShows: visibleShows,
    visibleVenues: visibleVenues,
    isFavorite: isFavorite,
    toggleFavorite: toggleFavorite,
    shareContent: shareContent,
    appShareContent: appShareContent,
    showShareContent: showShareContent,
    calendarEvent: calendarEvent,
    googleCalendarUrl: googleCalendarUrl,
    icsContent: icsContent,
    SHARE_URL: SHARE_URL,
    setCity: function (c) {
      if (!CITIES[c]) return;
      state.city = c;
      try { localStorage.setItem(CITY_KEY, c); } catch (e) { /* best-effort */ }
      applyCityChrome();
      render();
    }
  };
})();
