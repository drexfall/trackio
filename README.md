# trackio

GNOME Shell extension that tracks **Claude** and **Gemini** usage from your top bar — live message/quota counts, daily
time tracking, and configurable limit notifications.

By [drexfall](https://drexfall.com).

**Supported GNOME Shell versions:** 45, 46, 47, 48, 49

---

## Features

- Top-bar indicator with current Claude 5-hour usage percentage
- Per-tool tabs showing:
    - **Claude:** 5-hour and 7-day usage bars, reset times, plan
    - **Gemini:** messages used / limit, reset date, plan
- Daily time tracking per tool, based on focused browser window titles
- Configurable daily-time limits with warning + limit-reached notifications
- 7-day usage history in preferences
- Configurable API sync interval per tool
- Configurable daily-reset hour

---

## Installation

### From extensions.gnome.org (recommended)

Install from the [GNOME Extensions website](https://extensions.gnome.org/) — search for **trackio**.

### From release zip

1. Download `trackio@drexfall.com.zip` from the [latest release](https://github.com/drexfall/trackio/releases/latest).
2. Install:

   ```bash
   gnome-extensions install trackio@drexfall.com.zip
   gnome-extensions enable trackio@drexfall.com
   ```

3. Reload GNOME Shell:
    - **Xorg:** `Alt+F2` → `r` → Enter
    - **Wayland:** log out and back in

### From source

```bash
git clone https://github.com/drexfall/trackio.git
cd trackio
bash install.sh
```

Installs to `~/.local/share/gnome-shell/extensions/trackio@drexfall.com/`, compiles the GSettings schema, and enables
the extension.

---

## Requirements

| Requirement     | Notes                                                                  |
|-----------------|------------------------------------------------------------------------|
| GNOME Shell 45+ | Required                                                               |
| Python 3.8+     | Usually pre-installed                                                  |
| `pycryptodome`  | Optional — needed only for Chrome / Chromium / Brave cookie decryption |

Install optional Python dependency:

```bash
pip install pycryptodome
```

## How it works

trackio runs small Python helpers that read session cookies from your local browser profile (Firefox or Chrome-family)
and query each service's own API for live usage data. **Nothing is stored or transmitted anywhere except to the
originating service** (claude.ai or gemini.google.com).

| Service | Cookie source                                             |
|---------|-----------------------------------------------------------|
| Claude  | Firefox / Chrome profile (claude.ai)                      |
| Gemini  | Firefox / Chrome profile (google.com / gemini.google.com) |

You must be logged in to each service in your browser for data to appear.

In parallel, the extension watches the focused window title across configured browsers to accumulate per-tool *
*time-spent** counters, which drive the daily-limit notifications.

---

## Configuration

Open via the GNOME Extensions app or:

```bash
gnome-extensions prefs trackio@drexfall.com
```

Available options:

- Enable/disable each tool, set daily time limit (minutes)
- API sync interval per tool
- Warning threshold (% of limit) and notification toggles
- Show / hide total time in panel label
- Daily reset hour
- 7-day usage history

---

## Privacy

- Cookies are read **locally only** to authenticate requests to the originating service.
- No telemetry, no third-party servers, no analytics.
- Usage data is stored under `~/.local/share/trackio/`.

---

## License & source

Source: <https://github.com/drexfall/trackio>

Bug reports and contributions welcome on the GitHub issue tracker.
