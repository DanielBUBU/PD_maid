const {
    SlashCommandBuilder,
    PermissionFlagsBits,
} = require('discord.js');
const { isAuthedUser } = require('../library/discordHelpers');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('talk')
        .setDescription('Delete all msg by user id')
        .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
        .addStringOption(sOp => {
            return sOp
                .setName("content")
                .setDescription("the content")
                .setRequired(false)
        })
        .addStringOption(sOp => {
            return sOp
                .setName("replymessageid")
                .setDescription("message id")
                .setRequired(false)
        })
        .addStringOption(sOp => {
            return sOp
                .setName("stickerid")
                .setDescription("sticker id")
                .setRequired(false)
        }),
    /**
     * 
     * @param {Client} client 
     * @param {import('discord.js').Interaction} args 
     * @param {*} argsStr 
     */
    async execute(client, args, argsStr) {
        var optContent = " ";
        var optSticker = client.guilds.cache
            .get(args.guildId).stickers.cache.filter((s) => {
                return s.name === argsStr?.[2]
            });
        if (!isAuthedUser(args) || !argsStr || !(argsStr[0] || optSticker.size)) {
            return;
        }
        if (argsStr[0]) {
            optContent = argsStr[0];
        }
        try {

            args.channel.send({
                content: optContent,
                reply: { messageReference: argsStr[1] },
                stickers: optSticker
            })
        } catch (error) {

        }
    },
};