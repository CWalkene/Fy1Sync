/**
 * 收藏的直播间: links the viewer keeps to load again in one click, from 添加直播间 and from
 * either side's panel. Main stores them (`listSavedRooms`, `saveRoom`, `removeSavedRoom`);
 * this keeps the list for the window so both places show it at once and agree.
 */

import { useEffect, useState } from 'react'
import { apiClient } from '../app/apiClient'
import type { SavedRoom, SaveRoomInput } from '../../electron/featureContracts'
import type { MediaDescriptor } from '../core/types'
import { sourceTitle } from './sources'
import { savedRoomKey } from '../core/savedRoomIdentity'
import { displayError } from '../core/errorDetails'

export type { SavedRoom }

/** Platforms whose link can be loaded again; files and fixtures have nothing to keep. */
const KEEPABLE = new Set(['youtube', 'twitch', 'douyu', 'bilibili', 'huya', 'douyin', 'direct'])

export function canSave(descriptor: MediaDescriptor | null | undefined): descriptor is MediaDescriptor {
  return !!descriptor && !!descriptor.input && KEEPABLE.has(descriptor.platform ?? '')
}

let rooms: SavedRoom[] | null = null
let pending: Promise<void> | null = null
let releaseEvents: (() => void) | null = null
let revision = 0
let readError = ''
let loading = false
const listeners = new Set<() => void>()
const notify = (): void => { for (const listener of listeners) listener() }
const publish = (next: SavedRoom[]): void => { revision++; rooms = next; readError = ''; loading = false; notify() }

function load(): Promise<void> {
  if (pending) return pending
  const started = revision
  readError = ''
  loading = true
  notify()
  const request = apiClient.feature('listSavedRooms', undefined).then((result) => {
    if (started !== revision) return
    if (result.ok && Array.isArray(result.value)) publish(result.value)
    else readError = result.ok ? '收藏读取失败，请重试' : displayError(result).message
  }).catch(caught => {
    if (started === revision) readError = displayError(caught, '收藏读取失败，请重试').message
  }).finally(() => {
    if (pending === request) { pending = null; loading = false; notify() }
  })
  pending = request
  return pending
}

export function useSavedRoomsState(enabled = true): { rooms: SavedRoom[] | null; error: string; loading: boolean; retry: () => void } {
  const snapshot = () => ({ rooms, error: readError, loading })
  const [value, setValue] = useState(snapshot)
  useEffect(() => {
    if (!enabled) return
    const listener = (): void => setValue(snapshot())
    listeners.add(listener)
    releaseEvents ??= apiClient.subscribeFeatures(event => {
      const value = event.data as { rooms?: SavedRoom[] } | null
      if (event.topic === 'saved-rooms' && Array.isArray(value?.rooms)) publish(value.rooms)
    })
    if (rooms === null && !readError) void load()
    listener()
    // Keep one subscription for the window even while every favorites panel is closed.
    return () => { listeners.delete(listener) }
  }, [enabled])
  return { ...value, retry: () => { void load() } }
}

/** The saved rooms, newest first; `null` until the first successful read. */
export function useSavedRooms(enabled = true): SavedRoom[] | null {
  return useSavedRoomsState(enabled).rooms
}

export function savedFor(list: readonly SavedRoom[] | null, descriptor: MediaDescriptor | null | undefined): SavedRoom | null {
  if (!list || !descriptor?.platform || !descriptor.input) return null
  const keys = [savedRoomKey(descriptor.platform, descriptor.input)]
  if (descriptor.sourceRoom) {
    const canonical = savedRoomKey(descriptor.platform, descriptor.sourceRoom)
    if (!keys.includes(canonical)) keys.push(canonical)
  }
  return list.find(room => room.platform === descriptor.platform
    && (keys.includes(savedRoomKey(room.platform, room.input))
      || (room.metadata && keys.includes(savedRoomKey(room.platform, room.metadata.url))))) ?? null
}

function upsertPublished(saved: SavedRoom): void {
  const existing = rooms ?? []
  const current = existing.find(room => room.id === saved.id)
  const merged = current && (current.lastAttemptAt ?? 0) > (saved.lastAttemptAt ?? 0)
    ? { ...current, label: saved.label, ...(saved.headers ? { headers: saved.headers } : {}) }
    : saved
  publish(current ? existing.map(room => room.id === saved.id ? merged : room) : [merged, ...existing])
}

export async function saveRoom(descriptor: MediaDescriptor): Promise<string | null> {
  if (!canSave(descriptor)) return '此片源不能收藏'
  const label = descriptor.platform === 'direct' && descriptor.customLabel
    ? descriptor.label
    : sourceTitle(descriptor)
  const result = await apiClient.feature('saveRoom', {
    role: 'commentary',
    input: descriptor.input,
    platform: descriptor.platform!,
    label,
    ...(descriptor.platform === 'direct' && descriptor.directHeaders ? { headers: descriptor.directHeaders } : {}),
  })
  if (!result.ok) return result.message
  upsertPublished(result.value)
  return null
}

export async function addSavedRoom(input: Omit<SaveRoomInput, 'role'>): Promise<string | null> {
  const result = await apiClient.feature('saveRoom', { ...input, role: 'commentary' })
  if (!result.ok) return result.code === 'invalid-arguments' ? '请输入该平台的有效直播间链接或房间号' : result.message
  upsertPublished(result.value)
  return null
}

export async function reorderSavedRooms(ids: string[]): Promise<string | null> {
  const started = revision
  const result = await apiClient.feature('reorderSavedRooms', { ids })
  if (!result.ok) return result.message
  if (started === revision) publish(result.value)
  return null
}

export async function refreshSavedRooms(id?: string): Promise<string | null> {
  const started = revision
  const result = await apiClient.feature('refreshSavedRooms', id ? { id } : undefined)
  if (!result.ok) return result.message
  if (started === revision) publish(result.value)
  return null
}

export async function removeSavedRoom(id: string): Promise<string | null> {
  const result = await apiClient.feature('removeSavedRoom', { id })
  if (!result.ok) return result.message
  publish((rooms ?? []).filter((room) => room.id !== id))
  return null
}

/** Test seam. */
export function resetSavedRooms(): void {
  rooms = null
  pending = null
  readError = ''
  loading = false
  revision++
  releaseEvents?.()
  releaseEvents = null
}
