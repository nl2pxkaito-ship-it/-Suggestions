import assert from 'node:assert/strict';
import test from 'node:test';
import { createTicketTopic, parseTicketReasons, parseTicketTopic } from '../src/ticket-utils.js';

test('conserve le propriétaire, le motif, le staff assigné et le statut du ticket', () => {
  const topic = createTicketTopic({
    ownerId: '12345678901234567',
    reason: 'Question : accès au serveur',
    claimedBy: '23456789012345678',
    state: 'review'
  });

  assert.deepEqual(parseTicketTopic(topic), {
    ownerId: '12345678901234567',
    reason: 'Question : accès au serveur',
    claimedBy: '23456789012345678',
    state: 'review'
  });
});

test('analyse les motifs configurés et rejette les noms en doublon', () => {
  assert.deepEqual(parseTicketReasons('Support | Problème ou bug\nQuestion | Aide sur le serveur'), [
    { label: 'Support', description: 'Problème ou bug' },
    { label: 'Question', description: 'Aide sur le serveur' }
  ]);
  assert.throws(() => parseTicketReasons('Support | Bug\nsupport | Autre'), /uniques/);
});

test('reconnaît les anciens tickets fermés', () => {
  assert.deepEqual(parseTicketTopic('ticket-closed:12345678901234567'), {
    ownerId: '12345678901234567',
    reason: '',
    claimedBy: null,
    state: 'closed'
  });
});
