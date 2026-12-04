/**
 * Optional gzip compression before transfer, done in the browser with CompressionStream
 * (no upload to a separate service). The receiver restores the original file from the
 * manifest's `compression` block.
 */

import { TransferManifest } from '../types';

// Formats that are already compressed; gzip would only burn CPU.
const SKIP_EXTENSIONS = new Set([
  'zip', 'gz', 'tgz', 'bz2', 'xz', '7z', 'rar', 'zst',
  'jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'heic',
  'mp3', 'aac', 'ogg', 'opus', 'flac', 'm4a',
  'mp4', 'mkv', 'mov', 'webm', 'avi',
  'docx', 'xlsx', 'pptx', 'odt', 'ods', 'epub', 'apk', 'jar'
]);

export function canCompress(): boolean {
  return typeof CompressionStream !== 'undefined' && typeof DecompressionStream !== 'undefined';
}

export interface CompressedFile {
  file: File;
  compression: NonNullable<TransferManifest['compression']>;
  savedBytes: number;
}

/** Returns null when compression is unavailable, pointless for this type, or doesn't shrink the file. */
export async function gzipFile(file: File): Promise<CompressedFile | null> {
  if (!canCompress() || file.size === 0) return null;
  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  if (SKIP_EXTENSIONS.has(ext)) return null;

  const compressed = await new Response(file.stream().pipeThrough(new CompressionStream('gzip'))).blob();
  if (compressed.size >= file.size * 0.95) return null;

  return {
    file: new File([compressed], `${file.name}.gz`, { type: 'application/gzip' }),
    compression: {
      algorithm: 'gzip',
      originalName: file.name,
      originalType: file.type || 'application/octet-stream',
      originalSize: file.size
    },
    savedBytes: file.size - compressed.size
  };
}
