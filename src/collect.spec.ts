import { EventEmitter } from 'node:events';
import { Component, Events, MetadataCache, TFile, Vault } from 'obsidian';
import { FullVaultMetricsCollector, NoteMetricsCollector, isPluginGeneratedNote } from './collect';
import { FullVaultMetrics } from './metrics';
import { HistoryStore, snapshotsToCsv } from './historyStore';

function makeMetadataCache(tags: Record<string, number>): MetadataCache {
	const mc = new MetadataCache();
	(mc as any).getTags = () => tags;
	return mc;
}

function tagMetadata(inline: readonly string[], frontmatter: string[] = []) {
	const point = { line: 0, col: 0, offset: 0 };
	return {
		tags: inline.map(tag => ({ tag, position: { start: point, end: point } })),
		frontmatter: { tags: frontmatter },
	};
}

function makeMetrics(notes: number, links: number): FullVaultMetrics {
	const m = new FullVaultMetrics();
	m.notes = notes;
	m.links = links;
	return m;
}

describe('FullVaultMetricsCollector — vault membership', () => {
	beforeEach(() => {
		jest.useFakeTimers();
		Object.defineProperty(globalThis, 'window', { configurable: true, value: globalThis });
	});
	afterEach(() => {
		jest.restoreAllMocks();
		jest.useRealTimers();
		Reflect.deleteProperty(globalThis, 'window');
	});

	function startCollector() {
		const vaultEvents = new EventEmitter();
		const cacheEvents = new EventEmitter();
		const files = new Map<string, TFile>();
		const vaultNotes = new Set<TFile>();
		const getMarkdownFiles = jest.fn(() => [...vaultNotes]);
		const cachedRead = jest.fn(async (_file: TFile) => 'note body');
		const vault = Object.assign(new Vault(), {
			on: vaultEvents.on.bind(vaultEvents), getMarkdownFiles, cachedRead,
			getAbstractFileByPath: (path: string) => files.get(path) ?? null,
		});
		const cache = Object.assign(new MetadataCache(), { on: cacheEvents.on.bind(cacheEvents) });
		const metrics = new FullVaultMetrics();
		const collector = new FullVaultMetricsCollector(new Component()).setVault(vault)
			.setMetadataCache(cache).setFullVaultMetrics(metrics).setExcludedFolders(['Archive']).start();
		return { vaultEvents, cacheEvents, cache, files, vaultNotes, getMarkdownFiles, cachedRead, metrics, collector };
	}

	test.each(['file:/tmp/external.md', 'file:///tmp/external.md'])('metadata changes ignore %s but update vault links', async (path) => {
		const { vaultEvents, cacheEvents, cache, files, vaultNotes, cachedRead, metrics, collector } = startCollector();
		const inside = Object.assign(new TFile(), { path: 'inside.md' });
		vaultNotes.add(inside);
		files.set(inside.path, inside);
		vaultEvents.emit('create', inside);
		await jest.runAllTimersAsync();
		expect(metrics.links).toBe(0);
		cachedRead.mockClear();
		const trigger = jest.spyOn(Events.prototype, 'trigger');

		const external = Object.assign(new TFile(), { path });
		files.set(path, external); // Resolvable by path, but absent from getMarkdownFiles().
		cacheEvents.emit('changed', external);
		await jest.runAllTimersAsync();
		expect(metrics.notes).toBe(1);
		expect([...collector.listNotePaths()]).toEqual([inside.path]);
		expect(cachedRead).not.toHaveBeenCalled();
		expect(trigger).not.toHaveBeenCalledWith('updated');

		jest.spyOn(cache, 'getFileCache').mockReturnValue({
			frontmatterLinks: [{ key: 'source', link: 'other', original: '[[other]]' }],
		});
		cacheEvents.emit('changed', inside);
		await jest.runAllTimersAsync();
		expect(metrics.links).toBe(1);
		expect(trigger).toHaveBeenCalledWith('updated');
	});

	test('reads the vault note when an external TFile resolves at the same path', async () => {
		const { cacheEvents, files, vaultNotes, cachedRead, metrics } = startCollector();
		const path = 'file:/tmp/shared.md';
		const inside = Object.assign(new TFile(), { path });
		const outside = Object.assign(new TFile(), { path });
		vaultNotes.add(inside);
		files.set(path, outside);
		cachedRead.mockImplementation(async file => file === inside ? 'note' : 'external document body');

		cacheEvents.emit('changed', outside);
		await jest.runAllTimersAsync();
		expect(metrics.notes).toBe(1);
		expect(metrics.words).toBe(1);
		expect(cachedRead).toHaveBeenCalledTimes(1);
		expect(cachedRead.mock.calls[0][0]).toBe(inside);
	});

	test('uses vault membership for URI-shaped paths, including when a previously counted note leaves the vault', async () => {
		const { vaultEvents, files, vaultNotes, getMarkdownFiles, cachedRead, metrics, collector } = startCollector();
		const inside = Object.assign(new TFile(), { path: 'file:/inside.md' });
		const outside = Object.assign(new TFile(), { path: 'file:/tmp/outside.md' });
		vaultNotes.add(inside);
		getMarkdownFiles.mockClear();
		for (const file of [inside, outside]) {
			files.set(file.path, file);
			vaultEvents.emit('create', file);
		}
		await jest.runAllTimersAsync();
		expect(metrics.notes).toBe(1);
		expect([...collector.listNotePaths()]).toEqual([inside.path]);
		expect(cachedRead.mock.calls).toEqual([[inside]]);
		expect(getMarkdownFiles).toHaveBeenCalledTimes(1);

		vaultNotes.delete(inside); // Still resolvable while the document is open.
		vaultEvents.emit('delete', inside);
		await jest.runAllTimersAsync();
		expect(metrics.notes).toBe(0);
		expect([...collector.listNotePaths()]).toEqual([]);
		expect(cachedRead).toHaveBeenCalledTimes(1);
	});

	async function createClassifiedNote(tag?: string, path = 'Reading/Idea.md') {
		const { collector, metrics, vaultEvents, cacheEvents, files, vaultNotes, cache } = startCollector();
		collector.setOwnTags(['thought']).setOwnFolders(['Courses']).setSourceFolders(['Reading'])
			.setConceptTags(['concept']).setConceptFolders(['Ideas']).setPreferClassificationTagsOverFolders(true);
		const metadata = jest.spyOn(cache, 'getFileCache');
		if (tag) metadata.mockReturnValue(tagMetadata([tag]));
		async function create() {
			const file = Object.assign(new TFile(), { path });
			vaultNotes.add(file);
			files.set(path, file);
			vaultEvents.emit('create', file);
			await jest.runAllTimersAsync();
			return file;
		}
		const note = await create();
		async function remove() {
			files.delete(note.path);
			vaultNotes.delete(note);
			vaultEvents.emit('delete', note);
			await jest.runAllTimersAsync();
		}
		async function changeTag(value: string) {
			metadata.mockReturnValue(tagMetadata([value]));
			cacheEvents.emit('changed', note);
			await jest.runAllTimersAsync();
		}
		async function move(to: string) {
			const oldPath = note.path;
			files.delete(oldPath);
			note.path = to;
			files.set(to, note);
			vaultEvents.emit('rename', note, oldPath);
			await jest.runAllTimersAsync();
		}
		return { metrics, collector, changeTag, move, remove, create };
	}

	test('late indexing replaces a source folder with an own tag', async () => {
		const { metrics, changeTag } = await createClassifiedNote();
		expect(metrics).toMatchObject({ notes: 1, ownNotes: 0, sourceNotes: 1 });
		await changeTag('#thought');
		expect(metrics).toMatchObject({ notes: 1, ownNotes: 1, sourceNotes: 0 });
	});

	test('replacing one tag at the same mtime switches own to concept to source', async () => {
		const { metrics, collector, changeTag } = await createClassifiedNote('#thought');
		expect(metrics).toMatchObject({ notes: 1, ownNotes: 1, sourceNotes: 0, conceptNotes: 0 });
		await changeTag('#concept');
		expect(metrics).toMatchObject({ notes: 1, ownNotes: 0, sourceNotes: 0, conceptNotes: 1 });
		expect(collector.computeRatioCard([], [])).toEqual({ own: 0, source: 0 });
		expect([metrics.ownPct(), metrics.sourcePct()]).toEqual([0, 0]);
		await changeTag('#topic');
		expect(metrics).toMatchObject({ notes: 1, ownNotes: 0, sourceNotes: 1, conceptNotes: 0 });
	});

	test('moving a note with an unrelated tag applies the new folder', async () => {
		const { metrics, collector, move } = await createClassifiedNote('#topic', 'Reading/Plain.md');
		expect(metrics).toMatchObject({ notes: 1, ownNotes: 0, sourceNotes: 1 });
		await move('Courses/Plain.md');
		expect(metrics).toMatchObject({ notes: 1, ownNotes: 1, sourceNotes: 0 });
		expect([...collector.listNotePaths()]).toEqual(['Courses/Plain.md']);
		expect(collector.aggregateByGroups([{ name: 'Reading', paths: ['Reading'] }])[0].notes).toBe(0);
	});

	test('moving a tagged note changes its group and respects global exclusions', async () => {
		const { metrics, collector, move } = await createClassifiedNote('#thought');
		const groups = ['Reading', 'Ideas'].map(name => ({ name, paths: [name] }));
		const ownByGroup = () => collector.aggregateByGroups(groups).map(group => group.ownNotes);
		expect(ownByGroup()).toEqual([1, 0]);
		await move('Ideas/Idea.md');
		expect(ownByGroup()).toEqual([0, 1]);
		expect(metrics).toMatchObject({ notes: 1, ownNotes: 1, sourceNotes: 0, conceptNotes: 0 });
		await move('Archive/Idea.md');
		expect(metrics).toMatchObject({ notes: 0, ownNotes: 0 });
		expect([...collector.listNotePaths()]).toEqual([]);
	});

	test('recreating the same path with unchanged tags and mtime counts the new note', async () => {
		const { metrics, remove, create } = await createClassifiedNote('#thought');
		const own = { notes: 1, ownNotes: 1, sourceNotes: 0 };
		expect(metrics).toMatchObject(own);
		await remove();
		expect(metrics).toMatchObject({ notes: 0, ownNotes: 0, sourceNotes: 0 });
		await create();
		expect(metrics).toMatchObject(own);
	});

	test('ordinary create, rename, exclusion and delete update the count without rescanning the vault', async () => {
		const { vaultEvents, files, vaultNotes, getMarkdownFiles, metrics, collector } = startCollector();
		const note = Object.assign(new TFile(), { path: 'inbox.md' });
		vaultNotes.add(note);
		files.set(note.path, note);
		getMarkdownFiles.mockClear();
		vaultEvents.emit('create', note);
		await jest.runAllTimersAsync();
		expect(metrics.notes).toBe(1);

		for (const [path, counted] of [['Notes/renamed.md', true], ['Archive/renamed.md', false], ['back.md', true]] as const) {
			const oldPath = note.path;
			files.delete(oldPath);
			note.path = path;
			files.set(path, note);
			vaultEvents.emit('rename', note, oldPath);
			await jest.runAllTimersAsync();
			expect(metrics.notes).toBe(counted ? 1 : 0);
			expect([...collector.listNotePaths()]).toEqual(counted ? [path] : []);
		}

		files.delete(note.path);
		vaultNotes.delete(note);
		vaultEvents.emit('delete', note);
		await jest.runAllTimersAsync();
		expect(metrics.notes).toBe(0);
		expect(getMarkdownFiles).not.toHaveBeenCalled();
	});
});

describe("FullVaultMetricsCollector.update", () => {
	let collector: FullVaultMetricsCollector;
	let vaultMetrics: FullVaultMetrics;

	beforeEach(() => {
		vaultMetrics = new FullVaultMetrics();
		collector = new FullVaultMetricsCollector(new Component()).
			setFullVaultMetrics(vaultMetrics);
	});

	test("update increments vault metrics", () => {
		collector.update("a.md", makeMetrics(1, 5));
		expect(vaultMetrics.notes).toBe(1);
		expect(vaultMetrics.links).toBe(5);
	});

	test("update with null decrements vault metrics", () => {
		collector.update("a.md", makeMetrics(1, 5));
		collector.update("a.md", null);
		expect(vaultMetrics.notes).toBe(0);
		expect(vaultMetrics.links).toBe(0);
	});

	test("rename does not double-count: set(new) + delete(old) nets to original", () => {
		collector.update("old.md", makeMetrics(1, 3));
		expect(vaultMetrics.notes).toBe(1);
		expect(vaultMetrics.links).toBe(3);

		collector.update("new.md", makeMetrics(1, 3));
		collector.update("old.md", null);

		expect(vaultMetrics.notes).toBe(1);
		expect(vaultMetrics.links).toBe(3);
	});

	test("rename in reverse order also nets to original", () => {
		collector.update("old.md", makeMetrics(1, 3));

		collector.update("old.md", null);
		collector.update("new.md", makeMetrics(1, 3));

		expect(vaultMetrics.notes).toBe(1);
		expect(vaultMetrics.links).toBe(3);
	});

	test("repeated update for same path replaces, does not accumulate", () => {
		collector.update("a.md", makeMetrics(1, 2));
		collector.update("a.md", makeMetrics(1, 7));
		expect(vaultMetrics.notes).toBe(1);
		expect(vaultMetrics.links).toBe(7);
	});
});

describe("FullVaultMetricsCollector — vault-wide tag count via metadataCache.getTags()", () => {
	let collector: FullVaultMetricsCollector;
	let vaultMetrics: FullVaultMetrics;
	let cacheTags: Record<string, number>;
	let mc: MetadataCache;

	beforeEach(() => {
		vaultMetrics = new FullVaultMetrics();
		cacheTags = {};
		mc = makeMetadataCache(cacheTags);
		collector = new FullVaultMetricsCollector(new Component()).
			setMetadataCache(mc).
			setFullVaultMetrics(vaultMetrics);
	});

	// Contract: update() no longer refreshes the tag count itself — that
	// would force a metadataCache.getTags() walk per file during a large
	// mass-load. Tag count is now refreshed at the batch boundary by
	// processBacklog (or explicitly via collector.refreshTagCount()).

	test("reflects size of metadataCache.getTags() after refreshTagCount", () => {
		cacheTags["#book"] = 5;
		cacheTags["#thought"] = 3;
		collector.update("a.md", makeMetrics(1, 0));
		collector.refreshTagCount();
		expect(vaultMetrics.tags).toBe(2);
	});

	test("zero when getTags returns empty record", () => {
		collector.update("a.md", makeMetrics(1, 0));
		collector.refreshTagCount();
		expect(vaultMetrics.tags).toBe(0);
	});

	test("tag count refreshes when underlying record changes between batches", () => {
		cacheTags["#a"] = 1;
		collector.update("a.md", makeMetrics(1, 0));
		collector.refreshTagCount();
		expect(vaultMetrics.tags).toBe(1);

		cacheTags["#b"] = 1;
		collector.update("b.md", makeMetrics(1, 0));
		collector.refreshTagCount();
		expect(vaultMetrics.tags).toBe(2);

		delete cacheTags["#a"];
		collector.update("c.md", makeMetrics(1, 0));
		collector.refreshTagCount();
		expect(vaultMetrics.tags).toBe(1);
	});

	test("update() alone does not refresh the tag count (batch contract)", () => {
		cacheTags["#book"] = 5;
		cacheTags["#thought"] = 3;
		// Tag count stays at its initial value (0) until refreshTagCount
		// is invoked explicitly — proving the per-file hot path skips the
		// expensive getTags() walk.
		collector.update("a.md", makeMetrics(1, 0));
		expect(vaultMetrics.tags).toBe(0);
	});

	test("safe when metadataCache is not set (used in unit tests of update)", () => {
		const bare = new FullVaultMetricsCollector(new Component()).
			setFullVaultMetrics(new FullVaultMetrics());
		expect(() => bare.update("a.md", makeMetrics(1, 0))).not.toThrow();
	});
});

describe("NoteMetricsCollector.collect — tags", () => {
	let nmc: NoteMetricsCollector;
	let file: TFile;

	beforeEach(() => {
		nmc = new NoteMetricsCollector();
		file = { path: "a.md" } as TFile;
	});

	test("counts inline hashtags from metadata.tags", async () => {
		const result = await nmc.collect(file, {
			tags: [{ tag: "#thought" }, { tag: "#book" }],
		} as any);
		expect(result?.metrics.tags).toBe(2);
		expect(result?.tags).toEqual(new Set(["thought", "book"]));
	});

	test("counts frontmatter tags array", async () => {
		const result = await nmc.collect(file, {
			frontmatter: { tags: ["thought", "book", "video"] },
		} as any);
		expect(result?.metrics.tags).toBe(3);
		expect(result?.tags).toEqual(new Set(["thought", "book", "video"]));
	});

	test("counts frontmatter tags as comma/space-separated string", async () => {
		const result = await nmc.collect(file, {
			frontmatter: { tags: "thought, book video" },
		} as any);
		expect(result?.metrics.tags).toBe(3);
	});

	test("dedupes inline + frontmatter tags within a note", async () => {
		const result = await nmc.collect(file, {
			tags: [{ tag: "#fleeting" }, { tag: "#book" }],
			frontmatter: { tags: ["book"] },
		} as any);
		// inline {fleeting, book} ∪ frontmatter {book} = {fleeting, book}
		expect(result?.metrics.tags).toBe(2);
		expect(result?.tags).toEqual(new Set(["fleeting", "book"]));
	});

	test("returns zero tags when no tag fields present", async () => {
		const result = await nmc.collect(file, {} as any);
		expect(result?.metrics.tags).toBe(0);
		expect(result?.metrics.notes).toBe(1);
	});

	test("recollects when tags change even if links did not", async () => {
		const first = await nmc.collect(file, {
			tags: [{ tag: "#a" }],
		} as any);
		expect(first?.metrics.tags).toBe(1);

		const second = await nmc.collect(file, {
			tags: [{ tag: "#a" }, { tag: "#b" }],
		} as any);
		expect(second?.metrics.tags).toBe(2);
	});

	test("returns undefined when neither links nor tags changed (cache hit)", async () => {
		const meta = { tags: [{ tag: "#a" }] } as any;
		await nmc.collect(file, meta);
		const second = await nmc.collect(file, meta);
		expect(second).toBeUndefined();
	});

	test("peekSignature is false before any collect", () => {
		expect(nmc.peekSignature(file, { tags: [{ tag: "#a" }] } as any)).toBe(false);
	});

	test("peekSignature is true after a successful collect with same inputs", async () => {
		const meta = { tags: [{ tag: "#a" }] } as any;
		await nmc.collect(file, meta);
		expect(nmc.peekSignature(file, meta)).toBe(true);
	});

	test("peekSignature flips to false after invalidateCache", async () => {
		const meta = { tags: [{ tag: "#a" }] } as any;
		await nmc.collect(file, meta);
		expect(nmc.peekSignature(file, meta)).toBe(true);
		nmc.invalidateCache(file.path);
		expect(nmc.peekSignature(file, meta)).toBe(false);
	});

	test("peekSignature is false when tags differ", async () => {
		await nmc.collect(file, { tags: [{ tag: "#a" }] } as any);
		expect(nmc.peekSignature(file, { tags: [{ tag: "#b" }] } as any)).toBe(false);
	});

	test("peekSignature is false when mtime differs", async () => {
		const f1 = { path: "x.md", stat: { mtime: 100 } } as any as TFile;
		const f2 = { path: "x.md", stat: { mtime: 200 } } as any as TFile;
		await nmc.collect(f1, { tags: [{ tag: "#a" }] } as any);
		expect(nmc.peekSignature(f1, { tags: [{ tag: "#a" }] } as any)).toBe(true);
		expect(nmc.peekSignature(f2, { tags: [{ tag: "#a" }] } as any)).toBe(false);
	});

	test("recollects when tag identity changes even if count is the same", async () => {
		const first = await nmc.collect(file, {
			tags: [{ tag: "#thought" }],
		} as any);
		expect(first?.metrics.tags).toBe(1);

		const second = await nmc.collect(file, {
			tags: [{ tag: "#book" }],
		} as any);
		expect(second).not.toBeNull();
		expect(second?.metrics.tags).toBe(1);
	});
});

describe("NoteMetricsCollector.collect — own/source/concept classification", () => {
	let nmc: NoteMetricsCollector;
	let file: TFile;

	beforeEach(() => {
		nmc = new NoteMetricsCollector();
		nmc.setOwnTags(["thought", "synthesis", "fleeting"]);
		nmc.setSourceTags(["book", "article", "video"]);
		nmc.setConceptTags(["concept"]);
		file = { path: "n.md" } as TFile;
	});

	test("classifies own when an own tag is present", async () => {
		const r = await nmc.collect(file, { tags: [{ tag: "#thought" }] } as any);
		expect(r?.metrics.ownNotes).toBe(1);
		expect(r?.metrics.sourceNotes).toBe(0);
		expect(r?.metrics.conceptNotes).toBe(0);
	});

	test("classifies source when a source tag is present", async () => {
		const r = await nmc.collect(file, { tags: [{ tag: "#book" }] } as any);
		expect(r?.metrics.ownNotes).toBe(0);
		expect(r?.metrics.sourceNotes).toBe(1);
	});

	test("classifies concept when a concept tag is present", async () => {
		const r = await nmc.collect(file, { tags: [{ tag: "#concept" }] } as any);
		expect(r?.metrics.conceptNotes).toBe(1);
	});

	test("classifies own when the note lives under an own folder, tag or not", async () => {
		nmc.setOwnFolders(["01. Journal"]);
		const inFolder = { path: "01. Journal/2026-08-28.md" } as TFile;
		const r = await nmc.collect(inFolder, {} as any);
		expect(r?.metrics.ownNotes).toBe(1);
	});

	test("classifies source when the note lives under a source folder, tag or not", async () => {
		nmc.setSourceFolders(["02. Reading"]);
		const inFolder = { path: "02. Reading/some-book.md" } as TFile;
		const r = await nmc.collect(inFolder, {} as any);
		expect(r?.metrics.sourceNotes).toBe(1);
	});

	test("classifies concept when the note lives under a concept folder, tag or not", async () => {
		nmc.setConceptFolders(["03. Concepts"]);
		const inFolder = { path: "03. Concepts/idea.md" } as TFile;
		const r = await nmc.collect(inFolder, {} as any);
		expect(r?.metrics.conceptNotes).toBe(1);
	});

	test("concept folder match is path-prefix, not a substring anywhere", async () => {
		nmc.setConceptFolders(["03. Concepts"]);
		const notInFolder = { path: "03. Concepts Archive/idea.md" } as TFile;
		const r = await nmc.collect(notInFolder, {} as any);
		expect(r?.metrics.conceptNotes).toBe(0);
	});

	test("a note with both own and source tags counts in both buckets", async () => {
		const r = await nmc.collect(file, {
			tags: [{ tag: "#thought" }, { tag: "#book" }],
		} as any);
		expect(r?.metrics.ownNotes).toBe(1);
		expect(r?.metrics.sourceNotes).toBe(1);
	});

	test("classification is case-insensitive and accepts # prefix in config", async () => {
		nmc.setOwnTags(["#Thought"]);
		const r = await nmc.collect(file, { tags: [{ tag: "#thought" }] } as any);
		expect(r?.metrics.ownNotes).toBe(1);
	});

	test("frontmatter tags participate in classification", async () => {
		const r = await nmc.collect(file, {
			frontmatter: { tags: ["book"] },
		} as any);
		expect(r?.metrics.sourceNotes).toBe(1);
	});

	test("untagged note classifies as none", async () => {
		const r = await nmc.collect(file, {} as any);
		expect(r?.metrics.ownNotes).toBe(0);
		expect(r?.metrics.sourceNotes).toBe(0);
		expect(r?.metrics.conceptNotes).toBe(0);
		expect(r?.metrics.notes).toBe(1);
	});

	test("changing own tag list invalidates cache (note re-collected)", async () => {
		const meta = { tags: [{ tag: "#book" }] } as any;
		const first = await nmc.collect(file, meta);
		expect(first?.metrics.ownNotes).toBe(0);

		nmc.setOwnTags(["book"]);
		const second = await nmc.collect(file, meta);
		expect(second).not.toBeNull();
		expect(second?.metrics.ownNotes).toBe(1);
	});
});

describe('Classification tag precedence', () => {
	function classifier() {
		return new NoteMetricsCollector().setOwnTags(['thought']).setOwnFolders(['Courses'])
			.setSourceTags(['lecture']).setSourceFolders(['Reading']).setConceptTags(['concept']);
	}

	test.each([
		['Reading/01.md', [], [0, 1, 0], [0, 1, 0]],
		['Reading/02.md', ['#topic'], [0, 1, 0], [0, 1, 0]],
		['Reading/03.md', ['#thought'], [1, 1, 0], [1, 0, 0]],
		['Courses/04.md', ['#lecture'], [1, 1, 0], [0, 1, 0]],
		['Courses/05.md', ['#concept'], [1, 0, 1], [0, 0, 1]],
		['Reading/06.md', ['#thought', '#concept'], [1, 1, 1], [1, 0, 1]],
		['Courses/07.md', ['#thought', '#lecture'], [1, 1, 0], [1, 1, 0]],
	] as const)('%s with %j', async (path, tags, off, on) => {
		for (const [collector, [ownNotes, sourceNotes, conceptNotes]] of [
			[classifier(), off], [classifier().setPreferClassificationTagsOverFolders(true), on],
		] as const) {
			const result = await collector.collect({ path } as TFile, tagMetadata(tags));
			expect(result?.metrics).toMatchObject({ notes: 1, ownNotes, sourceNotes, conceptNotes });
		}
	});

	test.each([
		['Ideas/a.md', ['#thought'], [], 1, 0, 0],
		['Ideas/a.md', [], [], 0, 0, 1],
		['Ideas/a.md', ['#shared'], [], 1, 1, 0],
		['Courses/Books/a.md', ['#topic'], [], 1, 1, 0],
		['Reading/a.md', ['#topic'], ['Thought', 'concept'], 1, 0, 1],
		['Reading/a.md', ['#thought/daily'], [], 0, 1, 0],
		['ReadingList/a.md', ['#topic'], [], 0, 0, 0],
		['a.md', ['#thought', '#lecture', '#concept'], ['thought'], 1, 1, 1],
	] as const)('fallback for %s with %j and frontmatter %j', async (path, tags, fm, ownNotes, sourceNotes, conceptNotes) => {
		const collector = classifier().setConceptFolders(['Ideas']).setSourceFolders(['Reading', 'Courses/Books'])
			.setOwnTags(['thought', 'shared']).setSourceTags(['lecture', 'shared'])
			.setPreferClassificationTagsOverFolders(true);
		const result = await collector.collect({ path } as TFile, tagMetadata(tags, [...fm]));
		expect(result?.metrics).toMatchObject({ notes: 1, ownNotes, sourceNotes, conceptNotes });
	});

	test('uses folders when all tag rules are empty', async () => {
		const collector = classifier().setOwnTags([]).setSourceTags([]).setConceptTags([])
			.setPreferClassificationTagsOverFolders(true);
		const result = await collector.collect({ path: 'Reading/a.md' } as TFile, tagMetadata(['#thought']));
		expect(result?.metrics).toMatchObject({ notes: 1, ownNotes: 0, sourceNotes: 1, conceptNotes: 0 });
	});

	test('invalidates the signature only when precedence changes and retains unrelated tags', async () => {
		const collector = classifier();
		const file = Object.assign(new TFile(), { path: 'Reading/Idea.md' });
		const meta = tagMetadata(['#thought', '#archive/daily']);
		const collect = () => collector.collect(file, meta, 'body');
		const both = { ownNotes: 1, sourceNotes: 1, conceptNotes: 0 };
		const own = { ownNotes: 1, sourceNotes: 0, conceptNotes: 0 };
		expect((await collect())?.metrics).toMatchObject(both);
		expect(collector.peekSignature(file, meta)).toBe(true);
		expect(await collect()).toBeUndefined();

		collector.setPreferClassificationTagsOverFolders(true);
		expect(collector.peekSignature(file, meta)).toBe(false);
		const result = await collect();
		expect(result?.metrics).toMatchObject(own);
		expect(result?.tags).toEqual(new Set(['thought', 'archive/daily']));
		collector.setPreferClassificationTagsOverFolders(true);
		expect(collector.peekSignature(file, meta)).toBe(true);
		collector.setPreferClassificationTagsOverFolders(false);
		expect((await collect())?.metrics).toMatchObject(both);
		collector.setPreferClassificationTagsOverFolders(true);
		expect((await collect())?.metrics).toMatchObject(own);
		meta.tags.shift();
		expect((await collect())?.metrics).toMatchObject({ ownNotes: 0, sourceNotes: 1, conceptNotes: 0 });
	});
});

describe('Own vs source card exclusions', () => {
	const setup = () => {
		const vault = new FullVaultMetrics();
		const collector = new FullVaultMetricsCollector(new Component()).setFullVaultMetrics(vault);
		const notes = new NoteMetricsCollector().setOwnTags(['thought']).setOwnFolders(['Journal'])
			.setSourceTags(['book']).setConceptTags(['concept']);
		async function put(path: string, inline: string[], frontmatter: string[] = []) {
			const result = await notes.collect({ path } as TFile, tagMetadata(inline, frontmatter));
			if (result) collector.update(path, result);
		}
		return { vault, collector, put };
	};

	test('either exclusion wins over own; global metrics, snapshots and CSV stay unfiltered', async () => {
		const { vault, collector, put } = setup();
		await put('Journal/2026/day.md', ['#thought', '#Archive']);
		await put('Notes/idea.md', ['#thought']);
		await put('Notes/book.md', [], ['book']);
		const history = new HistoryStore();
		const today = new Date(2026, 0, 1);
		history.recordIfNeeded(today, vault);
		const csv = snapshotsToCsv(history.all());
		for (const [folders, tags] of [[['Journal/'], []], [[], [' #ARCHIVE ']], [['Journal'], ['archive']]]) {
			expect(collector.computeRatioCard(folders, tags)).toEqual({ own: 1, source: 1 });
		}
		expect(collector.computeRatioCard([], [])).toEqual({ own: 2, source: 1 });
		expect(vault).toMatchObject({ notes: 3, ownNotes: 2, sourceNotes: 1 });
		expect(history.recordIfNeeded(today, vault)).toBe(false);
		expect(snapshotsToCsv(history.all())).toBe(csv);
	});

	test('concept-only notes stay in vault metrics but not in the comparison', async () => {
		const { collector, vault, put } = setup();
		await put('Notes/concept.md', ['#concept']);
		expect(collector.computeRatioCard([], [])).toEqual({ own: 0, source: 0 });
		await put('Notes/mixed.md', ['#concept', '#thought', '#archive']);
		expect(collector.computeRatioCard([], [])).toEqual({ own: 1, source: 0 });
		expect(collector.computeRatioCard([], ['archive'])).toEqual({ own: 0, source: 0 });
		expect(vault.conceptNotes).toBe(2);
	});

	test('nested tag vetoes both roles; folder and tag siblings survive; edits and moves refresh counts', async () => {
		const { collector, put } = setup();
		await put('Journal/day.md', ['#book', '#concept'], ['Journal/Daily']);
		await put('Journalism/story.md', ['#thought', '#journalism']);
		const filtered = () => collector.computeRatioCard([], ['#JOURNAL']);
		expect(filtered()).toEqual({ own: 1, source: 0 });
		expect(collector.computeRatioCard(['Journal'], [])).toEqual({ own: 1, source: 0 });
		await put('Journal/day.md', ['#book', '#concept']);
		expect(filtered()).toEqual({ own: 2, source: 1 });
		await put('Journal/day.md', ['#book', '#concept'], ['journal/weekly']);
		expect(filtered()).toEqual({ own: 1, source: 0 });
		expect(collector.computeRatioCard([], ['journal/daily'])).toEqual({ own: 2, source: 1 });
		collector.update('Journal/day.md', null);
		await put('Notes/day.md', ['#book', '#concept']);
		expect(collector.computeRatioCard(['Journal'], [])).toEqual({ own: 1, source: 1 });
	});
});

describe("FullVaultMetricsCollector.aggregateByGroups", () => {
	let collector: FullVaultMetricsCollector;
	let vaultMetrics: FullVaultMetrics;

	function pushNote(path: string, overrides: Partial<FullVaultMetrics> = {}): void {
		const m = new FullVaultMetrics();
		m.notes = 1;
		Object.assign(m, overrides);
		collector.update(path, m);
	}

	beforeEach(() => {
		vaultMetrics = new FullVaultMetrics();
		collector = new FullVaultMetricsCollector(new Component()).
			setFullVaultMetrics(vaultMetrics);
	});

	test("returns one zeroed aggregate per group when vault is empty", () => {
		const result = collector.aggregateByGroups([
			{ name: "P", paths: ["01. Projects"] },
			{ name: "A", paths: ["02. Areas"] },
		]);
		expect(result).toEqual([
			{ name: "P", notes: 0, links: 0, ownNotes: 0, sourceNotes: 0, conceptNotes: 0, orphanNotes: 0 },
			{ name: "A", notes: 0, links: 0, ownNotes: 0, sourceNotes: 0, conceptNotes: 0, orphanNotes: 0 },
		]);
	});

	test("aggregates notes by folder prefix", () => {
		pushNote("01. Projects/foo.md", { links: 2, ownNotes: 1 });
		pushNote("01. Projects/sub/bar.md", { links: 5, sourceNotes: 1 });
		pushNote("02. Areas/baz.md", { links: 1, ownNotes: 1 });

		const result = collector.aggregateByGroups([
			{ name: "P", paths: ["01. Projects"] },
			{ name: "A", paths: ["02. Areas"] },
		]);
		expect(result[0]).toEqual({
			name: "P", notes: 2, links: 7, ownNotes: 1, sourceNotes: 1, conceptNotes: 0, orphanNotes: 2,
		});
		expect(result[1]).toEqual({
			name: "A", notes: 1, links: 1, ownNotes: 1, sourceNotes: 0, conceptNotes: 0, orphanNotes: 1,
		});
	});

	test("a path can match multiple groups (overlap is allowed)", () => {
		pushNote("Shared/note.md", { ownNotes: 1 });

		const result = collector.aggregateByGroups([
			{ name: "All", paths: ["Shared"] },
			{ name: "Also", paths: ["Shared"] },
		]);
		expect(result[0].notes).toBe(1);
		expect(result[1].notes).toBe(1);
	});

	test("multiple paths per group are summed", () => {
		pushNote("a/note.md");
		pushNote("b/note.md");
		pushNote("c/note.md");

		const result = collector.aggregateByGroups([
			{ name: "AB", paths: ["a", "b"] },
		]);
		expect(result[0].notes).toBe(2);
	});

	test("trailing slashes in group paths are normalized", () => {
		pushNote("docs/foo.md");
		const result = collector.aggregateByGroups([
			{ name: "Docs", paths: ["docs/", "docs//"] },
		]);
		expect(result[0].notes).toBe(1);
	});

	test("root-level files are not matched by a folder group", () => {
		pushNote("README.md");
		const result = collector.aggregateByGroups([
			{ name: "All", paths: [""] },
		]);
		// Empty path is filtered out by normalization → no match.
		expect(result[0].notes).toBe(0);
	});

	test("partial folder name does not match (prefix needs trailing slash)", () => {
		pushNote("Projects/foo.md");
		pushNote("ProjectsArchive/foo.md");
		const result = collector.aggregateByGroups([
			{ name: "P", paths: ["Projects"] },
		]);
		// Only `Projects/...` matches, not `ProjectsArchive/...`.
		expect(result[0].notes).toBe(1);
	});

	test("exact-path file matches its own group entry", () => {
		pushNote("special.md");
		const result = collector.aggregateByGroups([
			{ name: "S", paths: ["special.md"] },
		]);
		expect(result[0].notes).toBe(1);
	});
});

describe("FullVaultMetricsCollector.computeOrphanCount", () => {
	function makeCacheWithLinks(links: Record<string, Record<string, number>>): MetadataCache {
		const mc = new MetadataCache();
		(mc as any).resolvedLinks = links;
		return mc;
	}

	function freshCollector(mc: MetadataCache): FullVaultMetricsCollector {
		return new FullVaultMetricsCollector(new Component()).
			setMetadataCache(mc).
			setFullVaultMetrics(new FullVaultMetrics());
	}

	test("returns 0 when no notes are tracked", () => {
		const c = freshCollector(makeCacheWithLinks({}));
		expect(c.computeOrphanCount()).toBe(0);
	});

	test("file with no incoming links is an orphan", () => {
		const c = freshCollector(makeCacheWithLinks({}));
		c.update("a.md", makeMetrics(1, 0));
		expect(c.computeOrphanCount()).toBe(1);
	});

	test("file linked from another file is not an orphan", () => {
		const c = freshCollector(makeCacheWithLinks({
			"a.md": { "b.md": 1 },
		}));
		c.update("a.md", makeMetrics(1, 1));
		c.update("b.md", makeMetrics(1, 0));
		expect(c.computeOrphanCount()).toBe(1); // a.md has no inbound link
	});

	test("self-link does not save you from being orphaned", () => {
		const c = freshCollector(makeCacheWithLinks({
			"a.md": { "a.md": 1 },
		}));
		c.update("a.md", makeMetrics(1, 1));
		// resolvedLinks marks "a.md" as a destination of itself, so the
		// inverted set contains "a.md" — it is technically not an orphan
		// by our definition. This is the documented behavior; if a user
		// disagrees, they can audit graph view the same way.
		expect(c.computeOrphanCount()).toBe(0);
	});

	test("orphan count drops when an inbound link appears", () => {
		const links: Record<string, Record<string, number>> = {};
		const c = freshCollector(makeCacheWithLinks(links));
		c.update("a.md", makeMetrics(1, 0));
		c.update("b.md", makeMetrics(1, 0));
		expect(c.computeOrphanCount()).toBe(2);

		links["a.md"] = { "b.md": 1 };
		// Mutating resolvedLinks directly bypasses Obsidian's "resolved"
		// event, so memoized graph derivatives don't see the change. In
		// production the event fires automatically; here we simulate it.
		c.bumpGeneration();
		expect(c.computeOrphanCount()).toBe(1);
	});

	test("missing resolvedLinks is treated as no links (everything is orphan)", () => {
		const mc = new MetadataCache();
		// no resolvedLinks set
		const c = new FullVaultMetricsCollector(new Component()).
			setMetadataCache(mc).
			setFullVaultMetrics(new FullVaultMetrics());
		c.update("a.md", makeMetrics(1, 0));
		c.update("b.md", makeMetrics(1, 0));
		expect(c.computeOrphanCount()).toBe(2);
	});

	test("orphan count is memoized within a generation", () => {
		const links: Record<string, Record<string, number>> = {};
		const c = freshCollector(makeCacheWithLinks(links));
		c.update("a.md", makeMetrics(1, 0));
		// First call computes; second hits the cache. We assert this by
		// mutating resolvedLinks externally (no event) — a non-memoized
		// implementation would return the new count, the memoized one keeps
		// the cached value until bumpGeneration().
		expect(c.computeOrphanCount()).toBe(1);
		links["x.md"] = { "a.md": 1 };
		expect(c.computeOrphanCount()).toBe(1); // still cached
		c.bumpGeneration();
		expect(c.computeOrphanCount()).toBe(0); // a.md is now linked
	});
});

describe("FullVaultMetricsCollector.computeSourcesTrace", () => {
	function makeCacheWithLinks(links: Record<string, Record<string, number>>): MetadataCache {
		const mc = new MetadataCache();
		(mc as any).resolvedLinks = links;
		return mc;
	}

	function freshCollector(mc: MetadataCache): FullVaultMetricsCollector {
		return new FullVaultMetricsCollector(new Component()).
			setMetadataCache(mc).
			setFullVaultMetrics(new FullVaultMetrics());
	}

	function flagged(role: 'own' | 'source'): FullVaultMetrics {
		const m = new FullVaultMetrics();
		m.notes = 1;
		if (role === 'own') m.ownNotes = 1;
		else m.sourceNotes = 1;
		return m;
	}

	test("source linked from own note counts as traced", () => {
		const c = freshCollector(makeCacheWithLinks({
			"thought.md": { "book.md": 1 },
		}));
		c.update("thought.md", flagged('own'));
		c.update("book.md", flagged('source'));
		const r = c.computeSourcesTrace();
		expect(r.withTrace).toBe(1);
		expect(r.dangling).toStrictEqual([]);
	});

	test("source with no incoming own-link is dangling", () => {
		const c = freshCollector(makeCacheWithLinks({}));
		c.update("orphan-book.md", flagged('source'));
		const r = c.computeSourcesTrace();
		expect(r.withTrace).toBe(0);
		expect(r.dangling).toStrictEqual(["orphan-book.md"]);
	});

	test("link from a non-own note does NOT trace the source", () => {
		const c = freshCollector(makeCacheWithLinks({
			"random.md": { "book.md": 1 },
		}));
		// random.md is just a plain note (no own/source flag).
		const plain = new FullVaultMetrics();
		plain.notes = 1;
		c.update("random.md", plain);
		c.update("book.md", flagged('source'));
		const r = c.computeSourcesTrace();
		expect(r.withTrace).toBe(0);
		expect(r.dangling).toStrictEqual(["book.md"]);
	});

	test("multiple own notes linking to same source still count it once", () => {
		const c = freshCollector(makeCacheWithLinks({
			"t1.md": { "book.md": 1 },
			"t2.md": { "book.md": 1 },
		}));
		c.update("t1.md", flagged('own'));
		c.update("t2.md", flagged('own'));
		c.update("book.md", flagged('source'));
		const r = c.computeSourcesTrace();
		expect(r.withTrace).toBe(1);
		expect(r.dangling).toStrictEqual([]);
	});

	test("dangling list is sorted alphabetically", () => {
		const c = freshCollector(makeCacheWithLinks({}));
		c.update("z.md", flagged('source'));
		c.update("a.md", flagged('source'));
		c.update("m.md", flagged('source'));
		const r = c.computeSourcesTrace();
		expect(r.dangling).toStrictEqual(["a.md", "m.md", "z.md"]);
	});

	test("missing resolvedLinks treats everything as dangling", () => {
		const mc = new MetadataCache(); // no resolvedLinks
		const c = new FullVaultMetricsCollector(new Component()).
			setMetadataCache(mc).
			setFullVaultMetrics(new FullVaultMetrics());
		c.update("book.md", flagged('source'));
		c.update("thought.md", flagged('own'));
		const r = c.computeSourcesTrace();
		expect(r.withTrace).toBe(0);
		expect(r.dangling).toStrictEqual(["book.md"]);
	});

	test("link from own note to non-source destination doesn't add anything", () => {
		const c = freshCollector(makeCacheWithLinks({
			"thought.md": { "another-thought.md": 1 },
		}));
		c.update("thought.md", flagged('own'));
		c.update("another-thought.md", flagged('own'));
		c.update("book.md", flagged('source'));
		const r = c.computeSourcesTrace();
		expect(r.withTrace).toBe(0);
		expect(r.dangling).toStrictEqual(["book.md"]);
	});
});

describe("isPluginGeneratedNote", () => {
	test("matches *.excalidraw.md filename", () => {
		const f = { name: "Architecture.excalidraw.md", path: "drawings/Architecture.excalidraw.md" } as TFile;
		expect(isPluginGeneratedNote(f, {} as any)).toBe(true);
	});

	test("matches frontmatter excalidraw-plugin key", () => {
		const f = { name: "regular.md", path: "regular.md" } as TFile;
		const meta = { frontmatter: { "excalidraw-plugin": "parsed" } } as any;
		expect(isPluginGeneratedNote(f, meta)).toBe(true);
	});

	test("matches frontmatter kanban-plugin key", () => {
		const f = { name: "Sprint board.md", path: "Sprint board.md" } as TFile;
		const meta = { frontmatter: { "kanban-plugin": "basic" } } as any;
		expect(isPluginGeneratedNote(f, meta)).toBe(true);
	});

	test("regular note is not plugin-generated", () => {
		const f = { name: "Daily 2026-05-08.md", path: "journal/Daily 2026-05-08.md" } as TFile;
		expect(isPluginGeneratedNote(f, {} as any)).toBe(false);
	});

	test("a note named like 'My excalidraw notes.md' is not flagged", () => {
		// Only the literal `.excalidraw.md` suffix is the marker — substring
		// matches in the body of a name should not trigger.
		const f = { name: "My excalidraw notes.md", path: "My excalidraw notes.md" } as TFile;
		expect(isPluginGeneratedNote(f, {} as any)).toBe(false);
	});

	test("filename match is case-insensitive", () => {
		const f = { name: "Diagram.Excalidraw.MD", path: "Diagram.Excalidraw.MD" } as TFile;
		expect(isPluginGeneratedNote(f, {} as any)).toBe(true);
	});
});

describe("FullVaultMetrics — own/source ratio", () => {
	test("plan scenario: 6 own + 3 source + 1 untagged → 67% own / 33% source", () => {
		const v = new FullVaultMetrics();
		const own = new FullVaultMetrics();
		own.notes = 1; own.ownNotes = 1;
		const src = new FullVaultMetrics();
		src.notes = 1; src.sourceNotes = 1;
		const none = new FullVaultMetrics();
		none.notes = 1;

		for (let i = 0; i < 6; i++) v.inc(own);
		for (let i = 0; i < 3; i++) v.inc(src);
		v.inc(none);

		expect(v.notes).toBe(10);
		expect(v.ownNotes).toBe(6);
		expect(v.sourceNotes).toBe(3);
		expect(v.ownPct()).toBeCloseTo(6 / 9);
		expect(v.sourcePct()).toBeCloseTo(3 / 9);
	});

	test("ownPct/sourcePct are zero when nothing classified", () => {
		const v = new FullVaultMetrics();
		expect(v.ownPct()).toBe(0);
		expect(v.sourcePct()).toBe(0);
	});
});

describe('embedded link counting', () => {
	const file = Object.assign(new TFile(), { path: 'Notes/a.md' });
	const mixed = {
		links: [{ link: 'a' }, { link: 'missing' }],
		embeds: [{ link: 'note' }, { link: 'image.png' }, { link: 'doc.pdf' }],
		frontmatterLinks: [{ link: 'source' }],
	};

	test.each([
		['missing metadata', undefined, 0, 0],
		['missing fields', {}, 0, 0],
		['empty fields', { links: [], embeds: [], frontmatterLinks: [] }, 0, 0],
		['regular links', { links: mixed.links }, 2, 2],
		['embeds', { embeds: mixed.embeds }, 3, 0],
		['mixed metadata', mixed, 6, 3],
	] as const)('%s respects both modes', async (_name, metadata, enabled, disabled) => {
		const collector = new NoteMetricsCollector();
		expect((await collector.collect(file, metadata as any))?.metrics.links).toBe(enabled);
		expect(collector.setCountEmbeddedLinks(false)).toBe(collector);
		expect((await collector.collect(file, metadata as any))?.metrics.links).toBe(disabled);
	});

	test.each(['note', 'note#Heading', 'note#^block', 'image.png', 'doc.pdf', 'note.md', 'missing'])
	('counts every occurrence of %s without resolving or traversing it', async link => {
		const collector = new NoteMetricsCollector();
		const metadata = { embeds: [{ link }, { link }] } as any;
		expect((await collector.collect(file, metadata, '![[other]]'))?.metrics.links).toBe(2);
		collector.setCountEmbeddedLinks(false);
		expect((await collector.collect(file, metadata, '![[other]]'))?.metrics.links).toBe(0);
	});

	test.each([mixed, {}])('invalidates signatures true → false → true with unchanged inputs: %j', async metadata => {
		const collector = new NoteMetricsCollector();
		for (const enabled of [true, false, true]) {
			collector.setCountEmbeddedLinks(enabled);
			expect(collector.peekSignature(file, metadata as any)).toBe(false);
			const result = await collector.collect(file, metadata as any);
			expect(result?.metrics.links).toBe(metadata === mixed ? (enabled ? 6 : 3) : 0);
			expect(collector.peekSignature(file, metadata as any)).toBe(true);
			expect(await collector.collect(file, metadata as any)).toBeUndefined();
		}
	});
});
