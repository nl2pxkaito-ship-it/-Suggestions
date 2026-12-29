import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dataDirectory = fileURLToPath(new URL('../data/', import.meta.url));
const configFile = path.join(dataDirectory, 'guild-config.json');
let guildConfigs = {};
let writeQueue = Promise.resolve();

export async function loadGuildConfigs() {
  try {
    const contents = await readFile(configFile, 'utf8');
    const parsed = JSON.parse(contents);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Le fichier de configuration des serveurs doit contenir un objet JSON.');
    }
    guildConfigs = parsed;
  } catch (error) {
    if (error.code === 'ENOENT') {
      guildConfigs = {};
      return;
    }
    throw error;
  }
}

function persistGuildConfigs() {
  writeQueue = writeQueue.then(async () => {
    await mkdir(dataDirectory, { recursive: true });
    const temporaryFile = `${configFile}.tmp`;
    await writeFile(temporaryFile, JSON.stringify(guildConfigs, null, 2), 'utf8');
    await rename(temporaryFile, configFile);
  });
  return writeQueue;
}

export function mergeGuildConfig(defaults, saved = {}) {
  return {
    ...defaults,
    ...saved,
    logChannels: { ...defaults.logChannels, ...saved.logChannels },
    welcome: { ...defaults.welcome, ...saved.welcome },
    roles: { ...defaults.roles, ...saved.roles },
    tickets: { ...defaults.tickets, ...saved.tickets }
  };
}

export function getGuildConfig(guildId, defaults) {
  return mergeGuildConfig(defaults, guildConfigs[guildId] ?? {});
}

export function getAllGuildConfigs() {
  return Object.entries(guildConfigs);
}

export async function updateGuildConfig(guildId, changes, defaults) {
  const current = getGuildConfig(guildId, defaults);
  guildConfigs[guildId] = mergeGuildConfig(current, changes);
  await persistGuildConfigs();
  return getGuildConfig(guildId, defaults);
}
