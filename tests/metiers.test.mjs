import assert from 'node:assert/strict';
import { test } from 'node:test';
const { parseMetiers } = await import('../dist/src/utils/MetiersConfig.js');

const ROLE_A = '123456789012345678';
const ROLE_B = '223456789012345678';

test('accepte des métiers valides', () => {
  const { metiers, erreurs } = parseMetiers([
    { nom: 'Mineur', emoji: '⛏️', roleId: ROLE_A },
    { nom: 'Pilote', emoji: '🚀', roleId: ROLE_B },
  ]);
  assert.equal(metiers.length, 2);
  assert.deepEqual(erreurs, []);
});

test('refuse un contenu qui n\'est pas un tableau', () => {
  const { metiers, erreurs } = parseMetiers({ '⛏️': ROLE_A });
  assert.equal(metiers.length, 0);
  assert.equal(erreurs.length, 1);
});

test('ignore les entrées incomplètes ou au roleId invalide', () => {
  const { metiers, erreurs } = parseMetiers([
    { nom: 'Sans emoji', roleId: ROLE_A },
    { nom: 'Rôle invalide', emoji: '🔧', roleId: 'abc' },
    null,
    { nom: 'OK', emoji: '🚀', roleId: ROLE_B },
  ]);
  assert.deepEqual(metiers.map(m => m.nom), ['OK']);
  assert.equal(erreurs.length, 3);
});

test('ignore les doublons d\'emoji ou de rôle', () => {
  const { metiers, erreurs } = parseMetiers([
    { nom: 'A', emoji: '🚀', roleId: ROLE_A },
    { nom: 'B', emoji: '🚀', roleId: ROLE_B },
    { nom: 'C', emoji: '🔧', roleId: ROLE_A },
  ]);
  assert.deepEqual(metiers.map(m => m.nom), ['A']);
  assert.equal(erreurs.length, 2);
});
