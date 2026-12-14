const { pool } = require('../database');

const cache = new Map(); // guildId -> Map<inviteCode, {uses, inviterId}>

async function cacheGuildInvites(guild) {
  try {
    const invites = await guild.invites.fetch();
    const map = new Map();
    for (const invite of invites.values()) map.set(invite.code, { uses: invite.uses || 0, inviterId: invite.inviter?.id || null });
    cache.set(guild.id, map);
  } catch (err) {
    if (err?.code !== 50013) console.error(`Invite cache failed for ${guild.name}:`, err.message);
  }
}

async function cacheAllGuilds(client) {
  for (const guild of client.guilds.cache.values()) {
    await cacheGuildInvites(guild);
  }
}

async function handleMemberJoin(member) {
  const before = cache.get(member.guild.id);
  if (!before) return null;

  let usedInvite = null;
  try {
    const after = await member.guild.invites.fetch();
    for (const invite of after.values()) {
      const prev = before.get(invite.code);
      if (prev && invite.uses > prev.uses) {
        usedInvite = { code: invite.code, inviterId: invite.inviter?.id || null };
        break;
      }
      if (!prev && invite.uses > 0) {
        usedInvite = { code: invite.code, inviterId: invite.inviter?.id || null };
        break;
      }
    }
    await cacheGuildInvites(member.guild);
  } catch {
    return null;
  }

  if (usedInvite?.inviterId) {
    await pool.query(
      'INSERT INTO invite_uses (guild_id, inviter_id, invited_user_id, invite_code, timestamp) VALUES ($1,$2,$3,$4,$5)',
      [member.guild.id, usedInvite.inviterId, member.id, usedInvite.code, Date.now()]);
    await grantInviteRewards(member.guild, usedInvite.inviterId).catch(err =>
      console.error(`Invite rewards failed in ${member.guild.name}:`, err.message));
  }
  return usedInvite;
}

async function grantInviteRewards(guild, inviterId) {
  const { rows: rewards } = await pool.query(
    'SELECT * FROM invite_rewards WHERE guild_id=$1 ORDER BY invites ASC', [guild.id]);
  if (!rewards.length) return;
  const { rows } = await pool.query(
    'SELECT COUNT(DISTINCT invited_user_id) AS n FROM invite_uses WHERE guild_id=$1 AND inviter_id=$2',
    [guild.id, inviterId]);
  const total = Number(rows[0].n);
  const inviter = await guild.members.fetch(inviterId).catch(() => null);
  if (!inviter) return;
  const eligible = rewards.filter(r => total >= r.invites && !inviter.roles.cache.has(r.role_id)).map(r => r.role_id);
  if (eligible.length) await inviter.roles.add(eligible, 'Invite reward').catch(err =>
    console.error(`Invite reward role failed in ${guild.name} (check role hierarchy):`, err.message));
}

module.exports = { cacheGuildInvites, cacheAllGuilds, handleMemberJoin };
