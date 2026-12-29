import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dataDirectory = fileURLToPath(new URL('../data/', import.meta.url));
const warningsFile = path.join(dataDirectory, 'warnings.json');
let warnings = [];
let writeQueue = Promise.resolve();

export async function loadWarnings() {
  try {
    const contents = await readFile(warningsFile, 'utf8');
    const parsed = JSON.parse(contents);
    if (!Array.isArray(parsed)) {
      throw new Error('Le fichier des avertissements doit contenir une liste.');
    }
    warnings = parsed;
  } catch (error) {
    if (error.code === 'ENOENT') {
      warnings = [];
      return;
    }
    throw error;
  }
}

async function persistWarnings() {
  await mkdir(dataDirectory, { recursive: true });
  const temporaryFile = `${warningsFile}.tmp`;
  await writeFile(temporaryFile, JSON.stringify(warnings, null, 2), 'utf8');
  await rename(temporaryFile, warningsFile);
}

function queuePersist() {
  writeQueue = writeQueue.then(persistWarnings);
  return writeQueue;
}

export async function addWarning({ guildId, userId, moderatorId, reason }) {
  const warning = {
    id: randomUUID(),
    guildId,
    userId,
    moderatorId,
    reason,
    createdAt: new Date().toISOString()
  };
  warnings.push(warning);
  await queuePersist();
  return warning;
}

export async function removeWarning(guildId, warningId) {
  const index = warnings.findIndex((warning) => warning.guildId === guildId && warning.id === warningId);
  if (index === -1) {
    return null;
  }
  const [warning] = warnings.splice(index, 1);
  await queuePersist();
  return warning;
}

export function getWarnings(guildId, userId) {
  return warnings.filter((warning) => warning.guildId === guildId && warning.userId === userId);
}
