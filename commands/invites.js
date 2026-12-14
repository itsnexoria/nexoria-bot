const { SlashCommandBuilder, EmbedBuilder, PermissionFlagsBits } = require('discord.js');
const { pool } = require('../database');

module.exports = [
  {
    data: new SlashCommandBuilder()
      .setName('invites').setDescription('See how many members someone has invited')
      .addUserOption(o => o.setName('user').setDescription('User (defaults to you)')),
    async execute(interaction) {
      const user = interaction.options.getUser('user') || interaction.user;
      const { rows } = await pool.query(
        'SELECT COUNT(*) AS n FROM invite_uses WHERE guild_id=$1 AND inviter_id=$2',
        [interaction.guild.id, user.id]);
      await interaction.reply({ embeds: [new EmbedBuilder().setColor('Red')
        .setDescription(`📨 **${user.tag}** has invited **${rows[0].n}** member${rows[0].n === '1' ? '' : 's'} to this server.`)] });
    }
  },
  {
    data: new SlashCommandBuilder()
      .setName('whoinvited').setDescription('See who invited a member')
      .addUserOption(o => o.setName('user').setDescription('User (defaults to you)')),
    async execute(interaction) {
      const user = interaction.options.getUser('user') || interaction.user;
      const { rows } = await pool.query(
        'SELECT * FROM invite_uses WHERE guild_id=$1 AND invited_user_id=$2 ORDER BY timestamp DESC LIMIT 1',
        [interaction.guild.id, user.id]);
      if (!rows.length) {
        return interaction.reply({ content: `No invite record for ${user.tag} — they may have joined before invite tracking started, or via a vanity URL.`, ephemeral: true });
      }
      await interaction.reply({ embeds: [new EmbedBuilder().setColor('Red')
        .setDescription(`📨 **${user.tag}** was invited by <@${rows[0].inviter_id}> using code \`${rows[0].invite_code}\`.`)] });
    }
  },
  {
    data: new SlashCommandBuilder()
      .setName('setinvitereward').setDescription('Auto-grant a role when a member reaches an invite count')
      .addIntegerOption(o => o.setName('invites').setDescription('Invites required').setMinValue(1).setRequired(true))
      .addRoleOption(o => o.setName('role').setDescription('Role to grant').setRequired(true))
      .setDefaultMemberPermissions(PermissionFlagsBits.ManageRoles),
    async execute(interaction) {
      const invitesReq = interaction.options.getInteger('invites');
      const role = interaction.options.getRole('role');
      if (role.managed || role.position >= interaction.guild.members.me.roles.highest.position) {
        return interaction.reply({ content: '❌ I can\'t assign that role — move my role above it.', ephemeral: true });
      }
      await pool.query(
        `INSERT INTO invite_rewards (guild_id, invites, role_id) VALUES ($1,$2,$3)
         ON CONFLICT (guild_id, invites) DO UPDATE SET role_id=excluded.role_id`,
        [interaction.guild.id, invitesReq, role.id]);
      await interaction.reply({ content: `✅ Members get ${role} at **${invitesReq}** invites.`, ephemeral: true });
    }
  },
  {
    data: new SlashCommandBuilder()
      .setName('removeinvitereward').setDescription('Remove an invite reward')
      .addIntegerOption(o => o.setName('invites').setDescription('Invite count of the reward').setMinValue(1).setRequired(true))
      .setDefaultMemberPermissions(PermissionFlagsBits.ManageRoles),
    async execute(interaction) {
      const { rowCount } = await pool.query(
        'DELETE FROM invite_rewards WHERE guild_id=$1 AND invites=$2',
        [interaction.guild.id, interaction.options.getInteger('invites')]);
      await interaction.reply({ content: rowCount ? '✅ Reward removed.' : '❌ No reward at that count.', ephemeral: true });
    }
  },
  {
    data: new SlashCommandBuilder().setName('invitesrewards').setDescription('List invite reward roles'),
    async execute(interaction) {
      const { rows } = await pool.query(
        'SELECT * FROM invite_rewards WHERE guild_id=$1 ORDER BY invites ASC', [interaction.guild.id]);
      if (!rows.length) return interaction.reply({ content: 'No invite rewards configured.', ephemeral: true });
      await interaction.reply({ embeds: [new EmbedBuilder().setColor('Red').setTitle('Invite Rewards')
        .setDescription(rows.map(r => `**${r.invites}** invites → <@&${r.role_id}>`).join('\n'))] });
    }
  }
];
