"""Sync with Hardcover, run by the helper: each indexed fic's Hardcover book found or made, and the
reader's profile entry for it written - from the index alone, never reaching AO3.

This is the port of the page's `hardcover-sync.ts`, `hardcover.ts` (`HardcoverApi`, the refresh
of `HardcoverSession`, `checkAccount`) and `hardcover-history.ts` (`info`, `syncStatus`), and it
is the only implementation now: it must do exactly what the page did. Two things make that
harder than it looks, and both are load-bearing:

- **The sync file is shared with every sync before this one.** `hardcover/<account id>.json`
  keeps a fingerprint of what was sent per fic (`sent`, `fields`). Those fingerprints were made
  by the page - FNV-1a over `JSON.stringify` and UTF-16 code units - so `js_stringify` and
  `fingerprint` reproduce JavaScript to the byte: its key order (array-index keys first), its
  number formatting and its string escaping. A fingerprint that differs by one character sends
  every fic in every library again. `test_hardcover.py` holds values the page computed.
- **The queries are written as the page wrote them** (`gql`), so what Hardcover is sent, and
  what its answers are matched against, is unchanged.

What not to break is in CLAUDE.md, **Sync with Hardcover**; every decision is in the handover's
`hardcover-api.md`.
"""

from __future__ import annotations

import datetime
import decimal
import functools
import json
import math
import re
import time
import unicodedata
from typing import Any, Callable, Iterable

import requests


TOKEN_URL = 'https://api.hardcover.app/oauth2/token'
# revoking either token revokes both, and takes FicFairy off the reader's authorized apps
REVOKE_URL = 'https://api.hardcover.app/oauth2/revoke'
GRAPHQL_URL = 'https://api.hardcover.app/v1/graphql'
HARDCOVER_SITE = 'https://hardcover.app'

# region JavaScript, as the page wrote it

# JavaScript's \s and String.prototype.trim - Python's own sets differ (\x1c-\x1f, \x85, \ufeff)
JS_SPACE = '\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff'
_SPACES = re.compile(f'[{JS_SPACE}]+')
_TRIM = re.compile(f'^[{JS_SPACE}]+|[{JS_SPACE}]+$')


def js_trim(text: str) -> str:
    return _TRIM.sub('', text)


def js_truthy(value: Any) -> bool:
    """JavaScript's truthiness: an empty list or object is true there, unlike in Python."""

    if value is None or value is False: return False
    if isinstance(value, bool): return True
    if isinstance(value, (int, float)): return value != 0 and not (isinstance(value, float) and math.isnan(value))
    if isinstance(value, str): return value != ''
    return True


def _is_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def js_number_text(value: float | int) -> str:
    """A number as JavaScript's Number.prototype.toString writes it: 4, 4.5, 1e+21, 1e-7."""

    if isinstance(value, int): value = float(value) if abs(value) >= 2 ** 53 else value
    if isinstance(value, int): return str(value)
    if math.isnan(value): return 'NaN'
    if math.isinf(value): return 'Infinity' if value > 0 else '-Infinity'
    if value == 0: return '0'
    sign = '-' if value < 0 else ''
    # the shortest digits that read back as this number, which JavaScript and Python agree on
    _, places, exponent = decimal.Decimal(repr(abs(value))).as_tuple()
    digits = ''.join(map(str, places)).lstrip('0')
    point = len(places) + exponent - (len(places) - len(''.join(map(str, places)).lstrip('0')))
    digits = digits.rstrip('0') or '0'
    k, n = len(digits), point
    if k <= n <= 21: return sign + digits + '0' * (n - k)
    if 0 < n <= 21: return sign + digits[:n] + '.' + digits[n:]
    if -6 < n <= 0: return sign + '0.' + '0' * -n + digits
    e = n - 1
    tail = f"e{'+' if e >= 0 else '-'}{abs(e)}"
    return sign + (digits if k == 1 else digits[0] + '.' + digits[1:]) + tail


def _is_index_key(key: str) -> bool:
    """Whether an object key is an array index, which JavaScript puts first, in numeric order."""

    return key.isascii() and key.isdigit() and (key == '0' or not key.startswith('0')) and int(key) < 4294967295


def js_keys(obj: dict) -> list:
    """An object's keys in the order JavaScript gives them: array indexes ascending, then the rest as added."""

    keys = list(obj.keys())
    index = sorted((k for k in keys if isinstance(k, str) and _is_index_key(k)), key=int)
    return index + [k for k in keys if not (isinstance(k, str) and _is_index_key(k))]


def _quote(text: str) -> str:
    out = ['"']
    for ch in text:
        code = ord(ch)
        if ch == '"': out.append('\\"')
        elif ch == '\\': out.append('\\\\')
        elif ch == '\b': out.append('\\b')
        elif ch == '\f': out.append('\\f')
        elif ch == '\n': out.append('\\n')
        elif ch == '\r': out.append('\\r')
        elif ch == '\t': out.append('\\t')
        elif code < 0x20 or 0xD800 <= code <= 0xDFFF: out.append(f'\\u{code:04x}')
        else: out.append(ch)
    out.append('"')
    return ''.join(out)


def js_stringify(value: Any, indent: int = 0, _depth: int = 0) -> str:
    """`JSON.stringify(value, null, indent)`, to the byte - fingerprints and the sync file depend on it."""

    if value is None: return 'null'
    if value is True: return 'true'
    if value is False: return 'false'
    if _is_number(value):
        return 'null' if isinstance(value, float) and not math.isfinite(value) else js_number_text(value)
    if isinstance(value, str): return _quote(value)
    if isinstance(value, (list, tuple)):
        if not value: return '[]'
        items = [js_stringify(v, indent, _depth + 1) for v in value]
        if not indent: return '[' + ','.join(items) + ']'
        inner = '\n' + ' ' * (indent * (_depth + 1))
        return '[' + inner + (',' + inner).join(items) + '\n' + ' ' * (indent * _depth) + ']'
    if isinstance(value, dict):
        named = {str(k) if not isinstance(k, str) else k: v for k, v in value.items()}
        keys = js_keys(named)
        if not keys: return '{}'
        sep = ': ' if indent else ':'
        items = [_quote(k) + sep + js_stringify(named[k], indent, _depth + 1) for k in keys]
        if not indent: return '{' + ','.join(items) + '}'
        inner = '\n' + ' ' * (indent * (_depth + 1))
        return '{' + inner + (',' + inner).join(items) + '\n' + ' ' * (indent * _depth) + '}'
    raise TypeError(f'cannot write {type(value).__name__} as JSON')


def js_string(value: Any) -> str:
    """`String(value)`."""

    if value is None: return 'null'
    if value is True: return 'true'
    if value is False: return 'false'
    if _is_number(value): return js_number_text(value)
    if isinstance(value, str): return value
    if isinstance(value, (list, tuple)): return ','.join('' if v is None else js_string(v) for v in value)
    return '[object Object]'


_JS_NUMBER = re.compile(r'[+-]?(?:\d+\.?\d*(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?)\Z', re.ASCII)


def js_number(value: Any) -> float | int:
    """`Number(value)`, an integral answer as an int so it writes as JavaScript writes it."""

    if value is None or value is False: return 0
    if value is True: return 1
    if _is_number(value): number = value
    elif isinstance(value, str):
        text = js_trim(value)
        if not text: return 0
        if _JS_NUMBER.match(text): number = float(text)
        elif re.fullmatch(r'[+-]?Infinity', text): number = math.inf if not text.startswith('-') else -math.inf
        elif re.fullmatch(r'0[xX][0-9a-fA-F]+', text): number = int(text, 16)
        else: return math.nan
    else:
        return math.nan
    if isinstance(number, float) and math.isfinite(number) and number.is_integer() and abs(number) < 2 ** 53:
        return int(number)
    return number


def _finite(number: float | int) -> bool:
    return not (isinstance(number, float) and not math.isfinite(number))


def utf16_length(text: str) -> int:
    return len(text.encode('utf-16-le', 'surrogatepass')) // 2


def utf16_slice(text: str, end: int) -> str:
    """The first `end` UTF-16 code units, as JavaScript's slice counts - never half a character."""

    data = text.encode('utf-16-le', 'surrogatepass')[:end * 2]
    if len(data) >= 2 and 0xD800 <= int.from_bytes(data[-2:], 'little') <= 0xDBFF: data = data[:-2]
    return data.decode('utf-16-le', 'surrogatepass')


def iso_time(ms: float) -> str:
    """`new Date(ms).toISOString()`: `2026-12-28T14:47:31.000Z`."""

    whole = int(ms)  # a Date drops what is below a millisecond
    seconds, millis = divmod(whole, 1000)
    moment = datetime.datetime(1970, 1, 1, tzinfo=datetime.timezone.utc) + datetime.timedelta(seconds=seconds)
    return moment.strftime('%Y-%m-%dT%H:%M:%S') + f'.{millis:03d}Z'


def parse_time_ms(text: Any) -> float | None:
    """`Date.parse` for the ISO times the sync writes; None where JavaScript would say NaN."""

    if not isinstance(text, str) or not text: return None
    value = text.strip()
    try:
        if re.fullmatch(r'\d{4}-\d{2}-\d{2}', value):
            moment = datetime.datetime.fromisoformat(value).replace(tzinfo=datetime.timezone.utc)
        else:
            moment = datetime.datetime.fromisoformat(value)
            # a time with no zone is local time, to a Date
            if moment.tzinfo is None: moment = moment.astimezone()
    except ValueError:
        return None
    return moment.timestamp() * 1000


def norm(text: str) -> str:
    """A name compared case and spacing aside - the page's `norm`."""

    return js_trim(_SPACES.sub(' ', unicodedata.normalize('NFKC', text).lower()))


def _text(value: Any) -> str:
    """A value that should be text, as text - a damaged entry's null is read as nothing."""

    return value if isinstance(value, str) else ''


def _list(value: Any) -> list:
    return value if isinstance(value, list) else []


def _dict(value: Any) -> dict:
    return value if isinstance(value, dict) else {}

# endregion


# region the page's helpers from bookmarks.ts

MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
_ISO_DATE = re.compile(r'(\d{4})-(\d{2})-(\d{2})', re.ASCII)
_LISTING_DATE = re.compile(f'(\\d{{1,2}})[{JS_SPACE}]+([A-Za-z]{{3}})[a-z]*[{JS_SPACE}]+(\\d{{4}})', re.ASCII)


def date_stamp(text: Any) -> str:
    """The page's `dateStamp`: `14 Dec 2024` or `2024-12-14...` as `2024-12-14`, else ''.

    Not `parse_text.get_date_stamp`, which reads `Updated: ...` and full month names too - the
    page did not, and a release date the page left off must stay off.
    """

    value = js_trim(_text(text))
    if not value: return ''
    iso = _ISO_DATE.match(value)
    if iso: return f'{iso[1]}-{iso[2]}-{iso[3]}'
    listing = _LISTING_DATE.fullmatch(value)
    if not listing: return ''
    month = listing[2].lower()
    if month not in MONTHS: return ''
    return f'{listing[3]}-{MONTHS.index(month) + 1:02d}-{listing[1].rjust(2, "0")}'


_MISSING = object()


def is_complete(work: dict) -> bool:
    """The page's `isComplete`: a total, and that many chapters published - strictly, as `===`."""

    total = work.get('chapters_total', _MISSING)
    published = work.get('chapters_published', _MISSING)
    if total is None: return False
    if total is _MISSING or published is _MISSING: return total is published
    if isinstance(total, bool) or isinstance(published, bool): return total is published
    if _is_number(total) and _is_number(published): return total == published
    return type(total) is type(published) and total == published


def is_work_entry(work: dict) -> bool:
    kind = work.get('bookmark_type')
    return (kind if kind is not None else 'individual work') == 'individual work'

# endregion


SYNC_FOLDER = 'hardcover'
DAILY_NEW_BOOKS = 50
DAY_MS = 24 * 60 * 60 * 1000
# Hardcover's book category for fan fiction (its librarian standards' *Fan Fiction*)
FAN_FICTION = 5
LITERARY_TYPES = {1: 'Fiction', 2: 'Nonfiction'}
READING_FORMATS = {1: 'Physical', 2: 'Audio', 3: 'Physical and audio', 4: 'Ebook'}
# how a book is filed when Hardcover's own fan fiction says nothing: fiction, an ebook
DEFAULT_FILING = {'literary_type_id': 1, 'reading_format_id': 4, 'edition_format': ''}
FILING_SAMPLE = 50
STATUS_READ = 3
READING_STATUSES = [
    {'id': 1, 'label': 'Want to Read'},
    {'id': 2, 'label': 'Currently Reading'},
    {'id': 3, 'label': 'Read'},
    {'id': 4, 'label': 'Paused'},
    {'id': 5, 'label': 'Did Not Finish'},
]
# fields per request, below Hardcover's burst so a request is never refused for its size
BATCH = 8
LOOKUP_CHUNK = 50
# titles asked for in one lookup: a title is not looked up by id, and 50 at once ran past
# Hardcover's 30 seconds a query (a 408), so fewer go at a time, and a lookup that times out
# is split in half until one title is asked alone
TITLE_CHUNK = 10
TIMED_OUT = 408
# marks the journal note the sync wrote, so it never touches the reader's own notes
NOTE_MARK = 'ficfairy'
PRIVACIES = (1, 2, 3)
CREATE_ORDERS = ('recs-rated-newest', 'newest', 'oldest')

DEFAULT_SYNC_OPTIONS: dict = {
    'scope': 'all',
    'onlyNew': False,
    # every fic's book on Hardcover checked again for a description, the category and its series,
    # even one checked before - for books synced before those were filled in, or emptied since
    'recheckBooks': False,
    # an anonymous fic an earlier sync linked to someone else's book unlinked, and what the sync
    # added there taken off - asked for, one sync at a time
    'unlinkAnonymous': False,
    # a book FicFairy makes for a fic still in progress given a release date (its last update on
    # AO3), so Hardcover does not show it as 'planned'
    'datePlanned': True,
    # a book already on Hardcover with no release date, linked to a synced fic, given its last update
    # on AO3 - only when its title and authors are exactly the fic's, each book looked at once
    'backdateExisting': False,
    # only complete works synced: works in progress left out
    'onlyComplete': False,
    # the ticked works unlinked and everything of the reader's on their books taken off Hardcover -
    # status, rating and dates, every journal entry, every list entry and the account's tags - and
    # nothing synced; asked for from the Works tab's Unlink, never saved
    'resetHistory': False,
    'keepBookTags': False,
    'keepJournalTags': False,
    'journalRecTag': True,
    'bookRecTag': True,
    'journalRecName': 'rec',
    'bookRecName': 'rec',
    'workIds': None,
    'useMainList': True,
    'mainList': 'Fanfiction',
    'useRecList': False,
    'recList': 'Fanfiction recs',
    'fandomLists': False,
    'skipFandoms': [],
    # "Import collections as lists": for each chosen collection, its list's name, the collection's
    # description for a new list, and the fics in this sync it holds - worked out by the page
    'collectionLists': False,
    'collectionListWorks': [],
    'journal': True,
    'journalComment': True,
    'journalAo3Tags': False,
    'journalFandoms': True,
    'journalRelationships': False,
    'journalCharacters': False,
    'journalAdditional': False,
    'journalRating': False,
    'useEntryTag': False,
    'entryTag': '',
    'rate': True,
    'status': STATUS_READ,
    'bookmarkTags': True,
    'bookAo3Tags': True,
    'bookFandoms': False,
    'bookRelationships': True,
    'bookCharacters': False,
    'bookAdditional': True,
    'bookRating': True,
    'bookWarnings': True,
    'bookBookmarkTags': True,
    'useBookTags': False,
    'bookCustomTags': '',
    'create': True,
    'createOrder': 'recs-rated-newest',
    'entryPrivacy': 3,
    'journalPrivacy': 3,
    'listPrivacy': 3,
}

# the choices that are one of a few values: anything else is the default, never sent on
_CHOICES = {
    'scope': ('recs', 'all'),
    'createOrder': CREATE_ORDERS,
    'entryPrivacy': PRIVACIES,
    'journalPrivacy': PRIVACIES,
    'listPrivacy': PRIVACIES,
    'status': tuple(s['id'] for s in READING_STATUSES),
}


def read_options(raw: dict | None) -> dict:
    """The page's options for a sync: the defaults, with every value the page sent that has the default's kind.

    Unknown keys are dropped - an older page's `tagExisting` and the like are read by the page's
    own dialog before it sends anything - and a value of the wrong kind keeps the default, so a
    damaged request can never send Hardcover something the page could not have.
    """

    options = {k: (list(v) if isinstance(v, list) else v) for k, v in DEFAULT_SYNC_OPTIONS.items()}
    if not isinstance(raw, dict): return options
    for key, value in raw.items():
        if key not in DEFAULT_SYNC_OPTIONS: continue
        default = DEFAULT_SYNC_OPTIONS[key]
        if key == 'collectionListWorks':
            if isinstance(value, list):
                options[key] = [{'list': js_trim(e['list']), 'works': [w for w in e['works'] if isinstance(w, str)],
                                 'description': e['description'] if isinstance(e.get('description'), str) else ''}
                                for e in value
                                if isinstance(e, dict) and isinstance(e.get('list'), str) and js_trim(e['list'])
                                and isinstance(e.get('works'), list)]
            continue
        if key == 'workIds':
            if value is None: options[key] = None
            elif isinstance(value, list) and all(isinstance(v, str) for v in value): options[key] = list(value)
            continue
        if isinstance(default, bool):
            if isinstance(value, bool): options[key] = value
        elif isinstance(default, int):
            if isinstance(value, int) and not isinstance(value, bool): options[key] = value
        elif isinstance(default, str):
            if isinstance(value, str): options[key] = value
        elif isinstance(default, list):
            if isinstance(value, list) and all(isinstance(v, str) for v in value): options[key] = list(value)
        if key in _CHOICES and options[key] not in _CHOICES[key]: options[key] = default
    return options


def is_sync_file(parsed: Any) -> bool:
    return isinstance(parsed, dict) and js_truthy(parsed.get('account')) and js_truthy(parsed.get('works')) \
        and not isinstance(parsed.get('works'), list)


def sync_file_path(account_id: int) -> str:
    return f'{SYNC_FOLDER}/{js_string(account_id)}.json'


def empty_sync_file(account: dict) -> dict:
    return {'version': 1, 'account': {'id': account['id'], 'username': account['username']},
            'lists': {}, 'authors': {}, 'works': {}}


def read_sync_file(text: str | None, account: dict) -> dict:
    """A sync file read defensively: anything the wrong shape is left out, never a reason to fail."""

    file = empty_sync_file(account)
    if not text: return file
    try:
        raw = json.loads(text)
    except ValueError:
        # a damaged file starts afresh; the next sync finds each fic again by its title
        return file
    if isinstance(raw, dict):
        if isinstance(raw.get('lists'), dict): file['lists'] = raw['lists']
        if isinstance(raw.get('authors'), dict): file['authors'] = raw['authors']
        if isinstance(raw.get('series'), dict): file['series'] = raw['series']
        if isinstance(raw.get('works'), dict):
            for work_id in js_keys(raw['works']):
                work = raw['works'][work_id]
                if isinstance(work, dict) and _is_number(work.get('book_id')): file['works'][work_id] = work
        if isinstance(raw.get('last'), dict): file['last'] = raw['last']
    return file


def book_url(work: dict) -> str:
    return f"{HARDCOVER_SITE}/books/{work['slug']}" if js_truthy(work.get('slug')) else HARDCOVER_SITE


# region what a fic sends

_STAR = re.compile('[\u2b50\u2605]')
_RATING = re.compile(f'([0-9](?:\\.5)?)(?:[{JS_SPACE}]*stars?)?')


def _rating_of(tag: str) -> float | int | None:
    text = js_trim(tag.replace('\ufe0f', '')).lower()
    stars = _STAR.findall(text)
    if stars and js_trim(_STAR.sub('', text)) == '':
        value: float | int = len(stars)
    else:
        match = _RATING.fullmatch(text)
        if not match: return None
        value = js_number(match[1])
    return value if 0.5 <= value <= 5 and value * 2 == round(value * 2) else None


def rating_from_tags(tags: Iterable[str]) -> float | int | str | None:
    """The star rating a bookmark's tags give, as Hardcover takes one; 'conflict' for more than one."""

    found: list = []
    for tag in tags:
        value = _rating_of(_text(tag))
        if value is not None and value not in found: found.append(value)
    if len(found) > 1: return 'conflict'
    return found[0] if found else None


def is_rating_tag(tag: str) -> bool:
    return _rating_of(_text(tag)) is not None


def plain_text(html: Any) -> str:
    """Text with any html taken out - a bookmark comment can be written in html."""

    text = _text(html)
    text = re.sub(r'<\s*br\s*/?>', '\n', text, flags=re.I)
    text = re.sub(f'</p>[{JS_SPACE}]*', '\n\n', text, flags=re.I)
    text = re.sub(r'<[^>]+>', '', text)
    for entity, char in (('&nbsp;', ' '), ('&lt;', '<'), ('&gt;', '>'), ('&quot;', '"'), ('&#39;', "'"), ('&amp;', '&')):
        text = text.replace(entity, char)
    text = re.sub(r'\n{3,}', '\n\n', text)
    return js_trim(text)


# what AO3 shows in place of the summary of a work in a collection marked Unrevealed - not the fic's
UNREVEALED_SUMMARY = 'This is part of an ongoing challenge and will be revealed soon!'


def description_for(work: dict) -> str:
    """A made book's description: the summary, a blank line, then `(<fandoms> fanfiction)`."""

    fandoms = ', '.join(js_string(f) if f is not None else '' for f in _list(work.get('fandoms')))
    summary = plain_text(work.get('summary') or '')
    if norm(summary) == norm(UNREVEALED_SUMMARY): summary = ''
    tail = f'({fandoms} fanfiction)' if fandoms else '(Fanfiction)'
    return f'{summary}\n\n{tail}' if summary else tail


def _commonest(values: list, fallback: Any) -> Any:
    counts: dict = {}
    for value in values:
        if value is None or value == '': continue
        counts[value] = counts.get(value, 0) + 1
    best, most = fallback, 0
    for value, count in counts.items():
        if count > most: best, most = value, count
    return best


def filing_from(books: list) -> dict:
    """How fan fiction is filed on Hardcover, read off the books already in its Fan Fiction category."""

    editions = [e for book in books for e in _list(book.get('editions')) if isinstance(e, dict)]
    return {
        'literary_type_id': _commonest([b.get('literary_type_id') for b in books], DEFAULT_FILING['literary_type_id']),
        'reading_format_id': _commonest([e.get('reading_format_id') for e in editions], DEFAULT_FILING['reading_format_id']),
        'edition_format': _commonest([js_trim(e['edition_format']) if isinstance(e.get('edition_format'), str) else ''
                                      for e in editions], DEFAULT_FILING['edition_format']),
    }


def is_spoiler(payload: dict, tag: str) -> bool:
    """Whether a tag goes up as a spoiler: only the reader's own bookmark tags do."""

    return any(norm(s) == norm(tag) for s in payload.get('spoilers') or [])


def _status_word(status: int) -> str:
    if status == STATUS_READ: return 'read'
    label = next((s['label'] for s in READING_STATUSES if s['id'] == status), None)
    return label.lower() if label else 'status'


def same_once(tags: Iterable[Any]) -> list[str]:
    """Each tag once, case and spacing aside, in the order given."""

    seen: set[str] = set()
    out: list[str] = []
    for tag in tags:
        tag = js_trim(_text(tag))
        if tag and norm(tag) not in seen:
            seen.add(norm(tag))
            out.append(tag)
    return out


EVERY_FIC_TAG = {'fandoms': True, 'relationships': True, 'characters': True, 'additional': True, 'rating': True}
NO_KINDS = {'fandoms': False, 'relationships': False, 'characters': False, 'additional': False, 'rating': False}


def fic_tags_of(work: dict, kinds: dict | None = None) -> list[str]:
    """A fic's own AO3 tags of the kinds asked for, in AO3's order, each once."""

    if kinds is None: kinds = {**EVERY_FIC_TAG, 'rating': False}
    tags = work.get('tags')
    t = tags if isinstance(tags, dict) else {}
    rating = t.get('rating')
    found: list = []
    if kinds['rating']: found += [rating if rating is not None else '', *_list(t.get('categories'))]
    if kinds['fandoms']: found += _list(work.get('fandoms'))
    if kinds['relationships']: found += _list(t.get('relationships'))
    if kinds['characters']: found += _list(t.get('characters'))
    if kinds['additional']: found += _list(t.get('additional'))
    return same_once(found)


def book_kinds(o: dict) -> dict:
    if not js_truthy(o.get('bookAo3Tags')): return dict(NO_KINDS)
    return {'fandoms': o['bookFandoms'], 'relationships': o['bookRelationships'], 'characters': o['bookCharacters'],
            'additional': o['bookAdditional'], 'rating': o['bookRating']}


def journal_kinds(o: dict) -> dict:
    if o.get('journalAo3Tags') is False: return dict(NO_KINDS)
    return {'fandoms': o.get('journalFandoms') is not False, 'relationships': o['journalRelationships'],
            'characters': o['journalCharacters'], 'additional': o['journalAdditional'], 'rating': o['journalRating']}


def _any_kind(kinds: dict) -> bool:
    return any(js_truthy(v) for v in kinds.values())


def _rec_tag(name: Any) -> list[str]:
    tag = js_trim(name if isinstance(name, str) else 'rec')
    return [tag] if tag else []


def typed_tags(text: Any) -> list[str]:
    """Tags typed comma separated, each once."""

    return same_once(_text(text).split(','))


def _trimmed(text: Any) -> str:
    return js_trim(_text(text))


def payload_for(work: dict, options: dict) -> dict:
    """What one fic sends: its rating, journal entry, tags, lists and book tags - the page's `payloadFor`."""

    bookmark_tags = _list(work.get('bookmark_tags'))
    rated = rating_from_tags(bookmark_tags) if js_truthy(options.get('rate')) else None
    # the reader's own bookmark tags: a rating and rec are said elsewhere, so they are never copied
    bookmarked = [t for t in bookmark_tags
                  if isinstance(t, str) and not is_rating_tag(t) and js_trim(t) and js_trim(t).lower() != 'rec']
    journal_tags = journal_kinds(options)
    book = book_kinds(options)
    # what the reader chose to put on a journal entry - any of it makes the fic one
    custom = typed_tags(options['entryTag']) if js_truthy(options.get('useEntryTag')) else []
    chosen = [*fic_tags_of(work, {**journal_tags, 'fandoms': False}), *(bookmarked if js_truthy(options.get('bookmarkTags')) else [])]
    rec = js_truthy(work.get('bookmark_rec'))
    # fandoms and rec go on every entry made, when chosen, but never make one on their own
    tags = [*custom, *(_list(work.get('fandoms')) if js_truthy(journal_tags['fandoms']) else []),
            *(_rec_tag(options.get('journalRecName')) if rec and options.get('journalRecTag') is not False else []), *chosen]
    lists: list[str] = []
    if js_truthy(options.get('useMainList')) and _trimmed(options.get('mainList')): lists.append(_trimmed(options['mainList']))
    if js_truthy(options.get('fandomLists')):
        skipped = {norm(_text(f)) for f in options.get('skipFandoms') or []}
        lists += [f for f in _list(work.get('fandoms')) if norm(_text(f)) not in skipped]
    if rec and js_truthy(options.get('useRecList')) and _trimmed(options.get('recList')): lists.append(_trimmed(options['recList']))
    if js_truthy(options.get('collectionLists')):
        lists += [e['list'] for e in options.get('collectionListWorks') or [] if work.get('id') in e['works']]
    # the comment is the journal entry's text - the summary already went up with the fic's book
    comment = plain_text(work.get('bookmark_notes') or '')
    text = comment if js_truthy(options.get('journalComment')) else ''
    # a journal entry only for a fic with something chosen to put in it
    journal = js_truthy(options.get('journal')) and (bool(js_trim(text)) or len(chosen) > 0 or len(custom) > 0)
    on_book = [
        *fic_tags_of(work, book),
        *(bookmarked if js_truthy(options.get('bookBookmarkTags')) else []),
        *(typed_tags(options['bookCustomTags']) if js_truthy(options.get('useBookTags')) else []),
        *(_rec_tag(options.get('bookRecName')) if js_truthy(options.get('bookRecTag')) and rec else []),
    ]
    # a bookmark tag that is also one of the fic's AO3 tags, or a tag the reader typed, is not a spoiler
    not_spoilers = {norm(t) for t in [
        *fic_tags_of(work, EVERY_FIC_TAG),
        *typed_tags(options.get('entryTag')),
        *typed_tags(options.get('bookCustomTags')),
        *_rec_tag(options.get('journalRecName')),
        *_rec_tag(options.get('bookRecName')),
    ]}
    work_tags = work.get('tags') if isinstance(work.get('tags'), dict) else {}
    # an Explicit rating is a content warning too; "No Archive Warnings Apply" says there is none to give
    explicit = ['Explicit'] if re.fullmatch('explicit', _text(work_tags.get('rating')), re.I) else []
    warnings = same_once([*explicit, *(w for w in _list(work.get('warnings'))
                                       if not re.match('no archive warnings', _text(w), re.I))]) \
        if js_truthy(options.get('bookWarnings')) else []
    unique_lists: list[str] = []
    for name in lists:
        if name not in unique_lists: unique_lists.append(name)
    wants_book_tags = _any_kind(book) or len(warnings) > 0 or js_truthy(options.get('bookBookmarkTags')) \
        or js_truthy(options.get('useBookTags')) or js_truthy(options.get('bookRecTag'))
    return {
        'bookWarnings': warnings,
        'spoilers': [t for t in same_once(bookmarked) if norm(t) not in not_spoilers],
        'rating': rated if _is_number(rated) else None,
        'ratingConflict': rated == 'conflict',
        'entry': text if journal else None,
        # each tag once, case aside - Hardcover would read Fluff and fluff as the one tag
        'tags': same_once(tags),
        'lists': unique_lists,
        # the book's tags; None when none of them is asked for
        'bookTags': same_once(on_book) if wants_book_tags else None,
    }


def fingerprint(value: Any) -> str:
    """A short, steady fingerprint - FNV-1a, 32 bits, over JSON.stringify's UTF-16 code units, as the page made them."""

    data = js_stringify(value).encode('utf-16-le', 'surrogatepass')
    hashed = 0x811C9DC5
    for i in range(0, len(data), 2):
        hashed ^= data[i] | (data[i + 1] << 8)
        hashed = (hashed * 0x01000193) & 0xFFFFFFFF
    return f'{hashed:08x}'


def _keeps_journal_tags(options: dict) -> bool:
    return js_truthy(options.get('keepJournalTags')) and not js_truthy(options.get('onlyNew'))


def _keeps_book_tags(options: dict) -> bool:
    return js_truthy(options.get('keepBookTags')) and not js_truthy(options.get('onlyNew'))


def _spoiler_marks(payload: dict, tags: list[str]) -> list[list[str]]:
    marked = [t for t in tags if is_spoiler(payload, t)]
    return [marked] if marked else []


def _book_print(payload: dict) -> Any:
    tags = payload['bookTags'] if payload['bookTags'] is not None else []
    extra = [*_spoiler_marks(payload, tags), *([{'warnings': payload['bookWarnings']}] if payload.get('bookWarnings') else [])]
    return [tags, *extra] if extra else tags


def field_prints(payload: dict, options: dict) -> dict:
    """A fingerprint of each field a fic sends - keys and order as the page wrote them, or every fic is resent."""

    prints = {
        'rating': fingerprint(payload['rating']),
        # private notes were taken out (Hardcover shows them nowhere); kept as they always printed
        # when unasked, so a fic synced before is not sent again for it
        'notes': fingerprint(None),
        'privacy': fingerprint(options['entryPrivacy']),
        'journal': fingerprint(None if payload['entry'] is None else
                               [payload['entry'], payload['tags'], options['journalPrivacy'], *_spoiler_marks(payload, payload['tags'])]),
        'lists': fingerprint([payload['lists'], options['listPrivacy']]),
    }
    # only when asked for: a new key would change every fic's fingerprint and send them all again
    if payload['bookTags'] is not None: prints['ficTags'] = fingerprint(_book_print(payload))
    # Read, as every sync before the choice was, adds nothing - or every fic would be sent again
    status = options.get('status')
    if (status if status is not None else STATUS_READ) != STATUS_READ: prints['status'] = fingerprint(status)
    # tags held back from fics already on the profile: turning that off again looks at every fic once more
    if _keeps_journal_tags(options): prints['heldJournalTags'] = 'held'
    if _keeps_book_tags(options): prints['heldBookTags'] = 'held'
    return prints

# endregion


# region which fics, in which order

def works_to_sync(works: Iterable[dict], options: dict) -> list[dict]:
    """The works a sync covers: indexed works with a number, recs only when asked, or those ticked."""

    ticked = set(options['workIds']) if options.get('workIds') is not None else None
    return [w for w in works
            if js_truthy(w.get('id')) and is_work_entry(w) and not js_truthy(w.get('placeholder'))
            and not js_truthy(w.get('unindexed')) and not js_truthy(w.get('error'))
            and ((w['id'] in ticked) if ticked is not None else (options.get('scope') == 'all' or js_truthy(w.get('bookmark_rec'))))
            and (not js_truthy(options.get('onlyComplete')) or is_complete(w))]


def fandoms_among(works: list[dict]) -> list[dict]:
    """Every fandom among the fics a sync covers, with how many of them are in it - the most first."""

    counts: dict[str, dict] = {}
    for work in works:
        names: list[str] = []
        for fandom in _list(work.get('fandoms')):
            name = js_trim(_text(fandom))
            if name and name not in names: names.append(name)
        for name in names:
            entry = counts.setdefault(norm(name), {'name': name, 'count': 0})
            entry['count'] += 1
    # localeCompare, near enough: case aside first
    return sorted(counts.values(), key=lambda e: (-e['count'], e['name'].casefold(), e['name']))


def same_list_name(a: str, b: str) -> bool:
    return norm(a) == norm(b)


def _compare(a: str, b: str) -> int:
    # localeCompare: the dates compared are digits, spaces, hyphens and month names, which it orders as plain text does
    return (a > b) - (a < b)


def creation_order(works: list[dict], options: dict) -> list[dict]:
    """The order fics are worked through: which get one of the day's new books first, and whose entries go in first."""

    def bookmarked(w: dict) -> str:
        value = w.get('date_bookmarked')
        return value if js_truthy(value) and isinstance(value, str) else ''

    def by_date(a: dict, b: dict) -> int:
        return _compare(bookmarked(b), bookmarked(a))

    order = options.get('createOrder')
    if order == 'oldest': return sorted(works, key=functools.cmp_to_key(lambda a, b: by_date(b, a)))
    if order == 'newest': return sorted(works, key=functools.cmp_to_key(by_date))

    def rated(w: dict) -> int:
        return 1 if _is_number(rating_from_tags(_list(w.get('bookmark_tags')))) else 0

    def first(a: dict, b: dict) -> int:
        return (int(js_truthy(b.get('bookmark_rec'))) - int(js_truthy(a.get('bookmark_rec')))) \
            or (rated(b) - rated(a)) or by_date(a, b)

    return sorted(works, key=functools.cmp_to_key(first))

# endregion


# region GraphQL literals

class _Undefined:
    """A key left out of a value written into a query, as JavaScript's undefined is."""


UNDEFINED = _Undefined()


def gql(value: Any) -> str:
    """A value written into a query - keys bare, strings escaped - for aliased batches."""

    if value is None or value is UNDEFINED: return 'null'
    if isinstance(value, str): return js_stringify(value)
    if value is True: return 'true'
    if value is False: return 'false'
    if _is_number(value): return js_number_text(value)
    if isinstance(value, (list, tuple)): return '[' + ', '.join(gql(v) for v in value) + ']'
    named = {js_string(k) if not isinstance(k, str) else k: v for k, v in value.items()}
    return '{' + ', '.join(f'{k}: {gql(named[k])}' for k in js_keys(named) if named[k] is not UNDEFINED) + '}'


def _describe(error: BaseException) -> str:
    return str(error)


def _chunks(items: list, size: int) -> list[list]:
    return [items[i:i + size] for i in range(0, len(items), size)]


class _Batch:
    """Mutations sent `BATCH` to a request, each an aliased field - each still counted by Hardcover."""

    def __init__(self, api: Any):
        self.api = api
        self.ops: list[tuple[str, Callable[[dict | None, str], None]]] = []

    def add(self, field: str, done: Callable[[dict | None, str], None]) -> None:
        self.ops.append((field, done))
        if len(self.ops) >= BATCH: self.flush()

    def flush(self) -> None:
        while self.ops:
            ops, self.ops = self.ops[:BATCH], self.ops[BATCH:]
            query = 'mutation { ' + ' '.join(f'm{i}: {field}' for i, (field, _) in enumerate(ops)) + ' }'
            try:
                data = self.api.query(query, {}, len(ops))
            except HardcoverStopped:
                raise
            except Exception as error:
                # one refused field fails the request: send each alone, so the others still land
                if len(ops) == 1: ops[0][1](None, _describe(error))
                else:
                    for op in ops: self._one(op)
                continue
            for i, (_, done) in enumerate(ops):
                answer = data.get(f'm{i}') if isinstance(data, dict) else None
                done(answer if isinstance(answer, dict) else None, '')

    def _one(self, op: tuple[str, Callable[[dict | None, str], None]]) -> None:
        field, done = op
        try:
            data = self.api.query(f'mutation {{ m0: {field} }}')
        except HardcoverStopped:
            raise
        except Exception as error:
            done(None, _describe(error))
            return
        answer = data.get('m0') if isinstance(data, dict) else None
        done(answer if isinstance(answer, dict) else None, '')

# endregion


def is_anonymous(work: dict) -> bool:
    """A fic AO3 shows as Anonymous - which it may have become since its book was made."""

    names = [n for n in (norm(_text(a)) for a in _list(work.get('authors'))) if n]
    return bool(names) and all(n == norm('Anonymous') for n in names)


# fewer words than this and a fic is never linked to or made into a book on Hardcover
MIN_WORDS = 100


PODFIC_TITLE_MARKS = ('podfic of', '[podfic]', '(podfic')


def is_podfic(work: dict) -> bool:
    """Whether a fic is a podfic: a tag named Podfic, of any kind, or a title saying so - any case."""

    title = js_string(work.get('title') or '').lower()
    if any(mark in title for mark in PODFIC_TITLE_MARKS): return True
    tags = work.get('tags') if isinstance(work.get('tags'), dict) else {}
    names = [*_list(work.get('fandoms')), *_list(work.get('warnings'))]
    for value in tags.values():
        names.extend(_list(value) if isinstance(value, list) else [value])
    return any(isinstance(n, str) and n.strip().lower() == 'podfic' for n in names)


def is_too_short(work: dict) -> bool:
    """Whether AO3 counts fewer than MIN_WORDS words for a fic - a fic with no count is not."""

    words = work.get('words')
    if isinstance(words, str): words = words.replace(',', '').strip()
    try:
        return int(words) < MIN_WORDS
    except (TypeError, ValueError):
        return False


# a new book Hardcover would not file at once is tried again before the sync ends: once per wait (seconds)
FILING_WAITS = (10, 30, 60)


def book_problem(dto: dict) -> str:
    """What is wrong with a book about to be sent to Hardcover, or '' when nothing is: it needs a title and an author."""

    if not norm(_text(dto.get('title'))): return 'it has no title'
    contributions = _list(dto.get('contributions'))
    if not contributions or not all(js_truthy(_get(c, 'author_id')) for c in contributions): return 'it has no author'
    return ''


def has_title(work: dict) -> bool:
    """Whether the fic has a title - an unrevealed one has none until AO3 reveals it."""

    return bool(norm(_text(work.get('title'))))


def _only_anonymous(authors: Iterable[str]) -> bool:
    """No author named but Anonymous - or none at all."""

    return all(n == norm('Anonymous') for n in (norm(_text(a)) for a in authors) if n)


def same_book(title: str, authors: Iterable[str], work: dict) -> bool:
    """The same fic: the same title, and an author in common (or neither has one).

    An anonymous fic matches only a book of its title by Anonymous (the kind FicFairy makes for one)
    or by no one (the kind it made before). A book naming anyone else may be a published book that
    shares the title, so it is never taken for the fic.
    """

    # a fic with no title (unrevealed) is never taken for a book
    if not has_title(work) or norm(_text(title)) != norm(_text(work.get('title'))): return False
    # never a published book that merely shares its title: an anonymous fic is taken only for a book
    # by Anonymous, or by no one (the kind FicFairy made for one before it named Anonymous)
    if is_anonymous(work): return _only_anonymous(authors)
    mine = {n for n in (norm(_text(a)) for a in _list(work.get('authors'))) if n}
    theirs = [n for n in (norm(_text(a)) for a in authors) if n]
    if not mine or not theirs: return not mine and not theirs
    return any(name in mine for name in theirs)


def exact_match(title: str, authors: Iterable[str], work: dict) -> bool:
    """The same title and exactly the fic's authors, case and spacing aside - no more, no fewer."""

    if not has_title(work) or norm(_text(title)) != norm(_text(work.get('title'))): return False
    mine = {n for n in (norm(_text(a)) for a in _list(work.get('authors'))) if n}
    theirs = {n for n in (norm(_text(a)) for a in authors) if n}
    return bool(mine) and mine == theirs


def _rows(data: Any, key: str) -> list:
    """A list Hardcover answered with, or none."""

    return _list(data.get(key)) if isinstance(data, dict) else []


def _get(value: Any, *path: str) -> Any:
    """`value?.a?.b`: None wherever the chain breaks."""

    for key in path:
        if not isinstance(value, dict): return None
        value = value.get(key)
    return value


class HardcoverSync:
    """One sync. Built per run and thrown away: it holds the library store, the API and the file."""

    def __init__(self, api: Any, store: Any, account: dict, options: dict, report: Any, now: Callable[[], float] = time.time):
        self.api = api
        self.store = store
        self.account = account
        self.options = options
        self.report = report
        self._now = now
        self.file: dict | None = None
        self.filing: dict | None = None
        # works whose book this sync made - filed already, so never looked at again in the same sync
        self.made_now: set[str] = set()
        # works Hardcover timed out looking for: neither found nor known to be missing, so no book is made for them
        self.unlooked: set[str] = set()
        # new books Hardcover would not file as Fan Fiction yet, by work: tried again before the sync ends
        self.unfiled: dict = {}
        self._warning_category: str | None = None
        # every request Hardcover refused, in the sync's log with its status and what Hardcover said
        api.on_failure = self.report.line

        # Hardcover asking us to slow down can hold a sync a minute or more: said, so it never looks stuck
        def waiting(seconds: Any) -> None:
            words = js_number_text(seconds) if _is_number(seconds) else js_string(seconds)
            self.report.line(f'Hardcover asked FicFairy to slow down - waiting {words} seconds before carrying on.')
            self._stage(f'Waiting {words} seconds - Hardcover asked FicFairy to slow down')

        api.on_waiting = waiting
        self.result: dict = {
            'at': iso_time(self._ms()),
            'finished': False,
            'considered': 0,
            'unchanged': 0,
            'skipped': 0,
            'skippedIds': [],
            'made': 0,
            'updated': 0,
            'booksMade': 0,
            'addedIds': [],
            'updatedIds': [],
            'booksMadeIds': [],
            'describedIds': [],
            'filedIds': [],
            'seriesAddedIds': [],
            'limitReached': False,
            'waiting': [],
            'failures': [],
            'ratingConflicts': [],
            'notFiled': [],
        }

    def _ms(self) -> float:
        return self._now() * 1000

    @property
    def summary(self) -> dict:
        return self.result

    @property
    def sync_file(self) -> dict | None:
        return self.file

    @property
    def status(self) -> int:
        """The status every fic is set to - Read for options saved before the choice."""

        chosen = self.options.get('status')
        return chosen if any(s['id'] == chosen for s in READING_STATUSES) and not isinstance(chosen, bool) else STATUS_READ

    def _stage(self, label: str) -> None:
        """A step with no count to show yet - the bar moves to it at once, so a slow request never looks stuck."""

        self.report.progress(0, 0, label)

    def run(self, index: Iterable[dict]) -> dict:
        say = self.report.line
        self._stage('Reading what was synced before')
        self.file = read_sync_file(self.store.read(sync_file_path(self.account['id'])), self.account)
        self.file['account'] = {'id': self.account['id'], 'username': self.account['username']}
        try:
            if js_truthy(self.options.get('resetHistory')):
                # only the works asked for, whatever else is chosen - nothing is synced
                asked = set(_list(self.options.get('workIds')))
                works = [w for w in index if isinstance(w, dict) and w.get('id') in asked]
                self.result['considered'] = len(works)
                self.result['resetIds'] = []
                self._reset_history(works)
                self.result['finished'] = True
                return self.result
            works = works_to_sync(index, self.options)
            self.result['considered'] = len(works)
            say(f"{len(works)} fics to sync with Hardcover as {self.account['username']}.")

            if js_truthy(self.options.get('unlinkAnonymous')): self._unlink_wrong_books(works)
            # a fic AO3 has not revealed yet has no title: any book of no title would be taken for it,
            # and every such fic for the same one - so it waits until AO3 shows its title
            untitled = [w for w in works if not has_title(w)]
            if untitled:
                works = [w for w in works if has_title(w)]
                for w in untitled:
                    self.result['waiting'].append({'id': w['id'], 'title': w.get('title'), 'error': 'no title on AO3 yet (unrevealed)'})
                n = len(untitled)
                say(f"{n} {'fic has' if n == 1 else 'fics have'} no title on AO3 yet (unrevealed) - left out until AO3 shows {'its' if n == 1 else 'their'} title.")
            # a fic of a few words (a placeholder, a note, a drabble's stub) is not worth a book on Hardcover:
            # never linked or made, and one linked before is left as it is
            short = [w for w in works if is_too_short(w)]
            if short:
                works = [w for w in works if not is_too_short(w)]
                for w in short:
                    self.result['waiting'].append({'id': w['id'], 'title': w.get('title'), 'error': f'under {MIN_WORDS} words'})
                n = len(short)
                say(f"{n} {'fic has' if n == 1 else 'fics have'} under {MIN_WORDS} words - left out, never linked to or added as a book on Hardcover.")
            # a podfic is a recording of a fic, not a book of its own
            podfics = [w for w in works if is_podfic(w)]
            if podfics:
                works = [w for w in works if not is_podfic(w)]
                for w in podfics:
                    self.result['waiting'].append({'id': w['id'], 'title': w.get('title'), 'error': 'a podfic'})
                n = len(podfics)
                say(f"{n} {'fic is a podfic' if n == 1 else 'fics are podfics'} - left out, never linked to or added as a book on Hardcover.")
            self._fill_slugs()
            payloads = {w['id']: payload_for(w, self.options) for w in works}
            for work in works:
                if payloads[work['id']]['ratingConflict']:
                    self.result['ratingConflicts'].append({'id': work['id'], 'title': work.get('title'), 'error': 'more than one rating tag'})
                    rating_tags = ', '.join(t for t in _list(work.get('bookmark_tags')) if is_rating_tag(t))
                    say(f"work {work['id']}: more than one rating tag ({rating_tags}) - no rating sent")

            # asked to add only what is new: a fic already on the profile is left exactly as it is
            found: dict | None = None
            candidates = works
            if js_truthy(self.options.get('onlyNew')) and works:
                found = self._find_books(works)
                self._stage('Checking which fics are already on your Hardcover')
                book_ids: list = []
                for book in found.values():
                    if book['id'] not in book_ids: book_ids.append(book['id'])
                there = self._on_profile(book_ids)
                candidates = [w for w in works if not (w['id'] in found and found[w['id']]['id'] in there)]
                kept = {id(w) for w in candidates}
                self.result['skippedIds'] = [w['id'] for w in works if id(w) not in kept]
                self.result['skipped'] = len(self.result['skippedIds'])
                if self.result['skipped']: say(f"{self.result['skipped']} skipped (already in your Hardcover).")

            # a fic whose book is known and whose data has not changed costs nothing
            def changed(w: dict) -> bool:
                known = self.file['works'].get(w['id'])
                return not js_truthy(known) or known.get('sent') != fingerprint(field_prints(payloads[w['id']], self.options))

            todo = [w for w in candidates if changed(w)]
            self.result['unchanged'] = len(candidates) - len(todo)
            if self.result['unchanged']: say(f"{self.result['unchanged']} fics unchanged since they were last synced - passed over.")
            if not todo:
                self._fill_descriptions(candidates, set())
                self.result['finished'] = True
                return self.result

            books = found if found is not None else self._find_books(todo)
            for work in todo:
                if work['id'] in self.unlooked:
                    self._fail(work, 'Hardcover timed out looking for it - try syncing again')
            missing = [w for w in todo if w['id'] not in books and w['id'] not in self.unlooked]
            if missing: self._make_books(missing, books)

            # profile entries go in the same order fics are added in, so a sync stopped part-way has done the ones that matter most
            ready = [w for w in creation_order(todo, self.options) if w['id'] in books]
            self._sync_entries(ready, books, payloads)
            self._fill_descriptions(candidates, {w['id'] for w in todo})
            self._file_unfiled()
            # the last chance in this sync for a new book's page address - asked only if one is missing
            self._fill_slugs()
            self.result['finished'] = True
            return self.result
        except HardcoverStopped:
            say('Stopped. Everything synced so far is kept.')
            return self.result
        finally:
            self.file['last'] = self.result
            self._save()

    # region finding and making books

    def _unlink_wrong_books(self, works: list[dict]) -> None:
        """An anonymous fic linked to a book that names an author is unlinked, and the reader's whole entry on that book taken off.

        Such a book may be a published book that merely shares the fic's title (an earlier sync
        took one for the fic). Asked for (`unlinkAnonymous`), everything of the reader's on that
        book goes, at the owner's request: the profile entry (its status, rating and dates), every
        journal entry, and the sync's list entries. A book another fic is still linked to is only
        unlinked, never cleared. The fic is then synced afresh, and is found again or given a book
        by Anonymous. A book this account made for the fic is never looked at.
        """

        # an unrevealed fic's book is wrong whoever made it - FicFairy itself once made blank ones for them
        suspects = [w for w in works if js_truthy(_get(self.file['works'].get(w['id']), 'book_id'))
                    and (not has_title(w)
                         or (is_anonymous(w) and not js_truthy(_get(self.file['works'].get(w['id']), 'created_at'))))]
        if not suspects: return
        self._stage('Checking the books linked to anonymous fics')
        wrong: list[dict] = []
        titles: dict = {}
        for group in _chunks(suspects, LOOKUP_CHUNK):
            ids: list = []
            for w in group:
                if self.file['works'][w['id']]['book_id'] not in ids: ids.append(self.file['works'][w['id']]['book_id'])
            data = self.api.query(
                'query ($ids: [Int!]) { books(where: {id: {_in: $ids}}) { id title contributions { author { name } } } }',
                {'ids': ids},
            )
            named = set()
            for b in _rows(data, 'books'):
                names = [_text(_get(c, 'author', 'name')) for c in _list(b.get('contributions'))]
                if _only_anonymous(names): continue
                named.add(b.get('id'))
                # said in the log as the book's title and authors, so the reader can find it on Hardcover
                titles[b.get('id')] = f"{js_string(b.get('title') or 'an untitled book')} by {', '.join(n for n in names if n)}"
            # an unrevealed fic has no title to be any book's: whatever it was linked to is wrong
            wrong += [w for w in group if self.file['works'][w['id']]['book_id'] in named or not has_title(w)]
            for b in _rows(data, 'books'):
                if b.get('id') not in titles:
                    names = [_text(_get(c, 'author', 'name')) for c in _list(b.get('contributions'))]
                    titles[b.get('id')] = f"{js_string(b.get('title') or 'an untitled book')} by {', '.join(n for n in names if n) or 'no one'}"
        if not wrong: return
        self.report.line(f"{len(wrong)} anonymous or unrevealed {'fic was' if len(wrong) == 1 else 'fics were'} linked to the wrong book on Hardcover - unlinking, and taking your entry off {'that book' if len(wrong) == 1 else 'those books'}.")
        wrong_ids = {w['id'] for w in wrong}
        books: dict = {}
        for w in wrong: books.setdefault(self.file['works'][w['id']]['book_id'], []).append(w)
        # a book a fic not being unlinked is still linked to keeps the reader's entry - only the link goes
        kept = {r.get('book_id') for k, r in self.file['works'].items() if k not in wrong_ids}
        clear = [b for b in books if b not in kept]
        entries: dict = {}
        notes: dict = {}
        for ids in _chunks(clear, LOOKUP_CHUNK):
            entries.update(self._user_books(ids))
            data = self.api.query(
                'query ($me: Int!, $ids: [Int!]) { reading_journals(where: {user_id: {_eq: $me}, book_id: {_in: $ids}}, limit: 1000) { id book_id event } }',
                {'me': self.account['id'], 'ids': ids},
            )
            for row in _rows(data, 'reading_journals'): notes.setdefault(row.get('book_id'), []).append(row.get('id'))
        batch = _Batch(self.api)
        for book_id, linked in books.items():
            failures: list[str] = []
            removed: list[str] = []

            def done(what: str) -> Callable[[dict | None, str], None]:
                def said(result: dict | None, error: str) -> None:
                    if error or not js_truthy(_get(result, 'id')): failures.append(f"{what}: {error or 'not removed'}")
                    else: removed.append(what)
                return said

            if book_id in clear:
                entry = entries.get(book_id)
                if entry and js_truthy(entry.get('id')):
                    batch.add(f"delete_user_book(id: {js_string(entry['id'])}) {{ id }}", done('profile entry (status, rating and dates)'))
                for note_id in notes.get(book_id, []):
                    if js_truthy(note_id): batch.add(f"delete_reading_journal(id: {js_string(note_id)}) {{ id }}", done('journal entries'))
                for w in linked:
                    record = self.file['works'][w['id']]
                    for key in js_keys(record.get('list_books') or {}):
                        batch.add(f"delete_list_book(id: {js_string(record['list_books'][key])}) {{ id }}", done('list entries'))
            batch.flush()
            if book_id in clear and not failures and book_id in self._user_books([book_id]):
                # Hardcover answered the delete, but the entry is still there: kept, to be tried again
                failures.append('Hardcover said your entry was removed, but it is still on your profile')
            for w in linked:
                if failures:
                    # kept as it is, to be tried again on the next sync
                    self.report.line(f"work {w['id']}: could not take your entry off the wrong book, {titles.get(book_id, 'book ' + js_string(book_id))} ({'; '.join(dict.fromkeys(failures))}) - tried again on the next sync")
                    continue
                self.file['works'].pop(w['id'], None)
                if book_id not in clear: what = 'another fic is still linked to it, so your entry was left'
                else: what = ', '.join(dict.fromkeys(removed)) or 'nothing of yours was on it'
                if not has_title(w):
                    self.report.line(f"work {w['id']}: no title on AO3 yet (unrevealed), but linked to {titles.get(book_id, 'book ' + js_string(book_id))} on Hardcover - unlinked ({what}); it is synced once AO3 shows its title")
                else:
                    self.report.line(f"work {w['id']}: anonymous, but linked to {titles.get(book_id, 'book ' + js_string(book_id))} on Hardcover - unlinked ({what}); it is linked to a book by Anonymous instead")
        self._save()

    def _reset_history(self, works: list[dict]) -> None:
        """Unlinked, with everything of the reader's on each fic's book taken off Hardcover - asked for, per fic.

        The profile entry (status, rating and dates), every journal entry of the reader's on the book
        (status events too), every entry on the reader's lists, and the account's tags on the book
        (its content warnings among them). The book itself stays: it is Hardcover's, and others may
        read it. A book another fic not being reset is still linked to is only unlinked. Anything that
        will not go - or an entry still on the profile when read back - keeps the link, so the reader
        can try again.
        """

        say = self.report.line
        linked = [w for w in works if js_truthy(_get(self.file['works'].get(w['id']), 'book_id'))]
        for w in works:
            if w not in linked: say(f"work {w['id']}: not linked to Hardcover - nothing to reset")
        if not linked:
            self._save()
            return
        n = len(linked)
        say(f"Resetting {n} {'fic' if n == 1 else 'fics'} on Hardcover: your status, rating, journal entries, list entries and tags on {'its book' if n == 1 else 'their books'} are taken off, and the link in FicFairy forgotten.")
        self._stage('Reading your entries on Hardcover')
        ids = {w['id'] for w in linked}
        books: dict = {}
        for w in linked: books.setdefault(self.file['works'][w['id']]['book_id'], []).append(w)
        # a book a fic not being reset is still linked to keeps the reader's entry - only the link goes
        kept = {r.get('book_id') for k, r in self.file['works'].items() if k not in ids}
        clear = [b for b in books if b not in kept]
        entries: dict = {}
        notes: dict = {}
        listed: dict = {}
        tagged: set = set()
        for group in _chunks(clear, LOOKUP_CHUNK):
            entries.update(self._user_books(group))
            data = self.api.query(
                'query ($me: Int!, $ids: [Int!]) { reading_journals(where: {user_id: {_eq: $me}, book_id: {_in: $ids}}, limit: 1000) { id book_id event } }',
                {'me': self.account['id'], 'ids': group},
            )
            for row in _rows(data, 'reading_journals'): notes.setdefault(row.get('book_id'), []).append(row.get('id'))
            data = self.api.query(
                'query ($me: Int!, $ids: [Int!]) { list_books(where: {book_id: {_in: $ids}, list: {user_id: {_eq: $me}}}, limit: 1000) { id book_id } }',
                {'me': self.account['id'], 'ids': group},
            )
            for row in _rows(data, 'list_books'): listed.setdefault(row.get('book_id'), []).append(row.get('id'))
            data = self.api.query(
                'query ($me: Int!, $ids: [bigint!]) { taggings(where: {user_id: {_eq: $me}, taggable_type: {_eq: "Book"}, taggable_id: {_in: $ids}}, limit: 1000) { taggable_id } }',
                {'me': self.account['id'], 'ids': group},
            )
            for row in _rows(data, 'taggings'): tagged.add(js_number(row.get('taggable_id')))
        # the sync's own list entries, which the reader's lists were read for already - kept in case the read missed one
        for book_id in clear:
            for w in books[book_id]:
                for key in js_keys(self.file['works'][w['id']].get('list_books') or {}):
                    list_book = self.file['works'][w['id']]['list_books'][key]
                    if js_truthy(list_book) and list_book not in listed.get(book_id, []): listed.setdefault(book_id, []).append(list_book)
        done_count = 0
        for at, (book_id, these) in enumerate(books.items()):
            self.report.progress(at, len(books), 'Resetting on Hardcover')
            batch = _Batch(self.api)
            failures: list[str] = []
            removed: list[str] = []

            def done(what: str, key: str = 'id') -> Callable[[dict | None, str], None]:
                def said(result: dict | None, error: str) -> None:
                    if error or not result: failures.append(f"{what}: {error or 'not removed'}")
                    elif what not in removed: removed.append(what)
                return said

            if book_id in clear:
                entry = entries.get(book_id)
                if entry and js_truthy(entry.get('id')):
                    batch.add(f"delete_user_book(id: {js_string(entry['id'])}) {{ id }}", done('status, rating and dates'))
                for note_id in notes.get(book_id, []):
                    if js_truthy(note_id): batch.add(f"delete_reading_journal(id: {js_string(note_id)}) {{ id }}", done('journal entries'))
                for list_book in listed.get(book_id, []):
                    batch.add(f"delete_list_book(id: {js_string(list_book)}) {{ id }}", done('list entries'))
                if js_number(book_id) in tagged:
                    # sending no tags sets the account's tags on the book to none, content warnings included
                    batch.add(f'upsert_tags(id: {js_string(book_id)}, type: "Book", tags: []) {{ tags {{ tag }} }}', done('tags and content warnings'))
            batch.flush()
            if book_id in clear and not failures and book_id in self._user_books([book_id]):
                failures.append('Hardcover said your entry was removed, but it is still on your profile')
            for w in these:
                if failures:
                    self._fail(w, f"could not reset it on Hardcover ({'; '.join(dict.fromkeys(failures))}) - still linked, try again")
                    continue
                self.file['works'].pop(w['id'], None)
                self.result['resetIds'].append(w['id'])
                done_count += 1
                if book_id not in clear: what = 'another fic is still linked to its book, so your entry there was left'
                else: what = 'took off ' + (', '.join(removed) if removed else 'nothing - none of yours was on it')
                say(f"work {w['id']}: reset on Hardcover - {what}; unlinked in FicFairy")
            self._save()
        say(f"Reset {done_count} of {n} {'fic' if n == 1 else 'fics'} on Hardcover.")

    def _fill_slugs(self) -> None:
        """The page address of every synced fic saved without one - one request per LOOKUP_CHUNK, none when all are known."""

        works = self.file['works']
        missing = [works[k] for k in js_keys(works) if js_truthy(works[k].get('book_id')) and not js_truthy(works[k].get('slug'))]
        if missing: self._stage('Finding the Hardcover page of each fic')
        for group in _chunks(missing, LOOKUP_CHUNK):
            ids: list = []
            for w in group:
                if w['book_id'] not in ids: ids.append(w['book_id'])
            data = self.api.query('query ($ids: [Int!]) { books(where: {id: {_in: $ids}}) { id slug } }', {'ids': ids})
            for row in _rows(data, 'books'):
                if not js_truthy(row.get('slug')): continue
                for work in group:
                    if work['book_id'] == row.get('id'): work['slug'] = row['slug']

    def _find_books(self, works: list[dict]) -> dict:
        """The books already known (this file) or found on Hardcover by exact title and author."""

        books: dict = {}
        unknown: list[dict] = []
        for work in works:
            known = self.file['works'].get(work['id'])
            if known and js_truthy(known.get('book_id')):
                slug = known.get('slug')
                books[work['id']] = {'id': known['book_id'], 'slug': slug if slug is not None else ''}
            else:
                unknown.append(work)
        if not unknown: return books
        self.report.line(f'Looking for {len(unknown)} fics on Hardcover...')
        done = 0
        self.report.progress(0, len(unknown), 'Looking for fics on Hardcover')
        for group in _chunks(unknown, TITLE_CHUNK):
            titles: list = []
            for w in group:
                if w.get('title') not in titles: titles.append(w.get('title'))
            rows, timed_out = self._books_titled(titles)
            for work in group:
                if work.get('title') in timed_out:
                    # not known to be missing: a book made for it now could be a second copy of one already there
                    self.unlooked.add(work['id'])
                    continue
                for row in rows:
                    names = [_text(_get(c, 'author', 'name')) for c in _list(row.get('contributions'))]
                    if same_book(row.get('title'), names, work):
                        slug = row.get('slug')
                        books[work['id']] = {'id': row['id'], 'slug': slug if slug is not None else ''}
                        break
            done += len(group)
            self.report.progress(done, len(unknown), 'Looking for fics on Hardcover')
        found = sum(1 for w in unknown if w['id'] in books)
        # a count of what was found, not a counter - read as "0 of 1729" it looked stuck
        if found: self.report.line(f'{found} of {len(unknown)} found on Hardcover.')
        else: self.report.line(f"None of the {len(unknown)} {'fic is' if len(unknown) == 1 else 'fics are'} on Hardcover yet.")
        return books

    def _books_titled(self, titles: list) -> tuple[list, set]:
        """The books with any of these titles, and the titles Hardcover timed out on even asked alone."""

        try:
            data = self.api.query(
                'query ($titles: [String!]) { books(where: {title: {_in: $titles}}, limit: 1000) { id slug title contributions { author { name } } } }',
                {'titles': titles},
            )
        except HardcoverError as error:
            if error.status != TIMED_OUT: raise
            if len(titles) == 1:
                self.report.line(f'Hardcover timed out looking for "{titles[0]}" - it is left for the next sync.')
                return [], {titles[0]}
            half = (len(titles) + 1) // 2
            first, missed = self._books_titled(titles[:half])
            rest, also = self._books_titled(titles[half:])
            return first + rest, missed | also
        return _rows(data, 'books'), set()

    def _allowance(self) -> int:
        """How many new books this account may still make today - never more than Hardcover allows."""

        since = iso_time(self._ms() - DAY_MS)
        data = self.api.query(
            'query ($me: Int!, $since: timestamp!) { books_aggregate(where: {created_by_user_id: {_eq: $me}, created_at: {_gte: $since}}) { aggregate { count } } }',
            {'me': self.account['id'], 'since': since},
        )
        theirs = _get(data, 'books_aggregate', 'aggregate', 'count')
        theirs = theirs if _is_number(theirs) else 0
        works = self.file['works']
        ours = 0
        for key in js_keys(works):
            made = parse_time_ms(works[key].get('created_at')) if js_truthy(works[key].get('created_at')) else None
            if made is not None and made >= self._ms() - DAY_MS: ours += 1
        made = max(theirs, ours)
        left = max(0, DAILY_NEW_BOOKS - made)
        self.report.line(f"This Hardcover account has made {js_number_text(made)} new book{'' if made == 1 else 's'} in the last 24 hours - "
                         f'{js_number_text(left)} more can be made today.')
        return left

    def _make_books(self, missing: list[dict], books: dict) -> None:
        say = self.report.line
        if not js_truthy(self.options.get('create')):
            for work in missing:
                self.result['waiting'].append({'id': work['id'], 'title': work.get('title'), 'error': 'not on Hardcover'})
            say(f"{len(missing)} fics are not on Hardcover, and adding them to Hardcover's database was not asked for.")
            return
        self._stage('Checking how many fics can be added to Hardcover today')
        left = self._allowance()
        order = creation_order(missing, self.options)
        done = 0
        for work in order:
            done += 1
            if left <= 0:
                self.result['waiting'].append({'id': work['id'], 'title': work.get('title'), 'error': 'daily limit reached'})
                continue
            self.report.progress(done - 1, len(order), f"Adding fics to Hardcover's database - {js_string(work.get('title'))}")
            # the search catches what the exact lookup could not - a title written a little differently
            searched = self._search(work)
            if searched:
                books[work['id']] = searched
            else:
                made = self._make_book(work)
                if made == 'throttled':
                    # Hardcover says the limit is reached: stop making at once, never ask again today
                    left = 0
                    self.result['limitReached'] = True
                    self.result['waiting'].append({'id': work['id'], 'title': work.get('title'), 'error': 'daily limit reached'})
                    say("Hardcover says the daily limit for new books is reached - no more fics will be added to Hardcover's database today.")
                    continue
                if made:
                    books[work['id']] = made['found']
                    if made['created']:
                        left -= 1
                        self.result['booksMade'] += 1
                        self.result['booksMadeIds'].append(work['id'])
                        if not left: self.result['limitReached'] = True
            self.report.progress(done, len(order), "Adding fics to Hardcover's database")
        made_count = self.result['booksMade']
        if made_count:
            say(f"{made_count} {'fic was' if made_count == 1 else 'fics were'} newly added to Hardcover's database by FicFairy.")
        if self.result['limitReached'] and self.result['waiting']:
            say(f"Daily limit reached: {len(self.result['waiting'])} more could not be added to Hardcover's database "
                f'(Hardcover allows {DAILY_NEW_BOOKS} new books a day). Sync again tomorrow to add the rest.')

    def _search(self, work: dict) -> dict | None:
        try:
            data = self.api.query(
                'query ($q: String!) { search(query: $q, query_type: "Book", per_page: 10) { results } }',
                {'q': work.get('title')},
            )
            hits = _list(_get(data, 'search', 'results', 'hits'))
            for hit in hits:
                doc = hit.get('document') if isinstance(hit, dict) else None
                doc = doc if isinstance(doc, dict) else {}
                names = doc['author_names'] if isinstance(doc.get('author_names'), list) else []
                title = doc.get('title')
                if same_book(js_string(title) if title is not None else '', names, work):
                    slug = doc.get('slug')
                    return {'id': js_number(doc.get('id')), 'slug': js_string(slug) if slug is not None else ''}
        except HardcoverStopped:
            raise
        except Exception as error:
            self.report.line(f"work {work['id']}: Hardcover's search did not answer ({_describe(error)}) - looked up by title only")
        return None

    def _authors_for(self, work: dict) -> list[int]:
        """An author for each of the fic's authors: one the sync made, a fan fiction author of that name, or a new one."""

        authors = self.file['authors']
        # an anonymous fic's book is by Anonymous, so it is found again by title and author
        names = [n for n in _list(work.get('authors')) if js_truthy(n)]
        unknown = [n for n in names if not js_truthy(authors.get(n))]
        if unknown:
            data = self.api.query(
                'query ($names: [String!]) { authors(where: {name: {_in: $names}}, limit: 100) { id name contributions(where: {book: {book_category_id: {_eq: 5}}}, limit: 1) { id } } }',
                {'names': unknown},
            )
            rows = _rows(data, 'authors')
            for name in unknown:
                # only an author already writing fan fiction: a published author of the same name is not this one
                row = next((a for a in rows if a.get('name') == name and _list(a.get('contributions'))), None)
                if row:
                    authors[name] = row['id']
                    continue
                made = self.api.query(f"mutation {{ insert_author(object: {gql({'name': name})}) {{ id errors }} }}")
                made_id = _get(made, 'insert_author', 'id')
                if js_truthy(made_id): authors[name] = made_id
        return [authors.get(n) for n in names if js_truthy(authors.get(n))]

    def _fan_fiction_filing(self) -> dict:
        """How Hardcover's fan fiction is filed - asked once a sync, only when a book is to be made."""

        if self.filing: return self.filing
        try:
            data = self.api.query(
                f'query {{ books(where: {{book_category_id: {{_eq: {FAN_FICTION}}}}}, order_by: {{users_count: desc}}, limit: {FILING_SAMPLE}) '
                f'{{ literary_type_id editions(limit: 3) {{ reading_format_id edition_format }} }} }}',
            )
            self.filing = filing_from([b for b in _rows(data, 'books') if isinstance(b, dict)])
        except HardcoverStopped:
            raise
        except Exception:
            self.filing = dict(DEFAULT_FILING)
        literary = LITERARY_TYPES.get(self.filing['literary_type_id']) or f"literary type {js_string(self.filing['literary_type_id'])}"
        reading = READING_FORMATS.get(self.filing['reading_format_id']) or f"reading format {js_string(self.filing['reading_format_id'])}"
        edition = f", edition format \"{self.filing['edition_format']}\"" if self.filing['edition_format'] else ''
        self.report.line(f"Fics added to Hardcover's database are filed as Fan Fiction, like Hardcover's own: {literary}, {reading}{edition}.")
        return self.filing

    def _make_book(self, work: dict) -> dict | str | None:
        try:
            # never a book Hardcover would show blank: one with no title, or not by every one of the fic's
            # authors (an anonymous fic's is Anonymous) - a book once made cannot be taken back
            if not has_title(work):
                raise HardcoverError('it has no title on AO3 yet, so no book was made for it')
            authors = self._authors_for(work)
            named = [n for n in _list(work.get('authors')) if js_truthy(n)]
            if not authors or len(authors) < len(named):
                raise HardcoverError('not every one of its authors could be found or added on Hardcover, so no book was made for it')
            filing = self._fan_fiction_filing()
            # made by title, as Hardcover's own Add book > Title does: no ISBN, the fic's title and authors
            # the fic's last update on AO3 - never when FicFairy indexed it
            release = date_stamp(work.get('date_updated') or '') if is_complete(work) or js_truthy(self.options.get('datePlanned')) else ''
            dto = {
                'title': work.get('title'),
                'contributions': [{'author_id': a} for a in authors],
                'reading_format_id': filing['reading_format_id'],
                'edition_format': filing['edition_format'] if filing['edition_format'] else UNDEFINED,
                # a finished fic was released when AO3 last updated it
                'release_date': release if release else UNDEFINED,
            }
            # the book exactly as it would be sent, checked before anything goes: a book once made
            # cannot be taken back, so one Hardcover would show without a title or an author is never sent
            problem = book_problem(dto)
            if problem: raise HardcoverError(f'{problem}, so no book was made for it')
            data = self.api.query(
                f"mutation {{ insert_book(edition: {gql({'dto': dto})}) {{ id created throttled errors edition {{ book {{ id slug }} }} }} }}",
            )
            made = _get(data, 'insert_book')
            if js_truthy(_get(made, 'throttled')): return 'throttled'
            book = _get(made, 'edition', 'book')
            if not js_truthy(_get(book, 'id')):
                errors = '; '.join(js_string(e) for e in _list(_get(made, 'errors')))
                raise HardcoverError(errors or 'Hardcover made no book.')
            created = made.get('created') is not False
            slug = book.get('slug')
            if created:
                # the description, category and literary type are not part of a new edition, so set
                # straight after - and read back, so a book that did not end up as Fan Fiction is said
                series = self._series_for(work, authors)
                filing_dto = {'description': description_for(work), 'book_category_id': FAN_FICTION, 'literary_type_id': filing['literary_type_id'], 'series': series if series is not None else UNDEFINED}
                updated = self._file_book(book['id'], filing_dto)
                # a new book's page address may only be set once the book is: this answer is the next chance
                later = _get(updated, 'update_book', 'book', 'slug')
                if not js_truthy(slug) and js_truthy(later): slug = later
                filed = _get(updated, 'update_book', 'book', 'book_category_id') == FAN_FICTION
                if not filed:
                    # Hardcover can still be processing a book it has just made ("This book is being
                    # processed"): tried again before the sync ends, once the rest has had time to settle
                    why = '; '.join(js_string(e) for e in _list(_get(updated, 'update_book', 'errors')))
                    self.unfiled[work['id']] = {'work': work, 'book_id': book['id'], 'dto': filing_dto, 'why': why}
                    self.report.line(f"work {work['id']}: added to Hardcover's database, but not filed as Fan Fiction yet{f' ({why})' if why else ''} - tried again before this sync ends")
                # left undescribed until filed, so a sync that ends first files it next time
                self._track(work['id'], {'book_id': book['id'], 'slug': slug if slug is not None else '',
                                         'created_at': iso_time(self._ms()), 'described': filed})
                self.made_now.add(work['id'])
                self.report.line(f"work {work['id']}: added {js_string(work.get('title'))} to Hardcover's database")
            return {'found': {'id': book['id'], 'slug': slug if slug is not None else ''}, 'created': created}
        except HardcoverStopped:
            raise
        except Exception as error:
            self._fail(work, f"could not add it to Hardcover's database: {_describe(error)}")
            return None

    def _file_book(self, book_id: Any, dto: dict) -> Any:
        return self.api.query(
            f"mutation {{ update_book(id: {js_string(book_id)}, book: {gql({'dto': dto})}) "
            '{ errors book { book_category_id slug } } }',
        )

    def _file_unfiled(self) -> None:
        """The new books Hardcover would not file as Fan Fiction yet, tried again - up to FILING_TRIES rounds, a wait before each."""

        for wait in FILING_WAITS:
            if not self.unfiled: break
            self._stage(f'Filing {len(self.unfiled)} new books as Fan Fiction again')
            self.api._pause(wait)
            for work_id in list(self.unfiled):
                left = self.unfiled[work_id]
                updated = self._file_book(left['book_id'], left['dto'])
                if _get(updated, 'update_book', 'book', 'book_category_id') == FAN_FICTION:
                    del self.unfiled[work_id]
                    if work_id in self.file['works']: self.file['works'][work_id]['described'] = True
                    self.report.line(f"work {work_id}: filed its new book as Fan Fiction on another try")
                else:
                    left['why'] = '; '.join(js_string(e) for e in _list(_get(updated, 'update_book', 'errors'))) or left['why']
        for work_id, left in self.unfiled.items():
            work = left['work']
            self.result['notFiled'].append({'id': work_id, 'title': work.get('title'), 'error': left['why'] or 'not in the Fan Fiction category'})
            why = f" ({left['why']})" if left['why'] else ''
            self.report.line(f"work {work_id}: still not filed as Fan Fiction after {len(FILING_WAITS) + 1} tries{why} - tried again on the next sync")
        self.unfiled.clear()
        self._save()

    def _series_for(self, work: dict, authors: list) -> list[dict] | None:
        """The series a fic is part of on AO3, as Hardcover's book series: one used before, one of that name by one of its authors, or a new one."""

        parts = [s for s in _list(work.get('series')) if isinstance(s, dict) and js_truthy(s.get('id')) and js_truthy(s.get('title'))]
        if not parts: return None
        if 'series' not in self.file: self.file['series'] = {}
        known = self.file['series']
        out: list[dict] = []
        for part in parts:
            key = js_string(part['id'])
            try:
                series_id = known.get(key)
                if not js_truthy(series_id) and authors:
                    data = self.api.query(
                        'query ($name: String!, $authors: [Int!]) { series(where: {name: {_eq: $name}, author_id: {_in: $authors}}, limit: 1) { id } }',
                        {'name': part['title'], 'authors': authors},
                    )
                    rows = _rows(data, 'series')
                    series_id = _get(rows[0], 'id') if rows else None
                    if series_id is None: series_id = 0
                if not js_truthy(series_id):
                    made = self.api.query(
                        f"mutation {{ insert_serie(object: {gql({'name': part['title'], 'author_id': authors[0] if authors else UNDEFINED})}) {{ id errors }} }}",
                    )
                    series_id = _get(made, 'insert_serie', 'id')
                    if series_id is None: series_id = 0
                    if not js_truthy(series_id):
                        errors = '; '.join(js_string(e) for e in _list(_get(made, 'insert_serie', 'errors')))
                        raise HardcoverError(errors or 'Hardcover made no series.')
                    self.report.line(f"work {work['id']}: added the series {js_string(part['title'])} to Hardcover's database")
                known[key] = series_id
                out.append({'series_id': series_id, 'position': part['part']} if js_truthy(part.get('part')) else {'series_id': series_id})
            except HardcoverStopped:
                raise
            except Exception as error:
                self.report.line(f"work {work['id']}: could not add it to the series {js_string(part['title'])} on Hardcover ({_describe(error)})")
        return out if out else None

    def _fill_descriptions(self, works: list[dict], changed: set[str]) -> None:
        """A fic's book already on Hardcover filed as a made one is - only when its author is the fic's."""

        def target(w: dict) -> bool:
            known = self.file['works'].get(w['id'])
            # a fic changed since its last sync is looked at again: it may have joined a series
            return bool(known) and js_truthy(known.get('book_id')) and w['id'] not in self.made_now \
                and (not js_truthy(known.get('described')) or w['id'] in changed or recheck
                     or (dating and not js_truthy(known.get('dated'))))

        recheck = js_truthy(self.options.get('recheckBooks'))
        dating = js_truthy(self.options.get('backdateExisting'))

        targets = [w for w in works if target(w)]
        if not targets: return
        batch = _Batch(self.api)
        counts = {'described': 0, 'filed': 0}
        checked = 0
        for group in _chunks(targets, LOOKUP_CHUNK):
            self.report.progress(checked, len(targets), 'Checking fics already on Hardcover')
            checked += len(group)
            ids: list = []
            for w in group:
                if self.file['works'][w['id']]['book_id'] not in ids: ids.append(self.file['works'][w['id']]['book_id'])
            data = self.api.query(
                # the release date asked for only when it is to be filled in
                f"query ($ids: [Int!]) {{ books(where: {{id: {{_in: $ids}}}}) {{ id title description{' release_date' if dating else ''} book_category_id contributions {{ author {{ id name }} }} book_series {{ id }} }} }}",
                {'ids': ids},
            )
            rows = {b.get('id'): b for b in _rows(data, 'books')}
            for work in group:
                record = self.file['works'][work['id']]
                row = rows.get(record['book_id'])
                if not row: continue  # not read: asked about again next time
                names = [_text(_get(c, 'author', 'name')) for c in _list(row.get('contributions'))]
                if not same_book(row.get('title') or '', names, work):
                    record['described'] = True
                    if dating: record['dated'] = True
                    by = ', '.join(js_string(a) for a in _list(work.get('authors'))) or 'the same author'
                    self.report.line(f"work {work['id']}: its book on Hardcover is not by {by} - its description and category left alone")
                    continue
                dto: dict = {}
                description = description_for(work)
                if not js_trim(_text(row.get('description'))) and js_trim(description): dto['description'] = description
                if row.get('book_category_id') != FAN_FICTION: dto['book_category_id'] = FAN_FICTION
                if _list(work.get('series')) and not _list(row.get('book_series')):
                    # the series is the book's own author's - never a new author made for it
                    mine = {norm(_text(a)) for a in _list(work.get('authors'))}
                    authors = [c['author']['id'] for c in _list(row.get('contributions'))
                               if isinstance(c, dict) and isinstance(c.get('author'), dict) and norm(_text(c['author'].get('name'))) in mine]
                    series = self._series_for(work, authors)
                    if series:
                        dto['series'] = series
                        row['book_series'] = [{'id': x['series_id']} for x in series]
                if dating and not js_truthy(record.get('dated')):
                    # a book with no release date shows as 'planned' on Hardcover: dated by the fic's last
                    # update on AO3 - only a book whose title and authors are exactly the fic's
                    release = date_stamp(work.get('date_updated') or '')
                    if js_truthy(row.get('release_date')) or not release or not exact_match(row.get('title') or '', names, work):
                        record['dated'] = True
                    else:
                        dto['release_date'] = release
                if not dto:
                    record['described'] = True
                    continue
                # a second fic on the same book is not sent again
                if dto.get('description'): row['description'] = dto['description']
                row['book_category_id'] = FAN_FICTION
                batch.add(f"update_book(id: {js_string(record['book_id'])}, book: {gql({'dto': dto})}) {{ errors book {{ id }} }}",
                          self._described(work, record, dto, counts))
        batch.flush()
        # said even when nothing needed changing, so a check that found every book in order is seen to have run
        n = len(targets)
        self.report.line(f"Checked {n} {'book' if n == 1 else 'books'} already on Hardcover for a description, the Fan Fiction category and a series.")
        if counts['described']:
            n = counts['described']
            self.report.line(f"{n} {'book' if n == 1 else 'books'} already on Hardcover had no description - added the fic's.")
        joined = len(self.result['seriesAddedIds'])
        if joined: self.report.line(f"{joined} {'book' if joined == 1 else 'books'} already on Hardcover added to the fic's series.")
        if counts['filed']:
            n = counts['filed']
            self.report.line(f"{n} {'book' if n == 1 else 'books'} already on Hardcover moved into the Fan Fiction category.")
        if counts.get('dated'):
            n = counts['dated']
            self.report.line(f"{n} {'book' if n == 1 else 'books'} already on Hardcover given a release date, so no longer shown as planned.")
        if not (counts['described'] or counts['filed'] or joined or counts.get('dated')):
            self.report.line('Every one of them was already filed as it should be - nothing changed.')

    def _described(self, work: dict, record: dict, dto: dict, counts: dict) -> Callable[[dict | None, str], None]:
        def done(answer: dict | None, error: str) -> None:
            why = error or '; '.join(js_string(e) for e in _list(_get(answer, 'errors')))
            if why or not answer:
                what = ', '.join(w for w in [dto.get('description') and 'a description',
                                             dto.get('book_category_id') and 'the Fan Fiction category',
                                             dto.get('series') and 'its series',
                                             dto.get('release_date') and 'a release date'] if w)
                self.report.line(f"work {work['id']}: its book on Hardcover could not be given {what}{f' ({why})' if why else ''}")
                return
            record['described'] = True
            if dto.get('release_date'): record['dated'] = True
            # said per fic, so the log shows which books already on Hardcover were put right, and how
            lacked = ', '.join(w for w in [dto.get('description') and 'had no description',
                                           dto.get('book_category_id') and 'was not filed as Fan Fiction',
                                           dto.get('series') and 'was in no series',
                                           dto.get('release_date') and "had no release date (so Hardcover showed it as planned)"] if w)
            given = ', '.join(w for w in [dto.get('description') and "added the fic's description",
                                          dto.get('book_category_id') and 'moved it into Fan Fiction',
                                          dto.get('series') and "added it to the fic's series",
                                          dto.get('release_date') and f"gave it the release date {dto['release_date']} (the fic's last update)"] if w)
            self.report.line(f"work {work['id']}: found its book already on Hardcover - it {lacked}; {given}")
            if dto.get('description'):
                self.result['describedIds'].append(work['id'])
                counts['described'] += 1
            if dto.get('book_category_id'):
                self.result['filedIds'].append(work['id'])
                counts['filed'] += 1
            if dto.get('series'): self.result['seriesAddedIds'].append(work['id'])
            if dto.get('release_date'): counts['dated'] = counts.get('dated', 0) + 1
        return done

    # endregion

    # region the profile entry, the note and the lists

    @property
    def _holds_tags(self) -> bool:
        """Whether fics already on the profile keep their tags - never asked when they are skipped outright."""

        return _keeps_journal_tags(self.options) or _keeps_book_tags(self.options)

    def _sync_entries(self, works: list[dict], books: dict, payloads: dict) -> None:
        if not works: return
        self.report.line(f'Syncing {len(works)} profile entries...')
        lists = self._ensure_lists(works, payloads)
        batch = _Batch(self.api)
        done = 0
        for group in _chunks(works, LOOKUP_CHUNK):
            self.report.progress(done, len(works), 'Syncing profile entries - reading what is on your Hardcover profile')
            ids = [books[w['id']]['id'] for w in group]
            entries = self._user_books(ids)
            # asked to leave the tags of fics already on the profile: which those are, before this sync writes anything
            existing = set(entries.keys()) | self._journaled(ids) if self._holds_tags else set()
            notes = self._notes(group, ids)
            listed = self._listed(ids, list(lists.values()))
            tagged = self._book_tags_of(
                [w for w in group if not (_keeps_book_tags(self.options) and books[w['id']]['id'] in existing)], books, payloads)
            for work in group:
                book = books[work['id']]
                there = book['id'] in existing
                self._sync_one(work, book, payloads[work['id']], entries, notes, listed, lists, batch, tagged,
                               {'journal': there and _keeps_journal_tags(self.options), 'book': there and _keeps_book_tags(self.options)})
                done += 1
                self.report.progress(done, len(works), 'Syncing profile entries')
            batch.flush()
            self._save()

    def _ensure_lists(self, works: list[dict], payloads: dict) -> dict:
        wanted: list[str] = []
        for work in works:
            for name in payloads[work['id']]['lists']:
                if name not in wanted: wanted.append(name)
        lists: dict = {}
        if not wanted: return lists
        data = self.api.query('query ($me: Int!) { lists(where: {user_id: {_eq: $me}}, limit: 1000) { id name } }', {'me': self.account['id']})
        rows = _rows(data, 'lists')
        for name in wanted:
            row = next((r for r in rows if norm(_text(r.get('name'))) == norm(name)), None)
            if row:
                lists[name] = row['id']
                continue
            made = self.api.query(
                f"mutation {{ insert_list(object: {gql({'name': name, 'privacy_setting_id': self.options['listPrivacy'], 'description': self._list_description(name)})}) {{ id errors }} }}",
            )
            made_id = _get(made, 'insert_list', 'id')
            if js_truthy(made_id):
                lists[name] = made_id
                self.report.line(f'Made the Hardcover list {name}.')
        for name, list_id in lists.items(): self.file['lists'][name] = list_id
        return lists

    def _list_description(self, name: str) -> str:
        """A new list's description: its collection's own, for a collection made a list, else the sync's."""

        if js_truthy(self.options.get('collectionLists')):
            for entry in self.options.get('collectionListWorks') or []:
                if entry['list'] == name and js_trim(plain_text(entry.get('description') or '')):
                    return js_trim(plain_text(entry['description']))
        return 'Synced from FicFairy'

    def _on_profile(self, book_ids: list) -> set:
        """The books, of those given, already on the reader's profile: a status, or any reading journal entry."""

        there: set = set()
        for ids in _chunks(book_ids, LOOKUP_CHUNK):
            there |= set(self._user_books(ids).keys())
            there |= self._journaled(ids)
        return there

    def _journaled(self, book_ids: list) -> set:
        data = self.api.query(
            'query ($me: Int!, $ids: [Int!]) { reading_journals(where: {user_id: {_eq: $me}, book_id: {_in: $ids}}, distinct_on: book_id, limit: 100) { book_id } }',
            {'me': self.account['id'], 'ids': book_ids},
        )
        return {row.get('book_id') for row in _rows(data, 'reading_journals')}

    def _user_books(self, book_ids: list) -> dict:
        data = self.api.query(
            'query ($me: Int!, $ids: [Int!]) { user_books(where: {user_id: {_eq: $me}, book_id: {_in: $ids}}) { id book_id status_id rating privacy_setting_id } }',
            {'me': self.account['id'], 'ids': book_ids},
        )
        return {row.get('book_id'): row for row in _rows(data, 'user_books')}

    def _notes(self, works: list[dict], book_ids: list) -> dict:
        """The sync's own journal notes, by book - found by the mark the sync put on them."""

        found: dict = {}
        unknown = [w for w in works if not js_truthy(_get(self.file['works'].get(w['id']), 'journal_id'))]
        if not unknown: return found
        data = self.api.query(
            'query ($me: Int!, $ids: [Int!]) { reading_journals(where: {user_id: {_eq: $me}, book_id: {_in: $ids}, event: {_eq: "note"}}, limit: 100) { id book_id custom } }',
            {'me': self.account['id'], 'ids': book_ids},
        )
        for row in _rows(data, 'reading_journals'):
            if isinstance(row.get('custom'), dict) and js_truthy(row['custom'].get(NOTE_MARK)): found[row.get('book_id')] = row.get('id')
        return found

    def _warning_category_name(self) -> str:
        """The name Hardcover gives its Content Warnings tag category, read once a sync; "Content Warning" when it cannot be read."""

        if self._warning_category is None:
            try:
                data = self.api.query('query { tag_categories(limit: 50) { category slug } }', {})
                found = next((c for c in _rows(data, 'tag_categories')
                              if re.search('warning', f"{_text(c.get('category'))} {_text(c.get('slug'))}", re.I) and js_truthy(c.get('category'))), None)
                self._warning_category = js_string(found['category']) if found else 'Content Warning'
            except Exception:
                # the page caught everything here, a stop included: the next request says stopped
                self._warning_category = 'Content Warning'
        return self._warning_category

    def _book_tags_of(self, group: list[dict], books: dict, payloads: dict) -> dict:
        """The tags this account already gave each book whose fic tags are to be sent, so sending ours keeps them."""

        found: dict = {}

        def wanted(w: dict) -> bool:
            payload = payloads[w['id']]
            return payload['bookTags'] is not None and \
                _get(self.file['works'].get(w['id']), 'fields', 'ficTags') != fingerprint(_book_print(payload))

        ids = [books[w['id']]['id'] for w in group if wanted(w)]
        if not ids: return found
        data = self.api.query(
            'query ($me: Int!, $ids: [bigint!]) { taggings(where: {user_id: {_eq: $me}, taggable_type: {_eq: "Book"}, taggable_id: {_in: $ids}}, limit: 1000) { taggable_id spoiler tag { tag tag_category { category } } } }',
            {'me': self.account['id'], 'ids': ids},
        )
        for row in _rows(data, 'taggings'):
            if not js_truthy(_get(row, 'tag', 'tag')) or not js_truthy(_get(row, 'tag', 'tag_category', 'category')): continue
            book_id = js_number(row.get('taggable_id'))
            found.setdefault(book_id, []).append({'tag': row['tag']['tag'], 'category': row['tag']['tag_category']['category'],
                                                  'spoiler': js_truthy(row.get('spoiler'))})
        for book_id in ids:
            found.setdefault(book_id, [])
        return found

    def _listed(self, book_ids: list, list_ids: list) -> dict:
        """What is on the sync's lists already, so nothing is added twice."""

        found: dict = {}
        if not list_ids: return found
        data = self.api.query(
            'query ($lists: [Int!], $ids: [Int!]) { list_books(where: {list_id: {_in: $lists}, book_id: {_in: $ids}}, limit: 1000) { id list_id book_id } }',
            {'lists': list_ids, 'ids': book_ids},
        )
        for row in _rows(data, 'list_books'):
            found[f"{js_string(row.get('list_id'))}:{js_string(row.get('book_id'))}"] = row.get('id')
        return found

    def _sync_one(self, work: dict, book: dict, payload: dict, entries: dict, notes: dict, listed: dict, lists: dict,
                  batch: _Batch, tagged: dict | None = None, keep: dict | None = None) -> None:
        tagged = tagged if tagged is not None else {}
        keep = keep or {'journal': False, 'book': False}
        work_id = work['id']
        known = self.file['works'].get(work_id)
        record = self._track(work_id, {'book_id': book['id'],
                                       'slug': book.get('slug') or (known.get('slug') if known else None) or ''})
        prints = field_prints(payload, self.options)
        before = record.get('fields') or {}

        def print_text(field: str) -> str:
            return prints[field] if field in prints else 'undefined'

        # a field the bookmark has not changed since it was last sent is left as Hardcover has it, so a
        # change made by hand on Hardcover stays; one whose tags were held back is kept as held, so it
        # is sent with its tags once they may be added
        def held(field: str) -> str:
            return f'held:{print_text(field)}'

        def keeping(field: str) -> bool:
            return keep['journal'] if field == 'journal' else keep['book'] if field == 'ficTags' else False

        def changed_since(field: str) -> bool:
            return before.get(field) != prints.get(field) and not (keeping(field) and before.get(field) == held(field))

        changed: list[str] = []
        failed = ['']

        def fail(what: str) -> Callable[[str], None]:
            def said(error: str) -> None:
                if error and not failed[0]: failed[0] = f'{what}: {error}'
            return said

        entry = entries.get(book['id'])
        made = False
        status = self.status

        if not entry:
            made = True

            def entry_made(result: dict | None, error: str) -> None:
                if error or not js_truthy(_get(result, 'id')):
                    said = _get(result, 'error')
                    fail('profile entry')(error or js_string(said if said is not None else 'not made'))
                    return
                record['user_book_id'] = js_number(result['id'])

            batch.add(f"insert_user_book(object: {gql({'book_id': book['id'], 'status_id': status, 'rating': payload['rating'] if payload['rating'] is not None else UNDEFINED, 'privacy_setting_id': self.options['entryPrivacy'], 'imported': True})}) {{ id error }}",
                      entry_made)
            changed.append(_status_word(status))
            if payload['rating'] is not None: changed.append('rating')
        else:
            record['user_book_id'] = entry.get('id')
            update: dict = {}
            # never set a status again on an entry that has it: Read twice would read as reading it twice.
            # Read is set on any entry not Read, as it always was; another status only when it was just
            # chosen, so moving a fic on Hardcover by hand is kept
            if entry.get('status_id') != status and (status == STATUS_READ or changed_since('status')):
                update['status_id'] = status
                changed.append(_status_word(status))
            if changed_since('rating') and payload['rating'] is not None and js_number(entry.get('rating')) != payload['rating']:
                update['rating'] = payload['rating']
                changed.append('rating')
            if changed_since('privacy') and entry.get('privacy_setting_id') != self.options['entryPrivacy']:
                update['privacy_setting_id'] = self.options['entryPrivacy']
                changed.append('privacy')
            if update:
                def entry_updated(result: dict | None, error: str) -> None:
                    said = _get(result, 'error')
                    fail('profile entry')(error or (js_string(said) if js_truthy(said) else ''))

                batch.add(f"update_user_book(id: {js_string(entry.get('id'))}, object: {gql(update)}) {{ id error }}", entry_updated)

        # the note: the sync's own, written once and updated in place - and never taken away when
        # journal entries are turned off; it is only no longer written
        note_id = record.get('journal_id')
        if note_id is None: note_id = notes.get(book['id'])
        # a fic whose tags are left as they were: a new note carries none, and the sync's own note keeps its own
        tags = [] if keep['journal'] else [{'tag': t, 'category': 'Tag', 'spoiler': is_spoiler(payload, t)} for t in payload['tags']]
        if payload['entry'] is None:
            if js_truthy(note_id): record['journal_id'] = note_id
        elif not js_truthy(note_id):
            def note_made(result: dict | None, error: str) -> None:
                if error or not js_truthy(_get(result, 'id')):
                    fail('journal note')(error or 'not made')
                    return
                record['journal_id'] = js_number(result['id'])

            batch.add(f"insert_reading_journal(object: {gql({'book_id': book['id'], 'event': 'note', 'entry': payload['entry'], 'privacy_setting_id': self.options['journalPrivacy'], 'tags': tags, 'custom': {NOTE_MARK: work_id}})}) {{ id errors }}",
                      note_made)
            changed.append('note')
        else:
            record['journal_id'] = note_id
            if changed_since('journal'):
                written = {'entry': payload['entry'], 'privacy_setting_id': self.options['journalPrivacy']} if keep['journal'] \
                    else {'entry': payload['entry'], 'tags': tags, 'privacy_setting_id': self.options['journalPrivacy']}
                batch.add(f'update_reading_journal(id: {js_string(note_id)}, object: {gql(written)}) {{ id errors }}',
                          lambda _result, error: fail('journal note')(error))
                changed.append('note')

        # the fic's own tags on its book: ours added to whatever this account tagged it with already,
        # since sending tags sets the account's tags on the book - never taken away when turned off
        if payload['bookTags'] is not None and not keep['book'] and changed_since('ficTags') and book['id'] in tagged:
            # a tag of ours already there takes our spoiler mark: bookmark tags always spoilers, the rest never
            ours = {norm(t) for t in payload['bookTags']}
            remarked = False
            kept: list[dict] = []
            for t in tagged[book['id']]:
                if norm(t['category']) != 'tag' or norm(t['tag']) not in ours:
                    kept.append(t)
                    continue
                spoiler = is_spoiler(payload, t['tag'])
                if spoiler != t['spoiler']: remarked = True
                kept.append({**t, 'spoiler': spoiler})
            have = {f"{norm(t['category'])}:{norm(t['tag'])}" for t in kept}
            added = [t for t in payload['bookTags'] if f'tag:{norm(t)}' not in have]
            # the archive warnings go under Content Warnings, in whatever Hardcover calls that category
            category = self._warning_category_name() if payload['bookWarnings'] else ''
            warned = [w for w in payload['bookWarnings'] if f'{norm(category)}:{norm(w)}' not in have]
            if added or warned or remarked:
                sent = [*kept,
                        *({'tag': t, 'category': 'Tag', 'spoiler': is_spoiler(payload, t)} for t in added),
                        *({'tag': t, 'category': category, 'spoiler': False} for t in warned)]
                batch.add(f'upsert_tags(id: {js_string(book["id"])}, type: "Book", tags: {gql(sent)}) {{ tags {{ tag }} }}',
                          lambda _result, error: fail('book tags')(error))
                changed.append('tags')

        # the lists: added where it is not yet; taken off only a list the sync itself put it on
        if record.get('list_books') is None: record['list_books'] = {}
        wanted: list = []
        for name in payload['lists']:
            list_id = lists.get(name)
            if js_truthy(list_id) and list_id not in wanted: wanted.append(list_id)
        for list_id in wanted:
            if js_truthy(listed.get(f"{js_string(list_id)}:{js_string(book['id'])}")): continue

            def list_added(result: dict | None, error: str, list_id: Any = list_id) -> None:
                if error or not js_truthy(_get(result, 'id')):
                    fail('list')(error or 'not added')
                    return
                record['list_books'][js_string(list_id)] = js_number(result['id'])

            batch.add(f"insert_list_book(object: {gql({'list_id': list_id, 'book_id': book['id']})}) {{ id }}", list_added)
            if 'lists' not in changed: changed.append('lists')
        rec_list = _trimmed(self.options.get('recList'))
        for list_key, list_book_id in [(k, record['list_books'][k]) for k in js_keys(record['list_books'])]:
            name = next((n for n in js_keys(self.file['lists']) if js_string(self.file['lists'][n]) == list_key), None)
            # only the rec list can stop applying - a fic stays a fic, and in its fandoms
            if js_number(list_key) in wanted or not js_truthy(self.options.get('useRecList')) or name != rec_list: continue

            def list_left(_result: dict | None, error: str, list_key: str = list_key) -> None:
                if error:
                    fail('list')(error)
                    return
                record['list_books'].pop(list_key, None)

            batch.add(f'delete_list_book(id: {js_string(list_book_id)}) {{ id }}', list_left)
            if 'lists' not in changed: changed.append('lists')

        batch.flush()
        if failed[0]:
            self._fail(work, failed[0])
            return
        # what was sent, as it was sent: tags held back are marked so, and go up once new tags may be added
        fields = dict(prints)
        if keep['journal']: fields['journal'] = held('journal')
        if keep['book'] and js_truthy(prints.get('ficTags')): fields['ficTags'] = held('ficTags')
        record['fields'] = fields
        record['sent'] = fingerprint(prints)
        if changed:
            record['syncs'] = [*(record.get('syncs') or []), {'at': iso_time(self._ms()), 'did': 'made' if made else 'updated', 'changed': changed}]
            if made:
                self.result['made'] += 1
                self.result['addedIds'].append(work_id)
            else:
                self.result['updated'] += 1
                self.result['updatedIds'].append(work_id)
            self.report.line(f"work {work_id}: {'added to' if made else 'updated on'} your Hardcover profile ({', '.join(changed)})")

    # endregion

    def _track(self, work_id: str, values: dict) -> dict:
        works = self.file['works']
        if works.get(work_id) is None: works[work_id] = {'book_id': values['book_id']}
        record = works[work_id]
        for key, value in values.items():
            if value != '' or not isinstance(value, str):
                record[key] = value
        return record

    def _fail(self, work: dict, error: str) -> None:
        self.result['failures'].append({'id': work['id'], 'title': work.get('title'), 'error': error})
        self.report.line(f"work {work['id']}: {error}")

    def _save(self) -> None:
        """The file, written after every group of fics and at the end - a stopped sync keeps what it did."""

        self.store.write(sync_file_path(self.account['id']), js_stringify(self.file, 1))


# region the sync's record

def _utc(ms: float) -> str:
    """A time as a run writes one: UTC, marked so."""

    return iso_time(ms)[:19] + '+00:00'


def run_info(account_username: str, result: dict | None, requests: int, now: Callable[[], float] = time.time) -> dict:
    """What a Hardcover sync's run record holds beyond a run's (`HardcoverRunInfo`)."""

    r = result or {}
    # only a reset says what it reset: an ordinary sync's record is as the page wrote it
    reset = {'reset': r['resetIds']} if 'resetIds' in r else {}
    return {**reset,
        'account': account_username,
        'requests': requests,
        'considered': r.get('considered', 0),
        'unchanged': r.get('unchanged', 0),
        'skipped': r.get('skippedIds', []),
        'added': r.get('addedIds', []),
        'updated': r.get('updatedIds', []),
        'booksMade': r.get('booksMadeIds', []),
        'described': r.get('describedIds', []),
        'filed': r.get('filedIds', []),
        'seriesAdded': r.get('seriesAddedIds', []),
        'failures': r.get('failures', []),
        'waiting': r.get('waiting', []),
        'ratingConflicts': r.get('ratingConflicts', []),
        'notFiled': r.get('notFiled', []),
        'limitReached': r.get('limitReached', False),
        'savedAt': _utc(now() * 1000),
    }


def sync_status(result: dict) -> str:
    """How a sync that reached its end is judged: anything not synced makes it partial."""

    if not result.get('finished'): return 'stopped'
    return 'partial' if result.get('failures') or result.get('waiting') or result.get('notFiled') else 'success'

# endregion


# region talking to Hardcover

class HardcoverError(Exception):
    """A failed Hardcover call, with what Hardcover said when it said anything."""

    def __init__(self, message: str, status: int = 0, retry_after: float | None = None):
        super().__init__(message)
        self.status = status
        # on a 429, how many seconds Hardcover asked us to wait
        self.retry_after = retry_after


class SignInEnded(HardcoverError):
    """Hardcover refused the refresh token: the page must sign in again."""


class HardcoverStopped(Exception):
    """The sync was stopped: not an error, and never reported as one."""

    def __init__(self) -> None:
        super().__init__('Stopped.')


EXPIRY_MARGIN_SECONDS = 60
TIMEOUT_SECONDS = 60


def _default_post(url: str, **kwargs: Any) -> Any:
    kwargs.setdefault('timeout', TIMEOUT_SECONDS)
    return requests.post(url, **kwargs)


def _body_text(response: Any) -> str:
    """A response's body as text, read as UTF-8 as a page's fetch reads it - '' when it cannot be read."""

    try:
        content = response.content
        return content.decode('utf-8', 'replace') if isinstance(content, bytes) else str(content or '')
    except Exception:
        return ''


class HardcoverSession:
    """The sign-in the page lent the helper for one run - in memory only, never written or logged.

    **Hardcover rotates the refresh token on every use and treats a reused one as stolen**, revoking
    the whole chain: `refresh_token` is always the latest, kept the moment Hardcover answers, and is
    what the helper hands back to the page when the run ends.
    """

    def __init__(self, refresh_token: str, client_id: str, post: Callable[..., Any] | None = None, now: Callable[[], float] = time.time):
        self.refresh_token = refresh_token or ''
        self.client_id = client_id
        self.ended = False
        # told the new refresh token the moment Hardcover hands one over - optional
        self.on_refreshed: Callable[[str], None] | None = None
        self._post = post or _default_post
        self._now = now
        self._access = ''
        self._expires_at = 0.0

    def __repr__(self) -> str:
        # never the tokens, whatever prints this
        return f'HardcoverSession(ended={self.ended})'

    def token(self) -> str:
        """An access token good for at least a minute, refreshing when it is not."""

        if self._access and self._now() < self._expires_at - EXPIRY_MARGIN_SECONDS: return self._access
        return self._refresh()

    def forget_access_token(self) -> None:
        """The token in hand has been refused: the next call refreshes."""

        self._access = ''
        self._expires_at = 0.0

    def _ended_by_hardcover(self) -> None:
        self.ended = True
        self.forget_access_token()

    def state(self) -> dict:
        """Everything needed to carry on with this sign-in later, for `hardcover_seal` to seal:
        the refresh token, and the access token while it is good - so checking the account
        again within the week asks Hardcover for no new tokens at all."""

        return {'refreshToken': self.refresh_token, 'clientId': self.client_id,
                'accessToken': self._access, 'expiresAt': self._expires_at}

    def restore_access(self, access_token, expires_at) -> None:
        """Take back an access token `state` kept, while it is still good."""

        if isinstance(access_token, str) and access_token and _is_number(expires_at) \
                and self._now() < expires_at - EXPIRY_MARGIN_SECONDS:
            self._access, self._expires_at = access_token, float(expires_at)

    def exchange_code(self, code: str, verifier: str, redirect_uri: str) -> None:
        """Finish a sign-in: the code Hardcover sent back to the page, for the tokens (PKCE - the
        verifier proves this is the sign-in the page started)."""

        try:
            response = self._post(TOKEN_URL, data={'grant_type': 'authorization_code', 'code': code,
                                                   'code_verifier': verifier, 'redirect_uri': redirect_uri,
                                                   'client_id': self.client_id},
                                  headers={'content-type': 'application/x-www-form-urlencoded'}, timeout=TIMEOUT_SECONDS)
        except requests.RequestException as error:
            raise HardcoverError(f'Could not reach Hardcover ({type(error).__name__}).') from None
        if not 200 <= response.status_code < 300:
            raise HardcoverError(f'Hardcover would not finish the sign-in ({response.status_code}).', response.status_code)
        try:
            tokens = json.loads(_body_text(response))
        except ValueError:
            raise HardcoverError('Hardcover answered the sign-in with something that is not JSON.') from None
        tokens = tokens if isinstance(tokens, dict) else {}
        if not isinstance(tokens.get('refresh_token'), str) or not tokens['refresh_token']:
            raise HardcoverError('Hardcover sent no refresh token.')
        self.refresh_token, self.ended = tokens['refresh_token'], False
        self._access = tokens['access_token'] if isinstance(tokens.get('access_token'), str) else ''
        expires = tokens.get('expires_in')
        self._expires_at = self._now() + (expires if _is_number(expires) else 3600)

    def revoke(self) -> bool:
        """Sign out on Hardcover too, then forget both tokens - so the session leaves the reader's
        authorized apps rather than sitting there idle. True when Hardcover took it (or there was
        nothing to revoke); either way nothing is kept here after."""

        token = self.refresh_token or self._access
        self.refresh_token = ''
        self.ended = True
        self.forget_access_token()
        if not token: return True
        try:
            response = self._post(REVOKE_URL, data={'token': token, 'client_id': self.client_id},
                                  headers={'content-type': 'application/x-www-form-urlencoded'},
                                  timeout=TIMEOUT_SECONDS)
        except requests.RequestException:
            return False
        return 200 <= response.status_code < 300

    def _refresh(self) -> str:
        if self.ended or not self.refresh_token:
            self._ended_by_hardcover()
            raise SignInEnded('You are not signed in to Hardcover.', 401)
        try:
            response = self._post(TOKEN_URL, data={'grant_type': 'refresh_token', 'refresh_token': self.refresh_token,
                                                   'client_id': self.client_id},
                                  headers={'content-type': 'application/x-www-form-urlencoded'}, timeout=TIMEOUT_SECONDS)
        except requests.RequestException as error:
            raise HardcoverError(f'Could not reach Hardcover ({type(error).__name__}).') from None
        status = response.status_code
        if status in (400, 401):
            self._ended_by_hardcover()
            raise SignInEnded('Hardcover ended the sign-in. Please sign in again.', 401)
        if not 200 <= status < 300:
            raise HardcoverError(f'Hardcover would not refresh the sign-in ({status}).', status)
        try:
            tokens = json.loads(_body_text(response))
        except ValueError:
            raise HardcoverError(f'Hardcover answered {status} with something that is not JSON.', status) from None
        tokens = tokens if isinstance(tokens, dict) else {}
        # kept before anything else: the old one is spent the moment Hardcover answered
        if isinstance(tokens.get('refresh_token'), str) and tokens['refresh_token']:
            self.refresh_token = tokens['refresh_token']
            if self.on_refreshed: self.on_refreshed(self.refresh_token)
        self._access = tokens['access_token'] if isinstance(tokens.get('access_token'), str) else ''
        expires = tokens.get('expires_in')
        self._expires_at = self._now() + (expires if _is_number(expires) else 3600)
        return self._access


# Hardcover's documented limits for a free account - the stricter, so they hold for anyone
BURST = 10
PER_MINUTE = 60
# the most of a response body the log keeps
LOGGED_BODY_CHARS = 2000
# how long a paused or stoppable wait sleeps before looking again
WAIT_SLICE_SECONDS = 1.0
MAX_TRIES = 5


def _clip(text: str) -> str:
    flat = js_trim(_SPACES.sub(' ', text))
    length = utf16_length(flat)
    return f'{utf16_slice(flat, LOGGED_BODY_CHARS)}... ({length} characters in all)' if length > LOGGED_BODY_CHARS else flat


def _error_words(body: str) -> str:
    """Hardcover's own words for a refusal - `{ error, error_description }` - for the error's message."""

    try:
        parsed = json.loads(body)
        if parsed is None: raise ValueError
    except ValueError:
        return f': {utf16_slice(_clip(body), 200)}' if js_trim(body) else ''
    if not isinstance(parsed, dict): return ''
    second = parsed.get('error_description')
    if second is None: second = parsed.get('message')
    words = ': '.join(w for w in (parsed.get('error'), second) if isinstance(w, str) and w)
    return f': {words}' if words else ''


_WORD = re.compile(r'[A-Za-z0-9_]+')
_ALIAS = re.compile(r'm[0-9]+')


def request_name(query: str) -> str:
    """What a request was for: its top-level fields' names, aliases aside - `insert_book, update_book`."""

    opened = query.find('{')
    if opened < 0: return ''
    end = query.rfind('}')
    if end < 0: end = len(query) - 1
    depth = 0
    flat = []
    for ch in query[opened + 1:end]:
        if ch in '({': depth += 1
        elif ch in ')}': depth -= 1
        elif depth == 0: flat.append(ch)
    names: list[str] = []
    for word in re.split(f'[{JS_SPACE}:]+', ''.join(flat)):
        if _WORD.fullmatch(word) and not _ALIAS.fullmatch(word) and word not in names: names.append(word)
    return ', '.join(names)


class HardcoverApi:
    """Hardcover's GraphQL API, paced to its limits.

    Hardcover counts every top-level field of a request against the limits (aliases included), and
    refuses a request holding more than the burst. So every call says how many fields it holds
    (`cost`), and waits for that many from a bucket of `BURST` refilling at `PER_MINUTE`. A 429 is
    still waited out (`Retry-After`), and a 401 refreshes the token once.
    """

    def __init__(self, session: Any, stopped: Callable[[], bool] = lambda: False, wait: Callable[[float], None] = time.sleep,
                 now: Callable[[], float] = time.time, post: Callable[..., Any] | None = None, held: Callable[[], bool] = lambda: False):
        self.session = session
        self.stopped = stopped
        self._wait = wait
        self._now = now
        self._post = post or _default_post
        self.held = held
        self._tokens = float(BURST)
        self._filled_at = now()
        # what Hardcover said is left of today's requests, when it said
        self.daily_remaining: int | float | None = None
        # how many requests this sync has sent
        self.sent = 0
        # told of every request Hardcover did not answer cleanly, so the sync's log holds them
        self.on_failure: Callable[[str], None] | None = None
        # told when Hardcover asks for a wait (a 429) and for how long, so the sync can say so
        self.on_waiting: Callable[[Any], None] | None = None

    def query(self, query: str, variables: dict | None = None, cost: int = 1) -> Any:
        """Hardcover's `data` for a query, or a HardcoverError saying what it refused."""

        if variables is None: variables = {}
        if cost > BURST: raise HardcoverError(f'A request may hold at most {BURST} fields.')
        attempt = 0
        while True:
            self._hold()
            self._take(cost)
            if self.stopped(): raise HardcoverStopped()
            token = self.session.token()
            try:
                response = self._post(GRAPHQL_URL, json={'query': query, 'variables': variables},
                                      headers={'content-type': 'application/json', 'authorization': f'Bearer {token}'},
                                      timeout=TIMEOUT_SECONDS)
            except requests.RequestException as error:
                raise HardcoverError(f'Could not reach Hardcover ({type(error).__name__}).') from None
            self.sent += 1
            status = response.status_code
            headers = response.headers
            daily_header = headers.get('x-ratelimit-daily-remaining')
            if daily_header is not None:
                daily = js_number(daily_header)
                if _finite(daily) and not (isinstance(daily, float) and math.isnan(daily)): self.daily_remaining = daily
            ok = 200 <= status < 300
            if not ok:
                said = _body_text(response)
                self._failed(query, status, said)
                if status == 401 and attempt == 0:
                    self.session.forget_access_token()
                    attempt += 1
                    continue
                if status != 429 or attempt >= MAX_TRIES:
                    raise HardcoverError(f'Hardcover answered {status}{_error_words(said)}.', status, self._retry_after(headers) if status == 429 else None)
            if status == 429:
                seconds = self._retry_after(headers)
                if self.on_waiting: self.on_waiting(seconds)
                self._pause(seconds)
                self._tokens = 0.0
                self._filled_at = self._now()
                attempt += 1
                continue
            text = _body_text(response)
            try:
                body = json.loads(text)
            except ValueError:
                self._failed(query, status, text)
                raise HardcoverError(f'Hardcover answered {status} with something that is not JSON.', status) from None
            if not isinstance(body, dict): return None
            errors = body.get('errors')
            if isinstance(errors, list) and errors:
                self._failed(query, status, js_stringify(errors))
                said = []
                for e in errors:
                    e = e if isinstance(e, dict) else {}
                    message = e.get('message')
                    code = _get(e, 'extensions', 'code')
                    said.append(f"{js_string(message) if message is not None else 'an error'}{f' ({js_string(code)})' if js_truthy(code) else ''}")
                raise HardcoverError('; '.join(said), status)
            return body.get('data')

    @staticmethod
    def _retry_after(headers: Any) -> float | int:
        after = js_number(headers.get('retry-after'))
        return after if _finite(after) and not (isinstance(after, float) and math.isnan(after)) and after > 0 else 30

    def _failed(self, query: str, status: int, body: str) -> None:
        """A request Hardcover did not answer cleanly, said in the sync's log: which request, the status, and the body."""

        what = request_name(query)
        named = f' ({what})' if what else ''
        said = f' - {_clip(body)}' if js_trim(body) else ' - no body'
        if self.on_failure: self.on_failure(f'Hardcover request failed{named}: HTTP {status}{said}')

    def _hold(self) -> None:
        """Paused: nothing is sent until the run is resumed, and a stop still lands."""

        while self.held():
            if self.stopped(): raise HardcoverStopped()
            self._wait(WAIT_SLICE_SECONDS)

    def _pause(self, seconds: float) -> None:
        """A wait Hardcover asked for, in slices, so a stop lands within one."""

        left = float(seconds)
        while left > 0:
            if self.stopped(): raise HardcoverStopped()
            step = min(left, WAIT_SLICE_SECONDS)
            self._wait(step)
            left -= step

    def _take(self, cost: int) -> None:
        while True:
            now = self._now()
            self._tokens = min(float(BURST), self._tokens + ((now - self._filled_at) / 60) * PER_MINUTE)
            self._filled_at = now
            if self._tokens >= cost:
                self._tokens -= cost
                return
            if self.stopped(): raise HardcoverStopped()
            wait_ms = math.ceil(((cost - self._tokens) / PER_MINUTE) * 60_000)
            self._wait(min(wait_ms, 1000) / 1000)


def check_account(api: HardcoverApi) -> dict:
    """Who is signed in, and whether they may sync: a supporter, or any librarian."""

    data = api.query('query { me { id username pro librarian_roles } }')
    me = _get(data, 'me') if isinstance(data, dict) else None
    if isinstance(me, list): me = me[0] if me else None
    if not isinstance(me, dict): raise HardcoverError('Hardcover did not say who is signed in.')
    roles = me['librarian_roles'] if isinstance(me.get('librarian_roles'), list) else []
    username = me.get('username')
    return {'id': me.get('id'), 'username': js_string(username) if username is not None else '',
            'allowed': me.get('pro') is True or len(roles) > 0}

# endregion
