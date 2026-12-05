import { eq, useLiveQuery } from '@tanstack/react-db'
import { renderHook, waitFor } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { createCollection } from '../src'
import { realtimeClientFor } from '../src/transport'
import {
    authenticateTestUser,
    clearAuth,
    getTestAuthorId,
    getTestSlug,
    pb,
    topicFilter,
    waitForLoadFinish,
} from './helpers'
import type { Books, Schema } from './schema'

/**
 * The SDK removes a topic's listener at once when the topic closes, so a
 * delete the server already queued for that topic is lost. The other topics
 * still deliver the delete. When the closed topic releases its rows, the
 * deleted row must not go back to the queries whose delete already arrived.
 */
describe('a topic release does not re-hold a row deleted on another topic', () => {
    beforeAll(async () => {
        await authenticateTestUser()
    })

    afterAll(() => {
        clearAuth()
    })

    afterEach(() => {
        vi.restoreAllMocks()
    })

    // Drops the delete events of every topic whose filter contains `marker`,
    // as a listener the SDK removed before the event arrived would. Returns
    // the ids of the deletes the other topics delivered.
    const loseDeletesOn = (marker: string) => {
        const delivered: string[] = []
        const client = realtimeClientFor(pb)
        const real = client.subscribe.bind(client)
        vi.spyOn(client, 'subscribe').mockImplementation((topic, listener) => {
            if (!topic.startsWith('books')) return real(topic, listener)
            const lost = topicFilter(topic)?.includes(marker) === true
            return real(topic, event => {
                const { action, record } = event as { action: string; record: { id: string } }
                if (action === 'delete' && lost) return
                listener(event)
                if (action === 'delete') delivered.push(record.id)
            })
        })
        return delivered
    }

    it('removes the row when the lost-delete topic closes', async () => {
        const isbn = getTestSlug('rdr')
        const title = `Rehome Delete ${getTestSlug('t')}`
        const delivered = loseDeletesOn(title)
        const books = createCollection<Schema>(pb)('books', {
            syncMode: 'on-demand',
            realtime: 'query',
            subsetGcTime: 300,
        })
        const author = await getTestAuthorId()
        const byIsbn = renderHook(() =>
            useLiveQuery(q => q.from({ b: books }).where(({ b }) => eq(b.isbn, isbn)))
        )
        const byTitle = renderHook(() =>
            useLiveQuery(q => q.from({ b: books }).where(({ b }) => eq(b.title, title)))
        )
        let id: string | undefined
        try {
            await waitForLoadFinish(byIsbn.result, 10000)
            await waitForLoadFinish(byTitle.result, 10000)
            await books.waitForSubscription()
            // Created after both topics opened, so each topic's create event
            // holds the row, as in the app's create form.
            const row = await pb.collection('books').create<Books>({
                title,
                isbn,
                genre: 'Fiction',
                author,
                published_date: '',
                page_count: 1,
            })
            id = row.id
            await waitFor(
                () => {
                    expect(byIsbn.result.current.data.map(b => b.id)).toEqual([row.id])
                    expect(byTitle.result.current.data.map(b => b.id)).toEqual([row.id])
                },
                { timeout: 5000 }
            )

            await pb.collection('books').delete(row.id)
            await waitFor(() => expect(delivered).toContain(row.id), { timeout: 5000 })
            // The title topic lost its delete, so it still holds the row.
            expect(books.has(row.id)).toBe(true)

            // The title query parks, expires and closes its topic.
            byTitle.unmount()
            await waitFor(() => expect(books.has(row.id)).toBe(false), { timeout: 5000 })
            expect(byIsbn.result.current.data).toEqual([])
        } finally {
            byIsbn.unmount()
            byTitle.unmount()
            if (id) {
                await pb
                    .collection('books')
                    .delete(id)
                    .catch(() => {})
            }
        }
    }, 30000)
})
