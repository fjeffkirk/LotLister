/**
 * Storage abstraction for file uploads
 * Currently uses local filesystem, but structured for easy S3 migration
 */

import fs from 'fs/promises';
import path from 'path';
import sharp from 'sharp';
import { imagePathToBrowserSrc } from './imageUrls';
import { withPhotoSlot } from './card-photo-queue';

// Keep Sharp from caching decoded images across requests (important on small Render instances)
sharp.cache(false);
sharp.concurrency(1);

/** Reject individual files larger than this (bytes) */
export const MAX_IMAGE_FILE_BYTES = 20 * 1024 * 1024;

// Use environment variable for uploads directory (for Render/production)
// Falls back to local 'data' folder for development
const UPLOADS_DIR = process.env.UPLOAD_DIR || path.join(process.cwd(), 'data', 'uploads');
const DATA_DIR = path.dirname(UPLOADS_DIR);

export interface StorageConfig {
  type: 'local' | 's3';
  bucket?: string;
  region?: string;
}

export interface UploadResult {
  originalPath: string;
  thumbPath: string;
  filename: string;
}

/**
 * Ensure required directories exist
 */
export async function ensureDirectories(lotId: string): Promise<void> {
  const lotDir = path.join(UPLOADS_DIR, lotId);
  const thumbDir = path.join(lotDir, 'thumbs');
  
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.mkdir(lotDir, { recursive: true });
  await fs.mkdir(thumbDir, { recursive: true });
}

/**
 * Save an uploaded image and generate thumbnail
 */
export async function saveImage(
  lotId: string,
  filename: string,
  buffer: Buffer
): Promise<UploadResult> {
  await ensureDirectories(lotId);
  
  const lotDir = path.join(UPLOADS_DIR, lotId);
  const thumbDir = path.join(lotDir, 'thumbs');
  
  // Sanitize filename
  const sanitizedFilename = filename.replace(/[^a-zA-Z0-9._-]/g, '_');
  const ext = path.extname(sanitizedFilename).toLowerCase() || '.jpg';
  const baseName = path.basename(sanitizedFilename, ext);
  const timestamp = Date.now();
  const uniqueFilename = `${baseName}_${timestamp}${ext}`;
  
  const originalPath = path.join(lotDir, uniqueFilename);
  const thumbFilename = `thumb_${uniqueFilename}`.replace(ext, '.jpg');
  const thumbPath = path.join(thumbDir, thumbFilename);
  
  // Write to disk first so Sharp reads from file — avoids holding buffer + decode in memory
  await fs.writeFile(originalPath, buffer);

  // Generate thumbnail (200px width, maintain aspect ratio)
  // .rotate() with no args auto-rotates based on EXIF orientation, then removes the tag
  await withPhotoSlot(() => sharp(originalPath)
    .rotate()
    .resize(200, 200, {
      fit: 'inside',
      withoutEnlargement: true,
    })
    .jpeg({ quality: 80 })
    .toFile(thumbPath));
  
  // Return paths for database storage
  // Use simple relative format: uploads/lotId/filename
  const relativeOriginal = `uploads/${lotId}/${uniqueFilename}`;
  const relativeThumb = `uploads/${lotId}/thumbs/${thumbFilename}`;
  
  return {
    originalPath: relativeOriginal,
    thumbPath: relativeThumb,
    filename: uniqueFilename,
  };
}

/**
 * Delete all images for a lot
 */
export async function deleteLotImages(lotId: string): Promise<void> {
  const lotDir = path.join(UPLOADS_DIR, lotId);
  
  try {
    await fs.rm(lotDir, { recursive: true, force: true });
  } catch (error) {
    console.error(`Failed to delete lot images for ${lotId}:`, error);
  }
}

/**
 * Delete a single image
 */
export async function deleteImage(originalPath: string, thumbPath: string): Promise<void> {
  try {
    // Handle both old format (data/uploads/...) and new format (uploads/...)
    const fullOriginalPath = resolveImagePath(originalPath);
    const fullThumbPath = resolveImagePath(thumbPath);
    
    await fs.unlink(fullOriginalPath).catch(() => {});
    await fs.unlink(fullThumbPath).catch(() => {});
  } catch (error) {
    console.error('Failed to delete image:', error);
  }
}

/**
 * Resolve a relative image path to absolute filesystem path.
 * Throws if the path escapes UPLOADS_DIR: the database lives next to it on the same disk.
 */
export function resolveImagePath(relativePath: string): string {
  // Remove 'data/' prefix if present (old format)
  const cleanPath = relativePath.replace(/^data\//, '');
  
  // Remove 'uploads/' prefix since UPLOADS_DIR already points to uploads folder
  const pathWithoutUploads = cleanPath.replace(/^uploads\//, '');
  
  const root = path.resolve(UPLOADS_DIR);
  const resolved = path.resolve(root, pathWithoutUploads);
  if (!resolved.startsWith(root + path.sep)) {
    throw new Error('Image path is outside the uploads directory');
  }
  return resolved;
}

/**
 * Get the public URL for an image (relative uploads/... or absolute legacy URL)
 */
export function getImageUrl(relativePath: string): string {
  return imagePathToBrowserSrc(relativePath);
}
