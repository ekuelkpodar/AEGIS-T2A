#!/usr/bin/env python3
"""Build compliance/catalog/frameworks/nist-ai-rmf-1.0.json from NIST AI 100-1 (WS2 M3).

Input: the text of NIST AI 100-1 (AI RMF 1.0) as produced by `pdftotext -layout NIST.AI.100-1.pdf`.
The extracted text is committed as compliance/catalog/sources/NIST.AI.100-1.layout.txt so the
catalog can be rebuilt without the PDF or poppler.

Usage: python3 -I scripts/catalog/build_nist_ai_rmf_1_0.py <layout.txt> [<output.json>]

Standard library only. Reads Tables 1-4 (Categories and subcategories for the GOVERN, MAP,
MEASURE and MANAGE functions). Category and subcategory titles are the publication's text with
line breaks joined. A hyphen at a line break is removed unless the word is in KEEP_HYPHEN;
`--joins` lists every removal for review.
"""
import hashlib
import json
import re
import sys

# The PDF the committed text was extracted from (downloaded from nvlpubs.nist.gov on 2026-12-20).
PDF_NAME = 'https://nvlpubs.nist.gov/nistpubs/ai/NIST.AI.100-1.pdf'
PDF_SHA256 = '7576edb531d9848825814ee88e28b1795d3a84b435b4b797d3670eafdc4a89f1'

FUNCTIONS = ['GOVERN', 'MAP', 'MEASURE', 'MANAGE']
TABLE_START = re.compile(r'^\s*Table (\d): Categories and subcategories for the (\w+) function\.')
NOISE = [
    re.compile(r'^\s*Categories\s+Subcategories\s*$'),
    re.compile(r'^\s*Continued on next page\s*$'),
    re.compile(r'^\s*Page \d+\s*$'),
    re.compile(r'^\s*NIST AI 100-1\s+AI RMF 1\.0\s*$'),
    re.compile(r'^\s*$'),
    re.compile('^\f'),
]
CATEGORY = re.compile(r'^(GOVERN|MAP|MEASURE|MANAGE) (\d+):\s*(.*)$')
SUBCATEGORY = re.compile(r'^(GOVERN|MAP|MEASURE|MANAGE) (\d+)\.(\d+):\s*(.*)$')

# Hyphens at a line break that are part of the word, not a split (checked by hand against the PDF).
KEEP_HYPHEN = {'context-'}


LABEL = re.compile(r'(GOVERN|MAP|MEASURE|MANAGE) \d+\.\d+:')
JOINED = []  # (left, right) pairs where a line-break hyphen was removed; printed with --joins


def join(parts):
    text = ''
    for part in parts:
        part = part.strip()
        if not part:
            continue
        if text.endswith('-') and part[:1].islower():
            last = text.rsplit(' ', 1)[-1]
            if last.lower() not in KEEP_HYPHEN:
                JOINED.append((last, part.split(' ', 1)[0]))
                text = text[:-1]
            text += part
        else:
            text = f'{text} {part}' if text else part
    return re.sub(r'\s+', ' ', text).strip()


def table_pages(lines):
    """Returns [(function, [line, ...]), ...]: the lines of Tables 1-4, one entry per page of a table."""
    pages = []
    current = None
    for line in lines:
        m = TABLE_START.match(line)
        if m:
            current = m.group(2)
            if FUNCTIONS[int(m.group(1)) - 1] != current:
                sys.exit(f'unexpected table heading: {line.strip()}')
            pages.append((current, []))
            continue
        if current is None:
            continue
        if re.match(r'^\d', line):
            # A section heading at the margin (e.g. "5.2   Map", "6.   AI RMF Profiles") ends the table.
            current = None
            continue
        if any(p.search(line) for p in NOISE):
            continue
        pages[-1][1].append(line)
    return pages


def split_line(line, col, tolerance=4):
    """Splits a line at the gap between words closest to `col` (preferring gaps of 2+ spaces)."""
    if not line.strip():
        return '', ''
    indent = len(line) - len(line.lstrip(' '))
    if indent >= col - tolerance:
        return '', line.strip()
    gaps = [(m.start(), m.end()) for m in re.finditer(r' +', line) if m.start() > indent]
    near = [g for g in gaps if abs(g[1] - col) <= tolerance]
    wide = [g for g in near if g[1] - g[0] >= 2]
    pick = min(wide or near, key=lambda g: abs(g[1] - col), default=None)
    if pick is None:
        if len(line.rstrip()) <= col:
            return line.strip(), ''
        sys.exit(f'no column gap near {col}: {line!r}')
    return line[:pick[0]].strip(), line[pick[1]:].strip()


def split_page(lines):
    """Splits each line near the start column of the nearest subcategory label on the same page."""
    label_cols = [(i, m.start()) for i, line in enumerate(lines) for m in [LABEL.search(line)] if m]
    if not label_cols:
        sys.exit('table page without a subcategory label')
    out = []
    for i, line in enumerate(lines):
        before = [c for j, c in label_cols if j <= i]
        out.append(split_line(line, before[-1] if before else label_cols[0][1]))
    return out


def parse(text):
    categories = {}
    subcategories = {}
    cat_order = []
    sub_order = []
    cur_cat = None
    cur_sub = None
    for function, lines in table_pages(text.split('\n')):
        for left, right in split_page(lines):
            if left:
                m = CATEGORY.match(left)
                if m:
                    if m.group(1) != function:
                        sys.exit(f'category {left} found in the {function} table')
                    cur_cat = f'{m.group(1)} {m.group(2)}'
                    categories[cur_cat] = [m.group(3)]
                    cat_order.append(cur_cat)
                elif cur_cat:
                    categories[cur_cat].append(left)
            if right:
                m = SUBCATEGORY.match(right)
                if m:
                    cur_sub = f'{m.group(1)} {m.group(2)}.{m.group(3)}'
                    if f'{m.group(1)} {m.group(2)}' != cur_cat:
                        sys.exit(f'subcategory {cur_sub} is not under category {cur_cat}')
                    subcategories[cur_sub] = [m.group(4)]
                    sub_order.append(cur_sub)
                elif cur_sub:
                    subcategories[cur_sub].append(right)
    return ([(c, join(categories[c])) for c in cat_order], [(s, join(subcategories[s])) for s in sub_order])


def build(path):
    with open(path, 'rb') as fh:
        raw = fh.read()
    cats, subs = parse(raw.decode('utf-8'))
    controls = [{'id': f, 'title': f, 'kind': 'function'} for f in FUNCTIONS]
    for cid, title in cats:
        controls.append({'id': cid, 'title': title, 'kind': 'category', 'family': cid.split()[0], 'parent': cid.split()[0]})
    for sid, title in subs:
        fn = sid.split()[0]
        controls.append({'id': sid, 'title': title, 'kind': 'subcategory', 'family': fn, 'parent': sid.split('.')[0]})
    return {
        '$schema': '../schema/framework.schema.json',
        'schema_version': '1',
        'id': 'nist-ai-rmf-1.0',
        'name': 'NIST AI Risk Management Framework',
        'version': '1.0',
        'publisher': 'National Institute of Standards and Technology (NIST)',
        'source': {
            'title': 'NIST AI 100-1, Artificial Intelligence Risk Management Framework (AI RMF 1.0)',
            'url': 'https://doi.org/10.6028/NIST.AI.100-1',
            'published': '2023-01',
            'retrieved': '2026-12-20',
            'notes': ('Generated by scripts/catalog/build_nist_ai_rmf_1_0.py from Tables 1-4 of NIST AI 100-1, using the '
                      f'text extracted with pdftotext 24.02.0 -layout from {PDF_NAME} (SHA-256 {PDF_SHA256}) into '
                      'compliance/catalog/sources/NIST.AI.100-1.layout.txt '
                      f'(SHA-256 {hashlib.sha256(raw).hexdigest()}). Titles are the publication\'s category and '
                      'subcategory text. The AI RMF Playbook words some subcategories differently; this catalog '
                      'follows the framework document.'),
        },
        'controls': controls,
    }


if __name__ == '__main__':
    show_joins = '--joins' in sys.argv
    args = [a for a in sys.argv[1:] if a != '--joins']
    if len(args) not in (1, 2):
        sys.exit(__doc__)
    sys.argv = [sys.argv[0]] + args
    catalog = build(sys.argv[1])
    if show_joins:
        for left, right in JOINED:
            print(f'joined: {left}{right}  ->  {left[:-1]}{right}', file=sys.stderr)
    out = json.dumps(catalog, indent=2, ensure_ascii=False) + '\n'
    if len(sys.argv) == 3:
        with open(sys.argv[2], 'w', encoding='utf-8') as fh:
            fh.write(out)
    else:
        sys.stdout.write(out)
