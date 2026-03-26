## Selected API

- Endpoint: `GET https://www.flexjobs.com/_next/data/<buildId><route>.json`  
  Examples:
  - `https://www.flexjobs.com/_next/data/pDQQTea_coA2NrTRXx7-n/remote-jobs.json`
  - `https://www.flexjobs.com/_next/data/pDQQTea_coA2NrTRXx7-n/remote-jobs/legitimate-work-from-home-jobs-hiring-now.json`
- Method: GET
- Auth: None
- Required headers: `x-nextjs-data: 1`, standard browser UA headers
- Pagination: Route/query driven; fallback queue still checks discovered `?page=` URLs
- Fields available (rich payload):  
  `id`, `slug`, `title`, `description`, `jobSummary`, `postedDate`, `createdOn`, `expireOn`, `company.name`, `company.slug`, `company.companyId`, `company.logo`, `jobLocations`, `allowedCandidateLocation`, `remoteOptions`, `jobSchedules`, `jobTypes`, `salaryRange`, `salaryMin`, `salaryMax`, `salaryUnit`, `salaryCurrency`, `careerLevel`, `travelRequired`, `states`, `countries`, `cities`, `coordinates`, `isFlexibleSchedule`, `isTelecommute`, `isFreelancingContract`, `featured`, `isFreeJob`, `categories`, `jobCategories`, `educationLevels`, `applyUrl`, `trackProperties` and more.
- Fields currently missing in older output (resolved in rewrite): canonical public job URL generation from `slug/id`, company metadata, normalized arrays for locations/remote/job type/schedule, salary min/max/currency/unit, geo/state/country/city, and richer booleans/metadata.
- Field count: 40+ normalized output fields (previous local dataset had mostly `title`, `url`, `scraped_at`).

### Discovery Notes

- URLScan network analysis for public scans (March 2026) showed mostly analytics/visitor APIs (`/eb/api/v1/*`, `visitor/v4/*`) and no richer standalone public jobs REST endpoint.
- Rich jobs data was confirmed in Next.js payloads (`__NEXT_DATA__`) and directly fetchable through `/_next/data/<buildId>/*.json`, which is used as the API-first source.

### Scoring

| Score Factor | Points | Notes |
|---|---:|---|
| Returns JSON directly | 30 | `_next/data` returns JSON payload directly |
| Has >15 unique fields | 25 | 40+ useful job/company fields available |
| No auth required | 20 | Public endpoint |
| Has pagination support | 15 | Query/route based; queue fallback included |
| Matches or extends current fields | 10 | Superset of existing actor output |

**Total score: 100**
