import assert from 'node:assert/strict';
import test from 'node:test';
import { reconcileSelectableRoles } from '../src/role-utils.js';

test('ajoute et retire uniquement les rôles gérés par le panneau', () => {
  assert.deepEqual(reconcileSelectableRoles(
    ['existing-role', 'managed-role', 'unrelated-role'],
    ['existing-role', 'managed-role', 'new-role'],
    ['existing-role', 'new-role']
  ), {
    addRoleIds: ['new-role'],
    removeRoleIds: ['managed-role']
  });
});

test('rejette les rôles absents de la sélection autorisée', () => {
  assert.throws(
    () => reconcileSelectableRoles([], ['allowed-role'], ['forged-role']),
    /pas autorisé/
  );
});
