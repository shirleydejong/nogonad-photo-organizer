import { NextRequest, NextResponse } from 'next/server';
import path from 'path';
import fs from 'fs/promises';
import { spawn } from 'child_process';
import { copyMetadataFromSourceToTarget } from '@/controllers/exiftool';
import { invalidateBatchExifCache } from '@/controllers/exif-batch-cache';

type ConvertAction = 'scan' | 'convert' | 'stop';
type ConvertTargetType = 'jpg-gainmap' | 'jxl';

interface ConvertRequestBody {
	action?: ConvertAction;
	folderPath?: string;
	fileName?: string;
	overwrite?: boolean;
	targetType?: ConvertTargetType;
	maxEdge?: number | null;
	sourceFileNames?: string[];
	jpgQuality?: number | null;
	jxlDistance?: number | null;
}

const activeConversionProcesses = new Map<string, ReturnType<typeof spawn>>();

interface ScanItem {
	fileName: string;
	targetFileName: string;
	targetExists: boolean;
	jpgExists: boolean;
}

function normalizeTargetType(value: unknown): ConvertTargetType {
	return value === 'jxl' ? 'jxl' : 'jpg-gainmap';
}

function normalizeMaxEdge(value: unknown): number | null {
	if(value == null || value === '') {
		return null;
	}

	const parsed = Number(value);
	if(!Number.isFinite(parsed)) {
		return null;
	}

	const normalized = Math.trunc(parsed);
	return normalized > 0 ? normalized : null;
}

function normalizeJpgQuality(value: unknown): number {
	const parsed = Number(value);
	if(!Number.isFinite(parsed)) {
		return 100;
	}

	return Math.min(100, Math.max(1, Math.round(parsed)));
}

function normalizeJxlDistance(value: unknown): number {
	const parsed = Number(value);
	if(!Number.isFinite(parsed)) {
		return 0.5;
	}

	return Math.min(3, Math.max(0, parsed));
}

function buildTargetFileName(fileName: string, targetType: ConvertTargetType, maxEdge: number | null): string {
	const parsed = path.parse(fileName);
	const suffix = maxEdge ? `-${maxEdge}px` : '';
	const targetExtension = targetType === 'jxl' ? '.jxl' : '.jpg';
	return `${parsed.name}${suffix}${targetExtension}`;
}

async function fileExists(filePath: string): Promise<boolean> {
	try {
		await fs.access(filePath);
		return true;
	} catch {
		return false;
	}
}

async function checkJxrconvertAvailability(): Promise<{ available: boolean; message?: string }> {
	return new Promise((resolve) => {
		const proc = spawn('jxrconvert', ['--help'], { windowsHide: true });
		let stderr = '';

		proc.stderr.on('data', (chunk) => {
			stderr += chunk.toString();
		});

		proc.on('error', (error: NodeJS.ErrnoException) => {
			if(error.code === 'ENOENT') {
				resolve({
					available: false,
					message: 'jxrconvert is not available in PATH. Install it to enable conversion.',
				});
				return;
			}

			resolve({
				available: false,
				message: error.message || 'Failed to run jxrconvert.',
			});
		});

		proc.on('close', (code) => {
			if(code === 0) {
				resolve({ available: true });
				return;
			}

			const message = stderr.trim() || `jxrconvert exited with code ${code}`;
			resolve({ available: false, message });
		});
	});
}

function buildJxrconvertArguments(
	targetType: ConvertTargetType,
	maxEdge: number | null,
	jpgQuality: number,
	jxlDistance: number
): string[] {
	const args: string[] = [];

	if(targetType === 'jpg-gainmap') {
		args.push(
			'--target', 'jpeg-gainmap',
			'--mode', 'process',
			'--gain-map-reconstruction', 'full',
			'--keep-exif',
			'--quality', String(jpgQuality)
		);
	} else {
		args.push(
			'--target', 'jxl-hlg',
			'--mode', 'process',
			'--gain-map-reconstruction', 'full',
			'--keep-exif',
			'--jxl-distance', String(jxlDistance)
		);
	}

	if(maxEdge) {
		args.push('--max-edge', String(maxEdge));
	}

	return args;
}

async function runJxrconvert(
	inputPath: string,
	outputPath: string,
	targetType: ConvertTargetType,
	maxEdge: number | null,
	jpgQuality: number,
	jxlDistance: number,
	jobKey: string
): Promise<void> {
	return new Promise((resolve, reject) => {
		const proc = spawn(
			'jxrconvert',
			[
				inputPath,
				outputPath,
				...buildJxrconvertArguments(targetType, maxEdge, jpgQuality, jxlDistance),
			],
			{ windowsHide: true }
	 );
	 activeConversionProcesses.set(jobKey, proc);

		let stderr = '';

		proc.stderr.on('data', (chunk) => {
			stderr += chunk.toString();
		});

		proc.on('error', (error: NodeJS.ErrnoException) => {
			if(error.code === 'ENOENT') {
				reject(new Error('jxrconvert is not available in PATH. Install it to enable conversion.'));
				return;
			}
			reject(error);
		});

		proc.on('close', (code) => {
			activeConversionProcesses.delete(jobKey);
			if(code !== 0) {
				const message = stderr.trim() || `jxrconvert exited with code ${code}`;
				reject(new Error(message));
				return;
			}

			resolve();
		});
	});
}

async function scanFolder(folderPath: string, sourceFileNames: string[] | undefined, targetType: ConvertTargetType, maxEdge: number | null): Promise<ScanItem[]> {
	let sourceNames: string[];

	if(sourceFileNames) {
		sourceNames = [...new Set(sourceFileNames)];
	} else {
		const dirEntries = await fs.readdir(folderPath, { withFileTypes: true });
		sourceNames = dirEntries
			.filter((entry) => entry.isFile())
			.map((entry) => entry.name)
			.sort((a, b) => a.localeCompare(b));
	}

	const result: ScanItem[] = [];

	for(const fileName of sourceNames) {
		const sourcePath = path.join(folderPath, fileName);
		if(!await fileExists(sourcePath)) {
			continue;
		}

		const targetFileName = buildTargetFileName(fileName, targetType, maxEdge);
		const targetPath = path.join(folderPath, targetFileName);
		const targetExists = await fileExists(targetPath);
		result.push({
			fileName,
			targetFileName,
			targetExists,
			jpgExists: targetExists,
		});
	}

	return result;
}

export async function POST(request: NextRequest) {
	try {
		const body = await request.json() as ConvertRequestBody;
		const { action, folderPath, fileName, overwrite = false, sourceFileNames } = body;

		if(!action || (action !== 'scan' && action !== 'convert' && action !== 'stop')) {
			return NextResponse.json({ error: 'Invalid action. Use "scan", "convert", or "stop".' }, { status: 400 });
		}

		if(!folderPath) {
			return NextResponse.json({ error: 'Folder path is required' }, { status: 400 });
		}

		if(action === 'stop') {
			const stoppedKeys: string[] = [];
			for(const [jobKey, proc] of activeConversionProcesses.entries()) {
				if(jobKey.startsWith(`${folderPath}|`) && (!fileName || jobKey === `${folderPath}|${fileName}`)) {
					stoppedKeys.push(jobKey);
					proc.kill();
				}
			}
			return NextResponse.json({
				success: true,
				stopped: stoppedKeys.length,
			});
		}

		const targetType = normalizeTargetType(body.targetType);
		const maxEdge = normalizeMaxEdge(body.maxEdge);
		const jpgQuality = normalizeJpgQuality(body.jpgQuality);
		const jxlDistance = normalizeJxlDistance(body.jxlDistance);

		if(body.maxEdge != null && maxEdge == null) {
			return NextResponse.json({ error: 'Invalid max edge. Use a positive number.' }, { status: 400 });
		}

		const toolStatus = await checkJxrconvertAvailability();

		if(action === 'scan') {
			const files = await scanFolder(folderPath, sourceFileNames, targetType, maxEdge);
			return NextResponse.json({
				success: true,
				targetType,
				maxEdge,
				jxrconvertAvailable: toolStatus.available,
				jxrconvertMessage: toolStatus.message ?? null,
				files,
			});
		}

		if(!toolStatus.available) {
			return NextResponse.json({
				success: false,
				jxrconvertAvailable: false,
				error: toolStatus.message ?? 'jxrconvert is not available.',
			}, { status: 503 });
		}

		if(!fileName) {
			return NextResponse.json({ error: 'File name is required for conversion' }, { status: 400 });
		}

		const sourcePath = path.join(folderPath, fileName);
		const sourceExists = await fileExists(sourcePath);
		if(!sourceExists) {
			return NextResponse.json({ error: `Source file not found: ${fileName}` }, { status: 404 });
		}

		const targetFileName = buildTargetFileName(fileName, targetType, maxEdge);
		const targetPath = path.join(folderPath, targetFileName);
		if(path.resolve(sourcePath) === path.resolve(targetPath)) {
			return NextResponse.json({
				success: false,
				code: 'SAME_SOURCE_AND_TARGET',
				fileName,
				error: 'Source and target are the same file. Enable resize or choose a different target format.',
			}, { status: 400 });
		}
		const targetExists = await fileExists(targetPath);

		if(targetExists && !overwrite) {
			return NextResponse.json({
				success: false,
				code: 'TARGET_EXISTS',
				fileName,
				targetFileName,
				error: `Target file already exists: ${targetFileName}`,
			}, { status: 409 });
		}

		await runJxrconvert(
			sourcePath,
			targetPath,
			targetType,
			maxEdge,
			jpgQuality,
			jxlDistance,
			`${folderPath}|${fileName}`
		);
		await copyMetadataFromSourceToTarget(sourcePath, targetPath);
		invalidateBatchExifCache(folderPath, 'default');

		return NextResponse.json({
			success: true,
			targetType,
			fileName,
			targetFileName,
			targetExists: true,
			jpgExists: true,
		});
	} catch (error) {
		console.error('JXL convert API error:', error);
		return NextResponse.json(
			{ error: error instanceof Error ? error.message : 'Unknown error' },
			{ status: 500 }
		);
	}
}
