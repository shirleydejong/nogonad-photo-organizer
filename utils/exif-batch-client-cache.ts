type ExifMode = 'default' | 'raw';

interface CacheEntry {
	cacheToken: string;
	exifData: any[];
}

interface ExifBatchResponse {
	success: boolean;
	exifData?: any[];
	cacheToken?: string;
	notModified?: boolean;
	error?: string;
}

const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<any[]>>();

function cacheKey(folderPath: string, mode: ExifMode): string {
	return `${mode}:${folderPath.toLowerCase()}`;
}

export async function getBatchExifData(folderPath: string, mode: ExifMode): Promise<any[]> {
	const key = cacheKey(folderPath, mode);
	const currentEntry = cache.get(key);
	const existingRequest = inFlight.get(key);
	if(existingRequest) {
		return existingRequest;
	}

	const request = (async() => {
		const params = new URLSearchParams({ folderPath });
		if(currentEntry?.cacheToken) {
			params.set('ifToken', currentEntry.cacheToken);
		}

		const response = await fetch(`/api/exif/batch/${mode}?${params.toString()}`);
		if(!response.ok) {
			const errorBody = await response.json().catch(() => null);
			throw new Error(errorBody?.error || `Could not load batch EXIF data (${mode})`);
		}

		const payload = await response.json() as ExifBatchResponse;
		if(!payload.success) {
			throw new Error(payload.error || `Could not load batch EXIF data (${mode})`);
		}

		const token = payload.cacheToken ?? currentEntry?.cacheToken ?? '';
		const isNotModified = Boolean(payload.notModified);
		if(isNotModified && currentEntry) {
			return currentEntry.exifData;
		}

		const exifData = Array.isArray(payload.exifData) ? payload.exifData : [];
		cache.set(key, {
			cacheToken: token,
			exifData,
		});
		return exifData;
	})().finally(() => {
		inFlight.delete(key);
	});

	inFlight.set(key, request);
	return request;
}

export function invalidateBatchExifData(folderPath: string, mode?: ExifMode) {
	const normalizedPath = folderPath.toLowerCase();
	if(mode) {
		const key = cacheKey(normalizedPath, mode);
		cache.delete(key);
		inFlight.delete(key);
		return;
	}

	for(const key of cache.keys()) {
		if(key.endsWith(`:${normalizedPath}`)) {
			cache.delete(key);
		}
	}
	for(const key of inFlight.keys()) {
		if(key.endsWith(`:${normalizedPath}`)) {
			inFlight.delete(key);
		}
	}
}
