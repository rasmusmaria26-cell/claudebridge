"""In-memory stand-in for the `keyring` module API used by secrets_store."""


class FakeKeyring:
    def __init__(self, fail: Exception | None = None):
        self.store: dict[tuple[str, str], str] = {}
        self.fail = fail

    def _check(self):
        if self.fail:
            raise self.fail

    def get_password(self, service, username):
        self._check()
        return self.store.get((service, username))

    def set_password(self, service, username, password):
        self._check()
        self.store[(service, username)] = password

    def delete_password(self, service, username):
        self._check()
        del self.store[(service, username)]
