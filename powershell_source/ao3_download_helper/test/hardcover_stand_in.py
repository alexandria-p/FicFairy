"""Hardcover, standing in - the same stand-in the page's hardcover-sync.spec.ts used.

It answers each query by what it asks for, and records every request with how many fields it
held, so a test can count what the sync spent and what it asked to make. Kept answer for answer
as the page's was: the parity tests run the same scenarios through both and compare.
"""

from __future__ import annotations

import json
import math
import re

from source_code import hardcover

ACCOUNT = {'id': 7, 'username': 'reader'}
NOW_MS = 1798459200000  # 2026-12-28T12:00:00Z


def now() -> float:
    return NOW_MS / 1000


def work(work_id: str, **extra) -> dict:
    """An indexed fic, flattened as the index reads it."""

    number = int(work_id) if work_id.isdigit() else 0
    return {
        'id': work_id,
        'link': f'https://archiveofourown.org/works/{work_id}',
        'title': f'Fic {work_id}',
        'authors': [f'author{work_id}'],
        'date_created': None,
        'date_updated': '2026-01-01',
        'fandoms': ['Heated Rivalry'],
        'warnings': ['No Archive Warnings Apply'],
        'tags': {'rating': 'Explicit', 'categories': ['M/M'], 'relationships': ['A/B'], 'characters': ['A', 'B'], 'additional': ['Fluff']},
        'summary': 'A summary.',
        'words': 1000,
        'chapters_published': 1,
        'chapters_total': 1,
        'comments': 0,
        'kudos': 0,
        'bookmarks': 0,
        'hits': 0,
        'date_bookmarked': '2026-01-0' + str(number % 9 or 1),
        'bookmark_notes': '',
        'bookmark_tags': [],
        'bookmark_collections': [],
        'bookmark_private': False,
        'bookmark_rec': False,
        'bookmarked': True,
        **extra,
    }


def book(n: int, **extra) -> dict:
    return {'id': n, 'slug': f'fic-{n}', 'title': f'Fic {n}', 'authors': [f'author{n}'], **extra}


class MemoryStore:
    """A library in memory: paths to text."""

    def __init__(self):
        self.files: dict[str, str] = {}

    def read(self, path: str) -> str | None:
        return self.files.get(path)

    def write(self, path: str, text: str) -> None:
        self.files[path] = text


class FakeHardcover:
    def __init__(self):
        self.requests: list[dict] = []
        self.books: list[dict] = []
        self.series: list[dict] = []
        self.madeToday = 0
        self.slugLate = ''
        self.throttleAfter = math.inf
        self.made = 0
        self.userBooks: list[dict] = []
        # Hardcover answering a delete_user_book without removing the entry
        self.deletesIgnored = False
        self.lists: list[dict] = []
        self.listBooks: list[dict] = []
        self.categoryAfterUpdate = hardcover.FAN_FICTION
        self.journaled: list[int] = []
        # every journal entry of the reader's, by book - what unlinking an anonymous fic reads
        self.journalEntries: list[dict] = []
        # update_book answers 'being processed' this many times before it takes
        self.processingFor = 0
        self.paused: list = []
        self.taggings: list[dict] = []
        self.tagCategories: list[dict] = []
        self.next = 1000
        self.on_failure = None
        self.on_waiting = None
        # a title lookup asking for more than this many titles, or for any title in `slowTitles`
        # among others or alone, answers 408 as Hardcover does past its 30 seconds a query
        self.timesOutPast = math.inf
        self.slowTitles: set[str] = set()

    def query(self, query: str, variables: dict | None = None, cost: int = 1):
        variables = {} if variables is None else variables
        self.requests.append({'query': query, 'variables': variables, 'cost': cost})
        return self.answer(query, variables)

    @property
    def mutations(self) -> list[str]:
        return [r['query'] for r in self.requests if r['query'].startswith('mutation')]

    def inserted(self, name: str) -> int:
        return sum(len(re.findall(f'{name}\\(', q)) for q in self.mutations)

    def answer(self, query: str, variables: dict):
        if 'tag_categories' in query: return {'tag_categories': self.tagCategories}
        if 'books_aggregate' in query: return {'books_aggregate': {'aggregate': {'count': self.madeToday}}}
        if 'book_category_id: {_eq: 5}' in query and query.startswith('query {'):
            return {'books': [{'literary_type_id': 1, 'editions': [{'reading_format_id': 4, 'edition_format': 'Web'}]}]}
        if 'books(where: {title' in query:
            titles = variables['titles']
            if len(titles) > self.timesOutPast or self.slowTitles & set(titles):
                raise hardcover.HardcoverError('Hardcover answered 408: Request timeout.', 408)
            return {'books': [{'id': b['id'], 'slug': b['slug'], 'title': b['title'],
                               'contributions': [{'author': {'name': name}} for name in b['authors']]}
                              for b in self.books if b['title'] in titles]}
        if 'books(where: {id' in query:
            ids = variables['ids']
            return {'books': [{'id': b['id'], 'slug': b['slug'], 'title': b['title'],
                               'description': b['description'] if b.get('description') is not None else 'Already described.',
                               'book_category_id': b['category'] if b.get('category') is not None else 5,
                               'release_date': b.get('released', '2020-01-01'),
                               'contributions': [{'author': {'id': 900 + i, 'name': name}} for i, name in enumerate(b['authors'])],
                               'book_series': [{'id': 1}] if b.get('inSeries') else []}
                              for b in self.books if b['id'] in ids]}
        if 'series(where: {name' in query:
            return {'series': [{'id': x['id']} for x in self.series if x['name'] == variables['name']]}
        if 'search(' in query: return {'search': {'results': {'hits': []}}}
        if 'authors(where' in query: return {'authors': []}
        if 'lists(where' in query: return {'lists': self.lists}
        if 'user_books(where' in query:
            return {'user_books': [u for u in self.userBooks if u['book_id'] in variables['ids']]}
        if 'distinct_on: book_id' in query:
            return {'reading_journals': [{'book_id': i} for i in self.journaled if i in variables['ids']]}
        if 'reading_journals(where' in query and '{ id book_id event }' in query:
            return {'reading_journals': [j for j in self.journalEntries if j['book_id'] in variables['ids']]}
        if 'reading_journals(where' in query: return {'reading_journals': []}
        if 'list_books(where' in query: return {'list_books': self.listBooks}
        if 'taggings(where' in query:
            return {'taggings': [t for t in self.taggings if t['taggable_id'] in variables['ids']]}
        if query.startswith('mutation'):
            data = {}
            fields = re.findall(r'(m\d+): (\w+)\(', query)
            if not fields:
                name = re.search(r'mutation \{ (\w+)\(', query)[1]
                data[name] = self.mutate(name, query)
                return data
            for alias, name in fields: data[alias] = self.mutate(name, query)
            return data
        raise AssertionError(f'unexpected query: {query}')

    def _pause(self, seconds: float) -> None:
        self.paused.append(seconds)

    def mutate(self, name: str, query: str):
        made_id = self.next
        self.next += 1
        if name == 'insert_book':
            if self.made >= self.throttleAfter:
                return {'id': None, 'created': False, 'throttled': True, 'errors': None, 'edition': None}
            self.made += 1
            if self.slugLate: self.books.append({'id': made_id, 'slug': f'fic-{made_id}', 'title': f'made {made_id}', 'authors': []})
            return {'id': made_id, 'created': True, 'throttled': False, 'errors': None,
                    'edition': {'book': {'id': made_id, 'slug': '' if self.slugLate else f'fic-{made_id}'}}}
        if name == 'update_book':
            book_id = re.search(r'update_book\(id: (\d+)', query)[1]
            if self.processingFor > 0:
                self.processingFor -= 1
                return {'errors': ['This book is being processed. Please try saving again in a moment.'], 'book': {'book_category_id': 1, 'slug': None}}
            return {'errors': None, 'book': {'book_category_id': self.categoryAfterUpdate,
                                             'slug': f'fic-{book_id}' if self.slugLate == 'update' else None}}
        if name == 'insert_author': return {'id': made_id, 'errors': None}
        if name == 'insert_serie':
            found = re.search(r'name: "([^"]+)"', query)
            self.series.append({'id': made_id, 'name': found[1] if found else ''})
            return {'id': made_id, 'errors': None}
        if name == 'insert_list':
            found = re.search(r'name: "([^"]+)"', query)
            self.lists.append({'id': made_id, 'name': found[1] if found else ''})
            return {'id': made_id, 'errors': None}
        if name == 'delete_user_book' and not self.deletesIgnored:
            gone = int(re.search(r'delete_user_book\(id: (\d+)', query)[1])
            self.userBooks = [u for u in self.userBooks if u['id'] != gone]
        return {'id': made_id, 'error': None, 'errors': None}


class Report:
    def __init__(self, lines: list | None = None, steps: list | None = None):
        self.lines = lines if lines is not None else []
        self.steps = steps if steps is not None else []

    def line(self, text: str) -> None:
        self.lines.append(text)

    def progress(self, done: int, total: int, label: str) -> None:
        self.steps.append([done, total, label])


# The defaults these tests and the parity fixture were written against - the sync's defaults
# before the owner chose new ones (2026-12-29). Each test says what it changes from them, so a
# change of default never changes what a test means; `test_the_defaults_are_the_owners` holds the
# real ones.
WRITTEN_AGAINST = {**hardcover.DEFAULT_SYNC_OPTIONS, 'bookRecTag': False, 'useRecList': True, 'journalAo3Tags': True,
                   'bookmarkTags': False, 'bookAo3Tags': False, 'bookRelationships': False, 'bookAdditional': False,
                   'bookRating': False, 'bookBookmarkTags': False, 'datePlanned': False}


def options(**chosen) -> dict:
    return {**hardcover.read_options(WRITTEN_AGAINST), **chosen}


def sync(fake: FakeHardcover, store: MemoryStore, lines: list | None = None, steps: list | None = None, **chosen) -> hardcover.HardcoverSync:
    return hardcover.HardcoverSync(fake, store, ACCOUNT, options(**chosen), Report(lines, steps), now)


def file_in(store: MemoryStore) -> dict:
    return json.loads(store.files[hardcover.sync_file_path(ACCOUNT['id'])])


def sent_fields(fake: FakeHardcover) -> list[str]:
    """Every mutation field sent, one by one - a batch split at its aliases."""

    return [part for q in fake.mutations for part in re.split(r'm\d+: ', q)]
