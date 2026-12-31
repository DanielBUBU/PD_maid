const { SlashCommandBuilder } = require('discord.js');
const { charify } = require('charify');
const fs = require('fs');

const zeroPad = (num, places) => String(num).padStart(places, '0');
const MAXFRAME = 6572;

async function playBadApple(args, drawElements, jumpedFrame, width, height) {
    if (isNaN(jumpedFrame) || isNaN(width) || isNaN(height) || jumpedFrame < 1) {
        return;
    }

    const msg = await args.reply('Testing');
    const temp = [];
    const step = parseInt(jumpedFrame, 10);

    try {
        for (let index = 1; index < MAXFRAME; index += step) {
            const frameNum = zeroPad(index, 4);
            const filePath = `./frames/BadApple${frameNum}.png`;
            const buffer = fs.readFileSync(filePath);
            const converted = await charify(buffer, {
                width,
                height,
                charset: drawElements,
            });
            temp.push(`${frameNum}Frame\n${converted}`);
        }

        for (let index = 1; index < temp.length; index += 1) {
            try {
                await msg.edit(temp[index]);
            } catch (error) {
                console.log('BadappleEditErr');
                break;
            }
        }
    } catch (error) {
        console.log(error);
    }
}

/**
 * Shared command factory for Bad Apple slash commands.
 * @param {string} name
 * @param {string} charset
 */
function createBadAppleCommand(name, charset) {
    return {
        data: new SlashCommandBuilder()
            .setName(name)
            .setDescription('Play Bad Apple')
            .addIntegerOption((sOp) =>
                sOp
                    .setName('jumpedframe')
                    .setDescription('jumpedFrame per Frame(6-12 recommanded)')
                    .setRequired(true)
                    .setMinValue(1)
            )
            .addIntegerOption((sOp) =>
                sOp
                    .setName('width')
                    .setDescription('Width(24 recommanded on smartphone)')
                    .setRequired(true)
                    .setMinValue(5)
            )
            .addIntegerOption((sOp) =>
                sOp
                    .setName('height')
                    .setDescription('Height(13 recommanded on smartphone)')
                    .setRequired(true)
                    .setMinValue(5)
            ),
        async execute(client, args, argsStr) {
            playBadApple(args, charset, argsStr[0], argsStr[1], argsStr[2]);
        },
    };
}

module.exports = {
    playBadApple,
    createBadAppleCommand,
};
