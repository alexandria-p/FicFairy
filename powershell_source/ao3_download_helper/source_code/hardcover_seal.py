"""The Hardcover sign-in, sealed so that only this helper can open it.

The page keeps the sign-in between syncs, but never in a form anyone could use: the helper signs
in (`sign_in`, from the code Hardcover sent back to the page), and answers the tokens **sealed** -
AES-GCM under a key only the helper holds. The page stores that blob and sends it back whenever
Hardcover is needed: to check the account, to start a sync, to sign out. A copy taken out of the
browser is no use anywhere but through this helper, which asks for the passcode and only ever
does the sync's own work with it. The helper itself keeps nothing between requests, so a restart
or a hosted helper waking from sleep opens the same blob again.

The key:

- **with a login key** (a hosted helper, `AO3DOWNLOADER_PRIVATE_KEY`) it is derived from that key,
  so it survives every restart with nothing more to configure;
- **otherwise** (a copy on this computer) it is made at random the first time and kept beside
  settings.ini (`SEAL_KEY_FILE_NAME`), readable by its owner only.

Change either and every blob sealed before no longer opens: the reader signs in again, which is
said, never guessed around.
"""

import base64
import hashlib
import json
import os
import threading
import time

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from source_code import access, hardcover, strings

SEAL_KEY_FILE_NAME = 'hardcover-seal.key'
# what a blob is sealed for: a blob sealed for anything else never opens as a sign-in
PURPOSE = b'ficfairy hardcover sign-in v1'
NONCE_BYTES = 12
# how long the helper remembers which sign-in a refresh replaced, for a page whose answer was lost
ROTATION_GRACE_SECONDS = 120

_KEY: dict[str, bytes] = {}
_KEY_LOCK = threading.Lock()


def key_file() -> str:
    return os.path.join(os.environ.get(strings.ENV_CONFIG_FOLDER, ''), SEAL_KEY_FILE_NAME)


def seal_key() -> bytes:
    """The 32-byte key blobs are sealed under - see the module's notes."""

    private = access.private_key()
    if private is not None:
        source = private.private_bytes(serialization.Encoding.DER, serialization.PrivateFormat.PKCS8,
                                       serialization.NoEncryption())
        cached = _KEY.get('derived')
        if cached is None or _KEY.get('derived-from') != hashlib.sha256(source).digest():
            cached = HKDF(algorithm=hashes.SHA256(), length=32, salt=None, info=PURPOSE).derive(source)
            _KEY['derived'], _KEY['derived-from'] = cached, hashlib.sha256(source).digest()
        return cached
    path = key_file()
    with _KEY_LOCK:
        if _KEY.get(path): return _KEY[path]
        try:
            with open(path, 'rb') as file:
                key = file.read()
        except FileNotFoundError:
            key = b''
        if len(key) != 32:
            key = os.urandom(32)
            folder = os.path.dirname(path)
            if folder: os.makedirs(folder, exist_ok=True)
            # made readable by its owner alone, before a byte is in it
            descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(descriptor, 'wb') as file:
                file.write(key)
        _KEY[path] = key
        return key


def forget_key() -> None:
    """For tests: read the key again next time."""

    _KEY.clear()


def _b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b'=').decode('ascii')


def _unb64(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + '=' * (-len(text) % 4))


def seal(state: dict) -> str:
    """A sign-in's state (`HardcoverSession.state`) as a blob only this helper can open."""

    nonce = os.urandom(NONCE_BYTES)
    payload = json.dumps({**state, 'v': 1}, separators=(',', ':')).encode('utf-8')
    return _b64(nonce + AESGCM(seal_key()).encrypt(nonce, payload, PURPOSE))


def open_sealed(blob) -> dict | None:
    """The state a blob holds, or None for anything this helper did not seal - or sealed under
    a key it no longer has."""

    if not isinstance(blob, str) or not blob or len(blob) > 20_000: return None
    try:
        raw = _unb64(blob)
        payload = AESGCM(seal_key()).decrypt(raw[:NONCE_BYTES], raw[NONCE_BYTES:], PURPOSE)
        state = json.loads(payload.decode('utf-8'))
    except Exception:
        return None
    if not isinstance(state, dict) or state.get('v') != 1: return None
    token, client = state.get('refreshToken'), state.get('clientId')
    if not isinstance(token, str) or not token or not isinstance(client, str) or not client: return None
    return state


def session_from(state: dict, post=None) -> hardcover.HardcoverSession:
    session = hardcover.HardcoverSession(state['refreshToken'], state['clientId'], post=post)
    session.restore_access(state.get('accessToken'), state.get('expiresAt'))
    return session


# region a refresh whose answer never reached the page

class Rotations:
    """Which sealed sign-in replaced which, for a short while.

    Hardcover replaces the refresh token on every use and ends the sign-in when an old one is used
    again. Should the page never get the answer that carried the new blob, it sends the old one
    again: this answers the new one rather than spending the old token a second time. Kept by a
    hash of the old token, in memory only, and only for `ROTATION_GRACE_SECONDS`.
    """

    def __init__(self, now=time.monotonic):
        self.now = now
        self.lock = threading.Lock()
        self.newer: dict[str, tuple[float, dict]] = {}

    @staticmethod
    def _key(token: str) -> str:
        return hashlib.sha256(token.encode('utf-8')).hexdigest()

    def note(self, old_token: str, state: dict) -> None:
        with self.lock:
            now = self.now()
            self.newer = {k: v for k, v in self.newer.items() if now - v[0] < ROTATION_GRACE_SECONDS}
            self.newer[self._key(old_token)] = (now, state)

    def latest(self, state: dict) -> dict:
        """The newest state for this one: itself, unless a refresh replaced it a moment ago."""

        with self.lock:
            seen = 0
            while seen < 10:
                found = self.newer.get(self._key(state['refreshToken']))
                if found is None or self.now() - found[0] >= ROTATION_GRACE_SECONDS: return state
                state, seen = found[1], seen + 1
            return state


ROTATIONS = Rotations()

# endregion


# region what the endpoints do

class SignInProblem(Exception):
    """A sign-in that cannot go on: `ended` when the reader has to sign in again."""

    def __init__(self, message: str, ended: bool = False):
        super().__init__(message)
        self.ended = ended


SIGN_IN_AGAIN = 'Your Hardcover sign-in has ended. Please sign in to Hardcover again.'


def sign_in(code: str, verifier: str, redirect_uri: str, client_id: str, post=None,
            api_post=None) -> tuple[str, dict]:
    """Trade the code Hardcover sent back to the page for a sign-in, and check its account.
    Answers the sealed sign-in and the account."""

    session = hardcover.HardcoverSession('', client_id, post=post)
    session.exchange_code(code, verifier, redirect_uri)
    account = hardcover.check_account(hardcover.HardcoverApi(session, post=api_post))
    return seal(session.state()), account


def check(blob, post=None, api_post=None) -> tuple[str, dict]:
    """Who the sealed sign-in is, whether they may sync, and the sign-in sealed afresh - a new
    blob whenever Hardcover replaced the refresh token on the way."""

    state = open_sealed(blob)
    if state is None: raise SignInProblem(SIGN_IN_AGAIN, ended=True)
    state = ROTATIONS.latest(state)
    session = session_from(state, post=post)
    try:
        account = hardcover.check_account(hardcover.HardcoverApi(session, post=api_post))
    except hardcover.SignInEnded:
        raise SignInProblem(SIGN_IN_AGAIN, ended=True) from None
    except hardcover.HardcoverError as e:
        # a refresh that went through before the failure is kept, or the next call spends the old token
        if session.refresh_token != state['refreshToken']: ROTATIONS.note(state['refreshToken'], session.state())
        raise SignInProblem(str(e)) from None
    if session.refresh_token != state['refreshToken']: ROTATIONS.note(state['refreshToken'], session.state())
    return seal(session.state()), account


def sign_out(blob, post=None) -> bool:
    """Revoke the sealed sign-in on Hardcover. False when it could not be opened or Hardcover
    could not be told."""

    state = open_sealed(blob)
    if state is None: return False
    return session_from(ROTATIONS.latest(state), post=post).revoke()

# endregion
