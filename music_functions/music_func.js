//#region packages

const YTDlpWrapType = require('yt-dlp-wrap-plus').default;
const os = require("os");

const express = require('express');
/**
 * @type {YTDlpWrapType}
 */
var ytDlpWrap;
switch (os.platform()) {
    case "win32":
        ytDlpWrap = new YTDlpWrapType("./yt-dlp.exe");
        break;

    case "linux":
    case "android":
    default:
        ytDlpWrap = new YTDlpWrapType("./yt-dlp");
        break;
}
const {
    StreamType,
    createAudioResource,
    NoSubscriberBehavior,
    AudioPlayerStatus,
    createAudioPlayer,
    joinVoiceChannel,
    VoiceConnectionStatus,
    entersState,
    AudioResource,
    PlayerSubscription,
    AudioPlayer,
    VoiceConnection,
    JoinConfig
} = require('@discordjs/voice');
var path = require('path');
const fs = require('fs');
const https = require('https');
const { Transform } = require('stream');
const cliProgress = require('cli-progress');
var Meta = require('html-metadata-parser');
const ytdl = require("@distube/ytdl-core");
const fluentffmpeg = require('fluent-ffmpeg');
const pathToFfmpeg = require('ffmpeg-ffprobe-static');
fluentffmpeg.setFfmpegPath(pathToFfmpeg.ffmpegPath);
fluentffmpeg.setFfprobePath(pathToFfmpeg.ffprobePath);

const {
    ModalBuilder,
    AttachmentBuilder,
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    TextInputBuilder,
    TextInputStyle,
    Message,
    Client,
    VoiceChannel,
} = require('discord.js');

//#endregion

const {
    YT_COOKIE,
    music_temp_dir,
    download_chunk_size,
    clear_console,
    YTCache,
    show_queue_len,
    defaultCoverImage,
    webAwakeLock,
    OPUSDownload,
    DEFAULT_BOT_PRESENCE,
} = require('../library/config');
const { isAuthedUser } = require('../library/discordHelpers');
const { createTrackCoverFile } = require('../library/coverHelper');

var initPlayer = createAudioPlayer({
    behaviors: {
        maxMissedFrames: Infinity,
        noSubscriber: NoSubscriberBehavior.Pause,
    },
});

const MAX_WEB_CLIENT_BUFFER_BYTES = 1024 * 1024;
const MPEGTS_PACKET_SIZE = 188;
const MPEGTS_PCR_WRAP_SECONDS = 8589934592 / 90000; // 2^33 / 90kHz (~26.5h)
const MPEGTS_MUX_DELAY_SECONDS = 1.4;
const MAX_MESSAGE_EMBEDS_CHARS = 5800;
const ALLOWED_AUDIO_EXTS = new Set(["mp3", "wav", "flac", "webm", "mp4", "mkv", "opus"]);
const LOOP_MODE_LABELS = ["None", "🔂Single", "🔁Multiple"];

/**
 * Scan 188-byte aligned MPEG-TS packets and return the highest PCR timestamp in seconds (-1 if none).
 * @param {Buffer} buf
 * @returns {number}
 */
function scanMaxMpegTsPcrSeconds(buf) {
    let maxPcr = -1;
    for (let i = 0; i + MPEGTS_PACKET_SIZE <= buf.length; i += MPEGTS_PACKET_SIZE) {
        if (buf[i] !== 0x47) continue;
        const afc = (buf[i + 3] >> 4) & 0x03;
        if (afc === 2 || afc === 3) {
            const afLen = buf[i + 4];
            if (afLen >= 7 && (buf[i + 5] & 0x10)) {
                const pcrBase =
                    (buf[i + 6] * 33554432) +
                    ((buf[i + 7] << 17) >>> 0) +
                    ((buf[i + 8] << 9) >>> 0) +
                    ((buf[i + 9] << 1) >>> 0) +
                    (buf[i + 10] >>> 7);
                const sec = pcrBase / 90000;
                if (sec > maxPcr) maxPcr = sec;
            }
        }
    }
    return maxPcr;
}

/**
 * Unified Track class encapsulating metadata and track-level operations.
 * Instantiate via `new Track(options)` or static factories (`Track.fromYtDlp`, `Track.fromLocal`, `Track.fromGDrive`).
 */
class Track {
    url = '';
    source = 'local'; // 'ytdlp' | 'gdrive' | 'local'
    title = '';
    displayId = null;
    duration = null;
    uploader = 'Unknown';
    thumbnail = null;
    isLive = false;
    hydrated = false;
    gdId = null;

    /**
     * @param {Partial<Track>} [options={}]
     */
    constructor(options = {}) {
        Object.assign(this, options);
        if (!this.title) {
            this.title = this.url;
        }
    }

    /**
     * Build a Track from full yt-dlp info JSON or a --flat-playlist entry.
     * @param {Object} raw
     * @param {string} [fallbackUrl='']
     * @param {boolean} [isFullInfo=true]
     * @returns {Track}
     */
    static fromYtDlp(raw, fallbackUrl = '', isFullInfo = true) {
        const url = isFullInfo
            ? (raw.original_url || raw.webpage_url || fallbackUrl)
            : (raw.url || raw.webpage_url || `https://www.youtube.com/watch?v=${raw.id}`);
        const isLive = Boolean(raw.is_live || raw.live_status === 'is_live');
        const thumbnail = raw.thumbnail
            || (Array.isArray(raw.thumbnails) && raw.thumbnails.length > 0
                ? raw.thumbnails[raw.thumbnails.length - 1].url
                : null);
        const duration = typeof raw.duration === 'number' && Number.isFinite(raw.duration)
            ? raw.duration
            : null;
        const displayId = raw.display_id || raw.id || null;
        const rawTitle = raw.fulltitle || raw.title || null;
        const hydrated = isFullInfo || Boolean(rawTitle && displayId && (isLive || duration !== null));

        return new Track({
            url,
            source: 'ytdlp',
            title: rawTitle || url,
            displayId,
            duration,
            uploader: raw.uploader || raw.channel || 'Unknown',
            thumbnail,
            isLive,
            hydrated,
        });
    }

    /**
     * Build a Track for a normalized local file path.
     * @param {string} normalizedPath
     * @returns {Track}
     */
    static fromLocal(normalizedPath) {
        return new Track({
            url: normalizedPath,
            source: 'local',
            title: normalizedPath.split('/').pop() || normalizedPath,
            uploader: 'Local',
        });
    }

    /**
     * Build a Track for a Google Drive file URL.
     * @param {string} gdUrl
     * @param {string} gdId
     * @param {Object|null} [metaResult=null]
     * @returns {Track}
     */
    static fromGDrive(gdUrl, gdId, metaResult = null) {
        const title = metaResult?.og?.title || metaResult?.meta?.title || gdUrl.split('/').pop() || gdId;
        const uploader = metaResult?.og?.site_name || 'Google Drive';
        return new Track({
            url: gdUrl,
            source: 'gdrive',
            gdId,
            title: String(title),
            displayId: gdId,
            uploader: String(uploader),
            hydrated: Boolean(metaResult),
        });
    }

    /**
     * Format track duration into M:SS, H:MM:SS, LIVE, or Unknown.
     * @returns {string}
     */
    getFormattedDuration() {
        if (this.isLive) {
            return 'LIVE';
        }
        if (typeof this.duration !== 'number' || !Number.isFinite(this.duration) || this.duration < 0) {
            return 'Unknown';
        }
        const total = Math.floor(this.duration);
        const hours = Math.floor(total / 3600);
        const minutes = Math.floor((total % 3600) / 60);
        const secs = total % 60;
        if (hours > 0) {
            return `${hours}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
        }
        return `${minutes}:${String(secs).padStart(2, '0')}`;
    }

    /**
     * Return valid http(s) URL, or null for local paths.
     * @returns {string|null}
     */
    getHttpUrl() {
        return this.url && this.url.startsWith('http') ? this.url : null;
    }

    /**
     * Check whether this track matches another Track/metadata object.
     * @param {Track|Object|null|undefined} other
     * @returns {boolean}
     */
    isSameTrack(other) {
        if (!other) return false;
        return this === other || (Boolean(this.url) && this.url === other.url);
    }

    /**
     * Build a filesystem-safe cache filename (without extension) for yt-dlp downloads.
     * @returns {string}
     */
    getSafeCacheName() {
        const base = `${this.title || this.url}[${this.displayId || 'unknown'}]`;
        return base.replace(/\:|\/|\\|\||\"|\*|\<|\>|\?/g, '');
    }

    /**
     * Update this Track in-place from fresh yt-dlp video info JSON.
     * @param {Object} info
     * @returns {Track}
     */
    updateFromYtDlp(info) {
        const fresh = Track.fromYtDlp(info, this.url, true);
        Object.assign(this, fresh);
        return this;
    }

    /**
     * Update this Track in-place from Google Drive metadata.
     * @param {Object|null} metaResult
     * @returns {Track}
     */
    updateFromGDriveMeta(metaResult) {
        if (!metaResult) return this;
        this.title = String(metaResult.og?.title || metaResult.meta?.title || this.title);
        this.uploader = String(metaResult.og?.site_name || this.uploader);
        this.hydrated = true;
        return this;
    }

    /**
     * Set duration (seconds) after ffprobe and mark hydrated.
     * @param {number} seconds
     * @returns {Track}
     */
    setDuration(seconds) {
        const parsed = Number(seconds);
        if (Number.isFinite(parsed) && parsed >= 0) {
            this.duration = parsed;
            this.hydrated = true;
        }
        return this;
    }

    /**
     * Build a Discord EmbedBuilder representing this Track.
     * @param {string} authorLabel
     * @param {Object} [options]
     * @param {string} [options.color='#7C183D']
     * @param {boolean} [options.inlineFields=false]
     * @param {boolean} [options.timestamp=true]
     * @param {string|null} [options.footerText=null]
     * @returns {EmbedBuilder}
     */
    toEmbed(authorLabel, { color = '#7C183D', inlineFields = false, timestamp = true, footerText = null } = {}) {
        const embed = new EmbedBuilder()
            .setColor(color)
            .setTitle(this.title || this.url)
            .setAuthor({ name: authorLabel })
            .addFields([
                { name: 'Uploader', value: this.uploader || 'Unknown', inline: inlineFields },
                { name: 'Time', value: this.getFormattedDuration(), inline: inlineFields },
            ]);

        const httpUrl = this.getHttpUrl();
        if (httpUrl) {
            embed.setURL(httpUrl);
        }
        if (this.thumbnail) {
            embed.setThumbnail(this.thumbnail);
        }
        if (footerText) {
            embed.setFooter({ text: footerText });
        }
        if (timestamp) {
            embed.setTimestamp();
        }
        return embed;
    }
}


class DiscordConnectionClass {

    /**
     * @type {VoiceConnection|undefined}
     */
    connection;

    /**
     * @type {PlayerSubscription|undefined}
     */
    subscribe;

    /**
     * @type {JoinConfig|undefined}
     */
    joinConfig;

    isDestroyed = false;

    constructor(args, player, last_at_vc_channel, last_interaction) {
        console.log('Connecting...');

        this.connection = joinVoiceChannel({
            channelId: last_at_vc_channel.id,
            guildId: last_interaction.guild.id,
            adapterCreator: last_interaction.guild.voiceAdapterCreator,
        }).on("error", (err) => {
            console.log("CON ERR" + err);
            try {
                this.connection.rejoin()
            } catch (error) {
                console.log("REJOIN ERR" + error);
                this.isDestroyed = true;
            }

        })

        ///#region tempFix
        //https://github.com/discordjs/discord.js/issues/9185#issuecomment-1453535500
        //https://github.com/discordjs/discord.js/issues/9185#issuecomment-1459083216
        const networkStateChangeHandler = (oldNetworkState, newNetworkState) => {
            const newUdp = Reflect.get(newNetworkState, 'udp');
            try {
                clearInterval(newUdp.keepAliveInterval);
            } catch (error) {

            }
        }
        this.connection.on('stateChange', (oldState, newState) => {
            try {
                Reflect.get(oldState, 'networking').off('stateChange', networkStateChangeHandler);
            } catch (error) {

            }
            try {
                Reflect.get(newState, 'networking').on('stateChange', networkStateChangeHandler);
            } catch (error) { }
        });
        ///#endregion

        this.subscribe = this.connection.subscribe(player);
        this.connection.on(VoiceConnectionStatus.Disconnected, async (oldState, newState) => {
            try {
                await Promise.race([
                    entersState(this.connection, VoiceConnectionStatus.Signalling, 10000),
                    entersState(this.connection, VoiceConnectionStatus.Connecting, 10000),
                ]);
                // Seems to be reconnecting to a new channel - ignore disconnect
            } catch (error) {
                // Seems to be a real disconnect which SHOULDN'T be recovered from
                console.log("connection error!!:" + error);
                try {
                    this.destroy();
                } catch (errordes) {
                    console.log("Connection Destroy ERR" + errordes);
                }
            }
        })
        this.joinConfig = this.connection.joinConfig;
    }

    destroy(args) {
        console.log(`Connection in <#${this.joinConfig.channelId}> self destruction in 1 second`);
        if (args) {
            try {
                args.channel.send(`Connection in <#${this.joinConfig.channelId}> self destruction in 1 second`);
            } catch (error) {

            }
        }
        if (this.connection) {
            try {
                console.log('Connection detected, leaving');
                this.subscribe.unsubscribe();
                this.subscribe = undefined;
                this.connection.destroy();
                this.connection = undefined;
            } catch (error) {
                console.log(`[Leak alert]Something went wrong when destorying connection: <#${error}> `);
            }
        }
        this.isDestroyed = true;
    }

    resub(player) {
        if (this.subscribe) {
            try {
                this.subscribe.unsubscribe();
                this.subscribe = undefined;
                this.subscribe = this.connection.subscribe(player);
            } catch (error) {

            }
        }
    }
}

class discord_music {
    //#region variables

    /**
     * @type {Client}
     */
    client;
    /**
     * @type {import('yt-dlp-wrap-plus').YTDlpReadable}
     */
    audio_streamLV;
    /**
     * @type {AbortController|undefined}
     */
    YTDLPAbortController;
    player = initPlayer;
    currentPlayerID = 0;

    /**
     * @type {DiscordConnectionClass[]}
     */
    discordConnections = [];

    control_panel = undefined;
    queue = [];
    isloop = 2;
    last_at_channel = null;
    /**
     * @type {VoiceChannel|null}
     */
    last_at_vc_channel = null;
    last_interaction = null;
    nowplaying = -1;
    handling_vc_err = false;
    PBD = 0;
    np_embed = undefined;
    processing_next_song = false;
    is_sending_panel = false;
    handling_chunk = false;
    cached_file = [];
    webListenerSuccessFlag = false;
    /**
     * @type {Set<import('http').ServerResponse>}
     */
    webClients = new Set();
    webStreamMaxPcrSec = 0;
    webStreamLastPacketMs = 0;
    port

    /**
     * @type {Express.Application}
     */
    expressApp = express();
    //#endregion

    //#region constructor & set functions

    /**
     * 
     * @param {Client} client 
     * @param {Number} processIndex 
     */
    constructor(client, processIndex) {
        if (webAwakeLock) {
            const basePort = Number(process.env.PORT) || 4000;
            this.port = basePort + processIndex + 1;

            this.expressApp.get('/0.hls', (req, res) => {
                if (req.method === 'HEAD') {
                    res.status(200).end();
                    return;
                }
                res.writeHead(200, {
                    'Cache-Control': 'no-cache',
                    'Connection': 'keep-alive',
                });
                res.flushHeaders();

                this.webClients.add(res);
                console.log(`${processIndex})web Client connected (active: ${this.webClients.size})`);

                let cleaned = false;
                const cleanup = (reason) => {
                    if (cleaned) return;
                    cleaned = true;
                    this.webClients.delete(res);
                    console.log(`${processIndex})web Client disconnected(${reason}) (active: ${this.webClients.size})`);
                };

                res.once('error', () => cleanup('error'));
                res.once('close', () => cleanup('close'));
            });
            while (!this.webListenerSuccessFlag && this.port <= 65535) {
                try {
                    this.expressApp.listen(this.port, () => {
                        this.port--;
                        console.log(`ChildProcess ${processIndex} listening on port ${this.port}`);
                        process.send({ Port: this.port });
                    }).on('connection', function (socket) {
                        socket.setTimeout(300 * 1000);
                        // 300 second(5mins) timeout. Change this as you see fit.
                    });
                    this.webListenerSuccessFlag = true;
                } catch (error) {
                    console.log(error);
                }
                this.port++;
            }
        }

        this.set_client(client);
        this.fetch_cache_files(music_temp_dir);
        this.init_player();
    }


    /**
     * 
     * @param {Client} client 
     */
    //update client info
    set_client(client) {
        this.client = client;
    }

    //update last interaction/message channel
    set_last_at_channel(channel) {
        this.last_at_channel = channel;
    }

    /**
     * Compute monotonic MPEG-TS -output_ts_offset so consecutive songs keep advancing PCR smoothly
     * for connected VLC clients without triggering pts_delay inflation or buffering stalls.
     * @returns {number}
     */
    getNextWebStreamTsOffset() {
        if (this.webClients.size === 0 || this.webStreamMaxPcrSec <= 0) {
            this.webStreamMaxPcrSec = 0;
            this.webStreamLastPacketMs = 0;
            return 0;
        }
        const idleSec = this.webStreamLastPacketMs > 0
            ? Math.max(0, (Date.now() - this.webStreamLastPacketMs) / 1000)
            : 0;
        const targetPcr = this.webStreamMaxPcrSec + Math.max(0.05, Math.min(idleSec, 60));
        if (targetPcr >= MPEGTS_PCR_WRAP_SECONDS - 3600) {
            this.webStreamMaxPcrSec = 0;
            this.webStreamLastPacketMs = 0;
            return 0;
        }
        return Number(Math.max(0, targetPcr - MPEGTS_MUX_DELAY_SECONDS).toFixed(3));
    }

    /**
     * Broadcast an audio chunk to all connected HTTP listeners safely.
     * @param {Buffer} chunk
     */
    broadcastWebAudio(chunk) {
        if (this.webClients.size === 0) {
            return;
        }
        for (const clientRes of this.webClients) {
            if (clientRes.writableEnded || clientRes.destroyed) {
                this.webClients.delete(clientRes);
                continue;
            }
            if (clientRes.writableLength > MAX_WEB_CLIENT_BUFFER_BYTES) {
                continue;
            }
            try {
                clientRes.write(chunk);
            } catch (error) {
                this.webClients.delete(clientRes);
            }
        }
    }

    //#endregion

    //#region Track helpers

    /**
     * Normalize a Track instance, plain object, or legacy string URL into a Track instance.
     * @param {Track|Object|string|null|undefined} trackOrUrl
     * @returns {Track|null}
     */
    normalizeTrack(trackOrUrl) {
        if (!trackOrUrl) {
            return null;
        }
        if (trackOrUrl instanceof Track) {
            return trackOrUrl;
        }
        if (typeof trackOrUrl === 'object' && trackOrUrl.url && trackOrUrl.source) {
            return new Track(trackOrUrl);
        }
        const urlStr = String(trackOrUrl);
        if (urlStr.startsWith("https://drive.google.com/file/d/")) {
            return Track.fromGDrive(urlStr, urlStr.split("/")[5], null);
        }
        if (urlStr.startsWith("http")) {
            return new Track({ url: urlStr, source: 'ytdlp', title: urlStr });
        }
        return Track.fromLocal(this.format_local_absolute_url(urlStr));
    }

    /**
     * Refresh yt-dlp metadata in-place on a Track instance.
     * Used for unhydrated tracks or live tracks (track.isLive === true).
     * @param {Track} track
     * @returns {Promise<boolean>}
     */
    async refreshYtDlpTrack(track) {
        const info = await this.is_YTdlp_url(track.url);
        if (!info || info._type === 'playlist') {
            return false;
        }
        track.updateFromYtDlp(info);
        return true;
    }

    /**
     * Probe duration via ffprobe once and save it onto the Track instance.
     * @param {Track} track
     * @param {string} probeTargetUrl
     */
    async probeTrackDuration(track, probeTargetUrl) {
        if (track.duration !== null && track.duration !== undefined) {
            return;
        }
        await new Promise((resolve) => {
            fluentffmpeg.ffprobe(probeTargetUrl, (err, probeData) => {
                if (!err && probeData?.format?.duration !== undefined) {
                    track.setDuration(probeData.format.duration);
                }
                resolve();
            });
        });
    }

    //#endregion

    //#region playlist maintain,connection

    //fetching queue and call functions to play song
    /**
     * 
     * @param {Boolean|undefined} [force=false] 
     * @param {Boolean|undefined|Object|String} [next_song_track=false] 
     */
    async next_song(force = false, next_song_track = false) {
        this.PBD = 0;
        this.processing_next_song = true;
        //this.delete_np_embed();
        let is_LIVE = false;
        let skipLiveRefresh = false;

        try {
            if (!next_song_track) {
                const currentTrack = this.queue[this.nowplaying];
                if (!force && currentTrack != undefined && currentTrack.source === 'ytdlp' && currentTrack.isLive) {
                    // Live tracks have TTL = 0: re-check live status right when idle/reconnecting
                    const alive = await this.refreshYtDlpTrack(currentTrack);
                    is_LIVE = alive && currentTrack.isLive;
                    skipLiveRefresh = true;
                }
                //It was playing something and it's still a live video
                if (this.nowplaying != -1 && is_LIVE && !force) {
                    next_song_track = this.queue[this.nowplaying];
                } else {
                    skipLiveRefresh = false;
                    switch (this.isloop) {
                        case 1:
                            if (this.nowplaying == -1 && this.queue.length > 0) {
                                this.nowplaying = 0;
                            }
                            //will be undefined if np=-1
                            next_song_track = this.queue[this.nowplaying];
                            break;
                        case 0:
                            next_song_track = this.popQueue();
                            break;
                        case 2:
                            if (this.queue.length > this.nowplaying + 1) {
                                this.nowplaying++;
                                next_song_track = this.queue[this.nowplaying];
                            } else {
                                this.nowplaying = 0;
                                next_song_track = this.queue[this.nowplaying];
                            }
                            break;
                        default:
                            next_song_track = false;
                            break;
                    }
                }
            }
            if (next_song_track) {
                if (clear_console) {
                    console.clear();
                }
                try {
                    await this.play_url(next_song_track, 0, undefined, false, skipLiveRefresh);
                } catch (error) {
                    console.error('next_song func error:', error.message);
                    this.next_song(true);
                }
            } else {
                console.log("can't get next song path:" + next_song_track);
                this.clearAll();
            }
        } catch (error) {
            console.log("NextSongError:" + error);
            this.next_song(true, this.popQueue());
        }

    }

    //make sure bot is connected,having player,and subscribed
    /**
     * 
     * @param {import('discord.js').Interaction|Message} args 
     * @returns {void}
     */
    async join_channel(args) {
        if (args) {
            this.last_interaction = args;
            if (args.member.voice.channel) {
                this.last_at_vc_channel = args.member.voice.channel;
            }
        }


        if (this.last_at_vc_channel) {
            this.discordConnections.forEach((e) => {
                //same guild and not same vc channel
                if (e.joinConfig.guildId == this.last_at_vc_channel.guildId &&
                    (e.joinConfig.channelId != this.last_at_vc_channel.id || e.isDestroyed)) {
                    e.destroy(args);
                }
            });
            this.discordConnections = this.discordConnections.filter((e) => !e.isDestroyed);
            if (!this.discordConnections.find((e) => { return (e.joinConfig.channelId == this.last_at_vc_channel.id) })) {
                this.discordConnections.push(new DiscordConnectionClass(args, this.player, this.last_at_vc_channel, this.last_interaction))
            }
        } else {
            try {
                this.last_at_channel.send('Plese join a voice channel first');
            } catch (error) {

            }
        }



        setTimeout(() => {
            if (this.nowplaying == -1 && this.queue.length >= 1) {
                this.next_song(true);
            }
        }, 1000)

        return;
    }

    //#endregion

    //#region reset,clear functions

    //kill sub and connection
    /**
     * 
     * @param {import('discord.js').Interaction|Message} args 
     * @returns {void}
     */
    connection_self_destruct(args) {
        this.discordConnections.forEach((e) => {
            if (e.joinConfig.guildId == args.guildId) {
                e.destroy(args);
            }
        });
        this.discordConnections = this.discordConnections.filter((e) => !e.isDestroyed);
        return;
    }

    //reset all stuff except loop mode,player,client,last at (vc) channels,queue,nowplaying
    //it will call connection_self_destruct
    /**
     * 
     * @param {Boolean} connectionSD 
     * @param {undefined|Function} callbackF 
     * @returns {void}
     */
    clear_status(connectionSD = false, callbackF) {
        console.log("Cleaning dirty stuff");
        //this.delete_np_embed();
        if (connectionSD) {
            while (this.discordConnections.length) {
                this.discordConnections.pop().destroy();
            }
        } else {
            for (let index = 0; index < this.discordConnections.length; index++) {
                const element = this.discordConnections[index];
                element.resub(this.player);
            }
        }
        if (callbackF) {
            callbackF();
        }
        return;
    }

    //reset queue and nowplaying
    /**
     * 
     */
    reset_music_parms() {
        this.queue = [];
        this.nowplaying = -1;
    }

    clearAll(args) {
        this.client.user.setPresence(DEFAULT_BOT_PRESENCE);
        try {
            this.player.stop();
        } catch (error) {

        }
        this.reset_music_parms();
        this.clear_status(true);
        this.send_control_panel(args);
    }

    //#endregion

    //#region discord GUI

    /**
     * 
     * @param {import('discord.js').Interaction} interaction 
     */
    async sendInpModal(interaction) {
        const ytInpModal = new ModalBuilder()
            .setCustomId('add_inp')
            .setTitle('Add song or list into queue!')

        // Create the text input components
        const ytUrlInput = new TextInputBuilder()
            .setCustomId('add_url_str')
            .setLabel('URL(Timeout if the playlist is too long)')
            // Short means only a single line of text
            .setStyle(TextInputStyle.Short)
            .setMinLength(0)
            .setMaxLength(100)
            .setPlaceholder('Write a text here')
            .setRequired(true)
        const firstActionRow = new ActionRowBuilder().addComponents(ytUrlInput);
        // Add inputs to the modal
        ytInpModal.addComponents(firstActionRow);
        try {
            await interaction.showModal(ytInpModal);
        } catch (error) {
            try {
                interaction.message.delete()
                    .catch(console.error);
            } catch (error) {

            }
        }
    }

    //send control panel
    /**
     * 
     * @param {import('discord.js').Interaction|Message} args 
     * @returns {void}
     */
    async send_control_panel(args) {

        if (this.is_sending_panel || this.handling_vc_err) {
            return;
        }
        this.is_sending_panel = true;
        this.deleteOldPanel(args);

        let row2 = new ActionRowBuilder();
        /*
                if (!connection) {
                    //this.last_at_channel.send({ content: 'No connection detected' });
                    row2.addComponents(
                        new ButtonBuilder()
                        .setCustomId('add')
                        .setLabel('Add')
                        .setStyle(ButtonStyle.Primary),
                        new ButtonBuilder()
                        .setCustomId('join')
                        .setLabel('Join')
                        .setStyle(ButtonStyle.Primary),
                        new ButtonBuilder()
                        .setCustomId('leave')
                        .setLabel('Leave')
                        .setStyle(ButtonStyle.Danger)
                        .setDisabled(true),
                        new ButtonBuilder()
                        .setCustomId('queue')
                        .setLabel('Queue')
                        .setStyle(ButtonStyle.Primary),
                    );

                } else {
                    console.log('connection detected');
        */
        row2.addComponents(
            new ButtonBuilder()
                .setCustomId('add')
                .setLabel('⏏📀Add')
                .setStyle(ButtonStyle.Primary),
            new ButtonBuilder()
                .setCustomId('join')
                .setLabel('📡Join')
                .setStyle(ButtonStyle.Primary)
            //                .setDisabled(true)
            ,
            new ButtonBuilder()
                .setCustomId('leave')
                .setLabel('⛔Leave')
                .setStyle(ButtonStyle.Danger),
            new ButtonBuilder()
                .setCustomId('queue')
                .setLabel('🗒Queue')
                .setStyle(ButtonStyle.Primary),

            new ButtonBuilder()
                .setCustomId('stop')
                .setLabel('⏹Stop')
                .setStyle(ButtonStyle.Danger),
        );

        //        }



        const panelCoverName = path.basename(defaultCoverImage);
        const file = new AttachmentBuilder(defaultCoverImage, { name: panelCoverName });


        const row1 = new ActionRowBuilder()
            .addComponents(
                new ButtonBuilder()
                    .setCustomId('loop')
                    .setLabel('🔁Loop')
                    .setStyle(ButtonStyle.Primary),
                new ButtonBuilder()
                    .setCustomId('pause')
                    .setLabel('⏸Pause')
                    .setStyle(ButtonStyle.Primary),
                new ButtonBuilder()
                    .setCustomId('resume')
                    .setLabel('▶Resume')
                    .setStyle(ButtonStyle.Primary),
                new ButtonBuilder()
                    .setCustomId('skip')
                    .setLabel('⏭Skip')
                    .setStyle(ButtonStyle.Primary),

                new ButtonBuilder()
                    .setCustomId('cache_list')
                    .setLabel('📂Cache list')
                    .setStyle(ButtonStyle.Primary),


            );
        const loop_mode_str = LOOP_MODE_LABELS[this.isloop] || "Unknown";


        var queue_str = "None";
        if (this.queue.length != 0) {
            queue_str = this.queue.length.toString();
        }

        const output_embed = new EmbedBuilder()
            .setColor('#7C183D')
            .setTitle('Music control panel')
            //.setURL('https://discord.js.org/')
            //.setAuthor('Some name', 'https://i.imgur.com/wSTFkRM.png', 'https://discord.js.org')
            .setDescription('Control music function here')
            .setThumbnail(`attachment://${panelCoverName}`)
            .addFields([
                { name: 'Loop mode', value: loop_mode_str },
                { name: 'Total queue', value: queue_str },
            ])
            //.setImage('attachment://disgust.png')
            .setTimestamp()
        //.setFooter('Some footer text here', 'https://i.imgur.com/wSTFkRM.png');

        try {
            this.send_info_embed(this.queue[this.nowplaying], "Nowplaying",
                () => {
                    return new Promise(async (resolve, reject) => {
                        try {
                            this.control_panel =
                                await this.last_at_channel.send(
                                    {
                                        embeds: [output_embed],
                                        files: [file], components: [row1, row2]
                                    }
                                );
                        } catch (error) {
                            console.log(error)
                            this.is_sending_panel = false;
                            resolve(error)
                        }
                        this.is_sending_panel = false;
                        resolve(false);
                    });
                });
        } catch (error) {
            console.log("SIE Sending Err");
        }
    }

    //send info using cached Track (or url fallback), has special input "Nowplaying"
    /**
     * 
     * @param {Object|String} trackOrUrl 
     * @param {String} embed_author_str 
     */
    async send_info_embed(trackOrUrl, embed_author_str, callbackF) {
        if (this.nowplaying == -1 || !trackOrUrl) {
            if (callbackF) {
                await callbackF();
            }
            return;
        }

        const track = this.normalizeTrack(trackOrUrl);
        if (!track) {
            if (callbackF) {
                await callbackF();
            }
            return;
        }

        try {
            if (track.source === 'ytdlp') {
                // UI refresh should never re-query live tracks; only hydrate missing non-live metadata once
                if (!track.hydrated && !track.isLive) {
                    await this.refreshYtDlpTrack(track);
                }
            } else if (track.source === 'gdrive') {
                if (!track.hydrated) {
                    const gdMeta = await this.fetchGdMeta(track.url);
                    if (gdMeta) {
                        track.updateFromGDriveMeta(gdMeta);
                    }
                }
                if (track.duration === null) {
                    const gdId = track.gdId || track.url.split("/")[5];
                    const sendURL = "https://drive.google.com/uc?export=open&confirm=yTib&id=" + gdId;
                    await this.probeTrackDuration(track, sendURL);
                }
            } else {
                // local track: probe duration once and cache
                if (track.duration === null) {
                    await this.probeTrackDuration(track, track.url);
                }
            }

            const output_embed = track.toEmbed(embed_author_str);

            if (embed_author_str === "Nowplaying") {
                const presenceUrl = track.getHttpUrl()
                    || "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
                this.client.user.setPresence({
                    activities: [{
                        name: track.title || track.url,
                        type: 1,
                        url: presenceUrl
                    }]
                });
            }

            if (callbackF) {
                await callbackF();
            }
            this.last_at_channel.send({ embeds: [output_embed] }).then(msg => {
                if (embed_author_str == "Nowplaying") {
                    this.delete_np_embed();
                    this.np_embed = msg;
                }
            }).catch(console.error);
        } catch (error) {
            console.error('send_info_embed func error:', error);
            if (callbackF) {
                await callbackF();
            }
        }

    }

    /**
     * 
     * @param {import('discord.js').Interaction|Message} args 
     * @returns {void}
     */
    async send_cache_list(args) {
        var out_str = "--------Local cache list--------\n";
        if (this.cached_file.length == 0) {
            this.last_at_channel.send({ content: 'No file cached' });
            return;
        } else {
            this.cached_file.forEach(element => {
                //max len 2000
                if (out_str.length + element.length >= 1750) {
                    try {
                        this.last_at_channel.send({ content: out_str });
                    } catch (error) {
                        console.log(error);
                    }
                    out_str = "";
                }
                out_str = out_str + element.split("/").pop() + "\n"
            });
        }
        out_str = out_str + "---------------------------------"
        try {
            this.last_at_channel.send({ content: out_str });
        } catch (error) {
            console.log(error);
        }
        this.send_control_panel(args);
    }

    //delete nowplaying info
    /**
     * 
     * @returns {void}
     */
    delete_np_embed() {
        if (this.np_embed) {
            try {
                this.np_embed.delete().then(() => { }).catch(() => { });
            } catch (error) {
                console.log("DelNPE ERR");
            }
            this.np_embed = null;
        }

        return;
    }

    /**
     * 
     * @param {import('discord.js').Interaction|Message} args 
     */
    deleteOldPanel(args) {
        var oldCPID = -1;
        if (this.control_panel) {
            try {
                //when stored panel is not the one clicked, delete the stored panel too
                //or it's request from program in order to refresh the panel
                oldCPID = this.control_panel.id;
                this.control_panel.delete().then(() => { }).catch(() => { });
                this.delete_np_embed();
            } catch (error) {
                console.log("DelOLDCP ERR" + error);
            }

            this.control_panel = undefined;
        }
        if (args) {
            this.set_last_at_channel(args.channel);
            try {
                //generated panel cliked, must delete it
                if (args.message.id != oldCPID) {
                    args.message.delete().then(() => { }).catch(() => { });
                }
            } catch (error) {
                console.log("DelCP ERR" + error);
            }
        }
    }

    //#endregion

    //#region all urls play funcs,adding things to queue

    /**
     * 
     * @param {import('discord.js').Interaction} interaction 
     */
    async fetch_url_to_queue(interaction) {
        if (interaction) {
            this.last_interaction = interaction;
        }

        var inp_url = interaction.fields.getTextInputValue('add_url_str').toString().trim();

        try {
            var GD_ID = inp_url.split("/")[5];
            var gdMeta = null;
            var ytDlp_data = null;

            if (inp_url.startsWith("https://drive.google.com/file/d/")) {
                gdMeta = await this.fetchGdMeta(inp_url);
            } else if (inp_url.startsWith("http")) {
                ytDlp_data = await this.is_YTdlp_url(inp_url);
            }

            //fetch video
            //yt-dlp works, determine playlist or not
            if (ytDlp_data) {
                if (ytDlp_data._type === 'playlist') {
                    const entries = Array.isArray(ytDlp_data.entries) ? ytDlp_data.entries.filter(Boolean) : [];
                    console.log(`✅ 成功辨識為播放清單，標題為: "${ytDlp_data.title}"，共有 ${entries.length} 部影片。`);
                    interaction.channel.send((entries.length) + ' songs adding to list' + `\`\`\`${inp_url}\`\`\``);
                    for (let index = 0; index < entries.length; index++) {
                        this.queue.push(Track.fromYtDlp(entries[index], '', false));
                    }
                } else if (ytDlp_data._type === 'video' || ytDlp_data.id) {
                    this.queue.push(Track.fromYtDlp(ytDlp_data, inp_url, true));
                    interaction.channel.send('1 song adding to list' + `\`\`\`${inp_url}\`\`\``);
                } else {
                    interaction.channel.send('Unknown ytdlp format:' + `\`\`\`${ytDlp_data._type}\`\`\``);
                }
            } else if (gdMeta) {
                const gdUrl = "https://drive.google.com/file/d/" + GD_ID;
                this.queue.push(Track.fromGDrive(gdUrl, GD_ID, gdMeta));
                interaction.channel.send('adding GD link to list' + `\`\`\`${gdUrl}\`\`\``);
            } else if ((await this.is_local_url_availabe(inp_url)) &&
                isAuthedUser(interaction)) {
                this.fetch_cache_files(this.format_local_absolute_url(inp_url), true);
                interaction.channel.send('adding local link to list');
            } else if (this.urlFilterByFileName(this.cached_file, inp_url).length != 0) {
                interaction.channel.send('adding local cache to list' + `\`\`\`${inp_url}\`\`\``);
                this.fetch_cache_files(this.urlFilterByFileName(this.cached_file, inp_url)[0], true);
            } else {
                interaction.channel.send('link not avaliable' + `\`\`\`${inp_url}\`\`\``);
                this.send_control_panel(interaction);
            }
            this.join_channel(interaction);
        } catch (error) {
            console.log("FUQ Err:" + error);
            interaction.channel.send('Something went wrong,bot might not joined channel before' +
                `\`\`\`${inp_url}\`\`\``);
        }

        //no new panel if it's playing
        if (this.player.state.status == AudioPlayerStatus.Playing) {
            this.send_control_panel(interaction);
        } else {
            this.deleteOldPanel(interaction);
        }
    }

    //play yt stuff,modified using fluent ffmpeg,might call join_channel function
    /**
     * 
     * @param {Object|String} trackOrUrl 
     * @param {Boolean|Number} begin_t 
     * @param {import('discord.js').Interaction|Message} args 
     * @param {Boolean} forceD 
     * @param {Boolean} [skipLiveRefresh=false]
     */
    async play_url(trackOrUrl, begin_t, args, forceD, skipLiveRefresh = false) {
        const track = this.normalizeTrack(trackOrUrl);
        if (!track) {
            this.next_song(true, this.popQueue());
            return;
        }

        //preprocessing
        try {
            this.player.stop(true);
            this.YTDLPAbortController.abort("STOP");
        } catch (error) {

        }
        if (this.audio_streamLV) {
            this.audio_streamLV = undefined;
        }
        console.log(track.url + " TS:" + Date.now() + "\nBT:" + begin_t + "\nForce:" + forceD);

        if ((!this.discordConnections.length)) {
            this.join_channel(args);
        }

        if (track.source === 'ytdlp') {
            // Hydrate if missing essential metadata, or re-check live tracks (TTL = 0) unless just refreshed by next_song
            if (!track.hydrated || (track.isLive && !skipLiveRefresh)) {
                const ok = await this.refreshYtDlpTrack(track);
                if (!ok) {
                    console.log("[Skipping]Can't refresh YT URL:" + track.url);
                    this.next_song(true, this.popQueue());
                    return;
                }
            }
            this.play_YT_url(track, begin_t, forceD);
        } else if (track.source === 'gdrive') {
            this.play_GD_url(track, begin_t, forceD);
        } else {
            this.play_local_url(track.url, begin_t);
        }

        if ((!this.discordConnections.length)) {
            this.join_channel(args);
        }
    }

    //#region web urls
    async play_YT_url(track, begin_t, force_download, fileDead) {

        try {
            var isLIVE = Boolean(track.isLive ?? track.is_live);
            var duration = track.duration;
            var videoTitle = track.title || track.fulltitle || track.url;
            var displayId = track.displayId || track.display_id || track.id || "unknown";
            var url = track.url || track.original_url;

            if (isLIVE) {
                console.log("YT Live video");
                //YTDLP are more stable for live videos

                this.audio_streamLV = this.createYTDLPStream(url);

                this.playAudioResauce(await this.wrapStreamToResauce(this.audio_streamLV, false));
            } else {

                if (begin_t && duration && duration <= Math.ceil(begin_t / 1000)) {
                    this.next_song(true);
                } else {
                    if (YTCache) {
                        var file_name = track instanceof Track
                            ? track.getSafeCacheName()
                            : (videoTitle + "[" + displayId + "]").replace(/\:|\/|\\|\||\"|\*|\<|\>|\?/g, "");
                        var YTTempUrl = this.format_local_absolute_url(path.join(music_temp_dir, "YTTemp/"))
                        var file_url = this.format_local_absolute_url(path.join(YTTempUrl, file_name + ".webm"));
                        if (OPUSDownload) {
                            file_url = this.format_local_absolute_url(path.join(YTTempUrl, file_name + ".opus"));
                        }
                        var fileUrlWithoutFormat = this.format_local_absolute_url(path.join(YTTempUrl, file_name));

                        this.fileUrlCreateIfNotExist(YTTempUrl);
                        if (fileDead || !this.is_local_url_availabe(file_url)) {
                            console.log("Downloading:" + file_name)
                            try {
                                this.last_at_channel.send("Downloading YT video:" + videoTitle);
                            } catch (error) {

                            }

                            const bar1 = new cliProgress.SingleBar({
                                format: ('|{bar}|{percentage}% | ETA: {eta}s | {value}/{total}')
                            }, cliProgress.Presets.shades_grey);
                            bar1.start(100, 0);

                            const baseYtDlpOptions = [
                                url,
                                '--js-runtimes',
                                'node',
                                '--cookies',
                                './cookies.txt',
                                '-f',
                                'bestaudio[acodec=opus]/bestaudio[ext=aac]/bestaudio/best',
                            ];
                            const ytdlpOptions = OPUSDownload
                                ? [...baseYtDlpOptions, '--recode-video', 'opus', '--embed-thumbnail', '-o', fileUrlWithoutFormat]
                                : [...baseYtDlpOptions, '--recode-video', 'webm', '-o', file_url];
                            var ytDlpEventEmitter = ytDlpWrap
                                .exec(ytdlpOptions)
                                .on('progress', (progress) => {
                                    bar1.update(progress.percent);
                                    bar1.updateETA(progress.eta)
                                })
                                .on('ytDlpEvent', (eventType, eventData) => {
                                })
                                .on('error', (error) => {
                                    bar1.stop();
                                    console.log("Can't download YT Video:" + error);
                                    this.next_song(true);
                                }).on('close', async () => {
                                    bar1.stop();
                                    try {
                                        await this.play_local_stream(file_url, begin_t);
                                        if (!this.cached_file.includes(file_url)) {
                                            this.cached_file.push(file_url);
                                        }
                                    } catch (error) {
                                        console.log(error)
                                        //don't need it because player will handle it
                                    }
                                });

                        } else {
                            try {
                                await this.play_local_stream(file_url, begin_t);
                            } catch (error) {
                                this.play_YT_url(track, begin_t, true, true);
                            }
                        }

                    } else {
                        var audio_stream = ytdl(url, {
                            filter: "audioonly",
                            highWaterMark: 16384,
                            dlChunkSize: 65536,
                            quality: 'highestaudio',
                            requestOptions: {
                                headers: {
                                    cookie: YT_COOKIE,
                                },
                            },
                        });
                        this.playAudioResauce(await this.wrapStreamToResauce(audio_stream, begin_t));
                    }
                }
            }
        } catch (error) {
            console.log("[Skipping]Can't play YT URL")
            console.log(error);
            this.next_song(true, this.popQueue());
        }
    }

    async play_GD_url(trackOrUrl, begin_t, force_download) {
        const track = this.normalizeTrack(trackOrUrl);
        const url = track.url;
        var GD_ID = track.gdId || url.split("/")[5];
        if (!track.hydrated) {
            const gdMeta = await this.fetchGdMeta(url);
            if (gdMeta) {
                track.updateFromGDriveMeta(gdMeta);
            }
        }
        var file_name = track.title.toString().replace(/\:|\/|\\|\||\"|\*|\<|\>|\?/g, "");
        var file_url = this.format_local_absolute_url(path.join(music_temp_dir, file_name));
        this.fileUrlCreateIfNotExist(music_temp_dir);
        var search_cache = this.urlFilterByFileName(this.cached_file, file_name);
        //if file is not in cache or there's need to redownload
        if (search_cache.length == 0 || force_download) {
            const page_req = https.get(("https://drive.google.com/uc?export=open&confirm=yTib&id=" + GD_ID).toString(), (page_response) => {
                const f_req = https.get(page_response.headers.location, (response) => {
                    var total_bytes = parseInt(response.headers['content-length']);
                    const bar1 = new cliProgress.SingleBar({
                        format: ('|{bar}|{percentage}% | ETA: {eta}s | {value} KB/{total} KB')
                    }, cliProgress.Presets.shades_grey);
                    console.clear();
                    console.log('Downloading [' + file_name + ']');
                    bar1.start((total_bytes / 1024).toFixed(2), 0);
                    var received_bytes = 0;
                    // 'readable' may be triggered multiple times as data is buffered in
                    var download_f = fs.createWriteStream(file_url)
                    response.on('readable', () => {
                        let chunk;
                        // Use a loop to make sure we read all currently available data
                        if (!this.handling_chunk) {
                            this.handling_chunk = true;
                            while (null !== (chunk = response.read(download_chunk_size))) {
                                download_f.write(chunk);
                                //  console.log(`Read ${chunk.length} bytes of data...`);
                                received_bytes = received_bytes + chunk.length;
                                bar1.update(received_bytes / 1024);
                            }
                            this.handling_chunk = false;
                        }
                    });
                    response.on("error", () => {
                        bar1.stop();
                        console.log("[Skipping]can't download the song")
                        this.next_song(true, this.popQueue());
                    });
                    // 'end' will be triggered once when there is no more data available
                    response.on("end", async () => {
                        bar1.stop();
                        console.log('Reached end of stream.');
                        this.cached_file.push(file_url);
                        try {
                            await this.play_local_stream(file_url, begin_t);
                        } catch (error) {
                            console.log("[Skipping]playing local stream err", error)
                            this.next_song(true, this.popQueue());
                        }
                    });


                });
            });
        } else {
            console.log("Cache searched when trying to play GD url" + search_cache);
            try {
                await this.play_local_stream_array(search_cache);
            } catch (error) {
                this.play_GD_url(track, begin_t, true);
            }
        }
    }

    //#endregion

    //#region local url and stream

    async play_local_url(url, begin_t) {
        try {
            await this.play_local_stream(url, begin_t);
        } catch (error) {
            console.log("[Skipping]Can't play local url")
            console.log(error);
            this.next_song(true, this.popQueue());
        }
    }

    //It will try to play the file(s) in the array until success
    async play_local_stream_array(file_array) {
        if (file_array.length == 0) {
            throw "PLSA_ERR";
        } else {
            var target = file_array.pop();
            try {
                await this.play_local_stream(target);
            } catch (error) {
                //when the file url got error

                //remove from cache list
                this.cached_file = this.remove_item_in_array(this.cached_file, target);

                //try to delete the file
                try {
                    fs.unlinkSync(target);
                } catch (error) {
                    console.log("Error when delete:", target, error);
                }
                //try to fetch remain urls
                try {
                    await this.play_local_stream_array(file_array);
                } catch (error) {
                    throw error;
                }
            }
        }
    }

    async play_local_stream(res, begin_t) {
        console.log("tring to play local url:", res);
        try {
            if (!this.is_local_url_availabe(res)) {
                throw "File is dead";
            }
            this.playAudioResauce(await this.wrapStreamToResauce(fs.createReadStream(res), begin_t, res));
        } catch (error) {
            throw error;
        }
    }

    playAudioResauce(audioResauce) {
        console.log("Inserting sauce disk");
        try {
            this.player.play(audioResauce);
            this.processing_next_song = false;
        } catch (error) {
            console.log("PSP_ERR" + error);
        }
        return;
    }

    //#endregion local url and stream

    //#endregion all urls,adding things to queue

    //#region Initializers

    //(re)create audio player
    /**
     * 
     * @returns {void}
     */
    init_player() {

        initPlayer.on('error', (error) => {
            if (this.handling_vc_err) {
                console.log("[Skipping]Can't play URL:" + (this.queue[this.nowplaying]?.url ?? this.queue[this.nowplaying]))
                console.log(error);
                this.handling_vc_err = false;
                this.next_song(true, this.popQueue());
            } else {
                console.log("AP_err" + error);
                this.playingErrorHandling(error.resource, error);
            }
        }).on(AudioPlayerStatus.Idle, () => {
            if (initPlayer.state.status === AudioPlayerStatus.Idle && !this.handling_vc_err && !this.processing_next_song) {
                this.next_song();
            } else {
                console.log('Player already playing',
                    this.handling_vc_err, this.processing_next_song);
            }

        }).on(AudioPlayerStatus.Playing, (APSta) => {
            this.handling_vc_err = false;
            this.processing_next_song = false;
            this.send_control_panel();
        }).on("stateChange", (oldState, newState) => {
            console.log("Player " + newState.status);
        });
        console.log("Player inited");
        this.player = initPlayer;
        return;
    }

    createYTDLPStream(url) {
        try {
            this.player.stop(true);
            this.YTDLPAbortController.abort("STOP");
        } catch (error) {

        }
        const controller = new AbortController();
        this.YTDLPAbortController = controller;
        return ytDlpWrap.execStream(
            [
                '--js-runtimes',
                'node',
                '--no-live-from-start',
                '--cookies',
                './cookies.txt',
                '-f',
                'bestaudio[acodec=opus]/bestaudio[ext=aac]/bestaudio/best',
                url
            ], {},
            controller.signal
        ).on("error", (e) => {
            if (controller.signal.aborted) {
                return;
            }
            console.log("YTDLPLiveErr");
        });
    }


    //#endregion

    //#region is functions

    /**
     * 
     * @param {String} url 
     * @returns {Promise<Object|Boolean>}
     */
    async is_YTdlp_url(url) {
        if (!url || typeof url !== 'string' || !url.startsWith("http")) {
            return false;
        }
        try {
            var data = await ytDlpWrap.execPromise([
                '--flat-playlist',
                '-J',
                '--js-runtimes',
                'node',
                '--cookies',
                './cookies.txt',
                '--simulate',
                '--',
                url
            ]);
            // 將回傳的字串解析為 JSON 物件
            return JSON.parse(data);
        } catch (error) {
            console.log("Something is wrong when getting YTDLP info:" + error);
            return false;
        }
    }

    /**
     * Fetch Google Drive page metadata once and validate audio file extension.
     * @param {String} url
     * @returns {Promise<Object|null>}
     */
    async fetchGdMeta(url = "") {
        if (!url || !url.startsWith("https://drive.google.com/file/d/")) {
            return null;
        }
        try {
            const result = await Meta.parser(url);
            const file = result?.og?.title || "";
            if (file && this.is_file_type_avaliable(file)) {
                return result;
            }
        } catch (error) {
            console.log("GD Meta parse error:" + error);
        }
        return null;
    }

    /**
     * 
     * @param {String} str 
     * @returns {Boolean}
     */
    is_file_type_avaliable(str) {
        const ext = str?.split(".").pop()?.toLowerCase();
        return Boolean(ext && ALLOWED_AUDIO_EXTS.has(ext));
    }

    /**
     * 
     * @param {String} url 
     * @returns {Boolean}
     */
    is_local_url_availabe(url) {
        try {
            fs.statSync(url);
            return true;
        } catch (error) {
            console.log("Local URL not avaliable:" + url);
        }
        return false;
    }

    //#endregion

    //#region fetching cache,queue

    /**
     * 
     * @param {String} dir 
     * @param {Boolean} is_add_to_pl 
     */
    fetch_cache_files(dir, is_add_to_pl = false) {
        fs.readdir(dir, (err, files) => {
            if (!err) {
                // Print folder name
                //  console.log("\n[" + dir + "]");
                files.forEach((file) => {
                    // Print file name
                    //console.log(file);
                    var file_full_path = path.join(dir, file);
                    ((file_full_path) => {
                        // Get file stat
                        fs.stat(file_full_path, (err, stats) => {
                            if (!err) {
                                if (stats.isDirectory()) {
                                    this.fetch_cache_files(file_full_path, is_add_to_pl);
                                } else {
                                    //is file
                                    this.cache_queue_io(file_full_path, is_add_to_pl);
                                }

                            }
                        });
                    })(file_full_path);



                });
            } else {
                //dir might be the file
                this.cache_queue_io(dir, is_add_to_pl);
            }
        });
    }

    //input url to fetch file into cache or queue
    /**
     * 
     * @param {String} file_full_path 
     * @param {Boolean} is_add_to_pl 
     */
    cache_queue_io(file_full_path, is_add_to_pl = false) {
        file_full_path = this.format_local_absolute_url(file_full_path);
        fs.stat(file_full_path, (err, stats) => {
            if (!err && stats.isFile() && this.is_file_type_avaliable(file_full_path)) {
                //if file not in cache and absolute url not in the list
                if (this.urlFilterByFileName(this.cached_file, file_full_path).length == 0 &&
                    !this.cached_file.includes(file_full_path)) {
                    //console.log("file fetched:", file_full_path);
                    this.cached_file.push(this.format_local_absolute_url(file_full_path));
                }
                if (is_add_to_pl) {
                    this.queue.push(Track.fromLocal(file_full_path));
                }

            }


        });
    }

    /**
     * 
     * @returns {Boolean|String}
     */

    popQueue() {
        //np will be the first song
        for (let index = 0; index < this.nowplaying; index++) {
            this.queue.push(this.queue.shift());
        }
        if (this.nowplaying != -1) {
            this.queue.shift();
        }
        if (this.queue.length) {
            this.nowplaying = 0;
            return this.queue[this.nowplaying];
        } else {
            this.nowplaying = -1;
            console.log("queue empty")
        }
        return false;
    }

    //#endregion fetching cache,queue

    //#region array functions

    /**
     * 
     * @param {Array<String>} array 
     * @param {String} toRemove 
     * @returns {Array<String>}
     */
    remove_item_in_array(array = [], toRemove) {

        array = array.filter(function (item) {
            return item !== toRemove;
        });

        return array;
    }

    /**
     * 
     * @param {Array<String>} array 
     * @param {String} target_str 
     * @returns {Array<String>}
     */
    urlFilterByFileName(array, target_str) {
        array = array.filter(function (item) {
            if (item.split("/").pop() == target_str) {
                return true;
            }
        });
        return array;
    }

    //#endregion

    //#region format things

    /**
     * 
     * @param {String} url 
     * @returns {String}
     */
    format_local_absolute_url(url) {
        return path.resolve(url).replace(/\\/g, '/').replace(/^[A-Z]:/, (m) => m.toLowerCase());
    }

    /**
     * 
     * @param {String} dir 
     */

    fileUrlCreateIfNotExist(dir) {
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
        }
    }

    //#endregion format things

    //#region objAndCommandWarpers
    /**
     * Wrap an audio/video stream into MPEG-TS:
     * - Live streams & video files preserve their native video track for VLC.
     * - Audio-only tracks loop their cover at low 2fps (-shortest) so PCR stays continuous on PID 0x100.
     * - Uses a Transform tap to preserve Node.js backpressure, 188-byte TS alignment, and monotonic PCR tracking.
     * @param {import('stream').Readable} stream
     * @param {Number|Boolean} [BT=false]
     * @param {String|null} [localFilePath=null]
     * @returns {Promise<AudioResource>}
     */
    async wrapStreamToResauce(stream, BT = false, localFilePath = null) {
        let coverFile = null;
        try {
            const currentTrack = this.normalizeTrack(this.queue[this.nowplaying]);
            const liveAbortSignal = currentTrack?.isLive ? this.YTDLPAbortController?.signal : null;
            const hasNativeVideo = Boolean(
                currentTrack?.isLive || /\.(mp4|mkv)$/i.test(localFilePath || currentTrack?.url || '')
            );

            if (webAwakeLock && !hasNativeVideo) {
                coverFile = await createTrackCoverFile(currentTrack, localFilePath, defaultCoverImage);
            }

            var streamOpt;
            var ffmpeg_audio_stream_C = fluentffmpeg(stream);
            var audio_resauce;
            //begin time
            if (BT) {
                console.log("Set BT:" + Math.ceil(BT / 1000));
                ffmpeg_audio_stream_C.seekInput(Math.ceil(BT / 1000));
            }

            const highQualityAudioOpts = ['-c:a', 'libopus', '-b:a', '510k', '-vbr', 'on'];
            const tsOffsetSec = webAwakeLock ? this.getNextWebStreamTsOffset() : 0;
            const mpegtsStreamOpts = [
                '-output_ts_offset', String(tsOffsetSec),
                '-mpegts_flags', '+initial_discontinuity+resend_headers',
                '-pat_period', '0.2',
            ];

            if (webAwakeLock && hasNativeVideo) {
                // Preserve live video / native video track for VLC (Video=0x100, Audio=0x101)
                ffmpeg_audio_stream_C
                    .outputOptions([
                        '-map', '0:v?',
                        '-map', '0:a',
                        '-streamid', '0:256',
                        '-streamid', '1:257',
                        '-c:v', 'libx264',
                        '-preset', 'ultrafast',
                        '-tune', 'zerolatency',
                        '-pix_fmt', 'yuv420p',
                        ...highQualityAudioOpts,
                        ...mpegtsStreamOpts,
                    ])
                    .audioChannels(2)
                    .audioFrequency(48000)
                    .toFormat('mpegts');
            } else if (webAwakeLock && coverFile) {
                // Loop static cover at low 2fps (-shortest) so PCR on PID 0x100 keeps advancing for VLC
                // (prevents VLC stalling at Buffering 0% on live->audio switch and lets mid-song clients see the cover)
                ffmpeg_audio_stream_C
                    .input(coverFile.coverPath)
                    .inputOptions(['-loop', '1', '-framerate', '2'])
                    .outputOptions([
                        '-shortest',
                        '-map', '1:v',
                        '-map', '0:a',
                        '-streamid', '0:256',
                        '-streamid', '1:257',
                        '-c:v', 'libx264',
                        '-preset', 'ultrafast',
                        '-tune', 'zerolatency',
                        '-crf', '28',
                        '-g', '4',
                        '-x264-params', 'rc-lookahead=0:bframes=0:aud=1',
                        '-pix_fmt', 'yuv420p',
                        '-vf', 'scale=640:360:force_original_aspect_ratio=decrease,pad=640:360:(ow-iw)/2:(oh-ih)/2',
                        ...highQualityAudioOpts,
                        ...mpegtsStreamOpts,
                    ])
                    .audioChannels(2)
                    .audioFrequency(48000)
                    .toFormat('mpegts');
            } else {
                // Audio-only fallback still locks Audio PID to 0x101 so it never collides with Video PID 0x100
                ffmpeg_audio_stream_C
                    .outputOptions([
                        '-map', '0:a',
                        '-streamid', '0:257',
                        ...highQualityAudioOpts,
                        ...mpegtsStreamOpts,
                    ])
                    .audioChannels(2)
                    .audioFrequency(48000)
                    .toFormat('mpegts');
            }

            ffmpeg_audio_stream_C.on("end", () => {
                coverFile?.cleanup();
            });
            ffmpeg_audio_stream_C.on("error", (error) => {
                coverFile?.cleanup();
                if (liveAbortSignal?.aborted) {
                    return;
                }
                this.handling_vc_err = true;
                console.log("ffmpegErr" + error);
                if (error.outputStreamError) {
                    if (error.outputStreamError.code == "ERR_STREAM_PREMATURE_CLOSE") {
                        this.clear_status(false, () => {
                            try {
                                //stream.destroy();
                            } catch (error) {
                                console.log(error);
                            }
                            this.playingErrorHandling(audio_resauce, error)
                        })
                        return;
                    }
                }
                this.playingErrorHandling(audio_resauce, error);
            });
            streamOpt = ffmpeg_audio_stream_C.pipe();
            streamOpt.once("close", () => {
                coverFile?.cleanup();
            });

            // Use a Transform tap instead of streamOpt.on('data') so backpressure flows smoothly,
            // while keeping broadcast chunks 188-byte MPEG-TS aligned and tracking PCR for seamless switches.
            let resourceStream = streamOpt;
            if (webAwakeLock) {
                let tsRemainder = Buffer.alloc(0);
                const tapStream = new Transform({
                    transform: (chunk, encoding, callback) => {
                        const data = tsRemainder.length > 0 ? Buffer.concat([tsRemainder, chunk]) : chunk;
                        let offset = 0;
                        while (offset < data.length && data[offset] !== 0x47) {
                            offset++;
                        }
                        const usable = Math.floor((data.length - offset) / MPEGTS_PACKET_SIZE) * MPEGTS_PACKET_SIZE;
                        if (usable > 0) {
                            const aligned = data.subarray(offset, offset + usable);
                            const maxPcr = scanMaxMpegTsPcrSeconds(aligned);
                            if (maxPcr >= 0) {
                                this.webStreamLastPacketMs = Date.now();
                                if (maxPcr > this.webStreamMaxPcrSec) {
                                    this.webStreamMaxPcrSec = maxPcr;
                                }
                            }
                            this.broadcastWebAudio(aligned);
                            tsRemainder = data.subarray(offset + usable);
                        } else {
                            tsRemainder = data.subarray(offset);
                        }
                        callback(null, chunk);
                    },
                });
                streamOpt.pipe(tapStream);
                streamOpt.on("end", () => {
                    console.log("streamEnd");
                });
                resourceStream = tapStream;
            }
            audio_resauce = createAudioResource(
                resourceStream, { inputType: StreamType.Arbitrary, silencePaddingFrames: 10 }
            );

            audio_resauce.metadata = this.queue[this.nowplaying];
            //return audio_resauce for player
            return new Proxy(audio_resauce, {
                set: (target, key, value) => {
                    //console.log(`${key} set to ${value}`);
                    target[key] = value;
                    if (key == "playbackDuration" && process.send) {
                        process.send(value);
                    }
                    return true;
                }
            });
        } catch (error) {
            coverFile?.cleanup();
            console.log("ERRwhenwarp");
            console.log(error)
            throw error;
        }
    }

    async pauseHandler(args) {
        if (this.player.pause()) {
            args.channel.send({ content: 'Paused' });
        } else {
            args.channel.send({ content: 'Error when Pause' });
        }
        this.send_control_panel(args);
    }

    async resumeHandler(args) {
        if (this.player.unpause()) {
            args.channel.send({ content: 'Resumed' });
        } else {
            args.channel.send({ content: 'Error when Resume' });
        }
        this.send_control_panel(args);
    }

    async modalInpHandler(args) {
        args.reply("Processing...")
        this.fetch_url_to_queue(args);
    }

    buildQueueNavRow(page, totalPages) {
        return new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setCustomId(`queue_page:${Math.max(0, page - 1)}:prev`)
                .setLabel('◀️ Prev')
                .setStyle(ButtonStyle.Primary)
                .setDisabled(page <= 0),
            new ButtonBuilder()
                .setCustomId('queue_page_info')
                .setLabel(`Page ${page + 1} / ${totalPages}`)
                .setStyle(ButtonStyle.Secondary)
                .setDisabled(true),
            new ButtonBuilder()
                .setCustomId(`queue_page:${page + 1}:next`)
                .setLabel('▶️ Next')
                .setStyle(ButtonStyle.Primary)
                .setDisabled(page >= totalPages - 1),
            new ButtonBuilder()
                .setCustomId('queue_close')
                .setLabel('✖️ Close')
                .setStyle(ButtonStyle.Danger),
        );
    }

    buildQueuePagePayload(page = 0) {
        const nowPlayingTrack = this.normalizeTrack(this.queue[this.nowplaying]);
        if (this.nowplaying === -1 || !nowPlayingTrack) {
            return { content: 'No song in playing', embeds: [], components: [] };
        }

        const pageSize = Math.min(Math.max(Number(show_queue_len) || 5, 1), 9);
        const startBase = this.nowplaying + 1;
        const upcomingCount = Math.max(0, this.queue.length - startBase);
        const totalPages = Math.max(1, Math.ceil(upcomingCount / pageSize));
        const safePage = Math.min(Math.max(0, Number.isFinite(page) ? page : 0), totalPages - 1);
        const footerText = upcomingCount > 0
            ? `Queue: ${this.queue.length} songs | Upcoming: ${upcomingCount} | Page ${safePage + 1}/${totalPages}`
            : `Queue: ${this.queue.length} songs | No upcoming songs`;

        const npEmbed = nowPlayingTrack.toEmbed(`▶️ Nowplaying (No.${this.nowplaying})`, {
            color: '#D93860',
            inlineFields: true,
            timestamp: false,
            footerText,
        });
        const embeds = [npEmbed];
        let totalChars = npEmbed.length;

        const sliceStart = startBase + safePage * pageSize;
        const sliceEnd = Math.min(this.queue.length, sliceStart + pageSize);
        for (let i = sliceStart; i < sliceEnd; i++) {
            const track = this.normalizeTrack(this.queue[i]);
            if (!track) continue;
            const embed = track.toEmbed(`No.${i}`, { color: '#7C183D', inlineFields: true, timestamp: false });
            if (totalChars + embed.length > MAX_MESSAGE_EMBEDS_CHARS) break;
            embeds.push(embed);
            totalChars += embed.length;
        }

        return { content: null, embeds, components: [this.buildQueueNavRow(safePage, totalPages)] };
    }

    async showQueueHandler(args, page = 0) {
        const payload = this.buildQueuePagePayload(page);
        if (args?.customId?.startsWith('queue_page:')) {
            return args.update(payload).catch((err) => console.error('queue page update error:', err));
        }

        this.deleteOldPanel(args);
        const targetChannel = args?.channel || this.last_at_channel;
        try {
            await targetChannel.send(payload.embeds.length ? payload : (payload.content || 'No song in playing'));
        } catch (err) {
            console.error('showQueueHandler error:', err);
        }
        this.send_control_panel(args);
    }

    async changeLoopMode(args) {
        this.isloop = (this.isloop + 1) % LOOP_MODE_LABELS.length;
        args.channel.send({ content: `Set loop to ${LOOP_MODE_LABELS[this.isloop]}` });
        this.send_control_panel(args);
    }


    //#endregion

    //#region errorhandler
    /**
     * 
     * @param {AudioResource} resauce 
     * @param {*} errorInp 
     * @param {Boolean} forceD 
     * @returns {void} 
     */
    playingErrorHandling(resauce, errorInp, forceD = false) {

        const currentTrack = this.queue[this.nowplaying];
        const resourceMeta = resauce?.metadata;
        const isSameTrack = currentTrack instanceof Track
            ? currentTrack.isSameTrack(resourceMeta)
            : (currentTrack === resourceMeta
                || (currentTrack?.url && resourceMeta?.url && currentTrack.url === resourceMeta.url));

        if (this.handling_vc_err ||
            this.player.state.status === AudioPlayerStatus.Playing ||
            !isSameTrack) {
            return;
        }
        try {
            this.handling_vc_err = true;
            if (this.player.checkPlayable()) {
                this.player.unpause();
                return;
            }
            this.PBD = this.PBD + resauce.playbackDuration;
            try {
                resauce.playStream.destroy();
            } catch (error) {
                console.log(error);
            }
            console.log("Error Name:" + errorInp.name)
            if (errorInp == "Error: write after end") {
                this.PBD = this.PBD + 1000;
                console.log("The error might cause memory leak, please restart the program or enable YTCache;\nif already done,please call support")
                console.log("click SKIP to skip the song");
                return;
            }
            if (errorInp == "Error") {
                console.log(errorInp);
                throw "Unknowen error"
            }
            console.log("err handled URL:%s\nTime:%d TS:%s", currentTrack?.url ?? currentTrack, this.PBD, Date.now());
            if (this.PBD) {
                this.play_url(currentTrack, this.PBD, false, forceD);
            } else {
                this.play_url(currentTrack, false, false, forceD);
            }

            //console.error(error);


        } catch (error) {
            console.log("Error handling playingERR:" + error);
            this.next_song(true);
        }
    }
    //#endregion

}
module.exports = {
    //name: 'music_func.js',
    discord_music,
    Track,
}