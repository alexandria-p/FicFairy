"""Sync with Hardcover: what each fic sends, and what a sync does with it.

Ported test for test from the page's hardcover-sync.spec.ts, which the helper's sync replaced, so
the helper is held to exactly what the page was held to. Hardcover is the same stand-in
(`hardcover_stand_in.FakeHardcover`), answering each query by what it asks.
"""

import json
import re

import pytest

from source_code import hardcover
from source_code.hardcover import (
    DEFAULT_FILING, DEFAULT_SYNC_OPTIONS, EVERY_FIC_TAG, FAN_FICTION, creation_order, description_for, fic_tags_of,
    filing_from, gql, is_spoiler, is_sync_file, payload_for, rating_from_tags, same_book, sync_file_path, works_to_sync,
)
from test.hardcover_stand_in import WRITTEN_AGAINST, ACCOUNT, FakeHardcover, MemoryStore, book, file_in, sent_fields, sync, work

D = WRITTEN_AGAINST


def opts(**chosen) -> dict:
    return {**D, **chosen}


def tags_in(query: str) -> list[str]:
    return re.findall(r'tag: "([^"]+)"', query)


def first(fields: list[str], text: str) -> str:
    return next(q for q in fields if text in q)


# region what a fic sends

def test_a_star_rating_is_read_from_every_accepted_form():
    assert rating_from_tags(['4']) == 4
    assert rating_from_tags(['4.5']) == 4.5
    assert rating_from_tags(['4 star']) == 4
    assert rating_from_tags(['3.5 stars']) == 3.5
    assert rating_from_tags(['⭐️⭐️⭐️⭐️']) == 4
    assert rating_from_tags(['★★']) == 2


def test_no_rating_comes_from_other_tags_or_outside_half_to_five_in_halves():
    assert rating_from_tags(['Fluff', 'reread']) is None
    assert rating_from_tags(['0']) is None
    assert rating_from_tags(['6 stars']) is None
    assert rating_from_tags(['4.3']) is None


def test_tags_that_disagree_give_no_rating_and_say_so():
    assert rating_from_tags(['4', '5 stars']) == 'conflict'
    assert rating_from_tags(['4', '4 stars']) == 4


def test_a_created_fic_page_is_described_by_its_summary_a_blank_line_then_its_fandoms_fanfiction():
    assert description_for(work('1', fandoms=['Heated Rivalry', 'Hockey RPF'])) == 'A summary.\n\n(Heated Rivalry, Hockey RPF fanfiction)'
    assert description_for(work('2', fandoms=[], summary='')) == '(Fanfiction)'


def test_the_comment_is_the_journal_entry_never_the_summary_tagged_with_the_fandoms_and_rec():
    payload = payload_for(work('1', bookmark_rec=True, bookmark_notes='<p>Loved it &amp; more</p>', bookmark_tags=['4 stars', 'comfort']),
                          opts(bookmarkTags=True))
    assert payload['entry'] == 'Loved it & more'
    assert payload['rating'] == 4
    assert payload['tags'] == ['Heated Rivalry', 'rec', 'comfort']
    assert payload['lists'] == ['Fanfiction', 'Fanfiction recs']


def test_each_fandom_gets_a_list_when_asked_but_never_a_fandom_left_out_whatever_its_case():
    fic = work('1', fandoms=['Heated Rivalry', 'Hockey RPF'])
    assert payload_for(fic, opts(fandomLists=True))['lists'] == ['Fanfiction', 'Heated Rivalry', 'Hockey RPF']
    assert payload_for(fic, opts(fandomLists=True, skipFandoms=['hockey  rpf']))['lists'] == ['Fanfiction', 'Heated Rivalry']
    # a fandom left out is still a tag on the journal entry - only its list is left out
    assert 'Hockey RPF' in payload_for(fic, opts(fandomLists=True, skipFandoms=['Hockey RPF']))['tags']
    assert payload_for(fic, D)['lists'] == ['Fanfiction']


def test_the_comment_is_never_written_into_the_private_notes_journal_entry_or_not():
    loved = work('1', bookmark_notes='Loved it')
    assert payload_for(loved, opts(journal=False))['entry'] is None
    assert payload_for(loved, D)['entry'] == 'Loved it'
    assert 'notes' not in payload_for(loved, D)


def test_a_journal_entry_is_made_only_for_a_fic_with_something_chosen_to_put_in_it():
    options = opts(bookmarkTags=True)
    # fandoms, rec and a rating never make an entry on their own
    bare = work('1', bookmark_rec=True, bookmark_tags=['4 stars', 'rec'])
    assert payload_for(bare, options)['entry'] is None
    assert payload_for(work('1', bookmark_notes='yes'), options)['entry'] == 'yes'
    assert payload_for(work('1', bookmark_tags=['comfort']), options)['entry'] == ''
    # tags not being copied count for nothing
    assert payload_for(work('1', bookmark_tags=['comfort']), D)['entry'] is None
    # nor does a comment not being written into it
    assert payload_for(work('1', bookmark_notes='yes'), {**options, 'journalComment': False})['entry'] is None
    # the fic's own AO3 tags, when chosen, make one
    assert payload_for(bare, {**options, 'journalRelationships': True, 'journalCharacters': True, 'journalAdditional': True})['entry'] == ''
    # and so do custom tags, on every fic
    assert payload_for(bare, {**options, 'useEntryTag': True, 'entryTag': 'fanfic'})['entry'] == ''
    assert payload_for(bare, {**options, 'useEntryTag': True, 'entryTag': ' , '})['entry'] is None
    # and none at all when no journal entries are asked for
    assert payload_for(work('1', bookmark_notes='yes'), {**options, 'journal': False, 'useEntryTag': True, 'entryTag': 'x'})['entry'] is None


def test_custom_tags_typed_comma_separated_go_on_every_journal_entry_only_when_asked():
    assert 'fic' not in payload_for(work('1'), opts(entryTag='fic'))['tags']
    assert payload_for(work('1'), opts(useEntryTag=True, entryTag='fic'))['tags'] == ['fic', 'Heated Rivalry']
    assert payload_for(work('1'), opts(useEntryTag=True, entryTag=' from FicFairy , ao3,,AO3 '))['tags'] == ['from FicFairy', 'ao3', 'Heated Rivalry']
    assert payload_for(work('1'), opts(useEntryTag=True, entryTag=' '))['tags'] == ['Heated Rivalry']


def test_a_recommended_bookmark_is_tagged_rec_on_its_journal_entry_unless_unticked_and_on_its_book_only_when_asked():
    rec = work('1', bookmark_rec=True)
    assert 'rec' in payload_for(rec, D)['tags']
    assert 'rec' not in payload_for(rec, opts(journalRecTag=False))['tags']
    assert payload_for(rec, opts(bookWarnings=False))['bookTags'] is None
    assert payload_for(rec, opts(bookRecTag=True))['bookTags'] == ['rec']
    assert payload_for(work('1'), opts(bookRecTag=True))['bookTags'] == []
    assert 'rec' in payload_for(rec, opts(bookAo3Tags=True, bookFandoms=True, bookRelationships=True, bookCharacters=True,
                                          bookAdditional=True, bookRecTag=True))['bookTags']
    # the tag is the reader's to name, on each
    assert 'recommended' in payload_for(rec, opts(journalRecName=' recommended '))['tags']
    assert 'rec' not in payload_for(rec, opts(journalRecName='recommended'))['tags']
    assert payload_for(rec, opts(bookRecTag=True, bookRecName='must read'))['bookTags'] == ['must read']


def test_each_kind_of_ao3_tag_is_taken_only_when_ticked_in_ao3s_order():
    none = {'fandoms': False, 'relationships': False, 'characters': False, 'additional': False, 'rating': False}
    fic = work('1')
    assert fic_tags_of(fic, none) == []
    assert fic_tags_of(fic, {**none, 'fandoms': True}) == ['Heated Rivalry']
    assert fic_tags_of(fic, {**none, 'relationships': True}) == ['A/B']
    assert fic_tags_of(fic, {**none, 'characters': True}) == ['A', 'B']
    assert fic_tags_of(fic, {**none, 'additional': True}) == ['Fluff']
    assert fic_tags_of(fic, {**none, 'rating': True}) == ['Explicit', 'M/M']
    assert fic_tags_of(fic, EVERY_FIC_TAG) == ['Explicit', 'M/M', 'Heated Rivalry', 'A/B', 'A', 'B', 'Fluff']
    # no rating or category on the work: nothing for them
    bare = work('1', tags={'rating': '', 'categories': [], 'relationships': [], 'characters': [], 'additional': []})
    assert fic_tags_of(bare, EVERY_FIC_TAG) == ['Heated Rivalry']


def test_fandoms_go_on_a_journal_entry_only_while_ticked_and_never_make_an_entry_alone():
    assert payload_for(work('1', bookmark_notes='yes'), D)['tags'] == ['Heated Rivalry']
    assert payload_for(work('1', bookmark_notes='yes'), opts(journalFandoms=False))['tags'] == []
    assert payload_for(work('1'), D)['entry'] is None
    # any other kind makes one
    assert payload_for(work('1'), opts(journalRating=True))['entry'] == ''
    assert payload_for(work('1'), opts(journalRating=True))['tags'] == ['Heated Rivalry', 'Explicit', 'M/M']


def test_the_book_gets_the_kinds_of_ao3_tag_only_under_its_own_box():
    assert payload_for(work('1'), opts(bookCharacters=True, bookWarnings=False))['bookTags'] is None
    assert payload_for(work('1'), opts(journalAo3Tags=False))['tags'] == []


def test_only_the_freeform_tags_are_sent_when_they_are_the_only_kind_ticked():
    fake = FakeHardcover()
    fake.books = [book(1)]
    fic = work('1', fandoms=['Heated Rivalry'], warnings=['Major Character Death'],
               tags={'rating': 'Explicit', 'categories': ['M/M'], 'relationships': ['A/B'], 'characters': ['A', 'B'], 'additional': ['Fluff', 'Slow Burn']})
    only = dict(bookAo3Tags=True, bookAdditional=True, bookWarnings=False, journalAo3Tags=True, journalFandoms=False, journalAdditional=True)
    payload = payload_for(fic, opts(**only))
    assert payload['bookTags'] == ['Fluff', 'Slow Burn']
    assert payload['tags'] == ['Fluff', 'Slow Burn']
    sync(fake, MemoryStore(), **only).run([fic])
    sent = sent_fields(fake)
    for q in [first(sent, 'upsert_tags(id: 1,'), first(sent, 'insert_reading_journal')]:
        assert tags_in(q) == ['Fluff', 'Slow Burn']
        for other in ['Heated Rivalry', 'A/B', '"A"', '"B"', 'Explicit', 'M/M', 'Major Character Death']:
            assert other not in q


def test_the_book_gets_only_the_kinds_of_ao3_tag_ticked_on_the_library_entries_page():
    assert payload_for(work('1'), opts(bookWarnings=False))['bookTags'] is None
    assert payload_for(work('1'), opts(bookAo3Tags=True, bookCharacters=True))['bookTags'] == ['A', 'B']
    assert payload_for(work('1'), opts(bookAo3Tags=True, bookRating=True, bookAdditional=True))['bookTags'] == ['Explicit', 'M/M', 'Fluff']
    # the journal's boxes say nothing about the book, and the book's nothing about the journal
    assert payload_for(work('1'), opts(journalCharacters=True, bookWarnings=False))['bookTags'] is None
    assert payload_for(work('1', bookmark_notes='x'), opts(bookAo3Tags=True, bookCharacters=True))['tags'] == ['Heated Rivalry']


def test_the_kinds_ticked_are_sent_the_book_its_tags_the_journal_entry_its_own():
    fake = FakeHardcover()
    fake.books = [book(1)]
    sync(fake, MemoryStore(), bookAo3Tags=True, bookRating=True, bookRelationships=True, journalFandoms=False, journalCharacters=True).run([work('1')])
    sent = sent_fields(fake)
    upsert = first(sent, 'upsert_tags(id: 1,')
    for tag in ['Explicit', 'M/M', 'A/B']: assert f'tag: "{tag}"' in upsert
    for tag in ['Heated Rivalry', 'Fluff', '"A"']: assert tag not in upsert
    note = first(sent, 'insert_reading_journal')
    assert 'tag: "A"' in note
    assert 'tag: "B"' in note
    assert 'Heated Rivalry' not in note
    assert 'Explicit' not in note


def test_the_readers_bookmark_tags_are_spoilers_and_every_other_tag_never_on_the_journal_entry_and_the_book():
    fake = FakeHardcover()
    fake.books = [book(1)]
    # 'Fluff' is a bookmark tag and the fic's own AO3 tag too: the AO3 tag wins, so not a spoiler
    fic = work('1', bookmark_tags=['dies at the end', 'fluff', '4 stars'])
    sync(fake, MemoryStore(), bookmarkTags=True, bookBookmarkTags=True, bookAo3Tags=True, bookAdditional=True, journalAdditional=True,
         useEntryTag=True, entryTag='fic').run([fic])
    sent = sent_fields(fake)
    for q in [first(sent, 'insert_reading_journal'), first(sent, 'upsert_tags(id: 1,')]:
        assert 'tag: "dies at the end", category: "Tag", spoiler: true' in q
        assert 'tag: "Fluff", category: "Tag", spoiler: false' in q
        assert not re.search('tag: "fluff"', q)
    assert 'tag: "fic", category: "Tag", spoiler: false' in first(sent, 'insert_reading_journal')
    assert 'tag: "Heated Rivalry", category: "Tag", spoiler: false' in first(sent, 'insert_reading_journal')


def test_a_bookmark_tag_already_on_the_book_is_marked_a_spoiler_and_only_that_when_tagged_again():
    fake = FakeHardcover()
    fake.books = [book(1)]
    fake.taggings = [
        {'taggable_id': 1, 'spoiler': False, 'tag': {'tag': 'dies at the end', 'tag_category': {'category': 'Tag'}}},
        {'taggable_id': 1, 'spoiler': True, 'tag': {'tag': 'my own', 'tag_category': {'category': 'Tag'}}},
    ]
    sync(fake, MemoryStore(), bookBookmarkTags=True).run([work('1', bookmark_tags=['dies at the end'])])
    upsert = first(sent_fields(fake), 'upsert_tags')
    assert 'tag: "dies at the end", category: "Tag", spoiler: true' in upsert
    # a tag of the reader's own, not ours, keeps its mark
    assert 'tag: "my own", category: "Tag", spoiler: true' in upsert


def test_archive_warnings_go_under_content_warnings_in_hardcovers_own_name_for_it_unless_unticked():
    fake = FakeHardcover()
    fake.books = [book(1)]
    fake.taggings = [{'taggable_id': 1, 'spoiler': False, 'tag': {'tag': 'Major Character Death', 'tag_category': {'category': 'Content Warnings'}}}]
    fake.books.append(book(2))
    fake.tagCategories = [{'category': 'Genre', 'slug': 'genre'}, {'category': 'Content Warnings', 'slug': 'content-warning'}]
    warnings = ['Graphic Depictions Of Violence', 'Major Character Death']
    fic = work('1', warnings=warnings)
    sync(fake, MemoryStore(), bookWarnings=True).run([fic, work('2', warnings=warnings)])
    upsert = first(sent_fields(fake), 'upsert_tags(id: 1,')
    assert 'tag: "Graphic Depictions Of Violence", category: "Content Warnings", spoiler: false' in upsert
    # one already there is kept as it is, not sent twice
    assert len(re.findall('Major Character Death', upsert)) == 1
    # the category is read once a sync, however many books
    assert len([r for r in fake.requests if 'tag_categories' in r['query']]) == 1
    # and with no list to read, the name the page showed
    other = FakeHardcover()
    other.books = [book(1)]
    sync(other, MemoryStore(), bookWarnings=True).run([fic])
    assert 'category: "Content Warning", spoiler: false' in '\n'.join(other.mutations)
    mature = work('1', warnings=['No Archive Warnings Apply'], tags={**work('1')['tags'], 'rating': 'Mature'})
    assert payload_for(mature, opts(bookWarnings=True))['bookWarnings'] == []
    assert payload_for(fic, opts(bookWarnings=False))['bookWarnings'] == []
    # on to begin with - with an Explicit rating as a warning too
    assert payload_for(fic, D)['bookWarnings'] == ['Explicit', *warnings]


def test_every_request_hardcover_refused_goes_into_the_syncs_log():
    fake = FakeHardcover()
    lines: list = []
    sync(fake, MemoryStore(), lines)
    fake.on_failure('Hardcover request failed (insert_book): HTTP 400 - {"error":"Malformed request body"}')
    assert lines == ['Hardcover request failed (insert_book): HTTP 400 - {"error":"Malformed request body"}']


def test_the_spoilers_are_the_bookmark_tags_that_are_nothing_else():
    fic = work('1', bookmark_tags=['dies at the end', 'fluff', 'fic', '4 stars', 'rec'])
    assert payload_for(fic, opts(useEntryTag=True, entryTag='fic'))['spoilers'] == ['dies at the end']
    assert is_spoiler(payload_for(fic, D), 'Dies At The End') is True
    assert is_spoiler(payload_for(fic, D), 'Heated Rivalry') is False


def test_the_fics_own_ao3_tags_go_on_its_journal_entry_only_when_asked():
    assert payload_for(work('1'), D)['tags'] == ['Heated Rivalry']
    assert payload_for(work('1'), opts(journalRelationships=True, journalCharacters=True, journalAdditional=True))['tags'] == \
        ['Heated Rivalry', 'A/B', 'A', 'B', 'Fluff']


def test_the_bookmark_tags_are_left_out_unless_asked_and_each_fandom_gets_a_list_when_asked():
    payload = payload_for(work('1', bookmark_tags=['comfort']), opts(fandomLists=True))
    assert payload['tags'] == ['Heated Rivalry']
    assert payload['lists'] == ['Fanfiction', 'Heated Rivalry']


def test_a_fic_is_matched_by_its_title_and_an_author_in_common():
    assert same_book('Fic 1', ['author1'], work('1')) is True
    assert same_book('fic  1', ['AUTHOR1'], work('1')) is True
    assert same_book('Fic 1', ['someone else'], work('1')) is False
    assert same_book('Another', ['author1'], work('1')) is False


def test_a_value_is_written_into_a_query_with_bare_keys_and_escaped_strings():
    assert gql({'name': 'A "quoted" list', 'ids': [1, 2], 'skip': hardcover.UNDEFINED}) == '{name: "A \\"quoted\\" list", ids: [1, 2]}'

# endregion


# region which fics

def test_only_indexed_works_are_synced_recs_alone_when_asked_or_just_the_ticked_ones():
    works = [work('1', bookmark_rec=True), work('2'), work('3', bookmark_type='series bookmark'), work('4', unindexed=True), work('5', placeholder=True)]
    assert [w['id'] for w in works_to_sync(works, D)] == ['1', '2']
    assert [w['id'] for w in works_to_sync(works, opts(scope='recs'))] == ['1']
    assert [w['id'] for w in works_to_sync(works, opts(workIds=['2', '3']))] == ['2']


def test_titles_are_looked_up_a_few_at_a_time_and_a_lookup_hardcover_times_out_on_is_split_in_half():
    fake = FakeHardcover()
    fake.books = [book(n) for n in range(1, 31)]
    fake.timesOutPast = 3
    lines: list = []
    result = sync(fake, MemoryStore(), lines).run([work(str(n)) for n in range(1, 31)])
    asked = [r['variables']['titles'] for r in fake.requests if 'books(where: {title' in r['query']]
    assert max(len(titles) for titles in asked) == hardcover.TITLE_CHUNK
    # every title was asked for at last in a lookup small enough to answer
    answered = {t for titles in asked if len(titles) <= 3 for t in titles}
    assert answered == {f'Fic {n}' for n in range(1, 31)}
    assert '30 of 30 found on Hardcover.' in lines
    assert result['booksMade'] == 0
    assert result['failures'] == []


def test_a_fic_hardcover_times_out_on_even_alone_is_not_made_a_second_book_and_is_listed_to_sync_again():
    fake = FakeHardcover()
    fake.books = [book(1), book(2)]
    fake.slowTitles = {'Fic 2', 'Fic 3'}
    lines: list = []
    store = MemoryStore()
    result = sync(fake, store, lines).run([work('1'), work('2'), work('3')])
    assert fake.inserted('insert_book') == 0
    assert [f['id'] for f in result['failures']] == ['2', '3']
    assert all('timed out' in f['error'] for f in result['failures'])
    assert 'Hardcover timed out looking for "Fic 3" - it is left for the next sync.' in lines
    assert '1' in file_in(store)['works']
    assert '2' not in file_in(store)['works'] and '3' not in file_in(store)['works']

    # once Hardcover answers, the next sync finds the one there and makes the one that is not
    fake.slowTitles = set()
    again = sync(fake, store).run([work('1'), work('2'), work('3')])
    assert again['failures'] == []
    assert fake.inserted('insert_book') == 1


def test_a_book_already_on_hardcover_with_no_description_gets_the_fics_once_without_counting_toward_the_50_a_day():
    fake = FakeHardcover()
    fake.books = [book(1, description=''), book(2, description='Written by a librarian.')]
    fake.madeToday = 50  # the daily allowance spent: filling a description needs none of it
    store = MemoryStore()
    result = sync(fake, store).run([work('1'), work('2')])
    filled = [q for q in fake.mutations if 'update_book(' in q]
    assert len(filled) == 1
    assert 'update_book(id: 1,' in filled[0]
    assert 'A summary.' in filled[0]
    assert 'book_category_id' not in filled[0]
    assert result['describedIds'] == ['1']
    assert result['booksMade'] == 0
    file = file_in(store)
    assert file['works']['1']['described'] is True
    assert file['works']['2']['described'] is True

    # syncing again asks nothing about either
    asked = len(fake.requests)
    sync(fake, store).run([work('1'), work('2')])
    assert not any('description' in r['query'] for r in fake.requests[asked:])
    assert len([q for q in fake.mutations if 'update_book(' in q]) == 1


def test_checking_every_book_again_fills_in_a_book_checked_before_even_for_a_fic_unchanged_since():
    fake = FakeHardcover()
    fake.books = [book(1, description='Already described.'), book(2, description='Written by a librarian.')]
    store = MemoryStore()
    sync(fake, store).run([work('1'), work('2')])
    assert file_in(store)['works']['1']['described'] is True
    # emptied and moved out of Fan Fiction on Hardcover since, the fics unchanged
    fake.books[0]['description'] = ''
    fake.books[0]['category'] = 1

    asked = len(fake.requests)
    sync(fake, store).run([work('1'), work('2')])
    assert not any('description' in r['query'] for r in fake.requests[asked:])

    lines: list = []
    result = sync(fake, store, lines, recheckBooks=True).run([work('1'), work('2')])
    assert result['unchanged'] == 2
    edits = [q for q in sent_fields(fake) if q.startswith('update_book(')]
    assert len(edits) == 1
    assert 'update_book(id: 1,' in edits[0]
    assert 'A summary.' in edits[0]
    assert 'book_category_id: 5' in edits[0]
    assert result['describedIds'] == ['1']
    assert result['filedIds'] == ['1']
    assert ("work 1: found its book already on Hardcover - it had no description, was not filed as Fan Fiction; "
            "added the fic's description, moved it into Fan Fiction") in lines


def test_the_unrevealed_placeholder_is_never_sent_as_a_books_description():
    unrevealed = {**work('1'), 'summary': '<p>This is part of an ongoing challenge and will be revealed soon!</p>'}
    said = hardcover.description_for(unrevealed)
    assert 'ongoing challenge' not in said
    assert said.startswith('(') and said.endswith('fanfiction)') or said == '(Fanfiction)'
    assert hardcover.description_for(work('1')).startswith('A summary.')


def test_an_anonymous_fics_book_made_with_no_author_is_still_taken_for_the_fics_own():
    fake = FakeHardcover()
    fake.books = [book(1, description='', category=1, authors=[])]
    store = MemoryStore()
    store.files[sync_file_path(ACCOUNT['id'])] = json.dumps({'version': 1, 'account': ACCOUNT, 'lists': {}, 'authors': {}, 'works': {'1': {'book_id': 1}}})
    lines: list = []
    anonymous = {**work('1'), 'authors': ['Anonymous']}
    result = sync(fake, store, lines).run([anonymous])
    assert not any('is not by' in line for line in lines)
    edits = [q for q in sent_fields(fake) if q.startswith('update_book(')]
    assert len(edits) == 1 and 'book_category_id: 5' in edits[0]
    assert result['filedIds'] == ['1']


def test_an_anonymous_fic_is_found_by_its_title_and_anonymous_as_its_author():
    fake = FakeHardcover()
    fake.books = [book(1, authors=['Emma Wilson']), book(2, authors=['Anonymous'])]
    for b in fake.books: b['title'] = 'Fic 1'
    store = MemoryStore()
    sync(fake, store).run([{**work('1'), 'title': 'Fic 1', 'authors': ['Anonymous']}])
    assert file_in(store)['works']['1']['book_id'] == 2
    assert fake.inserted('insert_book') == 0


def test_an_anonymous_fic_with_no_book_gets_one_by_anonymous():
    fake = FakeHardcover()
    store = MemoryStore()
    sync(fake, store).run([{**work('1'), 'title': 'Fic 1', 'authors': ['Anonymous']}])
    assert fake.inserted('insert_book') == 1
    assert any('insert_author(object: {name: "Anonymous"})' in q for q in fake.mutations)


def test_an_anonymous_fic_is_never_taken_for_a_book_of_its_title_that_names_an_author():
    fake = FakeHardcover()
    fake.books = [book(1, description='', category=1, authors=['Emma Wilson'])]
    store = MemoryStore()
    anonymous = {**work('1'), 'title': 'Fic 1', 'authors': ['Anonymous']}
    sync(fake, store).run([anonymous])
    record = file_in(store)['works']['1']
    assert record['book_id'] != 1 and record.get('created_at')
    assert fake.inserted('insert_book') == 1
    assert not any(q.startswith('update_book(id: 1,') for q in sent_fields(fake))


def test_an_anonymous_fic_an_earlier_sync_linked_to_someone_elses_book_is_unlinked_and_your_whole_entry_taken_off():
    fake = FakeHardcover()
    fake.books = [book(1, description='A published book.', authors=['Emma Wilson']), book(2, authors=['Someone Else'])]
    # the reader's entry on each, whoever made it, and every journal entry - a status event too
    fake.userBooks = [{'id': 51, 'book_id': 1, 'status_id': 3}, {'id': 52, 'book_id': 2, 'status_id': 3}]
    fake.journalEntries = [{'id': 61, 'book_id': 1, 'event': 'note'}, {'id': 62, 'book_id': 1, 'event': 'status_read'},
                           {'id': 63, 'book_id': 2, 'event': 'status_read'}]
    store = MemoryStore()
    store.files[sync_file_path(ACCOUNT['id'])] = json.dumps({'version': 1, 'account': ACCOUNT, 'lists': {}, 'authors': {}, 'works': {
        '1': {'book_id': 1, 'user_book_id': 51, 'journal_id': 61, 'list_books': {'7': 71}, 'sent': 'x',
              'syncs': [{'at': '2026-12-29T00:00:00Z', 'did': 'made', 'changed': []}]},
        '2': {'book_id': 2, 'user_book_id': 52, 'sent': 'x', 'syncs': [{'at': '2026-12-29T00:00:00Z', 'did': 'updated', 'changed': []}]},
    }})
    lines: list = []
    fics = [{**work('1'), 'title': 'Fic 1', 'authors': ['Anonymous']}, {**work('2'), 'title': 'Fic 2', 'authors': ['Anonymous']}]
    sync(fake, store, lines, unlinkAnonymous=True).run(fics)
    deletes = sorted(q.split(')')[0] for q in sent_fields(fake) if q.startswith('delete_'))
    assert deletes == ['delete_list_book(id: 71', 'delete_reading_journal(id: 61', 'delete_reading_journal(id: 62',
                       'delete_reading_journal(id: 63', 'delete_user_book(id: 51', 'delete_user_book(id: 52']
    works = file_in(store)['works']
    assert works['1']['book_id'] not in (1, 2) and works['2']['book_id'] not in (1, 2)
    assert any('2 anonymous or unrevealed fics were linked to the wrong book on Hardcover' in line for line in lines)
    assert any(line.startswith('work 1: anonymous, but linked to Fic 1 by Emma Wilson on Hardcover') and 'profile entry (status, rating and dates), journal entries, list entries' in line for line in lines)


def test_an_unrevealed_fic_with_no_title_is_never_looked_up_or_made_and_waits_for_its_title():
    fake = FakeHardcover()
    # a book of no title by no one - what two unrevealed fics were both once taken for
    fake.books = [book(1, title='', authors=[])]
    store = MemoryStore()
    lines: list = []
    result = sync(fake, store, lines).run([{**work('1'), 'title': '', 'authors': ['Anonymous']},
                                           {**work('2'), 'title': '', 'authors': ['Anonymous']}])
    assert file_in(store)['works'] == {}
    assert not any(q.startswith(('insert_book', 'insert_user_book', 'insert_list_book')) for q in sent_fields(fake))
    assert [w['id'] for w in result['waiting']] == ['1', '2']
    assert any('2 fics have no title on AO3 yet (unrevealed)' in line for line in lines)


def test_an_unrevealed_fic_an_earlier_sync_linked_to_a_book_is_unlinked_when_asked():
    fake = FakeHardcover()
    fake.books = [book(1, title='', authors=[])]
    fake.userBooks = [{'id': 51, 'book_id': 1, 'status_id': 3}]
    store = MemoryStore()
    store.files[sync_file_path(ACCOUNT['id'])] = json.dumps({'version': 1, 'account': ACCOUNT, 'lists': {}, 'authors': {}, 'works': {
        '1': {'book_id': 1, 'user_book_id': 51, 'list_books': {'7': 71, '8': 72}, 'sent': 'x'}}})
    lines: list = []
    sync(fake, store, lines, unlinkAnonymous=True).run([{**work('1'), 'title': '', 'authors': ['Anonymous']}])
    deletes = sorted(q.split(')')[0] for q in sent_fields(fake) if q.startswith('delete_'))
    assert deletes == ['delete_list_book(id: 71', 'delete_list_book(id: 72', 'delete_user_book(id: 51']
    assert '1' not in file_in(store)['works']
    assert any('no title on AO3 yet (unrevealed), but linked to an untitled book by no one' in line for line in lines)


def test_an_unrevealed_fic_is_unlinked_from_the_blank_book_ficfairy_made_for_it_and_shows_as_not_synced():
    fake = FakeHardcover()
    fake.books = [book(1, title='', authors=[])]
    fake.userBooks = [{'id': 51, 'book_id': 1, 'status_id': 3}]
    fake.journalEntries = [{'id': 61, 'book_id': 1, 'event': 'status_read'}]
    store = MemoryStore()
    store.files[sync_file_path(ACCOUNT['id'])] = json.dumps({'version': 1, 'account': ACCOUNT, 'lists': {}, 'authors': {}, 'works': {
        '1': {'book_id': 1, 'created_at': '2026-12-01T00:00:00Z', 'list_books': {'7': 71}, 'sent': 'x'},
        '2': {'book_id': 1, 'list_books': {'7': 72}, 'sent': 'x'}}})
    sync(fake, store, unlinkAnonymous=True).run([{**work('1'), 'title': '', 'authors': ['Anonymous']},
                                                 {**work('2'), 'title': '', 'authors': ['Anonymous']}])
    deletes = sorted(q.split(')')[0] for q in sent_fields(fake) if q.startswith('delete_'))
    assert deletes == ['delete_list_book(id: 71', 'delete_list_book(id: 72', 'delete_reading_journal(id: 61', 'delete_user_book(id: 51']
    # no record left, so the Works tab shows neither as synced
    assert file_in(store)['works'] == {}


def test_a_fic_in_progress_gets_its_last_update_as_a_release_date_unless_turned_off():
    # the fic's own last update on AO3, never when it was created or when FicFairy indexed it
    going = {**work('1'), 'chapters_total': None, 'chapters_published': 2, 'date_updated': '2026-03-04', 'date_created': '2025-01-02',
             'last_indexed': '2026-12-20T10:00:00', 'indexes': [{'last_indexed': '2026-11-01T10:00:00'}]}

    def released(**chosen) -> str:
        fake = FakeHardcover()
        sync(fake, MemoryStore(), **chosen).run([going])
        made = next(q for q in fake.mutations if 'insert_book(' in q)
        return made.split('release_date: "')[1].split('"')[0] if 'release_date' in made else ''

    assert DEFAULT_SYNC_OPTIONS['datePlanned'] is True
    assert released(datePlanned=False) == ''
    assert released(datePlanned=True) == '2026-03-04'


def test_a_book_already_on_hardcover_with_no_release_date_is_backdated_only_on_an_exact_match_and_only_when_asked():
    fake = FakeHardcover()
    fake.books = [{'id': 1, 'slug': 'a', 'title': 'Fic 1', 'authors': ['author1'], 'released': None},
                  {'id': 2, 'slug': 'b', 'title': 'Fic 2', 'authors': ['author2', 'someone else'], 'released': None},
                  {'id': 3, 'slug': 'c', 'title': 'Fic 3', 'authors': ['author3']}]
    store = MemoryStore()
    works = [{**work(i), 'date_updated': '2026-03-04', 'date_created': '2024-05-06', 'last_indexed': '2026-12-20T10:00:00'}
             for i in ['1', '2', '3']]
    # giving new books a date does not backdate books already there
    sync(fake, store, datePlanned=True).run(works)
    assert not any('release_date' in q for q in fake.mutations if 'update_book(' in q)
    assert DEFAULT_SYNC_OPTIONS['backdateExisting'] is False
    fake.requests.clear()
    lines: list = []
    sync(fake, store, lines, backdateExisting=True).run(works)
    dated = [q for q in fake.mutations if 'update_book(' in q and 'release_date' in q]
    assert len(dated) == 1 and 'update_book(id: 1,' in dated[0] and 'release_date: "2026-03-04"' in dated[0]
    assert any('so no longer shown as planned' in line for line in lines)
    assert all(file_in(store)['works'][i]['dated'] is True for i in ['1', '2', '3'])
    # looked at once: the next sync asks nothing more about them
    fake.requests.clear()
    sync(fake, store, backdateExisting=True).run(works)
    assert not any('update_book(' in q for q in fake.mutations), fake.mutations


def test_a_collection_chosen_as_a_list_gets_its_fics_and_its_description_on_a_new_list():
    fake = FakeHardcover()
    chosen = [{'list': 'Spooky', 'works': ['1'], 'description': '<p>All things <b>spooky</b>.</p>'}]
    sync(fake, MemoryStore(), collectionLists=True, collectionListWorks=chosen).run([work('1'), work('2')])
    made = [q for q in fake.mutations if 'insert_list(' in q and 'name: "Spooky"' in q]
    assert len(made) == 1 and 'description: "All things spooky."' in made[0]
    assert fake.inserted('insert_list_book') == 3  # both on the Fanfiction list, the first on Spooky too
    # turned off, the collection makes no list
    fake = FakeHardcover()
    sync(fake, MemoryStore(), collectionLists=False, collectionListWorks=chosen).run([work('1')])
    assert not any('Spooky' in q for q in fake.mutations)


def test_syncing_a_collection_list_again_adds_only_the_fics_not_on_it_yet():
    fake = FakeHardcover()
    store = MemoryStore()

    def remember_what_was_added():
        # the stand-in answers from its own lists, so what a sync added is put there for the next one to read
        for query in fake.mutations:
            for list_id, book_id in re.findall(r'insert_list_book\(object: \{list_id: (\d+), book_id: (\d+)\}', query):
                fake.listBooks.append({'id': 900 + len(fake.listBooks), 'list_id': int(list_id), 'book_id': int(book_id)})
            for book_id in re.findall(r'insert_user_book\(object: \{book_id: (\d+)', query):
                fake.userBooks.append({'id': 800 + len(fake.userBooks), 'book_id': int(book_id), 'status_id': 3})
        fake.requests.clear()

    def list_mutations():
        return [q for q in fake.mutations if 'list' in q]

    holds_one = [{'list': 'Spooky', 'works': ['1'], 'description': ''}]
    sync(fake, store, collectionLists=True, collectionListWorks=holds_one).run([work('1'), work('2')])
    assert fake.inserted('insert_list_book') == 3
    remember_what_was_added()
    # nothing changed: nothing is added again
    sync(fake, store, collectionLists=True, collectionListWorks=holds_one).run([work('1'), work('2')])
    assert list_mutations() == []
    remember_what_was_added()
    # the collection now holds the second fic too: only it is added, and only to that list
    holds_both = [{'list': 'Spooky', 'works': ['1', '2'], 'description': ''}]
    sync(fake, store, collectionLists=True, collectionListWorks=holds_both).run([work('1'), work('2')])
    added = re.findall(r'insert_list_book\(object: \{list_id: (\d+), book_id: (\d+)\}', ' '.join(fake.mutations))
    assert len(added) == 1 and not any('insert_list(' in q for q in fake.mutations)
    remember_what_was_added()
    # every book looked at again: still nothing added twice
    sync(fake, store, collectionLists=True, collectionListWorks=holds_both, recheckBooks=True).run([work('1'), work('2')])
    assert list_mutations() == []
    # the sync file lost: Hardcover's own lists stop a second entry
    sync(fake, MemoryStore(), collectionLists=True, collectionListWorks=holds_both).run([work('1'), work('2')])
    assert not [q for q in fake.mutations if 'insert_list_book' in q and ('book_id: 1001' in q or 'book_id: 1004' in q)]


def test_syncing_only_recs_never_links_or_touches_a_fic_that_is_not_one_even_when_its_book_is_on_hardcover():
    fake = FakeHardcover()
    fake.books = [book(1), book(2)]
    fake.userBooks = [{'id': 500, 'book_id': 2, 'status_id': 3}]  # the fic that is not a rec is on the profile already
    store = MemoryStore()
    works = [work('1', bookmark_rec=True), work('2', bookmark_rec=False)]
    in_a_collection = [{'list': 'Spooky', 'works': ['1', '2'], 'description': ''}]
    result = sync(fake, store, scope='recs', collectionLists=True, collectionListWorks=in_a_collection,
                  fandomLists=True, useRecList=True).run(works)
    assert result['considered'] == 1
    assert '1' in file_in(store)['works'] and '2' not in file_in(store)['works']
    # nothing sent names the other fic's book: no entry, tags, journal, list or filing
    assert fake.mutations and not any(re.search(r'\b(book_id|id): 2\b', q) for q in fake.mutations), fake.mutations
    # and nothing about it was looked up
    assert not any('Fic 2' in json.dumps(r) for r in fake.requests)


def test_a_damaged_collection_list_is_read_as_none():
    read = hardcover.read_options({'collectionListWorks': [{'list': ' ', 'works': []}, {'list': 'A', 'works': ['1', 2]}, 'x']})
    assert read['collectionListWorks'] == [{'list': 'A', 'works': ['1'], 'description': ''}]


def test_only_complete_works_are_synced_when_asked():
    going = {**work('1'), 'chapters_total': None, 'chapters_published': 2}
    done = work('2')
    assert hardcover.works_to_sync([going, done], {'scope': 'all'}) == [going, done]
    assert hardcover.works_to_sync([going, done], {'scope': 'all', 'onlyComplete': True}) == [done]
    fake = FakeHardcover()
    result = sync(fake, MemoryStore(), onlyComplete=True).run([going, done])
    assert result['considered'] == 1
    assert fake.inserted('insert_book') == 1


def test_a_podfic_is_never_looked_up_linked_or_made():
    fake = FakeHardcover()
    tagged = work('1')
    tagged['tags'] = {**tagged['tags'], 'additional': ['PODFIC']}
    works = [tagged, {**work('2'), 'title': 'Podfic of Fic 2'}, {**work('3'), 'title': 'Fic 3 [Podfic]'},
             {**work('4'), 'title': 'Fic 4 (podfic)'}, {**work('5'), 'title': 'Podficcer notes'}]
    result = sync(fake, MemoryStore()).run(works)
    assert fake.inserted('insert_book') == 1
    assert sorted(w['id'] for w in result['waiting']) == ['1', '2', '3', '4']
    assert all(w['error'] == 'a podfic' for w in result['waiting'])


def test_a_fic_under_100_words_is_never_looked_up_linked_or_made():
    fake = FakeHardcover()
    lines: list = []
    result = sync(fake, MemoryStore(), lines).run([{**work('1'), 'words': 99}, {**work('2'), 'words': '1,200'}, {**work('3'), 'words': None}])
    assert not any('Fic 1' in json.dumps(r) for r in fake.requests)
    assert fake.inserted('insert_book') == 2
    assert [w['id'] for w in result['waiting']] == ['1']
    assert result['waiting'][0]['error'] == 'under 100 words'
    assert any('under 100 words' in line for line in lines)


def test_no_book_is_ever_made_without_a_title():
    fake = FakeHardcover()
    store = MemoryStore()
    syncer = sync(fake, store)
    syncer.file = {'works': {}, 'authors': {}, 'lists': {}, 'series': {}}
    assert syncer._make_book({**work('1'), 'title': '  ', 'authors': ['Anonymous']}) is None
    assert not any(q.startswith(('insert_book', 'insert_author')) for q in sent_fields(fake))
    assert 'no title' in syncer.result['failures'][0]['error']


def test_no_book_is_made_when_an_author_cannot_be_found_or_added():
    fake = FakeHardcover()
    real = fake.mutate
    fake.mutate = lambda name, query: {'id': None, 'errors': ['refused']} if name == 'insert_author' else real(name, query)
    store = MemoryStore()
    lines: list = []
    result = sync(fake, store, lines).run([{**work('1'), 'title': 'Fic 1', 'authors': ['Someone New']}])
    assert not any(q.startswith('insert_book') for q in sent_fields(fake))
    assert any('not every one of its authors' in f['error'] for f in result['failures'])


def test_a_wrong_book_another_fic_is_still_linked_to_is_only_unlinked():
    fake = FakeHardcover()
    fake.books = [book(1, authors=['Emma Wilson'])]
    fake.userBooks = [{'id': 51, 'book_id': 1, 'status_id': 3}]
    store = MemoryStore()
    store.files[sync_file_path(ACCOUNT['id'])] = json.dumps({'version': 1, 'account': ACCOUNT, 'lists': {}, 'authors': {}, 'works': {
        '1': {'book_id': 1, 'user_book_id': 51, 'sent': 'x'},
        '9': {'book_id': 1, 'user_book_id': 51, 'sent': 'x'}}})
    lines: list = []
    sync(fake, store, lines, unlinkAnonymous=True).run([{**work('1'), 'title': 'Fic 1', 'authors': ['Anonymous']}])
    assert not any(q.startswith('delete_') for q in sent_fields(fake))
    assert file_in(store)['works']['9']['book_id'] == 1
    assert any('another fic is still linked to it' in line for line in lines)


def test_an_anonymous_fic_linked_to_someone_elses_book_is_left_linked_unless_unlinking_is_asked_for():
    fake = FakeHardcover()
    fake.books = [book(1, authors=['Emma Wilson'])]
    store = MemoryStore()
    store.files[sync_file_path(ACCOUNT['id'])] = json.dumps({'version': 1, 'account': ACCOUNT, 'lists': {}, 'authors': {}, 'works': {
        '1': {'book_id': 1, 'journal_id': 61, 'sent': 'x', 'syncs': [{'at': '', 'did': 'made', 'changed': []}]}}})
    sync(fake, store).run([{**work('1'), 'title': 'Fic 1', 'authors': ['Anonymous']}])
    assert file_in(store)['works']['1']['book_id'] == 1
    assert not any(q.startswith('delete_') for q in sent_fields(fake))


def test_an_anonymous_fic_stays_linked_when_hardcover_answers_the_delete_but_keeps_the_entry():
    fake = FakeHardcover()
    fake.books = [book(1, authors=['Tracy Cooper'])]
    fake.userBooks = [{'id': 51, 'book_id': 1, 'status_id': 3}]
    fake.deletesIgnored = True
    store = MemoryStore()
    store.files[sync_file_path(ACCOUNT['id'])] = json.dumps({'version': 1, 'account': ACCOUNT, 'lists': {}, 'authors': {}, 'works': {
        '1': {'book_id': 1, 'user_book_id': 51, 'sent': 'x'}}})
    lines: list = []
    sync(fake, store, lines, unlinkAnonymous=True).run([{**work('1'), 'title': 'Fic 1', 'authors': ['Anonymous']}])
    assert file_in(store)['works']['1']['book_id'] == 1
    assert any('Fic 1 by Tracy Cooper' in line and 'still on your profile' in line for line in lines)


def test_an_anonymous_fic_stays_linked_when_what_was_added_cannot_be_taken_off():
    fake = FakeHardcover()
    fake.books = [book(1, authors=['Emma Wilson'])]
    store = MemoryStore()
    store.files[sync_file_path(ACCOUNT['id'])] = json.dumps({'version': 1, 'account': ACCOUNT, 'lists': {}, 'authors': {}, 'works': {
        '1': {'book_id': 1, 'journal_id': 61, 'sent': 'x', 'syncs': [{'at': '', 'did': 'made', 'changed': []}]}}})
    fake.journalEntries = [{'id': 61, 'book_id': 1, 'event': 'note'}]
    real = fake.mutate
    fake.mutate = lambda name, query: {'id': None} if name == 'delete_reading_journal' else real(name, query)
    lines: list = []
    sync(fake, store, lines, unlinkAnonymous=True).run([{**work('1'), 'title': 'Fic 1', 'authors': ['Anonymous']}])
    assert file_in(store)['works']['1']['book_id'] == 1
    assert any('tried again on the next sync' in line for line in lines)


def test_an_anonymous_fics_own_book_is_never_unlinked():
    fake = FakeHardcover()
    fake.books = [book(1, authors=['Someone'])]
    store = MemoryStore()
    store.files[sync_file_path(ACCOUNT['id'])] = json.dumps({'version': 1, 'account': ACCOUNT, 'lists': {}, 'authors': {}, 'works': {
        '1': {'book_id': 1, 'created_at': '2026-12-29T00:00:00Z', 'sent': 'x'}}})
    sync(fake, store, unlinkAnonymous=True).run([{**work('1'), 'title': 'Fic 1', 'authors': ['Anonymous']}])
    assert file_in(store)['works']['1']['book_id'] == 1
    assert not any(q.startswith('delete_') for q in sent_fields(fake))


def test_a_check_of_books_already_on_hardcover_says_so_even_when_every_one_is_in_order():
    fake = FakeHardcover()
    fake.books = [book(1, description='Already described.')]
    store = MemoryStore()
    sync(fake, store).run([work('1')])
    lines: list = []
    sync(fake, store, lines, recheckBooks=True).run([work('1')])
    assert 'Checked 1 book already on Hardcover for a description, the Fan Fiction category and a series.' in lines
    assert 'Every one of them was already filed as it should be - nothing changed.' in lines


def test_a_book_already_on_hardcover_by_the_fics_author_is_filed_as_fan_fiction_and_one_by_someone_else_left_alone():
    fake = FakeHardcover()
    fake.books = [book(1, description='', category=1), book(2, description='', category=1)]
    store = MemoryStore()
    lines: list = []
    # work 2's book is known from an earlier sync - but its author is not the fic's
    store.files[sync_file_path(ACCOUNT['id'])] = json.dumps({'version': 1, 'account': ACCOUNT, 'lists': {}, 'authors': {}, 'works': {'2': {'book_id': 2}}})
    fake.books[1]['authors'] = ['Someone Else']
    result = sync(fake, store, lines).run([work('1'), work('2')])
    edits = [q for q in sent_fields(fake) if q.startswith('update_book(')]
    assert len(edits) == 1
    assert 'update_book(id: 1,' in edits[0]
    assert 'book_category_id: 5' in edits[0]
    assert 'A summary.' in edits[0]
    assert result['filedIds'] == ['1']
    assert result['describedIds'] == ['1']
    assert any('work 2: its book on Hardcover is not by author2' in line for line in lines)
    assert file_in(store)['works']['2']['described'] is True


def in_series(work_id: str, part: int | None = None, **extra) -> dict:
    return work(work_id, series=[{'id': '55', 'title': 'The Saga', 'part': part if part is not None else int(work_id)}], **extra)


def test_the_fics_series_is_added_to_a_book_of_the_same_author_with_none_and_checked_again_when_the_fic_changes():
    fake = FakeHardcover()
    fake.books = [book(1), book(2, inSeries=True)]
    store = MemoryStore()
    sync(fake, store, bookWarnings=False).run([in_series('1'), in_series('2')])

    def edits():
        return [q for q in sent_fields(fake) if 'update_book(' in q]

    assert len(edits()) == 1
    assert 'update_book(id: 1,' in edits()[0]
    assert f"series: [{{series_id: {fake.series[0]['id']}, position: 1}}]" in edits()[0]
    assert fake.inserted('insert_author') == 0  # the book's own author made the series

    # unchanged: not looked at again; changed: looked at again
    before = len(fake.requests)
    sync(fake, store, bookWarnings=False).run([in_series('1'), in_series('2')])
    assert not any('book_series' in r['query'] for r in fake.requests[before:])
    sync(fake, store, bookWarnings=False).run([in_series('1', bookmark_notes='Changed my mind.'), in_series('2')])
    assert any('book_series' in r['query'] for r in fake.requests[before:])


def test_the_bar_moves_for_every_fic_every_step_is_named_and_a_wait_hardcover_asks_for_is_said():
    fake = FakeHardcover()
    fake.books = [book(n) for n in (1, 2, 3)]
    lines: list = []
    steps: list = []
    sync(fake, MemoryStore(), lines, steps).run([work('1'), work('2'), work('3')])
    assert [done for done, _, label in steps if label == 'Syncing profile entries'] == [1, 2, 3]
    assert any(total == 0 and label == 'Reading what was synced before' for _, total, label in steps)
    assert any(label.startswith('Syncing profile entries - reading') for _, _, label in steps)
    fake.on_waiting(12)
    assert lines[-1] == 'Hardcover asked FicFairy to slow down - waiting 12 seconds before carrying on.'
    assert steps[-1] == [0, 0, 'Waiting 12 seconds - Hardcover asked FicFairy to slow down']


def test_a_finished_fics_book_is_released_on_its_last_ao3_update_and_an_unfinished_one_has_no_date():
    fake = FakeHardcover()
    sync(fake, MemoryStore()).run([work('1', date_updated='14 Dec 2024'), work('2', chapters_published=1, chapters_total=None)])
    made = [q for q in fake.mutations if 'insert_book(' in q]
    assert 'release_date: "2024-12-14"' in next(q for q in made if '"Fic 1"' in q)
    assert 'release_date' not in next(q for q in made if '"Fic 2"' in q)


def test_a_made_book_goes_into_its_ao3_series_on_hardcover_one_made_before_else_a_new_one():
    fake = FakeHardcover()
    store = MemoryStore()
    sync(fake, store).run([in_series('1', 1), in_series('2', 2)])
    assert fake.inserted('insert_serie') == 1
    series_id = fake.series[0]['id']
    updates = [q for q in sent_fields(fake) if 'update_book(' in q]
    assert any(f'series: [{{series_id: {series_id}, position: 1}}]' in q for q in updates)
    assert any(f'series: [{{series_id: {series_id}, position: 2}}]' in q for q in updates)
    assert file_in(store)['series'] == {'55': series_id}


def test_an_explicit_rating_is_sent_as_a_content_warning_too():
    assert payload_for(work('1', warnings=['Graphic Depictions Of Violence']), D)['bookWarnings'] == ['Explicit', 'Graphic Depictions Of Violence']
    mature = payload_for(work('2', tags={**work('2')['tags'], 'rating': 'Mature'}), D)
    assert mature['bookWarnings'] == []


@pytest.mark.parametrize('chosen', [{}, {'workIds': ['1', '4', '5']}, {'workIds': ['4', '5']}])
def test_a_work_without_an_index_entry_is_never_sent_to_hardcover_in_a_whole_sync_or_ticked(chosen):
    index = [work('1'), work('4', unindexed=True), work('5', placeholder=True)]
    fake = FakeHardcover()
    fake.books = [book(1), book(4), book(5)]
    store = MemoryStore()
    result = sync(fake, store, **chosen).run(index)
    asked = '\n'.join(r['query'] + json.dumps(r['variables']) for r in fake.requests)
    assert not re.search('Fic 4|Fic 5|author4|author5', asked)
    assert result['considered'] == (0 if 'workIds' in chosen and '1' not in chosen['workIds'] else 1)
    text = store.files.get(sync_file_path(ACCOUNT['id']))
    if text: assert '4' not in json.loads(text)['works']


def test_fic_pages_are_made_for_recs_first_then_rated_fics_then_the_newest_bookmarks():
    works = [work('1', date_bookmarked='2026-01-01'), work('2', date_bookmarked='2026-03-01'),
             work('3', bookmark_tags=['4'], date_bookmarked='2026-01-02'), work('4', bookmark_rec=True, date_bookmarked='2025-01-01')]
    assert [w['id'] for w in creation_order(works, D)] == ['4', '3', '2', '1']
    assert [w['id'] for w in creation_order(works, opts(createOrder='oldest'))] == ['4', '1', '3', '2']

# endregion


# region filed as fan fiction

def test_new_fic_pages_are_filed_the_way_hardcovers_own_fan_fiction_is():
    assert filing_from([
        {'literary_type_id': 1, 'editions': [{'reading_format_id': 4, 'edition_format': 'Web'}]},
        {'literary_type_id': 1, 'editions': [{'reading_format_id': 4, 'edition_format': 'Web'}, {'reading_format_id': 1, 'edition_format': None}]},
        {'literary_type_id': None, 'editions': []},
    ]) == {'literary_type_id': 1, 'reading_format_id': 4, 'edition_format': 'Web'}
    assert filing_from([]) == DEFAULT_FILING


@pytest.mark.parametrize('late', ['update', 'later'])
def test_a_new_books_page_address_is_saved_in_the_same_sync_though_creating_it_gave_none(late):
    fake = FakeHardcover()
    fake.slugLate = late
    store = MemoryStore()
    sync(fake, store).run([work('1')])
    path = next(key for key in store.files if key.startswith('hardcover/'))
    saved = json.loads(store.files[path])['works']['1']
    assert saved['slug'] == f"fic-{saved['book_id']}"
    # asked for by id only when the details' answer still had none
    assert any('books(where: {id' in r['query'] for r in fake.requests) == (late == 'later')


def test_a_fic_page_is_made_by_its_title_set_as_fan_fiction_with_its_description_and_said_if_it_did_not_take():
    fake = FakeHardcover()
    made = sync(fake, MemoryStore()).run([work('1')])
    insert = next(q for q in fake.mutations if 'insert_book(' in q)
    assert 'title: "Fic 1"' in insert
    assert 'reading_format_id: 4' in insert
    assert 'edition_format: "Web"' in insert
    assert 'isbn' not in insert
    update = next(q for q in fake.mutations if 'update_book(' in q)
    assert f'book_category_id: {FAN_FICTION}' in update
    assert 'description: "A summary.\\n\\n(Heated Rivalry fanfiction)"' in update
    assert made['notFiled'] == []

    fake.categoryAfterUpdate = 1
    again = sync(fake, MemoryStore()).run([work('2')])
    assert [p['id'] for p in again['notFiled']] == ['2']


def test_a_new_book_hardcover_is_still_processing_is_filed_again_before_the_sync_ends():
    fake = FakeHardcover()
    fake.processingFor = 2
    lines: list = []
    store = MemoryStore()
    made = sync(fake, store, lines).run([work('1'), work('2')])
    # each new book tried once as it is made; the first two refused, then both filed in the first pass at the end
    assert len([q for q in fake.mutations if 'update_book(' in q]) == 4
    assert fake.paused == list(hardcover.FILING_WAITS[:1])
    assert made['notFiled'] == []
    assert any('filed its new book as Fan Fiction on another try' in line for line in lines)
    assert all(file_in(store)['works'][i]['described'] is True for i in ['1', '2'])


def test_a_new_book_still_not_filed_after_every_wait_is_filed_on_the_next_sync():
    fake = FakeHardcover()
    fake.processingFor = 99
    store = MemoryStore()
    made = sync(fake, store).run([work('1')])
    assert len([q for q in fake.mutations if 'update_book(' in q]) == 1 + len(hardcover.FILING_WAITS)
    assert [p['id'] for p in made['notFiled']] == ['1']
    assert file_in(store)['works']['1']['described'] is False
    fake.processingFor = 0
    fake.books = [{'id': file_in(store)['works']['1']['book_id'], 'slug': 'x', 'title': 'Fic 1', 'authors': ['author1'], 'category': 1}]
    fake.requests.clear()
    sync(fake, store).run([work('1')])
    assert any(f'book_category_id: {FAN_FICTION}' in q for q in fake.mutations if 'update_book(' in q)


def test_a_book_is_checked_as_it_would_be_sent_and_never_sent_without_a_title_or_author():
    assert hardcover.book_problem({'title': ' ', 'contributions': [{'author_id': 1}]}) == 'it has no title'
    assert hardcover.book_problem({'title': 'A', 'contributions': []}) == 'it has no author'
    assert hardcover.book_problem({'title': 'A', 'contributions': [{'author_id': None}]}) == 'it has no author'
    assert hardcover.book_problem({'title': 'A', 'contributions': [{'author_id': 3}]}) == ''

# endregion


# region never the 51st new book

def test_no_more_new_books_are_asked_for_than_are_left_of_the_50_a_day_and_the_rest_carry_on():
    fake = FakeHardcover()
    fake.madeToday = 48
    fake.books = [{'id': 1, 'slug': 'on-hardcover', 'title': 'Fic 9', 'authors': ['author9']}]
    store = MemoryStore()
    result = sync(fake, store).run([work(i) for i in ['1', '2', '3', '4', '9']])
    assert fake.inserted('insert_book') == 2
    assert result['booksMade'] == 2
    assert result['limitReached'] is True
    assert len(result['waiting']) == 2
    # the fic already on Hardcover was still synced
    assert file_in(store)['works']['9']['book_id'] == 1
    assert len(file_in(store)['works']['9']['syncs']) == 1


def test_the_fic_pages_this_library_made_in_the_last_day_count_too_and_the_larger_count_is_taken():
    fake = FakeHardcover()
    fake.madeToday = 0
    store = MemoryStore()
    a_minute_ago = hardcover.iso_time(1798459200000 - 60_000)
    recent = {str(100 + i): {'book_id': i + 1, 'created_at': a_minute_ago} for i in range(50)}
    store.write(sync_file_path(ACCOUNT['id']), json.dumps({'account': ACCOUNT, 'works': recent, 'lists': {}, 'authors': {}}))
    result = sync(fake, store).run([work('1')])
    assert fake.inserted('insert_book') == 0
    assert [w['id'] for w in result['waiting']] == ['1']


def test_fic_pages_stop_being_made_at_once_when_hardcover_says_throttled_and_it_is_never_asked_again():
    fake = FakeHardcover()
    fake.throttleAfter = 1
    result = sync(fake, MemoryStore()).run([work(i) for i in ['1', '2', '3', '4']])
    assert fake.inserted('insert_book') == 2
    assert result['booksMade'] == 1
    assert result['limitReached'] is True
    assert len(result['waiting']) == 3


def test_no_fic_pages_are_made_when_not_asked_and_the_fics_not_on_hardcover_are_listed():
    fake = FakeHardcover()
    result = sync(fake, MemoryStore(), create=False).run([work('1')])
    assert fake.inserted('insert_book') == 0
    assert [w['error'] for w in result['waiting']] == ['not on Hardcover']

# endregion


# region the profile entry, and syncing again

def test_a_new_entry_is_marked_read_as_an_import_at_the_privacy_asked_for_with_its_note_and_lists():
    fake = FakeHardcover()
    fake.books = [book(1)]
    store = MemoryStore()
    result = sync(fake, store, entryPrivacy=2).run([work('1', bookmark_tags=['5'], bookmark_notes='yes')])
    every = '\n'.join(fake.mutations)
    assert 'insert_user_book(object: {book_id: 1, status_id: 3, rating: 5, privacy_setting_id: 2, imported: true})' in every
    assert 'insert_reading_journal(' in every
    assert 'entry: "yes"' in every
    assert 'privacy_setting_id: 3' in every
    assert '{tag: "Heated Rivalry", category: "Tag", spoiler: false}' in every
    assert '{tag: "fic"' not in every
    assert fake.inserted('insert_list_book') == 1
    assert result['made'] == 1
    file = file_in(store)
    assert is_sync_file(file)
    assert file['works']['1']['syncs'][0]['did'] == 'made'
    assert file['lists']['Fanfiction']


def test_a_fic_whose_data_has_not_changed_is_passed_over_without_asking_hardcover_about_it():
    fake = FakeHardcover()
    fake.books = [book(1)]
    store = MemoryStore()
    sync(fake, store).run([work('1')])
    fake.requests = []
    result = sync(fake, store).run([work('1')])
    assert result['unchanged'] == 1
    assert fake.requests == []


EVERY_BOOK_KIND = dict(bookAo3Tags=True, bookFandoms=True, bookRelationships=True, bookCharacters=True, bookAdditional=True)


def test_the_fics_own_tags_go_on_its_book_only_when_asked_keeping_the_accounts_tags_and_once():
    fake = FakeHardcover()
    fake.books = [book(1)]
    fake.taggings = [
        {'taggable_id': 1, 'spoiler': False, 'tag': {'tag': 'Romance', 'tag_category': {'category': 'Genre'}}},
        {'taggable_id': 1, 'spoiler': False, 'tag': {'tag': 'fluff', 'tag_category': {'category': 'Tag'}}},
    ]
    store = MemoryStore()
    sync(fake, store, bookWarnings=False).run([work('1')])
    assert fake.inserted('upsert_tags') == 0
    assert not any('taggings(' in r['query'] for r in fake.requests)

    fake.requests = []
    lines: list = []
    sync(fake, store, lines, **EVERY_BOOK_KIND, bookWarnings=False).run([work('1')])
    upsert = next(q for q in fake.mutations if 'upsert_tags(' in q)
    assert 'upsert_tags(id: 1, type: "Book"' in upsert
    for tag in ['Romance', 'Heated Rivalry', 'A/B', 'A', 'B']: assert f'tag: "{tag}"' in upsert
    # the account's own Fluff is kept as it was, not sent twice
    assert len(re.findall('luff', upsert)) == 1
    # the rating, warnings and categories are not tags
    assert 'Explicit' not in upsert
    assert 'M/M' not in upsert
    assert 'tags' in next(line for line in lines if line.startswith('work 1:'))

    fake.requests = []
    assert sync(fake, store, **EVERY_BOOK_KIND, bookWarnings=False).run([work('1')])['unchanged'] == 1
    assert fake.requests == []


def test_every_fic_is_set_to_the_status_chosen_once_and_read_the_default_changes_no_fingerprint():
    fake = FakeHardcover()
    fake.books = [book(1), book(2)]
    fake.userBooks = [{'id': 50, 'book_id': 1, 'status_id': 3, 'rating': None, 'privacy_setting_id': 3}]
    store = MemoryStore()
    sync(fake, store, status=4).run([work('1'), work('2')])
    assert 'status_id: 4' in next(q for q in fake.mutations if 'insert_user_book(' in q)
    assert 'update_user_book(id: 50, object: {status_id: 4}' in next(q for q in fake.mutations if 'update_user_book(' in q)
    # moved back by hand on Hardcover: a sync with nothing new to say leaves it
    fake.userBooks[0]['status_id'] = 3
    fake.requests = []
    sync(fake, store, status=4, rate=False).run([work('1')])
    assert fake.inserted('update_user_book') == 0

    # Read adds nothing to what was sent, so a library synced before the choice is not sent again
    read = MemoryStore()
    sync(fake, read).run([work('1')])
    fake.requests = []
    assert sync(fake, read, status=3).run([work('1')])['unchanged'] == 1


def test_a_fics_own_tags_are_listed_in_ao3s_order_each_once():
    assert fic_tags_of(work('1', fandoms=['Heated Rivalry', 'heated rivalry'])) == ['Heated Rivalry', 'A/B', 'A', 'B', 'Fluff']
    assert payload_for(work('1'), opts(bookWarnings=False))['bookTags'] is None


def test_the_book_gets_the_fics_own_tags_bookmark_tags_and_custom_tags_as_chosen_never_a_rating_or_rec_each_once():
    fic = work('1', bookmark_rec=True, bookmark_tags=['comfort', '4 stars', 'rec', 'fluff'])
    assert payload_for(fic, opts(**EVERY_BOOK_KIND, bookmarkTags=True))['bookTags'] == ['Heated Rivalry', 'A/B', 'A', 'B', 'Fluff']
    assert payload_for(fic, opts(**EVERY_BOOK_KIND, bookBookmarkTags=True))['bookTags'] == ['Heated Rivalry', 'A/B', 'A', 'B', 'Fluff', 'comfort']
    assert payload_for(fic, opts(bookBookmarkTags=True))['bookTags'] == ['comfort', 'fluff']
    assert payload_for(fic, opts(useBookTags=True, bookCustomTags='fanfic, comfort'))['bookTags'] == ['fanfic', 'comfort']
    # the journal's bookmark tags box says nothing about the book
    assert payload_for(fic, opts(bookmarkTags=True, bookWarnings=False))['bookTags'] is None


def test_a_synced_fics_book_page_address_is_fetched_when_saved_without_one_and_nothing_asked_once_known():
    fake = FakeHardcover()
    fake.books = [{'id': 1, 'slug': '', 'title': 'Fic 1', 'authors': ['author1']}]
    store = MemoryStore()
    sync(fake, store).run([work('1')])
    path = next(key for key in store.files if key.startswith('hardcover/'))
    assert not json.loads(store.files[path])['works']['1'].get('slug')

    fake.books[0]['slug'] = 'fic-1'
    fake.requests = []
    sync(fake, store).run([work('1')])
    assert json.loads(store.files[path])['works']['1']['slug'] == 'fic-1'
    assert len(fake.requests) == 1

    fake.requests = []
    sync(fake, store).run([work('1')])
    assert fake.requests == []


def test_only_fics_not_yet_on_the_profile_are_added_when_asked_skipping_any_with_a_status_or_a_journal_entry():
    fake = FakeHardcover()
    fake.books = [book(n) for n in (1, 2, 3, 4)]
    fake.userBooks = [{'id': 50, 'book_id': 1, 'status_id': 1, 'rating': None, 'privacy_setting_id': 3}]
    fake.journaled = [2]
    lines: list = []
    result = sync(fake, MemoryStore(), lines, onlyNew=True).run([work('1'), work('2'), work('3'), work('4')])
    assert result['skipped'] == 2
    assert result['skippedIds'] == ['1', '2']
    assert result['made'] == 2
    assert '2 skipped (already in your Hardcover).' in lines
    every = '\n'.join(fake.mutations)
    assert 'book_id: 1,' not in every
    assert 'book_id: 2,' not in every
    assert fake.inserted('insert_user_book') == 2
    # and the books were looked for once, not again for the fics left
    assert len([r for r in fake.requests if 'books(where: {title' in r['query']]) == 1


def noted(work_id: str) -> dict:
    return work(work_id, bookmark_notes='yes', bookmark_tags=['comfort'])


def test_the_tags_of_a_fic_already_on_the_profile_are_left_when_asked_and_a_new_one_still_tagged():
    fake = FakeHardcover()
    fake.books = [book(n) for n in (1, 2, 3)]
    # 1 is in the library, 2 has only a journal entry of the reader's, 3 is new to the profile
    fake.userBooks = [{'id': 50, 'book_id': 1, 'status_id': 3, 'rating': None, 'privacy_setting_id': 3}]
    fake.journaled = [2]
    sync(fake, MemoryStore(), keepBookTags=True, keepJournalTags=True, **EVERY_BOOK_KIND, bookBookmarkTags=True, bookmarkTags=True) \
        .run([noted('1'), noted('2'), noted('3')])
    notes = [q for q in sent_fields(fake) if 'insert_reading_journal' in q]
    assert len(notes) == 3
    assert 'tags: []' in next(q for q in notes if 'book_id: 1,' in q)
    assert 'tags: []' in next(q for q in notes if 'book_id: 2,' in q)
    assert 'tag: "comfort"' in next(q for q in notes if 'book_id: 3,' in q)
    upserts = [q for q in sent_fields(fake) if 'upsert_tags' in q]
    assert len(upserts) == 1
    assert 'upsert_tags(id: 3,' in upserts[0]


def test_only_the_tags_asked_to_be_kept_are_kept_a_fic_there_can_keep_its_journal_tags_and_still_get_book_tags():
    fake = FakeHardcover()
    fake.books = [book(1)]
    fake.userBooks = [{'id': 50, 'book_id': 1, 'status_id': 3, 'rating': None, 'privacy_setting_id': 3}]
    sync(fake, MemoryStore(), keepJournalTags=True, **EVERY_BOOK_KIND, bookmarkTags=True).run([noted('1')])
    sent = sent_fields(fake)
    assert 'tags: []' in first(sent, 'insert_reading_journal')
    assert len([q for q in sent if 'upsert_tags(id: 1,' in q]) == 1


def test_a_books_tags_are_kept_and_the_journal_entry_still_tagged_when_only_the_books_are_to_be_kept():
    fake = FakeHardcover()
    fake.books = [book(1)]
    fake.userBooks = [{'id': 50, 'book_id': 1, 'status_id': 3, 'rating': None, 'privacy_setting_id': 3}]
    sync(fake, MemoryStore(), keepBookTags=True, **EVERY_BOOK_KIND, bookmarkTags=True).run([noted('1')])
    sent = sent_fields(fake)
    assert 'tag: "comfort"' in first(sent, 'insert_reading_journal')
    assert [q for q in sent if 'upsert_tags' in q] == []


def test_the_tags_held_back_are_added_once_new_tags_may_be_and_what_was_tagged_is_left_alone():
    fake = FakeHardcover()
    fake.books = [book(1), book(2)]
    fake.userBooks = [{'id': 50, 'book_id': 1, 'status_id': 3, 'rating': None, 'privacy_setting_id': 3}]
    fake.taggings = [{'taggable_id': 1, 'spoiler': False, 'tag': {'tag': 'Heated Rivalry', 'tag_category': {'category': 'Tag'}}}]
    store = MemoryStore()
    chosen = dict(**EVERY_BOOK_KIND, bookBookmarkTags=True, bookmarkTags=True)
    sync(fake, store, **chosen, keepBookTags=True, keepJournalTags=True).run([noted('1'), noted('2')])
    # held again: nothing to send while the setting stays
    fake.userBooks.append({'id': 51, 'book_id': 2, 'status_id': 3, 'rating': None, 'privacy_setting_id': 3})
    fake.requests = []
    again = sync(fake, store, **chosen, keepBookTags=True, keepJournalTags=True).run([noted('1'), noted('2')])
    assert again['unchanged'] == 2
    assert fake.mutations == []
    # allowed again: fic 1 gets the tags held back - only those not on Hardcover already - and fic 2 nothing new
    fake.requests = []
    sync(fake, store, **chosen).run([noted('1'), noted('2')])
    sent = sent_fields(fake)
    assert 'tag: "comfort"' in first(sent, 'update_reading_journal(')
    assert len([q for q in sent if 'update_reading_journal(' in q]) == 1
    upserts = [q for q in sent if 'upsert_tags' in q]
    assert len(upserts) == 1
    assert 'upsert_tags(id: 1,' in upserts[0]
    assert 'tag: "Heated Rivalry"' in upserts[0]
    assert 'tag: "Fluff"' in upserts[0]
    assert 'tag: "comfort"' in upserts[0]
    assert len(re.findall('Heated Rivalry', upserts[0])) == 1


def test_the_syncs_own_note_on_a_fic_already_there_is_updated_without_touching_its_tags_when_asked():
    fake = FakeHardcover()
    fake.books = [book(1)]
    store = MemoryStore()
    sync(fake, store).run([work('1', bookmark_notes='first')])
    fake.userBooks = [{'id': 50, 'book_id': 1, 'status_id': 3, 'rating': None, 'privacy_setting_id': 3}]
    fake.requests = []
    sync(fake, store, keepJournalTags=True).run([work('1', bookmark_notes='second')])
    update = next(q for q in fake.mutations if 'update_reading_journal(' in q)
    assert 'entry: "second"' in update
    assert 'tags' not in update


def test_fics_already_on_the_profile_are_updated_by_default():
    fake = FakeHardcover()
    fake.books = [book(1)]
    fake.userBooks = [{'id': 50, 'book_id': 1, 'status_id': 1, 'rating': None, 'privacy_setting_id': 3}]
    fake.journaled = [1]
    result = sync(fake, MemoryStore()).run([work('1')])
    assert result['skipped'] == 0
    assert result['updated'] == 1
    assert not any('distinct_on' in r['query'] for r in fake.requests)


def test_the_star_rating_follows_the_bookmarks_rating_tag_and_a_hand_set_one_is_left_while_it_does_not_change():
    fake = FakeHardcover()
    fake.books = [book(1)]
    store = MemoryStore()
    sync(fake, store, journal=False).run([work('1', bookmark_tags=['4 stars'])])
    assert 'rating: 4' in '\n'.join(fake.mutations)
    # rated 3 by hand on Hardcover: kept while the tag still says 4
    fake.userBooks = [{'id': 50, 'book_id': 1, 'status_id': 3, 'rating': 3, 'privacy_setting_id': 3}]
    fake.requests = []
    assert sync(fake, store, journal=False).run([work('1', bookmark_tags=['4 stars'])])['unchanged'] == 1
    assert fake.mutations == []
    # the tag changed to 5: the rating follows
    result = sync(fake, store, journal=False).run([work('1', bookmark_tags=['⭐️⭐️⭐️⭐️⭐️'])])
    assert 'update_user_book(id: 50, object: {rating: 5}' in next(q for q in fake.mutations if 'update_user_book' in q)
    assert result['updated'] == 1
    # and from 5 to 4.5
    fake.userBooks = [{'id': 50, 'book_id': 1, 'status_id': 3, 'rating': 5, 'privacy_setting_id': 3}]
    fake.requests = []
    sync(fake, store, journal=False).run([work('1', bookmark_tags=['4.5'])])
    assert 'rating: 4.5' in next(q for q in fake.mutations if 'update_user_book' in q)


def test_only_what_changed_is_updated_and_read_is_never_set_again_on_an_entry_already_read():
    fake = FakeHardcover()
    fake.books = [book(1)]
    store = MemoryStore()
    sync(fake, store, journal=False).run([work('1')])
    fake.userBooks = [{'id': 50, 'book_id': 1, 'status_id': 3, 'rating': None, 'privacy_setting_id': 3}]
    fake.requests = []
    result = sync(fake, store, journal=False).run([work('1', bookmark_tags=['4 stars'])])
    update = next(q for q in fake.mutations if 'update_user_book' in q)
    assert 'rating: 4' in update
    assert 'status_id' not in update
    assert 'private_notes' not in update
    assert fake.inserted('insert_user_book') == 0
    assert result['updated'] == 1
    assert [s['did'] for s in file_in(store)['works']['1']['syncs']] == ['made', 'updated']


def test_the_journal_entry_is_updated_in_place_when_the_comment_changes_leaving_the_private_notes_alone():
    fake = FakeHardcover()
    fake.books = [book(1)]
    store = MemoryStore()
    sync(fake, store).run([work('1', bookmark_notes='first')])
    fake.userBooks = [{'id': 50, 'book_id': 1, 'status_id': 3, 'rating': None, 'privacy_setting_id': 3}]
    fake.requests = []
    sync(fake, store).run([work('1', bookmark_notes='second')])
    every = '\n'.join(fake.mutations)
    assert 'update_reading_journal(' in every
    assert 'entry: "second"' in every
    assert 'private_notes' not in every
    assert fake.inserted('insert_reading_journal') == 0


def test_the_journal_entry_is_written_at_the_privacy_asked_for_and_updated_when_that_changes():
    fake = FakeHardcover()
    fake.books = [book(1)]
    store = MemoryStore()
    sync(fake, store).run([work('1', bookmark_notes='yes')])
    assert 'privacy_setting_id: 3' in next(q for q in fake.mutations if 'insert_reading_journal' in q)
    fake.userBooks = [{'id': 50, 'book_id': 1, 'status_id': 3, 'rating': None, 'privacy_setting_id': 3}]
    fake.requests = []
    sync(fake, store, journalPrivacy=1).run([work('1', bookmark_notes='yes')])
    assert 'privacy_setting_id: 1' in next(q for q in fake.mutations if 'update_reading_journal' in q)
    assert 'update_user_book' not in '\n'.join(fake.mutations)


def test_no_journal_entry_is_written_when_none_is_asked_for():
    fake = FakeHardcover()
    fake.books = [book(1)]
    sync(fake, MemoryStore(), journal=False).run([work('1', bookmark_notes='yes')])
    every = '\n'.join(fake.mutations)
    assert 'reading_journal' not in every
    assert 'private_notes' not in every


def test_a_fic_leaves_the_rec_list_it_was_put_on_once_no_longer_a_rec_and_no_other_list():
    fake = FakeHardcover()
    fake.books = [book(1)]
    store = MemoryStore()
    sync(fake, store).run([work('1', bookmark_rec=True)])
    fake.userBooks = [{'id': 50, 'book_id': 1, 'status_id': 3, 'rating': None, 'privacy_setting_id': 3}]
    listed = file_in(store)['works']['1']['list_books']
    fake.listBooks = [{'id': list_book, 'list_id': int(list_id), 'book_id': 1} for list_id, list_book in listed.items()]
    fake.requests = []
    sync(fake, store).run([work('1', bookmark_rec=False)])
    deletes = re.findall(r'delete_list_book\(id: \d+\)', '\n'.join(fake.mutations))
    rec_list = file_in(store)['lists']['Fanfiction recs']
    assert deletes == [f'delete_list_book(id: {listed[str(rec_list)]})']


def test_every_request_keeps_within_hardcovers_burst():
    fake = FakeHardcover()
    fake.books = [{'id': i + 1, 'slug': f'f{i}', 'title': f'Fic {i + 1}', 'authors': [f'author{i + 1}']} for i in range(30)]
    sync(fake, MemoryStore()).run([work(str(b['id'])) for b in fake.books])
    for request in fake.requests:
        fields = len(re.findall(r'm\d+: ', request['query'])) or 1 if request['query'].startswith('mutation') else 1
        assert fields <= 10
        assert request['cost'] == fields

# endregion


# region stopping, and the file

class Stops(FakeHardcover):
    """Hardcover, until the sync is stopped after a number of requests."""

    def __init__(self, after: int):
        super().__init__()
        self.after = after

    def query(self, query, variables=None, cost=1):
        if len(self.requests) >= self.after: raise hardcover.HardcoverStopped()
        return super().query(query, variables, cost)


def test_a_stopped_sync_says_so_keeps_what_it_did_and_is_judged_stopped():
    fake = Stops(after=6)
    fake.books = [book(n) for n in (1, 2, 3)]
    store = MemoryStore()
    lines: list = []
    result = sync(fake, store, lines).run([work('1'), work('2'), work('3')])
    assert lines[-1] == 'Stopped. Everything synced so far is kept.'
    assert result['finished'] is False
    assert hardcover.sync_status(result) == 'stopped'
    # the file is still written, with the sync's summary as its last
    assert file_in(store)['last']['finished'] is False


def test_the_sync_file_is_written_with_one_space_indents_as_the_page_wrote_it():
    fake = FakeHardcover()
    fake.books = [book(1)]
    store = MemoryStore()
    sync(fake, store).run([work('1')])
    text = store.files[sync_file_path(ACCOUNT['id'])]
    assert text.startswith('{\n "version": 1,\n "account": {\n  "id": 7,')
    assert not text.endswith('\n')


def test_a_damaged_sync_file_starts_afresh_and_keeps_only_entries_with_a_book():
    account = {'id': 7, 'username': 'reader'}
    assert hardcover.read_sync_file('{not json', account) == hardcover.empty_sync_file(account)
    read = hardcover.read_sync_file(json.dumps({'works': {'1': {'book_id': 5}, '2': {'book_id': '5'}, '3': None}, 'lists': [], 'last': {'at': 'x'}}), account)
    assert list(read['works']) == ['1']
    assert read['lists'] == {}
    assert read['last'] == {'at': 'x'}

# endregion


def test_the_defaults_are_the_owners():
    """What a sync starts with when nothing was chosen (the owner's, 2026-12-29) - the page's must match."""

    d = DEFAULT_SYNC_OPTIONS
    # library entries: Read, only you, rated, the fic's relationships, freeforms and rating and
    # category, bookmark tags, the rec tag and the archive warnings - characters and custom tags not
    assert (d['status'], d['entryPrivacy'], d['rate']) == (hardcover.STATUS_READ, 3, True)
    assert (d['bookAo3Tags'], d['bookRelationships'], d['bookAdditional'], d['bookRating']) == (True, True, True, True)
    assert (d['bookCharacters'], d['bookFandoms'], d['useBookTags'], d['keepBookTags']) == (False, False, False, False)
    assert (d['bookBookmarkTags'], d['bookRecTag'], d['bookWarnings']) == (True, True, True)
    # journal entries: made, with the comment and bookmark tags and the rec tag, only you
    assert (d['journal'], d['journalComment'], d['journalPrivacy'], d['bookmarkTags'], d['journalRecTag']) == (True, True, 3, True, True)
    assert (d['journalAo3Tags'], d['useEntryTag'], d['keepJournalTags']) == (False, False, False)
    # lists: synced fics on one, recs and fandoms not, new ones seen by you alone
    assert (d['useMainList'], d['useRecList'], d['fandomLists'], d['listPrivacy']) == (True, False, False, 3)


# region resetting a fic on Hardcover

def test_resetting_takes_everything_of_the_readers_off_the_book_and_forgets_the_link_and_syncs_nothing():
    fake = FakeHardcover()
    store = MemoryStore()
    path = hardcover.sync_file_path(ACCOUNT['id'])
    store.files[path] = json.dumps({'works': {
        '1': {'book_id': 501, 'list_books': {'Fanfiction': 71}},
        '2': {'book_id': 502},
        '3': {'book_id': 503},
    }})
    fake.userBooks = [{'id': 11, 'book_id': 501}, {'id': 12, 'book_id': 503}]
    fake.journalEntries = [{'id': 21, 'book_id': 501, 'event': 'note'}, {'id': 22, 'book_id': 501, 'event': 'read'}]
    fake.listBooks = [{'id': 72, 'list_id': 9, 'book_id': 501}]
    fake.taggings = [{'taggable_id': 501, 'spoiler': False, 'tag': {'tag': 'fluff', 'tag_category': {'category': 'Tag'}}}]
    lines: list = []
    result = sync(fake, store, lines, resetHistory=True, workIds=['1', '4']).run([work('1'), work('2'), work('3'), work('4')])

    sent = [q for q in fake.mutations]
    assert any('delete_user_book(id: 11)' in q for q in sent)
    assert any('delete_reading_journal(id: 21)' in q for q in sent) and any('delete_reading_journal(id: 22)' in q for q in sent)
    assert any('delete_list_book(id: 72)' in q for q in sent) and any('delete_list_book(id: 71)' in q for q in sent)
    assert any('upsert_tags(id: 501, type: "Book", tags: [])' in q for q in sent)
    # the other fics' books are never touched, and nothing is synced or made
    assert not any('delete_user_book(id: 12)' in q for q in sent)
    assert not any('insert_' in q or 'update_book' in q or 'insert_user_book' in q for q in sent)
    assert sorted(file_in(store)['works']) == ['2', '3']
    assert result['resetIds'] == ['1']
    assert any('work 4: not linked to Hardcover' in line for line in lines)
    assert hardcover.run_info('reader', result, 0)['reset'] == ['1']


def test_a_book_another_fic_is_still_linked_to_is_only_unlinked_when_reset():
    fake = FakeHardcover()
    store = MemoryStore()
    store.files[hardcover.sync_file_path(ACCOUNT['id'])] = json.dumps({'works': {'1': {'book_id': 501}, '2': {'book_id': 501}}})
    fake.userBooks = [{'id': 11, 'book_id': 501}]
    sync(fake, store, resetHistory=True, workIds=['1']).run([work('1'), work('2')])
    assert not any('delete_' in q or 'upsert_tags' in q for q in fake.mutations)
    assert sorted(file_in(store)['works']) == ['2']


def test_a_reset_hardcover_will_not_take_keeps_the_link_and_is_a_failure():
    fake = FakeHardcover()
    fake.deletesIgnored = True
    store = MemoryStore()
    store.files[hardcover.sync_file_path(ACCOUNT['id'])] = json.dumps({'works': {'1': {'book_id': 501}}})
    fake.userBooks = [{'id': 11, 'book_id': 501}]
    result = sync(fake, store, resetHistory=True, workIds=['1']).run([work('1')])
    assert '1' in file_in(store)['works']
    assert result['failures'] and 'still on your profile' in result['failures'][0]['error']
    assert hardcover.sync_status(result) == 'partial'

# endregion
