const APIFY = "const f = globalThis.fixture;\nconst state = globalThis.state;\nexport const log = new Proxy({}, { get: () => () => {} });\nexport const Actor = {\n    init: async () => {},\n    isAtHome: () => false,\n    getInput: async () => f.input ?? {},\n    openKeyValueStore: async () => {\n        if (f.brokenCache) throw new Error('fixture cache unavailable');\n        return { getValue: async () => f.cacheValue ?? null, setValue: async () => {} };\n    },\n    pushData: async (items) => state.rows.push(...items),\n    exit: async ({ exitCode } = {}) => { if (exitCode) process.exitCode = exitCode; },\n    fail: async (message) => { state.failure = message; process.exitCode = 1; },\n};\nexport const Dataset = { pushData: Actor.pushData };";
const IMPIT = "const f = globalThis.fixture, state = globalThis.state;\nconst makeResponse = (body, status = 200) => ({\n    status, ok: status === 200, headers: new Headers({'content-type':'application/json'}),\n    text: async () => typeof body === 'string' ? body : JSON.stringify(body),\n});\nexport class Impit {\n    async fetch(url) {\n        state.requests.push(url);\n        if (url.includes('/_next/data/')) {\n            return { ...makeResponse(''), text: async () => { throw new Error('fixture stream interrupted'); } };\n        }\n        if (url.includes('/publicjobs/')) return makeResponse('', 404);\n        const payload = { props: { pageProps: { jobs: [{\n            id: 'fixture-1', title: 'Fixture role', company: 'Fixture Co',\n            url: 'https://www.flexjobs.com/publicjobs/fixture-1',\n        }] } } };\n        return makeResponse('<script id=\"__NEXT_DATA__\" type=\"application/json\">' +\n            JSON.stringify(payload) + '</script>');\n    }\n}";
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const actorFile = fileURLToPath(new URL('../src/main.js', import.meta.url));

function runFixture(fixture) {
    const preload = `
        import { registerHooks } from 'node:module';
        globalThis.fixture = ${JSON.stringify(fixture)};
        globalThis.state = { requests: [], rows: [] };
        const modules = new Map();
        const define = (name, source) => modules.set(name, 'data:text/javascript,' + encodeURIComponent(source));
        define('apify', ${JSON.stringify(APIFY)});
        define('impit', ${JSON.stringify(IMPIT)});
        define('tough-cookie', 'export class CookieJar { async getCookieString() { return ""; } }');
        registerHooks({ resolve(name, context, next) {
            return modules.has(name) ? { shortCircuit:true, url:modules.get(name) } : next(name, context);
        }});
        globalThis.fetch = async () => { throw new Error('Unexpected network request in fixture'); };
        process.on('exit', () => console.log('FIXTURE=' + JSON.stringify(globalThis.state)));
    `;
    const env = { PATH: process.env.PATH };
    const result = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(preload), actorFile], {
        encoding: 'utf8', env, timeout: 10000,
    });
    assert.ifError(result.error);
    const line = result.stdout.split('\n').find((entry) => entry.startsWith('FIXTURE='));
    assert.ok(line, result.stderr || result.stdout);
    return { ...JSON.parse(line.slice(8)), status: result.status, stderr: result.stderr };
}

const input = { results_wanted: 1, maxPagesPerList: 1, startUrls: ['https://www.flexjobs.com/remote-jobs'] };

test('failed Next.js response body falls back to listing HTML', () => {
    const result = runFixture({ input, cacheValue: 'fixture-build' });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.requests[0].includes('/_next/data/'));
    assert.equal(result.rows.length, 1);
    assert.equal(result.rows[0].title, 'Fixture role');
});

test('unavailable optional cache does not stop extraction', () => {
    const result = runFixture({ input, brokenCache: true });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.requests[0], input.startUrls[0]);
    assert.equal(result.rows.length, 1);
});
