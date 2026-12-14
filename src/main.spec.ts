import { Component, MetadataCache, TFile } from 'obsidian';
import FullStatisticsPlugin from './main';
import { FullVaultMetricsCollector } from './collect';
import { FullVaultMetrics } from './metrics';
import { DEFAULT_SETTINGS, FullStatisticsPluginSettingTab } from './settings';
import { HistoryStore, snapshotsToCsv } from './historyStore';

jest.mock('obsidian', () => ({
	...jest.requireActual('./__mocks__/obsidian'),
	Plugin: class {},
	debounce: (callback: unknown) => callback,
}));
jest.mock('./statisticsView', () => ({ VAULT_STATISTICS_VIEW_TYPE: 'statistics' }));
jest.mock('./tanglesView', () => ({ TANGLES_VIEW_TYPE: 'tangles' }));

function makePlugin(raw: unknown) {
	const plugin = Object.create(FullStatisticsPlugin.prototype) as FullStatisticsPlugin;
	plugin.loadData = jest.fn().mockResolvedValue(raw);
	plugin.saveData = jest.fn().mockResolvedValue(undefined);
	return plugin;
}

describe('embedded link setting persistence', () => {
	test.each([
		['legacy without key', {}, true],
		['wrapped without key', { settings: {}, history: [] }, true],
		['legacy false', { countEmbeddedLinks: false }, false],
		['wrapped false', { settings: { countEmbeddedLinks: false }, history: [] }, false],
		['legacy true', { countEmbeddedLinks: true }, true],
		['wrapped true', { settings: { countEmbeddedLinks: true }, history: [] }, true],
	] as const)('%s loads and survives saving', async (_label, raw, expected) => {
		const plugin = makePlugin(raw);
		await plugin.loadSettings();
		expect(plugin.settings.countEmbeddedLinks).toBe(expected);
		await plugin.saveSettings();
		const saved = (plugin.saveData as jest.Mock).mock.calls[0][0];
		expect(saved).toMatchObject({ settings: { countEmbeddedLinks: expected }, history: [] });
		const reloaded = makePlugin(saved);
		await reloaded.loadSettings();
		expect(reloaded.settings.countEmbeddedLinks).toBe(expected);
	});
});

const precedenceKey = 'preferClassificationTagsOverFolders';

describe('classification setting persistence', () => {
	const history = [{ date: '2026-11-06', notes: 2, links: 1, tags: 1, ownNotes: 1, sourceNotes: 1, conceptNotes: 0, orphanNotes: 1 }];
	const rules = { ownTags: ['idea'], sourceFolders: ['Books'] };
	test.each([
		['new vault', undefined, false],
		['legacy without key', {}, false],
		['wrapped without key', { settings: {}, history }, false],
		['legacy false', { [precedenceKey]: false }, false],
		['legacy true', { [precedenceKey]: true }, true],
		['wrapped false', { settings: { [precedenceKey]: false }, history: [] }, false],
		['wrapped true', { settings: { ...rules, [precedenceKey]: true }, history }, true],
	] as const)('%s preserves precedence on save and reload', async (_label, raw, expected) => {
		const plugin = makePlugin(raw);
		await plugin.loadSettings();
		expect(plugin.settings[precedenceKey]).toBe(expected);
		await plugin.saveSettings();
		const saved = (plugin.saveData as jest.Mock).mock.calls[0][0];
		const wrapped = raw && 'settings' in raw ? raw : undefined;
		const settings = { ...wrapped?.settings, [precedenceKey]: expected };
		expect(saved).toMatchObject({ settings, history: wrapped?.history ?? [] });
		const reloaded = makePlugin(saved);
		await reloaded.loadSettings();
		expect(reloaded.settings).toMatchObject(settings);
		expect(reloaded.historyStore.all()).toEqual(wrapped?.history ?? []);
	});
});

describe('vault rescan', () => {
	beforeEach(() => {
		jest.useFakeTimers();
		Object.defineProperty(globalThis, 'window', { configurable: true, value: globalThis });
	});
	afterEach(() => {
		jest.useRealTimers();
		Reflect.deleteProperty(globalThis, 'window');
	});

	test('restart propagates both modes through vault, folder and history totals without changing graph metrics', async () => {
		const file = Object.assign(new TFile(), { path: 'Notes/a.md' });
		const mc = Object.assign(new MetadataCache(), {
			getFileCache: () => ({
				links: [{ link: 'one' }, { link: 'two' }],
				embeds: [{ link: 'embed' }, { link: 'embed' }, { link: 'image.png' }],
				frontmatterLinks: [{ link: 'source' }],
			}),
			resolvedLinks: { 'Notes/a.md': { 'Notes/a.md': 1 } },
		});
		const vault = {
			getMarkdownFiles: () => [file],
			getAbstractFileByPath: () => file,
			cachedRead: jest.fn().mockResolvedValue('body'),
		};
		const plugin = makePlugin(undefined);
		await plugin.loadSettings();
		plugin.vaultMetrics = new FullVaultMetrics();
		plugin.vaultMetricsCollector = new FullVaultMetricsCollector(new Component())
			.setVault(vault as never).setMetadataCache(mc).setFullVaultMetrics(plugin.vaultMetrics);
		const store = new HistoryStore();
		const yesterday = new Date(2026, 10, 6);
		const today = new Date(2026, 10, 7);
		let previousDay: unknown;
		for (const [enabled, expected] of [[true, 6], [false, 3], [true, 6]] as const) {
			plugin.settings.countEmbeddedLinks = enabled;
			plugin.restartCollector();
			await jest.runAllTimersAsync();
			expect(plugin.vaultMetrics.notes).toBe(1);
			expect(plugin.vaultMetrics.links).toBe(expected);
			expect(plugin.vaultMetrics.quality).toBe(expected);
			expect(plugin.vaultMetricsCollector.aggregateByGroups([{ name: 'Notes', paths: ['Notes'] }])[0].links).toBe(expected);
			expect(plugin.vaultMetricsCollector.computeOrphanCount()).toBe(0);
			expect(plugin.vaultMetricsCollector.computeLinkValency()).toEqual({ incoming: new Map([['Notes/a.md', 1]]), outgoing: new Map([['Notes/a.md', 1]]) });
			if (!previousDay) {
				store.recordIfNeeded(yesterday, plugin.vaultMetrics);
				previousDay = store.all()[0];
			}
			store.recordIfNeeded(today, plugin.vaultMetrics);
			expect(store.all()[0]).toEqual(previousDay);
			expect(store.all()[1].links).toBe(expected);
		}
		expect(vault.cachedRead).toHaveBeenCalledTimes(3);
	});

	const idea = { 'Reading/Idea.md': ['#thought'] };
	const example = {
		'Reading/Idea.md': ['#thought', '#archive/daily'],
		'Courses/Lecture.md': ['#lecture'],
		'Courses/Map.md': ['#concept'],
		'Reading/Plain.md': ['#topic'],
		'Reading/Skip/Noise.md': ['#thought', '#lecture'],
	};

	async function classifiedVault(tags: Record<string, string[]> = idea) {
		const plugin = makePlugin({
			ownTags: ['thought'], ownFolders: ['Courses'], sourceTags: ['lecture'], sourceFolders: ['Reading'],
			conceptTags: ['concept'], excludedFolders: ['Reading/Skip'],
		});
		await plugin.loadSettings();
		const files = Object.keys(tags).map(path => Object.assign(new TFile(), { path }));
		const vault = {
			getMarkdownFiles: () => files,
			getAbstractFileByPath: (path: string) => files.find(file => file.path === path),
			cachedRead: async () => 'note body',
		};
		const lecture = 'Courses/Lecture.md';
		const plain = 'Reading/Plain.md';
		const mc = Object.assign(new MetadataCache(), {
			getFileCache: (file: TFile) => ({
				tags: tags[file.path].map(tag => ({ tag })),
				links: file.path === lecture ? [{ link: plain }] : [],
			}),
			getTags: () => Object.fromEntries(Object.values(tags).flat().map(tag => [tag, 1])),
			resolvedLinks: tags[lecture] ? { [lecture]: { [plain]: 1 } } : {},
		});
		plugin.vaultMetrics = new FullVaultMetrics();
		plugin.vaultMetricsCollector = new FullVaultMetricsCollector(new Component())
			.setVault(vault as never).setMetadataCache(mc).setFullVaultMetrics(plugin.vaultMetrics);
		plugin.restartCollector();
		await jest.runAllTimersAsync();
		const tab = new FullStatisticsPluginSettingTab(plugin.app, plugin);
		async function preferTags(value: boolean) {
			await tab.setControlValue(precedenceKey, value);
			await jest.runAllTimersAsync();
		}
		async function checkModes(check: (enabled: boolean) => void) {
			check(false);
			await preferTags(true);
			check(true);
			await preferTags(false);
			check(false);
		}
		return {
			plugin, metrics: plugin.vaultMetrics, collector: plugin.vaultMetricsCollector,
			store: plugin.historyStore, tab, preferTags, checkModes,
		};
	}

	test('restart applies tag precedence to an already collected file', async () => {
		const { plugin, metrics } = await classifiedVault();
		expect(metrics).toMatchObject({ notes: 1, ownNotes: 1, sourceNotes: 1 });
		plugin.settings[precedenceKey] = true;
		plugin.restartCollector();
		await jest.runAllTimersAsync();
		expect(metrics).toMatchObject({ notes: 1, ownNotes: 1, sourceNotes: 0 });
	});

	test('the classification toggle saves and rescans in both directions without reload', async () => {
		const { plugin, metrics, tab, preferTags } = await classifiedVault();
		expect(tab.getControlValue(precedenceKey)).toBe(false);
		expect(metrics).toMatchObject({ notes: 1, ownNotes: 1, sourceNotes: 1 });
		for (const [enabled, sourceNotes] of [[true, 0], [false, 1]] as const) {
			await preferTags(enabled);
			expect(tab.getControlValue(precedenceKey)).toBe(enabled);
			expect((plugin.saveData as jest.Mock).mock.lastCall[0].settings[precedenceKey]).toBe(enabled);
			expect(metrics).toMatchObject({ notes: 1, ownNotes: 1, sourceNotes });
		}
	});

	test.each([
		['no exclusions', [], [], { own: 3, source: 3 }, { own: 1, source: 2 }],
		['a parent tag', [], ['archive'], { own: 2, source: 2 }, { own: 0, source: 2 }],
		['a physical folder', ['Courses'], [], { own: 1, source: 2 }, { own: 1, source: 1 }],
	] as const)('card with %s updates without changing vault totals', async (_label, folders, tags, off, on) => {
		const { collector, metrics, checkModes } = await classifiedVault(example);
		await checkModes(enabled => {
			expect(collector.computeRatioCard([...folders], [...tags])).toEqual(enabled ? on : off);
			expect(metrics).toMatchObject({ notes: 4, ownNotes: enabled ? 1 : 3, sourceNotes: enabled ? 2 : 3, conceptNotes: 1 });
			expect([metrics.ownPct(), metrics.sourcePct()]).toEqual(enabled ? [1 / 3, 2 / 3] : [1 / 2, 1 / 2]);
		});
	});

	test('folder groups keep physical membership and update categories', async () => {
		const { collector, checkModes } = await classifiedVault(example);
		const groups = ['Reading', 'Courses'].map(name => ({ name, paths: [name] }));
		await checkModes(enabled => {
			expect(collector.aggregateByGroups(groups)).toMatchObject([
				{ name: 'Reading', notes: 2, ownNotes: 1, sourceNotes: enabled ? 1 : 2, conceptNotes: 0 },
				{ name: 'Courses', notes: 2, ownNotes: enabled ? 0 : 2, sourceNotes: 1, conceptNotes: 1 },
			]);
		});
	});

	test('a lecture that stops being own no longer gives its linked source a trace', async () => {
		const { collector, metrics, checkModes } = await classifiedVault(example);
		await checkModes(enabled => {
			expect(metrics.sourcesWithTrace).toBe(enabled ? 0 : 1);
			expect(collector.computeSourcesTrace()).toEqual({
				withTrace: enabled ? 0 : 1,
				dangling: ['Courses/Lecture.md', enabled ? 'Reading/Plain.md' : 'Reading/Idea.md'],
			});
		});
	});

	test('precedence leaves graph, content and quality metrics unchanged', async () => {
		const { metrics, checkModes } = await classifiedVault(example);
		await checkModes(() => {
			expect(metrics).toMatchObject({ notes: 4, links: 1, orphanNotes: 3, words: 8, tags: 5, quality: 0.25 });
		});
	});

	test('editing classification rules adds and removes a tag override', async () => {
		const { tab, metrics, preferTags } = await classifiedVault({ 'Reading/Idea.md': ['#topic'] });
		await preferTags(true);
		expect(metrics).toMatchObject({ notes: 1, ownNotes: 0, sourceNotes: 1 });
		await tab.setControlValue('ownTags', ['topic']);
		await jest.runAllTimersAsync();
		expect(metrics).toMatchObject({ notes: 1, ownNotes: 1, sourceNotes: 0 });
		await tab.setControlValue('ownTags', []);
		await jest.runAllTimersAsync();
		expect(metrics).toMatchObject({ notes: 1, ownNotes: 0, sourceNotes: 1 });
	});

	test('two toggles before the next scan use the last saved value', async () => {
		const { plugin, tab, metrics } = await classifiedVault();
		expect(metrics).toMatchObject({ notes: 1, ownNotes: 1, sourceNotes: 1 });
		await tab.setControlValue(precedenceKey, true);
		await tab.setControlValue(precedenceKey, false);
		await jest.runAllTimersAsync();
		expect(metrics).toMatchObject({ notes: 1, ownNotes: 1, sourceNotes: 1 });
		expect((plugin.saveData as jest.Mock).mock.lastCall[0].settings[precedenceKey]).toBe(false);
	});

	const today = new Date(2026, 10, 7, 12);
	const original = { ownNotes: 3, sourceNotes: 3, conceptNotes: 1, sourcesWithTrace: 1 };

	test('changing precedence replaces only today’s snapshot', async () => {
		const { store, metrics, preferTags } = await classifiedVault(example);
		store.recordIfNeeded(new Date(2026, 10, 6, 12), metrics);
		store.recordIfNeeded(today, metrics);
		const yesterday = { ...store.all()[0] };
		expect(yesterday).toMatchObject({ date: '2026-11-06', ...original });
		await preferTags(true);
		expect(store.recordIfNeeded(today, metrics)).toBe(true);
		expect(store.all()).toMatchObject([
			yesterday,
			{ date: '2026-11-07', ownNotes: 1, sourceNotes: 2, conceptNotes: 1, sourcesWithTrace: 0 },
		]);
	});

	test('card tag exclusions leave global classification in the exported CSV', async () => {
		const { store, metrics, collector, preferTags } = await classifiedVault(example);
		await preferTags(true);
		store.recordIfNeeded(today, metrics);
		const csv = snapshotsToCsv(store.all());
		expect(csv).toBe('date,notes,links,tags,words,ownNotes,sourceNotes,conceptNotes,orphanNotes,sourcesWithTrace\n'
			+ '2026-11-07,4,1,5,8,1,2,1,3,0');
		expect(collector.computeRatioCard([], ['archive'])).toEqual({ own: 0, source: 2 });
		expect(store.recordIfNeeded(today, metrics)).toBe(false);
		expect(snapshotsToCsv(store.all())).toBe(csv);
	});

	test('disabling precedence restores today’s totals without a duplicate date', async () => {
		const { store, metrics, preferTags } = await classifiedVault(example);
		await preferTags(true);
		expect(store.recordIfNeeded(today, metrics)).toBe(true);
		await preferTags(false);
		expect(store.recordIfNeeded(today, metrics)).toBe(true);
		expect(store.recordIfNeeded(today, metrics)).toBe(false);
		expect(store.all()).toMatchObject([{ date: '2026-11-07', ...original }]);
	});

	async function initialCollector(settings: unknown, metadata: unknown) {
		const plugin = makePlugin(settings);
		const mc = Object.assign(new MetadataCache(), { getFileCache: () => metadata });
		plugin.app = {
			vault: { cachedRead: async () => '' },
			metadataCache: mc,
			workspace: { onLayoutReady: jest.fn() },
		} as never;
		// Stop at the UI boundary; this test exercises the real initial collector setup.
		plugin.addStatusBarItem = () => { throw new Error('UI boundary'); };
		await expect(plugin.onload()).rejects.toThrow('UI boundary');
		return plugin.vaultMetricsCollector;
	}

	test('initial collector prefers tags when enabled in saved settings', async () => {
		const collector = await initialCollector({ preferClassificationTagsOverFolders: true, sourceFolders: ['Reading'] },
			{ tags: [{ tag: '#thought' }] });
		const file = Object.assign(new TFile(), { path: 'Reading/Idea.md' });
		expect((await collector.collect(file))?.metrics).toMatchObject({ ownNotes: 1, sourceNotes: 0, conceptNotes: 0 });
	});

	test('initial collector receives a saved false before the layout-ready scan', async () => {
		const collector = await initialCollector({ countEmbeddedLinks: false }, { embeds: [{ link: 'image.png' }] });
		expect((await collector.collect(new TFile()))?.metrics.links).toBe(0);
		expect(DEFAULT_SETTINGS.countEmbeddedLinks).toBe(true);
	});
});
