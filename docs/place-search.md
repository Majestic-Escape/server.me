# Place-aware stay search

## Why
Until 2026-09 `GET /properties/search-properties?location=` was an unanchored
case-insensitive substring regex over `address.city|district|state`. The data
it matched is typed by hosts (after Google Places pre-fills it) and is messy:
of the 19 active listings in production, three had `city: "Goa"` (the village
was only in `district`), one had a taluka (`Bardez`) as its city, districts
held neighbourhoods and junk (`North`, `Beach`, `Kutch `), and names differ
from how people search (`Panaji` vs "Panjim", `Madgaon` vs "Margao",
`Vasco` / `Vasco Da Gama`). "panjim" found nothing, "goa" found listings by
substring, "pan" matched Pandeypur, typos found nothing and an empty place
gave an empty page. Coordinates, on the other hand, come from Google Places
in the host wizard and were present on every active listing.

## How it works
1. **Gazetteer** — `data/places/places.json`, built at dev time by
   `scripts/build-places.js` from GeoNames India + `data/places/overrides.json`
   (see `data/places/README.md`): 36 states/UTs, 763 districts, the 12 Goa
   talukas, every Goa settlement/beach/island, Indian towns of 5k+, curated
   popular destinations. Stable ids: `st:<slug>` (states), `gn:<geonameid>`.
   Loaded with a static `require` (bundled by Vercel), indexed lazily
   (~30 ms once per instance), never touches the database.
2. **Listing classification** (`services/placeSearch.classify`) — every active
   listing gets `{ state, district, taluka, localities }`:
   - `state` from the dropdown text; `city` / `district` text that names a
     gazetteer place in that state wins (host-declared, strict);
   - a real-looking city name the gazetteer lacks becomes a **live place**
     `l:<state>:<slug>` (findable the moment the listing is active — no
     release needed for a new village);
   - otherwise (text says only "Goa", a taluka, junk) the listing belongs to
     its nearest settlement within 5 km and every settlement within 1.5 km;
   - a name that is both a taluka/district and a small village ("Bardez") is
     read as the area; unpopulated GeoNames points that only repeat their
     area name are dropped at build time;
   - wards: an unknown letters-only area name ("Bouta Waddo") that another
     listing in the same state pairs with a real village ("Assagao") links
     to that village too (numbered names like "Sector 2" never link);
   - district / taluka come from the text or from the nearest settlement;
   - big towns (50k+) also claim listings inside their radius
     (≈ 1.5 + 1.2·√(pop/10k) km, +0.35 km privacy tolerance) **in the same
     taluka/district** — Caranzalem is in Panaji, Porvorim across the river
     is not.
   - a town / village / beach the **title names** ("Luxury 1BHK | 5 mins to
     Baga & Anjuna", "Near Anjuna Beach") also holds the listing when its
     public point is within 10 km of it: the host advertises it there, and
     "Anjuna" used to answer "No stays in Anjuna yet" above exactly those
     stays. Titles are read masked (contact details hidden); states and
     districts never come from a title; stay-type and "any stay" words are
     never read as a place.
   Classifications are memoised per (id, address, title) in-process.
3. **Query resolution** (`utils/places.resolveQuery`), precedence
   `placeId` (a chosen suggestion, authoritative) > `lat,lng` (near me) >
   `location` text:
   - exact name/alias ("panjim", "Vasco", "Madgaon", "Bombay", "Coorg"),
     space-insensitive ("vascodagama"), diacritics folded;
   - generic words stripped ("candolim beach", "near baga", "Goa, India");
   - a 6-digit PIN code ("403001", "403 001") matches the listings with that PIN;
   - parent-qualified ("Colva, Goa", "panaji north goa");
   - ties: state > own-name over alias-only > 100k+ city > district/taluka >
     smaller locality > has stays > stays within 50 km > curated > population;
     namesakes elsewhere are returned as `alternatives`;
   - typos (≤ 1 edit for 4–7 chars, ≤ 2 from 8) auto-correct only when one
     candidate clearly wins (unique, or prominent, or the only one with/near
     stays, or 10× the population); otherwise `suggestions`, no guess;
   - anything else → the legacy literal substring match (text mode).
4. **Results** (`services/placeSearch.plan`) — one list, then pages:
   - `place`: exactly the listings in the place that pass every filter,
     newest first (`createdAt` desc, `_id` desc — the old order); then the
     ones only their title places there, nearest first, each with
     `distanceKm` (the card shows "2.6 km away");
   - `nearby`: **only when that whole filtered set is empty** (never because
     a later page is empty), the listings passing every filter — dates,
     guests, price, type, amenities… — nearest first within 250 km, with
     `reason`: `no_inventory` (no stays there at all), `filters` (stays there,
     none match the filters), `dates` (none free on those nights);
   - `near`: near me, nearest first within 250 km;
   - `text` / `all`: the legacy behaviour.
   Distances (`distanceKm`, numeric, 0.1 km) and the nearby order are
   measured from each listing's **public approximate point**
   (`approximateLocation`), so search reveals nothing the stay page doesn't.

## Names and keywords (a guest remembers the stay, not the place)
Order in which typed text is read (`services/placeSearch.resolveScope`):
1. an exact place ("panjim", "North Goa", "Colva, Goa");
2. a property type and a place ("tent in dharamshala", "north goa villas",
   "villas") — the type filters like the type chip (`utils/propertyTypes.js`:
   villa/villas, hotel/resort, apartment/flat, guest house, farm stay,
   camp/glamping → tent, …), and the nearby fallback keeps it;
3. a stay by its name or words ("Dev Bhoomi Retreat", "dev bhoo",
   "devbhoomi", "classic tent", "pool villa goa", "luxury 4bhk"): every
   word must match the listing's title, type, location names or amenities
   (prefix; one typo allowed in title words of 5+ letters); ranked phrase in
   title > all words in title > mixed, then newest. "1 BHK" / "1-bhk" /
   "1bhk" / "1 bedroom" are one word, "pvt" is "private". A type no stay is
   listed as ("cottage", "cottages in goa") is searched as a word instead.
   Words that only mean "any stay" ("homestay", "stays", "places to stay")
   are dropped: alone they list every stay, around a place they are the
   place ("homestay in goa"). A misspelt place that holds every stay the
   words found is read as the place ("anjna", "assagaon");
4. a typo in a place ("panjm", "villa in morjm");
5. a known place among words nothing else matched ("luxury villa anjuna",
   "rann of kutch") — only one with stays in or within 50 km of it, and
   never over a legacy text match — returned `corrected` so the page says
   "Showing results for Anjuna";
6. only everyday words nothing matched ("best villa", "romantic getaway",
   "budget") — stays of the named type instead of an empty page;
7. the legacy literal match / PIN code, with "did you mean".

**Hindi (Devanagari)** — `utils/indicText.js` maps the destinations, stay
types and connecting words people actually type ("गोवा में विला" → "goa in
villa", "अंजुना के पास", "उत्तर गोवा", "नई दिल्ली", "मनाली") to Latin before
the text is read, so places, types, keywords and typo tolerance work
unchanged. Spelling variants are folded (ी/ि, ू/ु, chandrabindu/anusvara,
nukta). Mixed text ("goa में villa") works; an unknown Devanagari word is
dropped when something else maps; text with no match is left as typed (an
honest empty result). No external service; text without Devanagari is
untouched. The page still echoes what was typed. Other scripts are not read.

**Everyday words** ("best", "cheap", "family", "pool", "view"…, the set
`NOT_FUZZY` in `utils/places.js`) are never typo-corrected into a place —
"best" is one letter from "West" — though an exact place name still wins.
Titles are searched in their public, contact-masked form and tokens with 3+
digits are never search keys, so a phone number (or part of one) hidden in a
title cannot be found by searching for it.

`GET /places/stays?q=` — up to 5 stays whose NAME matches what is being
typed (title required to match; a place alone is the destination list's
job), titles exactly as the card shows them. Edge-cached per query; nothing
under 3 letters touches the database; ≤ 2 small reads per cache miss. The
site asks after a 250 ms pause, so typing a name costs a few requests, not
one per keystroke.

## API contract (additive)
`GET /properties/search-properties` — new optional params `placeId`, `lat`,
`lng`; response `{ data, pagination, search }` where
`search = { mode, query, place:{id,name,type,label}|null, propertyType, corrected,
alternatives[], reason|null, nearestKm|null, suggestions[] }` and cards carry
`distanceKm` in `nearby` / `near` mode. Old clients (current site build,
mobile prototype) send `location` and get better results in the same shape.

Validation (`utils/searchParams.js`): every scalar arrives once as a string
(arrays / `[$ne]` objects / repeats → 400 `INVALID_SEARCH_PARAM`); counts and
amounts are numbers; `lat`/`lng` both or neither, in range, not (0,0),
re-rounded to 2 decimals; `placeId` matches `^(st|gn|l):…`; `location` ≤ 200.
Room counts are "at least", amenities "all of" (site `amenities[]=` or
mobile `a,b`), `minPrice` / `maxPrice` apply independently. Dates:
`yyyy-MM-dd` (calendar-checked) or an ISO time, rounded to the nearest UTC
midnight — older site builds sent the browser's local midnight, i.e. the
previous UTC day in India, and checked the wrong nights.

Dated availability (`from` < `to`) applies checkout's rules: a listing is
left out when any night in `[from, to)` has a row in the night ledger (a paid
or unexpired unpaid booking, a host block, an import), or is covered by a
live iCal import that owns no ledger row (`inventory.listingsWithImports`,
the same test as `importedOverlap` at checkout). The second case is the
importer's window: SyncGuard saves an imported booking, then claims its
nights; an importer that stops between the two left the nights offered in
search until the next full pass while check-dates and checkout refused them
(tests/batch-s/dated-search-import-window.test.js). A check-out day is never
a night, so back-to-back stays stay bookable. If either availability read
fails or takes longer than `SEARCH_AVAILABILITY_MAX_MS` (default 2000), the
answer is `503 { success: false, code: "AVAILABILITY_UNVERIFIED" }` with no
listings: a dated search never returns a list it could not check. A search
without dates reads no availability and is unchanged.

Stays whose checkout could not verify the dates now are left out of a dated
search too and named in `search.unverified` (listing ids, in the order they
would have been shown; `[]` when none), so a client can say "couldn't check
availability" instead of "booked" (`prebook.unverifiedListings`, from stored
state, no fetch): a connected calendar never read successfully (a first sync
that failed or stopped) or BROKEN (failing repeatedly), calendar sync paused
by ops, or a stay ending past the 730-day import horizon. Checkout refuses
those with 409 `AVAILABILITY_UNVERIFIED` / `BEYOND_SYNC_HORIZON`. A calendar
that is only old (our scheduler stalled) or failed once is trusted: checkout's
own re-fetch decides, and hiding every connected stay whenever the scheduler
stalls would be an outage. Found on hosted staging 2026-11-29: an importer
that stopped during a calendar's first sync left its stay offered in search
while checkout refused it.

`GET /places/index` — the site's suggestion index: `{ version, labels,
rows: [id, name, type, labelIndex, "alias|…", stays, populationK] }`
(states, districts, talukas, Goa places, 50k+ cities, curated destinations,
anything with stays, live places). No coordinates, no listing ids. ~44 KB
gzip; its `stays` are the strict counts (the stays IN a place).

`GET /properties/countstays?city=<name,…>` — the home page's destination
cards. Each card links to `/location/<name>`, whose search asks for
`location=<name>` with no filters and no dates; a card's `count` is exactly
that search's `totalCount` (same `resolveScope` + `plan`, one read for every
name): the stays in the place ("Panjim" counts `Panaji` listings), or — when
it has none — the nearest ones the page falls back to (≤ 250 km). It used to
count only the stays inside, so a card said 0 while its page listed 13.

## Cost
| Read | DB operations | Notes |
|---|---|---|
| search, no dates | 2 (aggregate, card find) | edge-cached 5 min, tag `listings` |
| search with dates | 5 in 3 round trips: bookingnights distinct ‖ aggregate, then imports distinct (`{propertyId, checkIn, checkOut}` index) ‖ connected calendars of the open listings, then card find | `no-store` as before; 503 `AVAILABILITY_UNVERIFIED` when an availability read fails |
| page past the end | ≤ 2 (no card find) | |
| `places/index`, `countstays` | 1 | edge-cached 5 min, tag `listings` |

The aggregate is `$match {status:"active"}` (index `{status, createdAt, _id}`)
+ `$facet { inv: location fields, open: non-date filters → _id }`; strict,
nearby, near-me and text modes all run on it. No Redis, no Atlas Search, no
geo index, no paid API. Measured (tests/batch-s/place-search.test.js):
resolution p95 ≈ 2 ms; 3,000 listings classify in ~150 ms cold / ~5 ms
memoised, plan in ~25 ms.

**Scale path:** the aggregate returns every active listing's location fields
(~150 B each). Past ~5,000 active listings add a GeoJSON point + 2dsphere
index and prefilter by the place's bounding box (strict) / `$geoNear`
(nearby) — the plan/classification code is unchanged. The stay page's
related-stays rows (docs/related-stays.md) scan the same active inventory
and share this scale path.

## Privacy / security invariants (tested)
- Exact coordinates never influence output: distances and nearby order use
  the approximate point; the exact pair never appears in a response.
- Draft / processing / inactive listings never appear in search, counts or
  the index.
- Near-me coordinates are rounded to ~1 km by the client and again here.
- No parameter can become a Mongo operator; regex input is literal.

## Limits (known)
- GeoNames coordinates for some small villages are approximate; text wins
  whenever the host's text names a place.
- A settlement neither in GeoNames nor typed as a city by any host (e.g.
  Keri, Cabo de Rama, Galgibaga — GeoNames' two "Querim" points are inland
  villages, not Keri beach) resolves to text mode; add it to
  `overrides.json` (`include`, an alias, or a curated place) if searched
  for. Ashwem, Mobor, Ozran / Little Vagator and Coco Beach are aliases
  since 2026-10.
- A title is trusted for places within 10 km only; a host can still name a
  neighbouring village they are not in (that is the point: they are near
  it), never a far one.
- Only Latin-script names are matched, plus the Hindi dictionary above
  (Devanagari names outside it return nothing; other Indian scripts are not
  read). Extend `ENTRIES` in `utils/indicText.js` for new names.
