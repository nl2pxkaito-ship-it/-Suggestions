import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveConfiguredPrimaryGuildId } from '../src/guild-routing.js';

test('permet le panel depuis le serveur principal ou le serveur staff configuré', () => {
  assert.equal(resolveConfiguredPrimaryGuildId('main', 'main', 'staff'), 'main');
  assert.equal(resolveConfiguredPrimaryGuildId('staff', 'main', 'staff'), 'main');
  assert.equal(resolveConfiguredPrimaryGuildId('other', 'main', 'staff'), null);
});
