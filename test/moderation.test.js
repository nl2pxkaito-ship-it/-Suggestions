import assert from 'node:assert/strict';
import test from 'node:test';
import { findMatchingKeywords, isImageAttachment } from '../src/moderation.js';

test('détecte les mots-clés sans tenir compte de la casse ni des accents', () => {
  assert.deepEqual(
    findMatchingKeywords('C’est vraiment MÉCHANT !', ['méchant', 'insulte']),
    ['méchant']
  );
});

test('détecte les expressions et ne signale rien si aucun mot-clé ne correspond', () => {
  assert.deepEqual(findMatchingKeywords('contenu interdit ici', ['interdit ici']), ['interdit ici']);
  assert.deepEqual(findMatchingKeywords('message normal', ['interdit']), []);
});

test('reconnaît une image par son type MIME ou son extension', () => {
  assert.equal(isImageAttachment({ contentType: 'image/png', name: 'fichier.bin' }), true);
  assert.equal(isImageAttachment({ contentType: null, name: 'photo.JPEG' }), true);
  assert.equal(isImageAttachment({ contentType: 'application/pdf', name: 'document.pdf' }), false);
});
