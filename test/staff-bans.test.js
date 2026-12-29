import assert from 'node:assert/strict';
import test from 'node:test';
import { banUserInGuilds } from '../src/staff-bans.js';

test('bannit le membre dans tous les serveurs et restitue les échecs partiels', async () => {
  const calls = [];
  const guilds = [
    {
      id: 'guild-1',
      members: {
        ban: async (userId, options) => calls.push({ guildId: 'guild-1', userId, options })
      }
    },
    {
      id: 'guild-2',
      members: {
        ban: async (userId, options) => {
          calls.push({ guildId: 'guild-2', userId, options });
          throw new Error('Permission manquante');
        }
      }
    }
  ];

  const outcomes = await banUserInGuilds(guilds, 'user-1', 'Motif du bannissement');

  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], {
    guildId: 'guild-1',
    userId: 'user-1',
    options: { reason: 'Motif du bannissement' }
  });
  assert.equal(outcomes[0].success, true);
  assert.equal(outcomes[1].success, false);
  assert.equal(outcomes[1].error.message, 'Permission manquante');
});
