import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  Client,
  ChannelType,
  ChannelSelectMenuBuilder,
  EmbedBuilder,
  Events,
  GatewayIntentBits,
  MessageFlags,
  ModalBuilder,
  PermissionFlagsBits,
  REST,
  RoleSelectMenuBuilder,
  Routes,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle
} from 'discord.js';
import { config } from './config.js';
import { getAllGuildConfigs, getGuildConfig, loadGuildConfigs, updateGuildConfig } from './guild-config-store.js';
import { resolveConfiguredPrimaryGuildId } from './guild-routing.js';
import { findMatchingKeywords, isImageAttachment } from './moderation.js';
import { reconcileSelectableRoles } from './role-utils.js';
import { banUserInGuilds } from './staff-bans.js';
import { createTicketTopic, parseTicketReasons, parseTicketTopic } from './ticket-utils.js';
import { addWarning, getWarnings, loadWarnings, removeWarning } from './warnings.js';

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildModeration,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent
  ]
});

const STAFF_COMMANDS = [
  ['ban', 'Bannir un membre', 'Le bannir de tous les serveurs du bot', '⛔'],
  ['unban', 'Débannir un utilisateur', 'Lever un bannissement du serveur principal', '🔓'],
  ['kick', 'Expulser un membre', 'Expulser du serveur principal', '👢'],
  ['mute', 'Mute temporaire', 'Empêcher temporairement de parler', '🔇'],
  ['unmute', 'Retirer le mute', 'Rendre la parole à un membre', '🔊'],
  ['warn', 'Avertir un membre', 'Ajouter un avertissement', '⚠️'],
  ['unwarn', 'Retirer un avertissement', 'Supprimer un avertissement enregistré', '🧹'],
  ['checkwarn', 'Consulter les avertissements', 'Voir les avertissements enregistrés', '📋']
];
const banPickerSessions = new Map();
const BAN_PICKER_PAGE_SIZE = 25;
const ticketConfigSessions = new Map();
const logConfigSessions = new Map();
const roleConfigSessions = new Map();
const welcomeConfigSessions = new Map();
const ticketActionLocks = new Set();
const LOG_CHANNEL_TYPES = [
  { key: 'imageReports', label: 'Images signalées', description: 'Images à vérifier par le staff' },
  { key: 'keywordReports', label: 'Messages interdits', description: 'Messages qui correspondent aux mots-clés' },
  { key: 'tickets', label: 'Tickets', description: 'Ouvertures, actions et transcriptions des tickets' },
  { key: 'deletedMessages', label: 'Messages supprimés / modifiés', description: 'Historique des suppressions et modifications' }
];
const DEFAULT_TICKET_REASONS = [
  { label: 'Support', description: 'Un problème ou un bug' },
  { label: 'Question', description: 'Une question sur le serveur' },
  { label: 'Signalement', description: 'Signaler un membre ou un abus' },
  { label: 'Partenariat', description: 'Proposer un partenariat' },
  { label: 'Recrutement', description: 'Rejoindre l’équipe' },
  { label: 'Autre', description: 'Toute autre demande' }
];
const DISALLOWED_ASSIGNABLE_ROLE_PERMISSIONS = [
  PermissionFlagsBits.Administrator,
  PermissionFlagsBits.ManageGuild,
  PermissionFlagsBits.ManageRoles,
  PermissionFlagsBits.ManageChannels,
  PermissionFlagsBits.ManageMessages,
  PermissionFlagsBits.ManageWebhooks,
  PermissionFlagsBits.BanMembers,
  PermissionFlagsBits.KickMembers,
  PermissionFlagsBits.ModerateMembers
];

function defaultGuildSettings(guildId) {
  return {
    isConfigured: false,
    primaryGuildId: guildId,
    logChannelId: config.staffLogChannelId,
    logGuildId: config.staffGuildId,
    logChannels: Object.fromEntries(LOG_CHANNEL_TYPES.map(({ key }) => [key, ''])),
    staffRoleIds: config.staffRoleIds,
    keywords: config.moderationKeywords,
    reviewImages: true,
    reportMuteMinutes: config.reportMuteMinutes,
    welcome: {
      channelId: '',
      message: 'Bienvenue {user} sur {server} !',
      imageUrl: ''
    },
    roles: {
      autoRoleIds: [],
      selfAssignableRoleIds: [],
      panelChannelId: '',
      panelMessageId: '',
      panelMessageChannelId: ''
    },
    tickets: {
      categoryId: '',
      supportRoleId: '',
      panelChannelId: '',
      reasons: DEFAULT_TICKET_REASONS.map((reason) => ({ ...reason })),
      panelTitle: 'Besoin d’aide ?',
      panelDescription: 'Choisis le motif de ta demande. L’équipe te répondra en privé.',
      selectPlaceholder: 'Choisis un motif...'
    }
  };
}

function getGuildSettings(guildId) {
  return getGuildConfig(guildId, defaultGuildSettings(guildId));
}

function hasLogChannel(settings, type) {
  return Boolean(settings.logChannels?.[type] || settings.logChannelId);
}

function hasAnyLogChannel(settings) {
  return Boolean(settings.logChannelId || Object.values(settings.logChannels ?? {}).some(Boolean));
}

function staffRoleIdsForGuild(staffGuildId) {
  const linkedGuilds = getAllGuildConfigs()
    .filter(([guildId]) => {
      const settings = getGuildSettings(guildId);
      return hasAnyLogChannel(settings) && settings.logGuildId === staffGuildId;
    });
  const primarySettings = config.primaryGuildId
    ? getGuildSettings(config.primaryGuildId)
    : null;
  if (primarySettings && hasAnyLogChannel(primarySettings) && primarySettings.logGuildId === staffGuildId) {
    return primarySettings.staffRoleIds ?? config.staffRoleIds;
  }
  if (linkedGuilds.length === 1) {
    return getGuildSettings(linkedGuilds[0][0]).staffRoleIds ?? config.staffRoleIds;
  }
  return config.staffRoleIds;
}

function shorten(value, maxLength = 1000) {
  const text = value?.trim() || '(contenu indisponible)';
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

function attachmentLinks(message) {
  return [...message.attachments.values()]
    .map((attachment) => {
      const name = (attachment.name || 'fichier').replace(/[\[\]()]/g, '_').slice(0, 80);
      return `[${name}](${attachment.url})`;
    })
    .join('\n');
}

function isSendableGuildChannel(channel) {
  return channel?.isTextBased() && Boolean(channel.guildId) && 'send' in channel;
}

async function sendStaffLog(sourceGuildId, payload, type = 'general') {
  const settings = getGuildSettings(sourceGuildId);
  const channelId = settings.logChannels?.[type] || settings.logChannelId;
  if (!channelId || !settings.logGuildId) {
    throw new Error(`Configure le salon de logs « ${type} » avec /config avant d’utiliser cette fonction.`);
  }
  const channel = await client.channels.fetch(channelId);
  if (!isSendableGuildChannel(channel) || channel.guildId !== settings.logGuildId) {
    throw new Error('Le salon de logs configuré est inaccessible ou invalide.');
  }
  await channel.send({ ...payload, allowedMentions: { parse: [] } });
}

function createReportButtons(guildId, channelId, messageId, authorId, muteMinutes) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`report:delete:${guildId}:${channelId}:${messageId}:${authorId}`)
      .setLabel('Supprimer le message')
      .setStyle(ButtonStyle.Danger),
    new ButtonBuilder()
      .setCustomId(`report:mute:${guildId}:${channelId}:${messageId}:${authorId}`)
      .setLabel(`Mute ${muteMinutes} min`)
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(`report:ban:${guildId}:${channelId}:${messageId}:${authorId}`)
      .setLabel('Bannir')
      .setStyle(ButtonStyle.Danger)
  );
}

async function handleMessageDelete(message) {
  const settings = getGuildSettings(message.guildId);
  if (!settings.isConfigured || !hasLogChannel(settings, 'deletedMessages') || message.author?.bot) {
    return;
  }
  const embed = new EmbedBuilder()
    .setColor(0xed4245)
    .setTitle('Message supprimé')
    .addFields(
      { name: 'Auteur', value: message.author ? `${message.author.tag} (${message.author.id})` : 'Inconnu' },
      { name: 'Salon', value: `<#${message.channelId}>` },
      { name: 'Contenu', value: shorten(message.content) },
      ...(message.attachments.size ? [{ name: 'Pièces jointes', value: shorten(attachmentLinks(message)) }] : [])
    )
    .setTimestamp();
  await sendStaffLog(message.guildId, { embeds: [embed] }, 'deletedMessages');
}

async function handleMessageUpdate(oldMessage, newMessage) {
  const settings = getGuildSettings(newMessage.guildId);
  if (
    !settings.isConfigured ||
    !hasLogChannel(settings, 'deletedMessages') ||
    newMessage.author?.bot ||
    (oldMessage.content === newMessage.content)
  ) {
    return;
  }
  const embed = new EmbedBuilder()
    .setColor(0xfee75c)
    .setTitle('Message modifié')
    .addFields(
      { name: 'Auteur', value: newMessage.author ? `${newMessage.author.tag} (${newMessage.author.id})` : 'Inconnu' },
      { name: 'Salon', value: `<#${newMessage.channelId}>` },
      { name: 'Avant', value: shorten(oldMessage.content) },
      { name: 'Après', value: shorten(newMessage.content) },
      ...(newMessage.attachments.size
        ? [{ name: 'Pièces jointes', value: shorten(attachmentLinks(newMessage)) }]
        : [])
    )
    .setTimestamp();
  await sendStaffLog(newMessage.guildId, { embeds: [embed] }, 'deletedMessages');
}

async function handleModeratedMessage(message) {
  const settings = getGuildSettings(message.guildId);
  if (!message.guild || !settings.isConfigured || message.author.bot) {
    return;
  }

  const matches = findMatchingKeywords(message.content, settings.keywords ?? []);
  const imageAttachments = [...message.attachments.values()]
    .filter(isImageAttachment);
  const reviewImages = settings.reviewImages && imageAttachments.length > 0;

  const reportButtons = createReportButtons(
    message.guildId,
    message.channelId,
    message.id,
    message.author.id,
    settings.reportMuteMinutes
  );
  const commonFields = [
    { name: 'Auteur', value: `${message.author.tag} (${message.author.id})` },
    { name: 'Salon', value: `<#${message.channelId}>` },
    { name: 'Message', value: shorten(message.content) }
  ];

  if (matches.length && hasLogChannel(settings, 'keywordReports')) {
    const embed = new EmbedBuilder()
      .setColor(0xffa500)
      .setTitle('Message correspondant aux mots-clés')
      .setDescription('Vérification humaine nécessaire avant toute sanction.')
      .addFields(
        ...commonFields,
        { name: 'Mots-clés détectés', value: shorten(matches.join(', '), 500) },
        ...(message.attachments.size
          ? [{ name: 'Pièces jointes', value: shorten(attachmentLinks(message)) }]
          : [])
      )
      .setTimestamp();
    await sendStaffLog(message.guildId, {
      embeds: [embed],
      components: [reportButtons]
    }, 'keywordReports');
  }

  if (reviewImages && hasLogChannel(settings, 'imageReports')) {
    const embed = new EmbedBuilder()
      .setColor(0xffa500)
      .setTitle('Image à vérifier')
      .setDescription('Vérification humaine nécessaire ; aucune sanction automatique n’est appliquée.')
      .addFields(
        ...commonFields,
        ...(matches.length ? [{ name: 'Mots-clés détectés', value: shorten(matches.join(', '), 500) }] : []),
        { name: 'Images', value: shorten(attachmentLinks(message)) }
      )
      .setTimestamp()
      .setImage(imageAttachments[0].url);
    await sendStaffLog(message.guildId, {
      embeds: [embed],
      ...(matches.length ? {} : { components: [reportButtons] })
    }, 'imageReports');
  }
}

function hasStaffAccess(interaction) {
  if (!interaction.memberPermissions || !interaction.member) {
    return false;
  }
  if (interaction.memberPermissions.has(PermissionFlagsBits.Administrator)) {
    return true;
  }
  const staffRoleIds = staffRoleIdsForGuild(interaction.guildId);
  if (staffRoleIds.length > 0) {
    const roles = interaction.member.roles;
    return staffRoleIds.some((roleId) =>
      Array.isArray(roles) ? roles.includes(roleId) : roles?.cache?.has(roleId)
    );
  }
  return [
    PermissionFlagsBits.ModerateMembers,
    PermissionFlagsBits.BanMembers,
    PermissionFlagsBits.KickMembers,
    PermissionFlagsBits.ManageMessages,
    PermissionFlagsBits.ManageGuild
  ].some((permission) => interaction.memberPermissions.has(permission));
}

function requireStaffAccess(interaction) {
  if (!interaction.guildId || !hasStaffAccess(interaction)) {
    throw new Error('Accès réservé au personnel autorisé du serveur staff.');
  }
}

function requireActionPermission(interaction, action) {
  if (staffRoleIdsForGuild(interaction.guildId).length > 0 ||
      interaction.memberPermissions.has(PermissionFlagsBits.Administrator)) {
    return;
  }
  const permission = {
    ban: PermissionFlagsBits.BanMembers,
    unban: PermissionFlagsBits.BanMembers,
    kick: PermissionFlagsBits.KickMembers,
    mute: PermissionFlagsBits.ModerateMembers,
    unmute: PermissionFlagsBits.ModerateMembers,
    warn: PermissionFlagsBits.ModerateMembers,
    unwarn: PermissionFlagsBits.ModerateMembers,
    checkwarn: PermissionFlagsBits.ModerateMembers,
    delete: PermissionFlagsBits.ManageMessages
  }[action];
  if (!permission || !interaction.memberPermissions.has(permission)) {
    throw new Error('Tu n’as pas la permission Discord nécessaire pour cette action.');
  }
}

function requireGuildOwner(interaction) {
  if (!interaction.guildId || !interaction.guild || interaction.user.id !== interaction.guild.ownerId) {
    throw new Error('Seul le propriétaire de ce serveur peut utiliser /config.');
  }
}

function isStaffLogGuild(guildId) {
  return Boolean(config.staffGuildId && guildId === config.staffGuildId && guildId !== config.primaryGuildId);
}

function requireConfigAccess(interaction) {
  if (isStaffLogGuild(interaction.guildId)) {
    if (interaction.user.id === interaction.guild?.ownerId) {
      return;
    }
    if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild) &&
        !interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
      throw new Error('La configuration des logs est réservée aux responsables du serveur staff.');
    }
    return;
  }
  requireGuildOwner(interaction);
}

function isLogsOnlyConfigUser(interaction) {
  return isStaffLogGuild(interaction.guildId) && interaction.user.id !== interaction.guild?.ownerId;
}

function createConfigPanel(logsOnly = false) {
  return {
    embeds: [new EmbedBuilder()
      .setColor(0x5865f2)
      .setTitle(logsOnly ? 'Configuration des salons de logs' : 'Configuration du bot')
      .setDescription(logsOnly
        ? 'Choisis les salons de logs du serveur staff. Ils seront reliés au serveur principal.'
        : 'Bienvenue dans la configuration. Choisis une section dans le menu ci-dessous ; les réglages s’appliquent à ce serveur.')],
    components: [
      new ActionRowBuilder().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId('config:select')
          .setPlaceholder('Choisis une section...')
          .addOptions(...(logsOnly
            ? [{ label: 'Salons de logs', description: 'Choisir un salon par type de journal', value: 'logs', emoji: '🧾' }]
            : [
            { label: 'Salon de logs', description: 'Configurer le salon et les rôles staff', value: 'logs', emoji: '🧾' },
            { label: 'Modération', description: 'Mots-clés et vérification des images', value: 'moderation', emoji: '🛡️' },
            { label: 'Bienvenue', description: 'Configurer le message et le salon avec des menus', value: 'welcome', emoji: '👋' },
            { label: 'Rôles', description: 'Autorôles et rôles à choisir par les membres', value: 'roles', emoji: '🎭' },
            { label: 'Tickets', description: 'Catégorie, rôle support, salon et motifs', value: 'tickets', emoji: '🎫' },
            { label: 'Apparence des tickets', description: 'Titre, description et texte du menu', value: 'ticket-panel', emoji: '🎨' }
            ]))
      ),
      ...(!logsOnly ? [new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId('config:publish-tickets')
          .setLabel('Publier le panel tickets')
          .setStyle(ButtonStyle.Success)
      )] : [])
    ]
  };
}

function createLogConfigPanel(session) {
  const selectedChannelIds = LOG_CHANNEL_TYPES
    .map(({ key }) => session.channels[key])
    .filter(Boolean);
  const hasDistinctChannels = new Set(selectedChannelIds).size === LOG_CHANNEL_TYPES.length;
  const selects = LOG_CHANNEL_TYPES.map(({ key, label, description }) => {
    const select = new ChannelSelectMenuBuilder()
      .setCustomId(`config:logs:channel:${session.id}:${key}`)
      .setPlaceholder(`Choisir : ${label}`)
      .setChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
      .setMinValues(1)
      .setMaxValues(1);
    if (session.channels[key]) {
      select.setDefaultChannels(session.channels[key]);
    }
    return new ActionRowBuilder().addComponents(select);
  });
  const description = [
    `**ID du serveur principal relié :** \`${session.targetGuildId}\``,
    '',
    ...LOG_CHANNEL_TYPES.map(({ key, label }) =>
      `**${label} :** ${session.channels[key] ? `<#${session.channels[key]}>` : 'À choisir'}`
    )
  ].join('\n');
  return {
    embeds: [new EmbedBuilder()
      .setColor(0x5865f2)
      .setTitle('Salons de logs par catégorie')
      .setDescription(`${description}\n\nChoisis un salon différent pour chaque catégorie.`)],
    components: [
      ...selects,
      new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(`config:logs:save:${session.id}`)
          .setLabel('Enregistrer')
          .setStyle(ButtonStyle.Success)
          .setDisabled(!hasDistinctChannels),
        new ButtonBuilder()
          .setCustomId(`config:logs:roles:${session.id}`)
          .setLabel('Rôles staff')
          .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
          .setCustomId(`config:logs:back:${session.id}`)
          .setLabel('Retour')
          .setStyle(ButtonStyle.Secondary)
      )
    ]
  };
}

function createLogConfigSession(interaction) {
  let targetGuildId = interaction.guildId;
  if (isStaffLogGuild(interaction.guildId) && config.primaryGuildId) {
    targetGuildId = config.primaryGuildId;
  } else if (config.staffGuildId && interaction.guildId === config.primaryGuildId &&
      config.staffGuildId !== config.primaryGuildId) {
    throw new Error('Lance /config sur le serveur staff pour choisir ses salons de logs.');
  }
  const settings = getGuildSettings(targetGuildId);
  const canReuseExistingChannels = settings.logGuildId === interaction.guildId;
  const session = {
    id: interaction.id,
    guildId: interaction.guildId,
    targetGuildId,
    userId: interaction.user.id,
    staffRoleIds: settings.staffRoleIds ?? config.staffRoleIds,
    channels: Object.fromEntries(LOG_CHANNEL_TYPES.map(({ key }) => [
      key,
      canReuseExistingChannels ? settings.logChannels?.[key] || settings.logChannelId : ''
    ]))
  };
  logConfigSessions.set(session.id, session);
  const expiry = setTimeout(() => logConfigSessions.delete(session.id), 15 * 60 * 1000);
  expiry.unref?.();
  return session;
}

function createStaffRoleConfigPanel(session) {
  const roleSelect = new RoleSelectMenuBuilder()
    .setCustomId(`config:logs:staff-roles:${session.id}`)
    .setPlaceholder('Choisir les rôles staff autorisés...')
    .setMinValues(0)
    .setMaxValues(25);
  if (session.staffRoleIds.length) {
    roleSelect.setDefaultRoles(...session.staffRoleIds);
  }
  return {
    embeds: [new EmbedBuilder()
      .setColor(0x5865f2)
      .setTitle('Rôles staff autorisés')
      .setDescription('Sélectionne les rôles autorisés à utiliser le panel de modération. Sans rôle sélectionné, les permissions Discord individuelles s’appliquent.')],
    components: [
      new ActionRowBuilder().addComponents(roleSelect),
      new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(`config:logs:save-roles:${session.id}`)
          .setLabel('Enregistrer')
          .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
          .setCustomId(`config:logs:back-roles:${session.id}`)
          .setLabel('Retour aux salons de logs')
          .setStyle(ButtonStyle.Secondary)
      )
    ]
  };
}

function getLogConfigSession(interaction, sessionId) {
  const session = logConfigSessions.get(sessionId);
  if (!session || session.guildId !== interaction.guildId || session.userId !== interaction.user.id) {
    throw new Error('Cette configuration a expiré. Relance /config.');
  }
  return session;
}

async function handleLogConfigComponent(interaction) {
  requireConfigAccess(interaction);
  const [, , action, sessionId, logType] = interaction.customId.split(':');
  const session = getLogConfigSession(interaction, sessionId);
  if (interaction.isRoleSelectMenu()) {
    if (action !== 'staff-roles') {
      throw new Error('Sélecteur de rôle inconnu.');
    }
    session.staffRoleIds = [...interaction.values];
    await interaction.update(createStaffRoleConfigPanel(session));
    return;
  }
  if (interaction.isChannelSelectMenu()) {
    if (!LOG_CHANNEL_TYPES.some(({ key }) => key === logType)) {
      throw new Error('Type de journal inconnu.');
    }
    session.channels[logType] = interaction.values[0];
    await interaction.update(createLogConfigPanel(session));
    return;
  }
  if (action === 'roles') {
    await interaction.update(createStaffRoleConfigPanel(session));
    return;
  }
  if (action === 'back-roles') {
    await interaction.update(createLogConfigPanel(session));
    return;
  }
  if (action === 'save-roles') {
    await interaction.deferUpdate();
    const roles = await Promise.all(session.staffRoleIds.map((roleId) =>
      interaction.guild.roles.fetch(roleId)
    ));
    if (roles.some((role) => !role)) {
      throw new Error('Un ou plusieurs rôles sélectionnés ne sont plus disponibles sur ce serveur.');
    }
    await updateGuildConfig(
      session.targetGuildId,
      { staffRoleIds: [...session.staffRoleIds] },
      defaultGuildSettings(session.targetGuildId)
    );
    await interaction.editReply({
      ...createLogConfigPanel(session),
      content: 'Les rôles staff ont été enregistrés.'
    });
    return;
  }
  if (action === 'back') {
    logConfigSessions.delete(session.id);
    await interaction.update(createConfigPanel(isLogsOnlyConfigUser(interaction)));
    return;
  }
  if (action !== 'save') {
    throw new Error('Action de configuration des logs inconnue.');
  }
  if (LOG_CHANNEL_TYPES.some(({ key }) => !session.channels[key])) {
    throw new Error('Choisis un salon pour chaque type de journal.');
  }
  if (new Set(LOG_CHANNEL_TYPES.map(({ key }) => session.channels[key])).size !== LOG_CHANNEL_TYPES.length) {
    throw new Error('Chaque catégorie de journal doit utiliser un salon différent.');
  }

  await interaction.deferUpdate();
  const channels = await Promise.all(LOG_CHANNEL_TYPES.map(({ key }) =>
    interaction.guild.channels.fetch(session.channels[key])
  ));
  if (channels.some((channel) =>
    !channel ||
    ![ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(channel.type) ||
    channel.guildId !== interaction.guildId
  )) {
    throw new Error('Chaque salon de logs doit être un salon textuel du serveur staff.');
  }
  const settings = getGuildSettings(session.targetGuildId);
  await updateGuildConfig(
    session.targetGuildId,
    {
      isConfigured: true,
      logChannelId: settings.logChannelId || session.channels.tickets,
      logGuildId: interaction.guildId,
      staffRoleIds: [...session.staffRoleIds],
      logChannels: { ...session.channels }
    },
    defaultGuildSettings(session.targetGuildId)
  );
  if (session.targetGuildId !== interaction.guildId) {
    const localSettings = getGuildSettings(interaction.guildId);
    await updateGuildConfig(
      interaction.guildId,
      {
        isConfigured: true,
        logChannelId: localSettings.logChannelId || session.channels.tickets,
        logGuildId: interaction.guildId,
        logChannels: { ...session.channels }
      },
      defaultGuildSettings(interaction.guildId)
    );
  }
  logConfigSessions.delete(session.id);
  await interaction.editReply({
    ...createConfigPanel(isLogsOnlyConfigUser(interaction)),
    content: 'Les salons de logs ont été enregistrés séparément.'
  });
}

function createTicketConfigPanel(session) {
  const categorySelect = new ChannelSelectMenuBuilder()
    .setCustomId(`config:tickets:category:${session.id}`)
    .setPlaceholder('Choisir la catégorie des tickets...')
    .setChannelTypes(ChannelType.GuildCategory)
    .setMinValues(1)
    .setMaxValues(1);
  const supportRoleSelect = new RoleSelectMenuBuilder()
    .setCustomId(`config:tickets:role:${session.id}`)
    .setPlaceholder('Choisir le rôle support...')
    .setMinValues(1)
    .setMaxValues(1);
  const panelChannelSelect = new ChannelSelectMenuBuilder()
    .setCustomId(`config:tickets:panel:${session.id}`)
    .setPlaceholder('Choisir le salon du panel...')
    .setChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
    .setMinValues(1)
    .setMaxValues(1);
  if (session.categoryId) {
    categorySelect.setDefaultChannels(session.categoryId);
  }
  if (session.supportRoleId) {
    supportRoleSelect.setDefaultRoles(session.supportRoleId);
  }
  if (session.panelChannelId) {
    panelChannelSelect.setDefaultChannels(session.panelChannelId);
  }

  const description = [
    `**Catégorie :** ${session.categoryId ? `<#${session.categoryId}>` : 'Non choisie'}`,
    `**Rôle support :** ${session.supportRoleId ? `<@&${session.supportRoleId}>` : 'Non choisi'}`,
    `**Salon du panel :** ${session.panelChannelId ? `<#${session.panelChannelId}>` : 'Non choisi'}`,
    '',
    'Le rôle support pourra voir les tickets. Seul le staff qui prend un ticket en charge pourra y répondre.'
  ].join('\n');

  return {
    embeds: [new EmbedBuilder()
      .setColor(0x5865f2)
      .setTitle('Configuration des tickets')
      .setDescription(description)],
    components: [
      new ActionRowBuilder().addComponents(categorySelect),
      new ActionRowBuilder().addComponents(supportRoleSelect),
      new ActionRowBuilder().addComponents(panelChannelSelect),
      new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(`config:tickets:save:${session.id}`)
          .setLabel('Enregistrer')
          .setStyle(ButtonStyle.Success)
          .setDisabled(!session.categoryId || !session.supportRoleId || !session.panelChannelId),
        new ButtonBuilder()
          .setCustomId(`config:tickets:reasons:${session.id}`)
          .setLabel('Modifier les motifs')
          .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
          .setCustomId(`config:tickets:disable:${session.id}`)
          .setLabel('Désactiver')
          .setStyle(ButtonStyle.Danger),
        new ButtonBuilder()
          .setCustomId(`config:tickets:back:${session.id}`)
          .setLabel('Retour')
          .setStyle(ButtonStyle.Secondary)
      )
    ]
  };
}

function createTicketConfigSession(interaction) {
  const settings = getGuildSettings(interaction.guildId);
  const session = {
    id: interaction.id,
    guildId: interaction.guildId,
    userId: interaction.user.id,
    categoryId: settings.tickets.categoryId,
    supportRoleId: settings.tickets.supportRoleId,
    panelChannelId: settings.tickets.panelChannelId
  };
  ticketConfigSessions.set(session.id, session);
  const expiry = setTimeout(() => ticketConfigSessions.delete(session.id), 15 * 60 * 1000);
  expiry.unref?.();
  return session;
}

function getTicketConfigSession(interaction, sessionId) {
  const session = ticketConfigSessions.get(sessionId);
  if (!session || session.guildId !== interaction.guildId || session.userId !== interaction.user.id) {
    throw new Error('Cette configuration a expiré. Relance /config.');
  }
  return session;
}

async function handleTicketConfigComponent(interaction) {
  requireGuildOwner(interaction);
  const [, , action, sessionId] = interaction.customId.split(':');
  const session = getTicketConfigSession(interaction, sessionId);
  if (interaction.isChannelSelectMenu()) {
    const selectedId = interaction.values[0];
    if (action === 'category') {
      session.categoryId = selectedId;
    } else if (action === 'panel') {
      session.panelChannelId = selectedId;
    } else {
      throw new Error('Sélecteur de salon inconnu.');
    }
    await interaction.update(createTicketConfigPanel(session));
    return;
  }
  if (interaction.isRoleSelectMenu()) {
    if (action !== 'role') {
      throw new Error('Sélecteur de rôle inconnu.');
    }
    session.supportRoleId = interaction.values[0];
    await interaction.update(createTicketConfigPanel(session));
    return;
  }

  if (action === 'reasons') {
    await interaction.showModal(createConfigModal('tickets', getGuildSettings(interaction.guildId)));
    return;
  }
  if (action === 'back') {
    ticketConfigSessions.delete(session.id);
    await interaction.update(createConfigPanel());
    return;
  }

  await interaction.deferUpdate();
  if (action === 'disable') {
    await updateGuildConfig(
      interaction.guildId,
      { isConfigured: true, tickets: { categoryId: '', supportRoleId: '', panelChannelId: '' } },
      defaultGuildSettings(interaction.guildId)
    );
    ticketConfigSessions.delete(session.id);
    await interaction.editReply({ ...createConfigPanel(), content: 'Le système de tickets est désactivé.' });
    return;
  }
  if (action !== 'save') {
    throw new Error('Action de configuration des tickets inconnue.');
  }
  if (!session.categoryId || !session.supportRoleId || !session.panelChannelId) {
    throw new Error('Choisis la catégorie, le rôle support et le salon du panel.');
  }

  const guild = interaction.guild;
  const [category, supportRole, panelChannel] = await Promise.all([
    guild.channels.fetch(session.categoryId),
    guild.roles.fetch(session.supportRoleId),
    guild.channels.fetch(session.panelChannelId)
  ]);
  if (!category || category.type !== ChannelType.GuildCategory) {
    throw new Error('La catégorie sélectionnée n’existe plus sur ce serveur.');
  }
  if (!supportRole || supportRole.id === guild.id) {
    throw new Error('Le rôle support sélectionné n’existe plus sur ce serveur.');
  }
  if (!isSendableGuildChannel(panelChannel) || panelChannel.guildId !== guild.id) {
    throw new Error('Le salon du panel sélectionné n’est pas un salon textuel de ce serveur.');
  }
  await updateGuildConfig(
    guild.id,
    {
      isConfigured: true,
      tickets: {
        categoryId: category.id,
        supportRoleId: supportRole.id,
        panelChannelId: panelChannel.id
      }
    },
    defaultGuildSettings(guild.id)
  );
  ticketConfigSessions.delete(session.id);
  await interaction.editReply({ ...createConfigPanel(), content: 'Configuration des tickets enregistrée.' });
}

function createRoleConfigSession(interaction) {
  const settings = getGuildSettings(interaction.guildId);
  const session = {
    id: interaction.id,
    guildId: interaction.guildId,
    userId: interaction.user.id,
    ...settings.roles,
    autoRoleIds: [...settings.roles.autoRoleIds],
    selfAssignableRoleIds: [...settings.roles.selfAssignableRoleIds]
  };
  roleConfigSessions.set(session.id, session);
  const expiry = setTimeout(() => roleConfigSessions.delete(session.id), 15 * 60 * 1000);
  expiry.unref?.();
  return session;
}

function getRoleConfigSession(interaction, sessionId) {
  const session = roleConfigSessions.get(sessionId);
  if (!session || session.guildId !== interaction.guildId || session.userId !== interaction.user.id) {
    throw new Error('Cette configuration a expiré. Relance /config.');
  }
  return session;
}

function createRoleConfigPanel(session) {
  const autoRoleSelect = new RoleSelectMenuBuilder()
    .setCustomId(`config:roles:auto:${session.id}`)
    .setPlaceholder('Choisir jusqu’à 2 rôles automatiques...')
    .setMinValues(0)
    .setMaxValues(2);
  const selfRoleSelect = new RoleSelectMenuBuilder()
    .setCustomId(`config:roles:self:${session.id}`)
    .setPlaceholder('Choisir les rôles proposés aux membres...')
    .setMinValues(0)
    .setMaxValues(25);
  const panelChannelSelect = new ChannelSelectMenuBuilder()
    .setCustomId(`config:roles:channel:${session.id}`)
    .setPlaceholder('Choisir le salon du panneau de rôles...')
    .setChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
    .setMinValues(1)
    .setMaxValues(1);
  if (session.autoRoleIds.length) {
    autoRoleSelect.setDefaultRoles(...session.autoRoleIds);
  }
  if (session.selfAssignableRoleIds.length) {
    selfRoleSelect.setDefaultRoles(...session.selfAssignableRoleIds);
  }
  if (session.panelChannelId) {
    panelChannelSelect.setDefaultChannels(session.panelChannelId);
  }
  const roleMentions = (ids) => ids.length ? ids.map((id) => `<@&${id}>`).join(', ') : 'Aucun';
  return {
    embeds: [new EmbedBuilder()
      .setColor(0x5865f2)
      .setTitle('Autorôles et rôles à choisir')
      .setDescription([
        `**Attribués à l’arrivée (maximum 2) :** ${roleMentions(session.autoRoleIds)}`,
        `**Choix des membres :** ${roleMentions(session.selfAssignableRoleIds)}`,
        `**Salon du panneau :** ${session.panelChannelId ? `<#${session.panelChannelId}>` : 'Non choisi'}`,
        '',
        'Les membres choisissent leurs rôles dans un menu privé ; ils peuvent en ajouter ou en retirer plusieurs.'
      ].join('\n'))],
    components: [
      new ActionRowBuilder().addComponents(autoRoleSelect),
      new ActionRowBuilder().addComponents(selfRoleSelect),
      new ActionRowBuilder().addComponents(panelChannelSelect),
      new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(`config:roles:save:${session.id}`)
          .setLabel('Enregistrer')
          .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
          .setCustomId(`config:roles:publish:${session.id}`)
          .setLabel('Publier le panneau')
          .setStyle(ButtonStyle.Primary)
          .setDisabled(!session.panelChannelId || !session.selfAssignableRoleIds.length),
        new ButtonBuilder()
          .setCustomId(`config:roles:disable:${session.id}`)
          .setLabel('Désactiver le panneau')
          .setStyle(ButtonStyle.Danger)
          .setDisabled(!session.panelMessageId),
        new ButtonBuilder()
          .setCustomId(`config:roles:back:${session.id}`)
          .setLabel('Retour')
          .setStyle(ButtonStyle.Secondary)
      )
    ]
  };
}

async function validateAssignableRoles(guild, roleIds, maximum, label) {
  if (roleIds.length > maximum || new Set(roleIds).size !== roleIds.length) {
    throw new Error(`${label} : sélectionne au maximum ${maximum} rôles différents.`);
  }
  const roles = await Promise.all(roleIds.map((roleId) => guild.roles.fetch(roleId)));
  if (roles.some((role) =>
    !role ||
    role.id === guild.id ||
    role.managed ||
    !role.editable ||
    DISALLOWED_ASSIGNABLE_ROLE_PERMISSIONS.some((permission) => role.permissions.has(permission))
  )) {
    throw new Error(`${label} contient un rôle supprimé, géré par une intégration, privilégié ou inaccessible au bot. Choisis des rôles ordinaires sous le rôle du bot, avec la permission « Gérer les rôles ».`);
  }
  return roles;
}

async function disableRolePanelMessage(guild, channelId, messageId) {
  if (!channelId || !messageId) {
    return;
  }
  const channel = await guild.channels.fetch(channelId);
  if (!isSendableGuildChannel(channel) || channel.guildId !== guild.id || !('messages' in channel)) {
    throw new Error('L’ancien panneau de rôles est inaccessible ; vérifie les permissions du bot.');
  }
  try {
    const message = await channel.messages.fetch(messageId);
    await message.edit({
      content: 'Ce panneau de rôles a été désactivé.',
      embeds: [],
      components: [],
      allowedMentions: { parse: [] }
    });
  } catch (error) {
    if (error.code !== 10008) {
      throw error;
    }
  }
}

async function saveRoleConfigSession(guild, session) {
  await validateAssignableRoles(guild, session.autoRoleIds, 2, 'Les autorôles');
  await validateAssignableRoles(guild, session.selfAssignableRoleIds, 25, 'Les rôles proposés');
  if (session.panelChannelId) {
    const channel = await guild.channels.fetch(session.panelChannelId);
    if (
      !channel ||
      ![ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(channel.type) ||
      channel.guildId !== guild.id
    ) {
      throw new Error('Le salon du panneau doit être un salon textuel de ce serveur.');
    }
  }
  const currentRoles = getGuildSettings(guild.id).roles;
  const roles = {
    autoRoleIds: [...session.autoRoleIds],
    selfAssignableRoleIds: [...session.selfAssignableRoleIds],
    panelChannelId: session.panelChannelId,
    panelMessageId: currentRoles.panelMessageId,
    panelMessageChannelId: currentRoles.panelMessageChannelId
  };
  if (!roles.selfAssignableRoleIds.length && roles.panelMessageId) {
    await disableRolePanelMessage(guild, roles.panelMessageChannelId, roles.panelMessageId);
    roles.panelMessageId = '';
    roles.panelMessageChannelId = '';
  }
  await updateGuildConfig(
    guild.id,
    { isConfigured: true, roles },
    defaultGuildSettings(guild.id)
  );
  Object.assign(session, roles);
}

function createWelcomeConfigSession(interaction) {
  const settings = getGuildSettings(interaction.guildId);
  const session = {
    id: interaction.id,
    guildId: interaction.guildId,
    userId: interaction.user.id,
    channelId: settings.welcome.channelId
  };
  welcomeConfigSessions.set(session.id, session);
  const expiry = setTimeout(() => welcomeConfigSessions.delete(session.id), 15 * 60 * 1000);
  expiry.unref?.();
  return session;
}

function getWelcomeConfigSession(interaction, sessionId) {
  const session = welcomeConfigSessions.get(sessionId);
  if (!session || session.guildId !== interaction.guildId || session.userId !== interaction.user.id) {
    throw new Error('Cette configuration a expiré. Relance /config.');
  }
  return session;
}

function createWelcomeConfigPanel(session) {
  const channelSelect = new ChannelSelectMenuBuilder()
    .setCustomId(`config:welcome:channel:${session.id}`)
    .setPlaceholder('Choisir le salon de bienvenue...')
    .setChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
    .setMinValues(1)
    .setMaxValues(1);
  if (session.channelId) {
    channelSelect.setDefaultChannels(session.channelId);
  }
  return {
    embeds: [new EmbedBuilder()
      .setColor(0x5865f2)
      .setTitle('Configuration de la bienvenue')
      .setDescription(`**Salon actuel :** ${session.channelId ? `<#${session.channelId}>` : 'Désactivé'}\n\nChoisis un salon dans le menu, puis règle le texte et l’image avec le bouton ci-dessous.`)],
    components: [
      new ActionRowBuilder().addComponents(channelSelect),
      new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(`config:welcome:content:${session.id}`)
          .setLabel('Modifier le message et l’image')
          .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
          .setCustomId(`config:welcome:disable:${session.id}`)
          .setLabel('Désactiver')
          .setStyle(ButtonStyle.Danger),
        new ButtonBuilder()
          .setCustomId(`config:welcome:back:${session.id}`)
          .setLabel('Retour')
          .setStyle(ButtonStyle.Secondary)
      )
    ]
  };
}

async function handleRoleConfigComponent(interaction) {
  requireGuildOwner(interaction);
  const [, , action, sessionId] = interaction.customId.split(':');
  const session = getRoleConfigSession(interaction, sessionId);
  if (interaction.isRoleSelectMenu()) {
    if (action === 'auto') {
      session.autoRoleIds = [...interaction.values];
    } else if (action === 'self') {
      session.selfAssignableRoleIds = [...interaction.values];
    } else {
      throw new Error('Sélecteur de rôle inconnu.');
    }
    await interaction.update(createRoleConfigPanel(session));
    return;
  }
  if (interaction.isChannelSelectMenu()) {
    if (action !== 'channel') {
      throw new Error('Sélecteur de salon inconnu.');
    }
    session.panelChannelId = interaction.values[0];
    await interaction.update(createRoleConfigPanel(session));
    return;
  }
  if (action === 'back') {
    roleConfigSessions.delete(session.id);
    await interaction.update(createConfigPanel());
    return;
  }

  await interaction.deferUpdate();
  if (action === 'disable') {
    const roles = getGuildSettings(interaction.guildId).roles;
    await disableRolePanelMessage(interaction.guild, roles.panelMessageChannelId, roles.panelMessageId);
    await updateGuildConfig(
      interaction.guildId,
      { roles: { panelMessageId: '', panelMessageChannelId: '' } },
      defaultGuildSettings(interaction.guildId)
    );
    session.panelMessageId = '';
    session.panelMessageChannelId = '';
    await interaction.editReply({
      ...createRoleConfigPanel(session),
      content: 'Le panneau de rôles est désactivé.'
    });
    return;
  }
  if (action !== 'save' && action !== 'publish') {
    throw new Error('Action de configuration des rôles inconnue.');
  }

  await saveRoleConfigSession(interaction.guild, session);
  if (action === 'publish') {
    const roles = getGuildSettings(interaction.guildId).roles;
    const published = await publishRolePanel(interaction.guild, roles);
    Object.assign(session, published);
  }
  await interaction.editReply({
    ...createRoleConfigPanel(session),
    content: action === 'publish'
      ? `Le panneau de rôles est publié dans <#${session.panelChannelId}>.`
      : 'Les autorôles et les rôles proposés ont été enregistrés.'
  });
}

async function handleWelcomeConfigComponent(interaction) {
  requireGuildOwner(interaction);
  const [, , action, sessionId] = interaction.customId.split(':');
  const session = getWelcomeConfigSession(interaction, sessionId);
  if (interaction.isChannelSelectMenu()) {
    if (action !== 'channel') {
      throw new Error('Sélecteur de salon inconnu.');
    }
    await interaction.deferUpdate();
    const channel = await interaction.guild.channels.fetch(interaction.values[0]);
    if (
      !channel ||
      ![ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(channel.type) ||
      channel.guildId !== interaction.guildId
    ) {
      throw new Error('Le salon de bienvenue doit être un salon textuel de ce serveur.');
    }
    await updateGuildConfig(
      interaction.guildId,
      { isConfigured: true, welcome: { channelId: channel.id } },
      defaultGuildSettings(interaction.guildId)
    );
    session.channelId = channel.id;
    await interaction.editReply(createWelcomeConfigPanel(session));
    return;
  }
  if (action === 'content') {
    await interaction.showModal(createConfigModal('welcome', getGuildSettings(interaction.guildId)));
    return;
  }
  if (action === 'back') {
    welcomeConfigSessions.delete(session.id);
    await interaction.update(createConfigPanel());
    return;
  }
  if (action !== 'disable') {
    throw new Error('Action de configuration de la bienvenue inconnue.');
  }
  await interaction.deferUpdate();
  await updateGuildConfig(
    interaction.guildId,
    { isConfigured: true, welcome: { channelId: '' } },
    defaultGuildSettings(interaction.guildId)
  );
  session.channelId = '';
  await interaction.editReply(createWelcomeConfigPanel(session));
}

function createConfigModal(section, settings) {
  const modalTitles = {
    moderation: 'Configurer la modération',
    welcome: 'Configurer la bienvenue',
    tickets: 'Configurer les motifs de tickets',
    'ticket-panel': 'Apparence du panel tickets'
  };
  const modal = new ModalBuilder()
    .setCustomId(`config:submit:${section}`)
    .setTitle(modalTitles[section]);

  const definitions = {
    moderation: [
      ['keywords', 'Mots-clés français séparés par des virgules', TextInputStyle.Paragraph, false, settings.keywords.join(', ')],
      ['image_review', 'Signaler chaque image au staff ? oui ou non', TextInputStyle.Short, true, settings.reviewImages ? 'oui' : 'non'],
      ['mute_duration', 'Durée du mute de signalement (minutes)', TextInputStyle.Short, true, String(settings.reportMuteMinutes)]
    ],
    welcome: [
      ['welcome_message', 'Message ({user}, {server}, {memberCount})', TextInputStyle.Paragraph, true, settings.welcome.message],
      ['welcome_image', 'URL HTTPS de l’image de fond (facultatif)', TextInputStyle.Short, false, settings.welcome.imageUrl]
    ],
    tickets: [[
      'ticket_reasons',
      'Motifs : un par ligne, Nom | Description',
      TextInputStyle.Paragraph,
      true,
      (settings.tickets.reasons ?? DEFAULT_TICKET_REASONS)
        .map(({ label, description }) => `${label} | ${description}`)
        .join('\n')
    ]],
    'ticket-panel': [
      ['panel_title', 'Titre du panel', TextInputStyle.Short, true, settings.tickets.panelTitle],
      ['panel_description', 'Description du panel', TextInputStyle.Paragraph, true, settings.tickets.panelDescription],
      ['panel_placeholder', 'Texte du menu de motifs', TextInputStyle.Short, true, settings.tickets.selectPlaceholder]
    ]
  }[section];
  if (!definitions) {
    throw new Error('Section de configuration inconnue.');
  }

  modal.addComponents(...definitions.map(([customId, label, style, required, value]) => {
    const input = new TextInputBuilder()
      .setCustomId(customId)
      .setLabel(label)
      .setStyle(style)
      .setRequired(required)
      .setMaxLength(
        customId === 'welcome_message' || customId === 'panel_description' ? 1000 :
          customId === 'ticket_reasons' ? 3000 :
            customId === 'keywords' ? 4000 : 1000
      );
    if (value) {
      input.setValue(String(value).slice(
        0,
        customId === 'keywords' ? 4000 : customId === 'ticket_reasons' ? 3000 : 1000
      ));
    }
    return new ActionRowBuilder().addComponents(input);
  }));
  return modal;
}

async function handleConfigSubmit(interaction, section) {
  requireGuildOwner(interaction);
  const guildId = interaction.guildId;
  let changes;

  if (section === 'moderation') {
    const keywords = interaction.fields.getTextInputValue('keywords')
      .split(',')
      .map((keyword) => keyword.trim())
      .filter(Boolean);
    if (keywords.some((keyword) => keyword.length > 80) || keywords.length > 100) {
      throw new Error('Utilise au maximum 100 mots-clés ou expressions, de 80 caractères chacun.');
    }
    const imageReviewValue = interaction.fields.getTextInputValue('image_review').trim().toLocaleLowerCase('fr');
    if (!['oui', 'non'].includes(imageReviewValue)) {
      throw new Error('Pour le signalement des images, réponds uniquement « oui » ou « non ».');
    }
    const muteDuration = Number(interaction.fields.getTextInputValue('mute_duration').trim());
    if (!Number.isInteger(muteDuration) || muteDuration < 1 || muteDuration > 40320) {
      throw new Error('La durée du mute doit être comprise entre 1 et 40320 minutes.');
    }
    const settings = getGuildSettings(guildId);
    if (keywords.length > 0 && !hasLogChannel(settings, 'keywordReports')) {
      throw new Error('Configure d’abord le salon « Messages interdits » dans /config sur le serveur staff.');
    }
    if (imageReviewValue === 'oui' && !hasLogChannel(settings, 'imageReports')) {
      throw new Error('Configure d’abord le salon « Images signalées » dans /config sur le serveur staff.');
    }
    changes = {
      isConfigured: true,
      keywords,
      reviewImages: imageReviewValue === 'oui',
      reportMuteMinutes: muteDuration
    };
  } else if (section === 'welcome') {
    const imageUrl = interaction.fields.getTextInputValue('welcome_image').trim();
    const welcomeMessage = interaction.fields.getTextInputValue('welcome_message').trim();
    if (!welcomeMessage) {
      throw new Error('Le texte de bienvenue ne peut pas être vide.');
    }
    if (imageUrl) {
      let parsedUrl;
      try {
        parsedUrl = new URL(imageUrl);
      } catch {
        throw new Error('L’URL de l’image de bienvenue est invalide.');
      }
      if (parsedUrl.protocol !== 'https:') {
        throw new Error('L’image de bienvenue doit utiliser une URL HTTPS.');
      }
    }
    changes = {
      isConfigured: true,
      welcome: {
        message: welcomeMessage,
        imageUrl
      }
    };
  } else if (section === 'tickets') {
    const reasons = parseTicketReasons(interaction.fields.getTextInputValue('ticket_reasons'));
    changes = { isConfigured: true, tickets: { reasons } };
  } else if (section === 'ticket-panel') {
    const panelTitle = interaction.fields.getTextInputValue('panel_title').trim();
    const panelDescription = interaction.fields.getTextInputValue('panel_description').trim();
    const selectPlaceholder = interaction.fields.getTextInputValue('panel_placeholder').trim();
    if (!panelTitle || panelTitle.length > 256 || !panelDescription || !selectPlaceholder || selectPlaceholder.length > 100) {
      throw new Error('Le titre (256 caractères max), la description et le texte du menu (100 max) sont obligatoires.');
    }
    changes = {
      isConfigured: true,
      tickets: { panelTitle, panelDescription, selectPlaceholder }
    };
  } else {
    throw new Error('Section de configuration inconnue.');
  }

  await updateGuildConfig(guildId, changes, defaultGuildSettings(guildId));
  await interaction.editReply('Configuration enregistrée.');
}

async function publishTicketPanel(interaction) {
  requireGuildOwner(interaction);
  const settings = getGuildSettings(interaction.guildId);
  const {
    panelChannelId,
    categoryId,
    supportRoleId,
    panelTitle,
    panelDescription,
    selectPlaceholder,
    reasons
  } = settings.tickets;
  if (!panelChannelId || !categoryId || !supportRoleId) {
    throw new Error('Configure d’abord la catégorie, le rôle support et le salon du panel dans /config.');
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const channel = await interaction.guild.channels.fetch(panelChannelId);
  if (!isSendableGuildChannel(channel) || channel.guildId !== interaction.guildId) {
    throw new Error('Le salon du panel tickets configuré est introuvable.');
  }
  await channel.send({
    embeds: [new EmbedBuilder().setColor(0x5865f2).setTitle(panelTitle).setDescription(panelDescription)],
    components: [new ActionRowBuilder().addComponents(
      new StringSelectMenuBuilder()
        .setCustomId('ticket:open')
        .setPlaceholder(selectPlaceholder || 'Choisis un motif...')
        .addOptions((reasons?.length ? reasons : DEFAULT_TICKET_REASONS).map(({ label, description }) => ({
          label,
          description,
          value: label
        })))
    )],
    allowedMentions: { parse: [] }
  });
  await interaction.editReply(`Panel tickets publié dans <#${panelChannelId}>.`);
}

async function publishRolePanel(guild, roleSettings) {
  if (!roleSettings.panelChannelId || !roleSettings.selfAssignableRoleIds.length) {
    throw new Error('Choisis au moins un rôle proposé et le salon du panneau.');
  }
  await validateAssignableRoles(guild, roleSettings.selfAssignableRoleIds, 25, 'Les rôles proposés');
  const channel = await guild.channels.fetch(roleSettings.panelChannelId);
  if (
    !channel ||
    ![ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(channel.type) ||
    channel.guildId !== guild.id
  ) {
    throw new Error('Le salon du panneau de rôles est introuvable.');
  }
  const payload = {
    embeds: [new EmbedBuilder()
      .setColor(0x5865f2)
      .setTitle('Choisis tes rôles')
      .setDescription('Clique sur le bouton, puis choisis dans le menu privé les rôles que tu souhaites ajouter ou retirer.')],
    components: [new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`roles:open:${guild.id}`)
        .setLabel('Choisir mes rôles')
        .setStyle(ButtonStyle.Primary)
    )],
    allowedMentions: { parse: [] }
  };
  const oldMessageId = roleSettings.panelMessageId;
  const oldChannelId = roleSettings.panelMessageChannelId;
  let panelMessage;
  if (oldMessageId && oldChannelId === channel.id) {
    try {
      const oldMessage = await channel.messages.fetch(oldMessageId);
      panelMessage = await oldMessage.edit(payload);
    } catch (error) {
      if (error.code !== 10008) {
        throw error;
      }
    }
  }
  if (!panelMessage) {
    panelMessage = await channel.send(payload);
  }
  const updatedRoles = {
    ...roleSettings,
    panelMessageId: panelMessage.id,
    panelMessageChannelId: channel.id
  };
  await updateGuildConfig(
    guild.id,
    { roles: updatedRoles },
    defaultGuildSettings(guild.id)
  );
  if (oldMessageId && oldChannelId && oldChannelId !== channel.id) {
    try {
      await disableRolePanelMessage(guild, oldChannelId, oldMessageId);
    } catch (error) {
      console.error(`Le nouveau panneau de rôles est publié, mais l’ancien panneau ${oldMessageId} n’a pas pu être désactivé :`, error);
    }
  }
  return updatedRoles;
}

function createSelfRolePicker(member, roles) {
  const select = new StringSelectMenuBuilder()
    .setCustomId('roles:self:select')
    .setPlaceholder('Sélectionne les rôles à conserver...')
    .setMinValues(0)
    .setMaxValues(roles.length)
    .addOptions(roles.map((role) => ({
      label: role.name.slice(0, 100),
      value: role.id,
      default: member.roles.cache.has(role.id)
    })));
  return {
    embeds: [new EmbedBuilder()
      .setColor(0x5865f2)
      .setTitle('Tes rôles')
      .setDescription('Coche les rôles que tu veux garder. Décoche ceux que tu veux retirer ; tes autres rôles ne seront pas modifiés.')],
    components: [new ActionRowBuilder().addComponents(select)],
    allowedMentions: { parse: [] }
  };
}

async function handleSelfRolePanelOpen(interaction) {
  const [, , panelGuildId] = interaction.customId.split(':');
  if (!interaction.guild || panelGuildId !== interaction.guildId || interaction.user.bot) {
    throw new Error('Ce panneau de rôles ne correspond pas à ce serveur.');
  }
  const settings = getGuildSettings(interaction.guildId);
  if (!settings.roles.selfAssignableRoleIds.length) {
    throw new Error('Aucun rôle n’est actuellement proposé par ce panneau.');
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const roles = await validateAssignableRoles(
    interaction.guild,
    settings.roles.selfAssignableRoleIds,
    25,
    'Les rôles proposés'
  );
  const member = await interaction.guild.members.fetch(interaction.user.id);
  await interaction.editReply(createSelfRolePicker(member, roles));
}

async function handleSelfRoleSelection(interaction) {
  if (!interaction.guild || interaction.user.bot) {
    throw new Error('Ce menu doit être utilisé par un membre du serveur.');
  }
  await interaction.deferUpdate();
  const settings = getGuildSettings(interaction.guildId);
  const selectableRoleIds = settings.roles.selfAssignableRoleIds;
  if (!selectableRoleIds.length) {
    throw new Error('Les rôles proposés par ce panneau ne sont plus configurés.');
  }
  const roles = await validateAssignableRoles(
    interaction.guild,
    selectableRoleIds,
    25,
    'Les rôles proposés'
  );
  const member = await interaction.guild.members.fetch(interaction.user.id);
  const { addRoleIds, removeRoleIds } = reconcileSelectableRoles(
    [...member.roles.cache.keys()],
    selectableRoleIds,
    interaction.values
  );
  if (addRoleIds.length) {
    await member.roles.add(addRoleIds, `Rôles choisis par ${interaction.user.tag}`);
  }
  if (removeRoleIds.length) {
    await member.roles.remove(removeRoleIds, `Rôles retirés par ${interaction.user.tag}`);
  }
  const updatedMember = await interaction.guild.members.fetch(interaction.user.id);
  await interaction.editReply(createSelfRolePicker(updatedMember, roles));
}

function createTicketControls(claimedBy) {
  return [new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(claimedBy ? 'ticket:release' : 'ticket:claim')
      .setLabel(claimedBy ? 'Libérer le ticket' : 'Prendre en charge')
      .setStyle(claimedBy ? ButtonStyle.Secondary : ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId('ticket:close')
      .setLabel('Résoudre et demander un avis')
      .setStyle(ButtonStyle.Danger)
  )];
}

function ticketContext(interaction) {
  const channel = interaction.channel;
  if (!channel || !('permissionOverwrites' in channel) || !('setName' in channel)) {
    throw new Error('Cette action doit être utilisée dans un salon ticket.');
  }
  const ticket = parseTicketTopic(channel.topic);
  if (!ticket) {
    throw new Error('Ce salon n’est pas un ticket.');
  }
  return { channel, ticket };
}

function ticketSupportAccess(interaction, supportRoleId) {
  const roles = interaction.member && 'roles' in interaction.member ? interaction.member.roles : [];
  const hasSupportRole = Array.isArray(roles)
    ? roles.includes(supportRoleId)
    : roles?.cache?.has(supportRoleId);
  const isManager = interaction.memberPermissions?.has(PermissionFlagsBits.ManageChannels) ||
    interaction.memberPermissions?.has(PermissionFlagsBits.Administrator);
  return { hasSupportRole, isManager };
}

async function withTicketLock(channelId, operation) {
  if (ticketActionLocks.has(channelId)) {
    throw new Error('Une action est déjà en cours sur ce ticket. Réessaie dans quelques secondes.');
  }
  ticketActionLocks.add(channelId);
  try {
    return await operation();
  } finally {
    ticketActionLocks.delete(channelId);
  }
}

async function handleTicketOpen(interaction) {
  const settings = getGuildSettings(interaction.guildId);
  const { categoryId, supportRoleId, reasons } = settings.tickets;
  if (!settings.isConfigured || !categoryId || !supportRoleId) {
    throw new Error('Les tickets ne sont pas configurés. Contacte le propriétaire du serveur.');
  }
  if (!hasLogChannel(settings, 'tickets')) {
    throw new Error('Configure le salon « Tickets » dans /config sur le serveur staff avant d’ouvrir les tickets.');
  }
  const availableReasons = reasons?.length ? reasons : DEFAULT_TICKET_REASONS;
  const selectedReason = interaction.isStringSelectMenu() ? interaction.values[0] : availableReasons[0]?.label;
  const reason = availableReasons.find(({ label }) => label === selectedReason);
  if (!reason) {
    throw new Error('Ce motif de ticket n’est plus disponible. Utilise le menu publié le plus récent.');
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const { guild, user } = interaction;
  await withTicketLock(`owner:${guild.id}:${user.id}`, async () => {
    const existingTicket = guild.channels.cache.find((channel) => {
      const ticket = parseTicketTopic(channel.topic);
      return channel.parentId === categoryId && ticket?.ownerId === user.id && ticket.state !== 'closed';
    });
    if (existingTicket) {
      await interaction.editReply(`Tu as déjà un ticket ouvert : <#${existingTicket.id}>.`);
      return;
    }

    const supportRole = await guild.roles.fetch(supportRoleId);
    if (!supportRole) {
      throw new Error('Le rôle support configuré n’existe plus. Le propriétaire doit corriger /config.');
    }
    const safeUsername = user.username.toLocaleLowerCase('fr')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9-]/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 70) || 'membre';
    const safeReason = reason.label.toLocaleLowerCase('fr')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9-]/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 20) || 'demande';
    const ticketChannel = await guild.channels.create({
      name: `ticket-${safeReason}-${safeUsername}`.slice(0, 100),
      type: ChannelType.GuildText,
      parent: categoryId,
      topic: createTicketTopic({ ownerId: user.id, reason: reason.label }),
      permissionOverwrites: [
        {
          id: guild.id,
          deny: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages]
        },
        {
          id: user.id,
          allow: [
            PermissionFlagsBits.ViewChannel,
            PermissionFlagsBits.SendMessages,
            PermissionFlagsBits.ReadMessageHistory,
            PermissionFlagsBits.AttachFiles
          ]
        },
        {
          id: supportRole.id,
          allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory],
          deny: [PermissionFlagsBits.SendMessages]
        },
        {
          id: client.user.id,
          allow: [
            PermissionFlagsBits.ViewChannel,
            PermissionFlagsBits.SendMessages,
            PermissionFlagsBits.ReadMessageHistory,
            PermissionFlagsBits.AttachFiles,
            PermissionFlagsBits.ManageChannels
          ]
        }
      ],
      reason: `Ticket créé par ${user.tag}`
    });
    await ticketChannel.send({
      content: `<@${user.id}> <@&${supportRole.id}>`,
      embeds: [new EmbedBuilder()
        .setColor(0x57f287)
        .setTitle(`Nouveau ticket — ${reason.label}`)
        .setDescription(`${reason.description}\n\nExplique ta demande ; un membre du support doit d’abord prendre le ticket en charge.`)],
      components: createTicketControls(null),
      allowedMentions: { users: [user.id], roles: [supportRole.id] }
    });
    await sendStaffLog(guild.id, {
      content: `Ticket créé par <@${user.id}> — motif **${reason.label}** : <#${ticketChannel.id}>.`
    }, 'tickets');
    await interaction.editReply(`Ton ticket **${reason.label}** est ouvert : <#${ticketChannel.id}>.`);
  });
}

async function handleTicketClaim(interaction, release = false) {
  const { channel } = ticketContext(interaction);
  const settings = getGuildSettings(interaction.guildId);
  const { hasSupportRole, isManager } = ticketSupportAccess(interaction, settings.tickets.supportRoleId);
  if (!hasSupportRole && !isManager) {
    throw new Error('Seul le support peut prendre ou libérer un ticket.');
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  await withTicketLock(channel.id, async () => {
    const { ticket } = ticketContext(interaction);
    if (ticket.state !== 'open') {
      throw new Error('Ce ticket n’est plus ouvert.');
    }
    if (release) {
      if (!ticket.claimedBy || (ticket.claimedBy !== interaction.user.id && !isManager)) {
        throw new Error('Seul le staff assigné ou un responsable peut libérer ce ticket.');
      }
      await channel.permissionOverwrites.delete(ticket.claimedBy);
      await channel.setTopic(createTicketTopic({
        ownerId: ticket.ownerId,
        reason: ticket.reason,
        state: 'open'
      }));
      await interaction.message.edit({ components: createTicketControls(null) });
      await interaction.editReply('Ticket libéré. Le support ne peut plus répondre tant qu’un staff ne le reprend pas.');
    } else {
      if (ticket.claimedBy) {
        throw new Error(`Ce ticket est déjà pris en charge par <@${ticket.claimedBy}>.`);
      }
      await channel.permissionOverwrites.edit(settings.tickets.supportRoleId, {
        ViewChannel: true,
        ReadMessageHistory: true,
        SendMessages: false
      });
      await channel.permissionOverwrites.edit(interaction.user.id, {
        SendMessages: true,
        AttachFiles: true,
        EmbedLinks: true
      });
      await channel.setTopic(createTicketTopic({
        ownerId: ticket.ownerId,
        reason: ticket.reason,
        claimedBy: interaction.user.id,
        state: 'open'
      }));
      await interaction.message.edit({ components: createTicketControls(interaction.user.id) });
      await interaction.editReply('Tu as pris ce ticket en charge. Les autres membres du support ne peuvent pas y répondre.');
    }
    await sendStaffLog(interaction.guildId, {
      content: release
        ? `Ticket <#${channel.id}> libéré par <@${interaction.user.id}>.`
        : `Ticket <#${channel.id}> pris en charge par <@${interaction.user.id}>.`
    }, 'tickets');
  });
}

function createTicketReviewPrompt(ownerId, reason) {
  return {
    content: `<@${ownerId}>`,
    embeds: [new EmbedBuilder()
      .setColor(0x5865f2)
      .setTitle('Votre avis est nécessaire')
      .setDescription(`Le ticket ${reason ? `**${reason}** ` : ''}est résolu. Choisis une note, puis laisse un commentaire obligatoire pour clôturer le ticket.`)],
    components: [new ActionRowBuilder().addComponents(
      new StringSelectMenuBuilder()
        .setCustomId('ticket:review:rating')
        .setPlaceholder('Choisir une note...')
        .addOptions(
          { label: '1 étoile — Très insatisfait', value: '1' },
          { label: '2 étoiles — Insatisfait', value: '2' },
          { label: '3 étoiles — Correct', value: '3' },
          { label: '4 étoiles — Satisfait', value: '4' },
          { label: '5 étoiles — Très satisfait', value: '5' }
        )
    )],
    allowedMentions: { users: [ownerId] }
  };
}

async function handleTicketClose(interaction) {
  const { channel } = ticketContext(interaction);
  const settings = getGuildSettings(interaction.guildId);
  const { isManager } = ticketSupportAccess(interaction, settings.tickets.supportRoleId);
  await interaction.deferUpdate();

  await withTicketLock(channel.id, async () => {
    const { ticket } = ticketContext(interaction);
    if (ticket.state !== 'open') {
      throw new Error('Ce ticket est déjà en cours de fermeture.');
    }
    if (interaction.user.id !== ticket.ownerId &&
        interaction.user.id !== ticket.claimedBy &&
        !isManager) {
      throw new Error('Seul l’auteur du ticket, le staff assigné ou un responsable peut le résoudre.');
    }
    if (!hasLogChannel(settings, 'tickets')) {
      throw new Error('Configure le salon « Tickets » dans /config sur le serveur staff avant de résoudre un ticket.');
    }

    await channel.permissionOverwrites.edit(ticket.ownerId, { SendMessages: false });
    await channel.permissionOverwrites.edit(settings.tickets.supportRoleId, {
      ViewChannel: true,
      ReadMessageHistory: true,
      SendMessages: false
    });
    if (ticket.claimedBy) {
      await channel.permissionOverwrites.edit(ticket.claimedBy, { SendMessages: false });
    }
    await channel.setTopic(createTicketTopic({
      ownerId: ticket.ownerId,
      reason: ticket.reason,
      claimedBy: ticket.claimedBy,
      state: 'review'
    }));
    await interaction.message.edit({ components: [] });
    await channel.send(createTicketReviewPrompt(ticket.ownerId, ticket.reason));
    await interaction.followUp({
      content: `Le ticket est verrouillé en attente de l’avis de <@${ticket.ownerId}>.`,
      flags: MessageFlags.Ephemeral
    });
    await sendStaffLog(interaction.guildId, {
      content: `Ticket <#${channel.id}> résolu par <@${interaction.user.id}> ; en attente de l’avis du membre.`
    }, 'tickets');
  });
}

function createTicketReviewModal(channelId, rating) {
  return new ModalBuilder()
    .setCustomId(`ticket:review:submit:${channelId}:${rating}`)
    .setTitle('Donner un avis sur le ticket')
    .addComponents(new ActionRowBuilder().addComponents(
      new TextInputBuilder()
        .setCustomId('review')
        .setLabel('Ton avis (obligatoire)')
        .setStyle(TextInputStyle.Paragraph)
        .setRequired(true)
        .setMinLength(3)
        .setMaxLength(500)
    ));
}

async function createTicketTranscript(channel, ticket, rating, review) {
  const messages = [];
  let before;
  const maxMessages = 1000;
  while (messages.length < maxMessages) {
    const limit = Math.min(100, maxMessages - messages.length);
    const batch = await channel.messages.fetch({ limit, ...(before ? { before } : {}) });
    if (!batch.size) {
      break;
    }
    const batchMessages = [...batch.values()];
    messages.push(...batchMessages);
    before = batchMessages.reduce((oldest, message) =>
      !oldest || message.createdTimestamp < oldest.createdTimestamp ? message : oldest
    , null)?.id;
    if (batch.size < limit || !before) {
      break;
    }
  }
  messages.sort((left, right) => left.createdTimestamp - right.createdTimestamp);

  const lines = [
    `Transcription du ticket #${channel.name}`,
    `Serveur : ${channel.guild.name}`,
    `Auteur : ${ticket.ownerId}`,
    `Motif : ${ticket.reason || 'Non précisé'}`,
    `Pris en charge par : ${ticket.claimedBy ?? 'Personne'}`,
    `Avis du membre : ${rating}/5 — ${review}`,
    messages.length === maxMessages ? 'Note : transcription limitée aux 1000 derniers messages.' : '',
    ''
  ];
  for (const message of messages) {
    const author = message.author?.tag ?? message.author?.username ?? 'Auteur inconnu';
    lines.push(`[${new Date(message.createdTimestamp).toISOString()}] ${author} (${message.author?.id ?? 'inconnu'})`);
    lines.push(message.content || (message.attachments.size ? '' : '(message sans texte)'));
    for (const attachment of message.attachments.values()) {
      lines.push(`Pièce jointe — ${attachment.name ?? 'fichier'} : ${attachment.url}`);
    }
    for (const embed of message.embeds) {
      if (embed.title || embed.description || embed.url) {
        lines.push(`Intégration — ${embed.title ?? ''} ${embed.description ?? ''} ${embed.url ?? ''}`.trim());
      }
    }
    lines.push('');
  }
  const transcript = Buffer.from(lines.join('\n'), 'utf8');
  if (transcript.length > 7 * 1024 * 1024) {
    throw new Error('La transcription dépasse 7 Mo. Réduis l’historique du ticket avant de le clôturer.');
  }
  return transcript;
}

async function handleTicketReviewRating(interaction) {
  const { ticket } = ticketContext(interaction);
  if (ticket.state !== 'review' || interaction.user.id !== ticket.ownerId) {
    throw new Error('Seul l’auteur du ticket peut laisser son avis après sa résolution.');
  }
  const rating = interaction.values[0];
  if (!/^[1-5]$/.test(rating)) {
    throw new Error('La note sélectionnée est invalide.');
  }
  await interaction.showModal(createTicketReviewModal(interaction.channelId, rating));
}

async function handleTicketReviewSubmit(interaction) {
  const [, , , channelId, rating] = interaction.customId.split(':');
  if (!/^\d{17,20}$/.test(channelId) || !/^[1-5]$/.test(rating) || !interaction.guild) {
    throw new Error('La soumission de l’avis est invalide.');
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const channel = await interaction.guild.channels.fetch(channelId);
  if (!channel || !('permissionOverwrites' in channel) || !('delete' in channel)) {
    throw new Error('Le salon de ticket est introuvable.');
  }
  const ticket = parseTicketTopic(channel.topic);
  if (!ticket || ticket.state !== 'review' || ticket.ownerId !== interaction.user.id) {
    throw new Error('Cet avis ne correspond pas à un ticket en attente de ton avis.');
  }
  const review = interaction.fields.getTextInputValue('review').trim();
  if (review.length < 3) {
    throw new Error('Ton avis doit contenir au moins 3 caractères.');
  }

  await withTicketLock(channel.id, async () => {
    const transcript = await createTicketTranscript(channel, ticket, rating, review);
    const settings = getGuildSettings(interaction.guildId);
    if (!hasLogChannel(settings, 'tickets')) {
      throw new Error('Configure le salon « Tickets » dans /config sur le serveur staff avant de transmettre la transcription.');
    }
    await sendStaffLog(interaction.guildId, {
      content: `Ticket <#${channel.id}> clôturé — motif **${ticket.reason || 'Non précisé'}**, avis **${rating}/5** de <@${ticket.ownerId}> : ${review}`,
      files: [new AttachmentBuilder(transcript, { name: `ticket-${channel.id}-transcription.txt` })]
    }, 'tickets');
    try {
      await channel.delete('Avis reçu et transcription envoyée dans les logs tickets.');
    } catch (error) {
      console.error(`Impossible de supprimer le ticket ${channel.id} après l’envoi de sa transcription :`, error);
      await interaction.editReply('Merci pour ton avis ! La transcription a été envoyée, mais le ticket n’a pas pu être supprimé. Un responsable doit vérifier les permissions du bot.');
      return;
    }
    await interaction.editReply('Merci pour ton avis ! La transcription a été envoyée dans les logs tickets et le salon du ticket a été supprimé.');
  });
}

async function handleMemberJoin(member) {
  const settings = getGuildSettings(member.guild.id);
  const tasks = [];
  if (settings.roles.autoRoleIds.length) {
    tasks.push((async () => {
      const roles = await validateAssignableRoles(member.guild, settings.roles.autoRoleIds, 2, 'Les autorôles');
      await member.roles.add(roles, 'Attribution des autorôles configurés');
    })());
  }
  const { channelId, message, imageUrl } = settings.welcome;
  if (channelId) {
    tasks.push((async () => {
      const channel = await member.guild.channels.fetch(channelId);
      if (!isSendableGuildChannel(channel) || channel.guildId !== member.guild.id) {
        throw new Error(`Le salon de bienvenue configuré est invalide pour le serveur ${member.guild.id}.`);
      }
      const description = message
        .replaceAll('{user}', `<@${member.id}>`)
        .replaceAll('{server}', member.guild.name)
        .replaceAll('{memberCount}', String(member.guild.memberCount));
      const embed = new EmbedBuilder()
        .setColor(0xed4245)
        .setTitle(`Bienvenue sur ${member.guild.name}`.slice(0, 256))
        .setDescription(shorten(description, 4000))
        .setThumbnail(member.displayAvatarURL())
        .addFields({ name: 'Membre n°', value: String(member.guild.memberCount), inline: true })
        .setTimestamp();
      if (imageUrl) {
        embed.setImage(imageUrl);
      }
      await channel.send({ embeds: [embed], allowedMentions: { parse: [] } });
    })());
  }
  await Promise.all(tasks);
}

function createStaffPanel(primaryGuild) {
  const embed = new EmbedBuilder()
    .setColor(0x5865f2)
    .setTitle('🛡️ Centre de modération')
    .setDescription('Choisis une action dans le menu. Les sanctions ciblent le serveur principal ; le bannissement s’applique à tous les serveurs où le bot est présent.')
    .addFields(
      { name: 'Serveur principal', value: `${primaryGuild.name}\n${primaryGuild.memberCount} membres`, inline: true },
      { name: 'Outils', value: 'Sanctions · mutes · avertissements', inline: true }
    )
    .setFooter({ text: 'Accès réservé au personnel autorisé' })
    .setTimestamp();

  return {
    embeds: [embed],
    components: [new ActionRowBuilder().addComponents(
      new StringSelectMenuBuilder()
        .setCustomId('staff:action')
        .setPlaceholder('Sélectionner une action...')
        .addOptions(STAFF_COMMANDS.map(([value, label, description, emoji]) => ({
          label,
          description,
          value,
          emoji
        })))
    )],
    allowedMentions: { parse: [] }
  };
}

function createModal(action) {
  const labels = {
    ban: 'Bannir un membre',
    unban: 'Débannir un utilisateur',
    kick: 'Expulser un membre',
    mute: 'Mute temporaire',
    unmute: 'Retirer le mute',
    warn: 'Avertir un membre',
    unwarn: 'Retirer un avertissement',
    checkwarn: 'Consulter les avertissements'
  };
  const modal = new ModalBuilder()
    .setCustomId(`staff:submit:${action}`)
    .setTitle(labels[action]);

  const fields = [];
  if (action === 'unwarn') {
    fields.push(['warning_id', 'ID de l’avertissement', TextInputStyle.Short, true]);
  } else {
    fields.push([
      'target',
      action === 'unban' || action === 'checkwarn' ? 'ID Discord de l’utilisateur' : 'ID Discord du membre',
      TextInputStyle.Short,
      true
    ]);
    if (action === 'mute') {
      fields.push(['duration', 'Durée en minutes (1 à 40320)', TextInputStyle.Short, true]);
    }
    if (['ban', 'unban', 'kick', 'mute', 'unmute', 'warn'].includes(action)) {
      fields.push(['reason', 'Raison', TextInputStyle.Paragraph, true]);
    }
  }

  modal.addComponents(...fields.map(([customId, label, style, required]) =>
    new ActionRowBuilder().addComponents(
      new TextInputBuilder()
        .setCustomId(customId)
        .setLabel(label)
        .setStyle(style)
        .setRequired(required)
        .setMaxLength(customId === 'reason' ? 500 : 100)
    )
  ));
  return modal;
}

function getBanPickerSession(interaction, sessionId) {
  const session = banPickerSessions.get(sessionId);
  if (!session || session.staffGuildId !== interaction.guildId) {
    throw new Error('Cette sélection a expiré. Rouvre le panel staff.');
  }
  if (session.requesterId !== interaction.user.id) {
    throw new Error('Seule la personne ayant ouvert cette sélection peut l’utiliser.');
  }
  return session;
}

function createBanMemberPicker(session, page = 0) {
  const pageCount = Math.max(1, Math.ceil(session.members.length / BAN_PICKER_PAGE_SIZE));
  const currentPage = Math.min(Math.max(page, 0), pageCount - 1);
  const pageMembers = session.members.slice(
    currentPage * BAN_PICKER_PAGE_SIZE,
    (currentPage + 1) * BAN_PICKER_PAGE_SIZE
  );
  const components = [];

  if (pageMembers.length) {
    components.push(new ActionRowBuilder().addComponents(
      new StringSelectMenuBuilder()
        .setCustomId(`staff:ban:select:${session.id}`)
        .setPlaceholder('Choisir un membre du serveur principal')
        .setMinValues(1)
        .setMaxValues(1)
        .addOptions(pageMembers.map((member) => ({
          label: member.label,
          value: member.id,
          description: member.username
        })))
    ));
  }

  components.push(new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`staff:ban:page:${session.id}:${currentPage - 1}`)
      .setLabel('Précédent')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(currentPage === 0),
    new ButtonBuilder()
      .setCustomId(`staff:ban:page:${session.id}:${currentPage + 1}`)
      .setLabel(`${currentPage + 1}/${pageCount}`)
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(true),
    new ButtonBuilder()
      .setCustomId(`staff:ban:page:${session.id}:${currentPage + 1}`)
      .setLabel('Suivant')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(currentPage === pageCount - 1),
    new ButtonBuilder()
      .setCustomId(`staff:ban:cancel:${session.id}`)
      .setLabel('Annuler')
      .setStyle(ButtonStyle.Danger)
  ));

  const embed = new EmbedBuilder()
    .setColor(0xed4245)
    .setTitle('Choisir un membre à bannir')
    .setDescription(
      session.members.length
        ? `Membres du serveur principal **${session.primaryGuildName}** — page ${currentPage + 1}/${pageCount}. Le bannissement sera appliqué sur tous les serveurs où le bot peut bannir.`
        : `Aucun membre disponible dans **${session.primaryGuildName}**.`
    );

  return { embeds: [embed], components };
}

async function startBanMemberPicker(interaction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const primaryGuild = await getPrimaryGuild(interaction.guildId);
  const members = await primaryGuild.members.fetch();
  const session = {
    id: interaction.id,
    requesterId: interaction.user.id,
    staffGuildId: interaction.guildId,
    primaryGuildId: primaryGuild.id,
    primaryGuildName: primaryGuild.name,
    members: [...members.values()]
      .map((member) => ({
        id: member.id,
        label: `${member.displayName} (@${member.user.username})`.slice(0, 100),
        username: `@${member.user.username}`.slice(0, 100),
        displayName: member.displayName
      }))
      .sort((left, right) => left.displayName.localeCompare(right.displayName, 'fr', { sensitivity: 'base' }))
  };
  banPickerSessions.set(session.id, session);
  const expiry = setTimeout(() => banPickerSessions.delete(session.id), 15 * 60 * 1000);
  expiry.unref?.();
  await interaction.editReply(createBanMemberPicker(session));
}

function createBanConfirmation(session) {
  const member = session.members.find(({ id }) => id === session.selectedMemberId);
  if (!member) {
    throw new Error('Le membre sélectionné est introuvable. Rouvre le panel staff.');
  }
  return {
    embeds: [new EmbedBuilder()
      .setColor(0xed4245)
      .setTitle('Confirmer le bannissement global')
      .setDescription(`Confirmer le bannissement de **${member.displayName}** sur tous les serveurs où le bot peut bannir ?`)],
    components: [new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`staff:ban:confirm:${session.id}`)
        .setLabel('Continuer')
        .setStyle(ButtonStyle.Danger),
      new ButtonBuilder()
        .setCustomId(`staff:ban:cancel:${session.id}`)
        .setLabel('Annuler')
        .setStyle(ButtonStyle.Secondary)
    )],
    allowedMentions: { parse: [] }
  };
}

function createBanReasonModal(session) {
  const member = session.members.find(({ id }) => id === session.selectedMemberId);
  if (!member) {
    throw new Error('Le membre sélectionné est introuvable. Rouvre le panel staff.');
  }
  return new ModalBuilder()
    .setCustomId(`staff:ban:submit:${session.id}:${member.id}`)
    .setTitle('Confirmer le bannissement')
    .addComponents(new ActionRowBuilder().addComponents(
      new TextInputBuilder()
        .setCustomId('reason')
        .setLabel(`Raison pour ${member.displayName}`.slice(0, 45))
        .setStyle(TextInputStyle.Paragraph)
        .setRequired(true)
        .setMaxLength(400)
    ));
}

function formatGlobalBanSummary(target, outcomes) {
  const succeeded = outcomes.filter((outcome) => outcome.success).length;
  const failed = outcomes.filter((outcome) => !outcome.success);
  const lines = [`Bannissement global de **${target.displayName}** : ${succeeded}/${outcomes.length} serveurs.`];
  if (failed.length) {
    lines.push('Échecs :', ...failed.slice(0, 8).map(({ guild, error }) =>
      `• ${guild.name} : ${shorten(error?.message ?? String(error), 120)}`
    ));
    if (failed.length > 8) {
      lines.push(`… et ${failed.length - 8} autre(s) échec(s).`);
    }
  }
  return lines.join('\n').slice(0, 1900);
}

async function handleBanPickerInteraction(interaction) {
  requireStaffAccess(interaction);
  requireActionPermission(interaction, 'ban');
  const [, , action, sessionId, pageValue] = interaction.customId.split(':');
  const session = getBanPickerSession(interaction, sessionId);

  if (action === 'page') {
    const page = Number(pageValue);
    if (!Number.isInteger(page)) {
      throw new Error('Page de membres invalide.');
    }
    await interaction.update(createBanMemberPicker(session, page));
    return;
  }

  if (action === 'select') {
    const selectedMemberId = interaction.values[0];
    if (!session.members.some(({ id }) => id === selectedMemberId)) {
      throw new Error('Le membre sélectionné ne figure pas dans le serveur principal.');
    }
    session.selectedMemberId = selectedMemberId;
    await interaction.update(createBanConfirmation(session));
    return;
  }

  if (action === 'confirm') {
    if (!session.selectedMemberId) {
      throw new Error('Choisis d’abord un membre.');
    }
    await interaction.showModal(createBanReasonModal(session));
    return;
  }

  if (action === 'cancel') {
    banPickerSessions.delete(session.id);
    await interaction.update({ content: 'Bannissement annulé.', embeds: [], components: [] });
    return;
  }

  throw new Error('Action de sélection invalide.');
}

async function performGlobalBan(interaction, sessionId, memberId) {
  const session = getBanPickerSession(interaction, sessionId);
  if (session.selectedMemberId !== memberId || session.processing || session.completed) {
    throw new Error('Cette confirmation est invalide ou a déjà été utilisée.');
  }
  const target = session.members.find(({ id }) => id === memberId);
  if (!target) {
    throw new Error('Le membre sélectionné est introuvable.');
  }
  session.processing = true;

  try {
    const primaryGuild = await getPrimaryGuild(interaction.guildId);
    const guilds = [...client.guilds.cache.values()];
    if (!guilds.some((guild) => guild.id === primaryGuild.id)) {
      guilds.push(primaryGuild);
    }
    const reason = readReason(interaction);
    const auditReason = `Ban global par ${interaction.user.tag} : ${reason}`.slice(0, 512);
    const outcomes = await banUserInGuilds(guilds, memberId, auditReason);
    const summary = formatGlobalBanSummary(target, outcomes);
    session.completed = true;
    await interaction.editReply(summary);

    try {
      await sendStaffLog(primaryGuild.id, {
        content: `${summary}\nAction déclenchée par ${interaction.user.tag}.`
      });
    } catch (error) {
      console.error('Le bannissement global a été traité, mais le journal staff n’a pas pu être envoyé :', error);
      await interaction.followUp({
        content: 'Attention : les résultats du bannissement n’ont pas pu être écrits dans le salon de logs.'
      });
    }
    banPickerSessions.delete(session.id);
  } catch (error) {
    if (!session.completed) {
      session.processing = false;
    }
    throw error;
  }
}

function readReason(interaction) {
  const reason = interaction.fields.getTextInputValue('reason').trim();
  if (!reason) {
    throw new Error('La raison ne peut pas être vide.');
  }
  return reason;
}

function readUserId(interaction) {
  const userId = interaction.fields.getTextInputValue('target').trim();
  if (!/^\d{17,20}$/.test(userId)) {
    throw new Error('L’ID Discord fourni est invalide.');
  }
  return userId;
}

function findPrimaryGuildId(currentGuildId) {
  const configuredPrimaryGuildId = resolveConfiguredPrimaryGuildId(
    currentGuildId,
    config.primaryGuildId,
    config.staffGuildId
  );
  if (configuredPrimaryGuildId) {
    return configuredPrimaryGuildId;
  }
  const linkedGuilds = getAllGuildConfigs()
    .filter(([guildId]) => {
      const settings = getGuildSettings(guildId);
      return hasAnyLogChannel(settings) && settings.logGuildId === currentGuildId;
    })
    .map(([guildId]) => guildId);
  if (linkedGuilds.length === 1) {
    return linkedGuilds[0];
  }
  if (linkedGuilds.length > 1) {
    throw new Error('Plusieurs serveurs principaux utilisent ce serveur staff. Configure un salon de logs distinct.');
  }
  if (config.primaryGuildId && config.staffGuildId) {
    throw new Error(
      `Le serveur actuel (${currentGuildId}) n’est ni le serveur principal (${config.primaryGuildId}), ni le serveur staff (${config.staffGuildId}).`
    );
  }
  throw new Error('Aucun serveur principal n’est relié à ce serveur staff. Configure les logs avec /config.');
}

async function getPrimaryGuild(staffGuildId) {
  const guild = await client.guilds.fetch(findPrimaryGuildId(staffGuildId));
  if (!guild) {
    throw new Error('Le serveur principal est inaccessible.');
  }
  return guild;
}

async function performStaffAction(interaction, action) {
  const guild = await getPrimaryGuild(interaction.guildId);
  const moderatorId = interaction.user.id;

  if (action === 'unwarn') {
    const warningId = interaction.fields.getTextInputValue('warning_id').trim();
    const warning = await removeWarning(guild.id, warningId);
    if (!warning) {
      throw new Error('Aucun avertissement ne correspond à cet ID.');
    }
    await sendStaffLog(guild.id, {
      content: `Avertissement \`${warning.id}\` de <@${warning.userId}> retiré par <@${moderatorId}>.`
    });
    return `Avertissement \`${warning.id}\` retiré.`;
  }

  const userId = readUserId(interaction);
  if (action === 'checkwarn') {
    const warnings = getWarnings(guild.id, userId);
    const description = warnings.length
      ? warnings.slice(-10).map((warning) =>
        `• \`${warning.id}\` — ${warning.reason} ( <t:${Math.floor(Date.parse(warning.createdAt) / 1000)}:R> )`
      ).join('\n')
      : 'Aucun avertissement enregistré.';
    return `Avertissements de <@${userId}> (${warnings.length}) :\n${description}`.slice(0, 1900);
  }

  const reason = readReason(interaction);
  if (action === 'warn') {
    const warning = await addWarning({ guildId: guild.id, userId, moderatorId, reason });
    await sendStaffLog(guild.id, {
      content: `Avertissement \`${warning.id}\` : <@${userId}> averti par <@${moderatorId}> — ${reason}`
    });
    return `Avertissement enregistré pour <@${userId}>. ID : \`${warning.id}\``;
  }

  if (action === 'unban') {
    await guild.bans.remove(userId, reason);
    await sendStaffLog(guild.id, { content: `<@${userId}> débanni par <@${moderatorId}> — ${reason}` });
    return `<@${userId}> a été débanni.`;
  }

  const member = await guild.members.fetch(userId);
  if (action === 'kick') {
    await member.kick(reason);
  } else if (action === 'mute') {
    const duration = Number(interaction.fields.getTextInputValue('duration').trim());
    if (!Number.isInteger(duration) || duration < 1 || duration > 40320) {
      throw new Error('La durée doit être un entier entre 1 et 40320 minutes.');
    }
    await member.timeout(duration * 60_000, reason);
  } else if (action === 'unmute') {
    await member.timeout(null, reason);
  } else {
    throw new Error('Action inconnue.');
  }

  await sendStaffLog(guild.id, {
    content: `Action **${action}** : <@${userId}> par <@${moderatorId}> — ${reason}`
  });
  return `Action **${action}** effectuée sur <@${userId}>.`;
}

async function handleReportButton(interaction) {
  const [, action, guildId, channelId, messageId, userId] = interaction.customId.split(':');
  if (
    !/^\d{17,20}$/.test(guildId) ||
    !/^\d{17,20}$/.test(channelId) ||
    !/^\d{17,20}$/.test(messageId) ||
    !/^\d{17,20}$/.test(userId) ||
    !['delete', 'mute', 'ban'].includes(action)
  ) {
    throw new Error('Ce bouton de modération est invalide.');
  }
  const settings = getGuildSettings(guildId);
  if (!settings.isConfigured || !hasAnyLogChannel(settings) || settings.logGuildId !== interaction.guildId) {
    throw new Error('Ce signalement ne provient pas d’un serveur relié à ce salon staff.');
  }
  requireActionPermission(interaction, action);
  await interaction.deferUpdate();

  const guild = await client.guilds.fetch(guildId);
  const reason = `Signalement automatique traité par ${interaction.user.tag}.`;
  let outcome;
  if (action === 'delete') {
    const channel = await guild.channels.fetch(channelId);
    if (!channel?.isTextBased() || !('messages' in channel)) {
      throw new Error('Le salon du message signalé est introuvable.');
    }
    await channel.messages.delete(messageId);
    outcome = 'Message supprimé.';
  } else {
    if (action === 'mute') {
      const member = await guild.members.fetch(userId);
      await member.timeout(settings.reportMuteMinutes * 60_000, reason);
      outcome = `<@${userId}> a été mute pendant ${settings.reportMuteMinutes} minutes.`;
    } else {
      await guild.members.ban(userId, { reason });
      outcome = `<@${userId}> a été banni.`;
    }
  }

  await sendStaffLog(guild.id, {
    content: `Signalement traité (${action}) par <@${interaction.user.id}> pour <@${userId}>.`
  });
  await interaction.message.edit({
    components: interaction.message.components.map((row) =>
      new ActionRowBuilder().addComponents(
        ...row.components.map((component) => ButtonBuilder.from(component).setDisabled(true))
      )
    )
  });
  await interaction.followUp({ content: outcome, flags: MessageFlags.Ephemeral });
}

async function handleInteraction(interaction) {
  if (interaction.isChatInputCommand() && interaction.commandName === 'config') {
    requireConfigAccess(interaction);
    await interaction.reply({
      ...createConfigPanel(isLogsOnlyConfigUser(interaction)),
      flags: MessageFlags.Ephemeral
    });
    return;
  }

  if (interaction.isChatInputCommand() && interaction.commandName === 'panel-staff') {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    requireStaffAccess(interaction);
    const primaryGuild = await getPrimaryGuild(interaction.guildId);
    await interaction.editReply(createStaffPanel(primaryGuild));
    return;
  }

  if (
    (interaction.isButton() || interaction.isChannelSelectMenu() || interaction.isRoleSelectMenu()) &&
    interaction.customId.startsWith('config:logs:')
  ) {
    await handleLogConfigComponent(interaction);
    return;
  }

  if (
    (interaction.isButton() || interaction.isChannelSelectMenu() || interaction.isRoleSelectMenu()) &&
    interaction.customId.startsWith('config:roles:')
  ) {
    await handleRoleConfigComponent(interaction);
    return;
  }

  if (
    (interaction.isButton() || interaction.isChannelSelectMenu()) &&
    interaction.customId.startsWith('config:welcome:')
  ) {
    await handleWelcomeConfigComponent(interaction);
    return;
  }

  if (
    (interaction.isButton() || interaction.isChannelSelectMenu() || interaction.isRoleSelectMenu()) &&
    interaction.customId.startsWith('config:tickets:')
  ) {
    await handleTicketConfigComponent(interaction);
    return;
  }

  if (interaction.isButton() && interaction.customId.startsWith('roles:open:')) {
    await handleSelfRolePanelOpen(interaction);
    return;
  }

  if (interaction.isStringSelectMenu() && interaction.customId === 'roles:self:select') {
    await handleSelfRoleSelection(interaction);
    return;
  }

  if (interaction.isButton() && interaction.customId.startsWith('config:open:')) {
    requireConfigAccess(interaction);
    const section = interaction.customId.slice('config:open:'.length);
    if (section === 'logs') {
      const session = createLogConfigSession(interaction);
      await interaction.update(createLogConfigPanel(session));
      return;
    }
    if (section === 'tickets') {
      const session = createTicketConfigSession(interaction);
      await interaction.update(createTicketConfigPanel(session));
      return;
    }
    if (section === 'roles') {
      const session = createRoleConfigSession(interaction);
      await interaction.update(createRoleConfigPanel(session));
      return;
    }
    if (section === 'welcome') {
      const session = createWelcomeConfigSession(interaction);
      await interaction.update(createWelcomeConfigPanel(session));
      return;
    }
    await interaction.showModal(createConfigModal(section, getGuildSettings(interaction.guildId)));
    return;
  }

  if (interaction.isStringSelectMenu() && interaction.customId === 'config:select') {
    requireConfigAccess(interaction);
    const section = interaction.values[0];
    if (section === 'logs') {
      const session = createLogConfigSession(interaction);
      await interaction.update(createLogConfigPanel(session));
      return;
    }
    if (section === 'tickets') {
      const session = createTicketConfigSession(interaction);
      await interaction.update(createTicketConfigPanel(session));
      return;
    }
    if (section === 'roles') {
      const session = createRoleConfigSession(interaction);
      await interaction.update(createRoleConfigPanel(session));
      return;
    }
    if (section === 'welcome') {
      const session = createWelcomeConfigSession(interaction);
      await interaction.update(createWelcomeConfigPanel(session));
      return;
    }
    await interaction.showModal(createConfigModal(section, getGuildSettings(interaction.guildId)));
    return;
  }

  if (interaction.isStringSelectMenu() && interaction.customId === 'staff:action') {
    requireStaffAccess(interaction);
    const action = interaction.values[0];
    if (!STAFF_COMMANDS.some(([knownAction]) => knownAction === action)) {
      throw new Error('Action de modération inconnue.');
    }
    requireActionPermission(interaction, action);
    if (action === 'ban') {
      await startBanMemberPicker(interaction);
      return;
    }
    await interaction.showModal(createModal(action));
    return;
  }

  if (interaction.isButton() && interaction.customId === 'config:publish-tickets') {
    await publishTicketPanel(interaction);
    return;
  }

  if (interaction.isModalSubmit() && interaction.customId.startsWith('config:submit:')) {
    requireGuildOwner(interaction);
    const section = interaction.customId.slice('config:submit:'.length);
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    await handleConfigSubmit(interaction, section);
    return;
  }

  if (
    (interaction.isButton() || interaction.isStringSelectMenu()) &&
    interaction.customId === 'ticket:open'
  ) {
    await handleTicketOpen(interaction);
    return;
  }

  if (interaction.isButton() && interaction.customId === 'ticket:claim') {
    await handleTicketClaim(interaction);
    return;
  }

  if (interaction.isButton() && interaction.customId === 'ticket:release') {
    await handleTicketClaim(interaction, true);
    return;
  }

  if (interaction.isButton() && interaction.customId === 'ticket:close') {
    await handleTicketClose(interaction);
    return;
  }

  if (interaction.isStringSelectMenu() && interaction.customId === 'ticket:review:rating') {
    await handleTicketReviewRating(interaction);
    return;
  }

  if (interaction.isModalSubmit() && interaction.customId.startsWith('ticket:review:submit:')) {
    await handleTicketReviewSubmit(interaction);
    return;
  }

  if (
    (interaction.isButton() || interaction.isStringSelectMenu()) &&
    interaction.customId.startsWith('staff:ban:')
  ) {
    await handleBanPickerInteraction(interaction);
    return;
  }

  if (
    interaction.isModalSubmit() &&
    interaction.customId.startsWith('staff:ban:submit:')
  ) {
    requireStaffAccess(interaction);
    requireActionPermission(interaction, 'ban');
    const [, , , sessionId, memberId] = interaction.customId.split(':');
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    await performGlobalBan(interaction, sessionId, memberId);
    return;
  }

  if (interaction.isStringSelectMenu() && interaction.customId === 'staff:action') {
    requireStaffAccess(interaction);
    const action = interaction.values[0];
    if (!STAFF_COMMANDS.some(([knownAction]) => knownAction === action)) {
      throw new Error('Action de modération inconnue.');
    }
    requireActionPermission(interaction, action);
    if (action === 'ban') {
      await startBanMemberPicker(interaction);
      return;
    }
    await interaction.showModal(createModal(action));
    return;
  }

  if (interaction.isButton() && interaction.customId.startsWith('staff:open:')) {
    requireStaffAccess(interaction);
    const action = interaction.customId.slice('staff:open:'.length);
    if (!STAFF_COMMANDS.some(([knownAction]) => knownAction === action)) {
      throw new Error('Action inconnue.');
    }
    if (action === 'ban') {
      requireActionPermission(interaction, 'ban');
      await startBanMemberPicker(interaction);
      return;
    }
    await interaction.showModal(createModal(action));
    return;
  }

  if (interaction.isModalSubmit() && interaction.customId.startsWith('staff:submit:')) {
    requireStaffAccess(interaction);
    const action = interaction.customId.slice('staff:submit:'.length);
    if (!STAFF_COMMANDS.some(([knownAction]) => knownAction === action)) {
      throw new Error('Action inconnue.');
    }
    if (action === 'ban') {
      throw new Error('Le bannissement se fait depuis la liste des membres du serveur principal.');
    }
    requireActionPermission(interaction, action);
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const result = await performStaffAction(interaction, action);
    await interaction.editReply(result);
    return;
  }

  if (interaction.isButton() && interaction.customId.startsWith('report:')) {
    requireStaffAccess(interaction);
    await handleReportButton(interaction);
  }
}

const applicationCommands = [
  {
    name: 'config',
    description: 'Configurer le serveur, la bienvenue, les rôles et les tickets'
  },
  {
    name: 'panel-staff',
    description: 'Ouvrir le panel de modération du serveur principal'
  }
];

async function registerGuildCommands(guildId) {
  const rest = new REST({ version: '10' }).setToken(config.token);
  await rest.put(Routes.applicationGuildCommands(config.clientId, guildId), { body: applicationCommands });
}

async function registerCommands() {
  await Promise.all([...client.guilds.cache.keys()].map(registerGuildCommands));
}

function reportInteractionError(interaction, error) {
  console.error('Erreur lors du traitement d’une interaction Discord :', error);
  const response = {
    content: error instanceof Error ? error.message : 'Une erreur inattendue est survenue.',
    flags: MessageFlags.Ephemeral
  };
  if (interaction.deferred || interaction.replied) {
    return interaction.followUp(response);
  }
  if (interaction.isRepliable()) {
    return interaction.reply(response);
  }
}

client.on(Events.MessageDelete, (message) => {
  void handleMessageDelete(message).catch((error) => {
    console.error('Impossible d’enregistrer la suppression du message :', error);
  });
});
client.on(Events.MessageUpdate, (oldMessage, newMessage) => {
  void handleMessageUpdate(oldMessage, newMessage).catch((error) => {
    console.error('Impossible d’enregistrer la modification du message :', error);
  });
});
client.on(Events.MessageCreate, (message) => {
  void handleModeratedMessage(message).catch((error) => {
    console.error('Impossible de traiter le message signalé :', error);
  });
});
client.on(Events.GuildMemberAdd, (member) => {
  void handleMemberJoin(member).catch((error) => {
    console.error(`Impossible de traiter l’arrivée de ${member.id} (autorôle ou bienvenue) :`, error);
  });
});
client.on(Events.GuildCreate, (guild) => {
  void registerGuildCommands(guild.id).catch((error) => {
    console.error(`Impossible d’enregistrer les commandes du serveur ${guild.id} :`, error);
  });
});
client.on(Events.InteractionCreate, (interaction) => {
  void handleInteraction(interaction).catch((error) => {
    void reportInteractionError(interaction, error).catch((replyError) => {
      console.error('Impossible de répondre à l’interaction :', replyError);
    });
  });
});
client.on(Events.Error, (error) => console.error('Erreur du client Discord :', error));

await loadWarnings();
await loadGuildConfigs();
client.once(Events.ClientReady, () => {
  console.log(`Bot connecté. Serveur principal : ${config.primaryGuildId || '(non configuré)'}. Serveur staff : ${config.staffGuildId || '(non configuré)'}.`);
  void registerCommands().catch((error) => {
    console.error('Impossible d’enregistrer les commandes Discord :', error);
  });
});
await client.login(config.token);
