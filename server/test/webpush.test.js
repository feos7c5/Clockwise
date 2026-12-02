import { test } from 'node:test';
import assert from 'node:assert/strict';
import { outcome } from '../src/webpush.js';

test('push service answers are classified', () => {
  assert.equal(outcome({ status: 201, reason: null }), 'sent');
  assert.equal(outcome({ status: 410, reason: 'Unregistered' }), 'gone');
  assert.equal(outcome({ status: 404, reason: null }), 'gone');
  assert.equal(outcome({ status: 400, reason: 'BadWebPushToken' }), 'gone');
  assert.equal(outcome({ status: 403, reason: 'BadJwtToken' }), 'fail');
  assert.equal(outcome({ status: 413, reason: 'PayloadTooLarge' }), 'fail');
  assert.equal(outcome({ status: 429, reason: 'TooManyRequests' }), 'retry');
  assert.equal(outcome({ status: 503, reason: null }), 'retry');
  assert.equal(outcome({ status: 0, reason: 'unreachable' }), 'retry');
});
