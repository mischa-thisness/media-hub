#!/usr/bin/env python3
"""MediaHub PII & secret audit (standard library only).

Scans the files Git tracks plus new, not-ignored files (or, outside a Git checkout, the working tree) for:
  * personal data: real tailnet hostnames, Sonos RINCON ids, gmail addresses, user home paths;
  * secrets: well-known token formats (OpenAI, GitHub, AWS, Slack, Google, GitLab, private keys),
    high-entropy literals assigned to *KEY / *TOKEN / *SECRET / *PASSWORD names, and high-entropy
    API-key query parameters in URLs (the shape of the Metacritic key that slipped through, ENG-7).

CI runs this next to gitleaks (.gitleaks.toml): gitleaks is the real secret scanner, this script keeps the
project-specific PII rules and can be run locally without downloads:

    python scripts/secret_audit.py            # exit 1 and list findings (values are masked)
    python scripts/secret_audit.py --self-test

Obvious test values are allowed: a candidate containing placeholder, example, test, dummy, fake,
synthetic, selftest, demo, sample, changeme or redacted is ignored, as is anything below the entropy bar.
"""
from __future__ import annotations

import math
import os
import re
import subprocess
import sys

SKIP_DIRS = {'node_modules', '.git', 'dist', 'bin', 'obj', 'build', '.gradle', '__pycache__', '.venv'}
SKIP_FILES = {'package-lock.json'}
BINARY_EXT = {
    '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.icns', '.pdf', '.zip', '.gz', '.jar', '.mp4', '.mkv',
    '.mp3', '.flac', '.woff', '.woff2', '.ttf', '.otf', '.keystore', '.jks', '.db', '.sqlite',
}

PII_PATTERNS = [
    ('tailnet-host', r'[a-z0-9-]+\.(?!example\.ts\.net|tailnet\.ts\.net|your-tailnet\.ts\.net)[a-z0-9-]+\.ts\.net'),
    ('sonos-rincon-id', r'RINCON_[0-9A-F]{12,}'),
    ('gmail-address', r'[A-Za-z0-9._%+-]+@gmail\.com'),
    ('windows-home-path', r'(?<![A-Za-z0-9_])C:\\\\?Users\\\\?(?!<user>|YourUser|username|Public|Default)[A-Za-z0-9._-]+\\'),
    ('unix-home-path', r'(?<![A-Za-z0-9_])/Users/(?!<user>|youruser|username|Shared)[A-Za-z0-9._-]+/'),
]
PII_RX = [(name, re.compile(rx, re.IGNORECASE)) for name, rx in PII_PATTERNS]

# Token formats with a fixed prefix: any match is a finding (placeholder words still exempt it).
TOKEN_PATTERNS = [
    ('openai-key', r'\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}'),
    ('github-token', r'\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}|\bgithub_pat_[A-Za-z0-9_]{40,}'),
    ('aws-access-key-id', r'\b(?:AKIA|ASIA)[0-9A-Z]{16}\b'),
    ('slack-token', r'\bxox[abprs]-[A-Za-z0-9-]{10,}'),
    ('google-api-key', r'\bAIza[0-9A-Za-z_-]{35}\b'),
    ('gitlab-token', r'\bglpat-[A-Za-z0-9_-]{20,}'),
    ('private-key', r'-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY'),
]
TOKEN_RX = [(name, re.compile(rx)) for name, rx in TOKEN_PATTERNS]

# A literal assigned to a secret-sounding name: FOO_API_KEY = '...', "apiKey": "...", token: '...'.
ASSIGN_RX = re.compile(
    r'''(?ix)
    (?:api[_-]?key|apikey|secret|token|passw(?:or)?d|auth[_-]?key|access[_-]?key|client[_-]?secret)
    [A-Za-z0-9_]*["']?\s*(?::=|=|:)\s*
    ["'`]([A-Za-z0-9_\-+/=.]{16,})["'`]
    '''
)
# A key in a URL query string: ?apiKey=..., &api_key=..., &token=...
QUERY_RX = re.compile(r'(?i)[?&](?:api[_-]?key|apikey|access[_-]?token|token|key|secret)=([A-Za-z0-9_\-+/=.%]{16,})')

PLACEHOLDER_RX = re.compile(
    r'(?i)placeholder|example|test|dummy|fake|synthetic|selftest|demo|sample|changeme|redacted|your[_-]?|xxxx|\$\{|<[a-z_]+>'
)


def shannon_entropy(value: str) -> float:
    if not value:
        return 0.0
    counts = {}
    for ch in value:
        counts[ch] = counts.get(ch, 0) + 1
    n = len(value)
    return -sum((c / n) * math.log2(c / n) for c in counts.values())


def looks_secret(value: str) -> bool:
    """High-entropy, mixed-alphabet value that is not an obvious placeholder or identifier."""
    if PLACEHOLDER_RX.search(value):
        return False
    if len(value) < 16:
        return False
    if re.fullmatch(r'[a-z_]+|[A-Z_]+|[a-z]+(?:[A-Z][a-z]+)+', value):
        return False  # identifiers such as some_setting_name or camelCaseName
    classes = sum(bool(re.search(rx, value)) for rx in (r'[a-z]', r'[A-Z]', r'[0-9]'))
    if classes < 2:
        return False
    return shannon_entropy(value) >= 3.5


def mask(value: str) -> str:
    return value[:4] + '...' if len(value) > 4 else '...'


def scan_line(line: str) -> list[tuple[str, str]]:
    findings: list[tuple[str, str]] = []
    for name, rx in PII_RX:
        m = rx.search(line)
        if m:
            findings.append((name, m.group(0)))
    for name, rx in TOKEN_RX:
        for m in rx.finditer(line):
            if not PLACEHOLDER_RX.search(m.group(0)):
                findings.append((name, mask(m.group(0))))
    for m in ASSIGN_RX.finditer(line):
        if looks_secret(m.group(1)):
            findings.append(('hardcoded-secret', mask(m.group(1))))
    for m in QUERY_RX.finditer(line):
        if looks_secret(m.group(1)):
            findings.append(('secret-in-url', mask(m.group(1))))
    return findings


def candidate_files(root: str) -> list[str]:
    try:
        out = subprocess.run(
            ['git', '-C', root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], capture_output=True, check=True, timeout=60
        ).stdout.decode('utf-8', errors='replace')
        files = [f for f in out.split('\0') if f]
        if files:
            return [os.path.join(root, f) for f in files]
    except Exception:
        pass
    found = []
    for dp, dn, fn in os.walk(root):
        dn[:] = [d for d in dn if d not in SKIP_DIRS]
        found.extend(os.path.join(dp, f) for f in fn)
    return found


def audit(root: str) -> list[str]:
    hits = []
    for path in candidate_files(root):
        rel = os.path.relpath(path, root)
        parts = set(re.split(r'[\\/]', rel))
        if parts & SKIP_DIRS or os.path.basename(path) in SKIP_FILES:
            continue
        if os.path.splitext(path)[1].lower() in BINARY_EXT or not os.path.isfile(path):
            continue
        try:
            with open(path, 'r', encoding='utf-8', errors='ignore') as fh:
                for i, line in enumerate(fh, 1):
                    for rule, shown in scan_line(line):
                        hits.append(f'{rel}:{i}: [{rule}] {shown}')
        except OSError:
            continue
    return hits


def self_test() -> int:
    # Values are assembled at run time so this file never contains a literal that the audit would flag.
    k32 = 'Q7vK2m' + 'Zp9XwR4tLb8N' + 'cY3hJf6Gd1Sa5Ue'
    must_flag = [
        "const VENDOR_API_KEY = '" + k32 + "';",
        'fetch(`https://backend.vendor.example.org/v1/search?q=x&apiKey=' + k32 + '`)',
        '"clientSecret": "' + k32 + '"',
        'token = "' + 'gh' + 'p_' + k32 + 'abcd' + '"',
        '-----BEGIN ' + 'PRIVATE KEY-----',
        'host: nas.' + 'mytailnet123.ts.net',
        'mail ' + 'someone' + '@gmail.com',
        'path /Users/' + 'alice/Media',
    ]
    must_pass = [
        "const TEST_PROWLARR_KEY = 'placeholder-prowlarr-key';",
        "const LEGACY_TOKEN = 'legacy-shared-test-token-0123456789abcdef';",
        "const SETTINGS_KEY = 'custom_sources_json';",
        '`https://api.example/x?apikey=${encodeURIComponent(apiKey)}`',
        'url.searchParams.set("apiKey", key);',
        'host: hub.example.ts.net',
        "private readonly tokenFieldName = 'accessTokenValue';",
        'path /Users/<user>/Media',
    ]
    failed = 0
    for line in must_flag:
        if not scan_line(line):
            print(f'[FAIL] not flagged: {line[:60]}')
            failed += 1
    for line in must_pass:
        got = scan_line(line)
        if got:
            print(f'[FAIL] false positive {got}: {line[:60]}')
            failed += 1
    print('[PASS] secret audit self-test' if not failed else f'[FAIL] {failed} self-test case(s)')
    return 1 if failed else 0


def main(argv: list[str]) -> int:
    if '--self-test' in argv:
        return self_test()
    root = os.path.abspath(next((a for a in argv if not a.startswith('-')), '.'))
    hits = audit(root)
    if hits:
        print('PII/secret leaks detected (values masked):\n' + '\n'.join(hits))
        return 1
    print('PII & secret audit passed: 0 findings.')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
