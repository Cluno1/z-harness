/** Reads an image file and returns its bytes, unchanged unless the caller asks for a crop or compression. */

import { readFile, stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { createLazyRequire } from '@deepseek-ai/dsh-lazy-require'
import type sharp from 'sharp'
import type { Metadata } from 'sharp'
import { ExecutorError } from './errors.ts'

const requireSharp = createLazyRequire<typeof sharp>('sharp', import.meta.url)

const DEFAULT_MAX_BYTES = 10 * 1024 * 1024
const DEFAULT_QUALITY = 80
const FORMATS = ['png', 'jpeg', 'webp', 'gif'] as const
type Format = typeof FORMATS[number]

/** Input of `read_image`. */
export interface ImageRequest {
  readonly file_path: string
  readonly max_bytes?: number
  readonly crop?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
  readonly compress?: { readonly max_side?: number; readonly quality?: number; readonly format?: string }
}

/** Sizes as a viewer sees them, after the file's rotation mark is applied. */
interface Size { readonly width: number; readonly height: number }

/** An image in a reply; `data` is base64. */
export interface ReplyImage extends Size {
  readonly mediaType: string
  readonly bytes: number
  readonly original: Size & { readonly bytes: number }
  readonly data: string
}

type ImageReply = { readonly text: string; readonly image: ReplyImage } | { readonly isError: true; readonly text: string }

const readable = (bytes: number): string => bytes < 1024 * 1024 ? `${Math.ceil(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`
const isFormat = (format: string): format is Format => (FORMATS as readonly string[]).includes(format)

function viewedSize({ width, height, orientation }: Metadata): Size {
  return orientation !== undefined && orientation >= 5 ? { width: height, height: width } : { width, height }
}

function checkOptions({ file_path, crop, compress }: ImageRequest): void {
  if (!isAbsolute(file_path)) throw new ExecutorError('INVALID_INPUT', 'file_path must be an absolute path')
  if (crop !== undefined && (crop.width === 0 || crop.height === 0)) throw new ExecutorError('INVALID_INPUT', 'crop.width and crop.height must be at least 1')
  if (compress === undefined) return
  const { max_side, quality, format } = compress
  if (max_side === 0) throw new ExecutorError('INVALID_INPUT', 'compress.max_side must be at least 1')
  if (quality !== undefined && (quality < 1 || quality > 100)) throw new ExecutorError('INVALID_INPUT', 'compress.quality must be from 1 to 100')
  if (format !== undefined && format !== 'jpeg' && format !== 'webp') throw new ExecutorError('INVALID_INPUT', 'compress.format must be jpeg or webp')
}

/** Apply the requested crop, then the requested compression. A crop alone stays lossless. */
async function transform(
  source: Buffer, size: Size, hasAlpha: boolean, { crop, compress }: ImageRequest,
): Promise<Size & { data: Buffer; format: string }> {
  // `rotate()` applies the rotation mark, so crop coordinates match what a viewer sees.
  let image = requireSharp()(source).rotate()
  if (crop !== undefined) {
    if (crop.x >= size.width || crop.y >= size.height) {
      throw new ExecutorError('INVALID_INPUT', `crop starts outside the image, which is ${size.width}x${size.height}`)
    }
    image = image.extract({
      left: crop.x, top: crop.y, width: Math.min(crop.width, size.width - crop.x), height: Math.min(crop.height, size.height - crop.y),
    })
  }
  if (compress === undefined) {
    image = image.png()
  } else {
    const { max_side, quality = DEFAULT_QUALITY, format = hasAlpha ? 'webp' : 'jpeg' } = compress
    if (max_side !== undefined) image = image.resize({ width: max_side, height: max_side, fit: 'inside', withoutEnlargement: true })
    image = format === 'webp' ? image.webp({ quality }) : image.flatten({ background: '#fff' }).jpeg({ quality })
  }
  const { data, info } = await image.toBuffer({ resolveWithObject: true })
  return { data, format: info.format, width: info.width, height: info.height }
}

/**
 * Read an image for any caller; whether a model can see images is the caller's concern.
 * @param request - checked field types; values are checked here.
 * @returns the image, or a tool failure for a missing or unsupported file; throws {@link ExecutorError} for a refused request.
 */
export async function readImage(request: ImageRequest): Promise<ImageReply> {
  checkOptions(request)
  const { file_path: path, max_bytes: limit = DEFAULT_MAX_BYTES } = request
  const failed = (reason: string): ImageReply => ({ isError: true, text: `Error: cannot read "${path}" as an image: ${reason}` })
  let source: Buffer
  try {
    if (!(await stat(path)).isFile()) return failed('not a regular file')
    source = await readFile(path)
  } catch (error) {
    return failed((error as Error).message)
  }
  let metadata: Metadata
  try {
    metadata = await requireSharp()(source, { limitInputPixels: false }).metadata()
  } catch {
    return failed('the file is damaged or not an image')
  }
  if (!isFormat(metadata.format)) return failed(`${metadata.format} is not supported; use PNG, JPEG, WebP or GIF`)
  const size = viewedSize(metadata)
  let result: Size & { data: Buffer; format: string } = { data: source, format: metadata.format, ...size }
  if (request.crop !== undefined || request.compress !== undefined) {
    try {
      result = await transform(source, size, metadata.hasAlpha, request)
    } catch (error) {
      if (error instanceof ExecutorError) throw error
      return failed((error as Error).message)
    }
  }
  const { data, format, width, height } = result
  if (limit !== 0 && data.length > limit) {
    throw new ExecutorError('RESULT_TOO_LARGE', `the image is ${width}x${height} and ${readable(data.length)}, over the limit of ${readable(limit)}; pass compress to shrink it, crop to take a part of it, or a larger max_bytes (0 for no limit)`)
  }
  const original = { bytes: source.length, ...size }
  const changed = data === source ? '' : `, made from ${size.width}x${size.height}, ${readable(source.length)}`
  return {
    text: `${format} image, ${width}x${height}, ${readable(data.length)}${changed}`,
    image: { mediaType: `image/${format}`, bytes: data.length, width, height, original, data: data.toString('base64') },
  }
}
