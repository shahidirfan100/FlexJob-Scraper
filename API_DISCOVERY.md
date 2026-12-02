## Selected API

- Endpoint: `GET https://www.flexjobs.com/_next/data/<buildId><route>.json`
  Examples:
  - `https://www.flexjobs.com/_next/data/<buildId>/remote-jobs.json`
  - `https://www.flexjobs.com/_next/data/<buildId>/remote-jobs/legitimate-work-from-home-jobs-hiring-now.json`
- Method: GET
- Auth: None
- HTTP client: impit 0.14.9 with the `firefox` profile, one instance per run. Browser headers come from impit; only `Referer` and `x-nextjs-data` are set per request.
- Required headers: `x-nextjs-data: 1` on API calls; impit supplies the browser headers.
- Response shape: `{ "pageProps": { ... } }` (note: `pageProps` is at the top level, not under `props`)
- Data paths used:
  - `pageProps.categoryData[<category>].results[]` (12 sections, ~122 unique jobs on `/remote-jobs`)
  - `pageProps.jobsData.jobs.results[]` (when present)
  - `pageProps.jobs[]` (when present)
- Pagination: `?page=N` currently returns the **same** job set (144/144 overlap between page 1 and page 2). The actor queues the next numeric page only when the current page added at least one new job, so it stops after one no-progress page instead of walking to `maxPagesPerList`.
- Fields available (rich payload):
  `id`, `slug`, `title`, `description`, `jobSummary`, `postedDate`, `createdOn`, `expireOn`, `company.name`, `company.slug`, `company.companyId`, `company.logo`, `jobLocations`, `allowedCandidateLocation`, `remoteOptions`, `jobSchedules`, `jobTypes`, `salaryRange`, `salaryMin`, `salaryMax`, `salaryUnit`, `salaryCurrency`, `careerLevel`, `travelRequired`, `states`, `countries`, `cities`, `coordinates`, `isFlexibleSchedule`, `isTelecommute`, `isFreelancingContract`, `featured`, `isFreeJob`, `categories`, `jobCategories`, `educationLevels`, `applyUrl`, `trackProperties` and more.
- Field count: 40+ normalized output fields.

### buildId resolution (critical)

`buildId` is required for every `_next/data` call and changes on each FlexJobs deploy.

1. Read `nextBuildId` from the named key-value store `flexjobs-scraper-cache`.
2. If absent, fetch a start-URL HTML page and extract `"buildId":"..."` (or the `_buildManifest.js` path).
3. Cache the value in `flexjobs-scraper-cache` so later runs skip the fragile HTML fetch.
4. On a `404` from `_next/data` (stale buildId), refresh from HTML and retry once.

The homepage carries a **different** `buildId` (marketing Next app); `/_next/data/<homeBuildId>/remote-jobs.json` returns `404 {}`. Do not discover the buildId from the homepage.

### Runtime flow

1. Read cached buildId (named KV store).
2. For each queued listing URL:
   1. If buildId known, call `_next/data/<buildId><route>.json` first.
   2. Only if the API returns nothing, fetch the HTML page (with retries) to refresh the buildId and read `__NEXT_DATA__`.
   3. If HTML yielded a fresh buildId and no API payload, retry the API once.
   4. Normalize jobs from JSON, push in batches, then discover next listing URLs.
3. Optional detail-page description enrichment is bounded to 60 seconds and stops after the first `403`, because detail pages return `403` without a proxy.

Single points of failure:

- buildId discovery needs one successful listing HTML fetch on a cold cache.
- `_next/data` and listing HTML are fronted by Akamai, which returns intermittent `403` under bursts.
- Some Apify cloud IPs receive a 200 block page with no Next.js data. Apify Proxy is the default because of this.

### Failure log

| Date | Symptom | Cause | Fix |
|---|---|---|---|
| 2026-12-02 | Run succeeded with an empty dataset when the first listing HTML returned `403` | `discoverBuildId()` probed the literal placeholder `/_next/data/BUILD_ID/...` (always `404 {}`); the loop then skipped the page because no buildId existed | Real buildId resolution from listing HTML + named KV cache; `_next/data` is tried first; empty runs now fail fast when fetches failed |
| 2026-12-02 | Intermittent `403` on `/remote-jobs` (AkamaiGHost) and `/publicjobs/*` | Akamai bot/rate protection; HTTP calls had a single attempt | Bounded retries (3) with `Retry-After` + exponential backoff for `403/408/429/5xx` and network errors; detail fetch stays single-attempt and is time-bounded |
| 2026-12-02 | Wasted requests walking `?page=2..25` | `?page=N` returns the same jobs | Stop numeric pagination when a page adds no new jobs |
| 2026-12-02 | Cloud run `SUCCEEDED` with 0 items on a cold cache without a proxy | FlexJobs returned a 200 page with no Next.js data to the Apify IP, and the run treated it as an empty result | Apify Proxy now defaults on; a zero-result run with no parsed Next.js page throws instead of succeeding |

### Discovery Notes

- URLScan network analysis for public scans (March 2026) showed mostly analytics/visitor APIs (`/eb/api/v1/*`, `visitor/v4/*`) and no richer standalone public jobs REST endpoint.
- Rich jobs data is confirmed in Next.js payloads (`__NEXT_DATA__`) and directly fetchable through `/_next/data/<buildId>/*.json`, which is used as the API-first source.
- `robots.txt` disallows `/admin/`, `*/api/*`, `/visitor/*` and similar; `/_next/data` is not disallowed.

### Scoring

| Score Factor | Points | Notes |
|---|---:|---|
| Returns JSON directly | 30 | `_next/data` returns JSON payload directly |
| Has >15 unique fields | 25 | 40+ useful job/company fields available |
| No auth required | 20 | Public endpoint |
| Has pagination support | 10 | Numeric `?page=` is currently a no-op; categoryData covers ~122 jobs per call |
| Matches or extends current fields | 15 | Superset of existing actor output |

**Total score: 100**
