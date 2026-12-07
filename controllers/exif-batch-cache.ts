import { createHash } from 'crypto';
import path from 'path';
import { readdir, stat } from 'fs/promises';
import config from '@/config';
import { getBatchExifJson } from '@/controllers/exiftool';

type ExifMode = 'default' | 'raw';

interface SnapshotResult {
	snapshotHash: string;
	hasRawFolder: boolean;
	rawFolderPath: string | null;
	rawImageCount: number;
}

interface CacheEntry {
	cacheToken: string;
	snapshotHash: string;
	exifData: any[];
	fileCount: number;
	hasRawFolder: boolean | null;
	rawFolderPath: string | null;
}

interface CachedBatchResult {
	cacheToken: string;
	notModified: boolean;
	exifData: any[];
	fileCount: number;
	hasRawFolder: boolean | null;
	rawFolderPath: string | null;
}

const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<CacheEntry>>();

function cacheKey(folderPath: string, mode: ExifMode): string {
	return `${mode}:${folderPath.toLowerCase()}`;
}

function hashParts(parts: string[]): string {
	const hash = createHash('sha1');
	for(const part of parts) {
		hash.update(part);
		hash.update('\n');
	}
	return hash.digest('hex');
}

function isDefaultRelevantFile(fileName: string): boolean {
	const ext = path.extname(fileName).toLowerCase();
	return config.SUPPORTED_EXTENSIONS.includes(ext) || ext === '.xmp';
}

function isRawRelevantFile(fileName: string): boolean {
	const ext = path.extname(fileName).toLowerCase();
	return config.RAW_EXTENSIONS.includes(ext) || ext === '.xmp';
}

async function buildSnapshot(folderPath: string, mode: ExifMode): Promise<SnapshotResult> {
	const dirEntries = await readdir(folderPath, { withFileTypes: true });

	if(mode === 'raw') {
		const rawFolder = dirEntries.find(
			(entry) => entry.isDirectory() && entry.name.toLowerCase() === config.RAW_FOLDER.toLowerCase()
		);

		if(!rawFolder) {
			return {
				snapshotHash: hashParts(['raw:none']),
				hasRawFolder: false,
				rawFolderPath: null,
				rawImageCount: 0,
			};
		}

		const rawFolderPath = path.join(folderPath, rawFolder.name);
		const rawEntries = await readdir(rawFolderPath, { withFileTypes: true });
		const relevantFiles = rawEntries.filter((entry) => entry.isFile() && isRawRelevantFile(entry.name));

		const snapshotParts = await Promise.all(
			relevantFiles.map(async(entry) => {
				const filePath = path.join(rawFolderPath, entry.name);
				const metadata = await stat(filePath);
				return `${entry.name}|${metadata.size}|${metadata.mtimeMs}`;
			})
		);

		snapshotParts.sort((a, b) => a.localeCompare(b));

		const rawImageCount = relevantFiles.filter((entry) =>
			config.RAW_EXTENSIONS.includes(path.extname(entry.name).toLowerCase())
		).length;

		return {
			snapshotHash: hashParts(['raw', rawFolder.name.toLowerCase(), ...snapshotParts]),
			hasRawFolder: true,
			rawFolderPath,
			rawImageCount,
		};
	}

	const relevantFiles = dirEntries.filter((entry) => entry.isFile() && isDefaultRelevantFile(entry.name));
	const snapshotParts = await Promise.all(
		relevantFiles.map(async(entry) => {
			const filePath = path.join(folderPath, entry.name);
			const metadata = await stat(filePath);
			return `${entry.name}|${metadata.size}|${metadata.mtimeMs}`;
		})
	);
	snapshotParts.sort((a, b) => a.localeCompare(b));

	const rawFolder = dirEntries.find(
		(entry) => entry.isDirectory() && entry.name.toLowerCase() === config.RAW_FOLDER.toLowerCase()
	);

	return {
		snapshotHash: hashParts(['default', ...snapshotParts]),
		hasRawFolder: Boolean(rawFolder),
		rawFolderPath: rawFolder ? path.join(folderPath, rawFolder.name) : null,
		rawImageCount: 0,
	};
}

function filterRawBatchData(rawExifData: any[]): any[] {
	const filtered = rawExifData
		.filter((data) => {
			if(!data.FileName) {return false;}
			const ext = path.extname(data.FileName).toLowerCase();
			return config.RAW_EXTENSIONS.includes(ext) || ext === '.xmp';
		});

	const xmpFiles = new Set(
		filtered
			.filter((data) => path.extname(data.FileName).toLowerCase() === '.xmp')
			.map((data) => path.parse(data.FileName).name.toLowerCase())
	);

	return filtered
		.map((data) => {
			const baseName = path.parse(data.FileName).name.toLowerCase();
			return {
				...data,
				hasXmp: xmpFiles.has(baseName),
			};
		})
		.filter((data, index, self) =>
			index === self.findIndex((item) =>
				path.parse(item.FileName).name.toLowerCase() === path.parse(data.FileName).name.toLowerCase()
			)
		);
}

async function loadEntry(folderPath: string, mode: ExifMode, snapshot: SnapshotResult): Promise<CacheEntry> {
	if(mode === 'raw') {
		if(!snapshot.hasRawFolder || !snapshot.rawFolderPath) {
			return {
				cacheToken: snapshot.snapshotHash,
				snapshotHash: snapshot.snapshotHash,
				exifData: [],
				fileCount: 0,
				hasRawFolder: false,
				rawFolderPath: null,
			};
		}

		const rawExifData = await getBatchExifJson(snapshot.rawFolderPath);
		const filteredExifData = filterRawBatchData(rawExifData);

		return {
			cacheToken: snapshot.snapshotHash,
			snapshotHash: snapshot.snapshotHash,
			exifData: filteredExifData,
			fileCount: snapshot.rawImageCount,
			hasRawFolder: true,
			rawFolderPath: snapshot.rawFolderPath,
		};
	}

	const exifData = await getBatchExifJson(folderPath);
	return {
		cacheToken: snapshot.snapshotHash,
		snapshotHash: snapshot.snapshotHash,
		exifData,
		fileCount: exifData.length,
		hasRawFolder: snapshot.hasRawFolder,
		rawFolderPath: snapshot.rawFolderPath,
	};
}

export async function getCachedBatchExif(
	folderPath: string,
	mode: ExifMode,
	ifToken?: string
): Promise<CachedBatchResult> {
	const key = cacheKey(folderPath, mode);
	const snapshot = await buildSnapshot(folderPath, mode);
	const cached = cache.get(key);

	if(cached && cached.snapshotHash === snapshot.snapshotHash) {
		const isNotModified = Boolean(ifToken && ifToken === cached.cacheToken);
		return {
			cacheToken: cached.cacheToken,
			notModified: isNotModified,
			exifData: isNotModified ? [] : cached.exifData,
			fileCount: cached.fileCount,
			hasRawFolder: cached.hasRawFolder,
			rawFolderPath: cached.rawFolderPath,
		};
	}

	let refreshPromise = inFlight.get(key);
	if(!refreshPromise) {
		refreshPromise = loadEntry(folderPath, mode, snapshot).then((entry) => {
			cache.set(key, entry);
			return entry;
		}).finally(() => {
			inFlight.delete(key);
		});
		inFlight.set(key, refreshPromise);
	}

	const entry = await refreshPromise;
	return {
		cacheToken: entry.cacheToken,
		notModified: false,
		exifData: entry.exifData,
		fileCount: entry.fileCount,
		hasRawFolder: entry.hasRawFolder,
		rawFolderPath: entry.rawFolderPath,
	};
}

export function invalidateBatchExifCache(folderPath: string, mode?: ExifMode) {
	const normalizedFolderPath = folderPath.toLowerCase();

	if(mode) {
		cache.delete(cacheKey(normalizedFolderPath, mode));
		inFlight.delete(cacheKey(normalizedFolderPath, mode));
		return;
	}

	for(const key of cache.keys()) {
		if(key.endsWith(`:${normalizedFolderPath}`)) {
			cache.delete(key);
		}
	}
	for(const key of inFlight.keys()) {
		if(key.endsWith(`:${normalizedFolderPath}`)) {
			inFlight.delete(key);
		}
	}
}
