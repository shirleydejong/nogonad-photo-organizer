'use client';

import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useRouter } from 'next/navigation';
import { Header } from '@/components/header';
import { ConflictModal } from '@/components/conflict-modal';
import { FilterModal } from '@/components/filter-modal';
import { StatusModal } from '@/components/status-modal';
import { ExportModal } from '@/components/export-modal';
import { ImportModal } from '@/components/import-modal';
import { ImagePreviewContextLayer, useImagePreviewContext } from '@/components/image-preview-context';
import CONFIG from '@/config';
import { Icon } from '@/components/icon';
import { aggregateRatings } from '@/utils/ratings-aggregator';
import { getBatchExifData } from '@/utils/exif-batch-client-cache';
import { emptyGroupFilterData, fetchGroupFilterData, sanitizeSelectedGroupIds, type GroupRecord } from '@/utils/group-filters';
import { readFolderFilterState, saveFolderFilterState } from '@/utils/filter-session-state';

interface ImageData {
	fileName: string;
	thumbnailPath: string;
	originalPath: string;
}

interface Rating {
	id: string;
	rating: number | null;
	overRuleFileRating: boolean;
	createdAt: string;
}

type ListMode = 'conflicts' | 'convert';
type ConversionStatus = 'idle' | 'converting' | 'converted' | 'skipped' | 'error';
type OverwriteDecision = 'overwrite-one' | 'overwrite-all' | 'skip-one' | 'abort-all';
type ConvertTargetType = 'jpg-gainmap' | 'jxl';
/* eslint-disable-next-line no-unused-vars */
type OverwriteDecisionResolver = (...args: [OverwriteDecision]) => void;

interface ConvertFileState {
	targetExists: boolean;
	targetFileName: string;
	status: ConversionStatus;
	message?: string;
}

interface ConversionProgress {
	current: number;
	total: number;
	percentage: number;
}

const DEFAULT_CONVERT_TARGET: ConvertTargetType = 'jpg-gainmap';

export default function ListPage() {
	const router = useRouter();
	const [error, setError] = useState<string | null>(null);
	const [folderName, setFolderName] = useState<string | null>(null);
	const [imageFiles, setImageFiles] = useState<ImageData[]>([]);
	const [folderPath, setFolderPath] = useState<string>('');
	const [isLoading, setIsLoading] = useState<boolean>(true);
	const [loadProgress, setLoadProgress] = useState<number>(0);
	const [ratings, setRatings] = useState<Map<string, Rating | null>>(new Map());
	const [exifData, setExifData] = useState<Map<string, number | null>>(new Map()); // Map of fileId to EXIF Rating
	const [rawFiles, setRawFiles] = useState<Map<string, string>>(new Map()); // Map of fileId to RAW filename
	const [hasXmpMap, setHasXmpMap] = useState<Map<string, boolean>>(new Map()); // Map of fileId to hasXmp
	const [rawExifData, setRawExifData] = useState<Map<string, number | null>>(new Map()); // Map of fileId to RAW EXIF Rating
	const [selectedConflict, setSelectedConflict] = useState<{ fileName: string; exifRating: number; dbRating: number | null; newRating: number | null } | null>(null);
	const [showFilterModal, setShowFilterModal] = useState<boolean>(false);
	const [showUnrated, setShowUnrated] = useState<boolean>(true);
	const [selectedRatings, setSelectedRatings] = useState<Set<number>>(new Set([1, 2, 3, 4, 5]));
	const [availableGroups, setAvailableGroups] = useState<GroupRecord[]>([]);
	const [groupCounts, setGroupCounts] = useState<Map<string, number>>(new Map());
	const [imageGroupIdsByImageId, setImageGroupIdsByImageId] = useState<Map<string, Set<string>>>(new Map());
	const [selectedGroupIds, setSelectedGroupIds] = useState<Set<string>>(new Set());
	const [availableFileTypes, setAvailableFileTypes] = useState<string[]>([]);
	const [selectedFileTypes, setSelectedFileTypes] = useState<Set<string>>(new Set());
	const [showConflictsOnly, setShowConflictsOnly] = useState<boolean>(false);
	const [hasHydratedFilterState, setHasHydratedFilterState] = useState<boolean>(false);
	const [showExportModal, setShowExportModal] = useState<boolean>(false);
	const [showImportModal, setShowImportModal] = useState<boolean>(false);
	const [listMode, setListMode] = useState<ListMode>('conflicts');
	const [isConvertLoading, setIsConvertLoading] = useState<boolean>(false);
	const [isConverting, setIsConverting] = useState<boolean>(false);
	const [selectedConversionFiles, setSelectedConversionFiles] = useState<Set<string>>(new Set());
	const [convertFileState, setConvertFileState] = useState<Map<string, ConvertFileState>>(new Map());
	const [convertTargetType, setConvertTargetType] = useState<ConvertTargetType>(DEFAULT_CONVERT_TARGET);
	const [pendingConvertTargetType, setPendingConvertTargetType] = useState<ConvertTargetType>(DEFAULT_CONVERT_TARGET);
	const [convertResizeEnabled, setConvertResizeEnabled] = useState<boolean>(false);
	const [pendingConvertResizeEnabled, setPendingConvertResizeEnabled] = useState<boolean>(false);
	const [convertMaxEdgeInput, setConvertMaxEdgeInput] = useState<string>('');
	const [pendingConvertMaxEdgeInput, setPendingConvertMaxEdgeInput] = useState<string>('');
	const [jpgQualityInput, setJpgQualityInput] = useState<string>('90');
	const [pendingJpgQualityInput, setPendingJpgQualityInput] = useState<string>('90');
	const [jxlDistanceInput, setJxlDistanceInput] = useState<string>('0.5');
	const [pendingJxlDistanceInput, setPendingJxlDistanceInput] = useState<string>('0.5');
	const [isConvertSetupModalOpen, setIsConvertSetupModalOpen] = useState<boolean>(false);
	const [conversionProgress, setConversionProgress] = useState<ConversionProgress | null>(null);
	const isConversionStopRequestedRef = useRef<boolean>(false);
	const conversionAbortControllerRef = useRef<AbortController | null>(null);
	const currentConversionFileNameRef = useRef<string | null>(null);
	const [jxrconvertStatus, setJxrconvertStatus] = useState<{ checked: boolean; available: boolean; message: string | null }>({
		checked: false,
		available: false,
		message: null,
	});
	const [convertRunMessage, setConvertRunMessage] = useState<{ type: 'success' | 'error' | 'info'; text: string } | null>(null);
	const [overwriteTargetFileName, setOverwriteTargetFileName] = useState<string | null>(null);
	const overwriteDecisionResolverRef = useRef<OverwriteDecisionResolver | null>(null);

// Status modal state
	const [statusModal, setStatusModal] = useState<{
	isOpen: boolean;
	status: 'loading' | 'success' | 'error';
	message: string;
	errorDetails?: string;
}>({
	isOpen: false,
	status: 'loading',
	message: '',
});
	const imagePreview = useImagePreviewContext(imageFiles, folderPath);

// Load folder from localStorage on mount
	useEffect(() => {
		const activeFolder = localStorage.getItem('activeFolder');
		if(activeFolder) {
			loadFolder(activeFolder);
		} else {
			router.push('/select-folder');
		}
	}, [router]);

	useEffect(() => {
		if(!folderPath || !hasHydratedFilterState) {
			return;
		}

		saveFolderFilterState(
			folderPath,
			{
				showUnrated,
				selectedRatings,
				selectedGroupIds,
				selectedFileTypes,
				showConflictsOnly,
			},
			{
				availableGroups,
				availableFileTypes,
			}
		);
	}, [
		folderPath,
		hasHydratedFilterState,
		showUnrated,
		selectedRatings,
		selectedGroupIds,
		selectedFileTypes,
		showConflictsOnly,
		availableGroups,
		availableFileTypes,
	]);

	const loadGroupFilters = useCallback(async(normalizedPath: string) => {
		if(!normalizedPath) {
			const emptyData = emptyGroupFilterData();
			setAvailableGroups(emptyData.groups);
			setGroupCounts(emptyData.groupCounts);
			setImageGroupIdsByImageId(emptyData.imageGroupIdsByImageId);
			setSelectedGroupIds(new Set());
			return;
		}

		try {
			const groupFilterData = await fetchGroupFilterData(normalizedPath);
			setAvailableGroups(groupFilterData.groups);
			setGroupCounts(groupFilterData.groupCounts);
			setImageGroupIdsByImageId(groupFilterData.imageGroupIdsByImageId);
			setSelectedGroupIds((prev) => {
				const next = sanitizeSelectedGroupIds(prev, groupFilterData.groups);
				return next.size === prev.size ? prev : next;
			});
		} catch (groupErr) {
			console.error('Failed to load group filters:', groupErr);
			const emptyData = emptyGroupFilterData();
			setAvailableGroups(emptyData.groups);
			setGroupCounts(emptyData.groupCounts);
			setImageGroupIdsByImageId(emptyData.imageGroupIdsByImageId);
			setSelectedGroupIds(new Set());
		}
	}, []);

// Load folder and images
	async function loadFolder(path: string) {
		setIsLoading(true);
		setLoadProgress(0);
		setError(null);
		setHasHydratedFilterState(false);
		setConvertRunMessage(null);
		setSelectedConversionFiles(new Set());
		setConvertFileState(new Map());
		setJxrconvertStatus({ checked: false, available: false, message: null });

		try {
			const normalizedPath = path.replace(/\//g, '\\');
			const normalizedThumbPath = `${normalizedPath}\\${CONFIG.NPO_FOLDER}\\${CONFIG.THUMBNAILS_FOLDER}`;
			setFolderPath(normalizedPath);

		// Get the folder name from the path
			const parts = normalizedPath.split('\\');
			const lastPart = parts[parts.length - 1];
			setFolderName(lastPart || normalizedPath);

		// Get list of files (thumbnails should already exist)
			setLoadProgress(10);
			const startResponse = await fetch('/api/image', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ folderPath: normalizedPath, action: 'start' }),
			});

			if(!startResponse.ok) {
				const errorData = await startResponse.json();
				throw new Error(errorData.error || 'Could not load images');
			}

			const startData = await startResponse.json();

		// If no images found
			if(startData.total === 0) {
				setError('No images found in this folder');
				setIsLoading(false);
				return;
			}

			const files = startData.files as string[];
			const folderFileTypes = getAvailableFileTypes(files);
			setAvailableFileTypes(folderFileTypes);

			const folderFilterState = readFolderFilterState(normalizedPath, folderFileTypes);
			setShowUnrated(folderFilterState.showUnrated);
			setSelectedRatings(folderFilterState.selectedRatings);
			setSelectedGroupIds(folderFilterState.selectedGroupIds);
			setSelectedFileTypes(folderFilterState.selectedFileTypes);
			setShowConflictsOnly(folderFilterState.showConflictsOnly);

		// Create ImageData objects
			setLoadProgress(25);
			const imageData: ImageData[] = files.map((fileName) => {
				const encodedThumbPath = encodeURIComponent(getThumbnailFilename(fileName));
				const encodedPath = encodeURIComponent(fileName);
				return {
					fileName: fileName,
					thumbnailPath: `/api/image/${encodedThumbPath}?folderPath=${encodeURIComponent(normalizedThumbPath)}&fileName=${encodedThumbPath}`,
					originalPath: `/api/image/${encodedPath}?folderPath=${encodeURIComponent(normalizedPath)}&fileName=${encodedPath}`,
				};
			});

			setImageFiles(imageData);

		// Load batch EXIF data (cache-aware API)
			setLoadProgress(40);
			let batchExifData: any[] = [];
			try {
				batchExifData = await getBatchExifData(normalizedPath, 'default');
			} catch (exifErr) {
				console.error('Failed to load batch EXIF data:', exifErr);
			}

		// Create a map of fileId -> EXIF Rating for quick lookup in conflict detection
			const exifDataMap = new Map<string, number | null>();
			for(const exifFile of batchExifData) {
				if(exifFile.FileName && exifFile.Rating != null) {
					const fileId = getFileId(exifFile.FileName);
					exifDataMap.set(fileId, exifFile.Rating);
				}
			}
			setExifData(exifDataMap);

		// Fetch DB ratings for this folder
			setLoadProgress(55);
			try {
				const ratingsResponse = await fetch(`/api/ratings?folderPath=${encodeURIComponent(normalizedPath)}`);

				if(ratingsResponse.ok) {
					const ratingsData = await ratingsResponse.json();
					if(ratingsData.success && ratingsData.ratings) {
						const ratingsMap = new Map<string, Rating | null>();
						for(const rating of ratingsData.ratings) {
							ratingsMap.set(rating.id, rating);
						}
						setRatings(ratingsMap);
					}
				}
			} catch (ratingErr) {
				console.error('Failed to fetch ratings:', ratingErr);
			}

		// Fetch RAW files from raw subfolder
			setLoadProgress(75);
			setRawFiles(new Map());
			setHasXmpMap(new Map());
			setRawExifData(new Map());
			try {
				const rawExifBatch = await getBatchExifData(normalizedPath, 'raw');
				const rawFilesMap = new Map<string, string>();
				const xmpMap = new Map<string, boolean>();
				const rawExifDataMap = new Map<string, number | null>();

				for(const rawFile of rawExifBatch) {
					if(rawFile.FileName) {
						const fileId = getFileId(rawFile.FileName);
						rawFilesMap.set(fileId, rawFile.FileName);
						if(rawFile.hasXmp !== undefined) {
							xmpMap.set(fileId, rawFile.hasXmp);
						}
						if(rawFile.Rating != null) {
							rawExifDataMap.set(fileId, rawFile.Rating);
						}
					}
				}

				setRawFiles(rawFilesMap);
				setHasXmpMap(xmpMap);
				setRawExifData(rawExifDataMap);
			} catch (rawErr) {
				console.error('Failed to fetch RAW files:', rawErr);
			}

			setLoadProgress(85);
			await loadGroupFilters(normalizedPath);
			await loadConvertData(normalizedPath, convertTargetType, convertResizeEnabled ? convertMaxEdgeInput : '');
			setHasHydratedFilterState(true);

			setLoadProgress(95);
			setIsLoading(false);

		} catch (e: any) {
			console.error('Error:', e);
			setError(e.message || 'Could not load folder.');
			setIsLoading(false);
		}
	}

	function getThumbnailFilename(filename: string): string {
		const lastDot = filename.lastIndexOf('.');
		if(lastDot === -1) {return filename + '-thumb';}
		return filename.substring(0, lastDot) + '-thumb' + filename.substring(lastDot);
	}

	function getFileId(filename: string): string {
		const lastDot = filename.lastIndexOf('.');
		if(lastDot === -1) {return filename;}
		return filename.substring(0, lastDot);
	}

	function getFileTypeLabel(filename: string): string {
		const lastDot = filename.lastIndexOf('.');
		if(lastDot === -1) {return '' ;}
		const extension = filename.substring(lastDot + 1).toLowerCase();
		if(!extension) {return '' ;}
		if(extension === 'jpg' || extension === 'jpeg') {return 'JPEG';}
		return extension.toUpperCase();
	}

	function getAvailableFileTypes(fileNames: string[]): string[] {
		const unique = new Set<string>();
		for(const fileName of fileNames) {
			const type = getFileTypeLabel(fileName);
			if(type) {
				unique.add(type);
			}
		}
		return Array.from(unique).sort((a, b) => a.localeCompare(b));
	}

	function isJxlFile(fileName: string): boolean {
		return fileName.toLowerCase().endsWith('.jxl');
	}

	function parseMaxEdgeInput(value: string): number | null {
		const trimmed = value.trim();
		if(!trimmed) {
			return null;
		}

		const parsed = Number(trimmed);
		if(!Number.isFinite(parsed)) {
			return null;
		}

		const normalized = Math.trunc(parsed);
		return normalized > 0 ? normalized : null;
	}

	function parseJpgQualityInput(value: string): number | null {
		const parsed = Number(value);
		if(!Number.isFinite(parsed)) {
			return null;
		}
		return parsed >= 1 && parsed <= 100 ? Math.round(parsed) : null;
	}

	function parseJxlDistanceInput(value: string): number | null {
		const parsed = Number(value);
		if(!Number.isFinite(parsed)) {
			return null;
		}
		return parsed >= 0 && parsed <= 3 ? parsed : null;
	}

	const loadConvertData = useCallback(async(
		currentFolderPath: string,
		targetType: ConvertTargetType,
		maxEdgeInput: string,
		sourceFileNames?: string[]
	) => {
		if(!currentFolderPath) {
			return;
		}

		const parsedMaxEdge = parseMaxEdgeInput(maxEdgeInput);

		setIsConvertLoading(true);
		try {
			const response = await fetch('/api/jxl-convert', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					action: 'scan',
					folderPath: currentFolderPath,
					targetType,
					maxEdge: parsedMaxEdge,
					sourceFileNames,
				}),
			});

			const data = await response.json();
			if(!response.ok || !data.success) {
				setJxrconvertStatus({
					checked: true,
					available: false,
					message: data.error || 'Failed to load conversion data.',
				});
				setConvertFileState(new Map());
				setSelectedConversionFiles(new Set());
				return;
			}

			setJxrconvertStatus({
				checked: true,
				available: Boolean(data.jxrconvertAvailable),
				message: data.jxrconvertAvailable ? null : (data.jxrconvertMessage || 'jxrconvert is not available in PATH.'),
			});

			const scannedFiles = Array.isArray(data.files)
				? data.files as Array<{ fileName: string; targetFileName: string; targetExists: boolean; jpgExists?: boolean }>
				: [];
			setConvertFileState((prev) => {
				const next = new Map<string, ConvertFileState>();
				for(const item of scannedFiles) {
					const previousState = prev.get(item.fileName);
					next.set(item.fileName, {
						targetExists: item.targetExists ?? Boolean(item.jpgExists),
						targetFileName: item.targetFileName ?? '',
						status: previousState?.status ?? 'idle',
						message: previousState?.message,
					});
				}
				return next;
			});
			setSelectedConversionFiles((prev) => {
				const next = new Set<string>();
				const allowed = new Set(scannedFiles.map((item) => item.fileName));
				for(const fileName of prev) {
					if(allowed.has(fileName)) {
						next.add(fileName);
					}
				}
				return next;
			});
		} catch (err) {
			console.error('Failed to load conversion data:', err);
			setJxrconvertStatus({
				checked: true,
				available: false,
				message: err instanceof Error ? err.message : 'Failed to load conversion data.',
			});
			setConvertFileState(new Map());
			setSelectedConversionFiles(new Set());
		} finally {
			setIsConvertLoading(false);
		}
	}, []);

	function shouldShowImage(fileName: string): boolean {
		const fileId = getFileId(fileName);
		const ratingData = ratings.get(fileId);
		const currentRating = ratingData?.rating ?? null;
		const fileType = getFileTypeLabel(fileName);

		if(availableFileTypes.length > 0 && !selectedFileTypes.has(fileType)) {
			return false;
		}

	// Check if conflicts-only filter is enabled
		if(showConflictsOnly) {
			const hasConflict = hasRatingConflict(fileName) || hasJpgRawMismatch(fileName) || hasRawRatingConflict(fileName);
			if(!hasConflict) {
				return false;
			}
		}

		let matchesRating = false;

	// If no rating and showUnrated is true, show it
		if(currentRating === null && showUnrated) {
			matchesRating = true;
		}

	// If has rating and it's in selectedRatings, show it
		if(currentRating !== null && selectedRatings.has(currentRating)) {
			matchesRating = true;
		}

		if(!matchesRating) {
			return false;
		}

	// No selected groups keeps existing behavior.
		if(selectedGroupIds.size === 0) {
			return true;
		}

		const imageGroups = imageGroupIdsByImageId.get(fileId);
		if(!imageGroups || imageGroups.size === 0) {
			return false;
		}

		for(const groupId of selectedGroupIds) {
			if(imageGroups.has(groupId)) {
				return true;
			}
		}

		return false;
	}

	const updateRatingInDatabase = useCallback(async(fileName: string, rating: number | null) => {
		try {
			const response = await fetch('/api/ratings', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					fileName,
					rating,
					folderPath,
					overRuleFileRating: false,
				}),
			});

			if(response.ok) {
				const fileId = getFileId(fileName);
				setRatings(prev => {
					const newMap = new Map(prev);
					newMap.set(fileId, { id: fileId, rating, overRuleFileRating: false, createdAt: new Date().toISOString() });
					return newMap;
				});
			}
		} catch (err) {
			console.error('Failed to update rating:', err);
		}
	}, [folderPath]);

	const handleUseExifRating = useCallback(async() => {
		if(!selectedConflict) {return;}
		try {
			await updateRatingInDatabase(selectedConflict.fileName, selectedConflict.exifRating);
			setSelectedConflict(null);
		} catch (err) {
			console.error('Failed to use EXIF rating:', err);
		}
	}, [selectedConflict, updateRatingInDatabase]);

	const handleUseNewRating = useCallback(async() => {
		if(!selectedConflict || selectedConflict.newRating === null) {return;}
		try {
			const response = await fetch('/api/ratings', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					fileName: selectedConflict.fileName,
					rating: selectedConflict.newRating,
					folderPath,
					overRuleFileRating: true,
				}),
			});

			if(response.ok) {
				const fileId = getFileId(selectedConflict.fileName);
				setRatings(prev => {
					const newMap = new Map(prev);
					newMap.set(fileId, { id: fileId, rating: selectedConflict.newRating, overRuleFileRating: true, createdAt: new Date().toISOString() });
					return newMap;
				});
				setSelectedConflict(null);
			}
		} catch (err) {
			console.error('Failed to use new rating:', err);
		}
	}, [selectedConflict, folderPath]);

	const handleUseDatabaseRating = useCallback(async() => {
		if(!selectedConflict) {return;}
		try {
			const response = await fetch('/api/ratings', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					fileName: selectedConflict.fileName,
					rating: selectedConflict.dbRating,
					folderPath,
					overRuleFileRating: true,
				}),
			});

			if(response.ok) {
				const fileId = getFileId(selectedConflict.fileName);
				setRatings(prev => {
					const newMap = new Map(prev);
					newMap.set(fileId, { id: fileId, rating: selectedConflict.dbRating, overRuleFileRating: true, createdAt: new Date().toISOString() });
					return newMap;
				});
				setSelectedConflict(null);
			}
		} catch (err) {
			console.error('Failed to use database rating:', err);
		}
	}, [selectedConflict, folderPath]);

	const handleIgnoreConflict = useCallback(() => {
		setSelectedConflict(null);
	}, []);

	const handleExportRatings = useCallback((filename: string, prefix: string) => {
		try {
			const exportData: Array<{ id: string; rating: number | null }> = [];

			ratings.forEach((rating, id) => {
				if(rating && rating.rating !== null) {
					const exportId = prefix ? `${prefix}${id}` : id;
					exportData.push({
						id: exportId,
						rating: rating.rating
					});
				}
			});

			const jsonString = JSON.stringify(exportData, null, 2);
			const blob = new Blob([jsonString], { type: 'application/json' });
			const url = URL.createObjectURL(blob);
			const link = document.createElement('a');
			link.href = url;
			link.download = `${filename}.json`;
			document.body.appendChild(link);
			link.click();
			document.body.removeChild(link);
			URL.revokeObjectURL(url);
		} catch (err) {
			console.error('Failed to export ratings:', err);
			setStatusModal({
				isOpen: true,
				status: 'error',
				message: 'Failed to export ratings',
				errorDetails: err instanceof Error ? err.message : 'Unknown error',
			});
		}
	}, [ratings]);

	const handleImportRatings = useCallback(async(file: File) => {
		try {
			setStatusModal({
				isOpen: true,
				status: 'loading',
				message: 'Importing ratings…',
			});
			setShowImportModal(false);

			const fileContent = await file.text();
			const jsonData = JSON.parse(fileContent) as Array<{ id: string; rating: number | null }>;

			if(!Array.isArray(jsonData)) {
				throw new Error('JSON file must contain an array of ratings');
			}

			let importedCount = 0;
			let skippedCount = 0;

			for(const item of jsonData) {
				if(!item.id || item.rating === undefined) {
					continue;
				}

			// Check if rating already exists in database
				const existingRating = ratings.get(item.id);
				if(existingRating && existingRating.rating !== null) {
					skippedCount++;
					continue;
				}

			// Import the rating
				const response = await fetch('/api/ratings', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({
						fileName: `${item.id}.jpg`,
						rating: item.rating,
						folderPath,
						overRuleFileRating: false,
					}),
				});

				if(response.ok) {
					importedCount++;
				// Update local state
					setRatings(prev => {
						const newMap = new Map(prev);
						newMap.set(item.id, {
							id: item.id,
							rating: item.rating,
							overRuleFileRating: false,
							createdAt: new Date().toISOString()
						});
						return newMap;
					});
				}
			}

			setStatusModal({
				isOpen: true,
				status: 'success',
				message: `Import complete: ${importedCount} ratings imported${skippedCount > 0 ? `, ${skippedCount} skipped (already in database)` : ''}`,
			});
		} catch (err) {
			console.error('Failed to import ratings:', err);
			setStatusModal({
				isOpen: true,
				status: 'error',
				message: 'Failed to import ratings',
				errorDetails: err instanceof Error ? err.message : 'Unknown error',
			});
		}
	}, [ratings, folderPath]);

	function renderRatingStars(fileName: string) {
		const fileId = getFileId(fileName);
		const ratingData = ratings.get(fileId);
		const currentRating = ratingData?.rating ?? null;

		return (
			<div className="flex gap-1">
				{[1, 2, 3, 4, 5].map((star) => (
					<button
						key={star}
						onClick={() => {
							const newRating = currentRating === star ? null : star;
							updateRatingInDatabase(fileName, newRating);
						}}
						className={`text-xl transition-colors ${currentRating !== null && star <= currentRating
							? 'text-yellow-400'
							: 'text-zinc-600 hover:text-zinc-500'
						}`}
						title={`Rate ${star} stars`}
					>
					★
					</button>
				))}
			</div>
		);
	}

	function hasRatingConflict(fileName: string): boolean {
		const fileId = getFileId(fileName);
		const exifRating = exifData.get(fileId);
		const dbRating = ratings.get(fileId)?.rating ?? null;
		const dbOverRule = ratings.get(fileId)?.overRuleFileRating ?? null;

	// Conflict exists only if file has EXIF rating AND database rating differs
	// No EXIF rating = no conflict, even if database has a rating
		if(exifRating != null && exifRating !== 0 && dbRating !== null && exifRating !== dbRating && !dbOverRule) {
			return true;
		}

		return false;
	}

	function hasRawRatingConflict(fileName: string): boolean {
		const fileId = getFileId(fileName);
		const rawRating = rawExifData.get(fileId);
		const dbRating = ratings.get(fileId)?.rating ?? null;
		const dbOverRule = ratings.get(fileId)?.overRuleFileRating ?? null;

	// Conflict exists only if RAW file has EXIF rating AND database rating differs
	// No RAW rating = no conflict, even if database has a rating
		if(rawRating != null && rawRating !== 0 && dbRating !== null && rawRating !== dbRating && !dbOverRule) {
			return true;
		}

		return false;
	}

	function hasJpgRawMismatch(fileName: string): boolean {
		const fileId = getFileId(fileName);
		const exifRating = exifData.get(fileId);
		const rawRating = rawExifData.get(fileId);
		const dbRating = ratings.get(fileId)?.rating ?? null;

	// Yellow highlight: Both JPG and RAW have valid ratings, DB has no rating, and they differ
		if(exifRating != null && exifRating !== 0 && rawRating != null && rawRating !== 0 && !dbRating && exifRating !== rawRating) {
			return true;
		}

		return false;
	}

	function hasAllRatingsMatch(fileName: string): boolean {
		const fileId = getFileId(fileName);
		const exifRating = exifData.get(fileId);
		const rawRating = rawExifData.get(fileId);
		const dbRating = ratings.get(fileId)?.rating ?? null;

		return (
			exifRating != null &&
			exifRating !== 0 &&
			rawRating != null &&
			rawRating !== 0 &&
			dbRating != null &&
			exifRating === rawRating &&
			exifRating === dbRating
		);
	}

	function hasAnyConflicts(): boolean {
	// Check if any image has a conflict
		for(const image of imageFiles) {
			if(hasRatingConflict(image.fileName) || hasRawRatingConflict(image.fileName) || hasJpgRawMismatch(image.fileName)) {
				return true;
			}
		}
		return false;
	}

	const visibleImageEntries = useMemo(
		() => imageFiles
			.map((image, index) => ({ image, index }))
			.filter(({ image }) => shouldShowImage(image.fileName)),
		[imageFiles, ratings, showUnrated, selectedRatings, selectedGroupIds, imageGroupIdsByImageId, availableFileTypes, selectedFileTypes, showConflictsOnly, exifData, rawExifData]
	);

	const parsedConvertMaxEdge = useMemo(() => parseMaxEdgeInput(convertMaxEdgeInput), [convertMaxEdgeInput]);
	const visibleConvertEntries = useMemo(
		() => visibleImageEntries.filter(({ image }) => {
			if(convertResizeEnabled) {
				return true;
			}

			if(convertTargetType === 'jxl') {
				return !isJxlFile(image.fileName);
			}

			const lower = image.fileName.toLowerCase();
			return !(lower.endsWith('.jpg') || lower.endsWith('.jpeg'));
		}),
		[convertResizeEnabled, convertTargetType, visibleImageEntries]
	);
	const shouldShowSourceFilterWarning = selectedFileTypes.size === 0;
	const isMaxEdgeInvalid = convertMaxEdgeInput.trim().length > 0 && parsedConvertMaxEdge == null;
	const isMissingRequiredMaxEdge = convertResizeEnabled && parsedConvertMaxEdge == null;
	const canRunConvert = jxrconvertStatus.available
		&& !shouldShowSourceFilterWarning
		&& !isMaxEdgeInvalid
		&& !isMissingRequiredMaxEdge
		&& !isConvertLoading
		&& !isConverting;
	const areAllVisibleJxlSelected = visibleConvertEntries.length > 0
		&& visibleConvertEntries.every(({ image }) => selectedConversionFiles.has(image.fileName));

	const convertStatusBadge = useCallback((status: ConversionStatus) => {
		if(status === 'converted') {
			return <span className="px-2 py-1 text-xs rounded border border-green-700 bg-green-950/40 text-green-300">Converted</span>;
		}
		if(status === 'converting') {
			return <span className="px-2 py-1 text-xs rounded border border-blue-700 bg-blue-950/40 text-blue-300">Converting…</span>;
		}
		if(status === 'skipped') {
			return <span className="px-2 py-1 text-xs rounded border border-zinc-600 bg-zinc-800/60 text-zinc-300">Skipped</span>;
		}
		if(status === 'error') {
			return <span className="px-2 py-1 text-xs rounded border border-red-700 bg-red-950/40 text-red-300">Error</span>;
		}
		return <span className="px-2 py-1 text-xs rounded border border-zinc-700 bg-zinc-900/60 text-zinc-400">Pending</span>;
	}, []);

	const toggleSelectAllVisibleConvert = useCallback(() => {
		setSelectedConversionFiles((prev) => {
			const next = new Set(prev);
			if(areAllVisibleJxlSelected) {
				for(const { image } of visibleConvertEntries) {
					next.delete(image.fileName);
				}
				return next;
			}

			for(const { image } of visibleConvertEntries) {
				next.add(image.fileName);
			}
			return next;
		});
	}, [areAllVisibleJxlSelected, visibleConvertEntries]);

	const askOverwriteDecision = useCallback((fileName: string): Promise<OverwriteDecision> => {
		return new Promise((resolve) => {
			overwriteDecisionResolverRef.current = resolve;
			setOverwriteTargetFileName(fileName);
		});
	}, []);

	const resolveOverwriteDecision = useCallback((decision: OverwriteDecision) => {
		const resolver = overwriteDecisionResolverRef.current;
		overwriteDecisionResolverRef.current = null;
		setOverwriteTargetFileName(null);
		if(resolver) {
			resolver(decision);
		}
	}, []);

	useEffect(() => {
		return () => {
			const resolver = overwriteDecisionResolverRef.current;
			if(resolver) {
				resolver('abort-all');
				overwriteDecisionResolverRef.current = null;
			}
			conversionAbortControllerRef.current?.abort();
		};
	}, []);

	const handleStopConversion = useCallback(() => {
		isConversionStopRequestedRef.current = true;
		conversionAbortControllerRef.current?.abort();

		const resolver = overwriteDecisionResolverRef.current;
		if(resolver) {
			resolver('abort-all');
			overwriteDecisionResolverRef.current = null;
			setOverwriteTargetFileName(null);
		}

		const fileName = currentConversionFileNameRef.current;
		void fetch('/api/jxl-convert', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				action: 'stop',
				folderPath,
				fileName,
			}),
		}).catch((err) => {
			console.error('Failed to stop conversion:', err);
		});
	}, [folderPath]);

	const handleConvertSelected = useCallback(async() => {
		if(!folderPath) {
			setConvertRunMessage({ type: 'error', text: 'No folder selected.' });
			return;
		}

		if(!jxrconvertStatus.available) {
			setConvertRunMessage({
				type: 'error',
				text: jxrconvertStatus.message ?? 'jxrconvert is not available in PATH.',
			});
			return;
		}

		if(shouldShowSourceFilterWarning) {
			setConvertRunMessage({
				type: 'error',
				text: 'Select at least one source file type in the file type filter before converting.',
			});
			return;
		}

		if(isMaxEdgeInvalid) {
			setConvertRunMessage({
				type: 'error',
				text: 'Max edge must be a positive number.',
			});
			return;
		}

		if(isMissingRequiredMaxEdge) {
			setConvertRunMessage({
				type: 'error',
				text: 'This operation requires a max edge value.',
			});
			return;
		}

		const parsedMaxEdge = parseMaxEdgeInput(convertMaxEdgeInput);

		const selectedFiles = visibleConvertEntries
			.map(({ image }) => image.fileName)
			.filter((fileName) => selectedConversionFiles.has(fileName));

		if(selectedFiles.length === 0) {
			setConvertRunMessage({ type: 'info', text: 'Select at least one source file to convert.' });
			return;
		}

		setIsConverting(true);
		setConvertRunMessage(null);
		isConversionStopRequestedRef.current = false;
		conversionAbortControllerRef.current = new AbortController();
		currentConversionFileNameRef.current = null;
		setConversionProgress({
			current: 0,
			total: selectedFiles.length,
			percentage: 0,
		});

		let overwriteAll = false;
		let converted = 0;
		let skipped = 0;
		let failed = 0;
		let aborted = false;

		for(const [index, fileName] of selectedFiles.entries()) {
			if(isConversionStopRequestedRef.current) {
				aborted = true;
				break;
			}

			const currentState = convertFileState.get(fileName);
			let overwriteCurrent = false;
			currentConversionFileNameRef.current = fileName;
			setConversionProgress((prev) => ({
				current: prev?.current ?? 0,
				total: selectedFiles.length,
				percentage: prev?.percentage ?? 0,
			}));

			if(currentState?.targetExists && !overwriteAll) {
				const decision = await askOverwriteDecision(currentState.targetFileName || fileName);
				if(decision === 'abort-all') {
					aborted = true;
					break;
				}
				if(decision === 'skip-one') {
					skipped++;
					setConvertFileState((prev) => {
						const next = new Map(prev);
						next.set(fileName, {
							targetExists: currentState.targetExists,
							targetFileName: currentState.targetFileName,
							status: 'skipped',
							message: 'Skipped because target file already exists.',
						});
						return next;
					});
					const processed = index + 1;
					setConversionProgress({
						current: processed,
						total: selectedFiles.length,
						percentage: Math.round((processed / selectedFiles.length) * 100),
					});
					continue;
				}
				if(decision === 'overwrite-all') {
					overwriteAll = true;
				}
				overwriteCurrent = decision === 'overwrite-one' || decision === 'overwrite-all';
			} else if(currentState?.targetExists && overwriteAll) {
				overwriteCurrent = true;
			}

			setConvertFileState((prev) => {
				const next = new Map(prev);
				next.set(fileName, {
					targetExists: currentState?.targetExists ?? false,
					targetFileName: currentState?.targetFileName ?? '',
					status: 'converting',
				});
				return next;
			});

			try {
				const response = await fetch('/api/jxl-convert', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({
						action: 'convert',
						folderPath,
						fileName,
						overwrite: overwriteCurrent,
						targetType: convertTargetType,
						maxEdge: parsedMaxEdge,
						jpgQuality: Number(jpgQualityInput),
						jxlDistance: Number(jxlDistanceInput),
					}),
					signal: conversionAbortControllerRef.current?.signal,
				});

				const data = await response.json();
				if(!response.ok || !data.success) {
					const errorMessage = data.error || 'Conversion failed.';
					failed++;
					setConvertFileState((prev) => {
						const next = new Map(prev);
						next.set(fileName, {
							targetExists: currentState?.targetExists ?? false,
							targetFileName: currentState?.targetFileName ?? '',
							status: 'error',
							message: errorMessage,
						});
						return next;
					});
					const processed = index + 1;
					setConversionProgress({
						current: processed,
						total: selectedFiles.length,
						percentage: Math.round((processed / selectedFiles.length) * 100),
					});
					continue;
				}

				converted++;
				setConvertFileState((prev) => {
					const next = new Map(prev);
					const targetFileName = data.targetFileName ?? currentState?.targetFileName ?? fileName;
					next.set(fileName, {
						targetExists: true,
						targetFileName,
						status: 'converted',
						message: `${targetFileName} created successfully.`,
					});
					return next;
				});
				const processed = index + 1;
				setConversionProgress({
					current: processed,
					total: selectedFiles.length,
					percentage: Math.round((processed / selectedFiles.length) * 100),
				});
			} catch (err) {
				if(isConversionStopRequestedRef.current || (err instanceof DOMException && err.name === 'AbortError')) {
					aborted = true;
					break;
				}
				console.error(`Failed to convert ${fileName}:`, err);
				failed++;
				setConvertFileState((prev) => {
					const next = new Map(prev);
					next.set(fileName, {
						targetExists: currentState?.targetExists ?? false,
						targetFileName: currentState?.targetFileName ?? '',
						status: 'error',
						message: err instanceof Error ? err.message : 'Conversion failed.',
					});
					return next;
				});
				const processed = index + 1;
				setConversionProgress({
					current: processed,
					total: selectedFiles.length,
					percentage: Math.round((processed / selectedFiles.length) * 100),
				});
			}
		}

		setIsConverting(false);
		conversionAbortControllerRef.current = null;
		currentConversionFileNameRef.current = null;
		setConversionProgress(null);
		if(aborted) {
			setConvertRunMessage({
				type: 'info',
				text: `Conversion aborted. Converted: ${converted}, skipped: ${skipped}, failed: ${failed}.`,
			});
			return;
		}

		setConvertRunMessage({
			type: failed > 0 ? 'error' : 'success',
			text: `Conversion complete. Converted: ${converted}, skipped: ${skipped}, failed: ${failed}.`,
		});
	}, [
		askOverwriteDecision,
		convertFileState,
		convertMaxEdgeInput,
		convertTargetType,
		folderPath,
		isMaxEdgeInvalid,
		isMissingRequiredMaxEdge,
		jxrconvertStatus.available,
		jxrconvertStatus.message,
		jpgQualityInput,
		jxlDistanceInput,
		selectedConversionFiles,
		shouldShowSourceFilterWarning,
		visibleConvertEntries,
	]);

	const openConvertSetupModal = useCallback(() => {
		setPendingConvertTargetType(convertTargetType);
		setPendingConvertResizeEnabled(convertResizeEnabled);
		setPendingConvertMaxEdgeInput(convertMaxEdgeInput);
		setPendingJpgQualityInput(jpgQualityInput);
		setPendingJxlDistanceInput(jxlDistanceInput);
		setIsConvertSetupModalOpen(true);
	}, [convertMaxEdgeInput, convertResizeEnabled, convertTargetType, jpgQualityInput, jxlDistanceInput]);

	const applyConvertSetup = useCallback(async() => {
		const parsedPendingMaxEdge = parseMaxEdgeInput(pendingConvertMaxEdgeInput);
		const hasInvalidPendingMaxEdge = pendingConvertResizeEnabled
			&& (pendingConvertMaxEdgeInput.trim().length === 0 || parsedPendingMaxEdge == null);
		const parsedPendingJpgQuality = parseJpgQualityInput(pendingJpgQualityInput);
		const parsedPendingJxlDistance = parseJxlDistanceInput(pendingJxlDistanceInput);

		if(hasInvalidPendingMaxEdge) {
			setConvertRunMessage({ type: 'error', text: 'Enter a positive max edge value or disable resize.' });
			return;
		}
		if(pendingConvertTargetType === 'jpg-gainmap' && parsedPendingJpgQuality == null) {
			setConvertRunMessage({ type: 'error', text: 'JPG quality must be between 1 and 100.' });
			return;
		}
		if(pendingConvertTargetType === 'jxl' && parsedPendingJxlDistance == null) {
			setConvertRunMessage({ type: 'error', text: 'JXL distance must be between 0 and 3.' });
			return;
		}

		setConvertTargetType(pendingConvertTargetType);
		setConvertResizeEnabled(pendingConvertResizeEnabled);
		setConvertMaxEdgeInput(pendingConvertResizeEnabled ? pendingConvertMaxEdgeInput.trim() : '');
		setJpgQualityInput(String(parsedPendingJpgQuality ?? 100));
		setJxlDistanceInput(String(parsedPendingJxlDistance ?? 0.5));
		setConvertRunMessage(null);
		setSelectedConversionFiles(new Set());
		setIsConvertSetupModalOpen(false);

		if(folderPath) {
			await loadConvertData(
				folderPath,
				pendingConvertTargetType,
				pendingConvertResizeEnabled ? pendingConvertMaxEdgeInput.trim() : '',
				visibleImageEntries.map(({ image }) => image.fileName)
			);
		}
	}, [
		folderPath,
		loadConvertData,
		pendingConvertMaxEdgeInput,
		pendingConvertResizeEnabled,
		pendingConvertTargetType,
		pendingJpgQualityInput,
		pendingJxlDistanceInput,
		visibleImageEntries,
	]);

	const handleApplyRatings = useCallback(async() => {
	// Show modal immediately
		setStatusModal({
			isOpen: true,
			status: 'loading',
			message: 'Applying ratings to all images…',
		});

		try {
		// Transform ratings Map to match the expected format
			const dbRatingsMap = new Map();
			ratings.forEach((rating, fileId) => {
				if(rating && rating.rating !== null && rating.rating !== 0) {
					dbRatingsMap.set(fileId, {
						rating: rating.rating,
						overRuleFileRating: rating.overRuleFileRating ?? false
					});
				}
			});

		// Filter out 0 values from JPG ratings
			const jpgRatingsMap = new Map();
			exifData.forEach((rating, fileId) => {
				if(rating !== null && rating !== 0) {
					jpgRatingsMap.set(fileId, rating);
				}
			});

		// Filter out 0 values from RAW ratings
			const rawRatingsMap = new Map();
			rawExifData.forEach((rating, fileId) => {
				if(rating !== null && rating !== 0) {
					rawRatingsMap.set(fileId, rating);
				}
			});

			console.log('DB Ratings Map:', dbRatingsMap);
			console.log('JPG Ratings Map:', jpgRatingsMap);
			console.log('RAW Ratings Map:', rawRatingsMap);

			const aggregated = aggregateRatings(dbRatingsMap, jpgRatingsMap, rawRatingsMap, hasAnyConflicts());

			console.log('Aggregated ratings to apply:', aggregated);

			const response = await fetch('/api/sync-ratings', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					...aggregated,
					folderPath,
				}),
			});

			if(response.ok) {
				console.log('Ratings applied successfully');
			// Automatically move 1-star files to trash if any exist
				const oneStarCount = getOneStarCount();
				if(oneStarCount > 0) {
					await handleMoveToTrash();
				} else {
					setStatusModal({
						isOpen: true,
						status: 'success',
						message: 'All ratings have been applied successfully!',
					});
				}
			} else {
				const errorData = await response.json();
				console.error('Failed to apply ratings:', errorData);
				setStatusModal({
					isOpen: true,
					status: 'error',
					message: 'Failed to apply ratings',
					errorDetails: errorData.error || 'An unexpected error occurred',
				});
			}

		} catch (err: any) {
			console.error('Failed to apply ratings:', err);
			setStatusModal({
				isOpen: true,
				status: 'error',
				message: 'Failed to apply ratings',
				errorDetails: err.message || 'An unexpected error occurred',
			});
		}
	}, [ratings, exifData, rawExifData, imageFiles, folderPath]);

	const getOneStarCount = useCallback(() => {
		let count = 0;
		ratings.forEach((rating) => {
			if(rating && rating.rating === 1) {
				count++;
			}
		});
		return count;
	}, [ratings]);

	const handleMoveToTrash = useCallback(async() => {
		const count = getOneStarCount();
		if(count === 0) {return;}

		setStatusModal({
			isOpen: true,
			status: 'loading',
			message: `Moving ${count} 1-star files (and variants) to trash…`,
		});

		try {
			const response = await fetch('/api/trash', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ folderPath }),
			});

			if(response.ok) {
				const data = await response.json();

			// Remove moved files from the local ratings map so the UI updates
				setRatings(prev => {
					const newMap = new Map(prev);
					data.movedFiles.forEach((fullPath: string) => {
						const fileName = fullPath.split(/[\\/]/).pop() || '';
						const fileId = getFileId(fileName);
						newMap.delete(fileId);
					});
					return newMap;
				});

				setStatusModal({
					isOpen: true,
					status: 'success',
					message: `All ratings applied and ${data.movedFiles.length} files moved to trash.`,
				});
			} else {
				const errorData = await response.json();
				setStatusModal({
					isOpen: true,
					status: 'error',
					message: 'Failed to move files to trash',
					errorDetails: errorData.error || 'An unexpected error occurred',
				});
			}
		} catch (err: any) {
			console.error('Failed to move files to trash:', err);
			setStatusModal({
				isOpen: true,
				status: 'error',
				message: 'Failed to move files to trash',
				errorDetails: err.message || 'An unexpected error occurred',
			});
		}
	}, [folderPath, getOneStarCount]);

	const handleStatusModalClose = useCallback(() => {
		router.push('/select-folder');
	}, [router]);

	function renderConflictIndicator(fileName: string) {
		const fileId = getFileId(fileName);
		const exifRating = exifData.get(fileId);
		const dbRating = ratings.get(fileId)?.rating ?? null;
		const dbOverRule = ratings.get(fileId)?.overRuleFileRating ?? null;

	// No ratings at all (neither EXIF nor DB) = no conflict, show "No rating"
		if(!dbRating && !exifRating) {
			return (
				<div className="flex items-center gap-2 flex-col">
					<div className="text-zinc-500 text-xs">No rating</div>
				</div>
			);
		}

    // Ratings differ = conflict
		if((dbRating && exifRating) && exifRating !== dbRating && !dbOverRule) {
			return (
				<div className="flex items-center gap-2 flex-col">
					<button
						onClick={() => setSelectedConflict({ fileName, exifRating, dbRating, newRating: null })}
						className="px-2 py-1 bg-red-950 text-red-400 text-xs rounded border border-red-700 hover:bg-red-900 transition cursor-pointer"
					>
            ≠ Conflict
					</button>
					<div className="text-zinc-500 text-xs">
            JPG: {exifRating} ★ / DB: {dbRating} ★
					</div>
				</div>
			);
		}

    // Ratings differ = conflict
		if((dbRating && exifRating) && exifRating !== dbRating && dbOverRule) {
			return (
				<div className="flex items-center gap-2 flex-col">
					<div className="px-2 py-1 text-gray-400 text-xs rounded border border-white-700">
            ✓ Resolved
					</div>
					<div className="text-zinc-500 text-xs">
            JPG: {exifRating} ★ / DB: {dbRating} ★
					</div>
				</div>
			);
		}

    // No conflict (either no DB rating, or ratings match)
		if((dbRating && exifRating) && exifRating === dbRating) {
			return (
				<div className="flex items-center gap-2 flex-col">
					<div className="px-2 py-1 bg-green-950 text-green-400 text-xs rounded border border-green-700">
            = match
					</div>
					<div className="text-zinc-500 text-xs">
            JPG: {exifRating} ★ / DB: {dbRating} ★
					</div>
				</div>
			);
		}

    // No conflict (either no DB rating, or ratings match)
		if((dbRating && !exifRating)) {
			return (
				<div className="flex items-center gap-2 flex-col">
					<div className="px-2 py-1 text-gray-400 text-xs rounded border border-white-700">
            ✓ db only
					</div>
					<div className="text-zinc-500 text-xs">
            JPG: {exifRating} ★ / DB: {dbRating} ★
					</div>
				</div>
			);
		}

    // No conflict (either no DB rating, or ratings match)
		return (
			<div className="flex items-center gap-2 flex-col">
				<div className="px-2 py-1 text-gray-400 text-xs rounded border border-white-700">
          file only
				</div>
				<div className="text-zinc-500 text-xs">
          JPG: {exifRating} ★ / DB: {dbRating} ★
				</div>
			</div>
		);
	}

	function renderRawConflictIndicator(fileName: string) {
		const fileId = getFileId(fileName);
		const rawRating = rawExifData.get(fileId);
		const dbRating = ratings.get(fileId)?.rating ?? null;
		const dbOverRule = ratings.get(fileId)?.overRuleFileRating ?? null;

    // No ratings at all (neither RAW nor DB) = no conflict, show "No rating"
		if(!dbRating && !rawRating) {
			return (
				<div className="flex items-center gap-2 flex-col">
					<div className="text-zinc-500 text-xs">
            No rating
					</div>
				</div>
			);
		}

    // Ratings differ = conflict
		if((dbRating && rawRating) && rawRating !== dbRating && !dbOverRule) {
			return (
				<div className="flex items-center gap-2 flex-col">
					<button
						onClick={() => setSelectedConflict({ fileName, exifRating: rawRating, dbRating, newRating: null })}
						className="px-2 py-1 bg-red-950 text-red-400 text-xs rounded border border-red-700 hover:bg-red-900 transition cursor-pointer"
					>
            ≠ Conflict
					</button>
					<div className="text-zinc-500 text-xs">
            RAW: {rawRating} ★ / DB: {dbRating} ★
					</div>
				</div>
			);
		}

    // Ratings differ but overruled = resolved
		if((dbRating && rawRating) && rawRating !== dbRating && dbOverRule) {
			return (
				<div className="flex items-center gap-2 flex-col">
					<div className="px-2 py-1 text-gray-400 text-xs rounded border border-white-700">
            ✓ Resolved
					</div>
					<div className="text-zinc-500 text-xs">
            RAW: {rawRating} ★ / DB: {dbRating} ★
					</div>
				</div>
			);
		}

    // No conflict (ratings match)
		if((dbRating && rawRating) && rawRating === dbRating) {
			return (
				<div className="flex items-center gap-2 flex-col">
					<div className="px-2 py-1 bg-green-950 text-green-400 text-xs rounded border border-green-700">
            = match
					</div>
					<div className="text-zinc-500 text-xs">
            RAW: {rawRating} ★ / DB: {dbRating} ★
					</div>
				</div>
			);
		}

    // Only DB rating (no RAW rating)
		if((dbRating && !rawRating)) {
			return (
				<div className="flex items-center gap-2 flex-col">
					<div className="px-2 py-1 text-gray-400 text-xs rounded border border-white-700">
            ✓ db only
					</div>
					<div className="text-zinc-500 text-xs">
            RAW: {rawRating} ★ / DB: {dbRating} ★
					</div>
				</div>
			);
		}

    // Only RAW rating (no DB rating)
		return (
			<div className="flex items-center gap-2 flex-col">
				<div className="px-2 py-1 text-gray-400 text-xs rounded border border-white-700">
          file only
				</div>
				<div className="text-zinc-500 text-xs">
          RAW: {rawRating} ★ / DB: {dbRating} ★
				</div>
			</div>
		);
	}

	if(isLoading) {
		return (
			<div className="flex min-h-screen flex-col bg-black font-sans">
				<main className="flex-1 flex flex-col items-center justify-center">
					<div className="flex flex-col items-center gap-6 p-8">
						<div className="text-zinc-200 text-2xl font-semibold">Loading images…</div>
						<div className="w-96 bg-zinc-800 rounded-full h-4 overflow-hidden">
							<div
								className="bg-zinc-400 h-full transition-all duration-300 ease-out"
								style={{ width: `${loadProgress}%` }}
							/>
						</div>
						<div className="text-zinc-400 text-sm">
							{loadProgress}% complete
						</div>
						{folderName && (
							<div className="text-zinc-500 text-sm">
                Folder: <b>{folderName}</b>
							</div>
						)}
					</div>
				</main>
			</div>
		);
	}

	return (
		<div className="flex min-h-screen flex-col bg-black font-sans">
			<Header
				folderName={folderName}
				title={folderPath}
			>
				<div className="flex items-center gap-4">
					<div className="text-zinc-400 text-sm">{imageFiles.filter(img => shouldShowImage(img.fileName)).length} / {imageFiles.length} images</div>
					<button
						className={`header-button ${listMode === 'convert' ? 'bg-zinc-700' : ''}`}
						onClick={() => {
							if(listMode === 'conflicts') {
								setListMode('convert');
								openConvertSetupModal();
							} else {
								setListMode('conflicts');
							}
							setConvertRunMessage(null);
						}}
						title={listMode === 'conflicts' ? 'Switch to convert mode' : 'Switch to conflict mode'}
						disabled={statusModal.isOpen || isConverting}
					>
						{listMode === 'conflicts' ? 'Mode: Conflicts' : 'Mode: Convert'}
					</button>
					<button
						className="header-button"
						onClick={() => {
							void loadGroupFilters(folderPath);
							setShowFilterModal(true);
						}}
						title="Filter images by rating"
						disabled={statusModal.isOpen}
					>
						<Icon name="filter_list" />
					</button>
					{listMode === 'conflicts' ? (
						<>
						<button
							className="header-button"
							onClick={() => setShowExportModal(true)}
							title="Export ratings to JSON"
							disabled={statusModal.isOpen}
						>
							<Icon name="download" />
						</button>
						<button
							className="header-button"
							onClick={() => setShowImportModal(true)}
							title="Import ratings from JSON"
							disabled={statusModal.isOpen}
						>
							<Icon name="upload" />
						</button>
						<button
							className={`header-button ${hasAnyConflicts() ? 'opacity-50 cursor-not-allowed' : ''}`}
							onClick={handleApplyRatings}
							disabled={hasAnyConflicts() || statusModal.isOpen}
							title={hasAnyConflicts() ? 'Cannot apply ratings with conflicts' : 'Apply ratings'}
						>
						Apply
						</button>
						</>
					) : (
						<>
							<button
								className="header-button"
								onClick={() => void loadConvertData(
									folderPath,
									convertTargetType,
									convertResizeEnabled ? convertMaxEdgeInput : '',
									visibleImageEntries.map(({ image }) => image.fileName)
								)}
								title="Refresh conversion list"
								disabled={statusModal.isOpen || isConverting || isConvertLoading}
							>
								<Icon name="refresh" />
							</button>
							<button
								className="header-button"
								onClick={openConvertSetupModal}
								title="Choose conversion setup"
								disabled={statusModal.isOpen || isConverting}
							>
								<Icon name="tune" />
							</button>
							<button
								className="header-button"
								onClick={handleConvertSelected}
								title={canRunConvert ? `Convert selected files to ${convertTargetType === 'jxl' ? 'JXL' : 'JPG gainmap'}` : 'Conversion is currently disabled'}
								disabled={!canRunConvert}
							>
            Convert
							</button>
						</>
					)}
				</div>
			</Header>

			<main className={`flex-1 px-6 py-6 ${statusModal.isOpen ? 'pointer-events-none opacity-50' : ''}`}>
				{error ? (
					<div className="text-red-500 text-center py-8">{error}</div>
				) : imageFiles.length === 0 ? (
					<div className="text-zinc-400 text-center py-8">No images found</div>
				) : (
					listMode === 'conflicts' ? (
						<div className="overflow-x-auto w-8/12 mx-auto rounded border border-zinc-700">
							<table className="w-full border-collapse">
								<thead>
									<tr className="border-b border-zinc-700">
										<th className="text-left py-3 px-4 text-zinc-300 font-semibold w-24">Thumbnail</th>
										<th className="text-left py-3 px-4 text-zinc-300 font-semibold w-48">Filename</th>
										<th className="text-left py-3 px-4 text-zinc-300 font-semibold">RAW</th>
										<th className="text-center py-3 px-4 text-zinc-300 font-semibold w-40">DB Rating</th>
										<th className="text-center py-3 px-4 text-zinc-300 font-semibold w-56">JPG Conflict</th>
										<th className="text-center py-3 px-4 text-zinc-300 font-semibold w-56">RAW Conflict</th>
									</tr>
								</thead>
								<tbody>
									{visibleImageEntries.map(({ image, index }) => (
										<tr
											key={index}
											className={`border-b border-zinc-800 hover:bg-zinc-900 transition ${hasAllRatingsMatch(image.fileName)
												? 'bg-green-950 bg-opacity-20'
												: hasRatingConflict(image.fileName) || hasJpgRawMismatch(image.fileName)
													? 'bg-red-950 bg-opacity-20 conflict'
													: 'no-conflict'
											}`}
										>
											<td className="py-3 px-4">
												<div
													className="w-20 h-20 bg-zinc-800 rounded overflow-hidden flex-shrink-0"
													onContextMenu={(event) => imagePreview.openContextMenu(index, event)}
												>
													<img
														src={image.thumbnailPath}
														alt={image.fileName}
														width={CONFIG.THUMBNAIL_WIDTH}
														height={CONFIG.THUMBNAIL_WIDTH}
														className="w-full h-full object-cover"
													/>
												</div>
											</td>
											<td className="py-3 px-4 text-zinc-300 text-sm break-all">
												{image.fileName}
											</td>
											<td className="py-3 px-4 text-zinc-400 text-sm">
												{rawFiles.get(getFileId(image.fileName)) ? (
													<div className="flex items-center gap-2">
														<span>{rawFiles.get(getFileId(image.fileName))}</span>
														{hasXmpMap.get(getFileId(image.fileName)) && (
															<Icon name="settings_photo_camera" size={16} />
														)}
													</div>
												) : (
													'-'
												)}
											</td>
											<td className="py-3 px-4 text-center">
												{renderRatingStars(image.fileName)}
											</td>
											<td className="py-3 px-4">
												{renderConflictIndicator(image.fileName)}
											</td>
											<td className="py-3 px-4">
												{renderRawConflictIndicator(image.fileName)}
											</td>
										</tr>
									))}
								</tbody>
							</table>
						</div>
					) : (
						<div className="w-8/12 mx-auto space-y-4">
							{shouldShowSourceFilterWarning && (
								<div className="rounded border border-yellow-700 bg-yellow-950/30 px-4 py-3 text-yellow-200 text-sm">
									Select at least one source file type in the file type filter to use conversion mode.
								</div>
							)}
							{isMissingRequiredMaxEdge && (
								<div className="rounded border border-yellow-700 bg-yellow-950/30 px-4 py-3 text-yellow-200 text-sm">
									Enter a positive max edge value or disable resize.
								</div>
							)}
							{isMaxEdgeInvalid && (
								<div className="rounded border border-yellow-700 bg-yellow-950/30 px-4 py-3 text-yellow-200 text-sm">
									Max edge must be a positive number.
								</div>
							)}
							{jxrconvertStatus.checked && !jxrconvertStatus.available && (
								<div className="rounded border border-red-700 bg-red-950/30 px-4 py-3 text-red-200 text-sm">
									{jxrconvertStatus.message ?? 'jxrconvert is not available in PATH. Conversion is disabled.'}
								</div>
							)}
							{convertRunMessage && (
								<div className={`rounded px-4 py-3 text-sm border ${
									convertRunMessage.type === 'success'
										? 'border-green-700 bg-green-950/30 text-green-200'
										: convertRunMessage.type === 'error'
											? 'border-red-700 bg-red-950/30 text-red-200'
											: 'border-zinc-700 bg-zinc-900 text-zinc-200'
								}`}>
									{convertRunMessage.text}
								</div>
							)}
							<div className="flex items-center justify-between gap-4">
								<div className="text-zinc-200 text-sm">
									<span className="font-semibold">Target: {convertTargetType === 'jxl' ? 'JXL' : 'JPG gainmap'}</span>
									<span className="text-zinc-400"> · Source: file type filter</span>
									{convertTargetType === 'jpg-gainmap'
										? <span className="text-zinc-400"> · Quality: {jpgQualityInput}</span>
										: <span className="text-zinc-400"> · Distance: {jxlDistanceInput}</span>}
									{parsedConvertMaxEdge ? <span className="text-zinc-400"> · Max edge: {parsedConvertMaxEdge}px</span> : null}
								</div>
								<div className="text-zinc-400 text-sm">
									{visibleConvertEntries.length} source files visible
								</div>
							</div>
							<div className="overflow-x-auto rounded border border-zinc-700">
								<table className="w-full border-collapse">
									<thead>
										<tr className="border-b border-zinc-700">
											<th className="text-left py-3 px-4 text-zinc-300 font-semibold">
												<input
													type="checkbox"
													checked={areAllVisibleJxlSelected}
													onChange={toggleSelectAllVisibleConvert}
													disabled={!canRunConvert || visibleConvertEntries.length === 0}
													className="w-4 h-4 rounded cursor-pointer"
												/>
											</th>
											<th className="text-left py-3 px-4 text-zinc-300 font-semibold w-24">Thumbnail</th>
											<th className="text-left py-3 px-4 text-zinc-300 font-semibold">Filename</th>
											<th className="text-left py-3 px-4 text-zinc-300 font-semibold w-44">Target variant</th>
											<th className="text-left py-3 px-4 text-zinc-300 font-semibold w-40">Status</th>
										</tr>
									</thead>
									<tbody>
										{visibleConvertEntries.map(({ image, index }) => {
											const state = convertFileState.get(image.fileName);
											const targetExists = state?.targetExists ?? false;
											return (
												<tr key={index} className="border-b border-zinc-800 hover:bg-zinc-900 transition">
													<td className="py-3 px-4">
														<input
															type="checkbox"
															checked={selectedConversionFiles.has(image.fileName)}
															onChange={(event) => {
																const checked = event.target.checked;
																setSelectedConversionFiles((prev) => {
																	const next = new Set(prev);
																	if(checked) {
																		next.add(image.fileName);
																	} else {
																		next.delete(image.fileName);
																	}
																	return next;
																});
															}}
															disabled={!canRunConvert}
															className="w-4 h-4 rounded cursor-pointer"
														/>
													</td>
													<td className="py-3 px-4">
														<div
															className="w-20 h-20 bg-zinc-800 rounded overflow-hidden flex-shrink-0"
															onContextMenu={(event) => imagePreview.openContextMenu(index, event)}
														>
															<img
																src={image.thumbnailPath}
																alt={image.fileName}
																width={CONFIG.THUMBNAIL_WIDTH}
																height={CONFIG.THUMBNAIL_WIDTH}
																className="w-full h-full object-cover"
															/>
														</div>
													</td>
													<td className="py-3 px-4 text-zinc-300 text-sm break-all">{image.fileName}</td>
													<td className="py-3 px-4">
														{targetExists ? (
															<span className="px-2 py-1 text-xs rounded border border-yellow-700 bg-yellow-950/30 text-yellow-200">Exists</span>
														) : (
															<span className="px-2 py-1 text-xs rounded border border-zinc-700 bg-zinc-900/60 text-zinc-400">Missing</span>
														)}
														{state?.targetFileName && (
															<div className="text-xs text-zinc-500 mt-1 break-all">{state.targetFileName}</div>
														)}
													</td>
													<td className="py-3 px-4">
														<div className="flex flex-col gap-2">
															{convertStatusBadge(state?.status ?? 'idle')}
															{state?.message && (
																<span className="text-xs text-zinc-500 break-all">{state.message}</span>
															)}
														</div>
													</td>
												</tr>
											);
										})}
										{visibleConvertEntries.length === 0 && (
											<tr>
												<td className="py-6 px-4 text-zinc-500 text-sm" colSpan={5}>
                          No matching source files for this conversion and current filters.
												</td>
											</tr>
										)}
									</tbody>
								</table>
							</div>
							<div className="flex justify-end">
								<button
									className={`px-4 py-2 rounded font-medium transition cursor-pointer ${
										canRunConvert ? 'bg-zinc-700 hover:bg-zinc-600 text-zinc-100' : 'bg-zinc-800 text-zinc-500 cursor-not-allowed'
									}`}
									onClick={handleConvertSelected}
									disabled={!canRunConvert}
								>
                  Convert selected
								</button>
							</div>
						</div>
					)
				)}
			</main>

			{isConverting && conversionProgress && (
				<div className="fixed bottom-4 right-4 z-40 flex items-center gap-3 px-4 py-3 rounded-lg shadow-lg min-w-[220px] border border-zinc-700 bg-zinc-900/95">
					<Icon name="sync" />
					<div className="flex flex-col gap-1 min-w-[120px]">
						<span className="text-zinc-300 font-mono text-sm">
							{conversionProgress.current}/{conversionProgress.total}
						</span>
						<div className="h-1.5 bg-zinc-700 rounded-full overflow-hidden">
							<div
								className="h-full bg-blue-500 rounded-full transition-all duration-300"
								style={{ width: `${conversionProgress.percentage}%` }}
							/>
						</div>
					</div>
					<div className="border-l border-zinc-700 pl-3">
						<button
							onClick={handleStopConversion}
							className="px-2 py-1 text-sm font-medium text-blue-400 hover:text-white"
						>
							Stop
						</button>
					</div>
				</div>
			)}

			<ImagePreviewContextLayer items={imageFiles} controller={imagePreview} />

			<ConflictModal
				isOpen={selectedConflict !== null}
				conflictData={selectedConflict}
				onUseNewRating={handleUseNewRating}
				onUseExifRating={handleUseExifRating}
				onUseDatabaseRating={handleUseDatabaseRating}
				onIgnore={handleIgnoreConflict}
			/>

			<FilterModal
				isOpen={showFilterModal}
				onClose={() => setShowFilterModal(false)}
				showUnrated={showUnrated}
				setShowUnrated={setShowUnrated}
				selectedRatings={selectedRatings}
				setSelectedRatings={setSelectedRatings}
				availableGroups={availableGroups.map((group) => ({
					...group,
					imageCount: groupCounts.get(group.id) ?? 0,
				}))}
				selectedGroupIds={selectedGroupIds}
				setSelectedGroupIds={setSelectedGroupIds}
				availableFileTypes={availableFileTypes}
				selectedFileTypes={selectedFileTypes}
				setSelectedFileTypes={setSelectedFileTypes}
				conflictOption={true}
				showConflictsOnly={showConflictsOnly}
				setShowConflictsOnly={setShowConflictsOnly}
			/>

			<ExportModal
				isOpen={showExportModal}
				onClose={() => setShowExportModal(false)}
				onExport={(filename, prefix) => {
					handleExportRatings(filename, prefix);
					setShowExportModal(false);
				}}
				defaultFilename={`${folderName}_ratings`}
			/>

			<ImportModal
				isOpen={showImportModal}
				onClose={() => setShowImportModal(false)}
				onImport={handleImportRatings}
				isLoading={statusModal.isOpen && statusModal.status === 'loading'}
			/>

			{isConvertSetupModalOpen && (
				<div className="fixed inset-0 bg-black/80 flex items-center justify-center z-50 p-4">
					<div className="bg-zinc-900 rounded-lg shadow-2xl max-w-[760px] w-full p-6 border border-zinc-700">
						<div className="flex items-start gap-4 mb-6">
							<div className="flex-shrink-0 w-12 h-12 rounded-full bg-blue-500/20 text-blue-200 flex items-center justify-center">
								<Icon name="tune" />
							</div>
							<div className="flex-1">
								<h3 className="text-zinc-100 font-semibold text-xl mb-2">Conversion setup</h3>
								<p className="text-zinc-300 text-sm">
									Choose the target format.
								</p>
							</div>
						</div>

						<div className="space-y-4 mb-6">
							<div className="space-y-3">
								<label className="block rounded border border-zinc-700 p-3 hover:border-zinc-500 cursor-pointer">
									<div className="flex items-start gap-3">
										<input
											type="radio"
											name="convert-target-type"
											checked={pendingConvertTargetType === 'jpg-gainmap'}
											onChange={() => setPendingConvertTargetType('jpg-gainmap')}
											className="mt-1"
										/>
										<div>
											<div className="text-zinc-100 text-sm font-medium">JPG gainmap</div>
										</div>
									</div>
								</label>
								<label className="block rounded border border-zinc-700 p-3 hover:border-zinc-500 cursor-pointer">
									<div className="flex items-start gap-3">
										<input
											type="radio"
											name="convert-target-type"
											checked={pendingConvertTargetType === 'jxl'}
											onChange={() => setPendingConvertTargetType('jxl')}
											className="mt-1"
										/>
										<div>
											<div className="text-zinc-100 text-sm font-medium">JXL</div>
										</div>
									</div>
								</label>
							</div>
							
							<div className="flex gap-4">

							{pendingConvertTargetType === 'jpg-gainmap' ? (
								<div className="w-sm">
									<label className="block text-zinc-200 text-sm font-medium mb-2" htmlFor="jpg-quality">
										JPG quality
									</label>
									<input
										id="jpg-quality"
										type="number"
										min={1}
										max={100}
										step={1}
										value={pendingJpgQualityInput}
										onChange={(event) => setPendingJpgQualityInput(event.target.value)}
										className="w-2xs rounded border border-zinc-700 bg-zinc-950 text-zinc-100 px-3 py-2"
									/>
									<div className="text-xs text-zinc-500 mt-2">
										Range: 1–100. Default: 90.
									</div>
								</div>
							) : (
								<div className="w-sm">
									<label className="block text-zinc-200 text-sm font-medium mb-2" htmlFor="jxl-distance">
										JXL distance
									</label>
									<input
										id="jxl-distance"
										type="number"
										min={0}
										max={3}
										step={0.1}
										value={pendingJxlDistanceInput}
										onChange={(event) => setPendingJxlDistanceInput(event.target.value)}
										className="w-2xs rounded border border-zinc-700 bg-zinc-950 text-zinc-100 px-3 py-2"
									/>
									<div className="text-xs text-zinc-500 mt-2">
										Range: 0–3. Lower means higher quality. Default: 0.5.
									</div>
								</div>
							)}
							
								<div className="w-sm">
									<label className="flex items-center gap-3 text-zinc-200 text-sm font-medium mb-2">
										<input
											type="checkbox"
											checked={pendingConvertResizeEnabled}
											onChange={(event) => setPendingConvertResizeEnabled(event.target.checked)}
											className="w-4 h-4 rounded"
										/>
										Resize target (max edge)
									</label>
									{pendingConvertResizeEnabled && (
									<input
										id="convert-max-edge"
										type="number"
										min={1}
										step={1}
										value={pendingConvertMaxEdgeInput}
										onChange={(event) => setPendingConvertMaxEdgeInput(event.target.value)}
										placeholder="e.g. 2000"
										className="w-2xs rounded border border-zinc-700 bg-zinc-950 text-zinc-100 px-3 py-2"
									/>
									)}
								</div>
							</div>
							
						</div>

						<div className="flex justify-end gap-3">
							<button
								className="cursor-pointer px-4 py-2 bg-zinc-800 hover:bg-zinc-700 text-zinc-100 rounded-lg font-medium transition"
								onClick={() => setIsConvertSetupModalOpen(false)}
							>Cancel
							</button>
							<button
								className="cursor-pointer px-4 py-2 bg-zinc-700 hover:bg-zinc-600 text-zinc-100 rounded-lg font-medium transition"
								onClick={() => void applyConvertSetup()}
							>Apply
							</button>
						</div>
					</div>
				</div>
			)}

			{overwriteTargetFileName && (
				<div className="fixed inset-0 bg-black/80 flex items-center justify-center z-50 p-4">
					<div className="bg-zinc-900 rounded-lg shadow-2xl max-w-[620px] w-full p-6 border border-zinc-700">
						<div className="flex items-start gap-4 mb-6">
							<div className="flex-shrink-0 w-12 h-12 rounded-full bg-yellow-500/20 text-yellow-200 flex items-center justify-center">
								<Icon name="warning" />
							</div>
							<div className="flex-1">
								<h3 className="text-zinc-100 font-semibold text-xl mb-2">Target file already exists</h3>
								<p className="text-zinc-300 text-sm break-all">
									A target file already exists: <b>{overwriteTargetFileName}</b>. Choose how to continue.
								</p>
							</div>
						</div>

						<div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
							<button
								className="cursor-pointer px-4 py-3 bg-zinc-700 hover:bg-zinc-600 text-zinc-100 rounded-lg font-medium transition text-left"
								onClick={() => resolveOverwriteDecision('overwrite-one')}
							>
                Overwrite this file
							</button>
							<button
								className="cursor-pointer px-4 py-3 bg-zinc-700 hover:bg-zinc-600 text-zinc-100 rounded-lg font-medium transition text-left"
								onClick={() => resolveOverwriteDecision('overwrite-all')}
							>
                Overwrite all
							</button>
							<button
								className="cursor-pointer px-4 py-3 bg-zinc-700 hover:bg-zinc-600 text-zinc-100 rounded-lg font-medium transition text-left"
								onClick={() => resolveOverwriteDecision('skip-one')}
							>
                Skip this file
							</button>
							<button
								className="cursor-pointer px-4 py-3 bg-red-700 hover:bg-red-600 text-white rounded-lg font-medium transition text-left"
								onClick={() => resolveOverwriteDecision('abort-all')}
							>
                Abort all conversions
							</button>
						</div>
					</div>
				</div>
			)}

			<StatusModal
				isOpen={statusModal.isOpen}
				status={statusModal.status}
				message={statusModal.message}
				errorDetails={statusModal.errorDetails}
				onClose={handleStatusModalClose}
				showProgress={statusModal.isOpen && (statusModal.message.includes('Applying') || statusModal.message.includes('Moving')) && statusModal.status === 'loading'}
			/>
		</div>
	);
}
