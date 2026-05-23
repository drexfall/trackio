"""Shared browser cookie reader for Firefox and Chrome-family browsers on Linux."""

import glob
import hashlib
import os
import shutil
import sqlite3
import tempfile


def _read_sqlite(db_path, query):
    """Copy db to temp file (avoid lock), run query, return rows."""
    tmp = None
    try:
        with tempfile.NamedTemporaryFile(suffix='.sqlite', delete=False) as f:
            tmp = f.name
        shutil.copy2(db_path, tmp)
        conn = sqlite3.connect(tmp)
        rows = conn.execute(query).fetchall()
        conn.close()
        return rows
    except Exception:
        return []
    finally:
        if tmp and os.path.exists(tmp):
            try:
                os.unlink(tmp)
            except Exception:
                pass


def get_firefox_cookies(host_pattern):
    """Return {name: value} dict of cookies matching host_pattern from Firefox."""
    bases = [
        os.path.expanduser('~/.mozilla/firefox'),
        os.path.expanduser('~/.var/app/org.mozilla.firefox/.mozilla/firefox'),
    ]
    # Collect (lastAccessed, name, value) across ALL profiles; most recent wins
    all_rows = []
    for base in bases:
        if not os.path.isdir(base):
            continue
        for db in glob.glob(os.path.join(base, '**', 'cookies.sqlite'), recursive=True):
            rows = _read_sqlite(
                db,
                f"SELECT name, value, lastAccessed FROM moz_cookies WHERE host LIKE '{host_pattern}'"
            )
            all_rows.extend(rows)

    if not all_rows:
        return {}

    # Sort by lastAccessed DESC so first occurrence of each name is the most recent
    all_rows.sort(key=lambda r: r[2], reverse=True)
    result = {}
    for name, value, _ in all_rows:
        if name not in result:
            result[name] = value
    return result


def _decrypt_chrome_value(encrypted):
    """Decrypt Chrome/Chromium cookie value (Linux PBKDF2 with 'peanuts' key)."""
    if not encrypted:
        return ''
    if isinstance(encrypted, str):
        return encrypted
    if encrypted[:3] not in (b'v10', b'v11'):
        return encrypted.decode('utf-8', errors='')
    try:
        from Crypto.Cipher import AES
        key = hashlib.pbkdf2_hmac('sha1', b'peanuts', b'saltysalt', 1, dklen=16)
        cipher = AES.new(key, AES.MODE_CBC, iv=b' ' * 16)
        raw = cipher.decrypt(encrypted[3:])
        pad = raw[-1]
        return raw[:-pad].decode('utf-8', errors='')
    except Exception:
        return ''


def get_chrome_cookies(host_pattern):
    """Return {name: value} dict of cookies from Chrome-family browsers."""
    profile_bases = [
        os.path.expanduser('~/.config/google-chrome'),
        os.path.expanduser('~/.config/chromium'),
        os.path.expanduser('~/.config/BraveSoftware/Brave-Browser'),
        os.path.expanduser('~/.var/app/org.chromium.Chromium/config/chromium'),
        os.path.expanduser('~/.var/app/com.google.Chrome/config/google-chrome'),
    ]
    for base in profile_bases:
        for subpath in ('Default/Cookies', 'Default/Network/Cookies'):
            db = os.path.join(base, subpath)
            if not os.path.exists(db):
                continue
            rows = _read_sqlite(
                db,
                f"SELECT name, encrypted_value FROM cookies WHERE host_key LIKE '{host_pattern}'"
            )
            if rows:
                result = {name: _decrypt_chrome_value(enc) for name, enc in rows if enc}
                if result:
                    return result
    return {}


def gather_cookies(host_pattern):
    """Try Firefox first, then Chrome-family. Returns (cookies_dict, source_name)."""
    cookies = get_firefox_cookies(host_pattern)
    if cookies:
        return cookies, 'firefox'
    cookies = get_chrome_cookies(host_pattern)
    if cookies:
        return cookies, 'chrome'
    return {}, None
