const { DEFAULT_BOT_PRESENCE } = require('../library/config');

module.exports = {
    name: 'clientReady',
    once: true,
    async execute(client) {
        console.log(`Ready! Logged in as ${client.user.tag}`);
        client.user.accentColor = 8132669;
        client.user.setPresence(DEFAULT_BOT_PRESENCE);
    },
};