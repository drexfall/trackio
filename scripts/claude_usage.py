#!/usr/bin/env python3
"""Fetch Claude.ai usage data using browser session cookies.

Reads Firefox/Chrome cookies for claude.ai, calls Claude's internal API to get
utilization percentages per time window. Outputs JSON to stdout.
"""

import json
import os
import sys
import urllib.error
import urllib.request
from datetime import datetime, timezone

sys.path.insert(0, os.path.dirname(__file__))
from browser_cookies import gather_cookies


def _get(url, headers, timeout=15):
    req = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode())


def fetch_claude_usage(cookies):
    if not cookies:
        return {
            'status': 'error',
            'error': 'no_cookies',
            'message': 'No claude.ai session cookies found. Log in via Firefox or Chrome.',
        }

    cookie_str = '; '.join(f'{k}={v}' for k, v in cookies.items() if v)
    headers = {
        'Cookie': cookie_str,
        'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64; rv:125.0) Gecko/20100101 Firefox/125.0',
        'Accept': 'application/json, text/plain, */*',
        'Accept-Language': 'en-US,en;q=0.9',
        'Referer': 'https://claude.ai/',
        'Origin': 'https://claude.ai',
    }

    # Step 1: account info → org UUID
    try:
        account = _get('https://claude.ai/api/account', headers)
    except urllib.error.HTTPError as e:
        if e.code == 401:
            return {'status': 'error', 'error': 'not_logged_in',
                    'message': 'Session expired or not logged in to claude.ai.'}
        return {'status': 'error', 'error': f'http_{e.code}',
                'message': f'Account fetch failed (HTTP {e.code}).'}
    except Exception as e:
        return {'status': 'error', 'error': 'network', 'message': str(e)}

    org_id = _extract_org_id(account)
    result = {
        'status': 'ok',
        'fetched_at': datetime.now(timezone.utc).isoformat(),
        'plan': _extract_plan(account),
        'org_id': org_id,
    }

    if not org_id:
        result.update({'status': 'partial',
                       'message': 'Logged in but could not determine organisation ID.'})
        return result

    # Step 2: usage / limits
    for path in [
        f'/api/organizations/{org_id}/limits',
        f'/api/organizations/{org_id}/usage',
        f'/api/organizations/{org_id}',
    ]:
        try:
            limits_data = _get(f'https://claude.ai{path}', headers)
            result['limits_endpoint'] = path
            result['raw_limits'] = limits_data
            result.update(_parse_limits(limits_data))
            break
        except urllib.error.HTTPError as e:
            if e.code == 404:
                continue
            break
        except Exception:
            continue

    return result


def _extract_org_id(account):
    for m in (account.get('memberships') or []):
        uid = (m.get('organization') or {}).get('uuid') or (m.get('organization') or {}).get('id')
        if uid:
            return uid
    for org in (account.get('organizations') or []):
        uid = org.get('uuid') or org.get('id')
        if uid:
            return uid
    return account.get('organization_uuid') or account.get('org_id')


def _extract_plan(account):
    for f in ['plan', 'subscription_tier', 'tier', 'account_type']:
        if account.get(f):
            return str(account[f])
    for m in (account.get('memberships') or []):
        org = m.get('organization') or {}
        for f in ['plan', 'tier', 'subscription']:
            if org.get(f):
                return str(org[f])
    return None


def _parse_limits(data):
    result = {}

    fh = data.get('five_hour') or {}
    sd = data.get('seven_day') or {}

    if fh or sd:
        if fh.get('utilization') is not None:
            result['five_hour_pct'] = float(fh['utilization'])
            result['five_hour_resets_at'] = fh.get('resets_at')
        if sd.get('utilization') is not None:
            result['seven_day_pct'] = float(sd['utilization'])
            result['seven_day_resets_at'] = sd.get('resets_at')
        for key in ('seven_day_opus', 'seven_day_sonnet'):
            bucket = data.get(key) or {}
            if bucket.get('utilization') is not None:
                result[key + '_pct'] = float(bucket['utilization'])
        return result

    # Legacy message-count fallback
    ml = data.get('messageLimit') or data.get('message_limit') or {}
    if ml:
        result['messages_used'] = ml.get('usedValue') or ml.get('used_value') or ml.get('used')
        result['messages_limit'] = ml.get('value') or ml.get('limit')
        result['reset_at'] = ml.get('resetTime') or ml.get('reset_time') or ml.get('reset_at')
        return result

    if 'messages_used' in data or 'messages_remaining' in data:
        used = data.get('messages_used', 0)
        remaining = data.get('messages_remaining')
        result['messages_used'] = used
        result['messages_limit'] = (used + remaining) if remaining is not None else data.get('messages_limit')
        result['reset_at'] = data.get('reset_at')

    return result


if __name__ == '__main__':
    cookies, source = gather_cookies('%claude.ai')
    data = fetch_claude_usage(cookies)
    if source:
        data['cookie_source'] = source
    print(json.dumps(data, default=str))
    sys.exit(0 if data.get('status') == 'ok' else 1)
