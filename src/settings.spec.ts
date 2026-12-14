import type { SettingDefinitionItem } from 'obsidian';
import { setLocale } from './i18n';

import {
	DEFAULT_SETTINGS,
	FullStatisticsPluginSettingTab,
	parseFolderGroups,
	serializeFolderGroups,
	statusBarItems,
} from './settings';
import type { FullStatisticsPluginSettings, SettingsKey } from './settings';

describe("parseFolderGroups", () => {
	test("parses a single group with one path", () => {
		expect(parseFolderGroups("Projects = 01. Проекты")).toEqual([
			{ name: "Projects", paths: ["01. Проекты"] },
		]);
	});

	test("parses multiple groups", () => {
		const text = `Projects = 01. Проекты
Areas = 02. Сферы
Resources = 03. Ресурсы`;
		expect(parseFolderGroups(text)).toEqual([
			{ name: "Projects", paths: ["01. Проекты"] },
			{ name: "Areas", paths: ["02. Сферы"] },
			{ name: "Resources", paths: ["03. Ресурсы"] },
		]);
	});

	test("parses comma-separated paths within a group", () => {
		expect(parseFolderGroups("Notes = a, b, c")).toEqual([
			{ name: "Notes", paths: ["a", "b", "c"] },
		]);
	});

	test("trims whitespace and strips trailing slashes from paths", () => {
		expect(parseFolderGroups("  Spaces  =  foo/  ,  bar/baz/  ")).toEqual([
			{ name: "Spaces", paths: ["foo", "bar/baz"] },
		]);
	});

	test("skips empty lines and comments", () => {
		const text = `# this is a header
Projects = a

# another comment
Archive = b`;
		expect(parseFolderGroups(text)).toEqual([
			{ name: "Projects", paths: ["a"] },
			{ name: "Archive", paths: ["b"] },
		]);
	});

	test("ignores lines without =", () => {
		expect(parseFolderGroups("just a folder name\nProjects = a")).toEqual([
			{ name: "Projects", paths: ["a"] },
		]);
	});

	test("ignores groups with no name or no paths", () => {
		const text = `= some path
Empty =
Real = path`;
		expect(parseFolderGroups(text)).toEqual([
			{ name: "Real", paths: ["path"] },
		]);
	});

	test("preserves group order", () => {
		const text = `Z = z
A = a
M = m`;
		expect(parseFolderGroups(text).map(g => g.name)).toEqual(["Z", "A", "M"]);
	});
});

describe("serializeFolderGroups", () => {
	test("round-trips through parseFolderGroups", () => {
		const groups = [
			{ name: "Projects", paths: ["01. Проекты", "_Системные/Проекты"] },
			{ name: "Areas", paths: ["02. Сферы"] },
		];
		expect(parseFolderGroups(serializeFolderGroups(groups))).toEqual(groups);
	});

	test("empty groups serialize to empty string", () => {
		expect(serializeFolderGroups([])).toBe("");
	});
});

/** Every definition in the tree, parents before their children. */
function* walk(defs: AnyDef[]): Generator<AnyDef> {
	for (const def of defs) {
		yield def;
		const nested = (def as { items?: AnyDef[] }).items;
		if (nested) yield* walk(nested);
	}
}

type AnyDef = SettingDefinitionItem<SettingsKey>;
type ControlDef = Extract<AnyDef, { control: unknown }>;
type ListDef = Extract<AnyDef, { type: 'list' }>;

function isControl(def: AnyDef): def is ControlDef {
	return 'control' in def && !!def.control;
}

function resolve<T>(value: T | (() => T) | undefined, fallback: T): T {
	if (value === undefined) return fallback;
	return typeof value === 'function' ? (value as () => T)() : value;
}

function makeTab(overrides: Partial<FullStatisticsPluginSettings> = {}) {
	const settings: FullStatisticsPluginSettings = { ...DEFAULT_SETTINGS, ...overrides };
	const saveSettings = jest.fn(async () => undefined);
	const restartCollector = jest.fn();
	const plugin = { settings, saveSettings, restartCollector };
	type PluginArg = ConstructorParameters<typeof FullStatisticsPluginSettingTab>[1];
	const tab = new FullStatisticsPluginSettingTab({} as never, plugin as unknown as PluginArg);
	return { tab, settings, saveSettings, restartCollector };
}

function defs(overrides: Partial<FullStatisticsPluginSettings> = {}): AnyDef[] {
	return makeTab(overrides).tab.getSettingDefinitions();
}

type PageDef = Extract<AnyDef, { type: 'page' }>;

/** Lists carry their own name, so nothing here depends on row order. */
function lists(all: AnyDef[]): ListDef[] {
	return [...walk(all)].filter(d => 'type' in d && d.type === 'list') as ListDef[];
}

function listNamed(all: AnyDef[], heading: string): ListDef {
	const found = lists(all).find(d => d.heading === heading);
	expect(found).toBeDefined();
	return found as ListDef;
}

function page(all: AnyDef[], name: string): PageDef {
	return [...walk(all)].find(d => 'type' in d && d.type === 'page' && d.name === name) as PageDef;
}

function pages(all: AnyDef[]): PageDef[] {
	return [...walk(all)].filter(d => 'type' in d && d.type === 'page') as PageDef[];
}

/** Keys managed by a list editor rather than a bound control. */
const LIST_MANAGED_KEYS: SettingsKey[] = [
	"excludedFolders",
	"ratioExcludedFolders",
	"ratioExcludedTags",
	"ownTags",
	"ownFolders",
	"sourceTags",
	"sourceFolders",
	"conceptTags",
	"conceptFolders",
	"canonicalTags",
	"inboxFolders",
	"inboxReviewTags",
	"folderGroups",
	"tanglesExclude",
];

describe("getSettingDefinitions", () => {
	test("every bound key is a real setting", () => {
		for (const def of walk(defs())) {
			if (!isControl(def)) continue;
			expect(Object.keys(DEFAULT_SETTINGS)).toContain(def.control.key);
		}
	});

	test("every bound control declares the shipped default", () => {
		for (const def of walk(defs())) {
			if (!isControl(def)) continue;
			const control = def.control as { key: SettingsKey; defaultValue?: unknown };
			expect(control.defaultValue).toEqual(DEFAULT_SETTINGS[control.key]);
		}
	});

	test("every setting reaches the UI — bound to a control or owned by a list", () => {
		const bound = new Set<string>();
		for (const def of walk(defs())) {
			if (isControl(def)) bound.add(def.control.key);
		}
		const unreachable = (Object.keys(DEFAULT_SETTINGS) as SettingsKey[])
			.filter(key => !bound.has(key) && !LIST_MANAGED_KEYS.includes(key));
		expect(unreachable).toEqual([]);
	});

	test("no two controls bind the same key", () => {
		const keys = [...walk(defs())].filter(isControl).map(d => d.control.key);
		expect(keys).toEqual([...new Set(keys)]);
	});
});

describe("tab layout", () => {
	// The guard against sliding back into one long scroll: the first screen
	// is an index, so nothing below the leading general row may render as a
	// bare control or an editable list at the top level.
	test("the top level is an index, not a wall of settings", () => {
		const top = defs();

		expect(top.filter(d => 'type' in d && d.type === 'list')).toEqual([]);

		// Two leading controls — the language picker and the display mode —
		// then the status bar page, then nothing but groups.
		const [first, second, third, ...rest] = top;
		expect(isControl(first) && first.control.key).toBe('language');
		expect(isControl(second) && second.control.key).toBe('displayIndividualItems');
		expect((third as PageDef).type).toBe('page');
		expect(rest.every(d => 'type' in d && d.type === 'group')).toBe(true);
	});

	test("the leading section carries no heading", () => {
		const headings = defs()
			.filter(d => 'heading' in d)
			.map(d => (d as { heading?: string }).heading);
		expect(headings).toEqual(["What gets counted", "Side view", "Tools"]);
	});

	// The core packs consecutive plain rows into one card, so a row that only
	// carries a name and a description gets joined to whatever sits above it
	// rather than to the list it was meant to label. Names belong in the
	// list's own header instead.
	test("no bare label rows — every plain row does something", () => {
		const inert = [...walk(defs())]
			.filter(d => !('type' in d))
			.filter(d => !isControl(d) && !('render' in d && d.render) && !('action' in d && d.action))
			.map(d => (d as { name?: string }).name);
		expect(inert).toEqual([]);
	});

	test("every list is named by its own header", () => {
		const all = lists(defs());
		expect(all.length).toBeGreaterThan(0);
		// Excluded folders is the one page whose entire content is a single
		// list: its page title already names it, so a header would repeat it.
		const unnamed = all.filter(l => !l.heading);
		expect(unnamed).toHaveLength(1);
	});

	test("a list explains itself while it is empty", () => {
		const empty = defs({
			ownTags: [],
			inboxFolders: [],
			folderGroups: [],
		});
		expect(listNamed(empty, "Own tags").emptyState)
			.toBe("Tags marking your own thinking. Leading # is optional. Nothing yet — use “Add tag”.");
		expect(listNamed(empty, "Inbox folders").emptyState)
			.toBe("Folders treated as inbox (techdebt of unprocessed input). Nothing yet — use “Add folder”.");
		expect(listNamed(empty, "Folder groups (PARA)").emptyState)
			.toContain("No groups yet");
	});

	test("every page summarises itself on the entry", () => {
		const withoutSummary = pages(defs())
			.filter(p => p.displayValue === undefined)
			.map(p => p.name);
		expect(withoutSummary).toEqual([]);
	});

	test("status bar items cover the statistics the status bar renders", () => {
		const keys = statusBarItems().map(i => i.key);
		expect(keys).toEqual([
			'showNotes', 'showWords', 'showLinks', 'showTags', 'showQuality',
			'showOwn', 'showSource', 'showOwnPct', 'showSourcePct',
			'showConcepts', 'showOrphans', 'showTracePct',
		]);
		expect(page(defs(), "Status bar items").items).toHaveLength(keys.length);
	});
});

describe("visibility predicates", () => {
	// Cycling walks only the enabled statistics and skips the rest, so the
	// per-item toggles matter in both modes and the page stays reachable.
	test("status bar items stay reachable in cycling mode", () => {
		expect(resolve(page(defs({ displayIndividualItems: false }), "Status bar items").visible, true)).toBe(true);
		expect(resolve(page(defs({ displayIndividualItems: true }), "Status bar items").visible, true)).toBe(true);
	});

	test("tangles thresholds follow the selection mode", () => {
		const visibleNames = (mode: FullStatisticsPluginSettings['tanglesMode']) =>
			[...walk(defs({ tanglesMode: mode }))]
				.filter(d => 'name' in d && resolve(d.visible, true))
				.map(d => (d as { name: string }).name);

		expect(visibleNames('and')).toEqual(expect.arrayContaining(["Min incoming links", "Min outgoing links"]));
		expect(visibleNames('and')).not.toContain("Min in + out");

		expect(visibleNames('or')).toEqual(expect.arrayContaining(["Min incoming links", "Min outgoing links"]));
		expect(visibleNames('or')).not.toContain("Min in + out");

		expect(visibleNames('sum')).toContain("Min in + out");
		expect(visibleNames('sum')).not.toContain("Min incoming links");
	});
});

describe("control validation", () => {
	function validator(all: AnyDef[], name: string) {
		const def = [...walk(all)].find(d => 'name' in d && d.name === name) as ControlDef;
		return (def.control as { validate?: (v: number) => string | void }).validate!;
	}

	test("rare tag threshold demands a positive whole number", () => {
		const validate = validator(defs(), "Rare tag threshold");
		expect(validate(3)).toBeUndefined();
		expect(validate(1)).toBeUndefined();
		expect(validate(0)).toEqual(expect.any(String));
		expect(validate(-2)).toEqual(expect.any(String));
		expect(validate(2.5)).toEqual(expect.any(String));
	});

	test("tangles counts allow zero but not negatives or fractions", () => {
		const validate = validator(defs(), "Top N");
		expect(validate(0)).toBeUndefined();
		expect(validate(25)).toBeUndefined();
		expect(validate(-1)).toEqual(expect.any(String));
		expect(validate(1.5)).toEqual(expect.any(String));
	});
});

describe("language", () => {
	function heroRow(overrides: Partial<FullStatisticsPluginSettings>) {
		return [...walk(defs(overrides))]
			.find(d => isControl(d) && d.control.key === 'heroLabelsInEnglish');
	}

	// The row exists either way — hiding it is what `visible` is for — but it
	// says nothing to somebody already reading an English interface.
	test("the hero-labels escape hatch only shows in a translated UI", () => {
		expect(resolve(heroRow({ language: 'en' })?.visible, true)).toBe(false);
		expect(resolve(heroRow({ language: 'ru' })?.visible, true)).toBe(true);
		expect(resolve(heroRow({ language: 'auto' })?.visible, true)).toBe(true);
	});

	test("the picker offers English, Russian and auto", () => {
		const row = [...walk(defs())].find(d => isControl(d) && d.control.key === 'language');
		const control = (row as ControlDef).control as { options: Record<string, string> };
		expect(Object.keys(control.options)).toEqual(['en', 'ru', 'auto']);
	});
});

describe("page summaries", () => {
	test("a section that renders nothing is flagged", () => {
		const enabledButEmpty = defs({ showFolderBreakdown: true, folderGroups: [] });
		expect(resolve(page(enabledButEmpty, "Folder breakdown").status, null)).toBe('warning');

		const configured = defs({ showFolderBreakdown: true, folderGroups: [{ name: "P", paths: ["a"] }] });
		expect(resolve(page(configured, "Folder breakdown").status, null)).toBeNull();

		const off = defs({ showFolderBreakdown: false, folderGroups: [] });
		expect(resolve(page(off, "Folder breakdown").status, null)).toBeNull();
	});

	test("inbox needs either a folder or a review tag", () => {
		const neither = defs({ showInbox: true, inboxFolders: [], inboxReviewTags: [] });
		expect(resolve(page(neither, "Inbox health").status, null)).toBe('warning');

		const tagsOnly = defs({ showInbox: true, inboxFolders: [], inboxReviewTags: ["inbox/review"] });
		expect(resolve(page(tagsOnly, "Inbox health").status, null)).toBeNull();
	});

	test("taxonomy drift without a canonical set is noise", () => {
		const empty = defs({ showTaxonomyDrift: true, canonicalTags: [] });
		expect(resolve(page(empty, "Taxonomy drift").status, null)).toBe('warning');
	});

	test("display values summarise the page", () => {
		const all = defs({ showInbox: true, inboxFolders: ["00. Inbox", "Clippings"] });
		expect(resolve(page(all, "Inbox health").displayValue, "")).toBe("2 folders");
		expect(resolve(page(defs({ showInbox: false }), "Inbox health").displayValue, "")).toBe("Off");
	});

	test("toggle pages count what is enabled", () => {
		// showConcepts is the one status bar item off by default.
		expect(resolve(page(defs(), "Status bar items").displayValue, "")).toBe("11 of 12");
		expect(resolve(page(defs({ showWords: false, showTags: false }), "Status bar items").displayValue, ""))
			.toBe("9 of 12");
		expect(resolve(page(defs(), "Metrics").displayValue, "")).toBe("5 of 5");
		expect(resolve(page(defs({ metricsShowTags: false }), "Metrics").displayValue, "")).toBe("4 of 5");
	});

	test("an empty status bar is flagged", () => {
		const allOff = Object.fromEntries(statusBarItems().map(i => [i.key, false]));
		expect(resolve(page(defs(allOff), "Status bar items").status, null)).toBe('warning');
		expect(resolve(page(defs({ showNotes: false }), "Status bar items").status, null)).toBeNull();
	});

	test("classification counts both sides and flags an empty one", () => {
		expect(resolve(page(defs(), "Note classification").displayValue, "")).toBe("3 own / 6 source");
		expect(resolve(page(defs(), "Note classification").status, null)).toBeNull();
		expect(resolve(page(defs({ ownTags: [] }), "Note classification").status, null)).toBe('warning');
		expect(resolve(page(defs({ sourceTags: [] }), "Note classification").status, null)).toBe('warning');
	});

	test("classification counts folders alongside tags", () => {
		const withFolders = defs({ ownFolders: ["01. Journal"], sourceFolders: ["02. Reading", "03. Clippings"] });
		expect(resolve(page(withFolders, "Note classification").displayValue, "")).toBe("4 own / 8 source");
	});

	test.each([false, true])('a side classified only by folder is not flagged (prefer tags: %s)', preferTags => {
		const foldersOnly = defs({
			preferClassificationTagsOverFolders: preferTags, conceptTags: [],
			ownTags: [], ownFolders: ["01. Journal"],
			sourceTags: [], sourceFolders: ["02. Reading"],
		});
		expect(resolve(page(foldersOnly, "Note classification").status, null)).toBeNull();
		expect(resolve(page(foldersOnly, "Note classification").displayValue, "")).toBe("1 own / 1 source");
	});

	test("a side with neither a tag nor a folder is still flagged", () => {
		const noOwn = defs({ ownTags: [], ownFolders: [], sourceFolders: ["02. Reading"] });
		expect(resolve(page(noOwn, "Note classification").status, null)).toBe('warning');
	});

	test("excluded folders and sections summarise their state", () => {
		expect(resolve(page(defs(), "Excluded folders").displayValue, "")).toBe("No folders");
		expect(resolve(page(defs({ excludedFolders: ["Templates"] }), "Excluded folders").displayValue, ""))
			.toBe("1 folder");

		expect(resolve(page(defs(), "Sources with trace").displayValue, "")).toBe("Off");
		expect(resolve(page(defs({ showSourcesTrace: true }), "Sources with trace").displayValue, ""))
			.toBe("On + top 5");
		expect(resolve(page(defs({ showSourcesTrace: true, showDanglingList: false }), "Sources with trace").displayValue, ""))
			.toBe("On");

		expect(resolve(page(defs(), "History").displayValue, "")).toBe("Off");
		expect(resolve(page(defs({ showHistory: true }), "History").displayValue, "")).toBe("On");
	});

	test("tangles summarises the active mode", () => {
		expect(resolve(page(defs({ tanglesMode: 'and', tanglesMinIn: 4, tanglesMinOut: 7 }), "Tangles").displayValue, ""))
			.toBe("AND ≥ 4/7");
		expect(resolve(page(defs({ tanglesMode: 'sum', tanglesMinTotal: 12 }), "Tangles").displayValue, ""))
			.toBe("SUM ≥ 12");
	});
});

describe("list mutation", () => {
	test("delete removes the entry at that index and persists", async () => {
		const { tab, settings, saveSettings, restartCollector } = makeTab({
			ownTags: ["a", "b", "c"],
		});
		listNamed(tab.getSettingDefinitions(), "Own tags").onDelete!(1);
		await Promise.resolve();

		expect(settings.ownTags).toEqual(["a", "c"]);
		expect(saveSettings).toHaveBeenCalled();
		expect(restartCollector).toHaveBeenCalled();
	});

	test("reorder moves the entry to the new index", async () => {
		const { tab, settings } = makeTab({ ownTags: ["a", "b", "c"] });
		listNamed(tab.getSettingDefinitions(), "Own tags").onReorder!(0, 2);
		await Promise.resolve();

		expect(settings.ownTags).toEqual(["b", "c", "a"]);
	});

	test("reorder is a move, not a swap", async () => {
		const { tab, settings } = makeTab({ ownTags: ["a", "b", "c", "d"] });
		listNamed(tab.getSettingDefinitions(), "Own tags").onReorder!(3, 1);
		await Promise.resolve();

		expect(settings.ownTags).toEqual(["a", "d", "b", "c"]);
	});

	test("free-text lists append a blank row to type into", async () => {
		const { tab, settings } = makeTab({ ownTags: ["a"] });
		listNamed(tab.getSettingDefinitions(), "Own tags").addItem!.action(null as never);
		await Promise.resolve();

		expect(settings.ownTags).toEqual(["a", ""]);
	});

	test("lists that do not feed the collector do not trigger a rescan", async () => {
		const { tab, settings, restartCollector } = makeTab({ canonicalTags: ["x", "y"] });
		listNamed(tab.getSettingDefinitions(), "Canonical tags").onDelete!(0);
		await Promise.resolve();

		expect(settings.canonicalTags).toEqual(["y"]);
		expect(restartCollector).not.toHaveBeenCalled();
	});

	test('ratio exclusions start empty and clearing them persists without a rescan', async () => {
		expect(DEFAULT_SETTINGS.ratioExcludedFolders).toEqual([]);
		expect(DEFAULT_SETTINGS.ratioExcludedTags).toEqual([]);
		const { tab, settings, saveSettings, restartCollector } = makeTab({ ratioExcludedFolders: ['Journal'], ratioExcludedTags: ['archive'] });
		const items = tab.getSettingDefinitions();
		listNamed(items, 'Folders excluded from this card').onDelete!(0);
		listNamed(items, 'Tags excluded from this card').onDelete!(0);
		await Promise.resolve();
		expect(settings.ratioExcludedFolders).toEqual([]);
		expect(settings.ratioExcludedTags).toEqual([]);
		expect(saveSettings).toHaveBeenCalledTimes(2);
		expect(restartCollector).not.toHaveBeenCalled();
	});

	test("folder groups delete by index", async () => {
		const { tab, settings } = makeTab({
			folderGroups: [
				{ name: "P", paths: ["a"] },
				{ name: "A", paths: ["b"] },
			],
		});
		listNamed(tab.getSettingDefinitions(), "Folder groups (PARA)").onDelete!(0);
		await Promise.resolve();

		expect(settings.folderGroups).toEqual([{ name: "A", paths: ["b"] }]);
	});
});

describe("setControlValue", () => {
	test("writes through the plugin so history is not dropped", async () => {
		const { tab, settings, saveSettings } = makeTab();
		await tab.setControlValue('showHistory', true);

		expect(settings.showHistory).toBe(true);
		expect(saveSettings).toHaveBeenCalledTimes(1);
	});

	test("collector-backed keys rescan, presentation-only keys do not", async () => {
		const collector = makeTab();
		await collector.tab.setControlValue('excludedFolders', ["Templates"]);
		expect(collector.restartCollector).toHaveBeenCalled();

		const presentation = makeTab();
		await presentation.tab.setControlValue('showHistory', true);
		expect(presentation.restartCollector).not.toHaveBeenCalled();
	});

	test("reads back what it wrote", async () => {
		const { tab } = makeTab();
		await tab.setControlValue('rareTagThreshold', 7);
		expect(tab.getControlValue('rareTagThreshold')).toBe(7);
	});
});

describe('Classification tag precedence', () => {
	afterEach(() => setLocale('en'));

	test.each([
		['en', 'Note classification', 'Prefer classification tags over folders', /classification tag/i],
		['ru', 'Классификация заметок', 'Отдавать приоритет тегам классификации перед папками', /тег классификации/i],
	] as const)('offers a disabled-by-default toggle in %s', (locale, title, name, description) => {
		setLocale(locale);
		const items = page(defs({ ownFolders: ['Courses'], sourceFolders: ['Reading'], conceptFolders: ['Ideas'] }), title).items;
		const key = 'preferClassificationTagsOverFolders';
		expect(items?.find(d => isControl(d) && d.control.key === key)).toMatchObject({
			name, desc: expect.stringMatching(description), control: { type: 'toggle', key, defaultValue: false },
		});
		expect(DEFAULT_SETTINGS[key]).toBe(false);
	});
});

describe('Count embedded links', () => {
	test('is an enabled-by-default toggle in What gets counted', () => {
		expect(DEFAULT_SETTINGS.countEmbeddedLinks).toBe(true);
		const group = defs().find(d => 'heading' in d && d.heading === 'What gets counted');
		expect(group).toBeDefined();
		const toggle = [...walk([group!])].find(d => isControl(d) && d.control.key === 'countEmbeddedLinks');
		expect(toggle).toMatchObject({
			name: 'Count embedded links',
			control: { type: 'toggle', key: 'countEmbeddedLinks', defaultValue: true },
		});
	});

	test.each([false, true])('saves %s and restarts the collector', async value => {
		const { tab, settings, saveSettings, restartCollector } = makeTab();
		await tab.setControlValue('countEmbeddedLinks', value);
		expect(settings.countEmbeddedLinks).toBe(value);
		expect(tab.getControlValue('countEmbeddedLinks')).toBe(value);
		expect(saveSettings).toHaveBeenCalledTimes(1);
		expect(restartCollector).toHaveBeenCalledTimes(1);
		expect(saveSettings.mock.invocationCallOrder[0]).toBeLessThan(restartCollector.mock.invocationCallOrder[0]);
	});
});
