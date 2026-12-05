import {
    BTreeIndex,
    type Collection,
    createCollection as createTanStackCollection,
    type DeleteMutationFn,
    type InsertMutationFn,
    type UpdateMutationFn,
    type UtilsRecord,
    whenSyncAccepted,
} from '@tanstack/db'
import type PocketBase from 'pocketbase'
import type { RecordSubscribeOptions, RecordSubscription } from 'pocketbase'
import { registerBatchTarget } from './batch-registry'
import {
    createExpandFiler,
    stripFetchedRelations,
    targetsAlong,
    withoutExpand,
} from './expand-filing'
import {
    joinPaths,
    normalizePaths,
    type RelationTargets,
    splitPaths,
    validateExpandPath,
} from './expand-paths'
import { createFetcher } from './fetch-records'
import { createHeldTargets } from './held-targets'
import { ACCEPTED, createLedger } from './ledger'
import { createLoadedSubsets } from './loaded-subsets'
import { logger } from './logger'
import { createMembership } from './membership'
import { REALTIME_TOPIC_MAX_LENGTH } from './pocketbase-limits'
import { createRealtimeSubscription } from './realtime-subscription'
import { idOf, updatedAtOf } from './records'
import type { PbRequest } from './request'
import { createSyncAdapter, type SyncAdapterDeps } from './sync-adapter'
import { createSyncedStore } from './synced-store'
import { transportFor } from './transport'
import type {
    CreateCollectionOptions,
    ExtractRecordType,
    HeldTarget,
    RealtimeMode,
    SchemaDeclaration,
} from './types'
import { createViewRegistry, createViews, type ViewTag } from './views'

const REALTIME_MODES: readonly RealtimeMode[] = ['collection', 'query']

/** How long the first message on a `liveTopics` topic waits for others before the reload. */
export const LIVE_TOPIC_WINDOW_MS = 100

function uniqueLiveTopics(collectionName: string, topics: readonly string[] = []): string[] {
    for (const topic of topics) {
        if (topic === '' || topic.length > REALTIME_TOPIC_MAX_LENGTH) {
            throw new Error(
                `Collection '${collectionName}': each liveTopics entry must be 1 to ${REALTIME_TOPIC_MAX_LENGTH} characters`
            )
        }
    }
    return [...new Set(topics)]
}

/**
 * Options applied to every collection built by a {@link createCollection} factory.
 */
export interface CreateCollectionFactoryOptions {
    /**
     * Extra options passed to every real-time subscription this factory creates,
     * such as `headers`, `filter`, `expand` or `fields`.
     *
     * Invoked on every subscribe attempt rather than read once: each filtered
     * entry of a `realtime: 'query'` collection and each restart (reconnect,
     * wider expand) calls it again, so a value captured at build time would go
     * stale.
     *
     * Returning `undefined` subscribes with no extra options.
     */
    subscribeOptions?: () => RecordSubscribeOptions | undefined
}

/**
 * pbtsdb's utilities on `collection.utils`. The same functions are also
 * assigned on the collection itself.
 */
export interface PbCollectionUtils<T extends object> extends UtilsRecord {
    /**
     * Land rows the server returned as confirmed state, for example a custom
     * endpoint's response. A row older than the stored one is ignored.
     * Resolves when the rows are accepted; they become visible with the
     * settlement of any persisting mutation, so a mutation handler can await it.
     * Throws on an eager collection that is idle: it does not start a full load.
     */
    accept: (rows: readonly T[]) => Promise<void>
    /**
     * Refetch every live query's subset (the whole collection in eager mode)
     * and release the realtime-topic and accepted holders of rows the results
     * do not confirm; rows a subset or a parent holds stay. Resolves when the
     * rows are accepted; they become visible with the settlement of any
     * persisting mutation.
     */
    reload: () => Promise<void>
    /**
     * Remove rows the server deleted, for example after a custom endpoint
     * deleted them. The rows leave every holder, and a fetch in flight does
     * not put them back. Resolves when the removal is accepted, so a custom
     * delete handler can await it. A no-op while the collection is not
     * syncing.
     */
    evict: (ids: readonly string[]) => Promise<void>
}

/**
 * Helpers added to collection instances.
 * @internal
 */
export interface CollectionSubscriptionHelpers<T extends object> {
    /** The PocketBase collection name */
    collectionName: string
    /** Wait for subscription to be established (useful in tests) */
    waitForSubscription: (timeout?: number) => Promise<void>
    /** Check if collection has an active subscription */
    isSubscribed: () => boolean
    /**
     * Relation targets declared through `relations`. Relation plumbing, not public API.
     * @internal
     */
    relationTargets: RelationTargets | undefined
    /**
     * Number of relation targets currently held live. Relation plumbing, not public API.
     * @internal
     */
    heldRelationTargetCount: () => number
    /**
     * Record that every row with `field === value` is now in this collection's store. Relation plumbing, not public API.
     * @internal
     */
    markSubsetLoaded: (field: string, value: string) => void
    /**
     * Number of field/value pairs currently marked loaded. Relation plumbing, not public API.
     * @internal
     */
    loadedSubsetCount: () => number
    /**
     * Hold this collection live as a relation target; see RelationTarget.holdLive. Relation plumbing, not public API.
     * @internal
     */
    holdLive: (holder: object) => HeldTarget
    /**
     * Receive rows a parent expanded into this collection; see RelationTarget.writeFiled. Relation plumbing, not public API.
     * @internal
     */
    writeFiled: (records: object[], holder: object) => Promise<boolean>
    /**
     * Release rows a parent stopped filing here; see RelationTarget.releaseFiled. Relation plumbing, not public API.
     * @internal
     */
    releaseFiled: (ids: readonly string[], holder: object) => void
    /**
     * A parent's fetch may file a subset here; see RelationTarget.expectFiling. Relation plumbing, not public API.
     * @internal
     */
    expectFiling: (field: string, settles: Promise<void>) => () => void
    /** See {@link PbCollectionUtils.accept}. */
    accept: PbCollectionUtils<T>['accept']
    /** See {@link PbCollectionUtils.reload}. */
    reload: PbCollectionUtils<T>['reload']
    /** See {@link PbCollectionUtils.evict}. */
    evict: PbCollectionUtils<T>['evict']
}

/**
 * Runtime shape of a built collection, before the public factory narrows it.
 * @internal
 */
export type BuiltCollection<T extends object> = Collection<
    T,
    string | number,
    PbCollectionUtils<T>,
    never,
    T
> &
    CollectionSubscriptionHelpers<T> & {
        fetchRelations: (...paths: string[]) => BuiltCollection<T>
        withRealtime: (mode: RealtimeMode) => BuiltCollection<T>
    }

/** @internal */
export interface BuildCollectionInput<
    Schema extends SchemaDeclaration,
    C extends keyof Schema & string,
> {
    pb: PocketBase
    factoryOptions: CreateCollectionFactoryOptions | undefined
    collectionName: C
    options: CreateCollectionOptions<Schema, C> | undefined
}

/** @internal */
export function buildCollection<Schema extends SchemaDeclaration, C extends keyof Schema & string>(
    input: BuildCollectionInput<Schema, C>
): BuiltCollection<ExtractRecordType<Schema, C>> {
    const { pb, factoryOptions, collectionName, options } = input
    type RecordType = ExtractRecordType<Schema, C>

    const relationTargets = options?.relations as RelationTargets | undefined
    for (const [key, target] of Object.entries(relationTargets ?? {})) {
        if (
            typeof target?.writeFiled !== 'function' ||
            typeof target.holdLive !== 'function' ||
            typeof target.expectFiling !== 'function'
        ) {
            throw new Error(
                `Collection '${collectionName}': relation '${key}' is not a pbtsdb collection`
            )
        }
    }
    const alwaysFetch = normalizePaths(options?.alwaysFetchRelations ?? [])
    for (const path of alwaysFetch) validateExpandPath(collectionName, relationTargets, path)
    const syncMode = options?.syncMode ?? 'eager'
    const realtimeMode: RealtimeMode = options?.realtime ?? 'collection'
    const refetchOnMutation = options?.refetchOnMutation ?? false
    const subsetGcTime = options?.subsetGcTime ?? 5000
    const loadRetryDelays = options?.loadRetryDelays ?? [1000, 2000, 4000, 8000, 15000, 30000]

    function assertRealtimeMode(mode: RealtimeMode): void {
        if (!REALTIME_MODES.includes(mode)) {
            throw new Error(
                `Collection '${collectionName}': unknown realtime mode '${String(mode)}'`
            )
        }
        if (mode === 'query' && syncMode !== 'on-demand') {
            throw new Error(
                `Collection '${collectionName}': realtime 'query' requires syncMode 'on-demand'`
            )
        }
    }
    assertRealtimeMode(realtimeMode)
    const liveTopics = uniqueLiveTopics(collectionName, options?.liveTopics)

    // Paths requested by views that have subscribed at least once. Eager fetches
    // read it because they cannot receive per-subset options; the realtime
    // subscription reads it so echoes carry every relation in use.
    const requestedExpand = new Set<string>()

    const pendingSubscribeExpand = () => joinPaths([...alwaysFetch, ...requestedExpand])

    function activeExpand(request: PbRequest): string | undefined {
        return joinPaths([
            ...alwaysFetch,
            ...splitPaths(request.expand),
            ...(syncMode === 'eager' ? requestedExpand : []),
        ])
    }

    // The factory's own subscribeOptions() merged with the expand union.
    function realtimeSubscribeOptions(): RecordSubscribeOptions | undefined {
        const base = factoryOptions?.subscribeOptions?.()
        const expand = joinPaths([
            ...splitPaths(pendingSubscribeExpand()),
            ...splitPaths(base?.expand),
        ])
        return expand ? { ...base, expand } : base
    }

    // Every held target, every subset mark and, in on-demand mode, every
    // accepted row exists to serve rows realtime keeps fresh; with nothing
    // live and nothing wanted, release them all.
    function releaseAll(): void {
        held.releaseAll()
        subsets.clear()
        if (syncMode === 'on-demand') membership.drop([ACCEPTED])
    }

    // In eager mode the whole collection stays loaded after the last
    // subscriber leaves, until GC, so a topic's rows keep their holder until
    // reload() or cleanup. In on-demand mode they leave with the topic,
    // except rows a live query matches: a filter entry stays closed while
    // '*' is open, so a row created meanwhile came only on '*'.
    function releaseTopic(topic: string): void {
        if (syncMode === 'eager') return
        rehome(ledger.idsOf(topic))
        if (membership.drop([topic]) === false) {
            logger.debug('Ignoring topic release while sync is not running', {
                collectionName,
                topic,
            })
        }
    }

    // This collection's identity as a parent: the holder its filed rows and
    // holds carry in every relation target.
    const parentHolder = { parent: collectionName }

    const ledger = createLedger<RecordType>()
    const store = createSyncedStore<RecordType>(collectionName)
    const subsets = createLoadedSubsets()
    const membership = createMembership<RecordType>({
        collectionName,
        ledger,
        store,
        onRemoved: rows => {
            for (const row of rows) {
                subsets.forgetRow(row)
                const id = idOf(row)
                if (id !== undefined) held.forgetParentRow(id)
            }
        },
    })
    const held = createHeldTargets(collectionName, parentHolder)
    // A result row older than the stored row, or deleted while its fetch
    // was in flight, must not re-file its relations over newer state.
    const filer = createExpandFiler({
        collectionName,
        setFiled: held.setFiled,
        holder: parentHolder,
        isStale: record => {
            const id = idOf(record)
            if (id === undefined) return true
            if (adapter.isDeleted(id)) return true
            const incoming = updatedAtOf(record)
            const stored = updatedAtOf(ledger.row(id))
            return incoming !== undefined && stored !== undefined && incoming < stored
        },
    })
    const fetcher = createFetcher<RecordType>({
        pb,
        collectionName,
        relationTargets,
        activeExpand,
        syncedRow: ledger.row,
        syncedRows: ledger.rows,
        subsets,
        filer,
    })
    const transport = transportFor(pb)
    const realtime = createRealtimeSubscription<RecordType>({
        transport,
        collectionName,
        handleEvent: (event, topic, expand) => handleRealtimeEvent(event, topic, expand),
        pendingExpand: pendingSubscribeExpand,
        subscribeOptions: realtimeSubscribeOptions,
        onEntryOpened: () =>
            held.sync(targetsAlong(splitPaths(pendingSubscribeExpand()), relationTargets)),
        onEntryClosed: releaseTopic,
        onIdle: releaseAll,
    })
    const adapter = createSyncAdapter<RecordType>({
        collectionName,
        syncMode,
        realtimeMode,
        subsetGcTime,
        loadRetryDelays,
        ledger,
        store,
        membership,
        fetcher,
        subsets,
        realtime,
        registry: (): ReturnType<SyncAdapterDeps<RecordType>['registry']> => registry,
        onCleanup: () => {
            held.clearFiled()
            for (const timer of acceptedTimers) clearTimeout(timer)
            acceptedTimers.clear()
        },
        onLoadStatusChange: transport.loadStatusChanged,
    })

    // `false` disables the mutation; `undefined` selects the built-in handler.
    function resolveHandler<H>(option: H | false | undefined, fallback: H): H | undefined {
        return option === false ? undefined : (option ?? fallback)
    }

    // A handler lands the server's rows before it returns: TanStack DB drops
    // the optimistic state when the handler settles, and rows written while
    // it runs publish together with that drop. The receipt is not awaited:
    // core holds this transaction until the handler's own transaction
    // settles, which is after the handler returns.
    function landServerRows(rows: RecordType[]): void {
        const result = membership.accept(rows)
        if (result === false) {
            logger.debug('Dropping write-back while sync is not running', { collectionName })
            return
        }
        expireAccepted(rows)
    }

    // ACCEPTED is a bridge until the echo gives the row a topic or a load a
    // subset. When the window ends the row is handed to every live query
    // whose filter matches it, so a missing echo (realtime down, event
    // lost) never removes a row the user still sees; a row no live query
    // matches leaves. A row another holder took meanwhile keeps it.
    const acceptedTimers = new Set<ReturnType<typeof setTimeout>>()
    function settleAccepted(ids: readonly string[]): void {
        rehome(ids)
        membership.drop([ACCEPTED], ids)
    }
    // Every live query whose where matches a row takes it, so a holder that
    // leaves never removes a row a query still shows.
    function rehome(ids: readonly string[]): void {
        for (const id of ids) {
            const row = ledger.row(id)
            if (!row) continue
            const holders = adapter.holdersFor(row)
            if (holders.length > 0) membership.hold(holders, [id])
        }
    }
    function expireAccepted(rows: readonly RecordType[]): void {
        if (subsetGcTime <= 0) return
        const ids = rows.map(idOf).filter((id): id is string => id !== undefined)
        const timer = setTimeout(() => {
            acceptedTimers.delete(timer)
            settleAccepted(ids)
        }, subsetGcTime)
        acceptedTimers.add(timer)
    }

    // reload() resolves on acceptance, so awaiting it here cannot wait for
    // this handler's own transaction.
    async function settleHandler(): Promise<void> {
        if (refetchOnMutation) await adapter.reload()
    }

    const defaultInsert: InsertMutationFn<RecordType> = async ({ transaction }) => {
        const created = await Promise.all(
            transaction.mutations.map(async mutation => {
                const {
                    created: _created,
                    updated: _updated,
                    collectionId: _collectionId,
                    collectionName: _collectionName,
                    ...data
                } = mutation.modified as unknown as Record<string, unknown>
                return pb.collection(collectionName).create<RecordType>(data)
            })
        )
        landServerRows(created)
        await settleHandler()
    }

    const defaultUpdate: UpdateMutationFn<RecordType> = async ({ transaction }) => {
        const updated = await Promise.all(
            transaction.mutations.map(mutation =>
                pb
                    .collection(collectionName)
                    .update<RecordType>(mutation.original.id, mutation.changes)
            )
        )
        landServerRows(updated)
        await settleHandler()
    }

    // The server deleted `ids`: no fetch in flight may put them back, and
    // they leave every holder. Acceptance is at commit, so awaiting it from
    // inside a handler cannot wait for that handler's own transaction.
    async function evict(ids: readonly string[]): Promise<void> {
        for (const id of ids) adapter.noteDeleted(id, '*')
        await whenAccepted(membership.dropAll(ids))
    }

    const defaultDelete: DeleteMutationFn<RecordType> = async ({ transaction }) => {
        const ids = await Promise.all(
            transaction.mutations.map(async mutation => {
                await pb.collection(collectionName).delete(mutation.original.id)
                return mutation.original.id
            })
        )
        await evict(ids)
        await settleHandler()
    }

    // TanStack DB 0.6 turned auto-indexing off by default; without an index an
    // orderBy+limit query loads the whole subset instead of paging lazily and
    // warns on every compile. Restore the earlier default; callers can override
    // both settings through collectionOptions, and `gcTime` reaches core
    // through the same spread. rowUpdateMode 'full' makes core store the
    // object the ledger writes, so the ledger row and the stored row match.
    const collection = createTanStackCollection<
        RecordType,
        string | number,
        PbCollectionUtils<RecordType>
    >({
        autoIndex: 'eager',
        defaultIndexType: BTreeIndex,
        ...options?.collectionOptions,
        id: collectionName,
        syncMode,
        getKey: (item: RecordType) => {
            const id = idOf(item)
            if (id === undefined) {
                throw new Error(
                    `Record in collection '${collectionName}' is missing required 'id' field. Received: ${JSON.stringify(item)}`
                )
            }
            return id
        },
        sync: { sync: adapter.sync, rowUpdateMode: 'full' },
        onInsert: resolveHandler(options?.onInsert, defaultInsert),
        onUpdate: resolveHandler(options?.onUpdate, defaultUpdate),
        onDelete: resolveHandler(options?.onDelete, defaultDelete),
        utils: { accept, reload: adapter.reload, evict },
    })

    // `batch` sends the mutations of several collections in one request, so
    // it cannot call a custom handler and must not go around a disabled one.
    registerBatchTarget(collection, {
        pb,
        collectionName,
        handles: {
            insert: options?.onInsert === undefined,
            update: options?.onUpdate === undefined,
            delete: options?.onDelete === undefined,
        },
        land: rows => landServerRows(rows as RecordType[]),
        evict,
        settle: settleHandler,
    })

    // A reconnect the server did not resume lost every event of the gap.
    // Reload what is live; a resumed connection replayed it already.
    // Registered only while the collection is syncing: it is removed on
    // `cleaned-up` so a long-lived `pb` does not accumulate one listener per
    // `buildCollection` call. A restart after cleanup registers again.
    // Cleanup also clears marks a parent set before sync ever started; the
    // adapter's own cleanup runs only for a started sync.
    // An auth change clears what the previous user left behind at once:
    // parked subsets, accepted rows and their timers. It reloads every
    // live demand under the new auth as well, whether or not realtime is
    // connected, so the order of logout calls does not matter. A reconnect
    // that follows reloads once more, coalesced with this one.
    function reloadFor(reason: string): void {
        void adapter
            .reload()
            .catch(error =>
                logger.error(`Failed to reload after ${reason}`, { collectionName, error })
            )
    }

    // A window from the first message, not a trailing debounce: a steady
    // stream of messages still reloads once per window. reload() queues one
    // follow-up for a message that arrives during a fetch. A subscribe stays
    // pending through a transient POST failure and resolves on the
    // reconnect, and its confirmation then reloads; cleanup aborts it.
    function openLiveTopics(): () => void {
        if (liveTopics.length === 0) return () => undefined
        let timer: ReturnType<typeof setTimeout> | undefined
        const abort = new AbortController()
        const subscribed: (() => Promise<void>)[] = []
        const onMessage = () => {
            if (timer !== undefined) return
            timer = setTimeout(function closeLiveTopicWindow() {
                timer = undefined
                reloadFor('live topic')
            }, LIVE_TOPIC_WINDOW_MS)
        }
        for (const topic of liveTopics) {
            void transport.subscribeTopic(topic, onMessage, abort.signal).then(
                unsubscribe => {
                    if (abort.signal.aborted) {
                        void unsubscribe()
                        return
                    }
                    subscribed.push(unsubscribe)
                    // A load that started before the server had the topic
                    // may predate a change no message reported to us. An
                    // eager first load still running counts too: a reload
                    // supersedes it.
                    if (collection.status === 'loading' || collection.isReady()) {
                        reloadFor('live topic confirmed')
                    }
                },
                (error: unknown) => {
                    // Cleanup aborted it, or a disconnect refused it after
                    // cleanup; nothing wants the topic any more.
                    if (abort.signal.aborted) return
                    logger.error('Failed to subscribe to a live topic', {
                        collectionName,
                        topic,
                        error,
                    })
                }
            )
        }
        return () => {
            abort.abort()
            if (timer !== undefined) clearTimeout(timer)
            timer = undefined
            for (const unsubscribe of subscribed.splice(0)) void unsubscribe()
        }
    }

    // Registered for the life of a sync, like the listeners: a cleaned-up
    // collection reports no loads, and collections recreated for one `pb`
    // must not accumulate in its status.
    let removeTransportListeners: (() => void) | undefined
    collection.on('status:change', event => {
        if (event.status === 'cleaned-up') subsets.clear()
        if (!removeTransportListeners && (event.status === 'loading' || event.status === 'ready')) {
            const removeLoadSource = transport.addLoadSource(adapter.loadStatus)
            const closeLiveTopics = openLiveTopics()
            const removeReconnect = transport.onReconnect(resumed => {
                // An entry still opening is confirmed by this reconnect's
                // POST: a subscribe kept through a failed POST resolves just
                // after this listener runs, and its rows need the reload too.
                if (resumed || !(realtime.isOpen() || realtime.isOpening())) return
                // A collection still loading has no live demands to reload,
                // but its first load may be waiting out a retry.
                if (!collection.isReady()) {
                    adapter.wakeRetries()
                    return
                }
                reloadFor('realtime reconnect')
            })
            const removeAuth = transport.onAuthChange(() => {
                adapter.expireParked()
                for (const timer of acceptedTimers) clearTimeout(timer)
                acceptedTimers.clear()
                membership.drop([ACCEPTED])
                if (store.isAttached()) reloadFor('auth change')
            })
            removeTransportListeners = () => {
                removeLoadSource()
                removeReconnect()
                removeAuth()
                closeLiveTopics()
            }
        } else if (removeTransportListeners && event.status === 'cleaned-up') {
            removeTransportListeners()
            removeTransportListeners = undefined
        }
    })

    // Captured before the base collection's own subscribeChanges is replaced
    // below, so views and the base both reach TanStack's original.
    const originalSubscribeChanges = collection.subscribeChanges.bind(collection)
    type ChangesSubscription = ReturnType<typeof originalSubscribeChanges>
    const registry = createViewRegistry(originalSubscribeChanges)

    // Subscribe while counting toward the '*' entry; the count drops once,
    // on the first unsubscribe.
    function subscribeCounted(subscribe: () => ChangesSubscription): ChangesSubscription {
        realtime.addCollectionSubscriber()
        let subscription: ChangesSubscription
        try {
            subscription = subscribe()
        } catch (error) {
            realtime.dropCollectionSubscriber()
            throw error
        }
        const unsubscribe = subscription.unsubscribe.bind(subscription)
        let released = false
        subscription.unsubscribe = () => {
            if (!released) {
                released = true
                realtime.dropCollectionSubscriber()
                realtime.reconcile()
            }
            unsubscribe()
        }
        return subscription
    }

    function subscribeChangesFor(tag: ViewTag | undefined) {
        return (...args: Parameters<typeof originalSubscribeChanges>) => {
            if (tag) noteViewSubscribed(tag.paths)
            const subscription =
                (tag?.realtime ?? realtimeMode) === 'collection'
                    ? subscribeCounted(() => registry.subscribeTagged(tag, args))
                    : registry.subscribeTagged(tag, args)
            realtime.reconcile()
            return subscription
        }
    }

    Object.defineProperty(collection, 'subscribeChanges', {
        value: subscribeChangesFor(undefined),
    })

    const views = createViews({
        collectionName,
        collection,
        alwaysFetch,
        relationTargets,
        realtimeMode,
        assertRealtimeMode,
        subscribeChangesFor,
    })

    // PocketBase can redeliver or reorder echoes; the ledger drops a strictly
    // older create/update. A delete on a filter topic releases that topic,
    // its subsets, the parents whose hold covers it and the accepted
    // holder; a delete on '*' removes the row. A delete is also recorded
    // against every fetch in flight, whose result may predate it.
    //
    // A create/update that files its relations first lands asynchronously.
    // While one is pending, every later event waits behind it, so events
    // apply in arrival order; with nothing pending an event applies at once.
    let pendingEchoes: Promise<void> | undefined

    function queueEchoes(work: Promise<void>): void {
        const tail = work.catch(error =>
            logger.error('Failed to apply realtime echo', { collectionName, error })
        )
        pendingEchoes = tail
        tail.then(() => {
            if (pendingEchoes === tail) pendingEchoes = undefined
        })
    }

    function handleRealtimeEvent(
        event: RecordSubscription<RecordType>,
        topic: string,
        expand: string | undefined
    ): void {
        const id = idOf(event.record)
        if (!id) return
        if (event.action === 'delete') adapter.noteDeleted(id, topic)
        if (pendingEchoes) {
            queueEchoes(pendingEchoes.then(() => applyRealtimeEvent(event, id, topic, expand)))
            return
        }
        const filing = applyRealtimeEvent(event, id, topic, expand)
        if (filing) queueEchoes(filing)
    }

    function applyRealtimeEvent(
        event: RecordSubscription<RecordType>,
        id: string,
        topic: string,
        expand: string | undefined
    ): Promise<void> | undefined {
        if (event.action === 'delete') {
            // Another topic may still hold the row: its delete can be lost
            // when the SDK removes the topic's listener as the topic closes.
            // When that topic releases its rows, rehome() must not give the
            // row back to the holders this delete released.
            const applied =
                topic === '*'
                    ? membership.dropAll([id])
                    : membership.dropDeleted(
                          [
                              topic,
                              ...adapter.subsetsFor(topic),
                              ...(holdersByFilter.get(topic) ?? []),
                              ACCEPTED,
                          ],
                          [id]
                      )
            if (applied === false) {
                logger.debug('Ignoring delete echo while sync is not running', {
                    collectionName,
                    id,
                })
            }
            return
        }
        const [stored] = stripFetchedRelations([event.record], pendingSubscribeExpand())
        const land = () => {
            const applied = membership.land(topic, [stored])
            if (applied !== false) membership.drop([ACCEPTED], [id])
            return applied !== false
        }
        const paths = splitPaths(expand)
        // The same order as a fetch: relations first, then the parent, then
        // the release of relations the parent stopped referencing, so a
        // reader never sees the parent without its relation. With nothing
        // to file the parent lands at once; a target that is not syncing
        // yet would hold the parent back for a load, so the parent lands
        // first in that case too.
        if (filer.canFileFirst([event.record], relationTargets)) {
            return filer
                .fileExpanded([event.record], relationTargets, paths)
                .then(change => {
                    if (land()) {
                        change.commit()
                        return
                    }
                    change.undo()
                    logger.debug('Ignoring realtime echo while sync is not running', {
                        collectionName,
                        id,
                    })
                })
                .catch(error =>
                    logger.error('Failed to file expanded records from realtime echo', {
                        collectionName,
                        error,
                    })
                )
        }
        if (!land()) {
            logger.debug('Ignoring realtime echo while sync is not running', { collectionName, id })
            return
        }
        filer.upsertExpanded([event.record], relationTargets, paths).catch(error =>
            logger.error('Failed to upsert expanded records from realtime echo', {
                collectionName,
                error,
            })
        )
    }

    // preload() on an on-demand collection logs a warning; startSyncImmediate()
    // does not. On-demand marks ready synchronously, so the wait ends at once.
    async function ensureSyncing(): Promise<boolean> {
        if (collection.isReady()) return true
        if (collection.status === 'error') return false
        const idle = collection.status === 'idle' || collection.status === 'cleaned-up'
        if (syncMode === 'eager') {
            // Filing must not start a full eager load; a load already
            // running (a hold started it) is worth waiting for.
            if (idle) return false
            await collection.preload()
            return true
        }
        if (idle) collection.startSyncImmediate()
        if (!collection.isReady()) {
            await new Promise<void>(resolve => {
                collection.onFirstReady(resolve)
            })
        }
        return true
    }

    // Receives rows a parent expanded through a relation to this collection.
    // Returns whether the write happened: a caller marks a subset complete
    // only after a real filing.
    async function writeFiled(records: object[], holder: object): Promise<boolean> {
        if (!(await ensureSyncing())) {
            logger.warn(
                `not syncing filed rows into ${collectionName} because store is not yet ready`
            )
            return false
        }
        return membership.land(holder, withoutExpand(records) as RecordType[]) !== false
    }

    // Awaits acceptance, not visibility: a custom mutation handler that calls
    // accept() or evict() would otherwise wait for its own transaction.
    async function whenAccepted(applied: ReturnType<typeof membership.land>): Promise<void> {
        if (applied === true || applied === false) return
        const accepted = whenSyncAccepted(applied)
        if (accepted !== true) await accepted
    }

    async function accept(rows: readonly RecordType[]): Promise<void> {
        if (!(await ensureSyncing())) {
            throw new Error(`Collection '${collectionName}' is not syncing; accept() has no store`)
        }
        const applied = membership.accept(rows)
        if (applied !== false) expireAccepted(rows)
        await whenAccepted(applied)
    }

    // Parents whose hold covers each realtime filter, so a delete on that
    // topic releases their filings of the row.
    const holdersByFilter = new Map<string, Set<object>>()

    function swapHolderFilters(holder: object, previous: string[], next: string[]): void {
        for (const filter of previous) {
            const holders = holdersByFilter.get(filter)
            holders?.delete(holder)
            if (holders?.size === 0) holdersByFilter.delete(filter)
        }
        for (const filter of next) {
            let holders = holdersByFilter.get(filter)
            if (!holders) {
                holders = new Set()
                holdersByFilter.set(filter, holders)
            }
            holders.add(holder)
        }
        realtime.swapHoldFilters(previous, next)
    }

    // A parent's hold on this collection as a relation target. Keeps sync
    // alive and GC blocked like any subscriber. In collection mode the hold
    // counts toward '*'; in query mode it is uncounted and the parent
    // supplies the filters covering the rows it filed here. Releasing it
    // releases every row the parent filed under `holder`.
    function holdLive(holder: object): HeldTarget {
        const subscribe = () => originalSubscribeChanges(() => {}, { includeInitialState: false })
        const subscription =
            realtimeMode === 'collection' ? subscribeCounted(subscribe) : subscribe()
        let current: string[] = []
        let released = false
        realtime.reconcile()
        return {
            setFilters: filters => {
                if (released) return
                const next = [...new Set(filters)]
                swapHolderFilters(holder, current, next)
                current = next
            },
            release: () => {
                if (released) return
                released = true
                swapHolderFilters(holder, current, [])
                current = []
                membership.drop([holder])
                subscription.unsubscribe()
            },
        }
    }

    // A parent row stopped filing these rows here (its expand no longer
    // returns them, or it left the parent's store).
    function releaseFiled(ids: readonly string[], holder: object): void {
        if (membership.drop([holder], ids) === false) {
            logger.debug('Ignoring filed-row release while sync is not running', {
                collectionName,
            })
        }
    }

    // Record which expand paths a view has subscribed with at least once.
    // Eager collections cannot request per-subset options, so a wider union
    // needs a reload; a live realtime subscription needs a restart.
    function noteViewSubscribed(paths: string[]): void {
        let grew = false
        for (const path of paths) {
            if (requestedExpand.has(path)) continue
            requestedExpand.add(path)
            grew = true
        }
        if (!grew) return
        if (
            syncMode === 'eager' &&
            collection.status !== 'idle' &&
            collection.status !== 'cleaned-up'
        ) {
            void adapter.reload().catch(error =>
                logger.error('Failed to reload after widening expand', {
                    collectionName,
                    error,
                })
            )
        }
        realtime.restart()
    }

    Object.assign(collection, {
        collectionName,
        relationTargets,
        waitForSubscription: realtime.wait,
        isSubscribed: realtime.isOpen,
        heldRelationTargetCount: held.count,
        markSubsetLoaded: subsets.mark,
        loadedSubsetCount: subsets.count,
        holdLive,
        writeFiled,
        releaseFiled,
        expectFiling: fetcher.expectFiling,
        accept,
        reload: adapter.reload,
        evict,
        fetchRelations: views.fetchRelations,
        withRealtime: views.withRealtime,
    })

    return collection as unknown as BuiltCollection<RecordType>
}
