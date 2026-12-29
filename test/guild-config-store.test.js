import assert from 'node:assert/strict';
import test from 'node:test';
import { mergeGuildConfig } from '../src/guild-config-store.js';

test('fusionne les salons de logs par type sans perdre les valeurs par défaut', () => {
  const settings = mergeGuildConfig({
    logChannelId: 'fallback-channel',
    logChannels: {
      imageReports: '',
      keywordReports: '',
      tickets: '',
      deletedMessages: ''
    },
    welcome: { channelId: '', message: 'Bienvenue', imageUrl: '' },
    roles: {
      autoRoleIds: [],
      selfAssignableRoleIds: [],
      panelChannelId: '',
      panelMessageId: '',
      panelMessageChannelId: ''
    },
    tickets: { categoryId: '', supportRoleId: '', reasons: [] }
  }, {
    logChannels: { imageReports: 'image-channel', tickets: 'ticket-channel' },
    roles: { autoRoleIds: ['member-role'] }
  });

  assert.deepEqual(settings.logChannels, {
    imageReports: 'image-channel',
    keywordReports: '',
    tickets: 'ticket-channel',
    deletedMessages: ''
  });
  assert.equal(settings.logChannelId, 'fallback-channel');
  assert.deepEqual(settings.roles, {
    autoRoleIds: ['member-role'],
    selfAssignableRoleIds: [],
    panelChannelId: '',
    panelMessageId: '',
    panelMessageChannelId: ''
  });
});
