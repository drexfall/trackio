#!/usr/bin/env python3
"""Fetch Gemini usage data using browser session cookies.

Reads Firefox/Chrome cookies for google.com, fetches the Gemini usage page,
and extracts quota/plan information. Outputs JSON to stdout.
"""

import json
import os
import re
import sys
import urllib.error
import urllib.request
from datetime import datetime, timezone

sys.path.insert(0, os.path.dirname(__file__))
from browser_cookies import gather_cookies


_HEADERS_BASE = {
    'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64; rv:125.0) Gecko/20100101 Firefox/125.0',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
    'Referer': 'https://gemini.google.com/',
}


def _get_text(url, headers, timeout=15):
    req = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read().decode('utf-8', errors='replace'), resp.geturl()


def _get_json(url, headers, timeout=15):
    h = {**headers, 'Accept': 'application/json, text/plain, */*'}
    req = urllib.request.Request(url, headers=h)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode())


def fetch_gemini_usage(cookies):
    if not cookies:
        return {
            'status': 'error',
            'error': 'no_cookies',
            'message': 'No Google session cookies found. Log in to gemini.google.com via Firefox or Chrome.',
        }

    # Check for any real auth cookie
    auth_cookies = {'__Secure-1PSID', '__Secure-3PSID', 'SID', 'SSID', 'HSID'}
    if not any(k in cookies for k in auth_cookies):
        return {
            'status': 'error',
            'error': 'no_cookies',
            'message': 'No Google auth cookies found. Log in to gemini.google.com via Firefox or Chrome.',
        }

    cookie_str = '; '.join(f'{k}={v}' for k, v in cookies.items() if v)
    headers = {**_HEADERS_BASE, 'Cookie': cookie_str}

    result = {
        'status': 'ok',
        'fetched_at': datetime.now(timezone.utc).isoformat(),
    }

    # Try the usage page first — it contains plan + quota info
    for url in [
        'https://gemini.google.com/usage',
        'https://gemini.google.com/app',
    ]:
        try:
            html, final_url = _get_text(url, headers)
        except urllib.error.HTTPError as e:
            if e.code in (401, 403):
                return {'status': 'error', 'error': 'not_logged_in',
                        'message': 'Session expired or not logged in to Gemini.'}
            continue
        except Exception:
            continue

        # Redirect to accounts.google.com means not logged in
        if 'accounts.google.com' in final_url:
            return {'status': 'error', 'error': 'not_logged_in',
                    'message': 'Not logged in to Gemini. Log in via Firefox or Chrome.'}

        _parse_usage_html(html, result)
        if result.get('plan') or result.get('messages_used') is not None:
            break

    return result


def _parse_usage_html(html, result):
    # Plan detection — Gemini Advanced vs free
    if re.search(r'Gemini\s+Advanced', html, re.I):
        result['plan'] = 'Advanced'
    elif re.search(r'Gemini\s+1\.5\s+Flash', html, re.I):
        result.setdefault('plan', 'Free')

    # Extract JSON blobs embedded in the page (AF_initDataCallback / window.__data / etc.)
    for m in re.finditer(r'AF_initDataCallback\s*\(\s*(\{.*?\})\s*\)\s*;', html, re.S):
        try:
            blob = json.loads(m.group(1))
            _dig_for_quota(blob, result)
        except Exception:
            pass

    # Try WIZ_global_data / _INIT_DATA_ style blocks
    for pat in [r'WIZ_global_data\s*=\s*(\{.*?\})\s*;',
                r'window\[.INIT_DATA.\]\s*=\s*(\{.*?\})\s*;']:
        for m in re.finditer(pat, html, re.S):
            try:
                blob = json.loads(m.group(1))
                _dig_for_quota(blob, result)
            except Exception:
                pass

    # Plain-text message count patterns: "X of Y messages" or "X / Y"
    for pat in [
        r'(\d[\d,]*)\s*/\s*(\d[\d,]*)\s*(?:messages|chats)',
        r'(\d[\d,]*)\s+of\s+(\d[\d,]*)\s+messages',
        r'(\d[\d,]*)\s+messages?\s+(?:used|sent)',
    ]:
        m = re.search(pat, html, re.I)
        if m:
            try:
                result.setdefault('messages_used', int(m.group(1).replace(',', '')))
                if m.lastindex >= 2:
                    result.setdefault('messages_limit', int(m.group(2).replace(',', '')))
            except Exception:
                pass
            break

    # Reset date
    m = re.search(r'[Rr]eset(?:s)?\s+(?:on\s+)?([A-Z][a-z]+\s+\d{1,2})', html)
    if m:
        result.setdefault('reset_date', m.group(1))


def _dig_for_quota(obj, result, depth=0):
    if depth > 8:
        return
    if isinstance(obj, dict):
        for k, v in obj.items():
            k_low = str(k).lower()
            if 'quota' in k_low or 'limit' in k_low or 'usage' in k_low:
                if isinstance(v, (int, float)):
                    result.setdefault('messages_limit', int(v))
            if 'plan' in k_low or 'tier' in k_low or 'subscription' in k_low:
                if isinstance(v, str) and v:
                    result.setdefault('plan', v)
            _dig_for_quota(v, result, depth + 1)
    elif isinstance(obj, list):
        for item in obj[:20]:
            _dig_for_quota(item, result, depth + 1)


if __name__ == '__main__':
    # Merge gemini.google.com and .google.com cookies; site-specific wins
    cookies_g, source_g = gather_cookies('%google.com')
    cookies_gem, source_gem = gather_cookies('%gemini.google.com')
    cookies = {**cookies_g, **cookies_gem}
    source = source_gem or source_g
    data = fetch_gemini_usage(cookies)
    if source:
        data['cookie_source'] = source
    print(json.dumps(data, default=str))
    sys.exit(0 if data.get('status') == 'ok' else 1)
