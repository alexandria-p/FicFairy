"""The Hardcover sign-in sealed so only this helper can open it - `source_code/hardcover_seal.py`.

The page keeps only the blob: signing in, checking the account and signing out all go through
the helper, which opens it, does the work and seals the newest tokens again.
"""

import base64
import json
import os
import stat
import time
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa

from source_code import access, hardcover, hardcover_seal, server, strings

CLIENT = '00000000-1111-2222-3333-444444444444'
STATE = {'refreshToken': 'refresh-1', 'clientId': CLIENT}


@pytest.fixture(autouse=True)
def fresh_keys():
    hardcover_seal.forget_key()
    hardcover_seal.ROTATIONS.newer.clear()
    access._KEYS.clear()
    yield
    hardcover_seal.forget_key()
    hardcover_seal.ROTATIONS.newer.clear()
    access._KEYS.clear()


def answer(status=200, body=None):
    return SimpleNamespace(status_code=status, headers={},
                           content=json.dumps(body if body is not None else {}).encode())


class Hardcover:
    """Hardcover's token, revoke and GraphQL endpoints, standing in: what each was asked."""

    def __init__(self, refresh_status=200, pro=True):
        self.tokens: list[dict] = []
        self.revoked: list[dict] = []
        self.queries: list[str] = []
        self.refresh_status, self.pro = refresh_status, pro
        self.issued = 1

    def post(self, url, data=None, json=None, headers=None, timeout=None):
        if url == hardcover.TOKEN_URL:
            self.tokens.append(dict(data))
            if data['grant_type'] == 'refresh_token' and self.refresh_status != 200:
                return answer(self.refresh_status, {'error': 'invalid_grant'})
            self.issued += 1
            return answer(200, {'access_token': f'access-{self.issued}', 'refresh_token': f'refresh-{self.issued}',
                                'expires_in': 604800})
        if url == hardcover_seal.hardcover.REVOKE_URL:
            self.revoked.append(dict(data))
            return answer(200)
        self.queries.append(headers['authorization'])
        return answer(200, {'data': {'me': [{'id': 7, 'username': 'reader', 'pro': self.pro, 'librarian_roles': []}]}})


def with_private_key(monkeypatch):
    key = rsa.generate_private_key(public_exponent=65537, key_size=4096)
    monkeypatch.setenv(access.ENV_PRIVATE_KEY, key.private_bytes(
        serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()).decode())
    return key


# region sealing

def test_a_sealed_sign_in_opens_here_and_holds_no_token_anyone_could_read():
    blob = hardcover_seal.seal(STATE)

    assert 'refresh-1' not in blob
    assert 'refresh-1' not in base64.urlsafe_b64decode(blob + '=' * (-len(blob) % 4)).decode('latin-1')
    assert hardcover_seal.open_sealed(blob)['refreshToken'] == 'refresh-1'


def test_a_blob_changed_by_so_much_as_a_letter_or_sealed_under_another_key_never_opens(tmp_path, monkeypatch):
    blob = hardcover_seal.seal(STATE)
    changed = blob[:20] + ('A' if blob[20] != 'A' else 'B') + blob[21:]
    assert hardcover_seal.open_sealed(changed) is None
    for junk in ('', 'not a blob', None, 42, 'x' * 30_000):
        assert hardcover_seal.open_sealed(junk) is None

    # another helper - another key - cannot open it
    monkeypatch.setenv(strings.ENV_CONFIG_FOLDER, str(tmp_path / 'elsewhere'))
    hardcover_seal.forget_key()
    assert hardcover_seal.open_sealed(blob) is None


def test_on_this_computer_the_key_is_made_once_kept_beside_settings_and_readable_by_its_owner_alone():
    blob = hardcover_seal.seal(STATE)
    path = hardcover_seal.key_file()

    assert os.path.getsize(path) == 32
    if os.name == 'posix': assert stat.S_IMODE(os.stat(path).st_mode) == 0o600
    hardcover_seal.forget_key()
    # read again after a restart: the same key, so the same blob still opens
    assert hardcover_seal.open_sealed(blob)['refreshToken'] == 'refresh-1'


def test_a_helper_with_a_login_key_derives_the_seal_from_it_and_writes_no_key_file(monkeypatch):
    with_private_key(monkeypatch)
    blob = hardcover_seal.seal(STATE)
    hardcover_seal.forget_key()
    access._KEYS.clear()

    assert hardcover_seal.open_sealed(blob)['refreshToken'] == 'refresh-1'
    assert not os.path.exists(hardcover_seal.key_file())

# endregion


# region signing in, checking, signing out

def test_signing_in_trades_the_code_for_tokens_the_page_only_ever_sees_sealed():
    site = Hardcover()

    sealed, account = hardcover_seal.sign_in('the-code', 'the-verifier', 'https://page/app/', CLIENT,
                                             post=site.post, api_post=site.post)

    assert site.tokens == [{'grant_type': 'authorization_code', 'code': 'the-code', 'code_verifier': 'the-verifier',
                            'redirect_uri': 'https://page/app/', 'client_id': CLIENT}]
    assert account == {'id': 7, 'username': 'reader', 'allowed': True}
    assert 'refresh-2' not in sealed and 'access-2' not in sealed
    assert hardcover_seal.open_sealed(sealed)['refreshToken'] == 'refresh-2'


def test_checking_within_the_week_asks_hardcover_for_no_new_tokens():
    site = Hardcover()
    sealed, _ = hardcover_seal.sign_in('c', 'v', 'https://page/', CLIENT, post=site.post, api_post=site.post)

    again, account = hardcover_seal.check(sealed, post=site.post, api_post=site.post)

    assert account['username'] == 'reader'
    assert len(site.tokens) == 1
    assert site.queries[-1] == 'Bearer access-2'
    assert hardcover_seal.open_sealed(again)['refreshToken'] == 'refresh-2'


def test_a_refresh_answers_a_new_blob_and_the_old_one_sent_again_never_spends_the_old_token_twice():
    site = Hardcover()
    old = hardcover_seal.seal(STATE)

    newer, _ = hardcover_seal.check(old, post=site.post, api_post=site.post)
    assert [t['refresh_token'] for t in site.tokens] == ['refresh-1']
    assert hardcover_seal.open_sealed(newer)['refreshToken'] == 'refresh-2'

    # the page never got that answer, and sends the old blob again
    again, _ = hardcover_seal.check(old, post=site.post, api_post=site.post)
    assert [t['refresh_token'] for t in site.tokens] == ['refresh-1']
    assert hardcover_seal.open_sealed(again)['refreshToken'] == 'refresh-2'


def test_a_sign_in_hardcover_ended_says_to_sign_in_again():
    site = Hardcover(refresh_status=400)
    with pytest.raises(hardcover_seal.SignInProblem) as raised:
        hardcover_seal.check(hardcover_seal.seal(STATE), post=site.post, api_post=site.post)
    assert raised.value.ended


def test_signing_out_revokes_on_hardcover_whatever_was_newest():
    site = Hardcover()
    old = hardcover_seal.seal(STATE)
    hardcover_seal.check(old, post=site.post, api_post=site.post)

    assert hardcover_seal.sign_out(old, post=site.post) is True
    # the token Hardcover holds now, not the one it already replaced
    assert site.revoked == [{'token': 'refresh-2', 'client_id': CLIENT}]
    assert hardcover_seal.sign_out('not sealed here', post=site.post) is False

# endregion


# region the endpoints

def posting(path: str, body: dict):
    sent = {}
    handler = MagicMock()
    handler.path = path
    handler.read_json.return_value = body
    handler.send_json.side_effect = lambda status, b: sent.update(status=status, body=b)
    handler.hardcover_sign_in = lambda p: server.Handler.hardcover_sign_in(handler, p)
    server.Handler.do_POST(handler)
    return sent


@pytest.fixture
def site(monkeypatch):
    stand_in = Hardcover()
    monkeypatch.setattr(hardcover, '_default_post', lambda url, **kwargs: stand_in.post(url, **kwargs))
    return stand_in


def test_the_page_signs_in_checks_and_signs_out_through_the_helper_holding_only_the_blob(site):
    signed = posting('/api/hardcover/sign-in', {'hardcover': {'code': 'c', 'verifier': 'v',
                                                              'redirectUri': 'https://page/', 'clientId': CLIENT}})
    assert signed['status'] == 200
    assert signed['body']['account']['allowed'] is True
    assert 'refresh' not in json.dumps(signed['body'])

    checked = posting('/api/hardcover/account', {'sealed': signed['body']['sealed']})
    assert checked['status'] == 200 and checked['body']['account']['username'] == 'reader'

    out = posting('/api/hardcover/sign-out', {'sealed': checked['body']['sealed']})
    assert out == {'status': 200, 'body': {'revoked': True}}


def test_a_blob_this_helper_cannot_open_is_gone_never_a_401_the_page_would_take_for_the_passcode(site):
    sent = posting('/api/hardcover/account', {'sealed': 'from-another-helper'})
    assert sent['status'] == 410
    assert sent['body']['ended'] is True


def test_signing_in_without_everything_the_sign_in_needs_is_refused(site):
    sent = posting('/api/hardcover/sign-in', {'hardcover': {'code': 'c'}})
    assert sent['status'] == 400
    assert not site.tokens


def test_a_helper_with_a_login_key_takes_the_code_only_sealed(site, monkeypatch):
    key = with_private_key(monkeypatch)
    plain = {'hardcover': {'code': 'c', 'verifier': 'v', 'redirectUri': 'https://page/', 'clientId': CLIENT}}
    assert posting('/api/hardcover/sign-in', plain)['status'] == 400
    assert not site.tokens

    login = {'username': '', 'password': '', 'sent': time.time() * 1000, 'nonce': 'hc-sign-in', **plain}
    sealed = base64.b64encode(key.public_key().encrypt(json.dumps(login).encode(), padding.OAEP(
        mgf=padding.MGF1(algorithm=hashes.SHA256()), algorithm=hashes.SHA256(), label=None))).decode()
    assert posting('/api/hardcover/sign-in', {'credentials': sealed})['status'] == 200

# endregion
