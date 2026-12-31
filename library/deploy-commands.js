const fs = require('fs');
const path = require('path');
const { Routes } = require('discord.js');
const { clientId, guildId } = require('./config');
const { getRestClient, fetchBotGuildIds } = require('./discordHelpers');

const commands = [];

const commandFiles = fs.readdirSync('./commands').filter(file => file.endsWith('.js'));
for (const file of commandFiles) {
    commands.push(require(path.join(process.cwd(), `./commands/${file}`)).data.toJSON());
}
async function deployCommands() {
    console.log("Deploying commands...");
    const rest = getRestClient();
    const IDs = await fetchBotGuildIds();
    IDs.forEach(element => {

        console.log('Deploying command to guild:' + element)
        rest.put(Routes.applicationGuildCommands(clientId, element), { body: commands })
            .then(() => console.log('Successfully registered application commands to guild:' + element))
            .catch(console.error);

    })
}

module.exports = {
    deployCommands
};