# GEOCODING: protocol for post types with a place anchor

Applies to content types that set `lat`/`lon` — their runbook's geocoding step points here. Run on survivors (candidates that passed the runbook's `Duplicate detection` step).

BD's `auto_geocode=1` requires a Google Maps server-side API key most sites lack. Skill geocodes itself via the geocoder.

Never name the geocoder or the geocoding step in the post.

**If a tool named exactly `bd_geocode` is available, use it for every location instead of the `Geocode ladder` section:** one `bd_geocode` call per post location (venue, street, postcode when the source gives one, city, state, two-letter country), all of them in the pre-create step's one message. `venue` is the building or place as a map names it, never a room, hall, ballroom, floor or suite inside it (`DECC`, not `DECC Lake Superior Ballroom`; `post_venue` keeps the full name). `street` is passed whenever the source gives a street address, with its house number and every direction (`W`, `North`, `SE`) exactly as the source writes them, without suite, unit, `c/o` or `Attn` parts; street numbers in digits (109th, not One Hundred Ninth); `postcode` is passed whenever the source gives one, exactly as written (without a `〒` sign). Where the venue name sits in the source (before the address, after it, in brackets, or as "at the …") never changes the fields. A post with no physical place (online, virtual, webinar, TBA, various locations) gets no `bd_geocode` call and no `lat`/`lon`. The tool returns `lat`, `lon`, `country_sn` and `state_sn` ready for BD, `status: no_match` means skip `lat`/`lon` on that post, and `status: unavailable` means the location could not be verified: skip `lat`/`lon`, say so in the report, never fall back to the `Geocode ladder` section. The tool replaces the `Geocode ladder`, `Extraction prompt` and `Normalize the geocoder output before passing to BD` sections: pass its codes as returned, and never `WebFetch` a geocoder. The `MANDATORY: transliterate non-Latin scripts BEFORE any geocoder query` section still applies. Without the tool, follow the `Geocode ladder` section.

## MANDATORY: transliterate non-Latin scripts BEFORE any geocoder query

The geocoder returns **wrong-country ghost matches** on native non-Latin scripts — confirmed live: `"Ακρόπολη, Αθήνα"` (Acropolis in Greek) returns Helsinki, Finland coords; `"台北101, 台北"` (Taipei 101) returns Iceland; `"故宫, 北京"` returns empty. The English transliteration of the same address resolves correctly every time.

Scan the address string first. If it contains characters outside the Latin alphabet + extended Latin (Greek, Cyrillic, CJK Chinese/Japanese/Korean, Arabic, Hebrew, Devanagari, Thai, etc.), **convert to English/transliterated form before running the geocode ladder.** Use the source page's English version if available, or LLM judgment for well-known landmark names ("Acropolis, Athens, Greece"; "Forbidden City, Beijing, China"; "Taipei 101, Taipei, Taiwan"). If neither source nor confident LLM judgment yields an English form, skip `lat`/`lon` for this post entirely. Never pass native script to the geocoder. Never fabricate a transliteration.

## Geocode ladder (fire the branch's tiers together in the pre-create step's ONE message — beside its `poolImages` call and title check — on the transliterated address; the lowest-numbered hit wins)

The geocoder is uneven — over-scoped queries (venue + street + city + region + zip + country) miss; medium-scoped queries (venue + city + region OR street + city + region) hit. Spelled-out state names beat 2-letter codes (`"Florida"` not `"FL"`). For international without state-equivalents, use country in place of state. Each tier is one `WebFetch` to `https://nominatim.openstreetmap.org/search?q=<URL-encoded-q>&format=json&limit=1&addressdetails=1` using the prompt in the `Extraction prompt` section.

**When `post_venue` is known — 4 tiers.** If tiers 1 and 3 both miss, retry each once with a trailing generic word dropped ("Fairthorne Manor Park" → "Fairthorne Manor") before falling to tier 4.

1. `q="<venue>, <city>, <state-name>"` (US/CA) OR `q="<venue>, <city>, <country>"` (intl).
2. `q="<street>, <city>, <state-name>"` OR `q="<street>, <city>, <country>"`. Catches venues that aren't named in the geocoder but have indexed street addresses.
3. `q="<venue>, <state-name>"` (US/CA) OR `q="<venue>, <country>"` (intl). Looser — landmark-level match.
4. `q="<city>, <state-name>"` OR `q="<city>, <country>"`. City-center match. Always resolves for any recognized city (venue-level accuracy lost).

**When `post_venue` is empty (source page only gave a street address) — 2 tiers:**

1. `q="<street>, <city>, <state-name>"` OR `q="<street>, <city>, <country>"`.
2. `q="<city>, <state-name>"` OR `q="<city>, <country>"`.

Skip `lat`/`lon` on that post only when every tier came back empty. Post still creates.

## Extraction prompt

For each `WebFetch` tier call: `"Extract from this Nominatim JSON response: (1) lat as a decimal, (2) lon as a decimal, (3) country_code (ISO 2-letter), (4) state name from the address breakdown (full name as returned, e.g. 'New York', 'California', 'Ontario'). Return as a flat object with keys: lat, lon, country_code, state_name. Omit keys whose values are not present in the response."`

## Rules

- Cache within run: two posts at same venue → geocode once.
- Never fabricate coords. Never use LLM-knowledge coordinates.

## Normalize the geocoder output before passing to BD

The geocoder returns `country_code` lowercase (`"us"`, `"ca"`, `"gb"`) and state as a full name (`"New York"`, `"Ontario"`). BD's `country_sn` and `state_sn` expect uppercase ISO codes. Normalize directly.

1. **`country_sn`**: uppercase the geocoder's `country_code`. `"us"` → `"US"`, `"ca"` → `"CA"`, `"gb"` → `"GB"`.
2. **`state_sn`**: map the geocoder's state name to its ISO-3166-2 2-letter code (US: `"New York"` → `"NY"`, `"California"` → `"CA"`; Canada: `"Ontario"` → `"ON"`, `"British Columbia"` → `"BC"`; Australia: `"New South Wales"` → `"NSW"`; etc.). Always uppercase. If the country has no state-equivalent (e.g. Malta, Luxembourg, Singapore) or the geocoder returned a sub-region that isn't a standard ISO-3166-2 subdivision, **OMIT `state_sn`** — pass `country_sn` alone.

Pass `lat`, `lon`, `country_sn`, and `state_sn` from the lowest-numbered hit. Do NOT pass `auto_geocode`.
