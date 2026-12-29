export async function banUserInGuilds(guilds, userId, reason) {
  const outcomes = await Promise.allSettled(
    guilds.map((guild) => guild.members.ban(userId, { reason }))
  );

  return outcomes.map((outcome, index) => ({
    guild: guilds[index],
    success: outcome.status === 'fulfilled',
    error: outcome.status === 'rejected' ? outcome.reason : null
  }));
}
