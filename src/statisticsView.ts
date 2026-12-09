import { ItemView, Notice, WorkspaceLeaf, debounce, setIcon } from 'obsidian';
import { FullVaultMetrics } from './metrics';
import { FullVaultMetricsCollector, GroupAggregate } from './collect';
import { HistoryStore } from './historyStore';
import { t } from './i18n';
import { en } from './i18n/locales/en';
import { compactFormat, fractionFormat, numberFormat, percentString } from './i18n/format';
import { FullStatisticsPluginSettings } from './settings';
import { findRareTags, findUnknownTags, normalizeCanonical, TagFinding } from './taxonomy';
import { InboxBucket } from './inbox';
import { InboxReportLabels, renderInboxNotesMarkdown } from './inboxReport';

const TAXONOMY_TAG_LIMIT = 10;
const TRACE_LIST_LIMIT = 5;

function basenameOf(path: string): string {
	const slash = path.lastIndexOf('/');
	const name = slash === -1 ? path : path.slice(slash + 1);
	return name.endsWith('.md') ? name.slice(0, -3) : name;
}

// Words / QoV share a uniform 3-decimal form so the hero numbers read
// at similar precision. Words switches to compact notation past 10K to
// stay readable on million-word vaults ("12.35K" / "1.23M"); the exact
// value is offered via tooltip.
//
// `locale` is what the "keep hero labels in English" setting passes: the
// Russian compact form is «12,35 тыс.», which is both wider and differently
// punctuated, and a narrow sidebar may not have room for it.
function formatCompactNumber(n: number, locale?: string): string {
	if (Math.abs(n) < 10_000) return fractionFormat(locale).format(n);
	return compactFormat(locale).format(n);
}

/** Locale to format hero numbers in — English on request, otherwise the active one. */
const HERO_LATIN_LOCALE = 'en-US';

export const VAULT_STATISTICS_VIEW_TYPE = 'vault-full-statistics-view';

export class VaultStatisticsView extends ItemView {

	private readonly vaultMetrics: FullVaultMetrics;
	private readonly collector: FullVaultMetricsCollector;
	private readonly historyStore: HistoryStore;
	private readonly getSettings: () => FullStatisticsPluginSettings;

	constructor(
		leaf: WorkspaceLeaf,
		vaultMetrics: FullVaultMetrics,
		collector: FullVaultMetricsCollector,
		historyStore: HistoryStore,
		getSettings: () => FullStatisticsPluginSettings,
	) {
		super(leaf);
		this.vaultMetrics = vaultMetrics;
		this.collector = collector;
		this.historyStore = historyStore;
		this.getSettings = getSettings;
	}

	getViewType(): string {
		return VAULT_STATISTICS_VIEW_TYPE;
	}

	getDisplayText(): string {
		return t().view.title;
	}

	getIcon(): string {
		return 'bar-chart';
	}

	async onOpen(): Promise<void> {
		this.registerEvent(this.vaultMetrics.on('updated', this.onUpdated));
		this.render();
	}

	async onClose(): Promise<void> {
		// nothing to clean up — registerEvent handles unbind on view close.
	}

	// First updated event after onOpen renders immediately so the sidebar
	// is never empty for the duration of the debounce window. Subsequent
	// updates go through the debounced path to coalesce mass-scan churn.
	private firstUpdateRendered = false;
	private onUpdated = () => {
		if (!this.firstUpdateRendered) {
			this.firstUpdateRendered = true;
			this.render();
			return;
		}
		this.renderSoon();
	};

	// Mild debounce so a flurry of metric updates during the initial
	// vault scan does not trigger one re-render per file event.
	private renderSoon = debounce(() => this.render(), 500, false);

	private render(): void {
		// Orphan and sources-with-trace counts are now refreshed at the end
		// of every backlog batch (see FullVaultMetricsCollector.processBacklog),
		// so vaultMetrics.orphanNotes / sourcesWithTrace are already current
		// by the time the 500 ms render debounce fires.
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass('vfs-view');

		this.renderHero(contentEl);
		this.renderRatio(contentEl);
		this.renderSecondaryGrid(contentEl);
		this.renderSourcesTrace(contentEl);
		this.renderInbox(contentEl);
		this.renderFolders(contentEl);
		this.renderTaxonomy(contentEl);
		this.renderHistory(contentEl);
	}

	private renderInbox(parent: HTMLElement): void {
		const settings = this.getSettings();
		if (!settings.showInbox) return;

		const section = parent.createDiv({ cls: 'vfs-section vfs-inbox' });

		const header = section.createDiv({ cls: 'vfs-section-header' });
		header.createEl('h4', { text: t().view.inbox.title, cls: 'vfs-section-title' });
		const copyBtn = header.createEl('button', {
			cls: 'clickable-icon vfs-section-copy',
			attr: {
				'aria-label': t().view.inbox.copy,
				title: t().view.inbox.copy,
			},
		});
		setIcon(copyBtn, 'copy');
		copyBtn.addEventListener('click', (evt) => {
			evt.preventDefault();
			evt.stopPropagation();
			void this.handleCopyInbox();
		});

		const labels = this.inboxLabels(settings);
		if (!labels.hasFolders && !labels.hasTags) {
			section.createDiv({
				cls: 'vfs-empty',
				text: t().view.inbox.notConfigured,
			});
			return;
		}

		const { inFolder, outsideWithTag } = this.collector.computeInboxHealth(new Date());

		if (labels.hasFolders) {
			this.appendInboxRow(section, labels.inFolderLabel, inFolder);
		}
		if (labels.hasTags) {
			this.appendInboxRow(section, labels.outsideWithTagLabel, outsideWithTag);
		}
	}

	private inboxLabels(settings: FullStatisticsPluginSettings): InboxReportLabels {
		const hasFolders = settings.inboxFolders.length > 0;
		const hasTags = settings.inboxReviewTags.length > 0;
		const inFolderLabel = settings.inboxFolders.length === 1
			? settings.inboxFolders[0]
			: t().view.inbox.folders(settings.inboxFolders.length);
		const outsideWithTagLabel = settings.inboxReviewTags.length === 1
			? t().view.inbox.tag(settings.inboxReviewTags[0])
			: t().view.inbox.tags(settings.inboxReviewTags.length);
		return { inFolderLabel, outsideWithTagLabel, hasFolders, hasTags };
	}

	private async handleCopyInbox(): Promise<void> {
		const settings = this.getSettings();
		if (!settings.showInbox) return;
		const labels = this.inboxLabels(settings);
		if (!labels.hasFolders && !labels.hasTags) {
			new Notice(t().view.inbox.nothingToCopy);
			return;
		}
		const now = new Date();
		const notes = this.collector.computeInboxHealthNotes(now);
		const md = renderInboxNotesMarkdown(notes, labels, now);
		try {
			await navigator.clipboard.writeText(md);
			new Notice(t().view.inbox.copied);
		} catch {
			new Notice(t().view.inbox.copyFailed);
		}
	}

	private appendInboxRow(parent: HTMLElement, label: string, bucket: InboxBucket): void {
		const row = parent.createDiv({ cls: 'vfs-inbox-row' });

		const head = row.createDiv({ cls: 'vfs-inbox-head' });
		head.createSpan({ cls: 'vfs-inbox-label', text: label });
		head.createSpan({ cls: 'vfs-inbox-total', text: String(bucket.total) });
		if (bucket.old > 0) {
			head.createSpan({
				cls: 'vfs-inbox-old',
				text: t().view.inbox.over30d(bucket.old),
				attr: { title: t().view.inbox.over30dTooltip },
			});
		}

		if (bucket.total === 0) {
			row.createDiv({ cls: 'vfs-empty', text: t().view.inbox.empty });
			return;
		}

		const bar = row.createDiv({ cls: 'vfs-inbox-bar' });
		this.appendInboxSegment(bar, 'fresh', bucket.fresh);
		this.appendInboxSegment(bar, 'recent', bucket.recent);
		this.appendInboxSegment(bar, 'stale', bucket.stale);
		this.appendInboxSegment(bar, 'old', bucket.old);

		const legend = row.createDiv({ cls: 'vfs-inbox-legend' });
		const age = t().view.inbox;
		this.appendInboxLegend(legend, 'fresh', age.ageFresh, bucket.fresh);
		this.appendInboxLegend(legend, 'recent', age.ageRecent, bucket.recent);
		this.appendInboxLegend(legend, 'stale', age.ageStale, bucket.stale);
		this.appendInboxLegend(legend, 'old', age.ageOld, bucket.old);
	}

	private appendInboxSegment(bar: HTMLElement, kind: string, value: number): void {
		if (value <= 0) return;
		const seg = bar.createDiv({ cls: `vfs-inbox-seg vfs-inbox-seg-${kind}` });
		seg.style.setProperty('--vfs-grow', String(value));
	}

	private appendInboxLegend(parent: HTMLElement, kind: string, label: string, count: number): void {
		const item = parent.createSpan({ cls: `vfs-inbox-leg vfs-inbox-leg-${kind}` });
		item.createSpan({ cls: `vfs-inbox-swatch vfs-inbox-swatch-${kind}` });
		item.createSpan({ cls: 'vfs-inbox-leg-text', text: `${label} ${count}` });
	}

	private renderSourcesTrace(parent: HTMLElement): void {
		const settings = this.getSettings();
		if (!settings.showSourcesTrace) return;

		const total = this.vaultMetrics.sourceNotes;
		const section = parent.createDiv({ cls: 'vfs-section vfs-trace' });
		section.createEl('h4', { text: t().view.trace.title, cls: 'vfs-section-title' });

		if (total === 0) {
			section.createDiv({
				cls: 'vfs-empty',
				text: t().view.trace.empty,
			});
			return;
		}

		// withTrace is kept fresh by the batch-tail refresh; we still need
		// the `dangling` list (paths) for the UI, which only this call
		// provides. PR 3 will memoize this so re-renders are cheap.
		const { withTrace, dangling } = this.collector.computeSourcesTrace();
		const danglingCount = total - withTrace;

		const bar = section.createDiv({ cls: 'vfs-trace-bar' });
		this.appendTraceSegment(bar, 'vfs-trace-bar-good', withTrace);
		this.appendTraceSegment(bar, 'vfs-trace-bar-bad', danglingCount);

		const legend = section.createDiv({ cls: 'vfs-trace-legend' });
		this.appendTraceLegend(legend, 'good', withTrace, total > 0 ? withTrace / total : 0, t().view.trace.traced);
		this.appendTraceLegend(legend, 'bad', danglingCount, total > 0 ? danglingCount / total : 0, t().view.trace.dangling);

		if (settings.showDanglingList && dangling.length > 0) {
			const list = section.createDiv({ cls: 'vfs-trace-list' });
			const visible = dangling.slice(0, TRACE_LIST_LIMIT);
			for (const path of visible) {
				this.appendDanglingLink(list, path);
			}
			const overflow = dangling.length - visible.length;
			if (overflow > 0) {
				list.createSpan({ cls: 'vfs-trace-more', text: t().view.more(overflow) });
			}
		}
	}

	private appendDanglingLink(parent: HTMLElement, path: string): void {
		// Use `internal-link` so Obsidian's hover preview hooks fire and the
		// link gets the same affordance as other note links throughout the
		// app. data-href + href both point at the resolved path; the click
		// handler defers to openLinkText so cmd/middle-click opens in a new
		// tab without us re-implementing tab logic.
		const link = parent.createEl('a', {
			cls: 'vfs-trace-pill internal-link',
			text: basenameOf(path),
			attr: {
				'data-href': path,
				href: path,
				title: path,
			},
		});
		link.addEventListener('click', (evt) => {
			evt.preventDefault();
			const newLeaf = evt.metaKey || evt.ctrlKey || evt.button === 1;
			void this.app.workspace.openLinkText(path, '', newLeaf);
		});
		link.addEventListener('auxclick', (evt) => {
			if (evt.button !== 1) return;
			evt.preventDefault();
			void this.app.workspace.openLinkText(path, '', true);
		});
	}

	private appendTraceSegment(bar: HTMLElement, cls: string, value: number): void {
		if (value <= 0) return;
		const seg = bar.createDiv({ cls });
		seg.style.setProperty('--vfs-grow', String(value));
	}

	private appendTraceLegend(parent: HTMLElement, kind: 'good' | 'bad', count: number, share: number, label: string): void {
		const item = parent.createSpan({ cls: `vfs-trace-leg vfs-trace-leg-${kind}` });
		item.createSpan({ cls: `vfs-trace-swatch vfs-trace-swatch-${kind}` });
		item.createSpan({ cls: 'vfs-trace-leg-text', text: `${percentString(share)} ${label} · ${count}` });
	}

	private renderTaxonomy(parent: HTMLElement): void {
		const settings = this.getSettings();
		if (!settings.showTaxonomyDrift) return;

		const occurrences = this.collector.getTagOccurrences();
		if (Object.keys(occurrences).length === 0) return;

		const canonical = normalizeCanonical(settings.canonicalTags);
		const rare = findRareTags(occurrences, settings.rareTagThreshold);
		const unknown = findUnknownTags(occurrences, canonical);

		const section = parent.createDiv({ cls: 'vfs-section vfs-taxonomy' });
		section.createEl('h4', { text: t().view.taxonomy.title, cls: 'vfs-section-title' });

		this.appendTaxonomyGroup(
			section,
			t().view.taxonomy.rare(settings.rareTagThreshold),
			rare,
			t().view.taxonomy.rareTooltip,
			t().view.taxonomy.rareEmpty,
		);

		this.appendTaxonomyGroup(
			section,
			t().view.taxonomy.unknown,
			unknown,
			t().view.taxonomy.unknownTooltip,
			canonical.size === 0
				? t().view.taxonomy.unknownEmptyNoCanonical
				: t().view.taxonomy.unknownEmpty,
		);
	}

	private appendTaxonomyGroup(
		parent: HTMLElement,
		label: string,
		findings: TagFinding[],
		tooltip: string,
		emptyText: string,
	): void {
		const group = parent.createDiv({ cls: 'vfs-tax-group' });
		const header = group.createDiv({ cls: 'vfs-tax-head' });
		header.setAttribute('title', tooltip);
		header.createSpan({ cls: 'vfs-tax-label', text: label });
		header.createSpan({ cls: 'vfs-tax-count', text: String(findings.length) });

		if (findings.length === 0) {
			group.createDiv({ cls: 'vfs-empty', text: emptyText });
			return;
		}

		const list = group.createDiv({ cls: 'vfs-tax-list' });
		const visible = findings.slice(0, TAXONOMY_TAG_LIMIT);
		for (const f of visible) {
			const pill = list.createSpan({ cls: 'vfs-tax-pill' });
			pill.createSpan({ cls: 'vfs-tax-tag', text: `#${f.tag}` });
			pill.createSpan({ cls: 'vfs-tax-num', text: String(f.count) });
		}
		const overflow = findings.length - visible.length;
		if (overflow > 0) {
			list.createSpan({ cls: 'vfs-tax-more', text: t().view.more(overflow) });
		}
	}

	private renderFolders(parent: HTMLElement): void {
		const settings = this.getSettings();
		if (!settings.showFolderBreakdown) return;
		const groups = settings.folderGroups;
		if (!groups || groups.length === 0) return;

		const aggregates = this.collector.aggregateByGroups(groups);
		const maxNotes = aggregates.reduce((acc, a) => Math.max(acc, a.notes), 0);
		if (maxNotes === 0) return;

		const section = parent.createDiv({ cls: 'vfs-section vfs-folders' });
		section.createEl('h4', { text: t().view.folders.title, cls: 'vfs-section-title' });

		const list = section.createDiv({ cls: 'vfs-folder-list' });
		for (const a of aggregates) {
			this.appendFolder(list, a);
		}
	}

	private appendFolder(parent: HTMLElement, a: GroupAggregate): void {
		// display: contents on .vfs-folder lets each row's children
		// participate directly in the parent grid — single visual line per
		// group with aligned columns across all rows.
		const row = parent.createDiv({ cls: 'vfs-folder' });
		row.createSpan({ cls: 'vfs-folder-name', text: a.name });
		row.createSpan({
			cls: 'vfs-folder-count',
			text:numberFormat().format(a.notes),
		});

		const bar = row.createDiv({ cls: 'vfs-folder-bar' });
		const classified = a.ownNotes + a.sourceNotes;
		if (classified > 0) {
			const ownSeg = bar.createDiv({ cls: 'vfs-folder-bar-own' });
			ownSeg.style.setProperty('--vfs-grow', String(a.ownNotes));
			const srcSeg = bar.createDiv({ cls: 'vfs-folder-bar-source' });
			srcSeg.style.setProperty('--vfs-grow', String(a.sourceNotes));
			const remainder = a.notes - classified;
			if (remainder > 0) {
				const restSeg = bar.createDiv({ cls: 'vfs-folder-bar-rest' });
				restSeg.style.setProperty('--vfs-grow', String(remainder));
			}
			row.createSpan({
				cls: 'vfs-folder-pct',
				text: percentString(a.ownNotes / classified),
				title: t().view.folders.ownSourceTooltip(a.ownNotes, a.sourceNotes),
			});
		} else {
			// Nothing classified — show just the unclassified bar so the
			// row keeps the same visual weight as classified groups.
			bar.createDiv({ cls: 'vfs-folder-bar-rest vfs-folder-bar-rest-full' });
			row.createSpan({ cls: 'vfs-folder-pct vfs-folder-pct-empty', text: '—' });
		}
	}

	private renderHero(parent: HTMLElement): void {
		const hero = parent.createDiv({ cls: 'vfs-hero' });
		// Labels and the number format can be held back to English for width;
		// tooltips never are — they have room and explain things.
		const latin = this.getSettings().heroLabelsInEnglish;
		const labels = latin ? en.view.hero : t().view.hero;
		const numberLocale = latin ? HERO_LATIN_LOCALE : undefined;

		this.appendHeroStat(hero, numberFormat(numberLocale).format(this.vaultMetrics.notes), labels.notes);
		this.appendHeroStat(
			hero,
			formatCompactNumber(this.vaultMetrics.words, numberLocale),
			labels.words,
			t().view.hero.wordsTooltip(numberFormat().format(this.vaultMetrics.words)),
		);
		this.appendHeroStat(
			hero,
			this.vaultMetrics.quality.toFixed(3),
			labels.QoV,
			t().view.hero.qovTooltip,
		);
	}

	private appendHeroStat(parent: HTMLElement, value: string, label: string, tooltip?: string): void {
		const stat = parent.createDiv({ cls: 'vfs-hero-stat' });
		if (tooltip) stat.setAttribute('title', tooltip);
		stat.createDiv({ cls: 'vfs-hero-value', text: value });
		stat.createDiv({ cls: 'vfs-hero-label', text: label });
	}

	private renderRatio(parent: HTMLElement): void {
		const { ratioExcludedFolders, ratioExcludedTags } = this.getSettings();
		const { own, source, concept, excluded } = this.collector.computeRatioCard(ratioExcludedFolders, ratioExcludedTags);
		const labels = t().view.ratio;
		const total = own + source + concept;

		const section = parent.createDiv({ cls: 'vfs-section vfs-ratio' });
		section.createEl('h4', { text: labels.title, cls: 'vfs-section-title' });
		if (excluded.length) section.createDiv({ cls: 'vfs-ratio-caption', text: labels.excluded(excluded.join(', ')) });

		if (total === 0) {
			section.createDiv({
				cls: 'vfs-empty',
				text: excluded.length ? labels.filteredEmpty : labels.empty,
			});
			return;
		}

		const bar = section.createDiv({ cls: 'vfs-ratio-bar' });
		this.appendRatioSegment(bar, 'vfs-ratio-own', own);
		this.appendRatioSegment(bar, 'vfs-ratio-source', source);
		this.appendRatioSegment(bar, 'vfs-ratio-concept', concept);

		const legend = section.createDiv({ cls: 'vfs-ratio-legend' });
		const classified = own + source;
		if (classified > 0) {
			this.appendLegend(legend, 'own', labels.own, own, own / classified);
			this.appendLegend(legend, 'source', labels.source, source, source / classified);
			section.createDiv({ cls: 'vfs-ratio-caption', text: labels.denominator });
		}
		if (concept > 0) this.appendLegend(legend, 'concept', labels.concept, concept);
	}

	private appendRatioSegment(bar: HTMLElement, cls: string, value: number): void {
		if (value <= 0) return;
		const seg = bar.createDiv({ cls });
		seg.style.setProperty('--vfs-grow', String(value));
	}

	/**
	 * `kind` drives the CSS classes only — `.vfs-ratio-swatch-own` and friends
	 * carry the colours, so it has to stay English. `label` is what the user
	 * reads. Same split the inbox and trace legends already use.
	 */
	private appendLegend(
		parent: HTMLElement,
		kind: 'own' | 'source' | 'concept',
		label: string,
		count: number,
		share?: number,
	): void {
		const item = parent.createSpan({ cls: `vfs-ratio-leg vfs-ratio-leg-${kind}` });
		item.createSpan({ cls: `vfs-ratio-swatch vfs-ratio-swatch-${kind}` });
		const text = share !== undefined ? `${percentString(share)} ${label} · ${count}` : `${count} ${label}`;
		item.createSpan({ cls: 'vfs-ratio-leg-text', text });
	}

	private renderSecondaryGrid(parent: HTMLElement): void {
		const s = this.getSettings();
		const m = this.vaultMetrics;
		if (!s.metricsShowLinks && !s.metricsShowTags && !s.metricsShowConcepts
			&& !s.metricsShowOrphans && !s.metricsShowAvgWords) return;

		const section = parent.createDiv({ cls: 'vfs-section vfs-grid-section' });
		section.createEl('h4', { text: t().view.metrics.title, cls: 'vfs-section-title' });
		const grid = section.createDiv({ cls: 'vfs-grid' });

		const labels = t().view.metrics;
		if (s.metricsShowLinks) this.appendStat(grid,numberFormat().format(m.links), labels.links);
		if (s.metricsShowTags) this.appendStat(grid,numberFormat().format(m.tags), labels.tags);
		if (s.metricsShowConcepts) this.appendStat(grid,numberFormat().format(m.conceptNotes), labels.concepts);
		if (s.metricsShowOrphans) this.appendStat(
			grid,
			numberFormat().format(m.orphanNotes),
			labels.orphans,
			labels.orphansTooltip,
		);
		if (s.metricsShowAvgWords) {
			if (m.notes > 0) {
				const exact = m.words / m.notes;
				this.appendStat(
					grid,
					numberFormat().format(Math.round(exact)),
					labels.avgWords,
					labels.avgWordsTooltip(exact.toFixed(1)),
				);
			} else {
				this.appendStat(grid, '—', labels.avgWords);
			}
		}
	}

	private appendStat(parent: HTMLElement, value: string, label: string, tooltip?: string): void {
		const stat = parent.createDiv({ cls: 'vfs-stat' });
		if (tooltip) stat.setAttribute('title', tooltip);
		stat.createDiv({ cls: 'vfs-stat-value', text: value });
		stat.createDiv({ cls: 'vfs-stat-label', text: label });
	}

	private renderHistory(parent: HTMLElement): void {
		if (!this.getSettings().showHistory) return;

		const section = parent.createDiv({ cls: 'vfs-section vfs-history' });
		const snapshots = this.historyStore.recent(30);

		if (snapshots.length < 2) {
			section.createEl('h4', { text: t().view.history.title, cls: 'vfs-section-title' });
			section.createDiv({
				cls: 'vfs-empty',
				text: snapshots.length === 0
					? t().view.history.emptyNone
					: t().view.history.emptyOne,
			});
			return;
		}

		section.createEl('h4', {
			text: t().view.history.lastDays(snapshots.length),
			cls: 'vfs-section-title',
		});

		const grid = section.createDiv({ cls: 'vfs-spark-grid' });
		const spark = t().view.history;
		this.appendSparkRow(grid, spark.notes, snapshots.map(s => s.notes), 'vfs-bars-notes');
		this.appendSparkRow(grid, spark.own, snapshots.map(s => s.ownNotes), 'vfs-bars-own');
		this.appendSparkRow(grid, spark.source, snapshots.map(s => s.sourceNotes), 'vfs-bars-source');
		this.appendSparkRow(grid, spark.links, snapshots.map(s => s.links), 'vfs-bars-neutral');
		this.appendSparkRow(grid, spark.tags, snapshots.map(s => s.tags), 'vfs-bars-neutral');
		this.appendSparkRow(grid, spark.orphans, snapshots.map(s => s.orphanNotes ?? 0), 'vfs-bars-warn');
		this.appendSparkRow(grid, spark.traced, snapshots.map(s => s.sourcesWithTrace ?? 0), 'vfs-bars-source');

		const first = snapshots[0];
		const last = snapshots[snapshots.length - 1];
		const delta = last.notes - first.notes;
		const deltaCls = delta > 0 ? 'vfs-delta-pos' : (delta < 0 ? 'vfs-delta-neg' : 'vfs-delta-flat');
		const footer = section.createDiv({ cls: 'vfs-history-footer' });
		footer.createSpan({ cls: `vfs-delta ${deltaCls}`, text: t().view.history.delta(delta) });
		footer.createSpan({ cls: 'vfs-history-range', text: t().view.history.since(first.date) });
	}

	private appendSparkRow(parent: HTMLElement, label: string, values: number[], colorCls: string): void {
		parent.createDiv({ cls: 'vfs-spark-label', text: label });

		const barsEl = parent.createDiv({ cls: `vfs-bars ${colorCls}` });
		let min = values[0];
		let max = values[0];
		for (const v of values) {
			if (v < min) min = v;
			if (v > max) max = v;
		}
		const range = max - min;
		for (const v of values) {
			const bar = barsEl.createDiv({ cls: 'vfs-bar' });
			// Always show a baseline so flat zero series remain visible;
			// otherwise scale the bar height across the local range.
			const ratio = range === 0 ? 0.4 : 0.15 + (0.85 * (v - min) / range);
			bar.style.setProperty('--vfs-bar-height', `${Math.round(ratio * 100)}%`);
			bar.setAttribute('title', `${numberFormat().format(v)}`);
		}

		const tail = values[values.length - 1];
		parent.createDiv({ cls: 'vfs-spark-tail', text:numberFormat().format(tail) });
	}
}
