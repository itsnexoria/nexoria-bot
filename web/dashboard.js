const express = require('express');
const session = require('express-session');
const pgSession = require('connect-pg-simple')(session);
const crypto = require('crypto');
const { EmbedBuilder, ActionRowBuilder, StringSelectMenuBuilder, ButtonBuilder, ButtonStyle, PermissionFlagsBits } = require('discord.js');
const { pool } = require('../database');
const { getAuthUrl, exchangeCode, fetchUser, fetchManageableGuilds } = require('./oauth');
const { getLockUntil, setLock, formatWait } = require('./oauthLock');
const { loginPage, guildListPage, settingsPage, statsPage, errorPage, modlogsPage, ownerPage } = require('./views');
const { getCases } = require('../utils/cases');
const { finalizePoll, finalizeGiveaway } = require('../utils/scheduler');
const { applyStatus, saveStatus } = require('../utils/botStatus');

// Defends Discord's OAuth token-endpoint quota from being burned by bots/
// scanners probing the public /callback URL. Keyed per-IP, in-memory (fine
// for a single Render instance). Not a general API rate limiter — just a
// tripwire around the two routes that talk to Discord's OAuth endpoints.
const oauthAttempts = new Map(); // ip -> timestamps[]
function tooManyOauthAttempts(ip) {
  const now = Date.now();
  const windowMs = 5 * 60 * 1000;
  const timestamps = (oauthAttempts.get(ip) || []).filter(t => now - t < windowMs);
  timestamps.push(now);
  oauthAttempts.set(ip, timestamps);
  return timestamps.length > 8;
}

function buildDashboard(client) {
  const router = express.Router();

  // Express 4 does NOT catch rejected promises thrown inside async route
  // handlers. An unhandled rejection here (e.g. a slow/failed Discord API
  // call) used to leave the request open forever with no response — that's
  // what caused "infinite loading" on save. This wrapper guarantees a
  // response every time by forwarding failures to the error handler below.
  const wrap = (fn) => (req, res, next) => fn(req, res, next).catch(next);

  router.use(session({
    store: new pgSession({ pool, createTableIfMissing: true }),
    secret: process.env.SESSION_SECRET || 'nexoria-dev-secret',
    resave: false,
    saveUninitialized: false,
    cookie: { maxAge: 1000 * 60 * 60 * 24 * 7 }
  }));
  router.use(express.urlencoded({ extended: true }));

  function requireAuth(req, res, next) {
    if (!req.session.accessToken) return res.redirect('/');
    next();
  }

  // Discord rate-limits GET /users/@me/guilds aggressively. verifyAccess()
  // used to call it on every single request (settings load, stats load,
  // every save) — clicking around the dashboard for a few seconds was
  // enough to trigger a 429. Cache it in the session for 2 minutes instead.
  async function getCachedGuilds(req) {
    const cache = req.session.guildsCache;
    const fresh = cache && Date.now() - cache.fetchedAt < 120000;
    if (fresh) return cache.guilds;
    const guilds = await fetchManageableGuilds(req.session.accessToken);
    req.session.guildsCache = { guilds, fetchedAt: Date.now() };
    return guilds;
  }

  async function verifyAccess(req, guildId) {
    const guilds = await getCachedGuilds(req);
    const match = guilds.find(g => g.id === guildId);
    const botGuild = client.guilds.cache.get(guildId);
    return match && botGuild ? botGuild : null;
  }

  router.get('/', wrap(async (req, res) => {
    if (req.session.accessToken) return res.redirect('/dashboard');
    const lockedUntil = await getLockUntil();
    if (lockedUntil) {
      const w = formatWait(lockedUntil);
      return res.status(429).send(errorPage('Login temporarily unavailable',
        `Discord's OAuth login is cooling down — try again after ~${w.clockTime} UTC (about ${w.minutes}m ${w.remSeconds}s). Refreshing or retrying before then won't help and may extend it further.`));
    }
    res.send(loginPage());
  }));

  router.get('/login', wrap(async (req, res) => {
    const lockedUntil = await getLockUntil();
    if (lockedUntil) {
      const w = formatWait(lockedUntil);
      return res.status(429).send(errorPage('Still rate-limited',
        `Discord's OAuth login is still cooling down from an earlier rate limit — try again after ~${w.clockTime} UTC (about ${w.minutes}m ${w.remSeconds}s). This persists across redeploys, so retrying now would only extend it.`));
    }
    if (tooManyOauthAttempts(req.ip)) {
      return res.status(429).send(errorPage('Slow down', 'Too many login attempts from this connection recently — wait a few minutes and try again.'));
    }
    const state = crypto.randomBytes(16).toString('hex');
    req.session.oauthState = state;
    res.redirect(getAuthUrl(state));
  }));

  router.get('/callback', wrap(async (req, res) => {
    const { code, state } = req.query;
    if (!code) return res.redirect('/');

    const expectedState = req.session.oauthState;
    req.session.oauthState = null; // single-use
    if (!state || !expectedState || state !== expectedState) {
      return res.redirect(`/login-error?message=${encodeURIComponent('This login link is invalid or expired. Start over from the login page.')}`);
    }

    const lockedUntil = await getLockUntil();
    if (lockedUntil) {
      const w = formatWait(lockedUntil);
      return res.status(429).send(errorPage('Still rate-limited',
        `Discord's OAuth login is still cooling down — try again after ~${w.clockTime} UTC (about ${w.minutes}m ${w.remSeconds}s).`));
    }
    if (tooManyOauthAttempts(req.ip)) {
      return res.status(429).send(errorPage('Slow down', 'Too many login attempts from this connection recently — wait a few minutes and try again.'));
    }

    try {
      const token = await exchangeCode(code);
      req.session.accessToken = token.access_token;
      res.redirect('/dashboard');
    } catch (err) {
      console.error('OAuth callback error:', err);
      // Persist to the DB (not just in-memory) so this survives a redeploy —
      // that gap was exactly what let a request slip through Discord's
      // still-active rate limit and extend it further.
      const retryMatch = err.message.match(/wait (\d+) seconds/);
      if (retryMatch) await setLock(retryMatch[1]).catch(() => {});
      // Redirect (don't render here) so the URL no longer carries the spent
      // ?code= — otherwise hitting refresh resends the same dead code and
      // immediately fails again, compounding Discord's rate limit.
      res.redirect(`/login-error?message=${encodeURIComponent(err.message || 'Login failed.')}`);
    }
  }));

  router.get('/login-error', (req, res) => {
    res.status(400).send(errorPage(
      'Login failed',
      req.query.message || 'Something went wrong logging in.',
      { href: '/login', text: '← Try logging in again' }
    ));
  });

  router.get('/logout', (req, res) => {
    req.session.destroy(() => res.redirect('/'));
  });

  router.get('/dashboard', requireAuth, wrap(async (req, res) => {
    const user = await fetchUser(req.session.accessToken);
    const guilds = await getCachedGuilds(req);
    const botGuildIds = new Set(client.guilds.cache.map(g => g.id));
    res.send(guildListPage(user, guilds, botGuildIds));
  }));

  router.get('/dashboard/:guildId', requireAuth, wrap(async (req, res) => {
    const guild = await verifyAccess(req, req.params.guildId);
    if (!guild) return res.status(403).send(errorPage('No access', "You don't have Manage Server permission on that server, or Nexoria isn't in it."));

    const [{ rows: s }, { rows: a }, { rows: r }, { rows: lr }, { rows: rr }, { rows: rm },
      { rows: suggestions }, { rows: giveaways }, { rows: scheduled }, { rows: polls }, { rows: inviteRewards }] = await Promise.all([
      pool.query('SELECT * FROM settings WHERE guild_id=$1', [guild.id]),
      pool.query('SELECT * FROM automod_settings WHERE guild_id=$1', [guild.id]),
      pool.query('SELECT * FROM antiraid_settings WHERE guild_id=$1', [guild.id]),
      pool.query('SELECT * FROM level_rewards WHERE guild_id=$1 ORDER BY level ASC', [guild.id]),
      pool.query('SELECT * FROM reaction_roles WHERE guild_id=$1', [guild.id]),
      pool.query('SELECT * FROM role_menus WHERE guild_id=$1', [guild.id]),
      pool.query(`SELECT * FROM suggestions WHERE guild_id=$1 AND status='pending' ORDER BY created_at DESC LIMIT 20`, [guild.id]),
      pool.query('SELECT * FROM giveaways WHERE guild_id=$1 AND ended=FALSE ORDER BY end_time ASC', [guild.id]),
      pool.query('SELECT * FROM scheduled_messages WHERE guild_id=$1 ORDER BY next_run ASC', [guild.id]),
      pool.query('SELECT * FROM polls WHERE guild_id=$1 AND ended=FALSE ORDER BY id DESC', [guild.id]),
      pool.query('SELECT * FROM invite_rewards WHERE guild_id=$1 ORDER BY invites ASC', [guild.id])
    ]);
    res.send(settingsPage(guild, s[0], a[0], r[0], lr, rr, rm, req.query.saved === '1', { suggestions, giveaways, scheduled, polls, inviteRewards }));
  }));

  router.get('/dashboard/:guildId/stats', requireAuth, wrap(async (req, res) => {
    const guild = await verifyAccess(req, req.params.guildId);
    if (!guild) return res.status(403).send(errorPage('No access', "You don't have Manage Server permission on that server, or Nexoria isn't in it."));

    const [{ rows: daily }, { rows: leaderboard }, { rows: totals }] = await Promise.all([
      pool.query('SELECT * FROM guild_daily_stats WHERE guild_id=$1 ORDER BY day ASC LIMIT 30', [guild.id]),
      pool.query('SELECT * FROM levels WHERE guild_id=$1 ORDER BY level DESC, xp DESC LIMIT 5', [guild.id]),
      pool.query('SELECT COALESCE(SUM(message_count),0) AS total FROM guild_daily_stats WHERE guild_id=$1', [guild.id])
    ]);
    res.send(statsPage(guild, daily, leaderboard, totals[0].total));
  }));

  router.post('/dashboard/:guildId/level-rewards', requireAuth, wrap(async (req, res) => {
    const guild = await verifyAccess(req, req.params.guildId);
    if (!guild) return res.status(403).send(errorPage('No access', "You don't have Manage Server permission on that server."));
    const { level, role_id } = req.body;
    if (level && role_id) {
      await pool.query(
        `INSERT INTO level_rewards (guild_id, level, role_id) VALUES ($1,$2,$3)
         ON CONFLICT (guild_id, level) DO UPDATE SET role_id=excluded.role_id`,
        [guild.id, Number(level), role_id.trim()]);
    }
    res.redirect(`/dashboard/${guild.id}?saved=1`);
  }));

  router.post('/dashboard/:guildId/set-level', requireAuth, wrap(async (req, res) => {
    const guild = await verifyAccess(req, req.params.guildId);
    if (!guild) return res.status(403).send(errorPage('No access', "You don't have Manage Server permission on that server."));
    const { user_id, level, xp } = req.body;
    if (/^\d{15,25}$/.test((user_id || '').trim()) && level !== '' && !isNaN(Number(level))) {
      await require('../utils/leveling').setLevelXp(guild.id, user_id.trim(), Number(level), Number(xp) || 0);
    }
    res.redirect(`/dashboard/${guild.id}?saved=1`);
  }));

  router.post('/dashboard/:guildId/level-rewards/delete', requireAuth, wrap(async (req, res) => {
    const guild = await verifyAccess(req, req.params.guildId);
    if (!guild) return res.status(403).send(errorPage('No access', "You don't have Manage Server permission on that server."));
    await pool.query('DELETE FROM level_rewards WHERE guild_id=$1 AND level=$2', [guild.id, Number(req.body.level)]);
    res.redirect(`/dashboard/${guild.id}?saved=1`);
  }));

  router.post('/dashboard/:guildId/invite-rewards', requireAuth, wrap(async (req, res) => {
    const guild = await verifyAccess(req, req.params.guildId);
    if (!guild) return res.status(403).send(errorPage('No access', "You don't have Manage Server permission on that server."));
    const { invites, role_id } = req.body;
    if (Number(invites) > 0 && role_id) {
      await pool.query(
        `INSERT INTO invite_rewards (guild_id, invites, role_id) VALUES ($1,$2,$3)
         ON CONFLICT (guild_id, invites) DO UPDATE SET role_id=excluded.role_id`,
        [guild.id, Number(invites), role_id.trim()]);
    }
    res.redirect(`/dashboard/${guild.id}?saved=1`);
  }));

  router.post('/dashboard/:guildId/invite-rewards/delete', requireAuth, wrap(async (req, res) => {
    const guild = await verifyAccess(req, req.params.guildId);
    if (!guild) return res.status(403).send(errorPage('No access', "You don't have Manage Server permission on that server."));
    await pool.query('DELETE FROM invite_rewards WHERE guild_id=$1 AND invites=$2', [guild.id, Number(req.body.invites)]);
    res.redirect(`/dashboard/${guild.id}?saved=1`);
  }));

  router.post('/dashboard/:guildId/reaction-roles/delete', requireAuth, wrap(async (req, res) => {
    const guild = await verifyAccess(req, req.params.guildId);
    if (!guild) return res.status(403).send(errorPage('No access', "You don't have Manage Server permission on that server."));
    await pool.query('DELETE FROM reaction_roles WHERE guild_id=$1 AND message_id=$2 AND emoji=$3',
      [guild.id, req.body.message_id, req.body.emoji]);
    res.redirect(`/dashboard/${guild.id}?saved=1`);
  }));

  // Creates a brand-new reaction-role panel message (embed + reactions),
  // same as /reactionrole-panel, but triggered from the dashboard form.
  router.post('/dashboard/:guildId/reaction-roles/panel', requireAuth, wrap(async (req, res) => {
    const guild = await verifyAccess(req, req.params.guildId);
    if (!guild) return res.status(403).send(errorPage('No access', "You don't have Manage Server permission on that server."));

    const b = req.body;
    const channel = guild.channels.cache.get((b.channel_id || '').trim());
    if (!channel) return res.status(400).send(errorPage('Channel not found', 'Double-check the channel ID and that Nexoria can see that channel.'));

    const me = guild.members.me;
    if (!channel.permissionsFor(me)?.has(PermissionFlagsBits.SendMessages)) {
      return res.status(400).send(errorPage('Missing permission', 'Nexoria can\'t send messages in that channel — check its permissions there.'));
    }

    const pairs = [1, 2, 3]
      .map(i => ({ emoji: (b[`emoji${i}`] || '').trim(), role: (b[`role${i}`] || '').trim() }))
      .filter(p => p.emoji && p.role);
    if (!pairs.length) return res.status(400).send(errorPage('Nothing to create', 'Provide at least one emoji + role ID pair.'));

    const groupName = `panel-${Date.now()}`;
    const exclusive = !!b.exclusive;
    const lines = pairs.map(p => `${p.emoji} — <@&${p.role}>`).join('\n');
    const embed = new EmbedBuilder().setColor('Red').setTitle(b.title || 'Choose a role').setDescription(`${b.description || ''}\n\n${lines}`);

    let message;
    try {
      message = await channel.send({ embeds: [embed] });
      for (const p of pairs) await message.react(p.emoji);
    } catch (err) {
      return res.status(400).send(errorPage('Couldn\'t post panel', err.message || 'Discord rejected the request — check the emoji format and role IDs.'));
    }

    for (const p of pairs) {
      await pool.query(
        `INSERT INTO reaction_roles (message_id, emoji, role_id, guild_id, group_name, exclusive)
         VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (message_id, emoji) DO NOTHING`,
        [message.id, p.emoji, p.role, guild.id, groupName, exclusive]);
    }
    res.redirect(`/dashboard/${guild.id}?saved=1`);
  }));

  // Attaches a single reaction role to a message that already exists.
  router.post('/dashboard/:guildId/reaction-roles/attach', requireAuth, wrap(async (req, res) => {
    const guild = await verifyAccess(req, req.params.guildId);
    if (!guild) return res.status(403).send(errorPage('No access', "You don't have Manage Server permission on that server."));

    const b = req.body;
    const channel = guild.channels.cache.get((b.channel_id || '').trim());
    if (!channel) return res.status(400).send(errorPage('Channel not found', 'Double-check the channel ID.'));

    let message;
    try {
      message = await channel.messages.fetch((b.message_id || '').trim());
      await message.react((b.emoji || '').trim());
    } catch (err) {
      return res.status(400).send(errorPage('Couldn\'t attach', 'Message not found in that channel, or Nexoria can\'t react there.'));
    }

    await pool.query(
      `INSERT INTO reaction_roles (message_id, emoji, role_id, guild_id, group_name, exclusive)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (message_id, emoji) DO UPDATE SET role_id=excluded.role_id, group_name=excluded.group_name, exclusive=excluded.exclusive`,
      [message.id, b.emoji.trim(), b.role_id.trim(), guild.id, b.group || null, !!b.exclusive]);
    res.redirect(`/dashboard/${guild.id}?saved=1`);
  }));

  // Creates a dropdown role-menu message, same as /rolemenu.
  router.post('/dashboard/:guildId/role-menus', requireAuth, wrap(async (req, res) => {
    const guild = await verifyAccess(req, req.params.guildId);
    if (!guild) return res.status(403).send(errorPage('No access', "You don't have Manage Server permission on that server."));

    const b = req.body;
    const channel = guild.channels.cache.get((b.channel_id || '').trim());
    if (!channel) return res.status(400).send(errorPage('Channel not found', 'Double-check the channel ID.'));

    const me = guild.members.me;
    if (!channel.permissionsFor(me)?.has(PermissionFlagsBits.SendMessages)) {
      return res.status(400).send(errorPage('Missing permission', 'Nexoria can\'t send messages in that channel.'));
    }

    const options = [1, 2, 3]
      .map(i => ({ role: (b[`role${i}`] || '').trim(), label: (b[`label${i}`] || '').trim() }))
      .filter(o => o.role && o.label);
    if (!options.length) return res.status(400).send(errorPage('Nothing to create', 'Provide at least one role ID + label pair.'));

    const exclusive = !!b.exclusive;
    const embed = new EmbedBuilder().setColor('Red').setTitle(b.title || 'Choose your role(s)').setDescription(b.description || '');
    const menu = new StringSelectMenuBuilder()
      .setCustomId('nexoria-rolemenu')
      .setPlaceholder('Choose your role(s)')
      .setMinValues(0)
      .setMaxValues(exclusive ? 1 : options.length)
      .addOptions(options.map(o => ({ label: o.label, value: o.role })));

    let message;
    try {
      message = await channel.send({ embeds: [embed], components: [new ActionRowBuilder().addComponents(menu)] });
    } catch (err) {
      return res.status(400).send(errorPage('Couldn\'t post role menu', err.message || 'Discord rejected the request — check the role IDs.'));
    }

    await pool.query(
      `INSERT INTO role_menus (message_id, guild_id, channel_id, exclusive) VALUES ($1,$2,$3,$4)
       ON CONFLICT (message_id) DO UPDATE SET exclusive=excluded.exclusive`,
      [message.id, guild.id, channel.id, exclusive]);
    for (const o of options) {
      await pool.query(
        `INSERT INTO role_menu_options (message_id, role_id, label) VALUES ($1,$2,$3)
         ON CONFLICT (message_id, role_id) DO UPDATE SET label=excluded.label`,
        [message.id, o.role, o.label]);
    }
    res.redirect(`/dashboard/${guild.id}?saved=1`);
  }));

  router.post('/dashboard/:guildId/role-menus/delete', requireAuth, wrap(async (req, res) => {
    const guild = await verifyAccess(req, req.params.guildId);
    if (!guild) return res.status(403).send(errorPage('No access', "You don't have Manage Server permission on that server."));
    await pool.query('DELETE FROM role_menu_options WHERE message_id=$1', [req.body.message_id]);
    await pool.query('DELETE FROM role_menus WHERE guild_id=$1 AND message_id=$2', [guild.id, req.body.message_id]);
    res.redirect(`/dashboard/${guild.id}?saved=1`);
  }));

  router.post('/dashboard/:guildId', requireAuth, wrap(async (req, res) => {
    const guild = await verifyAccess(req, req.params.guildId);
    if (!guild) return res.status(403).send(errorPage('No access', "You don't have Manage Server permission on that server."));

    const b = req.body;
    await pool.query(
      `INSERT INTO settings (
         guild_id, welcome_channel, welcome_msg, log_channel, level_channel, suggestions_channel,
         warn_expire_days, dm_notifications, appeals_channel, autorole, command_prefix,
         milestone_channel, milestone_interval, birthday_channel, ask_role, mention_reply,
         starboard_channel, starboard_emoji, starboard_threshold,
         meme_channel, meme_interval_minutes, meme_subreddits,
         qotd_channel, qotd_hour, language,
         ticket_staff_role, transcript_channel
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27)
       ON CONFLICT (guild_id) DO UPDATE SET
         welcome_channel=excluded.welcome_channel, welcome_msg=excluded.welcome_msg,
         log_channel=excluded.log_channel, level_channel=excluded.level_channel, suggestions_channel=excluded.suggestions_channel,
         warn_expire_days=excluded.warn_expire_days, dm_notifications=excluded.dm_notifications,
         appeals_channel=excluded.appeals_channel, autorole=excluded.autorole, command_prefix=excluded.command_prefix,
         milestone_channel=excluded.milestone_channel, milestone_interval=excluded.milestone_interval,
         birthday_channel=excluded.birthday_channel, ask_role=excluded.ask_role, mention_reply=excluded.mention_reply,
         starboard_channel=excluded.starboard_channel, starboard_emoji=excluded.starboard_emoji, starboard_threshold=excluded.starboard_threshold,
         meme_channel=excluded.meme_channel, meme_interval_minutes=excluded.meme_interval_minutes, meme_subreddits=excluded.meme_subreddits,
         qotd_channel=excluded.qotd_channel, qotd_hour=excluded.qotd_hour, language=excluded.language,
         ticket_staff_role=excluded.ticket_staff_role, transcript_channel=excluded.transcript_channel`,
      [
        guild.id, b.welcome_channel || null, b.welcome_msg || null, b.log_channel || null, b.level_channel || null, b.suggestions_channel || null,
        b.warn_expire_days ? Number(b.warn_expire_days) : null, !!b.dm_notifications, b.appeals_channel || null, b.autorole || null, b.command_prefix || null,
        b.milestone_channel || null, b.milestone_interval ? Number(b.milestone_interval) : null, b.birthday_channel || null, b.ask_role || null, !!b.mention_reply,
        b.starboard_channel || null, b.starboard_emoji || '⭐', b.starboard_threshold ? Number(b.starboard_threshold) : 3,
        b.meme_channel || null, b.meme_interval_minutes ? Number(b.meme_interval_minutes) : null, b.meme_subreddits || null,
        b.qotd_channel || null, b.qotd_hour !== '' && b.qotd_hour !== undefined ? Number(b.qotd_hour) : 9, b.language || 'en',
        b.ticket_staff_role || null, b.transcript_channel || null
      ]);

    const bannedWords = (b.banned_words || '').split(',').map(w => w.trim().toLowerCase()).filter(Boolean);
    await pool.query(
      `INSERT INTO automod_settings (guild_id, banned_words, block_invites, mass_mention_limit, spam_limit, ai_moderation, ai_provider)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (guild_id) DO UPDATE SET banned_words=excluded.banned_words, block_invites=excluded.block_invites,
         mass_mention_limit=excluded.mass_mention_limit, spam_limit=excluded.spam_limit,
         ai_moderation=excluded.ai_moderation, ai_provider=excluded.ai_provider`,
      [guild.id, bannedWords, !!b.block_invites, Number(b.mass_mention_limit) || 0, Number(b.spam_limit) || 0,
        !!b.ai_moderation, b.ai_provider || 'groq']);

    await pool.query(
      `INSERT INTO antiraid_settings (guild_id, enabled, join_threshold, window_seconds, action)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (guild_id) DO UPDATE SET enabled=excluded.enabled, join_threshold=excluded.join_threshold,
         window_seconds=excluded.window_seconds, action=excluded.action`,
      [guild.id, !!b.antiraid_enabled, Number(b.join_threshold) || 5, Number(b.window_seconds) || 10, b.antiraid_action || 'lockdown']);

    res.redirect(`/dashboard/${guild.id}?saved=1`);
  }));

  // Ticket panels post a live message + button, same as /setticketchannel —
  // can't be done with a plain settings row, so it's a separate action.
  router.post('/dashboard/:guildId/tickets/panel', requireAuth, wrap(async (req, res) => {
    const guild = await verifyAccess(req, req.params.guildId);
    if (!guild) return res.status(403).send(errorPage('No access', "You don't have Manage Server permission on that server."));

    const b = req.body;
    const channel = guild.channels.cache.get((b.ticket_channel || '').trim());
    if (!channel) return res.status(400).send(errorPage('Channel not found', 'Double-check the channel ID.'));
    if (!b.ticket_staff_role) return res.status(400).send(errorPage('Missing staff role', 'Set a staff role below before creating the panel.'));

    try {
      await channel.send({
        embeds: [new EmbedBuilder().setColor('Red').setTitle('Need help?').setDescription('Click the button below to open a private ticket with staff.')],
        components: [new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId('nexoria-open-ticket').setLabel('Open Ticket').setStyle(ButtonStyle.Danger)
        )]
      });
    } catch (err) {
      return res.status(400).send(errorPage('Couldn\'t post panel', err.message || 'Discord rejected the request.'));
    }

    await pool.query(
      `INSERT INTO settings (guild_id, ticket_channel, ticket_staff_role) VALUES ($1,$2,$3)
       ON CONFLICT (guild_id) DO UPDATE SET ticket_channel=excluded.ticket_channel, ticket_staff_role=excluded.ticket_staff_role`,
      [guild.id, channel.id, b.ticket_staff_role.trim()]);

    res.redirect(`/dashboard/${guild.id}?saved=1`);
  }));

  // Suggestions — approve/deny from the dashboard edits the live Discord
  // message the same way the in-Discord buttons do.
  router.post('/dashboard/:guildId/suggestions/:id/:action', requireAuth, wrap(async (req, res) => {
    const guild = await verifyAccess(req, req.params.guildId);
    if (!guild) return res.status(403).send(errorPage('No access', "You don't have Manage Server permission on that server."));
    const approve = req.params.action === 'approve';
    if (!approve && req.params.action !== 'deny') return res.status(400).send(errorPage('Unknown action', 'Expected approve or deny.'));

    const { rows } = await pool.query('SELECT * FROM suggestions WHERE id=$1 AND guild_id=$2', [req.params.id, guild.id]);
    const suggestion = rows[0];
    if (!suggestion) return res.status(404).send(errorPage('Not found', 'That suggestion no longer exists.'));

    await pool.query('UPDATE suggestions SET status=$1 WHERE id=$2', [approve ? 'approved' : 'denied', suggestion.id]);

    const channel = guild.channels.cache.get(suggestion.channel_id);
    const message = channel ? await channel.messages.fetch(suggestion.message_id).catch(() => null) : null;
    if (message?.embeds[0]) {
      const embed = EmbedBuilder.from(message.embeds[0])
        .setColor(approve ? 'Green' : 'Red')
        .setFooter({ text: `Status: ${approve ? 'Approved' : 'Denied'} (via dashboard)` });
      await message.edit({ embeds: [embed], components: [] }).catch(() => {});
    }
    res.redirect(`/dashboard/${guild.id}?saved=1#suggestions`);
  }));

  router.post('/dashboard/:guildId/giveaways/:id/end', requireAuth, wrap(async (req, res) => {
    const guild = await verifyAccess(req, req.params.guildId);
    if (!guild) return res.status(403).send(errorPage('No access', "You don't have Manage Server permission on that server."));
    const { rows } = await pool.query('SELECT * FROM giveaways WHERE id=$1 AND guild_id=$2 AND ended=FALSE', [req.params.id, guild.id]);
    if (rows[0]) await finalizeGiveaway(client, rows[0]);
    res.redirect(`/dashboard/${guild.id}?saved=1#giveaways`);
  }));

  router.post('/dashboard/:guildId/schedule/:id/cancel', requireAuth, wrap(async (req, res) => {
    const guild = await verifyAccess(req, req.params.guildId);
    if (!guild) return res.status(403).send(errorPage('No access', "You don't have Manage Server permission on that server."));
    await pool.query('DELETE FROM scheduled_messages WHERE id=$1 AND guild_id=$2', [req.params.id, guild.id]);
    res.redirect(`/dashboard/${guild.id}?saved=1#scheduled`);
  }));

  router.post('/dashboard/:guildId/polls/:id/close', requireAuth, wrap(async (req, res) => {
    const guild = await verifyAccess(req, req.params.guildId);
    if (!guild) return res.status(403).send(errorPage('No access', "You don't have Manage Server permission on that server."));
    const { rows } = await pool.query('SELECT * FROM polls WHERE id=$1 AND guild_id=$2 AND ended=FALSE', [req.params.id, guild.id]);
    if (rows[0]) await finalizePoll(client, rows[0]);
    res.redirect(`/dashboard/${guild.id}?saved=1#polls`);
  }));

  // Read-only case history lookup — reuses the exact same query as /modlogs.
  router.get('/dashboard/:guildId/modlogs', requireAuth, wrap(async (req, res) => {
    const guild = await verifyAccess(req, req.params.guildId);
    if (!guild) return res.status(403).send(errorPage('No access', "You don't have Manage Server permission on that server."));
    const userId = (req.query.user || '').trim();
    const cases = userId ? await getCases(guild.id, userId, 30) : null;
    res.send(modlogsPage(guild, userId, cases));
  }));

  // Bot-wide presence control — not per-server, so it's gated to OWNER_ID
  // rather than Manage Server. Lives outside /dashboard/:guildId since it
  // has nothing to do with any one guild.
  async function requireOwner(req, res) {
    if (!req.session.accessToken) { res.redirect('/'); return null; }
    const ownerId = process.env.OWNER_ID;
    if (!ownerId) { res.status(403).send(errorPage('Not configured', 'OWNER_ID isn\'t set in the bot\'s environment, so owner settings are locked.')); return null; }
    const user = await fetchUser(req.session.accessToken);
    if (user.id !== ownerId) { res.status(403).send(errorPage('Not authorized', 'Only the bot owner can access this page.')); return null; }
    return user;
  }

  router.get('/owner', requireAuth, wrap(async (req, res) => {
    const user = await requireOwner(req, res);
    if (!user) return;
    const { rows } = await pool.query(`SELECT key, value FROM bot_config WHERE key IN ('status_activity_type','status_text','status_presence')`);
    const map = Object.fromEntries(rows.map(r => [r.key, r.value]));
    res.send(ownerPage(user.username, { activityType: map.status_activity_type, text: map.status_text, presence: map.status_presence }, req.query.saved === '1'));
  }));

  router.post('/owner', requireAuth, wrap(async (req, res) => {
    const user = await requireOwner(req, res);
    if (!user) return;
    const { presence, activityType, text } = req.body;
    await applyStatus(client, { activityType, text, presence });
    await saveStatus({ activityType, text, presence });
    res.redirect('/owner?saved=1');
  }));

  // Final safety net — any error forwarded by wrap() lands here instead of
  // hanging the request. Always sends a response.
  router.use((err, req, res, next) => {
    console.error('Dashboard error:', err);
    res.status(500).send(errorPage('Something went wrong', err.message || 'Unexpected error. Check the Render logs for details.'));
  });

  return router;
}

module.exports = { buildDashboard };
