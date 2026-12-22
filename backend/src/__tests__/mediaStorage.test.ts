import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  deleteMediaByUrl,
  mediaContentType,
  mediaKeyFromUrl,
  parseMediaKey,
  purgeCameraMediaDir,
  realMediaPath,
  resolveMediaKey,
} from '../services/mediaStorage.js'

const CAMERA = '0299b553-0493-4e64-b518-de3c649d96d1'

describe('mediaStorage key validation', () => {
  it.each([
    ['../etc/passwd'],
    ['cam/../../secret.jpg'],
    ['/abs/path.jpg'],
    ['cam\\..\\x.jpg'],
    ['cam/.hidden.jpg'],
    ['cam/x.jpg\0'],
    [''],
    ['a/b/c/d/e.jpg'],
  ])('rejects unsafe key %j', (key) => {
    expect(parseMediaKey(key)).toBeNull()
    expect(resolveMediaKey(key, '/data/media')).toBeNull()
  })

  it('resolves a normal camera key inside the root', () => {
    expect(resolveMediaKey(`${CAMERA}/snap_1.jpg`, '/data/media')).toBe(
      `/data/media/${CAMERA}/snap_1.jpg`,
    )
  })

  it('extracts keys from relative and absolute media URLs only', () => {
    expect(mediaKeyFromUrl(`/api/media/${CAMERA}/a.jpg`)).toBe(`${CAMERA}/a.jpg`)
    expect(mediaKeyFromUrl(`https://ppe.example/api/media/${CAMERA}/a.jpg?x=1`)).toBe(
      `${CAMERA}/a.jpg`,
    )
    expect(mediaKeyFromUrl(`/api/media/..%2F..%2Fetc%2Fpasswd`)).toBeNull()
    expect(mediaKeyFromUrl('http://host/snapshots/cam/a.jpg')).toBeNull()
    expect(mediaKeyFromUrl(null)).toBeNull()
  })

  it('maps known extensions to content types and rejects others', () => {
    expect(mediaContentType('c/a.JPG')).toBe('image/jpeg')
    expect(mediaContentType('c/a.mp4')).toBe('video/mp4')
    expect(mediaContentType('c/a.html')).toBeNull()
  })
})

describe('mediaStorage filesystem', () => {
  let root: string
  let outside: string

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppe-media-'))
    outside = await mkdtemp(join(tmpdir(), 'ppe-outside-'))
    await mkdir(join(root, CAMERA))
    await writeFile(join(root, CAMERA, 'keep.jpg'), 'k')
    await writeFile(join(root, CAMERA, 'drop.jpg'), 'd')
    await writeFile(join(outside, 'secret.jpg'), 's')
    await symlink(join(outside, 'secret.jpg'), join(root, CAMERA, 'link.jpg'))
  })

  afterAll(async () => {
    await rm(root, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  })

  it('refuses symlinks that escape the media root', async () => {
    expect(await realMediaPath(`${CAMERA}/link.jpg`, root)).toBeNull()
    expect(await realMediaPath(`${CAMERA}/keep.jpg`, root)).toMatch(/keep\.jpg$/)
    expect(await realMediaPath(`${CAMERA}/missing.jpg`, root)).toBeNull()
  })

  it('deletes by URL and purges a camera folder except kept keys', async () => {
    expect(await deleteMediaByUrl(`/api/media/${CAMERA}/drop.jpg`, root)).toBe(true)
    expect(await deleteMediaByUrl(`/api/media/${CAMERA}/drop.jpg`, root)).toBe(false)
    const removed = await purgeCameraMediaDir(CAMERA, new Set([`${CAMERA}/keep.jpg`]), root)
    expect(removed).toBe(1)
    expect(await realMediaPath(`${CAMERA}/keep.jpg`, root)).not.toBeNull()
  })
})
