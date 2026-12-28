import { afterEach, beforeEach, describe, expect, it, mock, setSystemTime } from 'bun:test';
import worker, { LookupBudget, type Env, type GtinEntry } from '../../workers/api/src/index';
import { isValidGtin } from '../../src/lib/utils/catalog/gtin';

const JAMESON = '5011007017965';

/** KV in memory, with the metadata kept like Cloudflare's */
function memoryKV(initial: Record<string, GtinEntry> = {}) {
	const store = new Map(
		Object.entries(initial).map(([ean, entry]) => [
			`gtin:${ean}`,
			{ value: entry.id, metadata: entry }
		])
	);
	return {
		store,
		async getWithMetadata(key: string) {
			const hit = store.get(key);
			return { value: hit?.value ?? null, metadata: hit?.metadata ?? null };
		},
		async put(key: string, value: string, options?: { metadata?: unknown }) {
			store.set(key, { value, metadata: options?.metadata as GtinEntry });
		},
		async list({ prefix = '', cursor }: { prefix?: string; cursor?: string } = {}) {
			// Pages of two, to exercise the cursor
			const names = [...store.keys()].filter((name) => name.startsWith(prefix)).sort();
			const start = cursor ? Number(cursor) : 0;
			const keys = names
				.slice(start, start + 2)
				.map((name) => ({ name, metadata: store.get(name)!.metadata }));
			const done = start + 2 >= names.length;
			return { keys, list_complete: done, cursor: done ? undefined : String(start + 2) };
		}
	};
}

function env(kv = memoryKV(), overrides: Partial<Env> = {}): Env {
	return { GTIN: kv, ALKO_API_KEY: 'app-key', EXPORT_TOKEN: 'secret', ...overrides } as Env;
}

/** The LOOKUP_BUDGET binding with one LookupBudget on in-memory storage */
function memoryBudget(used?: { day: string; count: number }) {
	const storage = new Map<string, unknown>(used ? [['used', used]] : []);
	const object = new LookupBudget({
		storage: {
			get: async <T>(key: string) => storage.get(key) as T | undefined,
			put: async (key: string, value: unknown) => void storage.set(key, value)
		}
	});
	return {
		storage,
		idFromName: (name: string) => name,
		get: () => ({ fetch: () => object.fetch() })
	};
}

const pending: Promise<unknown>[] = [];
const ctx = { waitUntil: (promise: Promise<unknown>) => void pending.push(promise) };

const BROWSER = 'Mozilla/5.0 (X11; Linux x86_64; rv:162.0) Gecko/20100101 Firefox/162.0';

/** A request from the site in a browser, unless `headers` says otherwise */
function get(path: string, headers: Record<string, string> = {}, e = env()) {
	const request = new Request(`https://api.alkometriikka.fi${path}`, {
		headers: { 'User-Agent': BROWSER, Origin: 'https://alkometriikka.fi', ...headers }
	});
	return worker.fetch(request, e, ctx);
}

const realFetch = globalThis.fetch;
let alko: ReturnType<typeof mock>;

function alkoAnswers(status: number, body: unknown = {}) {
	alko = mock(async () => new Response(JSON.stringify(body), { status }));
	globalThis.fetch = alko as unknown as typeof fetch;
}

beforeEach(() => alkoAnswers(200, { id: '200047', name: 'Jameson Single Pot Still' }));
afterEach(async () => {
	await Promise.all(pending.splice(0));
	globalThis.fetch = realFetch;
});

describe('isValidGtin', () => {
	it('accepts codes with a correct check digit', () => {
		expect(isValidGtin(JAMESON)).toBe(true);
		expect(isValidGtin('6412700709703')).toBe(true);
		expect(isValidGtin('0000064030302')).toBe(true);
		expect(isValidGtin('96385074')).toBe(true); // GTIN-8
	});

	it('rejects a wrong check digit, other lengths and non-digits', () => {
		expect(isValidGtin('5011007017964')).toBe(false);
		expect(isValidGtin('501100701796')).toBe(false);
		expect(isValidGtin('50110070179a5')).toBe(false);
		expect(isValidGtin('')).toBe(false);
	});
});

describe('GET /gtin/{ean}', () => {
	it('asks Alko once, stores the answer and serves it from KV after that', async () => {
		const kv = memoryKV();
		const e = env(kv);
		const first = await get(`/gtin/${JAMESON}`, {}, e);
		expect(first.status).toBe(200);
		expect(await first.json()).toEqual({ id: '200047' });
		expect(first.headers.get('Access-Control-Allow-Origin')).toBe('*');
		expect(alko).toHaveBeenCalledTimes(1);
		const [url, init] = alko.mock.calls[0] as [string, RequestInit];
		expect(url).toBe(`https://mobile-api.alko.fi/v1/products/gtin/${JAMESON}?lang=fi`);
		expect((init.headers as Record<string, string>)['x-api-key']).toBe('app-key');
		expect(kv.store.get(`gtin:${JAMESON}`)?.metadata.id).toBe('200047');

		const second = await get(`/gtin/${JAMESON}`, {}, e);
		expect(await second.json()).toEqual({ id: '200047' });
		expect(alko).toHaveBeenCalledTimes(1);
	});

	it('rechecks an old mapping in the background but answers from KV', async () => {
		const kv = memoryKV({ [JAMESON]: { id: '928201', seenAt: '2025-01-01T00:00:00.000Z' } });
		const response = await get(`/gtin/${JAMESON}`, {}, env(kv));
		expect(await response.json()).toEqual({ id: '928201' });
		await Promise.all(pending.splice(0));
		expect(alko).toHaveBeenCalledTimes(1);
		expect(kv.store.get(`gtin:${JAMESON}`)?.value).toBe('200047');
	});

	it('still answers when KV refuses the write', async () => {
		const kv = memoryKV();
		kv.put = async () => {
			throw new Error('KV put() limit exceeded for the day.');
		};
		const response = await get(`/gtin/${JAMESON}`, {}, env(kv));
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ id: '200047' });
	});

	it('rejects an invalid code without asking Alko', async () => {
		const response = await get('/gtin/5011007017964');
		expect(response.status).toBe(400);
		expect(alko).not.toHaveBeenCalled();
	});

	it('passes on a product Alko does not know as 404, without storing it', async () => {
		alkoAnswers(404);
		const kv = memoryKV();
		const response = await get(`/gtin/${JAMESON}`, {}, env(kv));
		expect(response.status).toBe(404);
		expect(kv.store.size).toBe(0);
	});

	it('answers 502 when Alko refuses the key or sends no product number', async () => {
		alkoAnswers(403, { error: 'Unauthorized' });
		expect((await get(`/gtin/${JAMESON}`)).status).toBe(502);
		alkoAnswers(200, { name: 'no id' });
		expect((await get(`/gtin/${JAMESON}`)).status).toBe(502);
	});

	it('rate limits lookups that would reach Alko', async () => {
		const limiter = { limit: async () => ({ success: false }) };
		const response = await get(
			`/gtin/${JAMESON}`,
			{},
			env(memoryKV(), { LOOKUP_LIMITER: limiter })
		);
		expect(response.status).toBe(429);
		expect(alko).not.toHaveBeenCalled();
	});

	describe('daily budget', () => {
		const NOON = new Date('2026-12-28T12:00:00.000Z');
		beforeEach(() => void setSystemTime(NOON));
		afterEach(() => void setSystemTime());

		it('stops new barcodes when used up, but still answers stored ones', async () => {
			const budget = memoryBudget({ day: '2026-12-28', count: LookupBudget.PER_DAY - 1 });
			const e = env(memoryKV(), { LOOKUP_BUDGET: budget });
			expect((await get(`/gtin/${JAMESON}`, {}, e)).status).toBe(200);

			const over = await get('/gtin/6412700709703', {}, e);
			expect(over.status).toBe(429);
			expect(await over.json()).toMatchObject({ error: 'daily_limit' });
			expect((await get(`/gtin/${JAMESON}`, {}, e)).status).toBe(200);
			expect(alko).toHaveBeenCalledTimes(1);
		});

		it('starts again on the next UTC day', async () => {
			const budget = memoryBudget({ day: '2026-12-27', count: LookupBudget.PER_DAY });
			const e = env(memoryKV(), { LOOKUP_BUDGET: budget });
			expect((await get(`/gtin/${JAMESON}`, {}, e)).status).toBe(200);
			expect(budget.storage.get('used')).toEqual({ day: '2026-12-28', count: 1 });
		});

		it('skips rechecks of old mappings when used up', async () => {
			const kv = memoryKV({ [JAMESON]: { id: '928201', seenAt: '2025-01-01T00:00:00.000Z' } });
			const budget = memoryBudget({ day: '2026-12-28', count: LookupBudget.PER_DAY });
			const response = await get(`/gtin/${JAMESON}`, {}, env(kv, { LOOKUP_BUDGET: budget }));
			expect(await response.json()).toEqual({ id: '928201' });
			await Promise.all(pending.splice(0));
			expect(alko).not.toHaveBeenCalled();
		});

		it('does not stop scans when the counter fails', async () => {
			const broken = {
				idFromName: (name: string) => name,
				get: () => ({
					fetch: async (): Promise<Response> => {
						throw new Error('Durable Object is overloaded');
					}
				})
			};
			const response = await get(
				`/gtin/${JAMESON}`,
				{},
				env(memoryKV(), { LOOKUP_BUDGET: broken })
			);
			expect(response.status).toBe(200);
		});
	});
});

describe('scripts', () => {
	const SCRIPTS = [
		'WineGuideCheck/1.0 (personal catalogue check)',
		'curl/8.14.1',
		'python-requests/2.28.1',
		'Python-urllib/3.9',
		'node',
		'',
		'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/159.0.0.0 Safari/537.36',
		'Mozilla/5.0 (Windows NT; Windows NT 10.0; en-US) WindowsPowerShell/5.1.19041.1'
	];
	const BROWSERS = [
		BROWSER,
		'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Mobile/15E148 Safari/604.1',
		'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/31.0 Chrome/148.0.0.0 Mobile Safari/537.36',
		'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Googlebot/2.1; +http://www.google.com/bot.html) Chrome/159.0.8154.58 Safari/537.36'
	];
	const stored = () =>
		env(memoryKV({ [JAMESON]: { id: '200047', seenAt: new Date().toISOString() } }));

	it.each(SCRIPTS)('asks "%s" to get in touch, even for a stored barcode', async (agent) => {
		for (const path of [`/gtin/${JAMESON}`, '/availability/100151']) {
			const response = await get(path, { 'User-Agent': agent }, stored());
			expect(response.status).toBe(429);
			const body = (await response.json()) as { error: string; message: string };
			expect(body.error).toBe('scripted_client');
			expect(body.message).toContain('contact@alkometriikka.fi');
		}
		expect(alko).not.toHaveBeenCalled();
	});

	it.each(BROWSERS)('answers "%s"', async (agent) => {
		const response = await get(`/gtin/${JAMESON}`, { 'User-Agent': agent }, stored());
		expect(response.status).toBe(200);
	});

	it.each([
		'',
		'null',
		'https://example.com',
		'http://alkometriikka.fi',
		'https://alkometriikka.fi.example.com',
		'https://notalkometriikka.fi',
		'https://other.alkometriikka.fi',
		'http://preview.alkometriikka.fi',
		'http://localhost.example.com'
	])('refuses a browser with the origin "%s"', async (origin) => {
		for (const path of [`/gtin/${JAMESON}`, '/availability/100151']) {
			const response = await get(path, { Origin: origin }, stored());
			expect(response.status).toBe(429);
			expect(await response.json()).toMatchObject({
				error: 'foreign_origin',
				message: expect.stringContaining('contact@alkometriikka.fi')
			});
		}
		expect(alko).not.toHaveBeenCalled();
	});

	it.each([
		'https://alkometriikka.fi',
		'https://preview.alkometriikka.fi',
		'http://localhost:5173',
		'http://localhost'
	])('answers the origin "%s"', async (origin) => {
		const response = await get(`/gtin/${JAMESON}`, { Origin: origin }, stored());
		expect(response.status).toBe(200);
	});

	it('lets the sync export with its token and no origin', async () => {
		const headers = { 'User-Agent': 'Bun/1.5.0', Origin: '', Authorization: 'Bearer secret' };
		expect((await get('/gtin/export', headers, stored())).status).toBe(200);
	});

	describe('with the lookup token', () => {
		const KILI = { 'User-Agent': 'Bun/1.4.3', Origin: '', Authorization: 'Bearer kili' };
		const withToken = (overrides: Partial<Env> = {}) =>
			env(memoryKV(), { LOOKUP_TOKEN: 'kili', ...overrides });

		it('looks a barcode up from a server that has no browser or origin', async () => {
			const known = await get(`/gtin/${JAMESON}`, KILI, withToken());
			expect(known.status).toBe(200);
			expect(await known.json()).toEqual({ id: '200047' });
			alkoAnswers(404);
			expect((await get(`/gtin/${JAMESON}`, KILI, withToken())).status).toBe(404);
		});

		it('refuses a wrong, missing or unset token as any script', async () => {
			for (const [authorization, e] of [
				['Bearer wrong', withToken()],
				['Bearer secret', withToken()], // the export's token
				['Bearer ', withToken()],
				['', withToken()],
				['Bearer kili', env()],
				['Bearer ', env()],
				['Bearer ', withToken({ LOOKUP_TOKEN: '' })]
			] as const) {
				const headers = { ...KILI, Authorization: authorization };
				const response = await get(`/gtin/${JAMESON}`, headers, e);
				expect(response.status).toBe(429);
				expect(await response.json()).toMatchObject({ error: 'scripted_client' });
			}
			expect(alko).not.toHaveBeenCalled();
		});

		it('keeps the rate limit and the daily budget', async () => {
			const limiter = { limit: mock(async (_: { key: string }) => ({ success: false })) };
			const headers = { ...KILI, 'CF-Connecting-IP': '192.0.2.1' };
			const limited = await get(
				`/gtin/${JAMESON}`,
				headers,
				withToken({ LOOKUP_LIMITER: limiter })
			);
			expect(limited.status).toBe(429);
			expect(await limited.json()).toMatchObject({ error: 'rate_limited' });
			expect(limiter.limit).toHaveBeenCalledWith({ key: '192.0.2.1' });

			const day = new Date().toISOString().slice(0, 10);
			const budget = memoryBudget({ day, count: LookupBudget.PER_DAY });
			const over = await get(`/gtin/${JAMESON}`, KILI, withToken({ LOOKUP_BUDGET: budget }));
			expect(over.status).toBe(429);
			expect(await over.json()).toMatchObject({ error: 'daily_limit' });
			expect(alko).not.toHaveBeenCalled();
		});

		it('opens neither store counts nor the export', async () => {
			expect((await get('/availability/100151', KILI, withToken())).status).toBe(429);
			expect((await get('/gtin/export', KILI, withToken())).status).toBe(401);
			expect(alko).not.toHaveBeenCalled();
		});
	});

	it('gives one that pretends to be a browser the same message at the rate limit', async () => {
		const limiter = { limit: async () => ({ success: false }) };
		const limited = env(memoryKV(), { LOOKUP_LIMITER: limiter, AVAILABILITY_LIMITER: limiter });
		for (const path of [`/gtin/${JAMESON}`, '/availability/100151']) {
			const response = await get(path, {}, limited);
			expect(response.status).toBe(429);
			expect(await response.json()).toMatchObject({
				error: 'rate_limited',
				message: expect.stringContaining('contact@alkometriikka.fi')
			});
		}
	});
});

describe('GET /gtin/export', () => {
	const entries = {
		[JAMESON]: { id: '200047', seenAt: '2026-11-05T22:00:00.000Z' },
		'6412700709703': { id: '300014', seenAt: '2026-11-05T22:01:00.000Z' },
		'4067700017802': { id: '927862', seenAt: '2026-11-05T22:02:00.000Z' }
	};

	it('lists every stored barcode across pages', async () => {
		const response = await get(
			'/gtin/export',
			{ Authorization: 'Bearer secret' },
			env(memoryKV(entries))
		);
		expect(response.status).toBe(200);
		const body = (await response.json()) as { entries: { ean: string; id: string }[] };
		expect(body.entries.map((entry) => [entry.ean, entry.id]).sort()).toEqual([
			['4067700017802', '927862'],
			[JAMESON, '200047'],
			['6412700709703', '300014']
		]);
	});

	it('needs the token', async () => {
		const e = env(memoryKV(entries));
		expect((await get('/gtin/export', {}, e)).status).toBe(401);
		expect((await get('/gtin/export', { Authorization: 'Bearer wrong' }, e)).status).toBe(401);
		const unset = env(memoryKV(entries), { EXPORT_TOKEN: '' });
		expect((await get('/gtin/export', { Authorization: 'Bearer ' }, unset)).status).toBe(401);
	});
});

describe('GET /availability/{id}', () => {
	/** caches.default in memory; ignores max-age, which the tests move past with the clock instead */
	function memoryCache() {
		const entries = new Map<string, Response>();
		return {
			entries,
			async match(request: Request) {
				return entries.get(request.url)?.clone();
			},
			async put(request: Request, response: Response) {
				entries.set(request.url, response.clone());
			}
		};
	}

	const ALKO_STORES = [
		{ id: '2102', count: 9, outletType: '1', storeName: 'Helsinki Kamppi', openHours: [] },
		{ id: '2256', count: 66, outletType: '1', storeName: 'Ulvila', openHours: [] },
		{ id: '9001', count: 3, outletType: '2', storeName: 'Noutopiste' },
		{ id: '2286', count: 0, outletType: '1', storeName: 'Empty' }
	];
	const START = new Date('2026-11-08T12:00:00.000Z');
	const realCaches = (globalThis as { caches?: unknown }).caches;
	let cache: ReturnType<typeof memoryCache>;

	beforeEach(() => {
		cache = memoryCache();
		(globalThis as { caches?: unknown }).caches = { default: cache };
		setSystemTime(START);
		alkoAnswers(200, ALKO_STORES);
	});
	afterEach(() => {
		(globalThis as { caches?: unknown }).caches = realCaches;
		setSystemTime();
	});

	const minutes = (n: number) => new Date(START.getTime() + n * 60_000);

	it('asks Alko, trims the answer to store counts and serves it from the cache after that', async () => {
		const first = await get('/availability/100151');
		expect(first.status).toBe(200);
		expect(first.headers.get('Access-Control-Allow-Origin')).toBe('*');
		expect(first.headers.get('Cache-Control')).toBe('public, max-age=300');
		expect(await first.json()).toEqual({
			fetchedAt: START.toISOString(),
			counts: { '2102': 9, '2256': 66 }
		});
		const [url, init] = alko.mock.calls[0] as [string, RequestInit];
		expect(url).toBe('https://www.alko.fi/api/product-api/availability/100151');
		expect((init.headers as Record<string, string>)['User-Agent']).toContain('Firefox');

		setSystemTime(minutes(12));
		const second = await get('/availability/100151');
		expect((await second.json()) as unknown).toMatchObject({ counts: { '2102': 9 } });
		// What's left of the 15 fresh minutes
		expect(second.headers.get('Cache-Control')).toBe('public, max-age=180');
		expect(alko).toHaveBeenCalledTimes(1);
	});

	it('serves stale counts while refreshing them in the background', async () => {
		await get('/availability/100151');
		alkoAnswers(200, [{ id: '2102', count: 4, outletType: '1' }]);
		setSystemTime(minutes(20));

		const stale = await get('/availability/100151');
		expect(await stale.json()).toEqual({
			fetchedAt: START.toISOString(),
			counts: { '2102': 9, '2256': 66 }
		});
		expect(stale.headers.get('Cache-Control')).toBe('public, max-age=60');
		await Promise.all(pending.splice(0));
		expect(alko).toHaveBeenCalledTimes(1);

		const refreshed = await get('/availability/100151');
		expect(await refreshed.json()).toEqual({
			fetchedAt: minutes(20).toISOString(),
			counts: { '2102': 4 }
		});
	});

	it('answers a product no store has, or Alko does not know, with no counts', async () => {
		alkoAnswers(200, []);
		const response = await get('/availability/999999');
		expect(response.status).toBe(200);
		expect(((await response.json()) as { counts: unknown }).counts).toEqual({});
	});

	it('answers 502 when Alko fails, and does not ask again for a minute', async () => {
		alkoAnswers(403, '');
		expect((await get('/availability/100151')).status).toBe(502);
		alkoAnswers(200, { not: 'a list' });
		expect((await get('/availability/100151')).status).toBe(502);
		expect(alko).not.toHaveBeenCalled();
	});

	it('keeps serving stale counts when Alko fails', async () => {
		await get('/availability/100151');
		alkoAnswers(500, '');
		setSystemTime(minutes(60));
		const response = await get('/availability/100151');
		expect(response.status).toBe(200);
		expect(((await response.json()) as { counts: unknown }).counts).toEqual({
			'2102': 9,
			'2256': 66
		});
	});

	it('rejects an invalid product number without asking Alko', async () => {
		expect((await get('/availability/12ab')).status).toBe(400);
		expect((await get('/availability/123456789')).status).toBe(400);
		expect(alko).not.toHaveBeenCalled();
	});

	it('rate limits only requests that would reach Alko', async () => {
		const limiter = { limit: mock(async () => ({ success: false })) };
		const limited = env(memoryKV(), { AVAILABILITY_LIMITER: limiter });
		expect((await get('/availability/100151', {}, limited)).status).toBe(429);
		expect(alko).not.toHaveBeenCalled();

		await get('/availability/100151');
		const cached = await get('/availability/100151', {}, limited);
		expect(cached.status).toBe(200);
		expect(limiter.limit).toHaveBeenCalledTimes(1);

		// Stale counts are still served over the limit, just not refreshed
		setSystemTime(minutes(20));
		expect((await get('/availability/100151', {}, limited)).status).toBe(200);
		expect(alko).toHaveBeenCalledTimes(1);
	});
});
