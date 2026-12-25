import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HASH_VERSION, LEGACY_HEADERS } from '../../scripts/data/constants';
import { readDataset, writeDataset } from '../../scripts/data/dataset-file';
import { seedDataset } from '../../scripts/data/seed';
import type { MigratedData } from '../../scripts/data/types';

const OLDER = '2026-11-10T06:00:00.000Z';
const NEWER = '2026-12-25T13:00:00.000Z';

let root: string;
let live: string;
let local: string;

function product(id: string, removed: boolean) {
	const values: unknown[] = Array(LEGACY_HEADERS.length).fill(null);
	values[LEGACY_HEADERS.indexOf('Numero')] = id;
	values[LEGACY_HEADERS.indexOf('Nimi')] = `Tuote ${id}`;
	values[LEGACY_HEADERS.indexOf('Hinta')] = 10;
	values[LEGACY_HEADERS.indexOf('Tyyppi')] = 'oluet';
	return {
		values,
		hash: `hash-${id}`,
		priceHistory: [{ date: '2026-01-01', price: 10 }],
		...(removed ? { meta: { removedFromSelection: '2026-10-01' } } : {})
	};
}

async function write(dir: string, lastSynced: string, ids: string[], removed: string[] = []) {
	mkdirSync(dir, { recursive: true });
	const products = Object.fromEntries(
		[...ids, ...removed].map((id) => [id, product(id, removed.includes(id))])
	);
	const data = {
		schema: LEGACY_HEADERS,
		metadata: { LastUpdated: lastSynced, LastSynced: lastSynced, HashVersion: HASH_VERSION },
		products
	} as unknown as MigratedData;
	await writeDataset(data, join(dir, 'data.json'), join(dir, 'hashes.json'));
	await Bun.write(join(dir, 'availability.json'), '{}');
}

/** Serves `live` like the site does, with hashes.json under data/ */
const download = async (servedPath: string) =>
	new Response(Bun.file(join(live, servedPath.replace('data/', ''))));

async function read(dir: string) {
	const data = await readDataset(join(dir, 'data.json'), join(dir, 'hashes.json'));
	return { products: data?.products ?? {}, lastSynced: data?.metadata?.LastSynced };
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), 'seed-test-'));
	live = join(root, 'live');
	local = join(root, 'local');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('seedDataset', () => {
	it('fills an empty folder with the live dataset, hashes and removed products included', async () => {
		await write(live, NEWER, ['1', '2'], ['3']);
		expect(await seedDataset(local, download)).toEqual({ seeded: true, lastSynced: NEWER });
		const { products } = await read(local);
		expect(Object.keys(products).sort()).toEqual(['1', '2', '3']);
		expect(products['1']).toMatchObject({ hash: 'hash-1' });
		expect(await Bun.file(join(local, 'availability.json')).exists()).toBe(true);
	});

	it('replaces an older local dataset', async () => {
		await write(live, NEWER, ['1', '2']);
		await write(local, OLDER, ['1']);
		expect((await seedDataset(local, download)).seeded).toBe(true);
		expect(Object.keys((await read(local)).products)).toEqual(['1', '2']);
	});

	it('keeps a local dataset that was synced later', async () => {
		await write(live, OLDER, ['1']);
		await write(local, NEWER, ['1', '2']);
		expect(await seedDataset(local, download)).toEqual({ seeded: false, lastSynced: NEWER });
		expect(Object.keys((await read(local)).products)).toEqual(['1', '2']);
	});

	it('replaces a newer local dataset that has lost its removed products', async () => {
		await write(live, OLDER, ['1']);
		await write(local, NEWER, ['1'], ['3']);
		rmSync(join(local, 'data-removed.json'));
		expect((await seedDataset(local, download)).seeded).toBe(true);
	});

	it('leaves the local files alone when a download fails', async () => {
		await write(live, NEWER, ['1', '2']);
		await write(local, OLDER, ['1']);
		const failing = async (servedPath: string) =>
			servedPath === 'data/hashes.json'
				? new Response('', { status: 503 })
				: await download(servedPath);
		await expect(seedDataset(local, failing)).rejects.toThrow('503');
		expect((await read(local)).lastSynced).toBe(OLDER);
	});

	it('leaves the local files alone when the live files are from different deploys', async () => {
		await write(live, NEWER, ['1'], ['3']);
		await write(join(root, 'previous'), OLDER, ['1', '3']);
		await write(local, OLDER, ['1']);
		const mixed = async (servedPath: string) =>
			servedPath === 'data-removed.json'
				? new Response(Bun.file(join(root, 'previous', servedPath)))
				: await download(servedPath);
		await expect(seedDataset(local, mixed)).rejects.toThrow('removed products');
		expect((await read(local)).lastSynced).toBe(OLDER);
	});
});
