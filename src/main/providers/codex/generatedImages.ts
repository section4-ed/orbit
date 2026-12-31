import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { basename, isAbsolute, join } from 'node:path'
import { base64Bytes, MAX_IMAGE_BYTES, type Attachment } from '../../../shared/attachments'
import { readImageFile } from '../../localImages'

const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex')
const JPEG_SIGNATURE = Buffer.from('ffd8ff', 'hex')
const MAX_IMAGE_BASE64_LENGTH = Math.ceil(MAX_IMAGE_BYTES / 3) * 4

function imageType(bytes: Buffer): 'image/png' | 'image/jpeg' | undefined {
  if (bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) return 'image/png'
  if (bytes.subarray(0, JPEG_SIGNATURE.length).equals(JPEG_SIGNATURE)) return 'image/jpeg'
}

export function inlineGeneratedImage(data: unknown, maxBytes: number): Attachment | null {
  if (typeof data !== 'string' || data.length > MAX_IMAGE_BASE64_LENGTH || data.length % 4 === 1 ||
      (data.endsWith('=') && data.length % 4 !== 0) || !/^[A-Za-z0-9+/]+={0,2}$/.test(data) ||
      base64Bytes(data) > maxBytes) return null
  const mediaType = imageType(Buffer.from(data.slice(0, 12), 'base64'))
  return mediaType ? { mediaType, data } : null
}

/** The only provider path eligible for reading, with the thread and basename each a single component. */
export function savedGeneratedImage(home: string, threadId: string, path: unknown): { read(maxBytes: number): Promise<Attachment | null> } | null {
  if (process.platform !== 'darwin' || !isAbsolute(home) || home.split('/').some(part => part === '.' || part === '..') ||
      typeof threadId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(threadId) ||
      typeof path !== 'string' || path.length > 1023 || /[\\\x00-\x1f\x7f]/.test(path)) return null
  const name = basename(path)
  if (!name || name === '.' || name === '..' || path !== join(home, 'generated_images', threadId, name)) return null
  return { read: maxBytes => readGeneratedImage(path, maxBytes) }
}

// Darwin's sys/fcntl.h flag. Node exposes O_NOFOLLOW, which protects only the last component.
const O_NOFOLLOW_ANY = 0x20000000

/** Pin the file with the kernel's no-symlink check for every ancestor before reading through the pinned descriptor. */
async function readGeneratedImage(path: string, maxBytes: number): Promise<Attachment | null> {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | O_NOFOLLOW_ANY)
    try {
      // On macOS /dev/fd duplicates the open file. readImageFile still checks regularity and bounds on that handle.
      const bytes = await readImageFile(`/dev/fd/${file.fd}`, maxBytes)
      const mediaType = bytes && imageType(bytes)
      return bytes && mediaType ? { mediaType, data: bytes.toString('base64') } : null
    } finally {
      await file.close()
    }
  } catch {
    return null
  }
}
