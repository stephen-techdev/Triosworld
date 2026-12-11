/**
 * Device-appropriate, CDN-delivered image URLs.
 *
 * Two delivery paths:
 *
 *  1. Cloudinary fetch mode (preferred). When VITE_CLOUDINARY_CLOUD_NAME is
 *     set, any public gateway upload is rewritten to
 *         https://res.cloudinary.com/<cloud>/image/fetch/f_auto,q_auto,w_…/<src>
 *     Cloudinary pulls the original once, then serves an AVIF/WebP variant of
 *     the exact width from its global CDN. That removes the Vercel function →
 *     D1 hop from every storefront image, and the browser downloads tens of
 *     KB instead of a 2400px original. No storage migration is needed: the
 *     source URLs already in Neon keep working.
 *
 *  2. Legacy same-origin delivery. Without a Cloudinary cloud the helpers
 *     fall back to the existing behaviour: a 700px WebP sibling in
 *     `product-images-opt`, and untouched URLs for everything else.
 *
 * The homepage also pulls campaign shots from Pexels, where every URL can ask
 * for the exact width a slot needs (`?w=`), so those get their own resize path.
 */

const CLOUD_NAME = String(import.meta.env.VITE_CLOUDINARY_CLOUD_NAME ?? '').trim();
const CLOUDINARY_HOST = 'https://res.cloudinary.com';

/** Public objects served by the Neon/D1 storage gateway. */
const STORAGE_PUBLIC = /\/storage\/v1\/object\/public\//i;

/** True once a Cloudinary cloud name is configured at build time. */
export const cloudinaryEnabled = Boolean(CLOUD_NAME);

/** Is this one of our own public storage uploads? */
export function isStorageImage(url: string | undefined): boolean {
  return Boolean(url && STORAGE_PUBLIC.test(url));
}

export interface CloudinaryOptions {
  /** Target CSS width in pixels. Omit to keep the original size. */
  width?: number;
  /** Target CSS height in pixels. */
  height?: number;
  /** Cloudinary crop mode; `c_limit` never upscales a small original. */
  crop?: string;
  /** `auto` (default) lets Cloudinary pick the smallest acceptable quality. */
  quality?: string;
}

/**
 * Wrap one public storage URL in Cloudinary's fetch delivery.
 *
 * Returns the input untouched when Cloudinary is not configured, when the URL
 * is already a Cloudinary URL, or when it is not one of our public uploads
 * (Pexels and other hosts have their own resize/CDN story).
 */
export function cloudinaryImage(
  url: string | undefined,
  { width, height, crop = 'c_limit', quality = 'auto' }: CloudinaryOptions = {},
): string | undefined {
  if (!url) return url;
  if (!CLOUD_NAME) return url;
  if (url.startsWith(`${CLOUDINARY_HOST}/`)) return url;
  if (!/^https?:\/\//i.test(url) || !isStorageImage(url)) return url;

  const transform = ['f_auto', `q_${quality}`];
  if (width) transform.push(`w_${Math.round(width)}`);
  if (height) transform.push(`h_${Math.round(height)}`);
  transform.push(crop, 'dpr_auto');

  // Fetch sources must be percent-encoded so query strings and special
  // characters in the original path cannot be mistaken for transformation
  // syntax.
  return `${CLOUDINARY_HOST}/${CLOUD_NAME}/image/fetch/${transform.join(',')}/${encodeURIComponent(url)}`;
}

export function sizedImage(url: string | undefined, width: number): string | undefined {
  if (!url) return url;

  // Our own uploads: let Cloudinary resize and re-encode them.
  if (CLOUD_NAME && isStorageImage(url)) return cloudinaryImage(url, { width });

  try {
    const u = new URL(url);
    if (u.hostname !== 'images.pexels.com') return url;

    const w = Number(u.searchParams.get('w')) || 0;
    const h = Number(u.searchParams.get('h')) || 0;
    // Keep a crop's aspect when both sides were fixed by the operator.
    const targetH = w > 0 && h > 0 ? Math.max(1, Math.round(h * (width / w))) : null;
    if (targetH) u.searchParams.set('h', String(targetH));
    u.searchParams.set('w', String(Math.round(width)));
    u.searchParams.set('auto', 'compress');
    u.searchParams.set('cs', 'tinysrgb');
    return u.toString();
  } catch {
    return url;
  }
}

/** A srcset of the same image at the widths an art-directed slot can use. */
export function imageSrcSet(url: string | undefined, widths: number[]): string | undefined {
  if (!url) return url;
  const entries = widths
    .map(w => [sizedImage(url, w), w] as const)
    .filter(([src]) => Boolean(src))
    .map(([src, w]) => `${src} ${w}w`);
  return entries.length ? entries.join(', ') : undefined;
}

/**
 * A storefront product image.
 *
 * With Cloudinary configured this is a right-sized, auto-format CDN URL. The
 * `width` is the CSS width the slot renders at; `dpr_auto` adds the retina
 * factor server-side. Without Cloudinary it maps onto the 700px WebP sibling
 * in `product-images-opt`; callers pair it with `onError={thumbFallback}` so a
 * missing variant can never appear broken.
 */
export function productImage(url: string | undefined, width = 700): string | undefined {
  if (!url) return url;

  if (CLOUD_NAME && isStorageImage(url)) return cloudinaryImage(url, { width });

  const m = url.match(/^(https?:\/\/[^/]+)\/storage\/v1\/object\/public\/product-images\/(.+)$/);
  if (!m) return url;
  const clean = m[2].split('?')[0].replace(/\.(jpe?g|png|webp)$/i, '');
  return `${m[1]}/storage/v1/object/public/product-images-opt/${clean}.webp`;
}

/** Backwards-compatible card thumbnail (700px). */
export function productThumb(url: string | undefined): string | undefined {
  return productImage(url, 700);
}

/** Swap a failed thumb back to its original — attach as the img's onError. */
export function thumbFallback(event: { currentTarget: HTMLImageElement }) {
  const el = event.currentTarget;
  if (el.dataset.thumbFellBack) return;
  el.dataset.thumbFellBack = '1';
  const original = el.dataset.originalSrc;
  if (original) el.src = original;
}
