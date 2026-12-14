import { Component, Vault, MetadataCache, TFile, TFolder, TAbstractFile, CachedMetadata } from 'obsidian';
import { FullVaultMetrics } from './metrics';
import {
	addNoteToBucket,
	addToBucket,
	DAY_MS,
	emptyBucket,
	emptyBucketNotes,
	InboxHealth,
	InboxHealthNotes,
} from './inbox';
import { countWords } from './text';
import { isCanonical } from './taxonomy';

enum FileType {
	Unknown = 0,
	Note,
}

export interface CollectResult {
	metrics: FullVaultMetrics;
	tags: Set<string>;
}

interface RatioCardCounts {
	own: number;
	source: number;
}

export interface GroupAggregate {
	name: string;
	notes: number;
	links: number;
	ownNotes: number;
	sourceNotes: number;
	conceptNotes: number;
	orphanNotes: number;
}

export interface FolderGroupSpec {
	name: string;
	paths: string[];
}

export class FullVaultMetricsCollector {

	private readonly owner: Component;
	private vault!: Vault;
	private metadataCache!: MetadataCache;
	private readonly data = new Map<string, CollectResult>();
	private backlog: Set<string> = new Set();
	private vaultMetrics: FullVaultMetrics = new FullVaultMetrics();
	private intervalId: number | null = null;
	// Batch size is adaptive: large when draining a fresh backlog (initial
	// mass-load), small once we are following live edits. A larger batch is
	// safe during mass-load because we also skip the per-tick graph recompute
	// until the backlog is nearly drained — see processBacklog().
	private batchSize: number = 16;
	private intervalMs = 100;
	// Threshold below which we resume per-tick orphan/trace recompute. While
	// the backlog is above this, those derivatives are stale anyway (most
	// notes still pending), so paying O(L) per tick is wasted work that
	// jitters the UI. metadataCache "resolved" still triggers a generation
	// bump, so we don't miss an update.
	private readonly graphRecomputeThreshold = 100;
	private readonly noteMetricsCollector: NoteMetricsCollector;
	private excludedFolders: string[] = [];
	private inboxFolders: string[] = [];
	private inboxReviewTags: Set<string> = new Set();

	// Memoization generation: bumped at the end of every backlog batch and
	// on settings changes so cached graph derivatives (linked paths, orphan
	// count, sources-with-trace, folder aggregates, inbox health, tag count)
	// are reused across renders within a single update cycle.
	private generation = 0;
	private linkedPathsCache: { gen: number; set: Set<string> } | null = null;
	private orphanCountCache: { gen: number; count: number } | null = null;
	private sourcesTraceCache: { gen: number; result: { withTrace: number; dangling: string[] } } | null = null;
	private tagOccurrencesCache: { gen: number; record: Record<string, number>; size: number } | null = null;
	private ratioCache: { gen: number; key: string; result: RatioCardCounts } | null = null;
	private aggregateCache: { gen: number; key: string; result: GroupAggregate[] } | null = null;
	private inboxHealthCache: { gen: number; hourBucket: number; result: InboxHealth } | null = null;
	private linkValencyCache: { gen: number; incoming: Map<string, number>; outgoing: Map<string, number> } | null = null;

	constructor(owner: Component) {
		this.owner = owner;
		this.noteMetricsCollector = new NoteMetricsCollector();
	}

	/**
	 * Invalidate every memoized graph derivative. Called automatically after
	 * each backlog batch; callers (settings changes, restart) can call it
	 * directly when external state shifts.
	 */
	public bumpGeneration() {
		this.generation++;
	}

	public setVault(vault: Vault) {
		this.vault = vault;
		return this;
	}

	public setMetadataCache(metadataCache: MetadataCache) {
		this.metadataCache = metadataCache;
		return this;
	}

	public setFullVaultMetrics(vaultMetrics: FullVaultMetrics) {
		this.vaultMetrics = vaultMetrics;
		return this;
	}

	public setExcludedFolders(folders: string[]) {
		this.excludedFolders = folders
			.map(f => f.trim().replace(/\/+$/, ''))
			.filter(f => f.length > 0);
		this.bumpGeneration();
		return this;
	}

	public setCountEmbeddedLinks(value: boolean): this {
		this.noteMetricsCollector.setCountEmbeddedLinks(value);
		return this;
	}

	public setPreferClassificationTagsOverFolders(value: boolean): this {
		this.noteMetricsCollector.setPreferClassificationTagsOverFolders(value);
		return this;
	}

	public setOwnTags(tags: string[]) {
		this.noteMetricsCollector.setOwnTags(tags);
		return this;
	}

	public setOwnFolders(folders: string[]) {
		this.noteMetricsCollector.setOwnFolders(folders);
		return this;
	}

	public setSourceTags(tags: string[]) {
		this.noteMetricsCollector.setSourceTags(tags);
		return this;
	}

	public setSourceFolders(folders: string[]) {
		this.noteMetricsCollector.setSourceFolders(folders);
		return this;
	}

	public setConceptTags(tags: string[]) {
		this.noteMetricsCollector.setConceptTags(tags);
		return this;
	}

	public setConceptFolders(folders: string[]) {
		this.noteMetricsCollector.setConceptFolders(folders);
		return this;
	}

	public setInboxFolders(folders: string[]) {
		this.inboxFolders = folders
			.map(f => f.trim().replace(/\/+$/, ''))
			.filter(f => f.length > 0);
		this.bumpGeneration();
		return this;
	}

	public setInboxReviewTags(tags: string[]) {
		this.inboxReviewTags = normalizeTagSet(tags);
		this.bumpGeneration();
		return this;
	}

	private isExcluded(file: TFile): boolean {
		return this.excludedFolders.some(folder =>
			file.path === folder || file.path.startsWith(folder + '/')
		);
	}

	public start() {
		// Obsidian's vault events deliver TAbstractFile; we only care about
		// TFile (folders enter `data` via push as well but are filtered out).
		this.owner.registerEvent(this.vault.on("create", (file: TAbstractFile) => { if (file instanceof TFile) this.onfilecreated(file); }));
		this.owner.registerEvent(this.vault.on("modify", (file: TAbstractFile) => { if (file instanceof TFile) this.onfilemodified(file); }));
		this.owner.registerEvent(this.vault.on("delete", (file: TAbstractFile) => { if (file instanceof TFile) this.onfiledeleted(file); }));
		this.owner.registerEvent(this.vault.on("rename", (file: TAbstractFile, oldPath: string) => { if (file instanceof TFile) this.onfilerenamed(file, oldPath); }));
		this.owner.registerEvent(this.metadataCache.on("changed", (file: TFile) => { this.onfilemodified(file) }));

		// Obsidian fires "resolved" after it rebuilds resolvedLinks (e.g. mass
		// rename, vault load). Bump our generation so memoized graph
		// derivatives recompute against the new link map.
		this.owner.registerEvent(this.metadataCache.on("resolved", () => { this.bumpGeneration(); }));

		this.rescan();
		return this;
	}

	public restart() {
		this.noteMetricsCollector.clearCache();
		this.bumpGeneration();
		this.rescan();
		return this;
	}

	private rescan() {
		this.data.clear();
		this.backlog = new Set();
		this.vaultMetrics?.reset();
		// Inline the backlog fill to avoid 1 clearInterval+setInterval pair per
		// file via push() — on a 6k-file vault that synchronous churn cost
		// ~hundreds of ms inside onload. The single setAdaptiveInterval call
		// below schedules processing once the backlog is fully assembled.
		// getMarkdownFiles() instead of getFiles() skips images/PDFs/etc — the
		// collector returns null for non-md anyway, so we save 1 backlog entry
		// per non-note attachment.
		for (const file of this.vault.getMarkdownFiles()) {
			this.backlog.add(file.path);
		}
		this.refreshTagCount();
		this.setAdaptiveInterval();
	}

	// Public because the contract is: update() no longer auto-refreshes the
	// tag count to keep per-file work cheap during mass-load. Callers that
	// need a fresh count (processBacklog batch tail, integration tests)
	// invoke this explicitly at their natural granularity.
	public refreshTagCount() {
		this.vaultMetrics?.setTags(this.tagOccurrenceSize());
	}

	// metadataCache.getTags() is the canonical Obsidian source for vault-wide
	// tag identifiers — it powers the Tags pane and matches what obsidian-cli
	// reports. It is exposed at runtime but absent from the public typings,
	// hence the cast. Memoized per generation so refreshTagCount inside a
	// backlog batch and the taxonomy view render share one call.
	public getTagOccurrences(): Record<string, number> {
		const cached = this.tagOccurrencesCache;
		if (cached && cached.gen === this.generation) return cached.record;
		const cache = this.metadataCache as (MetadataCache & { getTags?: () => Record<string, number> }) | undefined;
		const getTags = cache?.getTags;
		const record: Record<string, number> = (typeof getTags === 'function')
			? (getTags.call(cache) ?? {})
			: {};
		this.tagOccurrencesCache = { gen: this.generation, record, size: Object.keys(record).length };
		return record;
	}

	private tagOccurrenceSize(): number {
		const cached = this.tagOccurrencesCache;
		if (cached && cached.gen === this.generation) return cached.size;
		this.getTagOccurrences();
		return this.tagOccurrencesCache!.size;
	}

	// Handle for the next scheduled scan slot. Either an idle-callback
	// handle (mass-load path) or a setTimeout handle (live-edit path).
	private scanScheduled: { kind: 'idle'; id: number } | { kind: 'timeout'; id: number } | null = null;
	private setAdaptiveInterval() {
		// Cancel any pending schedule — we re-arm at the end of every batch.
		if (this.scanScheduled) {
			if (this.scanScheduled.kind === 'idle') {
				(window as Window & { cancelIdleCallback?: (h: number) => void }).cancelIdleCallback?.(this.scanScheduled.id);
			} else {
				window.clearTimeout(this.scanScheduled.id);
			}
			this.scanScheduled = null;
		}
		// Clean up the legacy interval if anything else set it.
		if (this.intervalId !== null) {
			window.clearInterval(this.intervalId);
			this.intervalId = null;
		}

		const backlogSize = this.backlog.size;
		if (backlogSize === 0) return;

		// Strategy:
		//   * Large backlog (initial mass-load) → requestIdleCallback. The
		//     browser fires us only when the main thread has spare cycles,
		//     so we stop competing with Obsidian's own workspace restore
		//     (which was the cause of the 50–100 ms tick spikes in the
		//     first 1–2 seconds of scanning). Per-tick budget is bounded
		//     by the idle deadline; per-batch sync work stays small.
		//   * Small backlog (live edits) → setTimeout at a relaxed cadence.
		//     We don't need rIC overhead for the common case of "user just
		//     edited one note" — one short timeout is enough.
		//
		// requestIdleCallback is part of the WindowOrWorkerGlobalScope spec
		// and present in Electron (Obsidian's runtime). The optional chain
		// below preserves correctness if a future runtime omits it.
		const ric = (window as Window & { requestIdleCallback?: (cb: (d: IdleDeadline) => void, opts?: { timeout: number }) => number }).requestIdleCallback;
		if (backlogSize > 50 && typeof ric === 'function') {
			this.batchSize = 16;
			// `timeout: 1000` is the safety valve — if the user is doing
			// heavy continuous work (typing, scrolling endlessly), the
			// browser would otherwise never fire idle callbacks. After
			// 1 s we force-fire to make sure the scan still progresses.
			this.scanScheduled = {
				kind: 'idle',
				id: ric.call(window, () => {
					this.scanScheduled = null;
					void this.processBacklog();
				}, { timeout: 1000 }),
			};
		} else {
			this.batchSize = backlogSize < 10 ? 16 : 16;
			const delay = backlogSize < 10 ? 1000 : 250;
			this.scanScheduled = {
				kind: 'timeout',
				id: window.setTimeout(() => {
					this.scanScheduled = null;
					void this.processBacklog();
				}, delay),
			};
		}
	}

	private push(fileOrPath: TFile | string) {
		if (fileOrPath instanceof TFolder) {
			return;
		}
		const path = (fileOrPath instanceof TFile) ? fileOrPath.path : fileOrPath;
		this.backlog.add(path);
		this.setAdaptiveInterval();
	}

	// Re-entrancy guard: when setInterval or requestIdleCallback fires we
	// schedule processBacklog asynchronously; another tick could fire while
	// the previous batch is still awaiting Promise.allSettled, and the two
	// invocations would race on the backlog Set. Skip if one is in flight.
	private inFlight = false;
	private async processBacklog() {
		if (this.inFlight) return;
		if (this.backlog.size === 0) return;
		this.inFlight = true;
		try {
			const batch = Array.from(this.backlog).slice(0, this.batchSize);
			this.vaultMetrics?.beginBatch();
			try {
				// Fan out all files in parallel: cachedRead() is IO-bound for
				// files Obsidian has not paged in yet, and chunking down the
				// parallelism here serialises that IO — measured as a 3-4x
				// regression on cold batches in a 6k-note vault.
				let vaultNotesByPath: Map<string, TFile> | undefined;
				await Promise.allSettled(batch.map(async (path) => {
					this.backlog.delete(path);
					let file: TAbstractFile | null | undefined;
					// A file URI can resolve to an external TFile with the same path as a vault note.
					if (/^file:\//i.test(path)) {
						vaultNotesByPath ??= new Map(this.vault.getMarkdownFiles().map(note => [note.path, note]));
						file = vaultNotesByPath.get(path);
						if (!file) {
							if (this.data.has(path)) this.update(path, null);
							return;
						}
					} else {
						file = this.vault.getAbstractFileByPath(path);
					}
					if (file instanceof TFile) {
						if (this.isExcluded(file)) {
							this.update(path, null);
							return;
						}
						try {
							const result = await this.collect(file);
							if (result === null) {
								this.update(path, null);
							} else if (result !== undefined) {
								this.update(path, result);
							}
						} catch {
							// Silently swallow per-file processing errors so a single
							// bad file does not stall the backlog; the file stays in
							// `data` with its previous value (or remains absent).
						}
					} else {
						// file was deleted — remove from count
						this.update(path, null);
					}
				}));

				// Compute graph-derived metrics in the batch tail so the
				// coalesced 'updated' event carries fresh orphan and trace
				// counts. update() already bumped the memoization generation
				// per file, so these computes run on a fresh gen and their
				// results are cached for the debounced view render that
				// follows.
				//
				// During an initial mass-load (backlog still huge), skip
				// these O(L) graph walks: most notes are still pending so
				// the numbers would be misleading anyway, and recomputing
				// 100-400× in a row freezes the UI. Resume once the backlog
				// is small (~final batches) so the user still sees the
				// converged value without waiting for the next live edit.
				if (this.metadataCache && this.backlog.size < this.graphRecomputeThreshold) {
					this.vaultMetrics?.setOrphans(this.computeOrphanCount());
					this.vaultMetrics?.setSourcesWithTrace(this.computeSourcesTrace().withTrace);
				}
				// Refresh tag count once per batch (instead of per file inside
				// update()) so a 16-file batch makes 1 metadataCache.getTags()
				// walk instead of 16. On a 6k-file vault this per-update
				// refresh was the main cause of mid-scan UI jank: each
				// update() bumps the generation, invalidating the cache, so
				// every refresh forced a fresh O(tags) walk.
				this.refreshTagCount();
			} finally {
				this.vaultMetrics?.endBatch();
			}
			this.setAdaptiveInterval();
		} finally {
			this.inFlight = false;
		}
	}

	private onfilecreated(file: TFile) {
		this.push(file);
	}

	private onfilemodified(file: TFile) {
		this.push(file);
	}

	private onfiledeleted(file: TFile) {
		this.push(file);
	}

	private onfilerenamed(file: TFile, oldPath: string) {
		this.push(file);
		this.push(oldPath);
	}

	private getFileType(file: TFile): FileType {
		if (file.extension?.toLowerCase() === "md") {
			return FileType.Note;
		} else {
			return FileType.Unknown;
		}
	}

	public async collect(file: TFile): Promise<CollectResult | null | undefined> {
		if (this.getFileType(file) !== FileType.Note) {
			return null;
		}

		// Use empty metadata when the cache has not indexed the file yet.
		// Previously this path returned null and silently dropped the file from
		// the count; now we still credit one note with zero links/tags so the
		// notes total is accurate even before metadata is fully populated.
		const metadata = this.metadataCache.getFileCache(file) ?? ({} as CachedMetadata);

		if (isPluginGeneratedNote(file, metadata)) {
			return null;
		}

		// Skip the disk read entirely when nothing relevant changed. A sibling
		// rename or backlink update fires metadataCache.changed without bumping
		// this file's mtime; the signature pre-check catches that and avoids
		// both the cachedRead and the word tokenizer.
		if (this.noteMetricsCollector.peekSignature(file, metadata)) {
			return undefined;
		}

		// cachedRead returns the in-memory copy Obsidian already keeps for open
		// files and a disk read for the rest; either way the call is cheap and
		// throttled by the backlog batch (16 at a time) so the initial scan does
		// not stall on huge vaults.
		//
		// Note: an earlier iteration inserted a setTimeout(0) yield here between
		// IO and CPU-bound sync work. Logging revealed that during user actions
		// (tab switches, big-note renders) those 24 macrotask yields per batch
		// would all serialise behind the user's render work, ballooning a
		// single tick to 6+ seconds and stalling the entire scanner via the
		// inFlight guard. Result: brief 50-70 ms sync bursts (acceptable) were
		// traded for multi-second user-perceived freezes (unacceptable).
		// Smaller batches now keep each burst short instead.
		const content = await this.vault.cachedRead(file);
		return this.noteMetricsCollector.collect(file, metadata, content);
	}

	public update(fileOrPath: TFile | string, resultOrMetrics: CollectResult | FullVaultMetrics | null, tags?: Set<string>) {
		const key = (fileOrPath instanceof TFile) ? fileOrPath.path : fileOrPath;

		const result = resultOrMetrics instanceof FullVaultMetrics
			? { metrics: resultOrMetrics, tags: tags ?? new Set<string>() }
			: resultOrMetrics;

		this.vaultMetrics?.dec(this.data.get(key)?.metrics ?? new FullVaultMetrics());

		if (result === null) {
			this.data.delete(key);
			// Drop signature too — otherwise the cache grows unbounded across
			// long sessions with file churn (deletes + renames).
			this.noteMetricsCollector.invalidateCache(key);
		} else {
			this.data.set(key, result);
		}

		// data changed → all gen-keyed graph derivatives are stale.
		this.bumpGeneration();

		this.vaultMetrics?.inc(result?.metrics ?? null);
		// NOTE: tag count refresh is intentionally NOT called per file. During
		// a mass-load every update() bumps the generation, which invalidates
		// tagOccurrencesCache; calling refreshTagCount() here would force a
		// fresh metadataCache.getTags() walk per file — O(tags×files) per
		// batch. Callers (processBacklog, single-file event handlers) refresh
		// the tag count once at the right granularity instead.
	}

	public computeRatioCard(excludedFolders: string[], excludedTags: string[]): RatioCardCounts {
		const folders = [...new Set(excludedFolders.map(f => f.trim().replace(/\/+$/, '')).filter(Boolean))];
		const tags = normalizeTagSet(excludedTags);
		if (!folders.length && !tags.size) {
			const { ownNotes: own, sourceNotes: source } = this.vaultMetrics;
			return { own, source };
		}
		const key = JSON.stringify([folders, [...tags]]);
		if (this.ratioCache?.gen === this.generation && this.ratioCache.key === key) return this.ratioCache.result;

		const result = { own: 0, source: 0 };
		for (const [path, note] of this.data) {
			if (matchesAnyFolder(path, folders)) continue;
			if (tags.size && Array.from(note.tags).some(t => isCanonical(t, tags))) continue;
			result.own += note.metrics.ownNotes;
			result.source += note.metrics.sourceNotes;
		}
		this.ratioCache = { gen: this.generation, key, result };
		return result;
	}

	/**
	 * Aggregates per-file metrics into named folder groups. A note is added
	 * to every group whose paths match its file path (overlap is allowed).
	 * Per-group tag count is omitted because the canonical vault-wide tag
	 * count is delegated to metadataCache.getTags() and is not tracked
	 * per-file in this collector.
	 */
	public aggregateByGroups(groups: FolderGroupSpec[]): GroupAggregate[] {
		const key = JSON.stringify(groups);
		const cached = this.aggregateCache;
		if (cached && cached.gen === this.generation && cached.key === key) {
			return cached.result;
		}

		const normalized = groups.map(g => ({
			name: g.name,
			paths: g.paths.map(p => p.replace(/\/+$/, "")).filter(p => p.length > 0),
		}));
		const accs = new Map<string, GroupAggregate>();
		for (const g of normalized) {
			accs.set(g.name, {
				name: g.name,
				notes: 0, links: 0,
				ownNotes: 0, sourceNotes: 0, conceptNotes: 0,
				orphanNotes: 0,
			});
		}

		const linked = this.computeLinkedPaths();
		for (const [path, { metrics: m }] of this.data) {
			const isOrphan = !linked.has(path);
			for (const g of normalized) {
				if (matchesAnyFolder(path, g.paths)) {
					const acc = accs.get(g.name)!;
					acc.notes += m.notes;
					acc.links += m.links;
					acc.ownNotes += m.ownNotes;
					acc.sourceNotes += m.sourceNotes;
					acc.conceptNotes += m.conceptNotes;
					if (isOrphan) acc.orphanNotes += m.notes;
				}
			}
		}

		const result = normalized.map(g => accs.get(g.name)!);
		this.aggregateCache = { gen: this.generation, key, result };
		return result;
	}

	/**
	 * Buckets notes inside `inboxFolders` and notes outside those folders
	 * tagged with one of `inboxReviewTags` by file age (file.stat.ctime).
	 * The two cohorts are reported separately so the user can see both
	 * "physical inbox" pressure (folder) and "tag-marked queue" outside.
	 *
	 * Excluded folders apply: a file in an excluded folder never counts,
	 * even if it would otherwise match. Age boundaries are half-open
	 * (1d, 7d, 30d) — see inbox.ts.
	 */
	public computeInboxHealth(now: Date): InboxHealth {
		// Bucket by hour: age boundaries (1d/7d/30d) shift discretely as time
		// passes, so within an hour the bucketing is stable. This collapses the
		// O(N) walk to ≤1 per hour even with constant render activity.
		const hourBucket = Math.floor(now.getTime() / (60 * 60 * 1000));
		const cached = this.inboxHealthCache;
		if (cached && cached.gen === this.generation && cached.hourBucket === hourBucket) {
			return cached.result;
		}

		const inFolder = emptyBucket();
		const outsideWithTag = emptyBucket();
		const nowMs = now.getTime();
		if (this.inboxFolders.length === 0 && this.inboxReviewTags.size === 0) {
			const empty = { inFolder, outsideWithTag };
			this.inboxHealthCache = { gen: this.generation, hourBucket, result: empty };
			return empty;
		}
		for (const file of this.vault.getMarkdownFiles()) {
			if (this.isExcluded(file)) continue;
			const ageDays = (nowMs - (file.stat?.ctime ?? nowMs)) / DAY_MS;
			const inInbox = matchesAnyFolder(file.path, this.inboxFolders);
			if (inInbox) {
				addToBucket(inFolder, ageDays);
				continue;
			}
			if (this.inboxReviewTags.size === 0) continue;
			const metadata = this.metadataCache.getFileCache(file);
			if (!metadata) continue;
			const fileTags = this.noteMetricsCollector.collectTags(metadata);
			if (hasIntersection(fileTags, this.inboxReviewTags)) {
				addToBucket(outsideWithTag, ageDays);
			}
		}
		const result = { inFolder, outsideWithTag };
		this.inboxHealthCache = { gen: this.generation, hourBucket, result };
		return result;
	}

	/**
	 * Like `computeInboxHealth` but returns the full note paths per age bucket
	 * instead of counts. Not cached — only called on-demand (e.g. copy click),
	 * so paying the walk is fine and the memory is not retained between renders.
	 */
	public computeInboxHealthNotes(now: Date): InboxHealthNotes {
		const inFolder = emptyBucketNotes();
		const outsideWithTag = emptyBucketNotes();
		const nowMs = now.getTime();
		if (this.inboxFolders.length === 0 && this.inboxReviewTags.size === 0) {
			return { inFolder, outsideWithTag };
		}
		for (const file of this.vault.getMarkdownFiles()) {
			if (this.isExcluded(file)) continue;
			const ageDays = (nowMs - (file.stat?.ctime ?? nowMs)) / DAY_MS;
			const inInbox = matchesAnyFolder(file.path, this.inboxFolders);
			if (inInbox) {
				addNoteToBucket(inFolder, ageDays, file.path);
				continue;
			}
			if (this.inboxReviewTags.size === 0) continue;
			const metadata = this.metadataCache.getFileCache(file);
			if (!metadata) continue;
			const fileTags = this.noteMetricsCollector.collectTags(metadata);
			if (hasIntersection(fileTags, this.inboxReviewTags)) {
				addNoteToBucket(outsideWithTag, ageDays, file.path);
			}
		}
		return { inFolder, outsideWithTag };
	}

	/**
	 * For each source-tagged note, checks whether at least one own-tagged
	 * note links to it (operationalization of "did the source leave a
	 * trace"). Returns the count of traced sources plus the list of
	 * dangling source paths so callers can surface them.
	 *
	 * Both ownNotes and sourceNotes flags come from the per-file metrics
	 * already in `data`, so this is a graph traversal of resolvedLinks
	 * with set lookups — O(L) where L is total resolved links in the
	 * vault.
	 */
	public computeSourcesTrace(): { withTrace: number; dangling: string[] } {
		const cached = this.sourcesTraceCache;
		if (cached && cached.gen === this.generation) return cached.result;

		const ownPaths = new Set<string>();
		const sourcePaths = new Set<string>();
		for (const [path, { metrics: m }] of this.data) {
			if (m.ownNotes > 0) ownPaths.add(path);
			if (m.sourceNotes > 0) sourcePaths.add(path);
		}
		const resolvedLinks = this.metadataCache?.resolvedLinks;
		const traced = new Set<string>();
		if (resolvedLinks) {
			for (const src in resolvedLinks) {
				if (!ownPaths.has(src)) continue;
				const dests = resolvedLinks[src];
				for (const dst in dests) {
					if (sourcePaths.has(dst)) traced.add(dst);
				}
			}
		}
		const dangling: string[] = [];
		for (const p of sourcePaths) {
			if (!traced.has(p)) dangling.push(p);
		}
		dangling.sort();
		const result = { withTrace: traced.size, dangling };
		this.sourcesTraceCache = { gen: this.generation, result };
		return result;
	}

	/**
	 * Counts notes in `data` that are not the destination of any resolved
	 * link. metadataCache.resolvedLinks is the canonical Obsidian source —
	 * keys are sources, inner keys are destinations. We invert it once,
	 * then a single pass over data counts paths missing from the linked set.
	 */
	public computeOrphanCount(): number {
		const cached = this.orphanCountCache;
		if (cached && cached.gen === this.generation) return cached.count;

		const linked = this.computeLinkedPaths();
		let orphans = 0;
		for (const path of this.data.keys()) {
			if (!linked.has(path)) orphans++;
		}
		this.orphanCountCache = { gen: this.generation, count: orphans };
		return orphans;
	}

	/**
	 * Returns iteration over every tracked note path. Used by tangle
	 * detection and other consumers that need to enumerate candidates
	 * without exposing the internal per-file metrics map.
	 */
	public listNotePaths(): IterableIterator<string> {
		return this.data.keys();
	}

	/**
	 * Single pass over metadataCache.resolvedLinks that yields both
	 * incoming-degree and outgoing-degree per note (count of distinct
	 * destinations / sources, not edge multiplicity). Memoized by
	 * generation — invalidated by bumpGeneration() the same way as
	 * linkedPathsCache.
	 */
	public computeLinkValency(): { incoming: Map<string, number>; outgoing: Map<string, number> } {
		const cached = this.linkValencyCache;
		if (cached && cached.gen === this.generation) {
			return { incoming: cached.incoming, outgoing: cached.outgoing };
		}

		const resolvedLinks = this.metadataCache?.resolvedLinks;
		const incoming = new Map<string, number>();
		const outgoing = new Map<string, number>();
		if (resolvedLinks) {
			for (const src in resolvedLinks) {
				const dests = resolvedLinks[src];
				let outDeg = 0;
				for (const dst in dests) {
					outDeg++;
					incoming.set(dst, (incoming.get(dst) ?? 0) + 1);
				}
				if (outDeg > 0) outgoing.set(src, outDeg);
			}
		}
		this.linkValencyCache = { gen: this.generation, incoming, outgoing };
		return { incoming, outgoing };
	}

	private computeLinkedPaths(): Set<string> {
		const cached = this.linkedPathsCache;
		if (cached && cached.gen === this.generation) return cached.set;

		const resolvedLinks = this.metadataCache?.resolvedLinks;
		const out = new Set<string>();
		if (resolvedLinks) {
			for (const src in resolvedLinks) {
				const dests = resolvedLinks[src];
				for (const dst in dests) {
					out.add(dst);
				}
			}
		}
		this.linkedPathsCache = { gen: this.generation, set: out };
		return out;
	}

}

function matchesAnyFolder(path: string, folders: string[]): boolean {
	return folders.some(folder =>
		path === folder || path.startsWith(folder + "/")
	);
}

type NoteSignature = { links: number; tagKey: string; mtime: number; words: number };

export class NoteMetricsCollector {
	private countEmbeddedLinks = true;
	private preferClassificationTagsOverFolders = false;
	private readonly signatureCache: Map<string, NoteSignature> = new Map();
	private ownTags: Set<string> = new Set();
	private ownFolders: string[] = [];
	private sourceTags: Set<string> = new Set();
	private sourceFolders: string[] = [];
	private conceptTags: Set<string> = new Set();
	private conceptFolders: string[] = [];

	public setCountEmbeddedLinks(value: boolean): this {
		if (this.countEmbeddedLinks !== value) {
			this.countEmbeddedLinks = value;
			this.clearCache();
		}
		return this;
	}

	public setPreferClassificationTagsOverFolders(value: boolean): this {
		if (this.preferClassificationTagsOverFolders !== value) {
			this.preferClassificationTagsOverFolders = value;
			this.clearCache();
		}
		return this;
	}

	public setOwnTags(tags: string[]) {
		this.ownTags = normalizeTagSet(tags);
		this.clearCache();
		return this;
	}

	public setOwnFolders(folders: string[]) {
		this.ownFolders = folders
			.map(f => f.trim().replace(/\/+$/, ''))
			.filter(f => f.length > 0);
		this.clearCache();
		return this;
	}

	public setSourceTags(tags: string[]) {
		this.sourceTags = normalizeTagSet(tags);
		this.clearCache();
		return this;
	}

	public setSourceFolders(folders: string[]) {
		this.sourceFolders = folders
			.map(f => f.trim().replace(/\/+$/, ''))
			.filter(f => f.length > 0);
		this.clearCache();
		return this;
	}

	public setConceptTags(tags: string[]) {
		this.conceptTags = normalizeTagSet(tags);
		this.clearCache();
		return this;
	}

	public setConceptFolders(folders: string[]) {
		this.conceptFolders = folders
			.map(f => f.trim().replace(/\/+$/, ''))
			.filter(f => f.length > 0);
		this.clearCache();
		return this;
	}

	public async collect(file: TFile, metadata: CachedMetadata, content?: string): Promise<CollectResult | undefined> {
		const linkCount = this.countAllLinks(metadata);
		const noteTags = this.collectTags(metadata);
		const tagKey = Array.from(noteTags).sort().join("|");
		const mtime = file.stat?.mtime ?? 0;
		const cached = this.signatureCache.get(file.path);

		// mtime is in the signature so a body edit that changes word count but
		// leaves links/tags untouched still invalidates the cache.
		if (cached && cached.links === linkCount && cached.tagKey === tagKey && cached.mtime === mtime) {
			return undefined;
		}

		const metrics = new FullVaultMetrics();
		metrics.notes = 1;
		metrics.links = linkCount;
		metrics.tags = noteTags.size;
		metrics.words = content ? countWords(content) : 0;
		const ownTag = hasIntersection(noteTags, this.ownTags);
		const sourceTag = hasIntersection(noteTags, this.sourceTags);
		const conceptTag = hasIntersection(noteTags, this.conceptTags);
		const useFolders = !this.preferClassificationTagsOverFolders || !(ownTag || sourceTag || conceptTag);
		metrics.ownNotes = (ownTag || (useFolders && matchesAnyFolder(file.path, this.ownFolders))) ? 1 : 0;
		metrics.sourceNotes = (sourceTag || (useFolders && matchesAnyFolder(file.path, this.sourceFolders))) ? 1 : 0;
		metrics.conceptNotes = (conceptTag || (useFolders && matchesAnyFolder(file.path, this.conceptFolders))) ? 1 : 0;
		metrics.quality = linkCount;

		this.signatureCache.set(file.path, { links: linkCount, tagKey, mtime, words: metrics.words });

		return { metrics, tags: noteTags };
	}

	/**
	 * Cheap probe used by the outer collector to skip cachedRead when the
	 * file's own metrics cannot have changed. Re-uses the same fields as the
	 * internal cache check in {@link collect}, so the two stay in sync — a
	 * peek-hit guarantees an inner-collect cache hit on the same inputs.
	 */
	public peekSignature(file: TFile, metadata: CachedMetadata): boolean {
		const cached = this.signatureCache.get(file.path);
		if (!cached) return false;
		const mtime = file.stat?.mtime ?? 0;
		if (cached.mtime !== mtime) return false;
		if (cached.links !== this.countAllLinks(metadata)) return false;
		const tagKey = Array.from(this.collectTags(metadata)).sort().join("|");
		return cached.tagKey === tagKey;
	}

	private countAllLinks(metadata: CachedMetadata): number {
		let count = 0;
		if (metadata?.links) count += metadata.links.length;
		if (this.countEmbeddedLinks && metadata?.embeds) count += metadata.embeds.length;
		if (metadata?.frontmatterLinks) count += metadata.frontmatterLinks.length;
		return count;
	}

	public collectTags(metadata: CachedMetadata): Set<string> {
		const out = new Set<string>();

		if (metadata?.tags) {
			for (const t of metadata.tags) {
				const norm = normalizeTag(t.tag);
				if (norm) out.add(norm);
			}
		}

		const fmTags = metadata?.frontmatter?.tags;
		if (Array.isArray(fmTags)) {
			for (const t of fmTags) {
				if (typeof t === "string") {
					const norm = normalizeTag(t);
					if (norm) out.add(norm);
				}
			}
		} else if (typeof fmTags === "string" && fmTags.trim().length > 0) {
			for (const t of fmTags.split(/[,\s]+/)) {
				const norm = normalizeTag(t);
				if (norm) out.add(norm);
			}
		}

		return out;
	}

	public clearCache() {
		this.signatureCache.clear();
	}

	public invalidateCache(path: string) {
		this.signatureCache.delete(path);
	}
}

/**
 * Detects markdown files that are containers for plugin data rather than
 * regular notes — Excalidraw drawings and Kanban boards. These should not
 * count toward "notes" since they are not text documents the user is
 * thinking in.
 */
export function isPluginGeneratedNote(file: TFile, metadata: CachedMetadata): boolean {
	const name = file.name?.toLowerCase() ?? "";
	if (name.endsWith(".excalidraw.md")) return true;

	const fm = metadata?.frontmatter;
	if (fm) {
		if ("excalidraw-plugin" in fm) return true;
		if ("kanban-plugin" in fm) return true;
	}

	return false;
}

function normalizeTag(tag: string): string {
	return tag.trim().replace(/^#/, "").toLowerCase();
}

function normalizeTagSet(tags: string[]): Set<string> {
	const out = new Set<string>();
	for (const t of tags) {
		const norm = normalizeTag(t);
		if (norm) out.add(norm);
	}
	return out;
}

function hasIntersection(a: Set<string>, b: Set<string>): boolean {
	if (a.size === 0 || b.size === 0) return false;
	const [smaller, larger] = a.size <= b.size ? [a, b] : [b, a];
	for (const v of smaller) {
		if (larger.has(v)) return true;
	}
	return false;
}
