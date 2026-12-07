import { NextRequest, NextResponse } from 'next/server';
import path from 'path';
import { access } from 'fs/promises';
import { enrichExifWithJxlInfo, getExifJson } from '@/controllers/exiftool';
import { getCachedBatchExif } from '@/controllers/exif-batch-cache';

/**
 * Batch parameter type: 'batch' for multiple files, 'single' for one file
 */
type BatchParam = 'batch' | 'single';

/**
 * Mode parameter type: 'default' for regular image files, 'raw' for RAW files in /raw subfolder
 */
type ModeParam = 'default' | 'raw';

/**
 * Returns a standardized error response in JSON format
 * @param error - Human-readable error message
 * @param batch - The batch parameter value for context
 * @param mode - The mode parameter value for context
 * @param status - HTTP status code (400, 404, 500, etc.)
 */
function jsonError(error: string, batch: string, mode: string, status: number) {
	return NextResponse.json(
		{ success: false, batch, mode, error },
		{ status }
	);
}

/**
 * Type guard to validate batch parameter
 */
function isBatchParam(value: string): value is BatchParam {
	return value === 'batch' || value === 'single';
}

/**
 * Type guard to validate mode parameter
 */
function isModeParam(value: string): value is ModeParam {
	return value === 'default' || value === 'raw';
}

/**
 * Unified EXIF data endpoint
 * 
 * Path parameters:
 * - :batch - 'batch' for multiple files or 'single' for one file
 * - :mode - 'default' for regular images in folderPath, or 'raw' for RAW files in a /raw subfolder
 * 
 * Query parameters:
 * - folderPath (required) - Base folder path to scan
 * - file/fileName (optional) - Specific filename when batch='single'
 * - ifToken (optional, batch only) - Client cache token for not-modified checks
 * 
 * Examples:
 * GET /api/exif/batch/default?folderPath=C:\Photos
 * GET /api/exif/batch/raw?folderPath=C:\Photos
 * GET /api/exif/single/default?folderPath=C:\Photos&file=photo.jpg
 */
export async function GET(
	request: NextRequest,
	{ params }: { params: Promise<{ batch: string; mode: string }> }
) {
	try {
		const { batch: rawBatch, mode: rawMode } = await params;
		const batch = rawBatch?.toLowerCase() ?? '';
		const mode = rawMode?.toLowerCase() ?? '';

		// Validate path parameters
		if(!isBatchParam(batch)) {
			return jsonError("Invalid batch. Use 'batch' or 'single'", batch, mode, 400);
		}

		if(!isModeParam(mode)) {
			return jsonError("Invalid mode. Use 'default' or 'raw'", batch, mode, 400);
		}

		// Extract query parameters
		const searchParams = request.nextUrl.searchParams;
		const folderPath = searchParams.get('folderPath') ?? '';
		const file = searchParams.get('file') ?? searchParams.get('fileName') ?? '';
		const ifToken = searchParams.get('ifToken') ?? '';

		// Validate required parameters
		if(!folderPath) {
			return jsonError('Folder path is required', batch, mode, 400);
		}

		try {
			await access(folderPath);
		} catch {
			return jsonError('Folder path does not exist', batch, mode, 400);
		}

		// RAW mode only works with batch processing
		if(batch === 'single' && mode === 'raw') {
			return jsonError('RAW mode only supports batch requests', batch, mode, 400);
		}

		// Handle RAW file mode: cache-aware extraction for files in /raw subfolder
		if(mode === 'raw') {
			const cached = await getCachedBatchExif(folderPath, 'raw', ifToken || undefined);

			return NextResponse.json({
				success: true,
				batch,
				mode,
				folderPath,
				hasRawFolder: cached.hasRawFolder,
				rawFolderPath: cached.rawFolderPath,
				fileCount: cached.fileCount,
				exifData: cached.exifData,
				cacheToken: cached.cacheToken,
				notModified: cached.notModified,
			});
		}

		// Handle batch mode: extract EXIF data from all image files in the folder
		if(batch === 'batch') {
			const cached = await getCachedBatchExif(folderPath, 'default', ifToken || undefined);

			return NextResponse.json({
				success: true,
				batch,
				mode,
				folderPath,
				hasRawFolder: cached.hasRawFolder,
				rawFolderPath: cached.rawFolderPath,
				fileCount: cached.fileCount,
				exifData: cached.exifData,
				cacheToken: cached.cacheToken,
				notModified: cached.notModified,
			});
		}

		// Handle single file mode: extract EXIF data from a specific file
		// Handle single file mode: extract EXIF data from a specific file
		if(!file) {
			return jsonError('Folder path and file are required', batch, mode, 400);
		}

		const filePath = path.join(folderPath, file);
		const fileExt = path.extname(file).toLowerCase();

		console.log('Extracting EXIF data from:', folderPath, file, filePath);

		// Extract EXIF metadata from the single file (getExifJson returns array, pop gets the single result)
		const baseExifData = (await getExifJson(filePath)).pop() ?? null;
		let exifData = baseExifData;

		if(baseExifData && fileExt === '.jxl') {
			try {
				exifData = await enrichExifWithJxlInfo(baseExifData, filePath);
			} catch (error) {
				console.warn('jxlinfo enrichment failed, using exiftool-only data:', {
					file,
					filePath,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}

		return NextResponse.json({
			success: true,
			batch,
			mode,
			folderPath,
			hasRawFolder: null,
			rawFolderPath: null,
			fileCount: exifData ? 1 : 0,
			exifData,
		});
	} catch (error) {
		// Log error and return standardized error response
		console.error('EXIF extraction error:', error);
		return jsonError(
			error instanceof Error ? error.message : 'Failed to extract EXIF data',
			'unknown',
			'unknown',
			500
		);
	}
}