'use client';

import { useState, useEffect, useRef } from 'react';
import { useRouter } from 'next/navigation';
import { getSocket } from '@/utils/socket';
import { Socket } from 'socket.io-client';
import CONFIG from '@/config';
import { Icon } from '@/components/icon';

export default function SelectFolder() {
	const router = useRouter();
	const [error, setError] = useState<string | null>(null);
	const [folderName, setFolderName] = useState<string | null>(null);
	const [isProcessing, setIsProcessing] = useState<boolean>(false);
	const [isProcessingExif, setIsProcessingExif] = useState<boolean>(false);
	const [progress, setProgress] = useState<number>(0);
	const [inputPath, setInputPath] = useState<string>('');
	const [pathHistory, setPathHistory] = useState<string[]>([]);
	const [showAutocomplete, setShowAutocomplete] = useState<boolean>(false);
	const [filteredPaths, setFilteredPaths] = useState<string[]>([]);
	const [highlightedIndex, setHighlightedIndex] = useState<number>(-1);
	const inputRef = useRef<HTMLInputElement>(null);
	const socketRef = useRef<Socket | null>(null);
	const isSocketReady = useRef<boolean>(false);

	const [, setHasActiveFolder] = useState<boolean>(false);

	async function requestCloseDatabaseConnections() {
		try {
			await fetch('/api/database/close', { method: 'POST' });
		} catch (error) {
			console.error('Failed to close database connections:', error);
		}
	}

	useEffect(() => {
		void requestCloseDatabaseConnections();

		const handlePageShow = () => {
			void requestCloseDatabaseConnections();
		};

		window.addEventListener('pageshow', handlePageShow);
		return () => {
			window.removeEventListener('pageshow', handlePageShow);
		};
	}, []);

	useEffect(() => {
		if(filteredPaths.length === 0) {
			setHighlightedIndex(-1);
			return;
		}

		if(highlightedIndex >= filteredPaths.length) {
			setHighlightedIndex(filteredPaths.length - 1);
		}
	}, [filteredPaths, highlightedIndex]);

// Load path history from localStorage on mount
	useEffect(() => {
		const savedPaths = localStorage.getItem('pathHistory');
		if(savedPaths) {
			try {
				const paths = JSON.parse(savedPaths);
				setPathHistory(paths);
			// Auto-populate with the most recent path
				if(paths.length > 0) {
					setInputPath(paths[0]);
				}
			} catch (e) {
				console.error('Failed to load path history:', e);
			}
		}

	// Check if there's an active folder
		const activeFolder = localStorage.getItem('activeFolder');
		if(activeFolder) {
			setHasActiveFolder(true);
		}
	}, []);

// Setup socket.io connection
	useEffect(() => {
	// Get or create the global socket instance
		const socket = getSocket();
		socketRef.current = socket;

		const emitUnwatchAllFolders = () => {
			socket.emit('unwatch-all-folders');
		};

	// Check if already connected
		if(socket.connected) {
			isSocketReady.current = true;
			emitUnwatchAllFolders();
		}

	// Listen for connection events
		const handleConnect = () => {
			console.log('Socket connected:', socket.id);
			isSocketReady.current = true;
			emitUnwatchAllFolders();
		};

		const handleDisconnect = () => {
			console.log('Socket disconnected');
			isSocketReady.current = false;
		};

		socket.on('connect', handleConnect);
		socket.on('disconnect', handleDisconnect);

	// Remove only our listeners, don't disconnect the socket
		return () => {
			socket.off('connect', handleConnect);
			socket.off('disconnect', handleDisconnect);
		};
	}, []);

// Save path to history
	function savePathToHistory(path: string) {
		const trimmedPath = path.trim();
		if(!trimmedPath) {return;}

		setPathHistory((prev) => {
	// Remove duplicates and add to front
			const filtered = prev.filter(p => p !== trimmedPath);
			const newHistory = [trimmedPath, ...filtered].slice(0, 20); // Keep max 20
	
	// Save to localStorage
			localStorage.setItem('pathHistory', JSON.stringify(newHistory));
	
			return newHistory;
		});
	}

// Handle input change with autocomplete
	function handleInputChange(value: string) {
		setInputPath(value);

		const query = value.trim().toLowerCase();
		const matches = query
			? pathHistory.filter((p) => p.toLowerCase().includes(query))
			: pathHistory;

		setFilteredPaths(matches);
		setShowAutocomplete(matches.length > 0);
		setHighlightedIndex(matches.length > 0 ? 0 : -1);
	}

// Handle autocomplete selection
	function selectAutocompletePath(path: string) {
		setInputPath(path);
		setShowAutocomplete(false);
		setFilteredPaths([]);
		setHighlightedIndex(-1);
	}

// Remove a single path from history and keep autocomplete in sync
	function removePathFromHistory(pathToRemove: string) {
		setPathHistory((prev) => {
			const next = prev.filter((p) => p !== pathToRemove);
			localStorage.setItem('pathHistory', JSON.stringify(next));
			localStorage.removeItem(`batchExifData_${pathToRemove}`);
			try {
				const activeIndicesRaw = localStorage.getItem('activeIndices');
				if(activeIndicesRaw) {
					const activeIndices = JSON.parse(activeIndicesRaw) as Record<string, unknown>;
					if(pathToRemove in activeIndices) {
						delete activeIndices[pathToRemove];
						localStorage.setItem('activeIndices', JSON.stringify(activeIndices));
					}
				}
			} catch (error) {
				console.error('Failed to update activeIndices:', error);
			}
			const shouldClearInput = inputPath === pathToRemove;
			if(shouldClearInput) {
				setInputPath('');
			}
			if(localStorage.getItem('activeFolder') === pathToRemove) {
				localStorage.removeItem('activeFolder');
				setHasActiveFolder(false);
			}

			const query = shouldClearInput ? '' : inputPath.trim().toLowerCase();
			const nextFiltered = query
				? next.filter((p) => p.toLowerCase().includes(query))
				: next;

			setFilteredPaths(nextFiltered);
			setShowAutocomplete(nextFiltered.length > 0);
			setHighlightedIndex(nextFiltered.length > 0 ? 0 : -1);

			return next;
		});
	}

	async function handlePickFolder(targetRoute: '/' | '/list' | '/bulk-rate' | '/pairwise-ranking') {
		setError(null);
		setShowAutocomplete(false);
	
		if(!inputPath.trim()) {
			setError('Please enter a path');
			return;
		}

		if(!socketRef.current) {
			setError('Socket connection not available');
			return;
		}

	// Wait for socket to be ready
		if(!isSocketReady.current) {
			setError('Socket not connected yet, please wait…');
			return;
		}

		setIsProcessing(true);
		setIsProcessingExif(false);
		setProgress(0);
	
	// Validate Windows path format
		try {
			const trimmedPath = inputPath.trim();
			
		// Check if it's the thumbnails folder
			if(trimmedPath.toLowerCase().includes(`${CONFIG.NPO_FOLDER}\\${CONFIG.THUMBNAILS_FOLDER}`.toLowerCase())) {
				setError('You cannot use a thumbnail directory. Choose the main folder with photos.');
				setIsProcessing(false);
				return;
			}
	
		// Basic validation: must start with drive letter (C:\\) or UNC path (\\\\)
			if(!/^[a-zA-Z]:\\|^\\\\/.test(trimmedPath)) {
				setError('Please enter a valid Windows path (e.g. C:\\Users\\Photos or \\\\server\\share)');
				setIsProcessing(false);
				return;
			}

		// Normalize the path (convert forward slashes to backslashes)
			const normalizedPath = trimmedPath.replace(/\//g, '\\');
	
		// Save to history
			savePathToHistory(normalizedPath);

		// Get the folder name from the path
			const parts = normalizedPath.split('\\');
			const lastPart = parts[parts.length - 1];
			setFolderName(lastPart || normalizedPath);

		// Setup socket event listeners
			const socket = socketRef.current;

			const handleProgress = (data: { processed: number; total: number; percentage: number; folderPath: string }) => {
				console.log('Received thumbnail-progress:', data);
				if(data.folderPath === normalizedPath) {
					setProgress(data.percentage);
				}
			};

			const handleComplete = async(data: { total: number; files: string[]; folderPath: string }) => {
				console.log('Received thumbnail-complete:', data);
				if(data.folderPath === normalizedPath) {
				// Clean up listeners
					socket.off('thumbnail-progress', handleProgress);
					socket.off('thumbnail-complete', handleComplete);
					socket.off('thumbnail-error', handleError);

				// Fetch batch EXIF data for all files in the folder
					setIsProcessingExif(true);
					try {
						const exifResponse = await fetch(
							`/api/exif/batch/default?folderPath=${encodeURIComponent(normalizedPath)}`
						);

						if(exifResponse.ok) {
							const exifData = await exifResponse.json();
							if(exifData.success && exifData.exifData) {
							// Store batch EXIF data in localStorage
								localStorage.setItem(`batchExifData_${normalizedPath}`, JSON.stringify(exifData.exifData));
							}
						}
					} catch (exifErr) {
						// Continue anyway, EXIF data is optional
						console.error('Failed to fetch batch EXIF data:', exifErr);
					}

				// Save to localStorage as activeFolder and navigate to the selected view
					setTimeout(() => {
						localStorage.setItem('activeFolder', normalizedPath);
						router.push(targetRoute);
					}, 300);
				}
			};

			const handleError = (data: { error: string; folderPath: string }) => {
				console.log('Received thumbnail-error:', data);
				if(data.folderPath === normalizedPath) {
				// Clean up listeners
					socket.off('thumbnail-progress', handleProgress);
					socket.off('thumbnail-complete', handleComplete);
					socket.off('thumbnail-error', handleError);

					setError(data.error || 'Could not generate thumbnails');
					setIsProcessing(false);
				}
			};

		// Register event listeners
			socket.on('thumbnail-progress', handleProgress);
			socket.on('thumbnail-complete', handleComplete);
			socket.on('thumbnail-error', handleError);

		// Emit generate-thumbnails event
			console.log('Emitting generate-thumbnails:', normalizedPath);
			socket.emit('generate-thumbnails', normalizedPath);

		// Safety timeout after 60 seconds
			setTimeout(() => {
				if(isProcessing) {
					socket.off('thumbnail-progress', handleProgress);
					socket.off('thumbnail-complete', handleComplete);
					socket.off('thumbnail-error', handleError);
					setError('Timeout while generating thumbnails');
					setIsProcessing(false);
				}
			}, 60000);

		} catch (e: any) {
			console.error('Error:', e);
			setError(e.message || 'Could not process folder. Check the path and try again.');
			setIsProcessing(false);
		}
	}

	return (
		<div className="flex min-h-screen flex-col bg-black font-sans">
			<main className="flex-1 flex flex-col items-center justify-center w-full">
				{isProcessing ? (
				// Splash screen with progress bar
					<div className="flex flex-col items-center gap-6 p-8">
						<div className="text-zinc-200 text-2xl font-semibold">{isProcessingExif ? 'Processing EXIF data…' : 'Generating thumbnails…'}</div>
						<div className="w-96 bg-zinc-800 rounded-full h-4 overflow-hidden">
							<div
								className="bg-zinc-400 h-full transition-all duration-300 ease-out"
								style={{ width: `${progress}%` }}
							/>
						</div>
						<div className="text-zinc-400 text-sm">
							{ isProcessingExif ? 'Waiting for EXIF data…' : `${progress}% complete` }
						</div>
						{folderName && (
							<div className="text-zinc-500 text-sm">Folder: <b>{folderName}</b></div>
						)}
					</div>
				) : (
					<div className="flex flex-col items-center gap-6 w-full max-w-2xl px-4">
						<div className="text-zinc-200 text-2xl font-semibold">Enter a path</div>
			
						<div className="relative w-full">
							<input
								ref={inputRef}
								type="text"
								value={inputPath}
								onChange={(e) => handleInputChange(e.target.value)}
								onKeyDown={(e) => {
									if(e.key === 'ArrowDown') {
										e.preventDefault();
										if(!showAutocomplete) {
											const query = inputPath.trim().toLowerCase();
											const matches = query
												? pathHistory.filter((p) => p.toLowerCase().includes(query))
												: pathHistory;
											setFilteredPaths(matches);
											setShowAutocomplete(matches.length > 0);
											setHighlightedIndex(matches.length > 0 ? 0 : -1);
										} else if(filteredPaths.length > 0) {
											setHighlightedIndex((prev) => (prev + 1) % filteredPaths.length);
										}
									} else if(e.key === 'ArrowUp') {
										e.preventDefault();
										if(showAutocomplete && filteredPaths.length > 0) {
											setHighlightedIndex((prev) => (prev <= 0 ? filteredPaths.length - 1 : prev - 1));
										}
									} else if(e.key === 'Enter') {
										if(showAutocomplete && highlightedIndex >= 0 && highlightedIndex < filteredPaths.length) {
											e.preventDefault();
											selectAutocompletePath(filteredPaths[highlightedIndex]);
										} else {
											handlePickFolder('/');
										}
									} else if(e.key === 'Delete') {
										if(showAutocomplete && highlightedIndex >= 0 && highlightedIndex < filteredPaths.length) {
											e.preventDefault();
											removePathFromHistory(filteredPaths[highlightedIndex]);
										}
									} else if(e.key === 'Escape') {
										setShowAutocomplete(false);
										setHighlightedIndex(-1);
									}
								}}
								onFocus={() => {
									const query = inputPath.trim().toLowerCase();
									const matches = query
										? pathHistory.filter((p) => p.toLowerCase().includes(query))
										: pathHistory;

									setFilteredPaths(matches);
									setShowAutocomplete(matches.length > 0);
									setHighlightedIndex(matches.length > 0 ? 0 : -1);
								}}
								onBlur={() => {
				// Delay to allow click on autocomplete item
									setTimeout(() => {
										setShowAutocomplete(false);
										setHighlightedIndex(-1);
									}, 200);
								}}
								placeholder={"E.g: C:\\Users\\xxx\\Pictures or \\\\server\\share\\photos"}
								className="w-full px-4 py-3 bg-zinc-800 text-zinc-200 border border-zinc-700 rounded focus:outline-none focus:border-zinc-500 text-sm"
							/>
			
							{/* Autocomplete dropdown */}
							{showAutocomplete && filteredPaths.length > 0 && (
								<div className="absolute top-full left-0 right-0 mt-1 bg-zinc-800 border border-zinc-700 rounded shadow-lg max-h-60 overflow-y-auto z-10">
									{filteredPaths.map((path, idx) => (
										<div
											key={idx}
											className={`flex items-center border-b border-zinc-700 last:border-b-0 ${idx === highlightedIndex ? 'bg-zinc-700' : ''}`}
										>
											<button
												type="button"
												onMouseDown={(e) => e.preventDefault()}
												onMouseEnter={() => setHighlightedIndex(idx)}
												onClick={() => selectAutocompletePath(path)}
												className="flex-1 px-4 py-2 text-left text-zinc-200 hover:bg-zinc-700 transition text-sm"
											>
												{path}
											</button>
											<button
												type="button"
												onMouseDown={(e) => e.preventDefault()}
												onMouseEnter={() => setHighlightedIndex(idx)}
												onClick={() => removePathFromHistory(path)}
												aria-label={`Remove ${path} from history`}
												title="Remove from history"
												className="px-3 py-2 text-zinc-400 hover:text-red-400 hover:bg-zinc-700 transition text-sm"
											>
												x
											</button>
										</div>
									))}
								</div>
							)}
						</div>
			
						<div className="flex gap-4">
							<button
								className="px-4 py-2 bg-zinc-800 text-zinc-200 rounded hover:bg-zinc-700 transition text-lg flex gap-2 items-center"
								onClick={() => handlePickFolder('/')}
							>
								<Icon name="camera_roll" />
								View as Strip
							</button>
							<button
								className="px-4 py-2 bg-zinc-800 text-zinc-200 rounded hover:bg-zinc-700 transition text-lg flex gap-2 items-center"
								onClick={() => handlePickFolder('/list')}
							>
								<Icon name="list_alt" />
								View as List
							</button>
							<button
								className="px-4 py-2 bg-zinc-800 text-zinc-200 rounded hover:bg-zinc-700 transition text-lg flex gap-2 items-center"
								onClick={() => handlePickFolder('/bulk-rate')}
							>
								<Icon name="grid_view" />
								Bulk Rate
							</button>
			
						</div>
						<div className="flex gap-4">
							<button
								className="px-4 py-2 bg-zinc-800 text-zinc-200 rounded hover:bg-zinc-700 transition text-lg flex gap-2 items-center"
								onClick={() => handlePickFolder('/pairwise-ranking')}
							>
								<Icon name="swap_horiz" />
								Pairwise Ranking
							</button>
						</div>
			
						{error && <div className="text-red-500 text-sm text-center">{error}</div>}
					</div>
				)}
			</main>
		</div>
	);
}
