const { REST, Routes } = require('discord.js');
const { authed_user_id, token } = require('./config');

let cachedRestClient = null;

/**
 * Return a shared Discord REST v10 client authenticated with the configured bot token.
 * @returns {REST}
 */
function getRestClient() {
    if (!cachedRestClient) {
        cachedRestClient = new REST({ version: '10' }).setToken(token);
    }
    return cachedRestClient;
}

/**
 * Log in a Discord.js Client using the configured bot token.
 * @param {import('discord.js').Client} client
 */
function loginBotClient(client) {
    return client.login(token);
}

/**
 * Extract the acting User from either a Discord Interaction or Message.
 * @param {import('discord.js').Interaction|import('discord.js').Message} args
 */
function getActor(args) {
    return args?.user ?? args?.author ?? null;
}

/**
 * Check whether the acting user is listed in config.authed_user_id.
 * @param {import('discord.js').Interaction|import('discord.js').Message} args
 * @returns {boolean}
 */
function isAuthedUser(args) {
    const actor = getActor(args);
    return Boolean(actor && authed_user_id.includes(actor.id));
}

/**
 * Fetch all guild IDs the bot currently belongs to via Discord REST API.
 * @returns {Promise<string[]>}
 */
async function fetchBotGuildIds() {
    const guilds = await getRestClient().get(Routes.userGuilds());
    return Array.isArray(guilds) ? guilds.map((g) => g.id) : [];
}

module.exports = {
    getRestClient,
    loginBotClient,
    getActor,
    isAuthedUser,
    fetchBotGuildIds,
};
