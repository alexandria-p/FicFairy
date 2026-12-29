"""The helper's sync against the page's, value for value.

Every Hardcover sync before this one was the page's, and its sync file holds fingerprints the page
made - FNV-1a over JavaScript's JSON.stringify, by UTF-16 code unit. If the port printed one
differently, every fic in every library would be sent to Hardcover again. So the expectations here
are not worked out in Python: `fixtures/hardcover/parity.json` was made by running the page's own
hardcover-sync.ts (bundled with esbuild, run under node) over the cases in its `spec`, and the port
must give back exactly what it gave: payloads, field prints, fingerprints, query text, log lines,
progress, results, every request sent, and the sync file's text byte for byte.
"""

import re
import json
import os

import pytest

from source_code import hardcover as H
from test.hardcover_stand_in import WRITTEN_AGAINST, ACCOUNT, FakeHardcover, MemoryStore, Report, now, work

with open(os.path.join(os.path.dirname(__file__), 'fixtures', 'hardcover', 'parity.json'), encoding='utf-8') as f:
    PARITY = json.load(f)
SPEC = PARITY['spec']
EXPECTED = PARITY['expected']


def same(got, want):
    """Equal as the page's JSON reads: 4 and 4.0 are one number there, and True is never 1."""

    if isinstance(want, bool) or isinstance(got, bool): return got is want
    if isinstance(want, (int, float)) and isinstance(got, (int, float)): return got == want
    if isinstance(want, dict):
        return isinstance(got, dict) and list(got) == list(want) and all(same(got[k], want[k]) for k in want)
    if isinstance(want, list):
        return isinstance(got, list) and len(got) == len(want) and all(same(a, b) for a, b in zip(got, want))
    return got == want


# region literals - the page's own answers for a few values, kept here in plain sight

def test_a_fingerprint_is_the_pages_fnv1a_of_its_json():
    assert H.fingerprint({'a': 1}) == '8b9e4511'
    assert H.fingerprint(None) == '77074ba4'


def test_json_is_written_as_javascript_writes_it_array_index_keys_first_and_nothing_non_ascii_escaped():
    value = SPEC['values'][0]
    assert H.js_stringify(value) == '{"2":"y","10":"x","4294967294":"max","b":1,"a":[1,4.5,null,true,false],"01":"z","-1":"w","4294967295":"big"}'
    assert H.js_stringify(['\u2028', 'é😀', '\x7f', '\ud800']) == '["\u2028","é😀","\x7f","\\ud800"]'


def test_the_field_prints_of_a_fic_with_every_kind_of_tag_are_the_pages():
    case = SPEC['pure'][1]
    payload = H.payload_for(work(case['id'], **case['work']), {**H.read_options(WRITTEN_AGAINST), **case['options']})
    prints = H.field_prints(payload, {**H.read_options(WRITTEN_AGAINST), **case['options']})
    assert prints == {'rating': '310ca263', 'notes': '77074ba4', 'privacy': '370cabd5', 'journal': '1de39b22', 'lists': 'eb563262',
                      'ficTags': 'acc1d012', 'status': '310ca263', 'heldJournalTags': 'held'}
    assert H.fingerprint(prints) == 'ee6efac7'

# endregion


# region every case the page was run over

@pytest.mark.parametrize('index', range(len(SPEC['pure'])))
def test_what_a_fic_sends_is_the_pages(index):
    case = SPEC['pure'][index]
    want = EXPECTED['pure'][index]
    options = {**H.read_options(WRITTEN_AGAINST), **case.get('options', {})}
    fic = work(case.get('id', '1'), **case.get('work', {}))
    payload = H.payload_for(fic, options)
    prints = H.field_prints(payload, options)
    assert same(payload, want['payload'])
    assert prints == want['prints']
    assert H.fingerprint(prints) == want['sent']
    assert H.fingerprint(payload) == want['fingerprintPayload']
    assert H.fingerprint(fic) == want['fingerprintWork']
    assert H.gql(payload) == want['gqlPayload']
    assert H.description_for(fic) == want['description']
    assert same(H.rating_from_tags(fic.get('bookmark_tags') or []), want['rating'])
    assert H.plain_text(fic.get('bookmark_notes') or '') == want['plain']
    assert H.js_stringify(fic, 1) == want['stringify']


@pytest.mark.parametrize('index', range(len(SPEC['values'])))
def test_values_print_and_write_as_the_pages(index):
    value = SPEC['values'][index]
    want = EXPECTED['values'][index]
    assert H.fingerprint(value) == want['fp']
    assert H.js_stringify(value) == want['json']
    assert H.js_stringify(value, 1) == want['json1']
    assert H.gql(value) == want['gql']


@pytest.mark.parametrize('index', range(len(SPEC['texts'])))
def test_text_is_read_as_the_page_read_it(index):
    text = SPEC['texts'][index]
    want = EXPECTED['texts'][index]
    assert H.norm(text) == want['norm']
    assert H.date_stamp(text) == want['date']
    assert H.plain_text(text) == want['plain']
    assert same(H.rating_from_tags([text]), want['rating'])
    assert H.typed_tags(text) == want['typed']
    assert H.request_name(text) == want['name']
    assert H._clip(text) == want['clip']
    assert H._error_words(text) == want['words']


def said_now(line: str) -> str:
    """The page's "0 of N found on Hardcover." - worded apart since, as it read like a counter stuck at 0."""

    m = re.fullmatch(r'0 of (\d+) found on Hardcover\.', line)
    if not m: return line
    n = int(m.group(1))
    return f"None of the {n} {'fic is' if n == 1 else 'fics are'} on Hardcover yet."


def not_said_by_the_page(line: str) -> bool:
    """The helper's own account of its check of books already on Hardcover - totals and each book put right - which the page never gave."""

    return not (re.fullmatch(r'Checked \d+ books? already on Hardcover for a description, the Fan Fiction category and a series\.', line)
                or line == 'Every one of them was already filed as it should be - nothing changed.'
                or re.fullmatch(r'work \d+: found its book already on Hardcover - it .*', line))


@pytest.mark.parametrize('index', range(len(SPEC['scenarios'])))
def test_a_whole_sync_asks_says_and_writes_exactly_what_the_page_did(index, monkeypatch):
    # the page looked up 50 titles a request; the helper asks fewer, since 50 ran past Hardcover's
    # 30 seconds a query - the one place it parts from the page on purpose
    monkeypatch.setattr(H, 'TITLE_CHUNK', H.LOOKUP_CHUNK)
    scenario = SPEC['scenarios'][index]
    fake = FakeHardcover()
    store = MemoryStore()
    if scenario.get('file'): store.files[H.sync_file_path(ACCOUNT['id'])] = scenario['file']
    for step, want in zip(scenario['steps'], EXPECTED['scenarios'][index], strict=True):
        for key, value in step.get('fake', {}).items(): setattr(fake, key, value)
        fake.requests = []
        report = Report()
        result = H.HardcoverSync(fake, store, ACCOUNT, {**H.read_options(WRITTEN_AGAINST), **step.get('options', {})}, report, now) \
            .run([work(work_id, **extra) for work_id, extra in step['works']])
        assert [r['query'] for r in fake.requests] == [r['query'] for r in want['requests']]
        assert same(fake.requests, want['requests'])
        assert [line for line in report.lines if not_said_by_the_page(line)] == [said_now(line) for line in want['lines']]
        assert same(report.steps, want['steps'])
        assert same(result, want['result'])
        assert store.files.get(H.sync_file_path(ACCOUNT['id'])) == want['file']

# endregion
