'use strict';
// Test vector from https://www.exness-api.com/trading/guides/code-examples
// (RFC 8032 test key 1 — synthetic, not a credential).
const test = require('node:test');
const assert = require('node:assert');
const { loadPrivateKey, signHeaders } = require('../src/signer');

test('signs the documented test vector', () => {
  const key = loadPrivateKey(
    '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a',
  );
  const h = signHeaders({
    apiKey: 'exnsk-synthetic-example',
    privateKey: key,
    method: 'GET',
    path: '/v1/trading/access-point?account_id=123456',
    timestamp: 1773656070123,
  });
  assert.strictEqual(
    Buffer.from(h['EXN-DATA'], 'base64url').toString(),
    '{"api_key":"exnsk-synthetic-example","idempotency_key":"","timestamp":1773656070123,"sign_version":1,"method":"GET","path":"/v1/trading/access-point?account_id=123456","body_hash":"47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU"}',
  );
  assert.strictEqual(
    h['EXN-SIGN'],
    'l-H_Acia8YoTjKFMg-3fon3NOEX8TalNVA7c01DQ9dHb7pVBJC4y06qC-DbpETzh1KToiOprqEV6uzN3t69ICQ',
  );
});

test('rejects malformed secret', () => {
  assert.throws(() => loadPrivateKey('abc'));
});
