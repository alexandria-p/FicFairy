"""Sync with Hardcover as a run on the helper: started with a lent sign-in, one at a time with
every run, written into History, able to carry on in the background, and the sign-in handed
back once - see `server.run_hardcover`."""

import base64
import os
import json
import time
from unittest.mock import MagicMock, patch

import pytest
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa

from source_code import access, dropbox_library, hardcover, hardcover_seal, progress, runs, server, strings
from test.test_background import DROPBOX, FakeDropbox


STATE = {'refreshToken': 'refresh-1', 'clientId': '00000000-1111-2222-3333-444444444444'}


def sealed_sign_in() -> dict:
    """The sign-in as the page keeps it: sealed under this helper's key (each test's own)."""
    return {'sealed': hardcover_seal.seal(STATE)}
WORK = {'id': '1', 'title': 'Fic 1', 'link': 'https://archiveofourown.org/works/1', 'authors': ['a']}


def starting(body: dict, path: str = '/api/jobs'):
    sent = {}
    handler = MagicMock()
    handler.path = path
    handler.read_json.return_value = body
    handler.send_json.side_effect = lambda status, b: sent.update(status=status, body=b)
    # the handler's own methods, called on the stand-in
    handler.start_hardcover = lambda b: server.Handler.start_hardcover(handler, b)
    handler.send_hardcover_sign_in = lambda job_id: server.Handler.send_hardcover_sign_in(handler, job_id)
    handler.sign_out_of_hardcover = lambda job_id: server.Handler.sign_out_of_hardcover(handler, job_id)
    with patch.object(server.threading, 'Thread'):
        server.Handler.do_POST(handler)
    return sent


def a_sync(**extra):
    return starting({'action': server.ACTION_HARDCOVER, 'hardcover': sealed_sign_in(), 'works': [WORK],
                     'options': {'scope': 'all'}, **extra})


# region starting one

def test_a_sync_starts_holding_the_sign_in_it_was_lent_and_the_works_it_was_sent():
    sent = a_sync()

    assert sent['status'] == 202, sent
    job = server.Handler.jobs[sent['body']['jobId']]
    assert job.action == server.ACTION_HARDCOVER
    assert job.hardcover_session.refresh_token == 'refresh-1'
    assert job.hardcover_works == [WORK]
    assert job.background is False
    assert job.library is None


@pytest.mark.parametrize('body, says', [
    ({'hardcover': None, 'works': [WORK]}, strings.ERROR_HARDCOVER_NO_SIGN_IN),
    # the old, unsealed shape is no sign-in at all
    ({'hardcover': {'refreshToken': 'x', 'clientId': 'y'}, 'works': [WORK]}, strings.ERROR_HARDCOVER_NO_SIGN_IN),
    # sealed by something else - or under a key this helper no longer has
    ({'hardcover': {'sealed': 'not-sealed-here'}, 'works': [WORK]}, hardcover_seal.SIGN_IN_AGAIN),
    ({'hardcover': 'SIGNED', 'works': 'everything'}, strings.ERROR_HARDCOVER_NO_WORKS),
    ({'hardcover': 'SIGNED', 'works': [WORK, {'title': 'no id'}]}, strings.ERROR_HARDCOVER_NO_WORKS),
])
def test_a_sync_without_a_sign_in_or_works_is_refused_before_anything_starts(body, says):
    if body['hardcover'] == 'SIGNED': body = {**body, 'hardcover': sealed_sign_in()}
    sent = starting({'action': server.ACTION_HARDCOVER, **body})
    assert sent['status'] == 400
    assert sent['body']['error'] == says
    assert not server.Handler.jobs


def test_a_background_sync_reaches_dropbox_itself_and_needs_a_dropbox_sign_in():
    refused = a_sync(background=True)
    assert refused['status'] == 400
    assert 'Dropbox' in refused['body']['error']

    sent = a_sync(background=True, dropbox=DROPBOX)
    job = server.Handler.jobs[sent['body']['jobId']]
    assert job.background is True
    assert isinstance(job.library, dropbox_library.DropboxChannel)


def test_a_sync_and_a_run_never_go_at_once_either_way():
    first = a_sync()
    second = a_sync()
    run = starting({'action': server.ACTION_SYNC, 'username': 'Someone', 'password': 'pw', 'filetypes': ['JSON']})

    assert second['status'] == 409 and run['status'] == 409
    assert run['body']['activeJob'] == first['body']['jobId']

    server.Handler.jobs[first['body']['jobId']].done.set()
    running = starting({'action': server.ACTION_SYNC, 'username': 'Someone', 'password': 'pw', 'filetypes': ['JSON']})
    assert running['status'] == 202
    assert a_sync()['status'] == 409


def sealed_login(key, **extra) -> str:
    login = {'username': '', 'password': '', 'sent': time.time() * 1000, 'nonce': os.urandom(8).hex(), **extra}
    return base64.b64encode(key.public_key().encrypt(json.dumps(login).encode(), padding.OAEP(
        mgf=padding.MGF1(algorithm=hashes.SHA256()), algorithm=hashes.SHA256(),
        label=None))).decode()


@pytest.fixture
def helper_key(monkeypatch):
    key = rsa.generate_private_key(public_exponent=65537, key_size=4096)
    monkeypatch.setenv(access.ENV_PRIVATE_KEY, key.private_bytes(
        serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption()).decode())
    access._KEYS.clear()
    yield key
    access._KEYS.clear()


def test_the_hardcover_sign_in_travels_beside_the_sealed_login_however_long_it_is(helper_key):
    # a real sealed sign-in carries a week-long access token, far past what RSA-OAEP can hold -
    # it goes beside the login, already sealed by this helper, as the account check sends it
    sign_in = {'sealed': 'x' * 3000}
    body = {'credentials': sealed_login(helper_key, dropbox=DROPBOX), 'hardcover': sign_in}
    assert access.sign_ins_from(body) == (DROPBOX, sign_in)


def test_a_hardcover_sign_in_an_older_page_sealed_inside_the_login_is_still_taken(helper_key):
    sign_in = sealed_sign_in()
    body = {'credentials': sealed_login(helper_key, hardcover=sign_in, dropbox=DROPBOX)}
    assert access.sign_ins_from(body) == (DROPBOX, sign_in)


def test_a_helper_with_a_key_still_takes_the_dropbox_sign_in_only_sealed(helper_key):
    with pytest.raises(access.AccessError):
        access.sign_ins_from({'hardcover': sealed_sign_in(), 'dropbox': DROPBOX})

# endregion


# region handing the sign-in back

def collecting(job_id: str):
    return starting({}, path=f'/api/jobs/{job_id}/hardcover-sign-in')


def test_the_sign_in_is_handed_back_once_and_only_once_the_sync_has_ended():
    job = server.Handler.jobs[a_sync()['body']['jobId']]
    job.hardcover_session.refresh_token = 'refresh-9'

    going = collecting(job.id)
    assert going['status'] == 409
    assert 'sealed' not in going['body']

    job.done.set()
    back = collecting(job.id)
    assert back['status'] == 200
    # sealed again, as the page keeps it - the newest refresh token inside
    assert 'refresh-9' not in json.dumps(back['body'])
    assert hardcover_seal.open_sealed(back['body']['sealed'])['refreshToken'] == 'refresh-9'
    # forgotten: a second ask finds nothing
    assert collecting(job.id)['status'] == 404
    assert job.hardcover_session is None


def test_a_sign_in_hardcover_ended_is_said_rather_than_handed_back():
    job = server.Handler.jobs[a_sync()['body']['jobId']]
    job.hardcover_session.ended = True
    job.done.set()
    assert collecting(job.id)['body'] == {'ended': True}


def test_a_sync_the_helper_does_not_have_has_no_sign_in_to_hand_back():
    assert collecting('not-a-job')['status'] == 404

# endregion


# region the run itself

class FakeSync:
    """Stands in for `hardcover.HardcoverSync`: says something, writes the sync file, ends."""

    fail_with: Exception | None = None

    def __init__(self, api, store, account, options, report):
        self.store, self.account, self.options, self.report = store, account, options, report
        self.summary = {'finished': False, 'considered': 1, 'unchanged': 0, 'addedIds': [], 'updatedIds': [],
                        'booksMadeIds': [], 'failures': [], 'waiting': [], 'ratingConflicts': [], 'notFiled': []}

    def run(self, index):
        self.report.progress(0, 0, 'Reading what was synced before')
        self.report.line(f'{len(list(index))} fics to sync with Hardcover as {self.account["username"]}.')
        self.store.write(f'hardcover/{self.account["id"]}.json', '{"version": 1}')
        if FakeSync.fail_with: raise FakeSync.fail_with
        self.summary = {**self.summary, 'finished': True, 'made': 1, 'addedIds': ['1']}
        return self.summary


@pytest.fixture
def library(monkeypatch):
    """A background sync's Dropbox, and Hardcover stood in for: the account check and the sync."""

    dropbox = FakeDropbox()
    # the helper's own line to Dropbox, answered from memory
    monkeypatch.setattr(dropbox_library.requests, 'Session', lambda: dropbox)
    monkeypatch.setattr(server.hardcover, 'check_account',
                        lambda api: {'id': 7, 'username': 'reader', 'allowed': True})
    monkeypatch.setattr(server.hardcover, 'HardcoverSync', FakeSync)
    FakeSync.fail_with = None
    return dropbox


def run_one(**extra):
    job = server.Handler.jobs[a_sync(background=True, dropbox=DROPBOX, **extra)['body']['jobId']]
    server.run_hardcover(job)
    return job


def record_in(dropbox: FakeDropbox) -> dict:
    [path] = [p for p in dropbox.files if '/runs/' in p]
    return json.loads(dropbox.files[path])


def test_a_sync_writes_its_record_into_history_with_what_it_did(library):
    job = run_one(options={'scope': 'all', 'workIds': ['1', '2']})

    record = record_in(library)
    assert record['action'] == 'hardcover'
    assert record['actionName'] == 'Sync with Hardcover'
    assert record['status'] == runs.STATUS_SUCCESS
    assert record['background'] is True
    assert record['hardcover']['account'] == 'reader'
    assert record['hardcover']['added'] == ['1']
    # the ticked works are counted, not listed
    assert record['options']['workCount'] == 2
    assert 'workIds' not in record['options']
    # never a download's lists
    assert record['failures'] == [] and record['downloaded'] == []
    assert any('1 fics to sync with Hardcover as reader.' in line for line in record['log'])
    # the sync file went to the library, by the path the sync names
    assert any(path.endswith('/hardcover/7.json') for path in library.files)
    assert job.done.is_set()


def test_a_sync_tells_the_page_how_it_goes_and_how_it_ended(library):
    job = run_one()
    types = [event['type'] for event in job.history]
    assert types[0] == progress.STARTED
    assert {'type': 'hardcoverProgress', 'done': 0, 'total': 0, 'label': 'Reading what was synced before'} in job.history
    result = next(event for event in job.history if event['type'] == 'hardcoverResult')
    assert result['result']['addedIds'] == ['1']
    assert types[-1] == progress.FINISHED


def test_a_sync_that_fails_says_so_in_its_record_and_to_the_page(library):
    FakeSync.fail_with = hardcover.HardcoverError('Hardcover answered 500.', 500)
    job = run_one()

    record = record_in(library)
    assert record['status'] == runs.STATUS_FAILED
    assert 'Hardcover answered 500.' in record['error']
    failed = next(event for event in job.history if event['type'] == progress.FAILED)
    assert failed['signInEnded'] is False


def test_a_sign_in_hardcover_ended_mid_sync_is_flagged_for_the_page(library):
    FakeSync.fail_with = hardcover.SignInEnded('Hardcover ended the sign-in.', 401)
    job = run_one()
    assert next(event for event in job.history if event['type'] == progress.FAILED)['signInEnded'] is True


def test_a_stopped_sync_is_recorded_stopped_not_failed(library):
    FakeSync.fail_with = hardcover.HardcoverStopped()
    job = run_one()
    assert record_in(library)['status'] == runs.STATUS_STOPPED
    assert job.history[-1] == {'type': progress.FINISHED, 'cancelled': True, 'abandoned': False}


def test_an_account_that_may_not_sync_ends_the_sync_before_anything_is_sent(library, monkeypatch):
    monkeypatch.setattr(server.hardcover, 'check_account',
                        lambda api: {'id': 7, 'username': 'reader', 'allowed': False})
    run_one()
    record = record_in(library)
    assert record['status'] == runs.STATUS_FAILED
    assert 'supporter' in record['error']
    assert not any(path.endswith('/hardcover/7.json') for path in library.files)


def test_any_account_may_reset_its_own_entries_on_hardcover(library, monkeypatch):
    monkeypatch.setattr(server.hardcover, 'check_account',
                        lambda api: {'id': 7, 'username': 'reader', 'allowed': False})
    run_one(options={'resetHistory': True, 'workIds': ['1']})
    assert record_in(library)['status'] != runs.STATUS_FAILED

def test_the_works_go_once_the_sync_ends_and_the_sign_in_stays_only_to_be_collected(library):
    job = run_one()
    assert job.hardcover_works is None
    assert job.library is None
    assert job.hardcover_session is not None

# endregion


# region signing out

class Revoked:
    """Hardcover's revoke endpoint, standing in: what it was asked, and how it answers."""

    def __init__(self, status=200, fails=False):
        self.asked: list[dict] = []
        self.status, self.fails = status, fails

    def __call__(self, url, data=None, headers=None, timeout=None):
        assert url == hardcover.REVOKE_URL
        self.asked.append(dict(data))
        if self.fails: raise hardcover.requests.ConnectionError('offline')
        return MagicMock(status_code=self.status)


def test_a_revoked_sign_in_is_revoked_on_hardcover_and_forgotten_here():
    revoked = Revoked()
    session = hardcover.HardcoverSession('refresh-9', 'client', post=revoked)

    assert session.revoke() is True
    assert revoked.asked == [{'token': 'refresh-9', 'client_id': 'client'}]
    assert session.refresh_token == '' and session.ended
    # nothing left to use, so nothing is asked of Hardcover again
    with pytest.raises(hardcover.SignInEnded):
        session.token()


def test_a_revoke_hardcover_cannot_take_still_forgets_the_sign_in_here():
    for revoked in (Revoked(status=503), Revoked(fails=True)):
        session = hardcover.HardcoverSession('refresh-9', 'client', post=revoked)
        assert session.revoke() is False
        assert session.refresh_token == ''


def signing_out(job_id: str):
    return starting({}, path=f'/api/jobs/{job_id}/hardcover-sign-out')


def test_signing_out_mid_sync_stops_it_and_revokes_the_sign_in_it_was_lent():
    job = server.Handler.jobs[a_sync()['body']['jobId']]
    revoked = Revoked()
    job.hardcover_session._post = revoked

    sent = signing_out(job.id)

    assert sent == {'status': 200, 'body': {'revoked': True}}
    assert job.cancel.is_set()
    assert revoked.asked[0]['token'] == 'refresh-1'
    assert job.hardcover_session is None
    # nothing to collect after
    assert collecting(job.id)['status'] == 404


def test_signing_out_of_a_sync_the_helper_does_not_have_is_not_found():
    assert signing_out('not-a-job')['status'] == 404


def test_a_sign_in_nobody_collected_is_revoked_when_its_sync_is_forgotten():
    job = server.Handler.jobs[a_sync()['body']['jobId']]
    revoked = Revoked()
    job.hardcover_session._post = revoked
    job.done.set()
    job.finished_at = 0.0

    assert server.forget_finished(now=server.FORGET_FINISHED_SECONDS + 1) == [job.id]
    assert revoked.asked[0]['token'] == 'refresh-1'

# endregion
