console.log("Loading Configs...");
const path = require('path');
const port = Number(process.env.PORT) || 4000;
const {
    buildSlashCommandOnStartup = false,
    clientId = undefined,
    rpc = false,
    guildId = [
        []
    ],
    clear_console = true,
    handleRequestFromJoinedGuild = true,
    token,
    webAwakeLock = false,
    InternetUrl = "http://127.0.0.1:" + port
} = require(path.join(process.cwd(), './config.json'));
const {
    deployCommands
} = require('./library/deploy-commands');
console.log("Loading packages...");
const http = require('http');
const child_process = require('child_process');

const { Client, GatewayIntentBits, Partials } = require('discord.js');
const express = require('express');
const app = express();


if (webAwakeLock) {

    app.get('/', (req, res) => {
        res.send("Hi");
    })
}

//#region Login
var rpc_client;

var rpcRetryFlag = true;
var rpcRetryCount = 0;

async function rpc_login(params) {
    rpc_client = require("discord-rich-presence")(clientId);

    rpc_client.on('connected', () => {
        console.log('connected!');

        rpc_client.updatePresence({
            state: 'UOOOHHHH',
            details: 'sssseeeeeeeeeeggggsss',
            startTimestamp: new Date(),
            largeImageKey: '81755881_p0',
            smallImageKey: '84503787_p0',
            largeImageText: "Never gonna give you up",
            smallImageText: "cute+funny",
            partyId: 'snek_party_ID',
            partySize: 1,
            partyMax: 4,

            buttons: [{
                label: "Youtube",
                url: "https://www.youtube.com/@DanielBUBU"
            }, {
                label: "Github",
                url: "https://github.com/DanielBUBU/PD_maid"
            }]
            //matchSecret: 'https://github.com/DanielBUBU/PD_maid',
            //joinSecret: 'https://github.com/DanielBUBU/',
            //spectateSecret: 'https://github.com/',
        });
    });

    rpc_client.on("error", () => {
        if (rpcRetryFlag && rpcRetryCount < 3) {
            setTimeout(() => {
                rpc_login();
                rpcRetryCount++;
                console.log(rpcRetryCount + "rpc login failed");
            }, 10000)
        }
        setTimeout(() => {
            if (rpcRetryCount >= 3) {
                rpcRetryFlag = false;
                console.log("rpc retry exceed limit, stop trying")
            } else {
                rpcRetryCount = 0;
            }
        }, 60 * 60 * 1000);
    });

    process.on('unhandledRejection', console.error);
}

async function fetchAndLogin(takenGuilds) {

    var client = new Client({
        intents: [GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.GuildMessageReactions,
        GatewayIntentBits.GuildVoiceStates,
        GatewayIntentBits.MessageContent
        ],
        partials: [Partials.Channel],

        disableMentions: 'everyone',
    });
    await client.login(token);
    console.log("fetching...");
    var allGuildId = [];
    var allGuild = await client.guilds.fetch()
    allGuild.forEach(
        element => {
            if (!takenGuilds.includes(element.id)) {
                allGuildId.push(element.id)
            }
        }
    );
    try {
        client.destroy();
    } catch (error) {

    }


    console.log("Fetched and login on:" + allGuildId);

    var newProcess = createProcess(allGuildId, childs.length);
    childs.push(newProcess);
}

if (buildSlashCommandOnStartup) {
    try {
        deployCommands();
    } catch (error) {
        console.error(error);
    }
}
if (clientId && rpc) {
    console.log("Loading RPC...");
    rpc_login();
}
var usedGuildId = [];
var childs = [];
var childsServerUrl = [];

function createProcess(guilds, index) {
    if (childsServerUrl[index] === undefined) {
        addChildProxy(index);
    }
    var workerProcess = child_process.fork('./library/login.js', [JSON.stringify(guilds), index]);
    //workerProcess.stdout.on('data', function(data) { console.log(index + ')stdout: ' + data); });
    //workerProcess.stderr.on('data', function(data) { console.log(index + ')stderr: ' + data); });    
    workerProcess.on("message", (data) => {
        //console.log(index + ")child Message:");
        //console.log(data);
        if (data.Port != undefined) {
            childsServerUrl[index] = "http://127.0.0.1:" + data.Port + "/0.hls";
            console.log(index + ")child SetPort:" + data.Port);
        }
    });
    workerProcess.on('close', function (code) {
        console.log(index + ')Child killed,Code: ' + code);
        workerProcess.emit("error");
    }).on("error", () => {
        childs[index] = createProcess(guilds, index);
    });
    return workerProcess;
}

function timerWorkload() {
    console.clear();
    return;
}

function addChildProxy(index) {
    const childPort = port + index + 1;
    const childUrl = `http://127.0.0.1:${childPort}/0.hls`;
    childsServerUrl[index] = childUrl;

    const childMsgHandler = (req, res) => {
        if (req.method === 'HEAD') {
            res.status(200).end();
            return;
        }

        const targetUrl = childsServerUrl[index];
        let upstreamRes = null;
        let cleaned = false;

        const proxyReq = http.get(targetUrl, (proxyRes) => {
            upstreamRes = proxyRes;
            if (res.destroyed || res.writableEnded) {
                proxyRes.destroy();
                return;
            }
            const forwardHeaders = { ...proxyRes.headers };
            delete forwardHeaders['transfer-encoding'];
            delete forwardHeaders['connection'];
            delete forwardHeaders['keep-alive'];

            res.writeHead(proxyRes.statusCode || 200, {
                ...forwardHeaders,
                'Cache-Control': 'no-cache',
            });
            res.flushHeaders();
            proxyRes.pipe(res);

            proxyRes.once('error', (err) => {
                console.log(`${index})proxyResponseErr:${err.message}`);
                if (!res.writableEnded) {
                    res.end();
                }
            });
            proxyRes.once('end', () => {
                console.log(`${index})web Client disconnected(complete) from parent`);
                if (!res.writableEnded) {
                    res.end();
                }
            });
        });

        proxyReq.once('error', (err) => {
            if (cleaned) return;
            console.log(`proxyRequestErr:${err.message}`);
            if (!res.headersSent) {
                res.status(502).end('Stream unavailable');
            } else if (!res.writableEnded) {
                res.end();
            }
        });

        const cleanup = (reason) => {
            if (cleaned) return;
            cleaned = true;
            proxyReq.destroy();
            if (upstreamRes) {
                upstreamRes.destroy();
            }
            console.log(`${index})web Client disconnected(${reason}) from parent`);
        };

        res.once('error', () => cleanup('error'));
        res.once('close', () => cleanup('close'));
    };

    const hlsPath = `/${index}.hls`;
    app.get(hlsPath, childMsgHandler);

    const childM3uHandler = (req, res) => {
        res.set({ 'Content-Type': 'application/force-download', 'Content-disposition': 'attachment; filename=file.m3u' });
        res.end(
            "#EXTM3U\n\n" +
            "#EXTINF:PD_Maid" + index + " - InternetRadio\n" +
            InternetUrl + hlsPath
        );
    };
    const m3uPath = `/${index}.m3u`;
    app.get(m3uPath, childM3uHandler);
}

guildId.forEach((element, index) => {
    if (element.length != 0) {
        usedGuildId = usedGuildId.concat(element);
        console.log("Login guilds group" + element);
        var newProcess = createProcess(element, index);
        childs.push(newProcess);
    }
});
if (clear_console) {
    setInterval(() => {
        timerWorkload();
    }, 3600000);
}
if (handleRequestFromJoinedGuild) {
    fetchAndLogin(usedGuildId);
}
if (webAwakeLock) {
    app.listen(port, () => {
        console.log(`Example app listening on port ${port}`)
    }).on('connection', function (socket) {
        socket.setTimeout(3000 * 1000);
        // 30 second timeout. Change this as you see fit.
    });
}

console.log("Main executed");
//for guilds that are not on the lists
//#endregion Login

//#region ProcessEvents
//#endregion ProcessEvents