These signed interoperability fixtures come from the
[pinned shared Worker](https://github.com/twodayslate/app-attest/tree/95677f399b6c0319c9bc7a0538b8e482bc144525/tests/fixtures).
They originate from node-app-attest's
[development and production attestations](https://github.com/uebelack/node-app-attest/tree/7f20c1cf577d0ffaff4ec71406e99c902f94f2bf/test/fixtures)
and [passing assertion](https://github.com/uebelack/node-app-attest/blob/7f20c1cf577d0ffaff4ec71406e99c902f94f2bf/test/verifyAssertion.test.js#L4-L25).
The MIT license is in `node-app-attest-LICENSE`.

The tests use the original enrollment times and matching sample identity.
The assertion has its own key and payload. Two-Worker tests sign fresh APNW
challenges with test keys and use a separate test CA for refreshed receipts.
