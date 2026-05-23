import GObject from 'gi://GObject';
import St from 'gi://St';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Clutter from 'gi://Clutter';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {Extension, gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

Gio._promisify(Gio.File.prototype, 'load_contents_async');

// ── ToolUsageFetcher ───────────────────────────────────────────────────────
// Spawns scripts/{toolId}_usage.py to pull actual usage from a tool's API.

class ToolUsageFetcher {
    constructor(toolId, extensionPath) {
        this._script = GLib.build_filenamev([extensionPath, 'scripts', `${toolId}_usage.py`]);
        this._cacheFile = GLib.build_filenamev([
            GLib.get_user_data_dir(), 'trackio', `${toolId}-usage.json`
        ]);
        this._data = null;
        this._fetching = false;
        void this._loadCache();
    }

    fetch(callback) {
        if (this._fetching) return;
        this._fetching = true;

        let proc;
        try {
            proc = new Gio.Subprocess({
                argv: ['python3', this._script],
                flags: Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE,
            });
            proc.init(null);
        } catch (_e) {
            this._fetching = false;
            callback(new Error('python3 not found'), null);
            return;
        }

        proc.communicate_utf8_async(null, null, (_proc, res) => {
            this._fetching = false;
            try {
                const [, stdout] = _proc.communicate_utf8_finish(res);
                const data = JSON.parse(stdout.trim());
                this._data = data;
                this._saveCache(data);
                callback(null, data);
            } catch (e) {
                callback(e, null);
            }
        });
    }

    getCached() { return this._data; }

    isStale(intervalMin = 15) {
        if (!this._data?.fetched_at) return true;
        const age = (Date.now() - new Date(this._data.fetched_at).getTime()) / 1000;
        return age > (intervalMin * 60);
    }

    async _loadCache() {
        try {
            const f = Gio.File.new_for_path(this._cacheFile);
            if (!f.query_exists(null)) return;
            const [bytes] = await f.load_contents_async(null);
            this._data = JSON.parse(new TextDecoder().decode(bytes));
        } catch (_e) {}
    }

    _saveCache(data) {
        try {
            const f = Gio.File.new_for_path(this._cacheFile);
            f.replace_contents(
                new TextEncoder().encode(JSON.stringify(data, null, 2)),
                null, false,
                Gio.FileCreateFlags.REPLACE_DESTINATION,
                null
            );
        } catch (_e) {}
    }
}

// Tool IDs that have real API fetchers (scripts/{id}_usage.py exists)
const API_SUPPORTED_TOOLS = new Set(['claude', 'gemini']);

// ── Built-in tool definitions ──────────────────────────────────────────────

const BUILTIN_TOOLS = [
    {
        id: 'claude',
        name: 'Claude',
        url: 'https://claude.ai',
        patterns: ['claude.ai', '— Claude', '- Claude'],
    },
    {
        id: 'gemini',
        name: 'Gemini',
        url: 'https://gemini.google.com',
        patterns: ['gemini.google.com', 'Gemini - Google'],
    },
];


// ── UsageStore ─────────────────────────────────────────────────────────────
// Persists daily usage seconds to ~/.local/share/trackio/usage.json

class UsageStore {
    constructor(getSettings) {
        this._getSettings = getSettings;
        const dataDir = GLib.build_filenamev([
            GLib.get_user_data_dir(), 'trackio'
        ]);
        this._file = GLib.build_filenamev([dataDir, 'usage.json']);

        const dir = Gio.File.new_for_path(dataDir);
        if (!dir.query_exists(null)) {
            dir.make_directory_with_parents(null);
        }

        this._data = {};
        void this._load();
    }

    async _load() {
        try {
            const f = Gio.File.new_for_path(this._file);
            if (f.query_exists(null)) {
                const [bytes] = await f.load_contents_async(null);
                this._data = JSON.parse(new TextDecoder().decode(bytes));
            }
        } catch (_e) {
            this._data = {};
        }
        this._pruneOldDays();
    }

    save() {
        try {
            const f = Gio.File.new_for_path(this._file);
            const json = JSON.stringify(this._data, null, 2);
            f.replace_contents(
                new TextEncoder().encode(json),
                null, false,
                Gio.FileCreateFlags.REPLACE_DESTINATION,
                null
            );
        } catch (_e) {
            // non-fatal
        }
    }

    _today() {
        const now = GLib.DateTime.new_now_local();
        const resetHour = this._getSettings().get_int('reset-hour');
        if (resetHour > 0 && now.get_hour() < resetHour)
            return now.add_days(-1).format('%Y-%m-%d');
        return now.format('%Y-%m-%d');
    }

    _pruneOldDays() {
        const keys = Object.keys(this._data);
        if (keys.length > 30) {
            keys.sort().slice(0, keys.length - 30).forEach(k => delete this._data[k]);
        }
    }

    getTodayUsage() {
        return this._data[this._today()] ?? {};
    }

    addSeconds(toolId, seconds) {
        const day = this._today();
        if (!this._data[day]) this._data[day] = {};
        this._data[day][toolId] = (this._data[day][toolId] ?? 0) + seconds;
    }

    resetToday() {
        this._data[this._today()] = {};
        this.save();
    }

    getHistory(days = 7) {
        const result = {};
        const now = GLib.DateTime.new_now_local();
        for (let i = 0; i < days; i++) {
            const dt = now.add_days(-i);
            const key = dt.format('%Y-%m-%d');
            result[key] = this._data[key] ?? {};
        }
        return result;
    }
}

// ── WindowTracker ──────────────────────────────────────────────────────────
// Watches focus-window changes; accumulates seconds per AI tool.

class WindowTracker {
    constructor(store, settings, onToolChanged) {
        this._store = store;
        this._settings = settings;
        this._onToolChanged = onToolChanged;
        this._currentTool = null;
        this._focusStart = null;
        this._signalId = null;
        this._titleSignalId = null;
        this._currentWindow = null;
    }

    start() {
        this._signalId = global.display.connect(
            'notify::focus-window',
            this._onFocusChanged.bind(this)
        );
        this._onFocusChanged();
    }

    stop() {
        if (this._signalId) {
            global.display.disconnect(this._signalId);
            this._signalId = null;
        }
        this._disconnectTitleSignal();
        this._flush();
    }

    _disconnectTitleSignal() {
        if (this._titleSignalId && this._currentWindow) {
            try { this._currentWindow.disconnect(this._titleSignalId); } catch (_e) {}
        }
        this._titleSignalId = null;
        this._currentWindow = null;
    }

    _getAllTools() {
        const enabled = this._settings.get_strv('enabled-tools');
        return BUILTIN_TOOLS.filter(t => enabled.includes(t.id));
    }

    _matchTitle(title) {
        if (!title) return null;
        for (const tool of this._getAllTools()) {
            for (const pat of tool.patterns) {
                if (title.includes(pat)) return tool.id;
            }
        }
        return null;
    }

    _onFocusChanged() {
        this._flush();
        this._disconnectTitleSignal();

        const win = global.display.focus_window;
        if (!win) {
            this._setCurrentTool(null);
            return;
        }

        const wmClass = win.get_wm_class() ?? '';
        const browserClasses = new Set(this._settings.get_strv('tracked-browsers'));
        if (!browserClasses.has(wmClass)) {
            this._setCurrentTool(null);
            return;
        }

        this._currentWindow = win;
        this._titleSignalId = win.connect('notify::title', () => {
            this._flush();
            const tool = this._matchTitle(win.get_title());
            if (tool !== this._currentTool) {
                this._focusStart = tool ? GLib.get_monotonic_time() : null;
                this._setCurrentTool(tool);
            }
        });

        const tool = this._matchTitle(win.get_title());
        this._focusStart = tool ? GLib.get_monotonic_time() : null;
        this._setCurrentTool(tool);
    }

    _flush() {
        if (this._currentTool && this._focusStart !== null) {
            const elapsed = (GLib.get_monotonic_time() - this._focusStart) / 1_000_000;
            if (elapsed >= 1) {
                this._store.addSeconds(this._currentTool, Math.round(elapsed));
                this._focusStart = GLib.get_monotonic_time();
            }
        }
    }

    _setCurrentTool(toolId) {
        this._currentTool = toolId;
        this._onToolChanged(toolId);
    }

    getCurrentTool() {
        return this._currentTool;
    }

    flushCurrent() {
        this._flush();
    }
}

// ── NotificationManager ────────────────────────────────────────────────────

class NotificationManager {
    constructor() {
        this._notified = new Set();
    }

    resetDay() {
        this._notified.clear();
    }

    checkLimits(todayUsage, settings) {
        let limits = {};
        try {
            limits = JSON.parse(settings.get_string('tool-limits'));
        } catch (_e) {}

        const threshold = settings.get_int('notification-threshold');
        const notifyLimit = settings.get_boolean('notify-on-limit');
        const notifyThresh = settings.get_boolean('notify-on-threshold');

        for (const [toolId, limitMin] of Object.entries(limits)) {
            if (!limitMin || limitMin <= 0) continue;
            const usedMin = (todayUsage[toolId] ?? 0) / 60;
            const pct = (usedMin / limitMin) * 100;

            const limitKey = `${toolId}:limit`;
            const threshKey = `${toolId}:threshold`;

            if (notifyLimit && pct >= 100 && !this._notified.has(limitKey)) {
                this._notified.add(limitKey);
                const tool = BUILTIN_TOOLS.find(t => t.id === toolId);
                const name = tool?.name ?? toolId;
                Main.notify(
                    `trackio`,
                    `Daily limit reached for ${name}! Used ${Math.round(usedMin)} of ${limitMin} min.`
                );
            } else if (notifyThresh && pct >= threshold && pct < 100 && !this._notified.has(threshKey)) {
                this._notified.add(threshKey);
                const tool = BUILTIN_TOOLS.find(t => t.id === toolId);
                const name = tool?.name ?? toolId;
                Main.notify(
                    `trackio`,
                    `${name} at ${Math.round(pct)}% of daily limit (${Math.round(usedMin)}/${limitMin} min).`
                );
            }
        }
    }
}

// ── Helpers ────────────────────────────────────────────────────────────────

function formatDuration(seconds) {
    if (seconds < 60) return `${seconds}s`;
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    if (h > 0) return `${h}h ${m}m`;
    return `${m}m`;
}

function openUrl(url) {
    try {
        Gio.AppInfo.launch_default_for_uri(url, null);
    } catch (_e) {
        Main.notify('trackio', `Could not open ${url}`);
    }
}

// ── Panel Indicator ────────────────────────────────────────────────────────

const TrackioIndicator = GObject.registerClass(
class TrackioIndicator extends PanelMenu.Button {
    _init(extension) {
        super._init(0.0, 'trackio');
        this._ext = extension;
        this._activeTab = null;
        this._tabButtons = {};

        this._label = new St.Label({
            text: 'AI',
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'trackio-label',
        });
        this.add_child(this._label);

        this._buildMenu();
        this.connect('destroy', this._onDestroy.bind(this));
    }

    _buildMenu() {
        this.menu.removeAll();
        this._tabButtons = {};
        this._tabBar = null;
        this._contentBox = null;

        const header = new PopupMenu.PopupMenuItem(_('trackio'), {reactive: false});
        header.label.add_style_class_name('trackio-header');
        this.menu.addMenuItem(header);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        // Tab bar
        const tabBarItem = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        this._tabBar = new St.BoxLayout({style_class: 'trackio-tab-bar', x_expand: true});
        tabBarItem.add_child(this._tabBar);
        this.menu.addMenuItem(tabBarItem);

        // Content area
        const contentItem = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        this._contentBox = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            style_class: 'trackio-content',
        });
        contentItem.add_child(this._contentBox);
        this.menu.addMenuItem(contentItem);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        const resetItem = new PopupMenu.PopupMenuItem(_('Reset Today\'s Usage'));
        resetItem.connect('activate', () => {
            this._ext.resetToday();
            this._buildTabContent();
        });
        this.menu.addMenuItem(resetItem);

        const prefsItem = new PopupMenu.PopupMenuItem(_('Preferences…'));
        prefsItem.connect('activate', () => this._ext.openPreferences());
        this.menu.addMenuItem(prefsItem);

        this._buildTabBar();
    }

    _buildTabBar() {
        if (!this._tabBar) return;
        this._tabBar.remove_all_children();
        this._tabButtons = {};

        const settings = this._ext.getSettings();
        const enabled = settings.get_strv('enabled-tools');
        const allTools = BUILTIN_TOOLS.filter(t => enabled.includes(t.id));

        if (allTools.length === 0) {
            this._tabBar.add_child(new St.Label({
                text: _('No tools enabled — open Preferences'),
                style_class: 'trackio-placeholder',
            }));
            return;
        }

        if (!this._activeTab || !allTools.find(t => t.id === this._activeTab))
            this._activeTab = allTools[0].id;

        for (const tool of allTools) {
            const btn = new St.Button({
                label: tool.name,
                style_class: 'trackio-tab',
                can_focus: true,
                reactive: true,
            });
            if (tool.id === this._activeTab)
                btn.add_style_class_name('trackio-tab-active');
            btn.connect('clicked', () => this._setActiveTab(tool.id));
            this._tabBar.add_child(btn);
            this._tabButtons[tool.id] = btn;
        }

        this._buildTabContent();
    }

    _setActiveTab(toolId) {
        this._activeTab = toolId;
        for (const [id, btn] of Object.entries(this._tabButtons)) {
            if (id === toolId) btn.add_style_class_name('trackio-tab-active');
            else btn.remove_style_class_name('trackio-tab-active');
        }
        this._buildTabContent();
    }

    _buildTabContent() {
        if (!this._contentBox) return;
        this._contentBox.remove_all_children();

        const tool = BUILTIN_TOOLS.find(t => t.id === this._activeTab);
        if (!tool) return;

        if (tool.id === 'claude') {
            this._buildClaudeContent(tool);
        } else if (tool.id === 'gemini') {
            this._buildGeminiContent(tool);
        }
    }

    // ── Claude tab ────────────────────────────────────────────────────────

    _buildClaudeContent(tool) {
        const data = this._ext.getClaudeApiData();
        const usedSec = this._ext.store.getTodayUsage()['claude'] ?? 0;

        if (!data || data.status !== 'ok') {
            const msg = !data                                 ? _('Fetching usage data…')
                : data.error === 'no_cookies'                ? _('Not logged in to claude.ai')
                : data.error === 'not_logged_in'             ? _('Session expired — log in again')
                : data.message                               ?? _('Failed to fetch usage data');
            this._contentBox.add_child(
                new St.Label({text: msg, style_class: 'trackio-status-msg'})
            );
        } else {
            if (data.five_hour_pct != null)
                this._contentBox.add_child(this._makeUsageBar(_('5h usage'), data.five_hour_pct, data.five_hour_resets_at));
            if (data.seven_day_pct != null)
                this._contentBox.add_child(this._makeUsageBar(_('7d usage'), data.seven_day_pct, data.seven_day_resets_at));

            this._contentBox.add_child(this._makeSeparatorLine());
            this._contentBox.add_child(this._makeInfoRow(_('Time today'), formatDuration(usedSec)));

            if (data.fetched_at) {
                const ageSec = Math.round((Date.now() - new Date(data.fetched_at).getTime()) / 1000);
                const ageStr = ageSec < 60 ? _('just now') : `${Math.floor(ageSec / 60)}m ago`;
                this._contentBox.add_child(this._makeInfoRow(_('Updated'), ageStr));
            }
        }

        this._contentBox.add_child(this._makeRefreshButton(tool.id));
        this._contentBox.add_child(this._makeQuickLaunch(tool));
    }

    // ── Gemini tab ────────────────────────────────────────────────────────

    _buildGeminiContent(tool) {
        const data = this._ext.getToolApiData('gemini');
        const usedSec = this._ext.store.getTodayUsage()['gemini'] ?? 0;

        if (!data || data.status !== 'ok') {
            const msg = !data                                 ? _('Fetching usage data…')
                : data.error === 'no_cookies'                ? _('Not logged in to gemini.google.com')
                : data.error === 'not_logged_in'             ? _('Session expired — log in again')
                : data.message                               ?? _('Failed to fetch usage data');
            this._contentBox.add_child(
                new St.Label({text: msg, style_class: 'trackio-status-msg'})
            );
        } else {
            if (data.messages_used != null && data.messages_limit != null) {
                const capRow = new St.BoxLayout({x_expand: true, style_class: 'trackio-info-row'});
                capRow.add_child(new St.Label({
                    text: _('Messages'), x_expand: true, style_class: 'trackio-info-key',
                }));
                capRow.add_child(new St.Label({
                    text: `${data.messages_used} / ${data.messages_limit}`,
                    style_class: 'trackio-info-val',
                }));
                this._contentBox.add_child(capRow);

                const bg = new St.Widget({
                    style_class: 'trackio-progress-bg', x_expand: true, height: 6,
                });
                const fill = new St.Widget({
                    style_class: 'trackio-progress-fill', height: 6,
                });
                const fraction = Math.min(data.messages_used / data.messages_limit, 1);
                bg.add_child(fill);
                this._contentBox.add_child(bg);
                bg.connect('notify::width', () => { fill.width = bg.width * fraction; });
            } else if (data.messages_used != null) {
                this._contentBox.add_child(
                    this._makeInfoRow(_('Messages sent'), String(data.messages_used))
                );
            }

            if (data.reset_date) {
                this._contentBox.add_child(new St.Label({
                    text: `resets ${data.reset_date}`,
                    style_class: 'trackio-reset-time',
                }));
            }

            if (data.plan) {
                this._contentBox.add_child(this._makeInfoRow(_('Plan'), data.plan));
            }

            this._contentBox.add_child(this._makeSeparatorLine());
            this._contentBox.add_child(this._makeInfoRow(_('Time today'), formatDuration(usedSec)));

            if (data.fetched_at) {
                const ageSec = Math.round((Date.now() - new Date(data.fetched_at).getTime()) / 1000);
                const ageStr = ageSec < 60 ? _('just now') : `${Math.floor(ageSec / 60)}m ago`;
                this._contentBox.add_child(this._makeInfoRow(_('Updated'), ageStr));
            }
        }

        this._contentBox.add_child(this._makeRefreshButton(tool.id));
        this._contentBox.add_child(this._makeQuickLaunch(tool));
    }

    // ── Shared widgets ────────────────────────────────────────────────────

    _makeUsageBar(label, pct, resetsAt) {
        const box = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            style_class: 'trackio-usage-bar-box',
        });

        const topRow = new St.BoxLayout({x_expand: true});
        topRow.add_child(new St.Label({text: label, x_expand: true, style_class: 'trackio-info-key'}));
        topRow.add_child(new St.Label({text: `${Math.round(pct)}%`, style_class: 'trackio-info-val'}));
        box.add_child(topRow);

        const bg = new St.Widget({style_class: 'trackio-progress-bg', x_expand: true, height: 6});
        const fill = new St.Widget({style_class: 'trackio-progress-fill', height: 6});
        const fraction = Math.min(pct / 100, 1);
        bg.add_child(fill);
        box.add_child(bg);
        bg.connect('notify::width', () => { fill.width = bg.width * fraction; });

        if (resetsAt) {
            const dt = new Date(resetsAt);
            const diffMs = dt - Date.now();
            let str;
            if (diffMs < 3_600_000)      str = `resets in ${Math.ceil(diffMs / 60_000)}m`;
            else if (diffMs < 86_400_000) str = `resets at ${dt.toLocaleTimeString([], {hour: '2-digit', minute: '2-digit'})}`;
            else                          str = `resets ${dt.toLocaleDateString([], {month: 'short', day: 'numeric'})}`;
            box.add_child(new St.Label({text: str, style_class: 'trackio-reset-time'}));
        }

        return box;
    }

    _makeInfoRow(key, value) {
        const row = new St.BoxLayout({x_expand: true, style_class: 'trackio-info-row'});
        row.add_child(new St.Label({text: key, x_expand: true, style_class: 'trackio-info-key'}));
        row.add_child(new St.Label({text: value, style_class: 'trackio-info-val'}));
        return row;
    }

    _makeSeparatorLine() {
        const sep = new St.Widget({
            style_class: 'trackio-inner-sep',
            x_expand: true,
            height: 1,
        });
        return sep;
    }

    _makeQuickLaunch(tool) {
        const btn = new St.Button({
            label: `Open ${tool.name}  →`,
            style_class: 'trackio-launch-btn',
            x_expand: true,
            reactive: true,
        });
        btn.connect('clicked', () => {
            this.menu.close();
            openUrl(tool.url);
        });
        return btn;
    }

    _makeRefreshButton(toolId) {
        const row = new St.BoxLayout({x_expand: true, style_class: 'trackio-info-row'});
        const spacer = new St.Widget({x_expand: true});
        const btn = new St.Button({
            label: '↻ Refresh',
            style_class: 'trackio-refresh-btn',
            reactive: true,
        });

        const hasFetcher = !!this._ext._fetchers?.[toolId];
        if (hasFetcher) {
            btn.connect('clicked', () => {
                btn.label = '↻ Fetching…';
                btn.reactive = false;
                this._ext.fetchToolUsage(toolId, () => {
                    this._buildTabContent();
                });
            });
        } else {
            btn.connect('clicked', () => this._buildTabContent());
        }

        row.add_child(spacer);
        row.add_child(btn);
        return row;
    }

    // ── Panel label + tick refresh ─────────────────────────────────────────

    refresh() {
        const settings = this._ext.getSettings();
        const showTotal = settings.get_boolean('show-total-in-panel');
        const today = this._ext.store.getTodayUsage();

        // Panel label: prefer Claude 5h% if available
        const claudeData = this._ext.getClaudeApiData();
        if (claudeData?.status === 'ok' && claudeData.five_hour_pct != null) {
            this._label.text = `AI ${Math.round(claudeData.five_hour_pct)}%`;
        } else if (showTotal) {
            const totalSec = Object.values(today).reduce((a, b) => a + b, 0);
            this._label.text = totalSec > 0 ? `AI ${formatDuration(totalSec)}` : 'AI';
        } else {
            this._label.text = 'AI';
        }

        // Highlight tab of currently tracked tool
        const activeTool = this._ext.tracker?.getCurrentTool();
        for (const [id, btn] of Object.entries(this._tabButtons)) {
            if (id === activeTool) btn.add_style_class_name('trackio-tab-tracking');
            else btn.remove_style_class_name('trackio-tab-tracking');
        }

        // Live-update content only if menu is open
        if (this.menu.isOpen)
            this._buildTabContent();
    }

    rebuildMenu() {
        this._buildMenu();
    }

});

// ── Main Extension ─────────────────────────────────────────────────────────

export default class TrackioExtension extends Extension {
    enable() {
        this.store = new UsageStore(this.getSettings.bind(this));
        this._notifier = new NotificationManager();

        // Create a fetcher for each API-supported tool
        this._fetchers = {};
        for (const toolId of API_SUPPORTED_TOOLS) {
            this._fetchers[toolId] = new ToolUsageFetcher(toolId, this.path);
        }

        this._indicator = new TrackioIndicator(this);
        Main.panel.addToStatusArea('trackio', this._indicator);

        this.tracker = new WindowTracker(
            this.store,
            this.getSettings(),
            this._onActiveToolChanged.bind(this)
        );
        this.tracker.start();

        // Tick every 30 seconds: flush usage, check limits, refresh UI
        this._tickId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 30, () => {
            this._tick();
            return GLib.SOURCE_CONTINUE;
        });

        // Save data every 5 minutes
        this._saveId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 300, () => {
            this.store.save();
            return GLib.SOURCE_CONTINUE;
        });

        // Check per-tool sync intervals every 5 minutes; also fetch immediately on start
        this._apiFetchId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 300, () => {
            this._fetchAllToolUsage();
            return GLib.SOURCE_CONTINUE;
        });
        this._fetchAllToolUsage(true);

        // Watch for settings changes to rebuild the menu
        this._settingsSignal = this.getSettings().connect('changed', () => {
            this._indicator.rebuildMenu();
        });

        this._lastDay = this.store._today();
    }

    disable() {
        if (this._tickId) {
            GLib.source_remove(this._tickId);
            this._tickId = null;
        }
        if (this._saveId) {
            GLib.source_remove(this._saveId);
            this._saveId = null;
        }
        if (this._apiFetchId) {
            GLib.source_remove(this._apiFetchId);
            this._apiFetchId = null;
        }
        if (this._settingsSignal) {
            this.getSettings().disconnect(this._settingsSignal);
            this._settingsSignal = null;
        }
        if (this.tracker) {
            this.tracker.stop();
            this.tracker = null;
        }
        if (this.store) {
            this.store.save();
            this.store = null;
        }
        if (this._indicator) {
            this._indicator.destroy();
            this._indicator = null;
        }
        this._notifier = null;
        this._fetchers = null;
    }

    _fetchAllToolUsage(force = false) {
        let intervals = {};
        try { intervals = JSON.parse(this.getSettings().get_string('sync-intervals')); } catch (_e) {}
        for (const [toolId, fetcher] of Object.entries(this._fetchers)) {
            const intervalMin = intervals[toolId] ?? 15;
            if (force || fetcher.isStale(intervalMin)) {
                fetcher.fetch(() => this._indicator?.rebuildMenu());
            }
        }
    }

    fetchToolUsage(toolId, callback) {
        const fetcher = this._fetchers?.[toolId];
        if (fetcher) {
            fetcher.fetch(callback);
        } else {
            callback(null, null);
        }
    }

    getToolApiData(toolId) {
        const fetcher = this._fetchers?.[toolId];
        if (!fetcher) return null;
        const data = fetcher.getCached();
        if (!data) return null;
        let intervals = {};
        try { intervals = JSON.parse(this.getSettings().get_string('sync-intervals')); } catch (_e) {}
        const intervalMin = intervals[toolId] ?? 15;
        if (fetcher.isStale(intervalMin)) return null;
        return data;
    }

    // Convenience alias kept for panel label logic
    getClaudeApiData() { return this.getToolApiData('claude'); }

    _tick() {
        this.tracker.flushCurrent();

        const today = this.store._today();
        if (today !== this._lastDay) {
            this._lastDay = today;
            this._notifier.resetDay();
        }

        this._notifier.checkLimits(
            this.store.getTodayUsage(),
            this.getSettings()
        );

        this._indicator.refresh();
    }

    _onActiveToolChanged(_toolId) {
        this._indicator.refresh();
    }

    resetToday() {
        this.store.resetToday();
        this._notifier.resetDay();
    }
}
