import 'dotenv/config';

function required(name) {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`La variable ${name} est obligatoire. Copie .env.example vers .env et renseigne-la.`);
  }
  return value;
}

function optional(name, fallback = '') {
  return process.env[name]?.trim() || fallback;
}

function positiveInteger(name, fallback) {
  const rawValue = process.env[name]?.trim();
  if (!rawValue) {
    return fallback;
  }
  const value = Number(rawValue);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${name} doit être un entier supérieur à zéro.`);
  }
  return value;
}

export const config = {
  token: required('DISCORD_TOKEN'),
  clientId: required('CLIENT_ID'),
  primaryGuildId: optional('PRIMARY_GUILD_ID'),
  staffGuildId: optional('STAFF_GUILD_ID'),
  staffLogChannelId: optional('STAFF_LOG_CHANNEL_ID'),
  staffRoleIds: optional('STAFF_ROLE_IDS')
    .split(',')
    .map((roleId) => roleId.trim())
    .filter(Boolean),
  moderationKeywords: optional('MODERATION_KEYWORDS', 'porno,pornographie,nudité,nsfw,harcèlement,menace')
    .split(',')
    .map((keyword) => keyword.trim())
    .filter(Boolean),
  reportMuteMinutes: positiveInteger('REPORT_MUTE_MINUTES', 10)
};

if (config.reportMuteMinutes > 40320) {
  throw new Error('REPORT_MUTE_MINUTES ne peut pas dépasser 40320 (28 jours).');
}
