import { COMPRESS_THRESHOLD, MAX_EDGE } from './constants';

function pngHasAlpha(file: File): boolean {
  return file.type === 'image/png' || /\.png$/i.test(file.name || '');
}

// SVG/GIF/WebP can't be flattened through a canvas re-encode without losing
// what makes them special (vector scaling, animation frames) — and they're
// typically small anyway, so pass them through untouched.
function isPassthroughImage(file: File): boolean {
  return /^image\/(svg\+xml|gif|webp)$/i.test(file.type || '')
    || /\.(svg|gif|webp)$/i.test(file.name || '');
}

// Cheap EXIF probe: JPEGs under the size/edge threshold skip re-encoding, but
// a rotated-tagged file would reach the upstream unrotated while the editor
// shows oriented pixels — mask coordinates would land on the wrong region.
// Force a canvas re-encode (which bakes orientation in) whenever the tag
// says the image is not upright.
async function jpegExifOrientation(file: File): Promise<number | null> {
  if (file.type !== 'image/jpeg' && !/\.jpe?g$/i.test(file.name || '')) return null;
  try {
    const head = new Uint8Array(await file.slice(0, 64 * 1024).arrayBuffer());
    if (head.length < 4 || head[0] !== 0xff || head[1] !== 0xd8) return null;
    let offset = 2;
    while (offset + 4 <= head.length) {
      if (head[offset] !== 0xff) return null;
      // Skip 0xFF fill bytes permitted between JPEG markers.
      while (offset < head.length && head[offset] === 0xff) offset += 1;
      if (offset + 2 >= head.length) return null;
      const marker = head[offset];
      if (marker === 0xda || marker === 0xd9) return null;
      const size = (head[offset + 1] << 8) | head[offset + 2];
      if (size < 2) return null;
      if (marker === 0xe1) {
        const seg = head.subarray(offset + 3, offset + 1 + size);
        // Non-Exif APP1 segments (e.g. Adobe XMP) may appear before Exif — skip them.
        if (seg.length >= 14 && seg[0] === 0x45 && seg[1] === 0x78 && seg[2] === 0x69 && seg[3] === 0x66) {
          const tiff = seg.subarray(6);
          if (tiff.length < 8) return null;
          const le = tiff[0] === 0x49 && tiff[1] === 0x49;
          if (!le && !(tiff[0] === 0x4d && tiff[1] === 0x4d)) return null;
          const u16 = (i: number) => le ? tiff[i] | (tiff[i + 1] << 8) : (tiff[i] << 8) | tiff[i + 1];
          const u32 = (i: number) => (le
            ? tiff[i] | (tiff[i + 1] << 8) | (tiff[i + 2] << 16) | (tiff[i + 3] << 24)
            : (tiff[i] << 24) | (tiff[i + 1] << 16) | (tiff[i + 2] << 8) | (tiff[i + 3])) >>> 0;
          const ifd = u32(4);
          if (ifd + 2 > tiff.length) return null;
          const count = u16(ifd);
          for (let e = 0; e < count; e += 1) {
            const entry = ifd + 2 + e * 12;
            if (entry + 12 > tiff.length) break;
            if (u16(entry) === 0x0112) return u16(entry + 8);
          }
          return null;
        }
      }
      offset += 1 + size;
    }
    return null;
  } catch {
    return null;
  }
}

export interface CompressResult {
  file: File;
  originalSize: number;
  compressed: boolean;
  naturalWidth: number;
  naturalHeight: number;
}

interface DecodedImage {
  source: CanvasImageSource;
  width: number;
  height: number;
  release: () => void;
}

function decodeWithImageElement(file: File): Promise<DecodedImage | null> {
  return new Promise((resolve) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      try {
        resolve({ source: img, width: img.naturalWidth, height: img.naturalHeight, release: () => URL.revokeObjectURL(url) });
      } catch {
        URL.revokeObjectURL(url);
        resolve(null);
      }
    };
    img.onerror = () => { URL.revokeObjectURL(url); resolve(null); };
    img.src = url;
  });
}

async function decodeImage(file: File): Promise<DecodedImage | null> {
  if (typeof createImageBitmap === 'function') {
    try {
      // imageOrientation: 'from-image' applies EXIF rotation so decoded
      // dimensions and pixels match what the <img> element would show.
      const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
      return { source: bitmap, width: bitmap.width, height: bitmap.height, release: () => bitmap.close() };
    } catch {
      // Older Safari lacks the options argument — fall back to <img> decoding.
    }
  }
  return decodeWithImageElement(file);
}

export async function compressIfNeeded(file: File): Promise<CompressResult> {
  const passthrough = (naturalWidth = 0, naturalHeight = 0): CompressResult => ({
    file,
    originalSize: file.size,
    compressed: false,
    naturalWidth,
    naturalHeight,
  });

  let decoded: DecodedImage | null = null;
  try {
    decoded = await decodeImage(file);
  } catch {
    return passthrough();
  }
  if (!decoded) return passthrough();
  const { width: w, height: h } = decoded;

  try {
    // Decoded to zero size (e.g. an SVG with no intrinsic dimensions) — a
    // canvas re-encode would just replace the image with a blank 1×1 JPEG.
    if (w === 0 || h === 0) return passthrough();
    if (isPassthroughImage(file)) return passthrough(w, h);
    const needsOrientationFix = (await jpegExifOrientation(file) ?? 1) > 1;
    if (!needsOrientationFix && file.size <= COMPRESS_THRESHOLD && w <= MAX_EDGE && h <= MAX_EDGE) {
      return passthrough(w, h);
    }

    const scale = Math.min(1, MAX_EDGE / Math.max(w, h));
    const tw = Math.max(1, Math.round(w * scale));
    const th = Math.max(1, Math.round(h * scale));
    const canvas = document.createElement('canvas');
    canvas.width = tw;
    canvas.height = th;
    const ctx = canvas.getContext('2d');
    if (!ctx) return passthrough(w, h);
    ctx.drawImage(decoded.source, 0, 0, tw, th);

    const keepPng = pngHasAlpha(file);
    const outType = keepPng ? 'image/png' : 'image/jpeg';
    const quality = keepPng ? undefined : 0.85;
    const blob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob(resolve, outType, quality);
    });
    if (!blob) return passthrough(w, h);
    // A larger re-encode gains nothing — keep the original file, unless the
    // encode was for orientation normalization (correctness beats size).
    if (blob.size >= file.size && !needsOrientationFix) return passthrough(w, h);

    const ext = keepPng ? 'png' : 'jpg';
    const newName = (file.name || 'image').replace(/\.[^.]+$/, '') + '.compressed.' + ext;
    const newFile = new File([blob], newName, { type: outType });
    return { file: newFile, originalSize: file.size, compressed: true, naturalWidth: tw, naturalHeight: th };
  } catch {
    return passthrough(w, h);
  } finally {
    decoded.release();
  }
}

export function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(fr.result as string);
    fr.onerror = () => reject(fr.error);
    fr.readAsDataURL(file);
  });
}
