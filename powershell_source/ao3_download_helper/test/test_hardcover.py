"""Talking to Hardcover: the sign-in the page lends a sync, and the paced API.

The API and the refresh tests are ported from the page's hardcover.spec.ts, which the helper's
sync replaced; the page's own sign-in (PKCE, the way back) stays the page's and is tested there.
Tokens here are made up (`r1`, `a2`) - nothing real is ever written into the repository.
"""

import json

import pytest
import requests

from source_code import hardcover
from source_code.hardcover import (
    BURST, GRAPHQL_URL, TOKEN_URL, HardcoverApi, HardcoverError, HardcoverSession, HardcoverStopped, SignInEnded,
    check_account, read_options, request_name, run_info, sync_status,
)

CLIENT = '00000000-1111-2222-3333-444444444444'


class Answer:
    """A requests-like response."""

    def __init__(self, body='', status=200, headers=None):
        self.status_code = status
        self.content = (body if isinstance(body, str) else json.dumps(body, separators=(',', ':'))).encode('utf-8')
        self.headers = requests.structures.CaseInsensitiveDict(headers or {})


class Clock:
    """Time that moves only when something waits on it, so pacing is measured, never slept."""

    def __init__(self):
        self.at = 1_000_000.0
        self.waited = 0.0

    def now(self):
        return self.at

    def wait(self, seconds):
        self.waited += seconds
        self.at += seconds


class Poster:
    """Hardcover's endpoints, answered by the handlers in turn - each call recorded."""

    def __init__(self, *handlers):
        self.handlers = list(handlers)
        self.calls = []

    def __call__(self, url, **kwargs):
        self.calls.append({'url': url, **kwargs})
        for handler in self.handlers:
            answer = handler(url, kwargs)
            if answer is not None: return answer
        raise AssertionError(f'nothing answers {url}')


class Tokens:
    def token(self):
        return 'a'

    def forget_access_token(self):
        pass


def api_with(*handlers, clock=None, **kwargs):
    clock = clock or Clock()
    poster = Poster(*handlers)
    return HardcoverApi(Tokens(), wait=clock.wait, now=clock.now, post=poster, **kwargs), clock, poster


# region the sign-in lent to a sync

def test_the_new_refresh_token_hardcover_hands_back_is_kept_on_every_refresh_never_spending_one_twice():
    clock = Clock()
    n = [1]

    def token(url, kwargs):
        assert url == TOKEN_URL
        assert kwargs['data']['refresh_token'] == f'r{n[0]}'
        assert kwargs['data']['client_id'] == CLIENT
        assert kwargs['data']['grant_type'] == 'refresh_token'
        n[0] += 1
        return Answer({'access_token': f'a{n[0]}', 'refresh_token': f'r{n[0]}', 'expires_in': 60})

    session = HardcoverSession('r1', CLIENT, post=Poster(token), now=clock.now)
    assert session.token() == 'a2'
    clock.at += 120
    assert session.token() == 'a3'
    assert session.refresh_token == 'r3'


def test_the_first_call_always_refreshes_and_a_token_good_for_a_minute_more_is_reused():
    clock = Clock()
    poster = Poster(lambda url, kw: Answer({'access_token': 'a2', 'refresh_token': 'r2', 'expires_in': 3600}))
    session = HardcoverSession('r1', CLIENT, post=poster, now=clock.now)
    assert session.token() == 'a2'
    clock.at += 3600 - 61
    assert session.token() == 'a2'
    assert len(poster.calls) == 1
    session.forget_access_token()
    session.token()
    assert len(poster.calls) == 2


def test_the_new_refresh_token_is_told_the_moment_hardcover_hands_it_over():
    told = []
    session = HardcoverSession('r1', CLIENT, post=Poster(lambda url, kw: Answer({'access_token': 'a2', 'refresh_token': 'r2'})))
    session.on_refreshed = told.append
    session.token()
    assert told == ['r2']


@pytest.mark.parametrize('status', [400, 401])
def test_the_sign_in_ends_when_hardcover_refuses_the_refresh_token(status):
    session = HardcoverSession('gone', CLIENT, post=Poster(lambda url, kw: Answer({'error': 'invalid_grant'}, status)))
    with pytest.raises(SignInEnded, match='sign in again'):
        session.token()
    assert session.ended is True
    # and nothing is asked of Hardcover again with it
    with pytest.raises(SignInEnded):
        session.token()


def test_any_other_refusal_of_a_refresh_is_said_with_its_status_and_leaves_the_sign_in():
    session = HardcoverSession('r1', CLIENT, post=Poster(lambda url, kw: Answer('', 503)))
    with pytest.raises(HardcoverError, match=r'would not refresh the sign-in \(503\)') as raised:
        session.token()
    assert not isinstance(raised.value, SignInEnded)
    assert session.ended is False
    assert session.refresh_token == 'r1'


def test_a_session_with_no_refresh_token_is_not_signed_in():
    with pytest.raises(SignInEnded, match='not signed in'):
        HardcoverSession('', CLIENT, post=Poster()).token()


def test_a_session_never_shows_its_tokens():
    session = HardcoverSession('r-secret-looking', CLIENT, post=Poster())
    assert 'r-secret-looking' not in repr(session)


def test_only_a_supporter_or_a_librarian_may_sync():
    class Answering:
        def __init__(self, me):
            self.me = me

        def query(self, query, variables=None, cost=1):
            return {'me': [self.me]}

    assert check_account(Answering({'id': 1, 'username': 'x', 'pro': False, 'librarian_roles': []}))['allowed'] is False
    assert check_account(Answering({'id': 1, 'username': 'x', 'pro': True, 'librarian_roles': []}))['allowed'] is True
    assert check_account(Answering({'id': 1, 'username': 'x', 'pro': False, 'librarian_roles': ['Librarian']})) == \
        {'id': 1, 'username': 'x', 'allowed': True}


def test_an_account_hardcover_does_not_name_is_refused():
    class Nobody:
        def query(self, query, variables=None, cost=1):
            return {'me': []}

    with pytest.raises(HardcoverError, match='did not say who is signed in'):
        check_account(Nobody())

# endregion


# region the API

def test_requests_are_paced_to_hardcovers_burst_and_per_minute_limits_counting_every_field():
    api, clock, _ = api_with(lambda url, kw: Answer({'data': {}}))
    for _ in range(BURST): api.query('query { a }')
    assert clock.waited == 0
    api.query('mutation { m0: a m1: b }', {}, 2)
    # two more fields at 60 a minute is two seconds' wait
    assert clock.waited >= 2


def test_a_request_holding_more_fields_than_the_burst_is_never_sent():
    api, _, poster = api_with()
    with pytest.raises(HardcoverError, match='at most'):
        api.query('mutation {}', {}, BURST + 1)
    assert poster.calls == []


def test_a_429_is_waited_out_as_long_as_hardcover_asks_then_asked_again():
    answers = [Answer({}, 429, {'retry-after': '7'}), Answer({'data': {'ok': True}}, 200, {'x-ratelimit-daily-remaining': '4321'})]
    api, clock, _ = api_with(lambda url, kw: answers.pop(0))
    waits = []
    api.on_waiting = waits.append
    assert api.query('query { ok }') == {'ok': True}
    assert clock.waited >= 7
    # said, so a sync held up by it never looks stuck
    assert waits == [7]
    assert api.daily_remaining == 4321
    assert api.sent == 2


def test_what_hardcover_refused_is_said():
    api, _, _ = api_with(lambda url, kw: Answer({'errors': [{'message': 'field not found'}]}))
    with pytest.raises(HardcoverError, match='field not found'):
        api.query('query { x }')


def test_every_failed_request_is_logged_with_its_status_and_body_and_hardcovers_own_words_are_the_error():
    api, _, _ = api_with(lambda url, kw: Answer({'error': 'invalid_query', 'error_description': 'unexpected token at 1:12'}, 400))
    logged = []
    api.on_failure = logged.append
    with pytest.raises(HardcoverError) as raised:
        api.query('mutation { m0: insert_book(object: {title: "x"}) { id } m1: update_book(id: 1) { id } }', {}, 2)
    assert str(raised.value) == 'Hardcover answered 400: invalid_query: unexpected token at 1:12.'
    assert raised.value.status == 400
    assert logged == ['Hardcover request failed (insert_book, update_book): HTTP 400 - {"error":"invalid_query","error_description":"unexpected token at 1:12"}']


def test_a_malformed_body_refusal_graphql_errors_on_a_200_a_body_not_json_and_a_429_waited_out_are_all_logged():
    answers = [
        Answer({'error': 'Malformed request body'}, 400),
        Answer({'errors': [{'message': 'field "x" not found', 'extensions': {'code': 'validation-failed'}}]}),
        Answer('<html>Bad gateway</html>', 200),
        Answer({}, 429, {'retry-after': '1'}),
        Answer({'data': {'ok': True}}),
    ]
    api, _, _ = api_with(lambda url, kw: answers.pop(0))
    logged = []
    api.on_failure = logged.append
    with pytest.raises(HardcoverError, match=r'Hardcover answered 400: Malformed request body\.'):
        api.query('query { a }')
    with pytest.raises(HardcoverError, match=r'field "x" not found \(validation-failed\)'):
        api.query('query ($me: Int!) { x(where: {id: {_eq: $me}}) { id } }')
    with pytest.raises(HardcoverError, match='not JSON'):
        api.query('query { b }')
    assert api.query('query { ok }') == {'ok': True}
    assert logged == [
        'Hardcover request failed (a): HTTP 400 - {"error":"Malformed request body"}',
        'Hardcover request failed (x): HTTP 200 - [{"message":"field \\"x\\" not found","extensions":{"code":"validation-failed"}}]',
        'Hardcover request failed (b): HTTP 200 - <html>Bad gateway</html>',
        'Hardcover request failed (ok): HTTP 429 - {}',
    ]


def test_only_the_start_of_a_long_body_is_kept_in_the_log():
    api, _, _ = api_with(lambda url, kw: Answer('x' * 5000, 500))
    logged = []
    api.on_failure = logged.append
    with pytest.raises(HardcoverError, match='Hardcover answered 500'):
        api.query('query { a }')
    assert '... (5000 characters in all)' in logged[0]
    assert len(logged[0]) < 2200


def test_a_request_is_named_by_its_top_level_fields_aliases_and_arguments_aside():
    assert request_name('query ($me: Int!) { me { id } user_books(where: {id: {_eq: 1}}) { id } }') == 'me, user_books'
    assert request_name('mutation { m0: insert_list_book(object: {list_id: 1}) { id } m1: insert_list_book(object: {}) { id } }') == 'insert_list_book'


def test_a_refused_access_token_is_refreshed_once_and_the_request_asked_again():
    class Counting(Tokens):
        forgotten = 0

        def forget_access_token(self):
            self.forgotten += 1

    answers = [Answer({'error': 'expired'}, 401), Answer({'data': {'ok': True}})]
    clock = Clock()
    tokens = Counting()
    api = HardcoverApi(tokens, wait=clock.wait, now=clock.now, post=Poster(lambda url, kw: answers.pop(0)))
    assert api.query('query { ok }') == {'ok': True}
    assert tokens.forgotten == 1


def test_the_request_carries_the_query_its_variables_and_the_access_token():
    api, _, poster = api_with(lambda url, kw: Answer({'data': {}}))
    api.query('query ($ids: [Int!]) { books { id } }', {'ids': [1]})
    call = poster.calls[0]
    assert call['url'] == GRAPHQL_URL
    assert call['json'] == {'query': 'query ($ids: [Int!]) { books { id } }', 'variables': {'ids': [1]}}
    assert call['headers']['authorization'] == 'Bearer a'
    assert call['timeout'] == 60


def test_hardcover_out_of_reach_is_a_hardcover_error_naming_nothing_but_the_kind_of_failure():
    def down(url, kw):
        raise requests.ConnectionError('somewhere')

    api, _, _ = api_with(down)
    with pytest.raises(HardcoverError, match=r'Could not reach Hardcover \(ConnectionError\)'):
        api.query('query { a }')

# endregion


# region stopping and pausing

def test_nothing_is_sent_once_stopped():
    api, _, poster = api_with(lambda url, kw: Answer({'data': {}}), stopped=lambda: True)
    with pytest.raises(HardcoverStopped):
        api.query('query { a }')
    assert poster.calls == []


def test_a_stop_lands_inside_a_wait_hardcover_asked_for():
    clock = Clock()
    answers = [Answer({}, 429, {'retry-after': '600'})]
    api = HardcoverApi(Tokens(), wait=clock.wait, now=clock.now, post=Poster(lambda url, kw: answers.pop(0)),
                       stopped=lambda: clock.waited >= 3)
    with pytest.raises(HardcoverStopped):
        api.query('query { a }')
    # within a slice of the stop, never the whole ten minutes
    assert clock.waited < 5


def test_a_paused_sync_sends_nothing_until_resumed_and_a_stop_still_lands():
    clock = Clock()
    poster = Poster(lambda url, kw: Answer({'data': {'ok': True}}))
    api = HardcoverApi(Tokens(), wait=clock.wait, now=clock.now, post=poster, held=lambda: clock.waited < 10)
    assert api.query('query { ok }') == {'ok': True}
    assert clock.waited >= 10
    assert len(poster.calls) == 1

    stopped = HardcoverApi(Tokens(), wait=clock.wait, now=clock.now, post=poster, held=lambda: True, stopped=lambda: clock.waited > 15)
    with pytest.raises(HardcoverStopped):
        stopped.query('query { ok }')
    assert len(poster.calls) == 1

# endregion


# region options, the record and the verdict

def test_options_are_the_defaults_with_every_value_sent_that_has_the_defaults_kind():
    assert read_options(None) == hardcover.DEFAULT_SYNC_OPTIONS
    assert read_options({}) is not hardcover.DEFAULT_SYNC_OPTIONS
    read = read_options({'journal': False, 'mainList': 'Fics', 'status': 4, 'workIds': ['1', '2'], 'skipFandoms': ['A'],
                         'tagExisting': False, 'rate': 'yes', 'entryPrivacy': True, 'listPrivacy': 9, 'scope': 'everything'})
    assert read['journal'] is False
    assert read['mainList'] == 'Fics'
    assert read['status'] == 4
    assert read['workIds'] == ['1', '2']
    assert read['skipFandoms'] == ['A']
    # an unknown key is dropped, and a value of the wrong kind or not one of its choices keeps the default
    assert 'tagExisting' not in read
    assert read['rate'] is True
    assert read['entryPrivacy'] == 3
    assert read['listPrivacy'] == 3
    assert read['scope'] == 'all'
    assert read_options({'workIds': [1, 2]})['workIds'] is None
    assert list(read) == list(hardcover.DEFAULT_SYNC_OPTIONS)


def test_reading_options_never_changes_the_defaults():
    read_options(None)['skipFandoms'].append('x')
    assert hardcover.DEFAULT_SYNC_OPTIONS['skipFandoms'] == []


def test_a_sync_is_judged_stopped_partial_or_success_as_the_page_judged_it():
    assert sync_status({'finished': False}) == 'stopped'
    assert sync_status({'finished': True, 'failures': [], 'waiting': [], 'notFiled': []}) == 'success'
    assert sync_status({'finished': True, 'failures': [{}], 'waiting': [], 'notFiled': []}) == 'partial'
    assert sync_status({'finished': True, 'failures': [], 'waiting': [{}], 'notFiled': []}) == 'partial'
    assert sync_status({'finished': True, 'failures': [], 'waiting': [], 'notFiled': [{}]}) == 'partial'


def test_the_run_record_holds_what_the_sync_did_under_the_names_the_page_wrote():
    result = {'considered': 3, 'unchanged': 1, 'skippedIds': ['9'], 'addedIds': ['1'], 'updatedIds': ['2'], 'booksMadeIds': ['1'],
              'describedIds': [], 'filedIds': ['2'], 'seriesAddedIds': [], 'failures': [], 'waiting': [], 'ratingConflicts': [],
              'notFiled': [], 'limitReached': True}
    info = run_info('reader', result, 12, now=lambda: 1798468051.9)
    assert info == {'account': 'reader', 'requests': 12, 'considered': 3, 'unchanged': 1, 'skipped': ['9'], 'added': ['1'],
                    'updated': ['2'], 'booksMade': ['1'], 'described': [], 'filed': ['2'], 'seriesAdded': [], 'failures': [],
                    'waiting': [], 'ratingConflicts': [], 'notFiled': [], 'limitReached': True,
                    'savedAt': '2026-12-28T14:27:31+00:00'}
    empty = run_info('reader', None, 0, now=lambda: 0)
    assert empty['considered'] == 0
    assert empty['added'] == []
    assert empty['limitReached'] is False
    assert empty['savedAt'] == '1970-01-01T00:00:00+00:00'

# endregion
