// FLR Discord bot: join/leave logs with Kick / Ban buttons.
// The game sends join/leave events here; this bot posts the embeds, handles the buttons and the "Reason" pop-up,
// then tells the game (Roblox Open Cloud) to kick / ban and posts the result to the staff log webhook.
// Needs Node 20.6+ and discord.js 14.  Run:  npm install   then   npm start

const http = require('node:http');
const {
	Client, GatewayIntentBits, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle,
	ModalBuilder, TextInputBuilder, TextInputStyle, MessageFlags,
} = require('discord.js');

const env = process.env;
// Pasted values sometimes keep stray spaces, line breaks or quote marks around them; clean them off
for (const k of ['DISCORD_TOKEN', 'GUILD_ID', 'JOIN_LOG_WEBHOOK_URL', 'STAFF_LOG_WEBHOOK_URL', 'BLOXLINK_API_KEY',
	'ROBLOX_API_KEY', 'UNIVERSE_ID', 'SHARED_SECRET', 'BANNER_URL', 'PORT']) {
	if (typeof env[k] === 'string') env[k] = env[k].replace(/[\r\n]/g, '').trim().replace(/^(["'])(.*)\1$/, '$2').trim();
}
process.on('unhandledRejection', (err) => console.error('ERROR (unhandled):', err && err.message ? err.message : err));
const REQUIRED =['DISCORD_TOKEN', 'GUILD_ID', 'JOIN_LOG_WEBHOOK_URL', 'STAFF_LOG_WEBHOOK_URL', 'ROBLOX_API_KEY', 'UNIVERSE_ID', 'SHARED_SECRET'];
const missing = REQUIRED.filter((k) => !env[k]);
if (missing.length) {
	console.error('Missing in .env: ' + missing.join(', '));
	process.exit(1);
}

// Role ids that may use each button
const KICK_ROLES = ['1570634583907508244', '1570634563984695489'];
const BAN_ROLES = ['1570634583907508244'];

const TOPIC = 'FLRModeration'; // must match the topic in the game's ModerationBridge script
const AUTHOR = 'FLR I Game Logs';
const GREEN = 0x2ecc71;
const RED = 0xe74c3c;
const YELLOW = 0xf1c40f;
const DIVIDER = '━━━━━━━━━━━━━━━━━━━━';

const client = new Client({ intents: [GatewayIntentBits.Guilds] });
let guild;
let logChannel;

// ---------- helpers ----------

const headshot = (userId) => `https://www.roblox.com/headshot-thumbnail/image?userId=${userId}&width=150&height=150&format=png`;
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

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

	const info = await discordInfo(userId);
	const lines = [
		`${username} Has just ${joined ? 'joined' : 'left'} the game. At <t:${time}:F>`,
		DIVIDER,
		`**Username:** ${username}`,
		`**User ID:** ${userId}`,
	];
	if (info) {
		if (info.inServer) lines.push(`**Discord Username:** ${info.username}`, `**Discord ID:** ${info.id}`);
		else lines.push('**In Discord:** No');
	}

	const embed = baseEmbed(joined ? 'FLR I Join Log' : 'FLR I Leave Log', joined ? GREEN : RED, userId)
		.setDescription(lines.join('\n'));
	const row = new ActionRowBuilder().addComponents(
		new ButtonBuilder().setCustomId(`kick|${userId}|${username}`).setLabel('Kick').setStyle(ButtonStyle.Primary),
		new ButtonBuilder().setCustomId(`ban|${userId}|${username}`).setLabel('Ban').setStyle(ButtonStyle.Danger),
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

// ---------- staff log webhook ----------

async function staffLog(action, userId, username, reason, staff) {
	const kicked = action === 'kick';
	const embed = baseEmbed(kicked ? 'FLR I Kick Log' : 'FLR I Ban Log', kicked ? YELLOW : RED, userId)
		.setDescription([
			`${username} was ${kicked ? 'kicked' : 'banned'} for ${reason} by ${staff}`,
			DIVIDER,
			`**Username:** ${username}`,
			`**User ID:** ${userId}`,
			`**Reason:** ${reason}`,
			`**Staff:** ${staff}`,
		].join('\n'));
	const r = await fetch(env.STAFF_LOG_WEBHOOK_URL, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ embeds: [embed.toJSON()] }),
	});
	if (!r.ok) console.warn('Staff log webhook failed:', r.status, await r.text());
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

// ---------- buttons and the Reason pop-up ----------

client.on('interactionCreate', async (i) => {
	try {
		if (i.isButton()) {
			const [action, userId, username] = i.customId.split('|');
			if (action !== 'kick' && action !== 'ban') return;
			if (!allowed(i.member, action)) {
				return i.reply({ content: `You don't have permission to use the ${cap(action)} button.`, flags: MessageFlags.Ephemeral });
			}
			const modal = new ModalBuilder()
				.setCustomId(`${action}m|${userId}|${username}`)
				.setTitle(`${cap(action)} ${username}`)
				.addComponents(new ActionRowBuilder().addComponents(
					new TextInputBuilder()
						.setCustomId('reason')
						.setLabel('Reason')
						.setStyle(TextInputStyle.Paragraph)
						.setRequired(true)
						.setMinLength(1)
						.setMaxLength(300),
				));
			return i.showModal(modal);
		}

		if (i.isModalSubmit()) {
			const [kind, userId, username] = i.customId.split('|');
			const action = kind === 'kickm' ? 'kick' : kind === 'banm' ? 'ban' : null;
			if (!action) return;
			if (!allowed(i.member, action)) {
				return i.reply({ content: `You don't have permission to ${action} players.`, flags: MessageFlags.Ephemeral });
			}
			const reason = i.fields.getTextInputValue('reason').trim();
			if (!reason) {
				return i.reply({ content: 'You must give a reason.', flags: MessageFlags.Ephemeral });
			}
			await i.deferReply({ flags: MessageFlags.Ephemeral });

			const staff = i.user.username;
			const payload = { action, userId: Number(userId), username, reason, staff };
			try {
				if (action === 'ban') {
					await robloxBan(userId, reason, staff);
					await publish(payload).catch((e) => console.warn('Could not tell the game to remove the player:', e.message));
					await staffLog('ban', userId, username, reason, staff);
					return i.editReply(`${username} has been banned.`);
				}
				const result = waitForResult(`kick:${userId}`, 10000);
				await publish(payload);
				const r = await result;
				if (!r || !r.success) {
					return i.editReply(`${username} isn't in the game right now, so nobody was kicked.`);
				}
				await staffLog('kick', userId, username, reason, staff);
				return i.editReply(`${username} has been kicked.`);
			} catch (err) {
				console.error(err);
				return i.editReply(`Something went wrong: ${err.message}`);
			}
		}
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
	} catch (err) {
		console.error(`STARTUP PROBLEM while ${step}: ${err.message}`);
	}
});
client.login(env.DISCORD_TOKEN).catch((err) => {
	console.error('LOGIN PROBLEM: Discord would not accept DISCORD_TOKEN. Reset the token in the Developer Portal and paste it again. (' + err.message + ')');
	process.exit(1);
});
