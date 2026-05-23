import Gtk from 'gi://Gtk';
import Adw from 'gi://Adw';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import {ExtensionPreferences, gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

const BUILTIN_TOOLS = [
    {id: 'claude', name: 'Claude', url: 'https://claude.ai'},
    {id: 'gemini', name: 'Gemini', url: 'https://gemini.google.com'},
];

const API_SUPPORTED_TOOLS = new Set(['claude', 'gemini']);

export default class TrackioPrefs extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        window.set_default_size(720, 600);
        const settings = this.getSettings();

        // ── Tools page ──────────────────────────────────────────────────
        const toolsPage = new Adw.PreferencesPage({
            title: _('Tools'),
            icon_name: 'applications-utilities-symbolic',
        });
        window.add(toolsPage);

        const toolsGroup = new Adw.PreferencesGroup({
            title: _('Built-in AI Tools'),
            description: _('Enable tracking and set daily usage limits (0 = no limit)'),
        });
        toolsPage.add(toolsGroup);

        const enabled = settings.get_strv('enabled-tools');
        let limits = {};
        try { limits = JSON.parse(settings.get_string('tool-limits')); } catch (_e) {}
        let syncIntervals = {};
        try { syncIntervals = JSON.parse(settings.get_string('sync-intervals')); } catch (_e) {}

        for (const tool of BUILTIN_TOOLS) {
            const row = this._makeToolRow(tool, enabled, limits, syncIntervals, settings);
            toolsGroup.add(row);
        }

        this._settings = settings;

        // ── Notifications page ──────────────────────────────────────────
        const notifPage = new Adw.PreferencesPage({
            title: _('Notifications'),
            icon_name: 'preferences-system-notifications-symbolic',
        });
        window.add(notifPage);

        const notifGroup = new Adw.PreferencesGroup({title: _('Notification Settings')});
        notifPage.add(notifGroup);

        const limitRow = new Adw.SwitchRow({
            title: _('Notify when limit reached'),
            subtitle: _('Send notification when daily limit is hit'),
        });
        settings.bind('notify-on-limit', limitRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        notifGroup.add(limitRow);

        const threshRow = new Adw.SwitchRow({
            title: _('Notify at warning threshold'),
            subtitle: _('Send early warning when approaching limit'),
        });
        settings.bind('notify-on-threshold', threshRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        notifGroup.add(threshRow);

        const threshSpinRow = new Adw.SpinRow({
            title: _('Warning threshold'),
            subtitle: _('Percentage of limit to trigger warning'),
            adjustment: new Gtk.Adjustment({
                lower: 10, upper: 99, step_increment: 5, value: settings.get_int('notification-threshold'),
            }),
        });
        threshSpinRow.connect('notify::value', () => {
            settings.set_int('notification-threshold', threshSpinRow.value);
        });
        notifGroup.add(threshSpinRow);

        // ── Display page ────────────────────────────────────────────────
        const displayPage = new Adw.PreferencesPage({
            title: _('Display'),
            icon_name: 'video-display-symbolic',
        });
        window.add(displayPage);

        const displayGroup = new Adw.PreferencesGroup({title: _('Panel')});
        displayPage.add(displayGroup);

        const showTotalRow = new Adw.SwitchRow({
            title: _('Show total usage in panel'),
            subtitle: _('Display cumulative daily usage time next to "AI"'),
        });
        settings.bind('show-total-in-panel', showTotalRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        displayGroup.add(showTotalRow);

        const resetHourRow = new Adw.SpinRow({
            title: _('Daily reset hour'),
            subtitle: _('Hour of day to reset usage counters (0–23)'),
            adjustment: new Gtk.Adjustment({
                lower: 0, upper: 23, step_increment: 1, value: settings.get_int('reset-hour'),
            }),
        });
        resetHourRow.connect('notify::value', () => {
            settings.set_int('reset-hour', resetHourRow.value);
        });
        displayGroup.add(resetHourRow);

        // ── Usage history page ──────────────────────────────────────────
        const historyPage = new Adw.PreferencesPage({
            title: _('History'),
            icon_name: 'document-open-recent-symbolic',
        });
        window.add(historyPage);

        const histGroup = new Adw.PreferencesGroup({
            title: _('Usage History (last 7 days)'),
        });
        historyPage.add(histGroup);

        this._populateHistory(histGroup);
    }

    _makeToolRow(tool, enabled, limits, syncIntervals, settings) {
        const row = new Adw.ActionRow({title: tool.name, subtitle: tool.url});

        const toggle = new Gtk.Switch({
            active: enabled.includes(tool.id),
            valign: Gtk.Align.CENTER,
        });
        toggle.connect('notify::active', () => {
            const current = settings.get_strv('enabled-tools');
            const updated = toggle.active
                ? [...new Set([...current, tool.id])]
                : current.filter(id => id !== tool.id);
            settings.set_strv('enabled-tools', updated);
        });

        const limitSpin = new Gtk.SpinButton({
            adjustment: new Gtk.Adjustment({
                lower: 0, upper: 1440, step_increment: 5,
                value: limits[tool.id] ?? 60,
            }),
            valign: Gtk.Align.CENTER,
            width_chars: 5,
            tooltip_text: _('Daily limit in minutes (0 = no limit)'),
        });
        limitSpin.connect('value-changed', () => {
            let current = {};
            try { current = JSON.parse(settings.get_string('tool-limits')); } catch (_e) {}
            current[tool.id] = limitSpin.value;
            settings.set_string('tool-limits', JSON.stringify(current));
        });

        const limitLabel = new Gtk.Label({
            label: _('min/day'),
            valign: Gtk.Align.CENTER,
            css_classes: ['dim-label'],
        });

        row.add_suffix(limitSpin);
        row.add_suffix(limitLabel);

        if (API_SUPPORTED_TOOLS.has(tool.id)) {
            const syncSpin = new Gtk.SpinButton({
                adjustment: new Gtk.Adjustment({
                    lower: 1, upper: 120, step_increment: 5,
                    value: syncIntervals[tool.id] ?? 15,
                }),
                valign: Gtk.Align.CENTER,
                width_chars: 4,
                tooltip_text: _('API sync interval in minutes'),
            });
            syncSpin.connect('value-changed', () => {
                let current = {};
                try { current = JSON.parse(settings.get_string('sync-intervals')); } catch (_e) {}
                current[tool.id] = syncSpin.value;
                settings.set_string('sync-intervals', JSON.stringify(current));
            });

            const syncLabel = new Gtk.Label({
                label: _('min sync'),
                valign: Gtk.Align.CENTER,
                css_classes: ['dim-label'],
            });

            row.add_suffix(syncSpin);
            row.add_suffix(syncLabel);
        }

        row.add_suffix(toggle);
        row.set_activatable_widget(toggle);
        return row;
    }

    _populateHistory(group) {
        const dataFile = GLib.build_filenamev([
            GLib.get_user_data_dir(), 'trackio', 'usage.json'
        ]);

        let data = {};
        try {
            const f = Gio.File.new_for_path(dataFile);
            if (f.query_exists(null)) {
                const [, bytes] = f.load_contents(null);
                data = JSON.parse(new TextDecoder().decode(bytes));
            }
        } catch (_e) {}

        const now = GLib.DateTime.new_now_local();
        for (let i = 0; i < 7; i++) {
            const dt = now.add_days(-i);
            const key = dt.format('%Y-%m-%d');
            const label = i === 0 ? _('Today') : i === 1 ? _('Yesterday') : dt.format('%A, %b %e');
            const dayData = data[key] ?? {};

            const total = Object.values(dayData).reduce((a, b) => a + b, 0);
            if (total === 0 && i > 0) continue;

            const row = new Adw.ExpanderRow({
                title: label,
                subtitle: total > 0 ? `${_('Total')}: ${this._fmt(total)}` : _('No usage'),
            });

            for (const [toolId, secs] of Object.entries(dayData)) {
                if (secs < 5) continue;
                const builtIn = BUILTIN_TOOLS.find(t => t.id === toolId);
                const name = builtIn?.name ?? toolId;
                const subRow = new Adw.ActionRow({
                    title: name,
                    subtitle: this._fmt(secs),
                });
                row.add_row(subRow);
            }

            group.add(row);
        }
    }

    _fmt(seconds) {
        if (seconds < 60) return `${seconds}s`;
        const h = Math.floor(seconds / 3600);
        const m = Math.floor((seconds % 3600) / 60);
        if (h > 0) return `${h}h ${m}m`;
        return `${m}m`;
    }
}
