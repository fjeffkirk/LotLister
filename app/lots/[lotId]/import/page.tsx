'use client';

import { useState, useCallback, useRef, useEffect, memo } from 'react';
import { useRouter, useParams } from 'next/navigation';
import { useDropzone } from 'react-dropzone';
import Link from 'next/link';

// File with its pre-created object URL
interface FileWithUrl {
  file: File;
  url: string;
  id: string;
}

// Memoized image component
const DraggableImage = memo(function DraggableImage({
  fileData,
  index,
  cardNumber,
  positionInCard,
  isFirstInCard,
  isFirst,
  isLast,
  onRemove,
  onMoveLeft,
  onMoveRight,
  dragHandlers,
}: {
  fileData: FileWithUrl;
  index: number;
  cardNumber: number;
  positionInCard: number;
  isFirstInCard: boolean;
  isFirst: boolean;
  isLast: boolean;
  onRemove: () => void;
  onMoveLeft: () => void;
  onMoveRight: () => void;
  dragHandlers: {
    onDragStart: (e: React.DragEvent, index: number) => void;
    onDragEnd: (e: React.DragEvent) => void;
    onDragEnter: (e: React.DragEvent, index: number) => void;
    onDragOver: (e: React.DragEvent) => void;
    onDrop: (e: React.DragEvent, index: number) => void;
  };
}) {
  const [isLoaded, setIsLoaded] = useState(false);
  
  return (
    <div
      draggable
      data-index={index}
      onDragStart={(e) => dragHandlers.onDragStart(e, index)}
      onDragEnd={dragHandlers.onDragEnd}
      onDragEnter={(e) => dragHandlers.onDragEnter(e, index)}
      onDragOver={dragHandlers.onDragOver}
      onDrop={(e) => dragHandlers.onDrop(e, index)}
      className={`
        draggable-image relative aspect-square rounded-lg overflow-hidden bg-surface-800 
        group cursor-grab active:cursor-grabbing select-none
        ${isFirstInCard ? 'ring-2 ring-green-500/70' : ''}
      `}
    >
      {/* Loading spinner */}
      {!isLoaded && (
        <div className="absolute inset-0 flex items-center justify-center bg-surface-800 z-10">
          <div className="w-6 h-6 border-2 border-surface-600 border-t-primary-500 rounded-full animate-spin"></div>
        </div>
      )}
      
      <img
        src={fileData.url}
        alt={fileData.file.name}
        className={`w-full h-full object-contain pointer-events-none ${isLoaded ? 'opacity-100' : 'opacity-0'}`}
        draggable={false}
        onLoad={() => setIsLoaded(true)}
      />
      
      {/* Card indicator */}
      <div className={`absolute top-0 left-0 right-0 px-1.5 py-1 text-[10px] font-semibold pointer-events-none ${
        isFirstInCard ? 'bg-green-600/90 text-white' : 'bg-black/70 text-surface-200'
      }`}>
        C{cardNumber} {isFirstInCard ? '• Front' : `• #${positionInCard}`}
      </div>
      
      {/* Index badge */}
      <div className="absolute bottom-0 left-0 right-0 bg-black/80 px-1.5 py-1 text-xs text-white flex items-center justify-between">
        <span className="font-medium pointer-events-none">{index + 1}</span>
        <div className="flex gap-1 opacity-0 group-hover:opacity-100">
          <button
            onClick={(e) => { e.stopPropagation(); onMoveLeft(); }}
            disabled={isFirst}
            className="w-5 h-5 flex items-center justify-center hover:bg-white/20 rounded disabled:opacity-30 disabled:cursor-not-allowed"
            type="button"
          >
            ←
          </button>
          <button
            onClick={(e) => { e.stopPropagation(); onMoveRight(); }}
            disabled={isLast}
            className="w-5 h-5 flex items-center justify-center hover:bg-white/20 rounded disabled:opacity-30 disabled:cursor-not-allowed"
            type="button"
          >
            →
          </button>
        </div>
      </div>
      
      {/* Remove button */}
      <button
        onClick={(e) => { e.stopPropagation(); onRemove(); }}
        className="absolute top-0 right-0 w-6 h-6 bg-red-600 flex items-center justify-center opacity-0 group-hover:opacity-100"
        type="button"
      >
        <svg className="w-3.5 h-3.5 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
        </svg>
      </button>
    </div>
  );
}, (prevProps, nextProps) => {
  return (
    prevProps.fileData.id === nextProps.fileData.id &&
    prevProps.index === nextProps.index &&
    prevProps.cardNumber === nextProps.cardNumber &&
    prevProps.positionInCard === nextProps.positionInCard &&
    prevProps.isFirstInCard === nextProps.isFirstInCard &&
    prevProps.isFirst === nextProps.isFirst &&
    prevProps.isLast === nextProps.isLast
  );
});

export default function ImportPage() {
  const params = useParams();
  const lotId = params.lotId as string;
  const router = useRouter();
  
  // Store files with their pre-created URLs
  const [filesWithUrls, setFilesWithUrls] = useState<FileWithUrl[]>([]);
  const [imagesPerCard, setImagesPerCard] = useState(2);
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<{ done: number; total: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  
  // Refs for drag state
  const draggedIndexRef = useRef<number | null>(null);
  const dragOverIndexRef = useRef<number | null>(null);
  const currentDragTargetRef = useRef<HTMLElement | null>(null);

  // Cleanup URLs on unmount
  useEffect(() => {
    return () => {
      filesWithUrls.forEach(f => URL.revokeObjectURL(f.url));
    };
  }, []);

  const onDrop = useCallback((acceptedFiles: File[]) => {
    const imageFiles = acceptedFiles
      .filter((file) => file.type.startsWith('image/'))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    
    // Create URLs immediately for all new files
    const newFilesWithUrls: FileWithUrl[] = imageFiles.map(file => ({
      file,
      url: URL.createObjectURL(file),
      id: `${file.name}-${file.size}-${file.lastModified}-${Math.random()}`,
    }));
    
    setFilesWithUrls(prev => [...prev, ...newFilesWithUrls]);
  }, []);

  const { getRootProps, getInputProps, isDragActive } = useDropzone({
    onDrop,
    accept: {
      'image/*': ['.jpeg', '.jpg', '.png', '.gif', '.webp'],
    },
    multiple: true,
    disabled: uploading,
  });

  const removeFile = useCallback((index: number) => {
    setFilesWithUrls(prev => {
      const fileData = prev[index];
      if (fileData) URL.revokeObjectURL(fileData.url);
      return prev.filter((_, i) => i !== index);
    });
  }, []);

  const clearFiles = useCallback(() => {
    filesWithUrls.forEach(f => URL.revokeObjectURL(f.url));
    setFilesWithUrls([]);
  }, [filesWithUrls]);

  const moveImage = useCallback((fromIndex: number, direction: 'left' | 'right') => {
    const toIndex = direction === 'left' ? fromIndex - 1 : fromIndex + 1;
    setFilesWithUrls(prev => {
      if (toIndex < 0 || toIndex >= prev.length) return prev;
      const newFiles = [...prev];
      [newFiles[fromIndex], newFiles[toIndex]] = [newFiles[toIndex], newFiles[fromIndex]];
      return newFiles;
    });
  }, []);

  // Drag handlers
  const dragHandlers = useRef({
    onDragStart: (e: React.DragEvent, index: number) => {
      draggedIndexRef.current = index;
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', String(index));
      requestAnimationFrame(() => {
        (e.target as HTMLElement).classList.add('opacity-40', 'scale-95');
      });
    },
    
    onDragEnd: (e: React.DragEvent) => {
      (e.target as HTMLElement).classList.remove('opacity-40', 'scale-95');
      if (currentDragTargetRef.current) {
        currentDragTargetRef.current.classList.remove('ring-2', 'ring-primary-400', 'scale-105');
        currentDragTargetRef.current = null;
      }
      draggedIndexRef.current = null;
      dragOverIndexRef.current = null;
    },
    
    onDragEnter: (e: React.DragEvent, index: number) => {
      e.preventDefault();
      if (draggedIndexRef.current === null || draggedIndexRef.current === index) return;
      if (currentDragTargetRef.current) {
        currentDragTargetRef.current.classList.remove('ring-2', 'ring-primary-400', 'scale-105');
      }
      const target = e.currentTarget as HTMLElement;
      target.classList.add('ring-2', 'ring-primary-400', 'scale-105');
      currentDragTargetRef.current = target;
      dragOverIndexRef.current = index;
    },
    
    onDragOver: (e: React.DragEvent) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
    },
    
    onDrop: (e: React.DragEvent, dropIndex: number) => {
      e.preventDefault();
      if (currentDragTargetRef.current) {
        currentDragTargetRef.current.classList.remove('ring-2', 'ring-primary-400', 'scale-105');
        currentDragTargetRef.current = null;
      }
      const dragIndex = draggedIndexRef.current;
      if (dragIndex === null || dragIndex === dropIndex) {
        draggedIndexRef.current = null;
        dragOverIndexRef.current = null;
        return;
      }
      setFilesWithUrls(prev => {
        const newFiles = [...prev];
        const [draggedFile] = newFiles.splice(dragIndex, 1);
        newFiles.splice(dropIndex, 0, draggedFile);
        return newFiles;
      });
      draggedIndexRef.current = null;
      dragOverIndexRef.current = null;
    },
  }).current;

  interface UploadedImageInfo {
    originalPath: string;
    thumbPath: string;
    filename: string;
  }

  // Upload one image per request — keeps server memory flat no matter how many photos
  // are being imported (no artificial cap on total count). A progress bar tracks all of them.
  const handleUpload = async () => {
    if (filesWithUrls.length === 0) return;

    setUploading(true);
    setError(null);
    const total = filesWithUrls.length;
    setUploadProgress({ done: 0, total });

    const uploaded: UploadedImageInfo[] = [];

    try {
      for (let i = 0; i < filesWithUrls.length; i++) {
        const { file } = filesWithUrls[i];

        const formData = new FormData();
        formData.append('image', file);

        const res = await fetch(`/api/lots/${lotId}/upload/image`, {
          method: 'POST',
          body: formData,
        });

        let data: { success?: boolean; error?: string; data?: UploadedImageInfo };
        try {
          data = await res.json();
        } catch {
          throw new Error(
            res.status === 502
              ? `Server ran out of memory on "${file.name}" (image ${i + 1} of ${total}). Please try again.`
              : `Upload failed on "${file.name}" (image ${i + 1} of ${total}, status ${res.status}).`
          );
        }

        if (!res.ok || !data.success || !data.data) {
          throw new Error(
            data.error || `Failed to upload "${file.name}" (image ${i + 1} of ${total})`
          );
        }

        uploaded.push(data.data);
        setUploadProgress({ done: i + 1, total });
      }

      // All files are saved on disk — now group them into cards in one lightweight call
      const finalizeRes = await fetch(`/api/lots/${lotId}/upload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ images: uploaded, imagesPerCard }),
      });

      const finalizeData = await finalizeRes.json();
      if (!finalizeRes.ok || !finalizeData.success) {
        throw new Error(finalizeData.error || 'Images uploaded, but failed to create cards. Try again.');
      }

      router.push(`/lots/${lotId}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Upload failed. Please try again.');
    } finally {
      setUploading(false);
      setUploadProgress(null);
    }
  };

  const cardsToCreate = Math.ceil(filesWithUrls.length / imagesPerCard);

  return (
    <div className="min-h-screen">
      {/* Header */}
      <header className="glass border-b border-white/[0.06] sticky top-0 z-20">
        <div className="max-w-[1600px] mx-auto px-3 sm:px-6 h-16 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 sm:gap-3 min-w-0">
            <Link href={`/lots/${lotId}`} className="btn btn-ghost btn-icon flex-shrink-0" aria-label="Back to lot">
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
              </svg>
            </Link>
            <div className="min-w-0">
              <h1 className="text-base font-semibold text-white truncate leading-tight">Import photos</h1>
              <p className="text-xs text-surface-400">
                {filesWithUrls.length > 0
                  ? `${filesWithUrls.length} ${filesWithUrls.length === 1 ? 'image' : 'images'} → ${cardsToCreate} ${cardsToCreate === 1 ? 'card' : 'cards'}`
                  : 'Each front/back pair becomes a card'}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 flex-shrink-0">
            <Link
              href={`/lots/${lotId}`}
              className={`btn btn-ghost ${uploading ? 'pointer-events-none opacity-50' : ''}`}
            >
              Cancel
            </Link>
            {filesWithUrls.length > 0 && (
              <button
                onClick={handleUpload}
                disabled={uploading}
                className="btn btn-primary px-3 sm:px-4"
              >
                {uploading ? (
                  <>
                    <div className="spinner w-4 h-4"></div>
                    <span className="hidden sm:inline">Uploading…</span>
                  </>
                ) : (
                  <>
                    <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-8l-4-4m0 0L8 8m4-4v12" />
                    </svg>
                    <span className="hidden sm:inline">Import {filesWithUrls.length} Images</span>
                    <span className="sm:hidden">{filesWithUrls.length}</span>
                  </>
                )}
              </button>
            )}
          </div>
        </div>
      </header>

      {/* Upload progress bar — one request per image, so this tracks the whole batch */}
      {uploading && uploadProgress && (
        <div className="sticky top-16 z-10 glass border-b border-white/[0.06] px-4 sm:px-6 py-2.5">
          <div className="max-w-[1600px] mx-auto">
            <div className="flex items-center justify-between text-xs text-surface-300 mb-1.5">
              <span>Uploading images…</span>
              <span className="tabular-nums">
                {uploadProgress.done} / {uploadProgress.total}
              </span>
            </div>
            <div className="h-2 w-full bg-surface-800 rounded-full overflow-hidden">
              <div
                className="h-full bg-primary-500 rounded-full transition-all duration-200"
                style={{
                  width: `${Math.round((uploadProgress.done / uploadProgress.total) * 100)}%`,
                }}
              />
            </div>
          </div>
        </div>
      )}

      {/* Main content */}
      <main className="max-w-[1600px] mx-auto px-6 py-6">
        {error && (
          <div className="mb-6 p-4 bg-red-900/30 border border-red-700 rounded-lg text-red-300">
            {error}
            <button onClick={() => setError(null)} className="ml-4 text-red-400 hover:text-red-300">✕</button>
          </div>
        )}

        {/* Dropzone */}
        <div
          {...getRootProps()}
          className={`dropzone cursor-pointer mb-6 ${isDragActive ? 'active' : ''} ${
            filesWithUrls.length > 0 ? 'py-4' : 'min-h-[52vh] flex items-center justify-center py-12'
          }`}
        >
          <input {...getInputProps()} />
          <div className="flex flex-col items-center gap-3">
            {filesWithUrls.length === 0 && (
              <div className={`w-20 h-20 rounded-2xl bg-primary-500/15 text-primary-300 flex items-center justify-center shadow-glow mb-2 transition-transform duration-300 ${isDragActive ? 'scale-110 -rotate-6' : 'animate-float'}`}>
                <svg className="w-10 h-10" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z" />
                </svg>
              </div>
            )}
            <div className="text-center">
              <p className={`font-semibold text-white ${filesWithUrls.length > 0 ? 'text-sm' : 'text-xl'}`}>
                {isDragActive ? 'Drop to add them' : filesWithUrls.length > 0 ? 'Drop more images or click to add' : 'Drop your card photos here'}
              </p>
              {filesWithUrls.length === 0 && (
                <p className="text-sm text-surface-400 mt-1.5">JPEG, PNG, GIF, or WebP. Name files in scan order and they stay paired.</p>
              )}
            </div>
            {filesWithUrls.length === 0 && (
              <>
                <span className="btn btn-secondary mt-3">Browse files</span>
                <ol className="mt-8 grid sm:grid-cols-3 gap-3 text-left max-w-2xl">
                  {[
                    ['Drop photos', 'Fronts and backs, in scan order'],
                    ['Check the pairs', 'Drag to fix any out-of-order scans'],
                    ['Import', 'Each pair becomes a card in the grid'],
                  ].map(([title, text], i) => (
                    <li key={title} className="flex gap-3 rounded-xl border border-white/[0.06] bg-white/[0.02] p-3">
                      <span className="w-6 h-6 rounded-full bg-white/[0.06] text-xs font-semibold text-surface-200 flex items-center justify-center flex-shrink-0">{i + 1}</span>
                      <span>
                        <span className="block text-sm font-medium text-surface-100">{title}</span>
                        <span className="block text-xs text-surface-400">{text}</span>
                      </span>
                    </li>
                  ))}
                </ol>
              </>
            )}
          </div>
        </div>

        {/* Settings bar */}
        {filesWithUrls.length > 0 && (
          <div className="panel p-4 mb-6">
            <div className="flex items-center gap-6">
              <div className="flex items-center gap-3">
                <label className="text-sm font-medium text-surface-300">Images per card:</label>
                <select
                  value={imagesPerCard}
                  onChange={(e) => setImagesPerCard(Number(e.target.value))}
                  className="w-32"
                >
                  <option value={1}>1</option>
                  <option value={2}>2 (front/back)</option>
                  <option value={3}>3</option>
                  <option value={4}>4</option>
                </select>
              </div>
              <div className="h-6 w-px bg-surface-700" />
              <span className="text-sm text-surface-300">
                <span className="font-semibold text-surface-100">{filesWithUrls.length}</span> images → <span className="font-semibold text-primary-400">{cardsToCreate}</span> cards
              </span>
              <div className="ml-auto flex items-center gap-2 text-xs text-surface-400">
                <span className="inline-block w-3 h-3 bg-green-600 rounded"></span>
                <span>= Front of card</span>
              </div>
            </div>
          </div>
        )}

        {/* Selected Images Grid */}
        {filesWithUrls.length > 0 && (
          <div className="panel">
            <div className="p-4 border-b border-surface-700 flex items-center justify-between">
              <div>
                <h3 className="font-medium text-lg">Selected Images ({filesWithUrls.length})</h3>
                <p className="text-sm text-surface-400 mt-0.5">
                  <span className="text-primary-400">Drag and drop</span> to reorder • First image in each pair = front of card
                </p>
              </div>
              <button
                onClick={clearFiles}
                disabled={uploading}
                className="text-sm text-surface-400 hover:text-red-400 transition-colors disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:text-surface-400"
                type="button"
              >
                Clear all
              </button>
            </div>
            <div className={`p-4 ${uploading ? 'pointer-events-none opacity-60' : ''}`}>
              <div className="grid grid-cols-5 sm:grid-cols-6 md:grid-cols-8 lg:grid-cols-10 xl:grid-cols-12 gap-3">
                {filesWithUrls.map((fileData, index) => {
                  const cardNumber = Math.floor(index / imagesPerCard) + 1;
                  const positionInCard = (index % imagesPerCard) + 1;
                  const isFirstInCard = positionInCard === 1;
                  
                  return (
                    <DraggableImage
                      key={fileData.id}
                      fileData={fileData}
                      index={index}
                      cardNumber={cardNumber}
                      positionInCard={positionInCard}
                      isFirstInCard={isFirstInCard}
                      isFirst={index === 0}
                      isLast={index === filesWithUrls.length - 1}
                      onRemove={() => removeFile(index)}
                      onMoveLeft={() => moveImage(index, 'left')}
                      onMoveRight={() => moveImage(index, 'right')}
                      dragHandlers={dragHandlers}
                    />
                  );
                })}
              </div>
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
