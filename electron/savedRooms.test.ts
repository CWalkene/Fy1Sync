import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FEATURE_METHODS } from './featureContracts'
import type { SavedRoomMetadata } from './featureContracts'
import { SavedRoomsStore, type SavedRoomsOptions, type SavedRoomsStorage } from './savedRooms'

const runtime = path.resolve(os.tmpdir())
const roots: string[] = []
const source = { role: 'commentary' as const, input: '6657', platform: 'douyu', label: '赛事解说' }

function fixture(options: SavedRoomsOptions = {}) {
  fs.mkdirSync(runtime, { recursive: true })
  const root = fs.mkdtempSync(path.join(runtime, 'saved-rooms-test-'))
  roots.push(root)
  let sequence = 0, time = 1000
  const create = () => new SavedRoomsStore(root, { id: () => `id-${++sequence}`, now: () => time++, ...options })
  return { root, file: path.join(root, 'rooms', 'saved.json'), create, store: create() }
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    if (path.dirname(root) !== runtime || !path.basename(root).startsWith('saved-rooms-test-')) throw new Error('Unexpected test directory')
    fs.rmSync(root, { recursive: true, force: true })
  }
})

describe('saved room storage', () => {
  it('persists and detaches successful metadata, retaining it through a failed attempt', () => {
    const f = fixture(), room = f.store.save(source)
    const metadata: SavedRoomMetadata = { roomId: '6657', url: 'https://www.douyu.com/6657', nickname: '主播', title: '上次标题',
      avatarUrl: '/room-image/' + 'a'.repeat(64) + '.png', coverUrl: null, status: 'offline',
      lastStartedAt: 1000, startTimeSource: 'platform', collectedAt: 2000 }
    f.store.recordAttempt(room.id, 2000, metadata)
    metadata.title = '外部修改'
    f.store.list()[0]!.metadata!.nickname = '外部修改'
    f.store.recordAttempt(room.id, 3000, '本次请求失败')
    expect(f.create().list()[0]).toMatchObject({ metadata: { title: '上次标题', nickname: '主播', status: 'offline' }, lastAttemptAt: 3000, refreshError: '本次请求失败' })
  })

  it('deduplicates canonical links before collection and aliases after authoritative resolution', () => {
    const f = fixture()
    const first = f.store.save(source)
    expect(f.store.save({ ...source, input: 'https://www.douyu.com/6657?from=test' }).id).toBe(first.id)
    const canonical = f.store.save({ ...source, input: '6979222' })
    expect(f.store.list()).toHaveLength(2)
    f.store.recordAttempt(first.id, 2000, { roomId: '6979222', url: 'https://www.douyu.com/6979222', nickname: '主播', title: '标题',
      avatarUrl: null, coverUrl: null, status: 'offline', lastStartedAt: null, startTimeSource: null, collectedAt: 2000 })
    expect(f.store.list()).toHaveLength(1)
    expect(f.store.list()[0]!.id).not.toBe(canonical.id)
    expect(f.store.save({ ...source, input: '6979222' }).id).toBe(first.id)
  })

  it('does not permit renderer-supplied snapshots or remote image paths', () => {
    const f = fixture()
    expect(() => f.store.save({ ...source, metadata: {} })).toThrow('收藏信息无效')
    const room = f.store.save(source)
    expect(() => f.store.recordAttempt(room.id, 2000, { roomId: '6657', url: 'https://www.douyu.com/6657', nickname: '主播', title: '标题',
      avatarUrl: 'https://evil.test/a.png', coverUrl: null, status: 'live', lastStartedAt: null, startTimeSource: null, collectedAt: 2000 })).toThrow('收藏信息无效')
    expect(f.store.list()[0]!.metadata).toBeUndefined()
  })

  it('registers all public methods in the IPC whitelist', () => {
    expect(FEATURE_METHODS).toEqual(expect.arrayContaining(['listSavedRooms', 'saveRoom', 'removeSavedRoom', 'reorderSavedRooms']))
  })

  it('persists privately, returns descending savedAt order and reloads without temporary files', () => {
    const f = fixture()
    expect(f.store.list()).toEqual([])
    const first = f.store.save(source)
    const second = f.store.save({ ...source, input: '1234' })
    expect(f.store.list()).toEqual([second, first])
    expect(f.create().list()).toEqual([second, first])
    expect(fs.readdirSync(path.dirname(f.file))).toEqual(['saved.json'])
  })

  it('deduplicates by platform/input, updates only the label, and rejects non-commentary saves', () => {
    const f = fixture()
    const first = f.store.save(source)
    expect(f.store.save({ ...source, label: '新名称' })).toEqual({ ...first, label: '新名称' })
    expect(() => f.store.save({ ...source, role: 'official' })).toThrow('收藏信息无效')
    expect(f.store.list()).toHaveLength(1)
    expect(f.create().list()).toHaveLength(1)
  })

  it('migrates legacy official records on load and deduplicates overlaps while keeping fresher metadata', () => {
    const officialMeta: SavedRoomMetadata = { roomId: '6979222', url: 'https://www.douyu.com/6979222', nickname: '玩机器', title: '解说中',
      avatarUrl: null, coverUrl: null, status: 'live', lastStartedAt: 1000, startTimeSource: 'platform', collectedAt: 2000 }
    const raw = {
      version: 1,
      rooms: [
        { id: 'legacy-official-dup', role: 'official', platform: 'douyu', input: '6657', label: '斗鱼 6657', savedAt: 100, metadata: officialMeta, lastAttemptAt: 2000, refreshError: null },
        { id: 'keep-commentary', role: 'commentary', platform: 'douyu', input: '6657', label: '解说 6657', savedAt: 200 },
        { id: 'legacy-official-only', role: 'official', platform: 'douyu', input: '1234', label: '斗鱼 1234', savedAt: 150 },
      ],
    }
    const save = vi.fn()
    const f = fixture({ store: { load: () => raw, save } })
    expect(save).not.toHaveBeenCalled()
    expect(f.store.list()).toEqual([
      { id: 'keep-commentary', role: 'commentary', platform: 'douyu', input: '6657', label: '解说 6657', savedAt: 200, metadata: officialMeta, lastAttemptAt: 2000, refreshError: null },
      { id: 'legacy-official-only', role: 'commentary', platform: 'douyu', input: '1234', label: '斗鱼 1234', savedAt: 150 },
    ])
  })

  it('removes a saved room and returns false for a missing id', () => {
    const f = fixture(), room = f.store.save(source)
    expect(f.store.remove({ id: room.id })).toEqual({ removed: true })
    expect(f.store.remove({ id: room.id })).toEqual({ removed: false })
    expect(f.create().list()).toEqual([])
  })

  it('reorders saved rooms persistently, preserves order through updates, and rejects invalid permutations', () => {
    const f = fixture()
    const first = f.store.save({ ...source, input: '100', label: '房间一' })
    const second = f.store.save({ ...source, input: '200', label: '房间二' })
    const third = f.store.save({ ...source, input: '300', label: '房间三' })
    expect(f.store.list().map(room => room.id)).toEqual([third.id, second.id, first.id])
    const reordered = f.store.reorder({ ids: [first.id, third.id, second.id] })
    expect(reordered.map(room => room.id)).toEqual([first.id, third.id, second.id])
    expect(f.create().list().map(room => room.id)).toEqual([first.id, third.id, second.id])
    f.store.save({ ...source, input: '300', label: '改名不改顺序' })
    expect(f.create().list().map(room => room.id)).toEqual([first.id, third.id, second.id])
    expect(() => f.store.reorder({ ids: [first.id, third.id] })).toThrow('收藏信息无效')
    expect(() => f.store.reorder({ ids: [first.id, first.id, second.id] })).toThrow('收藏信息无效')
    expect(() => f.store.reorder({ ids: [first.id, third.id, 'missing'] })).toThrow('收藏信息无效')
    expect(() => f.store.reorder({ ids: [first.id, third.id, second.id], extra: true })).toThrow('收藏信息无效')
    expect(f.store.list().map(room => room.id)).toEqual([first.id, third.id, second.id])
  })

  it('enforces 100 records while allowing an update at the limit', () => {
    let value: SavedRoomsStorage | undefined
    const f = fixture({ store: { load: () => value, save: next => { value = structuredClone(next) } } })
    for (let index = 1; index <= 100; index++) f.store.save({ ...source, input: String(index) })
    expect(f.store.list()).toHaveLength(100)
    expect(() => f.store.save({ ...source, input: '101' })).toThrow('最多收藏 100 个直播间')
    expect(f.store.save({ ...source, input: '1', label: '已更新' }).label).toBe('已更新')
    expect(value?.rooms).toHaveLength(100)
  })

  it('detaches returned rows and storage snapshots from its in-memory state', () => {
    const save = vi.fn((value: SavedRoomsStorage) => { value.rooms[0]!.label = 'changed by store' })
    const f = fixture({ store: { load: () => undefined, save } })
    const room = f.store.save(source)
    room.label = 'changed by caller'
    f.store.list()[0]!.input = '999'
    expect(f.store.list()[0]).toMatchObject(source)
  })

  it('preserves in-memory state after a failed save or removal', () => {
    const save = vi.fn()
    const f = fixture({ store: { load: () => undefined, save } })
    const room = f.store.save(source)
    save.mockImplementation(() => { throw new Error('disk failure') })
    expect(() => f.store.save({ ...source, label: 'changed' })).toThrow('直播间收藏保存失败')
    expect(() => f.store.remove({ id: room.id })).toThrow('直播间收藏保存失败')
    expect(f.store.list()).toEqual([room])
  })

  it('retains a corrupt JSON file during recovery and recovers on the next explicit save', () => {
    const f = fixture()
    fs.mkdirSync(path.dirname(f.file))
    fs.writeFileSync(f.file, '{broken')
    const recovered = f.create()
    expect(recovered.list()).toEqual([])
    expect(fs.readFileSync(f.file, 'utf8')).toBe('{broken')
    const room = recovered.save(source)
    expect(f.create().list()).toEqual([room])
  })

  it.each([
    { version: 2, rooms: [] },
    { version: 1, rooms: [{ ...source, id: 'id-1', savedAt: 0, platform: 'file' }] },
    { version: 1, rooms: [{ ...source, id: 'id-1', savedAt: -1 }] },
    { version: 1, rooms: [{ ...source, id: 'id-1', savedAt: 0 }, { ...source, id: 'id-1', savedAt: 1 }] },
    { version: 1, rooms: [{ ...source, id: 'id-1', savedAt: 0 }, { ...source, id: 'id-2', savedAt: 1 }] },
  ])('recovers safely from invalid stored schema %#', raw => {
    const save = vi.fn(), f = fixture({ store: { load: () => raw, save } })
    expect(f.store.list()).toEqual([])
    expect(save).not.toHaveBeenCalled()
  })


})

describe('saved room validation', () => {
  it('validates an explicitly selected Douyin room without changing the default Douyu interpretation', () => {
    const f = fixture()
    const douyin = f.store.save({ ...source, input: '6657', platform: 'douyin' })
    const douyu = f.store.save(source)
    expect(douyin).toMatchObject({ input: '6657', platform: 'douyin' })
    expect(douyu).toMatchObject({ input: '6657', platform: 'douyu' })
    expect(f.create().list()).toHaveLength(2)
    expect(f.store.save({ ...source, input: '抖音:6657', platform: 'douyin' })).toMatchObject({ id: douyin.id, input: '6657', platform: 'douyin' })
    expect(f.store.list()).toHaveLength(2)
  })
  it.each([
    ['youtube', 'We5j4c4AcDg'],
    ['youtube', 'https://www.youtube.com/watch?v=abc'],
    ['twitch', 'https://www.twitch.tv/eslcs'],
    ['douyu', 'https://www.douyu.com/6657'],
    ['bilibili', 'https://live.bilibili.com/1234'],
    ['huya', 'https://www.huya.com/6657'],
    ['douyin', 'https://live.douyin.com/6657'],
    ['douyin', 'https://v.douyin.com/TestShare/'],
    ['douyin', 'https://v.douyin.com/NKM8SvW_MGA/'],
    ['direct', 'https://cdn.example.com/live.m3u8'],
  ])('accepts the reusable %s source', (platform, input) => {
    const f = fixture()
    expect(f.store.save({ ...source, platform, input })).toMatchObject({ ...source, platform, input })
  })

  it('keeps the original input and accepts the exact character limits', () => {
    const f = fixture(), prefix = 'https://www.youtube.com/watch?v='
    const input = prefix + 'a'.repeat(500 - prefix.length)
    expect(f.store.save({ ...source, input, platform: 'youtube', label: '字'.repeat(100) })).toMatchObject({ input, label: '字'.repeat(100) })
    expect(f.store.save({ ...source, input: ' 6657 ' }).input).toBe(' 6657 ')
  })

  it.each([
    { role: 'other' }, { role: null }, { platform: 'file' }, { platform: 'test' }, { platform: 'unknown' },
    { input: '' }, { input: ' ' }, { input: '1'.repeat(501) }, { input: '6657\n' }, { input: '6657\x7f' },
    { input: '6657\x85' }, { input: 'file:///C:/video.mp4' }, { input: 'C:\\video.mp4' }, { input: 'C:/video.mp4' },
    { input: '\\\\server\\video.mp4' }, { input: '/test-sources/stream.m3u8', platform: 'direct' },
    { input: './video.mp4', platform: 'direct' }, { input: '../video.mp4', platform: 'direct' },
    { input: '~/video.mp4', platform: 'direct' }, { input: 'blob:https://app.test/id' }, { input: 'data:video/mp4,abc' },
    { input: 'https://www.twitch.tv/eslcs', platform: 'douyu' }, { input: 'not-a-room' },
    { label: '' }, { label: '字'.repeat(101) }, { label: 'bad\rlabel' }, { id: 'renderer-id' }, { savedAt: 0 },
  ])('rejects invalid source data %# before writing', patch => {
    const f = fixture()
    expect(() => f.store.save({ ...source, ...patch })).toThrow('收藏信息无效')
    expect(f.store.list()).toEqual([])
    expect(fs.existsSync(f.file)).toBe(false)
  })

  it('rejects accessors without executing them', () => {
    const f = fixture(), getter = vi.fn(() => '6657')
    const input = { ...source }
    Object.defineProperty(input, 'input', { enumerable: true, get: getter })
    expect(() => f.store.save(input)).toThrow('收藏信息无效')
    expect(getter).not.toHaveBeenCalled()
  })

  it.each([null, [], {}, { id: '' }, { id: 'a'.repeat(161) }, { id: 'id\n' }, { id: 'id', extra: true }])(
    'rejects invalid removal parameters %#', input => {
      expect(() => fixture().store.remove(input)).toThrow('收藏信息无效')
    },
  )
})
