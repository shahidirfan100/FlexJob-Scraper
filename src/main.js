import { Actor, log } from 'apify';
import * as cheerio from 'cheerio';
import { Impit } from 'impit';

await Actor.init();

const input = (await Actor.getInput()) || {};
const {
    startUrls = [
        'https://www.flexjobs.com/remote-jobs',
        'https://www.flexjobs.com/remote-jobs/legitimate-work-from-home-jobs-hiring-now',
    ],
    results_wanted = 20,
    maxPagesPerList = 25,
    proxyConfiguration,
} = input;

const proxyConfig = proxyConfiguration
    ? await Actor.createProxyConfiguration(proxyConfiguration)
    : undefined;

// One client for the run keeps the TLS profile, cookies and pool stable; Firefox matches the original browser profile.
const proxyUrl = proxyConfig ? await proxyConfig.newUrl() : undefined;
const httpClient = new Impit({
    browser: 'firefox',
    ...(proxyUrl && { proxyUrl }),
    timeout: 20000,
});

const kvStore = await Actor.openKeyValueStore('flexjobs-scraper-cache').catch(() => {
    log.debug('The optional FlexJobs build cache is unavailable for this run.');
    return null;
});
const BUILD_ID_KEY = 'nextBuildId';
const MAX_REQUEST_RETRIES = 3;
const DETAIL_ENRICH_BUDGET_MS = 60000;
const detailEnrichDeadline = Date.now() + DETAIL_ENRICH_BUDGET_MS;

const seenJobKeys = new Set();
const queued = new Set();
const queue = [];

let savedCount = 0;
let duplicateCount = 0;
let nullCleanedCount = 0;
let pagesVisited = 0;
let detailDescriptionFetches = 0;
let detailDescriptionEnriched = 0;
let detailFetchBlocked = false;
let knownBuildId = null;
let failedPageFetches = 0;
let payloadPages = 0;

for (const url of startUrls) {
    if (typeof url !== 'string' || !url.trim()) continue;
    const normalized = normalizeQueueUrl(url.trim());
    if (!normalized) continue;
    queue.push(normalized);
    queued.add(normalized);
}

if (queue.length === 0) {
    throw new Error('Missing valid input: startUrls must include at least one URL.');
}

function normalizeWhitespace(value) {
    return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

function normalizeString(value) {
    const cleaned = normalizeWhitespace(String(value ?? ''));
    return cleaned || null;
}

function normalizeNumber(value) {
    if (value === null || value === undefined) return null;
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;

    const raw = normalizeWhitespace(String(value));
    if (!raw) return null;

    const cleaned = raw.replace(/[^\d.-]/g, '');
    if (!cleaned || cleaned === '-' || cleaned === '.' || cleaned === '-.') return null;

    const num = Number(cleaned);
    return Number.isFinite(num) ? num : null;
}

function normalizeStringArray(value) {
    if (!value) return null;

    const items = Array.isArray(value) ? value : [value];
    const out = [];

    for (const item of items) {
        let normalized = null;
        if (typeof item === 'string' || typeof item === 'number') {
            normalized = normalizeString(item);
        } else if (item && typeof item === 'object') {
            normalized = normalizeString(
                pickFirst(item.name, item.title, item.label, item.slug, item.value),
            );
        }

        if (normalized && !out.includes(normalized)) {
            out.push(normalized);
        }
    }

    return out.length ? out : null;
}

function slugify(value) {
    return String(value || '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .trim();
}

function toAbsoluteUrl(url, baseUrl) {
    if (!url || typeof url !== 'string') return null;
    try {
        return new URL(url, baseUrl).href;
    } catch {
        return null;
    }
}

function normalizeQueueUrl(url) {
    if (!url || typeof url !== 'string') return null;
    try {
        const parsed = new URL(url);
        parsed.hash = '';
        return parsed.href;
    } catch {
        return null;
    }
}

function isListingPageUrl(url) {
    if (!url || typeof url !== 'string') return false;
    try {
        const parsed = new URL(url);
        if (!/flexjobs\.com$/i.test(parsed.hostname)) return false;

        const path = parsed.pathname.toLowerCase();
        if (path.includes('/publicjobs/')) return false;
        if (path === '/remote-jobs') return true;
        if (path.startsWith('/remote-jobs/')) return true;
        return false;
    } catch {
        return false;
    }
}

function addListingUrl(urlSet, candidate, baseUrl) {
    const absolute = toAbsoluteUrl(candidate, baseUrl);
    const normalized = normalizeQueueUrl(absolute);
    if (!normalized) return;
    if (!isListingPageUrl(normalized)) return;
    urlSet.add(normalized);
}

function safeJsonParse(value) {
    try {
        return JSON.parse(value);
    } catch {
        return null;
    }
}

function pickFirst(...values) {
    for (const value of values) {
        if (value === null || value === undefined) continue;
        if (typeof value === 'string' && !normalizeWhitespace(value)) continue;
        return value;
    }
    return null;
}

function compactObject(value) {
    if (Array.isArray(value)) {
        const arr = value
            .map((item) => compactObject(item))
            .filter((item) => item !== null && item !== undefined && item !== '');
        return arr.length ? arr : null;
    }
    if (value && typeof value === 'object') {
        const out = {};
        for (const [key, nested] of Object.entries(value)) {
            const cleaned = compactObject(nested);
            if (cleaned !== null && cleaned !== undefined && cleaned !== '') {
                out[key] = cleaned;
            }
        }
        return Object.keys(out).length ? out : null;
    }
    if (typeof value === 'string') {
        const cleaned = normalizeWhitespace(value);
        return cleaned || null;
    }
    return value ?? null;
}

function normalizeDate(value) {
    if (!value) return null;
    if (value instanceof Date && !Number.isNaN(value.getTime())) {
        return value.toISOString();
    }
    const asString = normalizeWhitespace(String(value));
    if (!asString) return null;
    const date = new Date(asString);
    return Number.isNaN(date.getTime()) ? asString : date.toISOString();
}

function isLikelyLockedDescription(value) {
    const text = normalizeWhitespace(String(value || '')).toLowerCase();
    if (!text) return true;
    const lockPatterns = [
        'unlock this job',
        'find your next remote job',
        'only hand-screened',
        'no ads, scams, or junk',
        'sign up',
        'log in',
        'company details here',
    ];
    return lockPatterns.some((pattern) => text.includes(pattern));
}

function isLikelyTruncatedDescription(value) {
    const text = normalizeWhitespace(String(value || ''));
    if (!text) return true;
    if (text.endsWith('...')) return true;
    return text.length < 260;
}

function collectTextFragments(node, bucket = []) {
    if (!node) return bucket;

    if (typeof node === 'string') {
        const text = normalizeWhitespace(node);
        if (text && !isLikelyLockedDescription(text)) {
            bucket.push(text);
        }
        return bucket;
    }

    if (Array.isArray(node)) {
        for (const value of node) {
            collectTextFragments(value, bucket);
        }
        return bucket;
    }

    if (typeof node === 'object') {
        for (const value of Object.values(node)) {
            collectTextFragments(value, bucket);
        }
    }

    return bucket;
}

function normalizeDescriptionCandidate(value) {
    if (!value) return null;
    const raw = String(value);
    const text = normalizeWhitespace(cheerio.load(`<div>${raw}</div>`)('body').text());
    if (!text || isLikelyLockedDescription(text)) return null;
    return text;
}

function chooseBetterDescription(current, candidates) {
    const currentText = normalizeWhitespace(String(current || ''));
    const currentLength = currentText.length;

    let best = null;
    for (const candidate of candidates) {
        const normalized = normalizeDescriptionCandidate(candidate);
        if (!normalized) continue;
        if (!best || normalized.length > best.length) {
            best = normalized;
        }
    }

    if (!best) return null;
    if (!currentText) return best;
    if (best.length > currentLength + 40) return best;
    if (isLikelyTruncatedDescription(currentText) && best.length > currentLength) return best;
    return null;
}

function extractDescriptionCandidatesFromDetailPayload(payload) {
    const pageProps = payload?.props?.pageProps || payload?.pageProps || {};
    const jobList = pageProps?.jobList && typeof pageProps.jobList === 'object'
        ? pageProps.jobList
        : null;

    const directCandidates = [
        jobList?.description,
        jobList?.jobDescription,
        jobList?.fullDescription,
        jobList?.jobSummary,
        pageProps?.description,
        pageProps?.jobDescription,
        pageProps?.fullDescription,
        pageProps?.jobSummary,
    ];

    const fragments = [];
    for (const candidate of directCandidates) {
        collectTextFragments(candidate, fragments);
    }

    return fragments;
}

function extractDescriptionFromDetailHtml(html) {
    const $ = cheerio.load(html);
    const candidates = [];

    const nextData = safeJsonParse($('#__NEXT_DATA__').text());
    if (nextData) {
        candidates.push(...extractDescriptionCandidatesFromDetailPayload(nextData));
    }

    $('script[type="application/ld+json"]').each((_, el) => {
        const parsed = safeJsonParse($(el).text());
        if (!parsed) return;
        const nodes = Array.isArray(parsed) ? parsed : [parsed];
        for (const node of nodes) {
            if (node?.['@type'] === 'JobPosting' && node?.description) {
                candidates.push(node.description);
            }
            if (Array.isArray(node?.['@graph'])) {
                for (const graphNode of node['@graph']) {
                    if (graphNode?.['@type'] === 'JobPosting' && graphNode?.description) {
                        candidates.push(graphNode.description);
                    }
                }
            }
        }
    });

    // Fallback selectors for visible full descriptions on unlocked jobs.
    const selectorText = normalizeWhitespace($([
        '[data-testid*="job-description"]',
        '[class*="job-description"]',
        '[class*="description"]',
        'main article',
        'main',
    ].join(',')).first().text());
    if (selectorText && !isLikelyLockedDescription(selectorText)) {
        candidates.push(selectorText);
    }

    return candidates;
}

function buildJobKey(job) {
    return pickFirst(
        job.job_id && `id:${job.job_id}`,
        job.url && `url:${job.url}`,
        job.slug && `slug:${job.slug}`,
        `${job.title || ''}|${job.company || ''}|${job.location || ''}`,
    );
}

function isPublicJobUrl(value) {
    return typeof value === 'string' && /\/publicjobs\//i.test(value);
}

function likelyJobObject(candidate) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return false;

    const hasCoreShape = Boolean(
        pickFirst(candidate.id, candidate.jobId, candidate.uuid, candidate.slug)
        && pickFirst(candidate.title, candidate.jobTitle, candidate.jobSummary)
        && pickFirst(candidate.company, candidate.companyName, candidate.jobLocations, candidate.remoteOptions),
    );
    if (hasCoreShape) return true;

    const possibleUrl = pickFirst(
        candidate.url,
        candidate.jobUrl,
        candidate.job_url,
        candidate.publicUrl,
        candidate.link,
        candidate.href,
    );
    if (isPublicJobUrl(String(possibleUrl || ''))) return true;

    if (candidate.category && !candidate.title && !candidate.jobTitle) return false;

    const keys = Object.keys(candidate).map((k) => k.toLowerCase());
    const patterns = [
        'id', 'title', 'jobtitle', 'name', 'company', 'employer', 'location', 'joblocation',
        'url', 'joburl', 'slug', 'posted', 'salary', 'employmenttype', 'remote', 'jobsummary',
    ];
    const score = patterns.reduce((acc, needle) => acc + (keys.some((k) => k.includes(needle)) ? 1 : 0), 0);
    return score >= 6;
}

function collectJobObjects(root) {
    const found = [];
    const stack = [root];
    const visited = new Set();

    while (stack.length) {
        const current = stack.pop();
        if (!current || typeof current !== 'object') continue;
        if (visited.has(current)) continue;
        visited.add(current);

        if (Array.isArray(current)) {
            for (const item of current) stack.push(item);
            continue;
        }

        if (likelyJobObject(current)) {
            found.push(current);
        }

        for (const nested of Object.values(current)) {
            if (nested && typeof nested === 'object') {
                stack.push(nested);
            }
        }
    }

    return found;
}

function buildPublicJobUrl(source, baseUrl, title, slug, jobId) {
    const directUrl = toAbsoluteUrl(
        pickFirst(source.url, source.jobUrl, source.job_url, source.publicUrl, source.link, source.href),
        baseUrl,
    );
    if (isPublicJobUrl(String(directUrl || ''))) return directUrl;

    const cleanedSlug = normalizeString(slug);
    if (cleanedSlug) {
        const slugUrl = cleanedSlug.startsWith('http')
            ? toAbsoluteUrl(cleanedSlug, baseUrl)
            : toAbsoluteUrl(`/publicjobs/${cleanedSlug}`, baseUrl);
        if (isPublicJobUrl(String(slugUrl || ''))) return slugUrl;
    }

    if (title && jobId) {
        const titleSlug = slugify(title);
        const generatedUrl = toAbsoluteUrl(`/publicjobs/${titleSlug}-${jobId}`, baseUrl);
        if (isPublicJobUrl(String(generatedUrl || ''))) return generatedUrl;
    }

    return null;
}

function getCategoryNames(value) {
    if (!Array.isArray(value)) return null;
    return normalizeStringArray(value.map((item) => (
        typeof item === 'string'
            ? item
            : pickFirst(item?.name, item?.title, item?.slug)
    )));
}

function formatSalaryText(source) {
    const explicit = normalizeString(pickFirst(
        source.salaryRange,
        source.salary,
        source.compensation,
        source.pay,
        source.salaryText,
    ));
    if (explicit) return explicit;

    const min = normalizeNumber(source.salaryMin);
    const max = normalizeNumber(source.salaryMax);
    const unit = normalizeString(source.salaryUnit);
    const currency = normalizeString(source.salaryCurrency);

    if (min === null && max === null) return null;
    if (min === 0 && max === 0) return null;
    const minText = min !== null ? String(min) : '';
    const maxText = max !== null ? String(max) : '';
    const range = minText && maxText ? `${minText}-${maxText}` : (minText || maxText);
    return normalizeString(`${currency || ''} ${range} ${unit || ''}`);
}

function normalizeJobRecord(source, baseUrl) {
    const title = normalizeString(pickFirst(
        source.title,
        source.jobTitle,
        source.job_title,
        source.name,
        source.position,
    ));

    const jobId = normalizeString(pickFirst(
        source.id,
        source.jobId,
        source.jobID,
        source.uuid,
        source.referenceId,
        source.matchID,
    ));
    const slug = normalizeString(pickFirst(source.slug, source.jobSlug));

    const companyName = normalizeString(pickFirst(
        source.company?.name,
        source.company,
        source.companyName,
        source.company_name,
        source.employer,
        source.organization,
        source.hiringOrganization?.name,
    ));

    const jobLocations = normalizeStringArray(pickFirst(source.jobLocations, source.locations));
    const allowedCandidateLocations = normalizeStringArray(source.allowedCandidateLocation);
    const states = normalizeStringArray(source.states);
    const countries = normalizeStringArray(source.countries);
    const cities = normalizeStringArray(source.cities);

    const location = normalizeString(pickFirst(
        source.location,
        source.jobLocation,
        source.city,
        source.region,
        source.country,
        source.locationText,
        jobLocations?.[0],
        allowedCandidateLocations?.[0],
    ));

    const remoteOptions = normalizeStringArray(source.remoteOptions);
    const jobSchedules = normalizeStringArray(source.jobSchedules);
    const jobTypes = normalizeStringArray(source.jobTypes);

    const url = buildPublicJobUrl(source, baseUrl, title, slug, jobId);
    if (!isPublicJobUrl(String(url || ''))) {
        return null;
    }

    const company = source.company && typeof source.company === 'object'
        ? normalizeString(source.company.name)
        : companyName;

    const categoryNames = getCategoryNames(source.categories);
    const jobCategoryNames = getCategoryNames(source.jobCategories);
    const rawSalaryMin = normalizeNumber(source.salaryMin);
    const rawSalaryMax = normalizeNumber(source.salaryMax);
    const salaryMin = rawSalaryMin === 0 && rawSalaryMax === 0 ? null : rawSalaryMin;
    const salaryMax = rawSalaryMin === 0 && rawSalaryMax === 0 ? null : rawSalaryMax;

    const description = normalizeString(pickFirst(
        source.description,
        source.jobDescription,
        source.fullDescription,
        source.jobSummary,
        source.snippet,
        source.summary,
        source.shortDescription,
    ));

    const coordinates = source.coordinates && typeof source.coordinates === 'object'
        ? compactObject({
            latitude: pickFirst(source.coordinates.lat, source.coordinates.latitude),
            longitude: pickFirst(source.coordinates.lng, source.coordinates.longitude),
        })
        : null;

    const job = compactObject({
        source: 'flexjobs',
        source_type: '_next_data',
        url,
        title,
        company,
        company_id: normalizeString(source.company?.companyId),
        company_slug: normalizeString(source.company?.slug),
        company_logo: toAbsoluteUrl(source.company?.logo, baseUrl),
        location,
        job_locations: jobLocations,
        allowed_candidate_locations: allowedCandidateLocations,
        states,
        countries,
        cities,
        remote_options: remoteOptions,
        remote_level: pickFirst(
            remoteOptions?.[0],
            source.remoteLevel,
            source.remoteType,
            source.jobLocationType,
            source.workplaceType,
        ),
        job_types: jobTypes,
        job_type: pickFirst(jobTypes?.[0], source.jobType, source.type, source.employmentType),
        job_schedules: jobSchedules,
        schedule: pickFirst(jobSchedules?.[0], source.schedule, source.workSchedule, source.shift),
        salary: formatSalaryText(source),
        salary_min: salaryMin,
        salary_max: salaryMax,
        salary_unit: normalizeString(source.salaryUnit),
        salary_currency: normalizeString(source.salaryCurrency),
        career_level: pickFirst(source.careerLevel, source.seniority, source.experienceLevel),
        category: pickFirst(jobCategoryNames?.[0], categoryNames?.[0], source.category, source.jobCategory, source.department),
        categories: categoryNames,
        job_categories: jobCategoryNames,
        tags: normalizeStringArray(source.tags),
        education_levels: normalizeStringArray(source.educationLevels),
        description_text: description,
        description_source: 'listing_summary',
        job_summary: normalizeString(source.jobSummary),
        date_posted: normalizeDate(pickFirst(source.datePosted, source.postedAt, source.postedDate, source.createdAt)),
        created_on: normalizeDate(source.createdOn),
        valid_through: normalizeDate(pickFirst(source.validThrough, source.expiresAt, source.expirationDate, source.expireOn)),
        job_id: jobId,
        slug,
        apply_url: toAbsoluteUrl(source.applyUrl, baseUrl),
        travel_required: normalizeString(source.travelRequired),
        coordinates,
        is_flexible_schedule: source.isFlexibleSchedule,
        is_telecommute: source.isTelecommute,
        is_freelancing_contract: source.isFreelancingContract,
        featured: source.featured,
        is_free_job: source.isFreeJob,
        hosted: source.hosted,
        track_properties: compactObject(source.trackProperties),
        scraped_at: new Date().toISOString(),
    });

    return job;
}

function extractEmbeddedJsonPayloads($, html) {
    const payloads = [];

    const nextDataText = $('#__NEXT_DATA__').text();
    if (nextDataText) {
        const parsed = safeJsonParse(nextDataText);
        if (parsed) payloads.push(parsed);
    }

    $('script[type="application/json"], script[type="application/ld+json"]').each((_, el) => {
        const raw = $(el).contents().text();
        if (!raw || raw.length < 20) return;
        const parsed = safeJsonParse(raw);
        if (parsed) payloads.push(parsed);
    });

    const assignmentMatches = html.match(/window\.(?:__NEXT_DATA__|__INITIAL_STATE__|__APOLLO_STATE__)\s*=\s*(\{[\s\S]*?\});/g) || [];
    for (const match of assignmentMatches) {
        const jsonText = match.replace(/^[^=]*=/, '').replace(/;\s*$/, '').trim();
        const parsed = safeJsonParse(jsonText);
        if (parsed) payloads.push(parsed);
    }

    return payloads;
}

function extractKnownPathJobs(payload) {
    const out = [];
    const roots = [
        payload?.props?.pageProps,
        payload?.pageProps,
    ].filter(Boolean);

    for (const root of roots) {
        const categoryData = root?.categoryData;
        if (categoryData && typeof categoryData === 'object') {
            for (const section of Object.values(categoryData)) {
                if (Array.isArray(section?.results)) {
                    out.push(...section.results);
                }
            }
        }

        const jobsDataResults = root?.jobsData?.jobs?.results;
        if (Array.isArray(jobsDataResults)) {
            out.push(...jobsDataResults);
        }

        if (Array.isArray(root?.jobs)) {
            out.push(...root.jobs);
        }
    }

    return out;
}

function extractBuildIdFromText(text) {
    if (!text || typeof text !== 'string') return null;
    const fromJson = text.match(/"buildId"\s*:\s*"([^"]+)"/i)?.[1];
    if (fromJson) return fromJson;
    const fromStatic = text.match(/_next\/static\/([^/]+)\/_buildManifest\.js/i)?.[1];
    return fromStatic || null;
}

function buildNextDataApiUrl(pageUrl, buildId) {
    if (!buildId) return null;
    try {
        const parsed = new URL(pageUrl);
        let pathname = parsed.pathname || '/';

        if (pathname.endsWith('/')) pathname = pathname.slice(0, -1);
        if (!pathname) pathname = '/index';
        const jsonPath = pathname.endsWith('.json') ? pathname : `${pathname}.json`;

        return `${parsed.origin}/_next/data/${buildId}${jsonPath}${parsed.search}`;
    } catch {
        return null;
    }
}

async function fetchNextDataApiPayload(pageUrl, buildId) {
    const apiUrl = buildNextDataApiUrl(pageUrl, buildId);
    if (!apiUrl) return null;

    try {
        const response = await requestWithRetry(apiUrl, {
            headers: {
                'Referer': pageUrl,
                'x-nextjs-data': '1',
            },
            timeout: 20000,
        }, `_next/data ${pageUrl}`);
        if (!response || !response.ok) return null;

        const payload = safeJsonParse(await response.text());
        if (payload && typeof payload.buildId === 'string') {
            await cacheBuildId(payload.buildId);
        }
        return payload;
    } catch (error) {
        log.debug(`Failed _next/data fetch for ${pageUrl}: ${error.message}`);
        return null;
    }
}

async function readCachedBuildId() {
    if (!kvStore) return null;
    try {
        const cached = await kvStore.getValue(BUILD_ID_KEY);
        return typeof cached === 'string' && cached ? cached : null;
    } catch {
        return null;
    }
}

async function cacheBuildId(buildId) {
    if (!buildId || buildId === knownBuildId) return;
    knownBuildId = buildId;
    if (!kvStore) return;
    try {
        await kvStore.setValue(BUILD_ID_KEY, buildId);
    } catch {
        // The cache is best-effort; a failed write must not fail the run.
    }
}

function discoverNumericNextPageUrl(currentUrl, maxPages) {
    if (!isListingPageUrl(currentUrl)) return null;
    try {
        const parsed = new URL(currentUrl);
        const currentPage = Number(parsed.searchParams.get('page') || '1');
        const page = Number.isFinite(currentPage) && currentPage > 0 ? currentPage : 1;
        if (page >= maxPages) return null;
        parsed.searchParams.set('page', String(page + 1));
        return normalizeQueueUrl(parsed.href);
    } catch {
        return null;
    }
}

function extractFallbackDomJobs($, baseUrl) {
    const jobs = [];
    const links = $('a[href*="/publicjobs/"]');

    const buildTitleFromUrl = (url) => {
        const match = url.match(/\/publicjobs\/([^/?#]+)/i);
        if (!match?.[1]) return null;
        const slug = match[1].replace(/-[0-9a-f]{8}-[0-9a-f-]{27,}$/i, '');
        const spaced = slug.replace(/-/g, ' ').trim();
        return spaced ? spaced.replace(/\b\w/g, (c) => c.toUpperCase()) : null;
    };

    links.each((_, el) => {
        const href = $(el).attr('href');
        const url = toAbsoluteUrl(href, baseUrl);
        if (!url) return;

        const rawTitle = normalizeWhitespace($(el).text());
        const title = buildTitleFromUrl(url) || rawTitle;
        if (!title) return;

        jobs.push(compactObject({
            source: 'flexjobs',
            url,
            title,
            location: null,
            description_text: null,
            scraped_at: new Date().toISOString(),
        }));
    });

    return jobs;
}

function discoverNextPageUrls($, payloads, currentUrl) {
    const nextUrls = new Set();

    // Traditional next-page controls
    const domNextHref = $('a[rel="next"], .pagination a.next, a[aria-label*="next" i]').first().attr('href');
    addListingUrl(nextUrls, domNextHref, currentUrl);

    // Category links visible on listing pages.
    $('a[href*="/remote-jobs"]').each((_, el) => {
        const href = $(el).attr('href');
        addListingUrl(nextUrls, href, currentUrl);
    });

    for (const payload of payloads) {
        // Category structure in Next payloads.
        const pageProps = payload?.props?.pageProps || payload?.pageProps;
        if (Array.isArray(pageProps?.categories)) {
            for (const category of pageProps.categories) {
                addListingUrl(nextUrls, category?.url, currentUrl);
                if (category?.slug) addListingUrl(nextUrls, `/remote-jobs/${category.slug}`, currentUrl);
            }
        }

        // Remote-jobs URLs found anywhere in the payload.
        const stack = [payload];
        const visited = new Set();
        while (stack.length) {
            const node = stack.pop();
            if (!node || typeof node !== 'object') continue;
            if (visited.has(node)) continue;
            visited.add(node);

            if (Array.isArray(node)) {
                for (const item of node) stack.push(item);
                continue;
            }

            for (const value of Object.values(node)) {
                if (typeof value === 'string' && /\/remote-jobs/i.test(value)) {
                    addListingUrl(nextUrls, value, currentUrl);
                } else if (value && typeof value === 'object') {
                    stack.push(value);
                }
            }
        }
    }

    return [...nextUrls];
}

function sleep(ms) {
    return new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
}

function isRetryableStatus(statusCode) {
    return statusCode === 403 || statusCode === 408 || statusCode === 429 || statusCode >= 500;
}

function retryDelayMs(attempt, response) {
    const retryAfter = Number(response?.headers?.get('retry-after'));
    if (Number.isFinite(retryAfter) && retryAfter > 0) return Math.min(retryAfter * 1000, 15000);
    return Math.min(1000 * 2 ** (attempt - 1), 8000) + Math.floor(Math.random() * 400);
}

async function requestWithRetry(url, options, label) {
    let lastError = null;
    for (let attempt = 1; attempt <= MAX_REQUEST_RETRIES; attempt++) {
        try {
            const response = await httpClient.fetch(url, options);
            if (isRetryableStatus(response.status) && attempt < MAX_REQUEST_RETRIES) {
                const wait = retryDelayMs(attempt, response);
                log.warning(`${label} returned HTTP ${response.status}; retry ${attempt}/${MAX_REQUEST_RETRIES} in ${wait}ms`);
                await sleep(wait);
                continue;
            }
            return response;
        } catch (error) {
            lastError = error;
            if (attempt < MAX_REQUEST_RETRIES) {
                const wait = retryDelayMs(attempt);
                log.warning(`${label} failed (${error.message}); retry ${attempt}/${MAX_REQUEST_RETRIES} in ${wait}ms`);
                await sleep(wait);
            }
        }
    }
    if (lastError) throw lastError;
    return null;
}

async function fetchListingPage(url) {
    const response = await requestWithRetry(url, {
        headers: {
            'Referer': 'https://www.google.com/',
        },
        timeout: 20000,
    }, `Listing ${url}`);

    if (!response || !response.ok) {
        throw new Error(`Request failed (${response?.status ?? 'no response'}) for ${url}`);
    }

    return response.text();
}

async function fetchDetailPageHtml(url) {
    if (detailFetchBlocked) return null;

    try {
        const response = await httpClient.fetch(url, {
            headers: {
                'Referer': 'https://www.flexjobs.com/remote-jobs',
            },
            timeout: 15000,
        });

        if (response.status === 401 || response.status === 403) {
            detailFetchBlocked = true;
            return null;
        }
        if (response.status >= 400) return null;

        const html = await response.text();
        if (!html) return null;
        return html;
    } catch {
        return null;
    }
}

async function enrichJobDescription(job) {
    if (!job?.url) return job;
    if (Date.now() >= detailEnrichDeadline) return job;
    const currentDescription = normalizeString(job.description_text);
    if (currentDescription && !isLikelyTruncatedDescription(currentDescription)) {
        return job;
    }

    const html = await fetchDetailPageHtml(job.url);
    if (!html) return job;

    detailDescriptionFetches++;
    const candidates = extractDescriptionFromDetailHtml(html);
    const best = chooseBetterDescription(currentDescription, candidates);
    if (!best) return job;

    detailDescriptionEnriched++;
    return {
        ...job,
        description_text: best,
        description_source: 'detail_page',
    };
}

log.info(`Starting API-first FlexJobs extraction. Target: ${results_wanted} results`);

knownBuildId = await readCachedBuildId();
if (knownBuildId) {
    log.info(`Using cached Next.js buildId: ${knownBuildId}`);
}

while (queue.length && savedCount < results_wanted && pagesVisited < (maxPagesPerList * startUrls.length)) {
    const currentUrl = queue.shift();
    pagesVisited++;

    log.info(`Fetching listing page ${pagesVisited}: ${currentUrl}`);

    let html = '';
    const payloads = [];

    if (knownBuildId) {
        const nextDataApiPayload = await fetchNextDataApiPayload(currentUrl, knownBuildId);
        if (nextDataApiPayload) payloads.push(nextDataApiPayload);
    }

    if (payloads.length === 0) {
        try {
            html = await fetchListingPage(currentUrl);
        } catch (error) {
            failedPageFetches++;
            log.warning(`Listing fetch failed (${error.message}).`);
        }
    }

    const $ = cheerio.load(html);

    if (html) {
        payloads.push(...extractEmbeddedJsonPayloads($, html));

        const embeddedBuildId = extractBuildIdFromText(html);
        if (embeddedBuildId) {
            await cacheBuildId(embeddedBuildId);
            if (payloads.length === 0) {
                const nextDataApiPayload = await fetchNextDataApiPayload(currentUrl, embeddedBuildId);
                if (nextDataApiPayload) payloads.push(nextDataApiPayload);
            }
        }

        if (!embeddedBuildId && payloads.length === 0) {
            log.warning(`Listing page ${pagesVisited} returned no Next.js data, likely a block page. Enable proxyConfiguration.useApifyProxy for cloud runs.`);
        }
    }

    if (payloads.length) payloadPages++;

    const jobsFromJson = [];
    const pageJobKeys = new Set();
    for (const payload of payloads) {
        const knownPathCandidates = extractKnownPathJobs(payload);
        const candidates = knownPathCandidates.length ? knownPathCandidates : collectJobObjects(payload);
        for (const candidate of candidates) {
            const normalized = normalizeJobRecord(candidate, currentUrl);
            if (normalized?.title || normalized?.url) {
                const localKey = buildJobKey(normalized);
                if (localKey && pageJobKeys.has(localKey)) continue;
                if (localKey) pageJobKeys.add(localKey);
                jobsFromJson.push(normalized);
            }
        }
    }

    const fallbackJobs = jobsFromJson.length ? [] : extractFallbackDomJobs($, currentUrl);
    const mergedJobs = [...jobsFromJson, ...fallbackJobs];

    const toPush = [];
    for (const job of mergedJobs) {
        if (!job) continue;
        const key = buildJobKey(job);
        if (!key) continue;

        if (seenJobKeys.has(key)) {
            duplicateCount++;
            continue;
        }

        const beforeCompactNulls = JSON.stringify(job).match(/:null/g)?.length || 0;
        const cleaned = compactObject(job);
        const afterCompactNulls = JSON.stringify(cleaned).match(/:null/g)?.length || 0;
        nullCleanedCount += Math.max(0, beforeCompactNulls - afterCompactNulls);

        if (!cleaned?.title && !cleaned?.url) continue;
        if (!isPublicJobUrl(String(cleaned?.url || ''))) continue;

        const enriched = await enrichJobDescription(cleaned);
        seenJobKeys.add(key);
        toPush.push(enriched);

        if (savedCount + toPush.length >= results_wanted) break;
    }

    if (toPush.length) {
        await Actor.pushData(toPush);
        savedCount += toPush.length;
        log.info(`Saved ${toPush.length} records from page. Total: ${savedCount}/${results_wanted}`);
    }

    const nextUrls = discoverNextPageUrls($, payloads, currentUrl);
    const numericNext = toPush.length > 0 ? discoverNumericNextPageUrl(currentUrl, maxPagesPerList) : null;
    if (numericNext) nextUrls.push(numericNext);
    let queuedFromDiscovery = 0;
    for (const nextUrl of nextUrls) {
        if (queued.has(nextUrl)) continue;
        queued.add(nextUrl);
        queue.push(nextUrl);
        queuedFromDiscovery++;
    }
    if (queuedFromDiscovery) {
        log.info(`Queued ${queuedFromDiscovery} additional listing URLs. Queue size: ${queue.length}`);
    }
}

if (savedCount === 0) {
    if (failedPageFetches > 0) {
        throw new Error(`No jobs collected: ${failedPageFetches} listing fetch(es) failed after ${MAX_REQUEST_RETRIES} attempts. The site likely blocked the requests or the listing contract changed.`);
    }
    if (payloadPages === 0) {
        throw new Error('No jobs collected: listing pages returned no Next.js data, likely a block page. Enable proxyConfiguration.useApifyProxy.');
    }
    log.warning('No matching jobs found on the supplied listings. The pages were reachable but contained no public job results.');
}

log.info(`Extraction complete. Saved: ${savedCount}`);
log.info(`Duplicates skipped: ${duplicateCount}`);
log.info(`Null fields cleaned: ${nullCleanedCount}`);
log.info(`Pages visited: ${pagesVisited}`);
log.info(`Pages with Next.js data: ${payloadPages}`);
log.info(`Failed listing fetches: ${failedPageFetches}`);
log.info(`Detail pages fetched for descriptions: ${detailDescriptionFetches}`);
log.info(`Descriptions enriched from detail pages: ${detailDescriptionEnriched}`);

await Actor.exit();
