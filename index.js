// FLR Discord bot: join/leave logs with Kick / Ban buttons, moderation cases and the /case command.
// The game sends join/leave events here; this bot posts the embeds, handles the buttons and the "Reason" pop-up,
// then tells the game (Roblox Open Cloud) to kick / ban and posts the result to the staff log webhook.
// Every kick / ban gets a unique case number, which can be looked up with /case.
// Needs Node 20.6+ and discord.js 14.  Run:  npm install   then   npm start

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const {
	Client, GatewayIntentBits, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle,
	ModalBuilder, TextInputBuilder, TextInputStyle, MessageFlags, SlashCommandBuilder,
} = require('discord.js');

const env = process.env;
// Pasted values sometimes keep stray spaces, line breaks or quote marks around them; clean them off
for (const k of ['DISCORD_TOKEN', 'GUILD_ID', 'JOIN_LOG_WEBHOOK_URL', 'STAFF_LOG_WEBHOOK_URL', 'BLOXLINK_API_KEY',
	'ROBLOX_API_KEY', 'UNIVERSE_ID', 'SHARED_SECRET', 'BANNER_URL', 'PORT', 'DATA_DIR']) {
	if (typeof env[k] === 'string') env[k] = env[k].replace(/[\r\n]/g, '').trim().replace(/^(["'])(.*)\1$/, '$2').trim();
}
process.on('unhandledRejection', (err) => console.error('ERROR (unhandled):', err && err.message ? err.message : err));
const REQUIRED = ['DISCORD_TOKEN', 'GUILD_ID', 'JOIN_LOG_WEBHOOK_URL', 'STAFF_LOG_WEBHOOK_URL', 'ROBLOX_API_KEY', 'UNIVERSE_ID', 'SHARED_SECRET'];
const missing = REQUIRED.filter((k) => !env[k]);
if (missing.length) {
	console.error('Missing in .env: ' + missing.join(', '));
	process.exit(1);
}

// Role ids that may use each button (and see / change that kind of case)
const KICK_ROLES = ['1570634583907508244', '1570634563984695489'];
const BAN_ROLES = ['1570634583907508244'];

const BLACKLIST_ROLE = '1572940235166322740'; // given to blacklisted people
const TOPIC = 'FLRModeration'; // must match the topic in the game's ModerationBridge script
const AUTHOR = 'FLR I Game Logs';
const GREEN = 0x2ecc71;
const RED = 0xe74c3c;
const YELLOW = 0xf1c40f;
const GREY = 0x95a5a6;
const ORANGE = 0xe67e22;
const TYPE_COLOR = { kick: YELLOW, ban: RED, warn: ORANGE };
const DIVIDER = '━━━━━━━━━━━━━━━━━━━━';
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

// ---------- cases store (kept in a file so case numbers survive restarts) ----------
// On Railway: add a Volume to the bot (right click the bot's box > Attach Volume). Without one the file is wiped on every
// redeploy and case numbers would start again from 1.

const DATA_DIR = env.DATA_DIR || env.RAILWAY_VOLUME_MOUNT_PATH || path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'cases.json');
let db = { next: 1, cases: {}, seen: {}, trackingSince: null, blacklist: { servers: {}, players: [] } };

function loadCases() {
	fs.mkdirSync(DATA_DIR, { recursive: true });
	if (fs.existsSync(DB_FILE)) {
		try {
			db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
		} catch (err) {
			// never carry on with an empty list: that could reuse old case numbers
			throw new Error(`Could not read ${DB_FILE} (${err.message}). Fix or move that file; it has not been overwritten.`);
		}
	}
	// older files don't have these yet
	if (!db.seen) db.seen = {};
	if (!db.blacklist) db.blacklist = { servers: {}, players: [] };
	if (!db.trackingSince) {
		db.trackingSince = Math.floor(Date.now() / 1000); // when the bot began recording joins and leaves
		saveCases();
	}
}
function saveCases() {
	const tmp = DB_FILE + '.tmp';
	fs.writeFileSync(tmp, JSON.stringify(db));
	fs.renameSync(tmp, DB_FILE);
}
// The next number is taken and saved in one step (Node runs one thing at a time), so two cases can never share a number.
function createCase(data) {
	const number = data.number || db.next++; // data.number = a number reserved earlier with reserveNumber()
	const c = { ...data, number, time: Math.floor(Date.now() / 1000), voided: false };
	db.cases[number] = c;
	saveCases();
	return c;
}
// Take a case number now (so the player can be told it before the case exists). Only wasted if the kick then fails.
const reserveNumber = () => db.next++;
const getCase = (n) => db.cases[n] || null;
function voidCase(n, by) {
	const c = db.cases[n];
	c.voided = true;
	c.voidedBy = by;
	c.voidedAt = Math.floor(Date.now() / 1000);
	saveCases();
	return c;
}
// the newest case that escalated this kick into a ban (ignoring voided ones)
function findEscalation(n) {
	return Object.values(db.cases).find((x) => x.escalatedFrom === n && !x.voided) || null;
}
const VERB = { kick: 'kicked', ban: 'banned', warn: 'warned' };
function caseLines(c) {
	const lines = [
		`${c.username} was ${VERB[c.type]} for ${c.reason} by ${c.staffName}`,
		DIVIDER,
		`**Type:** ${cap(c.type)}`,
		`**Username:** ${c.username}`,
		`**User ID:** ${c.userId}`,
		`**Reason:** ${c.reason}`,
		`**Staff:** ${c.staffName}`,
		`**Date:** <t:${c.time}:F>`,
	];
	if (c.escalatedFrom) lines.push(`**Escalated from:** Case ${c.escalatedFrom}`);
	const esc = findEscalation(c.number);
	if (esc) lines.push(`**Escalated to:** Case ${esc.number}`);
	if (c.voided) lines.push('', `Voided by ${c.voidedBy}`);
	return lines;
}
// Voiding: only the staff member who made the case, and only if their roles allow that kind of case.
function voidProblem(c, userId, hasPermission) {
	if (c.voided) return 'This case is already voided.';
	if (!hasPermission) return `You don't have permission to void ${c.type} cases.`;
	if (c.staffId !== userId) return 'Only the staff member who made this case can void it.';
	return null;
}
// Remember when each player last joined / left the game (used by /testerhistory)
function recordSeen(userId, username, event, time) {
	const r = db.seen[userId] || {};
	r.username = username;
	if (event === 'join') r.lastJoin = time;
	else r.lastLeave = time;
	db.seen[userId] = r;
	saveCases();
}
// null = no record. inGame = joined and hasn't left yet (but a join more than 12 hours old is treated as a missed leave).
function lastSeen(r, now) {
	if (!r || (!r.lastJoin && !r.lastLeave)) return null;
	const join = r.lastJoin || 0;
	const leave = r.lastLeave || 0;
	if (join > leave && now - join < 12 * 3600) return { inGame: true, time: join };
	return { inGame: false, time: Math.max(join, leave) };
}
// ---------- end cases store ----------

try {
	loadCases();
} catch (err) {
	console.error(err.message);
	process.exit(1);
}
if (!env.DATA_DIR && !env.RAILWAY_VOLUME_MOUNT_PATH) {
	console.warn('WARNING: no Volume attached, so cases are stored in a temporary folder and will be LOST when the bot redeploys.');
}

// GuildMembers is a privileged intent: switch on "Server Members Intent" in the Developer Portal (Bot tab) or login fails.
const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers] });
let guild;
let logChannel;

// ---------- helpers ----------

const headshot = (userId) => `https://www.roblox.com/headshot-thumbnail/image?userId=${userId}&width=150&height=150&format=png`;

function hasRole(member, roleIds) {
	const r = member && member.roles;
	if (!r) return false;
	return roleIds.some((id) => (Array.isArray(r) ? r.includes(id) : r.cache && r.cache.has(id)));
}
const allowed = (member, action) => hasRole(member, action === 'ban' ? BAN_ROLES : KICK_ROLES);

function baseEmbed(title, color, userId) {
	const e = new EmbedBuilder()
		.setAuthor({ name: AUTHOR })
		.setTitle(title)
		.setColor(color)
		.setThumbnail(headshot(userId))
		.setTimestamp();
	if (env.BANNER_URL) e.setImage(env.BANNER_URL);
	return e;
}

// Bloxlink: Roblox account -> linked Discord account -> is that person in our server?
async function discordInfo(robloxId) {
	if (!env.BLOXLINK_API_KEY) return null;
	try {
		const r = await fetch(`https://api.blox.link/v4/public/guilds/${guild.id}/roblox-to-discord/${robloxId}`, {
			headers: { Authorization: env.BLOXLINK_API_KEY },
		});
		if (!r.ok) return { inServer: false };
		const data = await r.json();
		const id = data.discordIDs && data.discordIDs[0];
		if (!id) return { inServer: false };
		const member = await guild.members.fetch(id).catch(() => null);
		if (!member) return { inServer: false };
		return { inServer: true, id, username: member.user.username };
	} catch (err) {
		console.warn('Bloxlink lookup failed:', err.message);
		return null;
	}
}

// ---------- join / leave embeds ----------

async function onEvent(ev) {
	const userId = String(ev.userId);
	const username = String(ev.username);
	if (!/^\d+$/.test(userId) || !/^\w{3,20}$/.test(username)) throw new Error('bad player data');
	if (ev.event !== 'join' && ev.event !== 'leave') throw new Error('bad event');
	const joined = ev.event === 'join';
	const time = Math.floor(Number(ev.time)) || Math.floor(Date.now() / 1000);
	recordSeen(userId, username, ev.event, time);

	const info = await discordInfo(userId);
	const lines = [
		`${username} Has just ${joined ? 'joined' : 'left'} the game. At <t:${time}:F>`,
		DIVIDER,
		`**Username:** ${username}`,
		`**User ID:** ${userId}`,
	];
	// always say whether they are in the Discord
	if (info && info.inServer) {
		lines.push('**In Discord:** Yes', `**Discord Username:** ${info.username}`, `**Discord ID:** ${info.id}`);
	} else if (info) {
		lines.push('**In Discord:** No');
	} else {
		lines.push("**In Discord:** Unknown (I couldn't check with Bloxlink)");
	}

	const embed = baseEmbed(joined ? 'FLR I Join Log' : 'FLR I Leave Log', joined ? GREEN : RED, userId)
		.setDescription(lines.join('\n'));
	const row = new ActionRowBuilder().addComponents(
		new ButtonBuilder().setCustomId(`kick|${userId}|${username}`).setLabel('Kick').setStyle(ButtonStyle.Primary),
		new ButtonBuilder().setCustomId(`ban|${userId}|${username}`).setLabel('Ban').setStyle(ButtonStyle.Danger),
		new ButtonBuilder().setCustomId(`warn|${userId}|${username}`).setLabel('Warn').setStyle(ButtonStyle.Secondary),
	);
	await logChannel.send({ embeds: [embed], components: [row] });
}

// ---------- Roblox Open Cloud ----------

async function publish(payload) {
	const r = await fetch(`https://apis.roblox.com/messaging-service/v1/universes/${env.UNIVERSE_ID}/topics/${TOPIC}`, {
		method: 'POST',
		headers: { 'x-api-key': env.ROBLOX_API_KEY, 'Content-Type': 'application/json' },
		body: JSON.stringify({ message: JSON.stringify(payload) }),
	});
	if (!r.ok) throw new Error(`Roblox messaging ${r.status}: ${await r.text()}`);
}

// A real ban (works even if the player is not in the game right now). The reason is shown to the player when they try to join.
async function robloxBan(userId, reason, staff) {
	const r = await fetch(`https://apis.roblox.com/cloud/v2/universes/${env.UNIVERSE_ID}/user-restrictions/${userId}`, {
		method: 'PATCH',
		headers: { 'x-api-key': env.ROBLOX_API_KEY, 'Content-Type': 'application/json' },
		body: JSON.stringify({
			gameJoinRestriction: {
				active: true,
				privateReason: `Banned by ${staff}: ${reason}`.slice(0, 1000),
				displayReason: `Banned by ${staff}. Reason: ${reason}`.slice(0, 400),
				excludeAltAccounts: false,
				inherited: true,
			},
		}),
	});
	if (!r.ok) throw new Error(`Roblox ban ${r.status}: ${await r.text()}`);
}

// ---------- staff log ----------

// The channel of the staff log webhook, opened at start-up. The bot posts the log itself (so it can carry a Warn button).
// If the bot can't use that channel, the plain webhook is used instead (no button).
let staffLogChannel = null;

async function staffLog(c) {
	const embed = baseEmbed(`FLR I ${cap(c.type)} Log`, TYPE_COLOR[c.type], c.userId)
		.setDescription([
			`${c.username} was ${VERB[c.type]} for ${c.reason} by ${c.staffName}`,
			DIVIDER,
			`**Case:** ${c.number}`,
			`**Username:** ${c.username}`,
			`**User ID:** ${c.userId}`,
			`**Reason:** ${c.reason}`,
			`**Staff:** ${c.staffName}`,
		].join('\n'));
	if (staffLogChannel) {
		try {
			const payload = { embeds: [embed] };
			if (c.type !== 'warn') { // kick and ban logs get a Warn button
				payload.components = [new ActionRowBuilder().addComponents(
					new ButtonBuilder().setCustomId(`warn|${c.userId}|${c.username}`).setLabel('Warn').setStyle(ButtonStyle.Secondary),
				)];
			}
			await staffLogChannel.send(payload);
			return;
		} catch (err) {
			console.warn('Could not post the staff log as the bot, using the webhook instead:', err.message);
		}
	}
	const r = await fetch(env.STAFF_LOG_WEBHOOK_URL, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ embeds: [embed.toJSON()] }),
	});
	if (!r.ok) console.warn('Staff log webhook failed:', r.status, await r.text());
}

// ---------- DM to the punished player ----------

// Only works if Bloxlink links them to a Discord account that is in our server and their DMs are open.
// the style of every alert DM: same author and banner as the join / leave logs
function dmEmbed(title, color, text) {
	const e = new EmbedBuilder().setAuthor({ name: AUTHOR }).setTitle(title).setColor(color).setDescription(text).setTimestamp();
	if (env.BANNER_URL) e.setImage(env.BANNER_URL);
	return e;
}

async function dmPunished(c) {
	const info = await discordInfo(c.userId);
	if (!info || !info.inServer) return "I couldn't DM them (they aren't in the Discord, or Bloxlink doesn't know them).";
	try {
		const user = await client.users.fetch(info.id);
		const what = c.type === 'warn' ? 'Warned in' : `${cap(VERB[c.type])} from`;
		await user.send({ embeds: [dmEmbed(
			`FLR I ${cap(c.type)} Alert`, TYPE_COLOR[c.type],
			`You have been ${what} Flamingo Land Roblox's in-game server by ${c.staffName} for ${c.reason}. ` +
			`Feel free to appeal the decision in our Discord. Case number: ${c.number}.`,
		)] });
		return 'They were sent a DM.';
	} catch (err) {
		return "I couldn't DM them (their DMs are closed).";
	}
}

// ---------- kick confirmation from the game ----------

const pending = new Map(); // "kick:userId" -> function(result)
function waitForResult(key, ms) {
	return new Promise((resolve) => {
		const timer = setTimeout(() => { pending.delete(key); resolve(null); }, ms);
		pending.set(key, (result) => { clearTimeout(timer); pending.delete(key); resolve(result); });
	});
}
function onResult(data) {
	const fn = pending.get(`${data.action}:${data.userId}`);
	if (fn) fn(data);
}

// ---------- punishing (used by the Kick / Ban buttons and by Escalate) ----------

// returns the new case, or null if the player wasn't in the game
async function doKick(i, userId, username, reason) {
	const staffName = i.user.username;
	const number = reserveNumber();
	const result = waitForResult(`kick:${userId}`, 20000);
	await publish({ action: 'kick', userId: Number(userId), username, reason, staff: staffName, caseNumber: number });
	const r = await result;
	if (!r || !r.success) return null;
	const c = createCase({ type: 'kick', userId: String(userId), username, reason, staffId: i.user.id, staffName, number });
	await staffLog(c);
	return c;
}

async function doBan(i, userId, username, reason, escalatedFrom) {
	const staffName = i.user.username;
	const number = reserveNumber();
	// the game shows "You are being banned..." and removes them after 5 seconds, so the Roblox ban waits for that
	const told = await publish({ action: 'ban', userId: Number(userId), username, reason, staff: staffName, caseNumber: number })
		.then(() => true, (e) => { console.warn('Could not tell the game to remove the player:', e.message); return false; });
	if (told) await new Promise((r) => setTimeout(r, 6000));
	await robloxBan(userId, reason, staffName);
	const c = createCase({ type: 'ban', userId: String(userId), username, reason, staffId: i.user.id, staffName, escalatedFrom, number });
	await staffLog(c);
	return c;
}

// a warning: just a case (plus the staff log and a DM); nothing happens to the player in the game
async function doWarn(i, userId, username, reason) {
	const c = createCase({ type: 'warn', userId: String(userId), username, reason, staffId: i.user.id, staffName: i.user.username });
	await staffLog(c);
	// if they are in the game, they get the bottom-right notice too
	await publish({ action: 'warn', userId: Number(userId), username, reason, staff: i.user.username, caseNumber: c.number })
		.catch((e) => console.warn('Could not tell the game about the warning:', e.message));
	return c;
}

// ---------- case embed ----------

function caseEmbed(c) {
	const e = new EmbedBuilder()
		.setAuthor({ name: 'FLR I Cases' })
		.setTitle(`FLR I Case ${c.number}`)
		.setColor(c.voided ? GREY : TYPE_COLOR[c.type])
		.setThumbnail(headshot(c.userId))
		.setDescription(caseLines(c).join('\n'))
		.setTimestamp(c.time * 1000);
	if (env.BANNER_URL) e.setImage(env.BANNER_URL);
	return e;
}

// Escalate only on kick cases; Void on both. A voided case keeps its embed but loses its buttons.
function caseButtons(c) {
	if (c.voided) return [];
	const buttons = [];
	if (c.type === 'kick') buttons.push(new ButtonBuilder().setCustomId(`esc|${c.number}`).setLabel('Escalate').setStyle(ButtonStyle.Primary));
	buttons.push(new ButtonBuilder().setCustomId(`void|${c.number}`).setLabel('Void').setStyle(ButtonStyle.Danger));
	return [new ActionRowBuilder().addComponents(...buttons)];
}

function reasonModal(customId, title) {
	return new ModalBuilder()
		.setCustomId(customId)
		.setTitle(title.slice(0, 45))
		.addComponents(new ActionRowBuilder().addComponents(
			new TextInputBuilder()
				.setCustomId('reason')
				.setLabel('Reason')
				.setStyle(TextInputStyle.Paragraph)
				.setRequired(true)
				.setMinLength(1)
				.setMaxLength(300),
		));
}

const deny = (i, content) => i.reply({ content, flags: MessageFlags.Ephemeral });

// ---------- /case ----------

async function handleCaseLookup(i) {
	const c = getCase(i.options.getInteger('number', true));
	// kick cases: anyone who can kick (ban role included). Ban cases: ban role only.
	if (!c || !allowed(i.member, c.type)) return deny(i, "I couldn't find a case with that number that you can view.");
	return i.reply({ embeds: [caseEmbed(c)], components: caseButtons(c), flags: MessageFlags.Ephemeral });
}

// ---------- /newcase: make a kick or ban case by hand (same permissions as the Kick / Ban buttons) ----------
// This only RECORDS the case (and logs it, and DMs the player). It does not kick or ban anyone in the game.

async function lookupRobloxUser(name) {
	const r = await fetch('https://users.roblox.com/v1/usernames/users', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ usernames: [name], excludeBannedUsers: false }),
	});
	if (!r.ok) throw new Error(`Roblox username lookup failed (${r.status})`);
	const data = await r.json();
	const u = data.data && data.data[0];
	return u ? { id: String(u.id), name: u.name } : null;
}

async function handleNewCase(i) {
	const type = i.options.getString('type', true);
	if (type !== 'kick' && type !== 'ban' && type !== 'warn') return;
	if (!allowed(i.member, type)) return deny(i, `You don't have permission to create ${type} cases.`);
	const username = i.options.getString('username', true).trim();
	const reason = i.options.getString('reason', true).trim();
	if (!/^\w{3,20}$/.test(username)) return deny(i, "That doesn't look like a Roblox username.");
	if (!reason) return deny(i, 'You must give a reason.');
	await i.deferReply({ flags: MessageFlags.Ephemeral });
	try {
		const user = await lookupRobloxUser(username);
		if (!user) return i.editReply(`I couldn't find a Roblox user called ${username}.`);
		const c = createCase({ type, userId: user.id, username: user.name, reason, staffId: i.user.id, staffName: i.user.username });
		await staffLog(c);
		const dm = await dmPunished(c);
		return i.editReply({
			content: `Case ${c.number} created. This only records the case: it doesn't kick or ban anyone in the game. ${dm}`,
			embeds: [caseEmbed(c)],
			components: caseButtons(c),
		});
	} catch (err) {
		console.error(err);
		return i.editReply(`Something went wrong: ${err.message}`);
	}
}

// ---------- /say: anyone can use it ----------

const sayLast = new Map(); // user id -> time of their last /say (a short cooldown stops spamming)
async function handleSay(i) {
	const text = i.options.getString('message', true).trim();
	if (text.length < 3) return deny(i, 'Your message must be at least 3 characters long.');
	const now = Date.now();
	if (now - (sayLast.get(i.user.id) || 0) < 5000) return deny(i, 'Please wait a few seconds before using /say again.');
	sayLast.set(i.user.id, now);
	const embed = new EmbedBuilder()
		.setColor(0x5865f2)
		.setDescription(text)
		.setFooter({ text: `Sent by ${i.user.username}.` });
	return i.reply({ embeds: [embed], allowedMentions: { parse: [] } }); // never pings anyone
}

// ---------- /casehistory: every case for one player (give either their Discord user or their Roblox username) ----------

// Bloxlink: Discord account -> linked Roblox account id
async function robloxIdFromDiscord(discordId) {
	if (!env.BLOXLINK_API_KEY) throw new Error('Bloxlink is not set up');
	const r = await fetch(`https://api.blox.link/v4/public/guilds/${guild.id}/discord-to-roblox/${discordId}`, {
		headers: { Authorization: env.BLOXLINK_API_KEY },
	});
	if (r.status === 404) return null;
	if (!r.ok) throw new Error(`Bloxlink lookup failed (${r.status})`);
	const data = await r.json();
	return data.robloxID ? String(data.robloxID) : null;
}

// newest first, and only the cases this person is allowed to see (kick cases: kick or ban role, ban cases: ban role)
function viewableCases(userId, member) {
	return Object.values(db.cases)
		.filter((c) => c.userId === String(userId) && allowed(member, c.type))
		.sort((a, b) => b.number - a.number);
}

async function handleCaseHistory(i) {
	if (!allowed(i.member, 'kick')) return deny(i, "You don't have permission to view cases.");
	const discordUser = i.options.getUser('case_by_discord');
	const robloxName = (i.options.getString('case_by_roblox') || '').trim();
	if (!discordUser && !robloxName) return deny(i, 'Fill in either case_by_discord or case_by_roblox.');
	if (discordUser && robloxName) return deny(i, 'Fill in just one of them, not both.');
	await i.deferReply({ flags: MessageFlags.Ephemeral });
	try {
		let userId;
		let who;
		if (robloxName) {
			if (!/^\w{3,20}$/.test(robloxName)) return i.editReply("That doesn't look like a Roblox username.");
			const u = await lookupRobloxUser(robloxName);
			if (!u) return i.editReply(`I couldn't find a Roblox user called ${robloxName}.`);
			userId = u.id;
			who = u.name;
		} else {
			userId = await robloxIdFromDiscord(discordUser.id);
			if (!userId) return i.editReply(`Bloxlink doesn't have a Roblox account linked to ${discordUser.username}.`);
			who = discordUser.username;
		}

		const list = viewableCases(userId, i.member);
		if (list.length === 0) return i.editReply(`I couldn't find any cases for ${who} that you can view.`);

		const MAX = 20;
		const kicks = list.filter((c) => c.type === 'kick').length;
		const bans = list.filter((c) => c.type === 'ban').length;
		const warns = list.filter((c) => c.type === 'warn').length;
		const voided = list.filter((c) => c.voided).length;
		const rows = list.slice(0, MAX).map((c) => {
			const reason = c.reason.length > 70 ? c.reason.slice(0, 67) + '...' : c.reason;
			const text = `**Case ${c.number}** · ${cap(c.type)} · ${reason} · by ${c.staffName} · <t:${c.time}:d>`;
			return c.voided ? `~~${text}~~ (voided)` : text;
		});
		const description = [
			`**Username:** ${list[0].username}`,
			`**User ID:** ${userId}`,
			`**Cases:** ${list.length} (${warns} warning${warns === 1 ? '' : 's'}, ${kicks} kick${kicks === 1 ? '' : 's'}, ${bans} ban${bans === 1 ? '' : 's'}, ${voided} voided)`,
			DIVIDER,
			...rows,
			...(list.length > MAX ? ['', `Showing the newest ${MAX} of ${list.length}. Use /case to open an older one.`] : []),
		].join('\n');
		const embed = new EmbedBuilder()
			.setAuthor({ name: 'FLR I Cases' })
			.setTitle('FLR I Case History')
			.setColor(0x5865f2)
			.setThumbnail(headshot(userId))
			.setDescription(description);
		return i.editReply({ embeds: [embed] });
	} catch (err) {
		console.error(err);
		return i.editReply(`Something went wrong: ${err.message}`);
	}
}

// ---------- /testerhistory: when each tester was last in the game ----------

const TESTER_ROLE = '1576198539824988311'; // everyone with this Discord role is a tester
const TESTER_HISTORY_ROLES = ['1570634583907508244']; // only these roles can use /testerhistory

let membersLoaded = false;
const robloxIdCache = new Map(); // discord id -> { id, at }, so Bloxlink isn't asked again for 10 minutes
async function cachedRobloxId(discordId) {
	const hit = robloxIdCache.get(discordId);
	if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.id;
	const id = await robloxIdFromDiscord(discordId);
	robloxIdCache.set(discordId, { id, at: Date.now() });
	return id;
}

function testerLine(r) {
	const name = r.rec && r.rec.username ? `${r.rec.username} (@${r.discord})` : `@${r.discord}`;
	if (r.problem) return `**${name}** · ${r.problem}`;
	if (!r.robloxId) return `**${name}** · No Roblox account linked on Bloxlink`;
	if (!r.seen) return `**${name}** · No record yet`;
	if (r.seen.inGame) return `**${name}** · In the game now (joined <t:${r.seen.time}:t>)`;
	return `**${name}** · <t:${r.seen.time}:F> (<t:${r.seen.time}:R>)`;
}

async function handleTesterHistory(i) {
	if (!hasRole(i.member, TESTER_HISTORY_ROLES)) return deny(i, "You don't have permission to use this command.");
	await i.deferReply({ flags: MessageFlags.Ephemeral });
	try {
		if (!membersLoaded) {
			await guild.members.fetch();
			membersLoaded = true;
		}
		const testers = [...guild.members.cache.values()].filter((m) => !m.user.bot && m.roles.cache.has(TESTER_ROLE));
		if (testers.length === 0) return i.editReply('Nobody has the tester role right now.');

		const now = Math.floor(Date.now() / 1000);
		const rows = [];
		for (let n = 0; n < testers.length; n += 5) { // five Bloxlink lookups at a time
			const batch = testers.slice(n, n + 5);
			rows.push(...await Promise.all(batch.map(async (m) => {
				let robloxId = null;
				let problem = null;
				try {
					robloxId = await cachedRobloxId(m.id);
				} catch (err) {
					problem = 'Bloxlink lookup failed';
				}
				const rec = robloxId ? db.seen[robloxId] : null;
				return { discord: m.user.username, robloxId, rec, problem, seen: lastSeen(rec, now) };
			})));
		}
		// in the game now first, then the most recently seen, then everyone with no record
		rows.sort((a, b) => {
			const ra = a.seen ? (a.seen.inGame ? 2 : 1) : 0;
			const rb = b.seen ? (b.seen.inGame ? 2 : 1) : 0;
			if (ra !== rb) return rb - ra;
			return (b.seen ? b.seen.time : 0) - (a.seen ? a.seen.time : 0);
		});

		const header = `**Testers:** ${rows.length}\nRecording joins since <t:${db.trackingSince}:F>. Earlier visits aren't known.`;
		const chunks = [];
		let cur = [];
		let len = 0;
		for (const line of rows.map(testerLine)) {
			if (len + line.length > 3500 && cur.length) {
				chunks.push(cur);
				cur = [];
				len = 0;
			}
			cur.push(line);
			len += line.length + 1;
		}
		if (cur.length) chunks.push(cur);
		const embeds = chunks.slice(0, 10).map((c, idx) => {
			const e = new EmbedBuilder().setColor(0x5865f2).setDescription((idx === 0 ? `${header}\n${DIVIDER}\n` : '') + c.join('\n'));
			if (idx === 0) e.setAuthor({ name: AUTHOR }).setTitle('FLR I Tester History');
			return e;
		});
		return i.editReply({ embeds });
	} catch (err) {
		console.error(err);
		return i.editReply(`Something went wrong: ${err.message}`);
	}
}

// ---------- /kick /warn /ban ----------
// Each takes either a Roblox username or a Discord user (one of the two) plus a reason, and makes a case.
// Kick and ban really kick / ban the player (a kick only works if they are in the game right now); warn only makes the case.

async function lookupRobloxName(id) {
	const r = await fetch(`https://users.roblox.com/v1/users/${id}`);
	if (!r.ok) return null;
	const d = await r.json();
	return d.name || null;
}

// -> { userId, username } or { error }
async function resolveTarget(i) {
	const robloxName = (i.options.getString('username') || '').trim();
	const discordUser = i.options.getUser('discord_username');
	if (!robloxName && !discordUser) return { error: 'Fill in either username (their Roblox name) or discord_username.' };
	if (robloxName && discordUser) return { error: 'Fill in just one of them, not both.' };
	if (robloxName) {
		if (!/^\w{3,20}$/.test(robloxName)) return { error: "That doesn't look like a Roblox username." };
		const u = await lookupRobloxUser(robloxName);
		if (!u) return { error: `I couldn't find a Roblox user called ${robloxName}.` };
		return { userId: u.id, username: u.name };
	}
	const id = await robloxIdFromDiscord(discordUser.id);
	if (!id) return { error: `Bloxlink doesn't have a Roblox account linked to ${discordUser.username}.` };
	const name = await lookupRobloxName(id);
	if (!name) return { error: "I couldn't look up that Roblox account." };
	return { userId: id, username: name };
}

async function handlePunish(i, type) {
	if (!allowed(i.member, type)) return deny(i, `You don't have permission to ${type} players.`);
	const reason = i.options.getString('reason', true).trim();
	if (!reason) return deny(i, 'You must give a reason.');
	await i.deferReply({ flags: MessageFlags.Ephemeral });
	try {
		const t = await resolveTarget(i);
		if (t.error) return i.editReply(t.error);
		if (type === 'kick') {
			const c = await doKick(i, t.userId, t.username, reason);
			if (!c) return i.editReply(`${t.username} isn't in the game right now, so nobody was kicked.`);
			return i.editReply(`${t.username} has been kicked. Case ${c.number}. ${await dmPunished(c)}`);
		}
		if (type === 'warn') {
			const c = await doWarn(i, t.userId, t.username, reason);
			return i.editReply(`${t.username} has been warned. Case ${c.number}. ${await dmPunished(c)}`);
		}
		const c = await doBan(i, t.userId, t.username, reason);
		return i.editReply(`${t.username} has been banned. Case ${c.number}. ${await dmPunished(c)}`);
	} catch (err) {
		console.error(err);
		return i.editReply(`Something went wrong: ${err.message}`);
	}
}

// ---------- blacklists ----------
// /blacklistplayer: a Discord user and / or a Roblox user. /blacklistserver: a Discord server id (the bot has to be in that
// server to see who is in it). Anyone in (or joining) our server who matches gets the blacklist role and a DM.

async function applyBlacklist(member, reason, staffName) {
	if (!member || member.user.bot || member.roles.cache.has(BLACKLIST_ROLE)) return false;
	try {
		await member.roles.add(BLACKLIST_ROLE, `Blacklisted: ${reason}`.slice(0, 400));
	} catch (err) {
		console.warn(`Could not give the blacklist role to ${member.user.username} (is the bot's role above it?): ${err.message}`);
		return false;
	}
	await member.send({ embeds: [dmEmbed(
		'FLR I Blacklist Alert', RED,
		`You have been Blacklisted from Flamingo Land Roblox's Discord server by ${staffName} for ${reason}. ` +
		`Feel free to appeal the decision by contacting our staff team.`,
	)] }).catch(() => {});
	return true;
}

// -> { reason, staffName } if this member is blacklisted, else null
async function blacklistMatch(member) {
	const players = db.blacklist.players;
	const byDiscord = players.find((p) => p.discordId === member.id);
	if (byDiscord) return byDiscord;
	if (players.some((p) => p.robloxId)) {
		try {
			const rid = await robloxIdFromDiscord(member.id);
			const byRoblox = rid && players.find((p) => p.robloxId === rid);
			if (byRoblox) return byRoblox;
		} catch (err) { /* Bloxlink problem: skip this check */ }
	}
	for (const [serverId, info] of Object.entries(db.blacklist.servers)) {
		const g = client.guilds.cache.get(serverId);
		if (!g) continue; // the bot isn't in that server, so it can't see who is in it
		if (await g.members.fetch(member.id).catch(() => null)) {
			return { reason: `being in a blacklisted server (${info.reason})`, staffName: info.staffName };
		}
	}
	return null;
}

async function checkMember(member) {
	const m = await blacklistMatch(member);
	return m ? applyBlacklist(member, m.reason, m.staffName) : false;
}

async function handleBlacklistPlayer(i) {
	if (!hasRole(i.member, BAN_ROLES)) return deny(i, "You don't have permission to blacklist players.");
	const robloxName = (i.options.getString('roblox_user') || '').trim();
	const discordUser = i.options.getUser('discord_user');
	const idText = (i.options.getString('user_id') || '').trim();
	const reason = i.options.getString('reason', true).trim();
	if (!robloxName && !discordUser && !idText) return deny(i, 'Fill in discord_user, roblox_user or user_id (at least one).');
	if (idText && !/^\d{15,25}$/.test(idText)) return deny(i, "That doesn't look like a Discord user id (it's a long number).");
	if (!reason) return deny(i, 'You must give a reason.');
	await i.deferReply({ flags: MessageFlags.Ephemeral });
	try {
		const entry = { reason, staffName: i.user.username, staffId: i.user.id, time: Math.floor(Date.now() / 1000) };
		let who = [];
		if (discordUser) { entry.discordId = discordUser.id; who.push(`Discord ${discordUser.username}`); }
		else if (idText) { entry.discordId = idText; who.push(`Discord ID ${idText}`); }
		if (robloxName) {
			if (!/^\w{3,20}$/.test(robloxName)) return i.editReply("That doesn't look like a Roblox username.");
			const u = await lookupRobloxUser(robloxName);
			if (!u) return i.editReply(`I couldn't find a Roblox user called ${robloxName}.`);
			entry.robloxId = String(u.id);
			entry.robloxName = u.name;
			who.push(`Roblox ${u.name}`);
		}
		db.blacklist.players.push(entry);
		saveCases();
		// anyone already in the server who matches
		const found = new Set();
		if (entry.discordId) found.add(entry.discordId);
		if (entry.robloxId) {
			const info = await discordInfo(entry.robloxId);
			if (info && info.inServer) found.add(info.id);
		}
		let applied = 0;
		for (const id of found) {
			const m = await guild.members.fetch(id).catch(() => null);
			if (m && await applyBlacklist(m, reason, i.user.username)) applied++;
		}
		return i.editReply(`Blacklisted ${who.join(' / ')}. ${applied ? `${applied} member${applied === 1 ? '' : 's'} already in the server got the role and a DM.` : "They aren't in the server right now; they will get the role when they join."}`);
	} catch (err) {
		console.error(err);
		return i.editReply(`Something went wrong: ${err.message}`);
	}
}

async function handleBlacklistServer(i) {
	if (!hasRole(i.member, BAN_ROLES)) return deny(i, "You don't have permission to blacklist servers.");
	const serverId = i.options.getString('serverid', true).trim();
	const reason = i.options.getString('reason', true).trim();
	if (!/^\d{15,25}$/.test(serverId)) return deny(i, "That doesn't look like a Discord server id (it's a long number).");
	if (serverId === guild.id) return deny(i, "You can't blacklist this server.");
	if (!reason) return deny(i, 'You must give a reason.');
	await i.deferReply({ flags: MessageFlags.Ephemeral });
	try {
		db.blacklist.servers[serverId] = { reason, staffName: i.user.username, staffId: i.user.id, time: Math.floor(Date.now() / 1000) };
		saveCases();
		const g = client.guilds.cache.get(serverId);
		if (!g) {
			return i.editReply(`Server ${serverId} is blacklisted, but I'm not in that server, so I can't see who is in it. Add the bot to it for the blacklist to take effect.`);
		}
		await g.members.fetch();
		await guild.members.fetch();
		let applied = 0;
		for (const m of guild.members.cache.values()) {
			if (g.members.cache.has(m.id) && await applyBlacklist(m, `being in a blacklisted server (${reason})`, i.user.username)) applied++;
		}
		return i.editReply(`Blacklisted ${g.name}. ${applied} member${applied === 1 ? '' : 's'} already in the server got the role and a DM. Anyone from it who joins later will too.`);
	} catch (err) {
		console.error(err);
		return i.editReply(`Something went wrong: ${err.message}`);
	}
}

async function handleBlacklistRemove(i) {
	if (!hasRole(i.member, BAN_ROLES)) return deny(i, "You don't have permission to remove blacklists.");
	const serverId = (i.options.getString('serverid') || '').trim();
	const username = (i.options.getString('username') || '').trim();
	const userId = (i.options.getString('user_id') || '').trim();
	const given = [serverId, username, userId].filter(Boolean).length;
	if (given === 0) return deny(i, 'Fill in serverid, username or user_id.');
	if (given > 1) return deny(i, 'Fill in just one of them.');
	await i.deferReply({ flags: MessageFlags.Ephemeral });
	try {
		const affected = new Set(); // Discord ids that may no longer be blacklisted
		let what;
		if (serverId) {
			if (!db.blacklist.servers[serverId]) return i.editReply("That server isn't blacklisted.");
			delete db.blacklist.servers[serverId];
			const g = client.guilds.cache.get(serverId);
			if (g) {
				await g.members.fetch().catch(() => {});
				for (const id of g.members.cache.keys()) affected.add(id);
			}
			what = `server ${serverId}`;
		} else {
			const lower = username.toLowerCase();
			const hits = db.blacklist.players.filter((p) => (username ? (p.robloxName || '').toLowerCase() === lower : p.discordId === userId));
			if (hits.length === 0) return i.editReply(`Nobody blacklisted matches ${username || userId}.`);
			db.blacklist.players = db.blacklist.players.filter((p) => !hits.includes(p));
			for (const p of hits) {
				if (p.discordId) affected.add(p.discordId);
				if (p.robloxId) {
					const info = await discordInfo(p.robloxId);
					if (info && info.inServer) affected.add(info.id);
				}
			}
			what = username ? `Roblox user ${username}` : `Discord ID ${userId}`;
		}
		saveCases();
		// take the role off anyone who is no longer blacklisted for any reason
		let freed = 0;
		for (const id of affected) {
			const m = await guild.members.fetch(id).catch(() => null);
			if (!m || !m.roles.cache.has(BLACKLIST_ROLE)) continue;
			if (await blacklistMatch(m)) continue;
			if (await m.roles.remove(BLACKLIST_ROLE, 'Blacklist removed').then(() => true, () => false)) freed++;
		}
		return i.editReply(`Removed the blacklist on ${what}. ${freed} member${freed === 1 ? '' : 's'} had the blacklist role taken off.`);
	} catch (err) {
		console.error(err);
		return i.editReply(`Something went wrong: ${err.message}`);
	}
}

client.on('guildMemberAdd', (member) => {
	if (guild && member.guild.id === guild.id) checkMember(member).catch((err) => console.warn('Blacklist check failed:', err.message));
});

function handleCommand(i) {
	if (i.commandName === 'blacklistremove') return handleBlacklistRemove(i);
	if (i.commandName === 'blacklistplayer') return handleBlacklistPlayer(i);
	if (i.commandName === 'blacklistserver') return handleBlacklistServer(i);
	if (i.commandName === 'kick' || i.commandName === 'warn' || i.commandName === 'ban') return handlePunish(i, i.commandName);
	if (i.commandName === 'testerhistory') return handleTesterHistory(i);
	if (i.commandName === 'casehistory') return handleCaseHistory(i);
	if (i.commandName === 'case') return handleCaseLookup(i);
	if (i.commandName === 'newcase') return handleNewCase(i);
	if (i.commandName === 'say') return handleSay(i);
}

// ---------- buttons ----------

async function handleButton(i) {
	const [action, a, b] = i.customId.split('|');

	if (action === 'kick' || action === 'ban' || action === 'warn') { // a = user id, b = username (from a log)
		if (!allowed(i.member, action)) return deny(i, `You don't have permission to use the ${cap(action)} button.`);
		return i.showModal(reasonModal(`${action}m|${a}|${b}`, `${cap(action)} ${b}`));
	}

	if (action === 'void') { // a = case number
		const c = getCase(a);
		if (!c) return deny(i, "I couldn't find that case.");
		const problem = voidProblem(c, i.user.id, allowed(i.member, c.type));
		if (problem) return deny(i, problem);
		voidCase(c.number, i.user.username);
		return i.update({ embeds: [caseEmbed(c)], components: [] });
	}

	if (action === 'esc') { // a = case number
		const c = getCase(a);
		if (!c || c.type !== 'kick') return deny(i, "I couldn't find that kick case.");
		if (!allowed(i.member, 'ban')) return deny(i, 'Escalating a kick makes a ban, so you need ban permission to do it.');
		if (c.voided) return deny(i, 'This case is voided, so it can no longer be escalated.');
		const existing = findEscalation(c.number);
		if (existing) return deny(i, `This case was already escalated (Case ${existing.number}).`);
		return i.showModal(reasonModal(`escm|${c.number}`, `Escalate Case ${c.number} to a ban`));
	}
}

// ---------- the Reason pop-up ----------

async function handleModal(i) {
	const [kind, a, b] = i.customId.split('|');
	const reason = i.fields.getTextInputValue('reason').trim();

	if (kind === 'kickm' || kind === 'banm' || kind === 'warnm') { // a = user id, b = username
		const action = kind.slice(0, -1);
		if (!allowed(i.member, action)) return deny(i, `You don't have permission to ${action} players.`);
		if (!reason) return deny(i, 'You must give a reason.');
		await i.deferReply({ flags: MessageFlags.Ephemeral });
		try {
			if (action === 'kick') {
				const c = await doKick(i, a, b, reason);
				if (!c) return i.editReply(`${b} isn't in the game right now, so nobody was kicked.`);
				return i.editReply(`${b} has been kicked. Case ${c.number}. ${await dmPunished(c)}`);
			}
			if (action === 'warn') {
				const c = await doWarn(i, a, b, reason);
				return i.editReply(`${b} has been warned. Case ${c.number}. ${await dmPunished(c)}`);
			}
			const c = await doBan(i, a, b, reason);
			return i.editReply(`${b} has been banned. Case ${c.number}. ${await dmPunished(c)}`);
		} catch (err) {
			console.error(err);
			return i.editReply(`Something went wrong: ${err.message}`);
		}
	}

	if (kind === 'escm') { // a = case number being escalated
		const old = getCase(a);
		if (!old || old.type !== 'kick') return deny(i, "I couldn't find that kick case.");
		if (!allowed(i.member, 'ban')) return deny(i, 'You need ban permission to escalate a kick.');
		if (old.voided) return deny(i, 'This case is voided, so it can no longer be escalated.');
		if (findEscalation(old.number)) return deny(i, 'This case was already escalated.');
		if (!reason) return deny(i, 'You must give a reason.');
		await i.deferReply({ flags: MessageFlags.Ephemeral });
		try {
			const c = await doBan(i, old.userId, old.username, reason, old.number);
			return i.editReply(`${old.username} has been banned (escalated from Case ${old.number}). New case: ${c.number}. ${await dmPunished(c)}`);
		} catch (err) {
			console.error(err);
			return i.editReply(`Something went wrong: ${err.message}`);
		}
	}
}

client.on('interactionCreate', async (i) => {
	try {
		if (i.isChatInputCommand()) return await handleCommand(i);
		if (i.isButton()) return await handleButton(i);
		if (i.isModalSubmit()) return await handleModal(i);
	} catch (err) {
		console.error('Interaction error:', err);
	}
});

// ---------- web server the game talks to ----------

const server = http.createServer((req, res) => {
	if (req.method !== 'POST' || req.headers['x-secret'] !== env.SHARED_SECRET) {
		res.writeHead(403);
		return res.end();
	}
	let raw = '';
	req.on('data', (chunk) => {
		raw += chunk;
		if (raw.length > 10000) req.destroy();
	});
	req.on('end', async () => {
		try {
			const data = JSON.parse(raw);
			if (req.url === '/event') {
				if (!logChannel) throw new Error('bot not ready yet');
				await onEvent(data);
			} else if (req.url === '/result') {
				onResult(data);
			} else if (req.url === '/blacklisted') {
				// the game asks this when someone joins: is this Roblox account blacklisted?
				const rid = String(data.userId);
				let hit = db.blacklist.players.some((p) => p.robloxId === rid);
				if (!hit && guild) {
					const info = await discordInfo(rid); // their linked Discord account, if they are in our server
					if (info && info.inServer) {
						const m = await guild.members.fetch(info.id).catch(() => null);
						hit = !!m && (m.roles.cache.has(BLACKLIST_ROLE) || db.blacklist.players.some((p) => p.discordId === m.id));
					}
				}
				res.writeHead(200, { 'Content-Type': 'application/json' });
				return res.end(JSON.stringify({ blacklisted: hit }));
			} else if (req.url === '/ingame') {
				// a /kick /warn /ban typed in the game: make the case, log it, DM them, and hand the case number back
				if (!['kick', 'warn', 'ban'].includes(data.action)) throw new Error('bad action');
				const c = createCase({
					type: data.action, userId: String(data.userId), username: String(data.username),
					reason: String(data.reason || 'No reason given').slice(0, 300),
					staffId: null, staffName: String(data.staff || 'a staff member'), viaGame: true,
				});
				await staffLog(c);
				const dm = await dmPunished(c).catch(() => '');
				res.writeHead(200, { 'Content-Type': 'application/json' });
				return res.end(JSON.stringify({ caseNumber: c.number, dm }));
			} else {
				res.writeHead(404);
				return res.end();
			}
			res.writeHead(200);
			res.end('ok');
		} catch (err) {
			console.error('Request error:', err.message);
			res.writeHead(400);
			res.end();
		}
	});
});
server.listen(Number(env.PORT) || 3000, () => console.log('Listening for the game on port ' + (Number(env.PORT) || 3000)));

// ---------- start ----------

client.once('clientReady', async () => {
	let step = 'finding your Discord server (GUILD_ID)';
	try {
		guild = await client.guilds.fetch(env.GUILD_ID);
		// the channel is read from the join/leave webhook you already made, so you don't need to find its id
		step = 'reading the join/leave webhook (JOIN_LOG_WEBHOOK_URL)';
		const info = await (await fetch(env.JOIN_LOG_WEBHOOK_URL)).json();
		step = 'opening the log channel (is the bot in your server and able to see it?)';
		logChannel = await client.channels.fetch(info.channel_id);
		console.log(`Ready as ${client.user.tag}, posting logs in #${logChannel.name}`);
		// the staff log channel (kick / ban / warn logs), so the bot can post them with a Warn button
		try {
			const sInfo = await (await fetch(env.STAFF_LOG_WEBHOOK_URL)).json();
			staffLogChannel = await client.channels.fetch(sInfo.channel_id);
			console.log(`Staff logs will be posted in #${staffLogChannel.name}, with a Warn button.`);
		} catch (err) {
			console.warn('Could not open the staff log channel as the bot, so staff logs use the webhook (no Warn button): ' + err.message);
		}
	} catch (err) {
		console.error(`STARTUP PROBLEM while ${step}: ${err.message}`);
		return;
	}
	try {
		await guild.commands.set([
			new SlashCommandBuilder()
				.setName('case')
				.setDescription('Look up a moderation case')
				.setDMPermission(false)
				.addIntegerOption((o) => o.setName('number').setDescription('The case number').setMinValue(1).setRequired(true))
				.toJSON(),
			new SlashCommandBuilder()
				.setName('newcase')
				.setDescription('Create a kick or ban case (only records it, does not punish in the game)')
				.setDMPermission(false)
				.addStringOption((o) => o.setName('type').setDescription('Kick or ban').setRequired(true)
					.addChoices({ name: 'Kick', value: 'kick' }, { name: 'Ban', value: 'ban' }, { name: 'Warn', value: 'warn' }))
				.addStringOption((o) => o.setName('username').setDescription('Roblox username of the player').setMinLength(3).setMaxLength(20).setRequired(true))
				.addStringOption((o) => o.setName('reason').setDescription('The reason').setMinLength(1).setMaxLength(300).setRequired(true))
				.toJSON(),
			new SlashCommandBuilder()
				.setName('casehistory')
				.setDescription('Show every case for a player (fill in one of the two options)')
				.setDMPermission(false)
				.addUserOption((o) => o.setName('case_by_discord').setDescription('Find their cases by Discord user'))
				.addStringOption((o) => o.setName('case_by_roblox').setDescription('Find their cases by Roblox username').setMinLength(3).setMaxLength(20))
				.toJSON(),
			...[
				['kick', 'Kick a player out of the game and make a case'],
				['warn', 'Warn a player and make a case'],
				['ban', 'Ban a player from the game and make a case'],
			].map(([name, description]) => new SlashCommandBuilder()
				.setName(name)
				.setDescription(description)
				.setDMPermission(false)
				// Discord wants required options first
				.addStringOption((o) => o.setName('reason').setDescription('The reason').setMinLength(1).setMaxLength(300).setRequired(true))
				.addStringOption((o) => o.setName('username').setDescription("Their Roblox username (fill in this OR discord_username)").setMinLength(3).setMaxLength(20))
				.addUserOption((o) => o.setName('discord_username').setDescription('Their Discord user (fill in this OR username)'))
				.toJSON()),
			new SlashCommandBuilder()
				.setName('testerhistory')
				.setDescription('Show when each game tester was last in the game')
				.setDMPermission(false)
				.toJSON(),
			new SlashCommandBuilder()
				.setName('blacklistserver')
				.setDescription('Blacklist a Discord server: its members get the blacklist role here')
				.setDMPermission(false)
				.addStringOption((o) => o.setName('serverid').setDescription('The Discord server id').setMinLength(15).setMaxLength(25).setRequired(true))
				.addStringOption((o) => o.setName('reason').setDescription('The reason').setMinLength(1).setMaxLength(300).setRequired(true))
				.toJSON(),
			new SlashCommandBuilder()
				.setName('blacklistplayer')
				.setDescription('Blacklist a player (fill in discord_user and / or roblox_user)')
				.setDMPermission(false)
				.addStringOption((o) => o.setName('reason').setDescription('The reason').setMinLength(1).setMaxLength(300).setRequired(true))
				.addUserOption((o) => o.setName('discord_user').setDescription('Their Discord user'))
				.addStringOption((o) => o.setName('roblox_user').setDescription('Their Roblox username').setMinLength(3).setMaxLength(20))
				.addStringOption((o) => o.setName('user_id').setDescription('Their Discord user ID (works even if they have not joined yet)').setMinLength(15).setMaxLength(25))
				.toJSON(),
			new SlashCommandBuilder()
				.setName('blacklistremove')
				.setDescription('Remove a blacklist (fill in just one of the three)')
				.setDMPermission(false)
				.addStringOption((o) => o.setName('serverid').setDescription('A blacklisted Discord server id').setMinLength(15).setMaxLength(25))
				.addStringOption((o) => o.setName('username').setDescription('A blacklisted Roblox username').setMinLength(3).setMaxLength(20))
				.addStringOption((o) => o.setName('user_id').setDescription('A blacklisted Discord user ID').setMinLength(15).setMaxLength(25))
				.toJSON(),
			new SlashCommandBuilder()
				.setName('say')
				.setDescription('Send a message as the bot')
				.setDMPermission(false)
				.addStringOption((o) => o.setName('message').setDescription('What to say (at least 3 characters)').setMinLength(3).setMaxLength(1000).setRequired(true))
				.toJSON(),
		]);
		console.log('The /blacklistremove, /blacklistserver, /blacklistplayer, /kick, /warn, /ban, /case, /casehistory, /newcase, /testerhistory and /say commands are ready.');
	} catch (err) {
		console.error('COMMAND PROBLEM: could not add /case (' + err.message + '). Invite the bot again with the "applications.commands" scope ticked.');
	}
});
client.login(env.DISCORD_TOKEN).catch((err) => {
	console.error('LOGIN PROBLEM: ' + err.message + ' -- If it mentions "disallowed intents", switch on "Server Members Intent" in the Developer Portal (Bot tab). Otherwise reset DISCORD_TOKEN in the Developer Portal and paste it again.');
	process.exit(1);
});
