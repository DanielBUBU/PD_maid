const {
    Client
} = require('discord.js');
const { APS } = require('../library/config');
const { commands } = require('../library/importCommand');
const { discord_music } = require('../music_functions/music_func');


module.exports = {
    name: 'guildMemberAdd',
    isGlobalEvent: true,
    /**
     * 
     * @param {Client} client 
     * @param {discord_music} dmobj 
     * @param {commands} commands 
     * @param {import('discord.js').GuildMember} addedMember 
     * @returns 
     */
    async execute(client, dmobj, commands, addedMember) {


        console.log(`${addedMember.user.tag} joined`);
        if (APS && addedMember.user.bot) {
            try {
                await addedMember.kick("Don't get close to my master");
                console.log(`${addedMember.user.tag} kicked`);
            } catch (error) {
                console.log(error);
            }
        }



        return
    },
};