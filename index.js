console.log("Loading Configs...");
const {
    port,
    buildSlashCommandOnStartup,
    clientId,
    rpc,
    guildId,
    clear_console,
    handleRequestFromJoinedGuild,
    webAwakeLock,
    InternetUrl,
} = require('./library/config');
const { deployCommands } = require('./library/deploy-commands');
const { fetchBotGuildIds } = require('./library/discordHelpers');
console.log("Loading packages...");
const http = require('http');
const child_process = require('child_process');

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
    console.log("fetching...");
    const fetchedIds = await fetchBotGuildIds();
    const allGuildId = fetchedIds.filter((id) => !takenGuilds.includes(id));

    console.log("Fetched and login on:" + allGuildId);

    const newProcess = createProcess(allGuildId, childs.length);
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
var childsServerBaseUrl = [];

function createProcess(guilds, index) {
    if (childsServerBaseUrl[index] === undefined) {
        addChildProxy(index);
    }
    var workerProcess = child_process.fork('./library/login.js', [JSON.stringify(guilds), index]);
    //workerProcess.stdout.on('data', function(data) { console.log(index + ')stdout: ' + data); });
    //workerProcess.stderr.on('data', function(data) { console.log(index + ')stderr: ' + data); });    
    workerProcess.on("message", (data) => {
        //console.log(index + ")child Message:");
        //console.log(data);
        if (data.Port != undefined) {
            childsServerBaseUrl[index] = `http://127.0.0.1:${data.Port}`;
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

function createChildProxyHandler(index, upstreamPath, { logDisconnect = false } = {}) {
    return (req, res) => {
        if (req.method === 'HEAD') {
            res.status(200).end();
            return;
        }

        const targetUrl = `${childsServerBaseUrl[index]}${upstreamPath}`;
        const reqHeaders = {};
        if (req.headers['icy-metadata']) {
            reqHeaders['Icy-MetaData'] = req.headers['icy-metadata'];
        }
        let upstreamRes = null;
        let cleaned = false;

        const proxyReq = http.get(targetUrl, { headers: reqHeaders }, (proxyRes) => {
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
                'Cache-Control': 'no-cache',
                ...forwardHeaders,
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
                if (logDisconnect) {
                    console.log(`${index})web Client disconnected(complete) from parent`);
                }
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
            if (logDisconnect) {
                console.log(`${index})web Client disconnected(${reason}) from parent`);
            }
        };

        res.once('error', () => cleanup('error'));
        res.once('close', () => cleanup('close'));
    };
}

function addChildProxy(index) {
    const childPort = port + index + 1;
    childsServerBaseUrl[index] = `http://127.0.0.1:${childPort}`;

    const hlsPath = `/${index}.hls`;
    app.get(hlsPath, createChildProxyHandler(index, '/0.hls', { logDisconnect: true }));

    // Web Radio routes (pure-audio browser player + SSE metadata + cover)
    const radioPageHandler = createChildProxyHandler(index, '/radio');
    app.get(`/${index}`, (req, res, next) => {
        if (!req.path.endsWith('/')) {
            res.redirect(302, `${req.path}/`);
            return;
        }
        next();
    }, radioPageHandler);
    app.get(`/${index}/radio`, radioPageHandler);
    app.use(`/${index}/assets`, (req, res) => {
        createChildProxyHandler(index, `/assets${req.url}`)(req, res);
    });
    app.get(`/${index}/audio`, createChildProxyHandler(index, '/audio', { logDisconnect: true }));
    app.get(`/${index}/events`, createChildProxyHandler(index, '/events'));
    app.get(`/${index}/cover`, createChildProxyHandler(index, '/cover'));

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
    setInterval(console.clear, 3600000);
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