/**
 * Downloads the live dataset into `static/`, so `bun run dev` syncs on top of it like CI does on
 * `gh-pages`: only products that changed since the last scheduled sync are fetched from Alko, and
 * the price history and removed products match production.
 *
 * The local files are kept when they were synced later than the live ones, or when the live ones
 * can't be downloaded or don't fit together. Never fails for that, so dev also starts offline from
 * what is there.
 *
 * Usage:
 *   bun run seed          # writes ./static/data.json and the files next to it
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { REMOVED_DATASET_FILE } from '../../src/lib/utils/catalog/datasetFile.ts';
import { readStoredDataset } from '../lib/stored-dataset.ts';
import { SITE_URL } from '../lib/stub.ts';
import { DATA_PATH } from './dataset-file.ts';
import { rehash } from './rehash.ts';
import type { MigratedData } from './types.ts';

const DOWNLOAD_TIMEOUT_MS = 30_000;

/**
 * Local file names and where the site serves them. data.json comes last, so an interrupted copy
 * can't leave a new one next to the previous removed products
 */
const FILES = [
	[REMOVED_DATASET_FILE, REMOVED_DATASET_FILE],
	['hashes.json', 'data/hashes.json'],
	['availability.json', 'availability.json'],
	['data.json', 'data.json']
] as const;

export type SeedResult = { seeded: boolean; lastSynced?: string };

type Download = (servedPath: string) => Promise<Response>;

const downloadFromSite: Download = (servedPath) =>
	fetch(`${SITE_URL}/${servedPath}`, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });

/** When the dataset in `dir` was synced, or undefined if there is none or it can't be used */
async function lastSyncedIn(dir: string): Promise<string | undefined> {
	const data = await readStoredDataset<MigratedData>(path.join(dir, 'data.json')).catch(() => null);
	return data?.metadata?.LastSynced;
}

/** Replaces the dataset in `dir` with the live one, unless the local one was synced later */
export async function seedDataset(
	dir: string,
	download: Download = downloadFromSite
): Promise<SeedResult> {
	const temp = await mkdtemp(path.join(tmpdir(), 'alkometriikka-seed-'));
	try {
		await Promise.all(
			FILES.map(async ([file, servedPath]) => {
				const response = await download(servedPath);
				if (!response.ok) throw new Error(`${servedPath}: ${response.status}`);
				// Parsed, so an error page or a cut-off download never replaces a good file
				await Bun.write(path.join(temp, file), JSON.stringify(await response.json()));
			})
		);
		// Throws if a deploy went out between the downloads and the removed products don't match
		const live = await readStoredDataset<MigratedData>(path.join(temp, 'data.json'));
		const lastSynced = live?.metadata?.LastSynced;
		if (!lastSynced) throw new Error('data.json has no LastSynced');

		const local = await lastSyncedIn(dir);
		if (local && Date.parse(local) >= Date.parse(lastSynced))
			return { seeded: false, lastSynced: local };

		for (const [file] of FILES)
			await Bun.write(path.join(dir, file), Bun.file(path.join(temp, file)));
		return { seeded: true, lastSynced };
	} finally {
		await rm(temp, { recursive: true, force: true });
	}
}

async function main() {
	const dir = path.dirname(DATA_PATH);
	try {
		const { seeded, lastSynced } = await seedDataset(dir);
		if (!seeded) {
			console.log(`ℹ️  Local dataset is already up to date (synced ${lastSynced}), keeping it.`);
			return;
		}
		console.log(`✅ Seeded ${dir}/ with the live dataset (synced ${lastSynced}).`);
	} catch (error) {
		console.warn(
			`⚠️  Couldn't load the live dataset, continuing with the files in ${dir}/:`,
			error instanceof Error ? error.message : error
		);
		return;
	}
	// The local code may have a newer schema or hashing than the deployed dataset
	await rehash();
}

if (import.meta.main) await main();
