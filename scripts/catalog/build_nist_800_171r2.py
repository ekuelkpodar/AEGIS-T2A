#!/usr/bin/env python3
"""Build compliance/catalog/frameworks/nist-800-171-r2.json from NIST's spreadsheet (WS2 M2).

Input: the "Security Requirements Spreadsheet" for NIST SP 800-171 Rev. 2 (sp800-171r2-security-reqs.xlsx),
published under Supplemental Material at https://csrc.nist.gov/pubs/sp/800/171/r2/upd1/final.

Usage: python3 -I scripts/catalog/build_nist_800_171r2.py <path-to-xlsx> [<output.json>]

Standard library only. Requirement titles are NIST's requirement text, with whitespace collapsed and footnote markers
(e.g. "[23]") removed.
CMMC Level 2 practice ids are formed by CMMC's naming rule, <family>.L2-<requirement>
(e.g. AC.L2-3.1.1), as used in the CMMC Assessment Guide - Level 2 (32 CFR 170).
"""
import hashlib
import json
import re
import sys
import zipfile
import xml.etree.ElementTree as ET

NS = {'m': 'http://schemas.openxmlformats.org/spreadsheetml/2006/main',
      'r': 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'}
SHEET = 'SP 800-171'
HEADER = ['Family', 'Basic/Derived Security Requirement', 'Identifier', 'Sort-As', 'Security Requirement', 'Discussion']

# SP 800-171 Rev. 2 section 3.x family -> two-letter abbreviation used by CMMC.
FAMILIES = {
    '3.1': ('AC', 'Access Control'),
    '3.2': ('AT', 'Awareness and Training'),
    '3.3': ('AU', 'Audit and Accountability'),
    '3.4': ('CM', 'Configuration Management'),
    '3.5': ('IA', 'Identification and Authentication'),
    '3.6': ('IR', 'Incident Response'),
    '3.7': ('MA', 'Maintenance'),
    '3.8': ('MP', 'Media Protection'),
    '3.9': ('PS', 'Personnel Security'),
    '3.10': ('PE', 'Physical Protection'),
    '3.11': ('RA', 'Risk Assessment'),
    '3.12': ('CA', 'Security Assessment'),
    '3.13': ('SC', 'System and Communications Protection'),
    '3.14': ('SI', 'System and Information Integrity'),
}


def clean(text):
    return re.sub(r'\s+', ' ', text or '').strip()


def requirement_text(text):
    """Requirement text without the publication's footnote markers ("[23]") and the doubled full stop they leave."""
    text = re.sub(r'\s*\[\d+\]', '', clean(text))
    return re.sub(r'\.\s*\.$', '.', text).strip()


def col_index(ref):
    letters = re.match(r'[A-Z]+', ref).group(0)
    n = 0
    for ch in letters:
        n = n * 26 + ord(ch) - 64
    return n - 1


def read_rows(path):
    z = zipfile.ZipFile(path)
    shared = [''.join(t.text or '' for t in si.iter('{%s}t' % NS['m']))
              for si in ET.fromstring(z.read('xl/sharedStrings.xml')).findall('m:si', NS)]
    workbook = ET.fromstring(z.read('xl/workbook.xml'))
    rels = ET.fromstring(z.read('xl/_rels/workbook.xml.rels'))
    targets = {r.get('Id'): r.get('Target') for r in rels}
    sheet = next(s for s in workbook.find('m:sheets', NS) if s.get('name') == SHEET)
    target = targets[sheet.get('{%s}id' % NS['r'])].lstrip('/')
    target = target if target.startswith('xl/') else 'xl/' + target
    rows = []
    for row in ET.fromstring(z.read(target)).iter('{%s}row' % NS['m']):
        values = [''] * len(HEADER)
        for c in row.findall('m:c', NS):
            i = col_index(c.get('r'))
            if i >= len(HEADER):
                continue
            v = c.find('m:v', NS)
            if c.get('t') == 's' and v is not None:
                values[i] = shared[int(v.text)]
            elif c.get('t') == 'inlineStr':
                values[i] = ''.join(t.text or '' for t in c.iter('{%s}t' % NS['m']))
            elif v is not None:
                values[i] = v.text
        if any(values):
            rows.append(values)
    return rows


def build(path):
    rows = read_rows(path)
    if [clean(h) for h in rows[0]] != HEADER:
        sys.exit(f'unexpected header: {rows[0]}')
    controls = [{'id': sec, 'title': name, 'kind': 'family', 'family': abbr}
                for sec, (abbr, name) in FAMILIES.items()]
    for family, kind, ident, _sort, text, _discussion in rows[1:]:
        ident = clean(ident)
        section = ident.rsplit('.', 1)[0]
        abbr, name = FAMILIES[section]
        if clean(family).lower() != name.lower():
            sys.exit(f'{ident}: family "{family}" does not match section {section} ({name})')
        kind = clean(kind).lower()
        if kind not in ('basic', 'derived'):
            sys.exit(f'{ident}: unexpected requirement type "{kind}"')
        controls.append({
            'id': ident,
            'title': requirement_text(text),
            'kind': f'{kind}-requirement',
            'family': abbr,
            'parent': section,
            'aliases': {'cmmc-l2': f'{abbr}.L2-{ident}'},
        })
    with open(path, 'rb') as fh:
        digest = hashlib.sha256(fh.read()).hexdigest()
    return {
        '$schema': '../schema/framework.schema.json',
        'schema_version': '1',
        'id': 'nist-800-171-r2',
        'name': 'NIST SP 800-171',
        'version': 'Revision 2',
        'publisher': 'National Institute of Standards and Technology (NIST)',
        'source': {
            'title': 'NIST SP 800-171 Rev. 2, Protecting Controlled Unclassified Information in Nonfederal Systems and Organizations',
            'url': 'https://csrc.nist.gov/pubs/sp/800/171/r2/upd1/final',
            'published': '2020-02',
            'retrieved': '2026-12-20',
            'notes': ('Revision 2 of February 2020, including updates as of January 28, 2021. Generated by '
                      'scripts/catalog/build_nist_800_171r2.py from NIST\'s Security Requirements Spreadsheet '
                      f'(sp800-171r2-security-reqs.xlsx, dated March 31, 2022, SHA-256 {digest}); the PDF is the '
                      'authoritative source. Titles are NIST\'s requirement text with footnote markers such as [23] removed. The cmmc-l2 aliases follow CMMC\'s '
                      'practice naming rule <family>.L2-<requirement> (CMMC Assessment Guide - Level 2, 32 CFR 170).'),
        },
        'controls': controls,
    }


if __name__ == '__main__':
    if len(sys.argv) not in (2, 3):
        sys.exit(__doc__)
    catalog = build(sys.argv[1])
    text = json.dumps(catalog, indent=2, ensure_ascii=False) + '\n'
    if len(sys.argv) == 3:
        with open(sys.argv[2], 'w', encoding='utf-8') as fh:
            fh.write(text)
    else:
        sys.stdout.write(text)
