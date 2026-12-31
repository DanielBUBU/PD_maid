const express = require('express');
const path = require('path');
const { spawn } = require('child_process');
const { Transform } = require('stream');
const { ffmpegPath } = require('ffmpeg-ffprobe-static');
const { getDefaultCoverJpeg, resolveCoverJpeg } = require('./coverHelper');

const WEB_UI_DIR = path.resolve(__dirname, '../web_ui');
const RADIO_HTML_PATH = path.join(WEB_UI_DIR, 'radio', 'index.html');

const MAX_WEB_CLIENT_BUFFER_BYTES = 1024 * 1024;
const MAX_DOWNSTREAM_BUFFER_BYTES = 512 * 1024;
const MPEGTS_PACKET_SIZE = 188;
const MPEGTS_PCR_WRAP_SECONDS = 8589934592 / 90000; // 2^33 / 90kHz (~26.5h)
const MPEGTS_MUX_DELAY_SECONDS = 1.4;
const ICY_METAINT = 16384;
const EMPTY_ICY_META = Buffer.from([0]);
const HIGH_QUALITY_AUDIO_OPTS = ['-c:a', 'libopus', '-b:a', '510k', '-vbr', 'on'];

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
 * Build an ICY StreamTitle metadata frame (1-byte length/16 + UTF-8 payload zero-padded to 16 bytes).
 * @param {string} title
 * @returns {Buffer}
 */
function buildIcyMetaBlock(title) {
    if (!title) return EMPTY_ICY_META;
    const clean = String(title).replace(/'/g, '’').replace(/[\r\n\0]/g, ' ').slice(0, 240);
    const payload = Buffer.from(`StreamTitle='${clean}';`, 'utf8');
    const lenUnits = Math.min(255, Math.ceil(payload.length / 16));
    const buf = Buffer.alloc(1 + lenUnits * 16, 0);
    buf[0] = lenUnits;
    payload.copy(buf, 1, 0, Math.min(payload.length, lenUnits * 16));
    return buf;
}

/**
 * Sanitize metadata text passed to FFmpeg MPEG-TS SDT fields (max 120 chars, single line).
 * @param {string} text
 * @param {string} fallback
 * @returns {string}
 */
function sanitizeSdtText(text, fallback) {
    const clean = String(text || '').replace(/[\r\n\0]/g, ' ').trim();
    return (clean || fallback).slice(0, 120);
}

/**
 * Unified HTTP broadcast manager for:
 * - VLC MPEG-TS stream (/0.hls) with continuous PCR, 188-byte alignment, ICY live title, and SDT metadata
 * - On-demand pure-audio Web Radio (/radio, /audio, /events, /cover) with zero CPU when no browser is connected
 * - Extensible downstream MPEG-TS consumer hook (ready for future in-memory HLS video support)
 */
class WebStreamBroadcaster {
    /**
     * @param {Object} options
     * @param {number} [options.processIndex=0]
     * @param {number} [options.basePort]
     * @param {string|null} [options.defaultCoverImage=null]
     * @param {string} [options.radioName='PD_Maid Radio']
     * @param {boolean} [options.autoListen=true]
     */
    constructor({
        processIndex = 0,
        basePort = Number(process.env.PORT) || 4000,
        defaultCoverImage = null,
        radioName = 'PD_Maid Radio',
        autoListen = true,
    } = {}) {
        this.processIndex = processIndex;
        this.port = basePort + processIndex + 1;
        this.defaultCoverImage = defaultCoverImage;
        this.radioName = radioName;
        this.expressApp = express();
        this.server = null;

        /** @type {Map<import('http').ServerResponse, { icy: boolean, bytesUntilMeta: number, lastSentTitle: string|null }>} */
        this.vlcClients = new Map();
        /** @type {Map<import('http').ServerResponse, { icy: boolean, bytesUntilMeta: number, lastSentTitle: string|null }>} */
        this.radioClients = new Map();
        /** @type {Set<import('http').ServerResponse>} */
        this.sseClients = new Set();
        /**
         * Extensible MPEG-TS downstream consumers (e.g., on-demand MP3 transcoder; future in-memory HLS video muxer).
         * @type {Set<import('stream').Writable>}
         */
        this.downstreamConsumers = new Set();

        this.radioTranscoder = null;
        this.maxPcrSec = 0;
        this.lastPacketMs = 0;
        this.tablesVersion = 0;
        this.coverVersion = 0;
        this.currentCoverJpeg = null;
        this.currentTrackInfo = this._makeIdleTrackInfo();

        this._mountRoutes();
        if (autoListen) {
            this.listen();
        }
    }

    _makeIdleTrackInfo() {
        return {
            playing: false,
            radioName: this.radioName,
            displayTitle: '待機中',
            title: '待機中',
            uploader: '',
            source: '',
            sourceLabel: 'IDLE',
            isLive: false,
            coverVersion: this.coverVersion,
        };
    }

    _mountRoutes() {
        // 1) VLC MPEG-TS stream (H.264 live video or 2fps cover + 510k Opus + ICY/SDT live metadata)
        this.expressApp.get('/0.hls', (req, res) => {
            if (req.method === 'HEAD') {
                res.status(200).end();
                return;
            }
            const wantsIcy = req.headers['icy-metadata'] === '1';
            const headers = {
                'Content-Type': 'video/MP2T',
                'Cache-Control': 'no-cache',
                'Connection': 'keep-alive',
                'icy-name': this.radioName,
            };
            if (wantsIcy) {
                headers['icy-metaint'] = String(ICY_METAINT);
            }
            res.writeHead(200, headers);
            res.flushHeaders();

            this.vlcClients.set(res, {
                icy: wantsIcy,
                bytesUntilMeta: ICY_METAINT,
                lastSentTitle: null,
            });
            console.log(`${this.processIndex})web Client connected (active: ${this.vlcClients.size})`);

            let cleaned = false;
            const cleanup = (reason) => {
                if (cleaned) return;
                cleaned = true;
                this.vlcClients.delete(res);
                console.log(`${this.processIndex})web Client disconnected(${reason}) (active: ${this.vlcClients.size})`);
            };
            res.once('error', () => cleanup('error'));
            res.once('close', () => cleanup('close'));
        });

        // 2) Pure-audio Web Radio page & static web_ui assets (styles / scripts)
        this.expressApp.use('/assets', express.static(WEB_UI_DIR));
        const serveRadioPage = (req, res) => {
            res.setHeader('Cache-Control', 'no-cache');
            res.sendFile(RADIO_HTML_PATH);
        };
        this.expressApp.get('/', serveRadioPage);
        this.expressApp.get('/radio', serveRadioPage);

        // 3) On-demand MP3 320k audio stream for browser <audio>
        this.expressApp.get('/audio', (req, res) => {
            if (req.method === 'HEAD') {
                res.status(200).end();
                return;
            }
            const wantsIcy = req.headers['icy-metadata'] === '1';
            const headers = {
                'Content-Type': 'audio/mpeg',
                'Cache-Control': 'no-cache',
                'Connection': 'keep-alive',
                'icy-name': this.radioName,
            };
            if (wantsIcy) {
                headers['icy-metaint'] = String(ICY_METAINT);
            }
            res.writeHead(200, headers);
            res.flushHeaders();

            this.radioClients.set(res, {
                icy: wantsIcy,
                bytesUntilMeta: ICY_METAINT,
                lastSentTitle: null,
            });
            this._ensureRadioTranscoder();
            console.log(`${this.processIndex})radio Client connected (active: ${this.radioClients.size})`);

            let cleaned = false;
            const cleanup = (reason) => {
                if (cleaned) return;
                cleaned = true;
                this.radioClients.delete(res);
                console.log(`${this.processIndex})radio Client disconnected(${reason}) (active: ${this.radioClients.size})`);
                if (this.radioClients.size === 0) {
                    this._stopRadioTranscoder();
                }
            };
            res.once('error', () => cleanup('error'));
            res.once('close', () => cleanup('close'));
        });

        // 4) SSE track/metadata stream for Web Radio UI
        this.expressApp.get('/events', (req, res) => {
            res.writeHead(200, {
                'Content-Type': 'text/event-stream; charset=utf-8',
                'Cache-Control': 'no-cache',
                'Connection': 'keep-alive',
                'X-Accel-Buffering': 'no',
            });
            res.flushHeaders();
            res.write(`event: track\ndata: ${JSON.stringify(this.currentTrackInfo)}\n\n`);

            this.sseClients.add(res);
            const keepAlive = setInterval(() => {
                if (res.writableEnded || res.destroyed) return;
                try { res.write(': ping\n\n'); } catch {}
            }, 25000);

            const cleanup = () => {
                clearInterval(keepAlive);
                this.sseClients.delete(res);
            };
            res.once('error', cleanup);
            res.once('close', cleanup);
        });

        // 5) High-resolution cover image endpoint for Web Radio UI & MediaSession
        this.expressApp.get('/cover', async (req, res) => {
            try {
                const jpeg = this.currentCoverJpeg || await getDefaultCoverJpeg(this.defaultCoverImage);
                if (!jpeg) {
                    res.status(404).end();
                    return;
                }
                res.writeHead(200, {
                    'Content-Type': 'image/jpeg',
                    'Cache-Control': 'no-store',
                    'Content-Length': String(jpeg.length),
                });
                res.end(jpeg);
            } catch {
                if (!res.headersSent) res.status(500).end();
            }
        });
    }

    listen() {
        let listening = false;
        while (!listening && this.port <= 65535) {
            try {
                const targetPort = this.port;
                this.server = this.expressApp.listen(targetPort, () => {
                    this.port = targetPort;
                    console.log(`ChildProcess ${this.processIndex} listening on port ${this.port}`);
                    if (process.send) {
                        process.send({ Port: this.port });
                    }
                }).on('connection', (socket) => {
                    socket.setTimeout(300 * 1000);
                });
                listening = true;
            } catch (error) {
                console.log(error);
                this.port++;
            }
        }
    }

    /**
     * Update current track metadata & cover art for VLC ICY/SDT and Web Radio SSE.
     * @param {Object|null} track - Track instance with getDisplayTitle() & getSourceLabel()
     * @param {Buffer|null} [coverJpeg=null]
     */
    updateNowPlaying(track, coverJpeg = null) {
        if (!track) {
            this.clearNowPlaying();
            return;
        }
        this.coverVersion++;
        const versionAtCall = this.coverVersion;
        const displayTitle = typeof track.getDisplayTitle === 'function'
            ? track.getDisplayTitle()
            : String(track.title || track.url || '');
        const sourceLabel = typeof track.getSourceLabel === 'function'
            ? track.getSourceLabel()
            : String(track.source || '');

        this.currentTrackInfo = {
            playing: true,
            radioName: this.radioName,
            displayTitle,
            title: String(track.title || track.url || ''),
            uploader: String(track.uploader || ''),
            source: String(track.source || ''),
            sourceLabel,
            isLive: Boolean(track.isLive),
            coverVersion: versionAtCall,
        };

        if (coverJpeg) {
            this.currentCoverJpeg = coverJpeg;
            this._broadcastSseTrack();
        } else {
            this.currentCoverJpeg = null;
            this._broadcastSseTrack();
            // Resolve live/video track thumbnail asynchronously for the Web Radio cover image
            resolveCoverJpeg(track, null, this.defaultCoverImage).then((jpeg) => {
                if (this.coverVersion !== versionAtCall || !jpeg) return;
                this.currentCoverJpeg = jpeg;
                this.coverVersion++;
                this.currentTrackInfo = { ...this.currentTrackInfo, coverVersion: this.coverVersion };
                this._broadcastSseTrack();
            }).catch(() => {});
        }
    }

    clearNowPlaying() {
        this.coverVersion++;
        this.currentCoverJpeg = null;
        this.currentTrackInfo = this._makeIdleTrackInfo();
        this._broadcastSseTrack();
    }

    _broadcastSseTrack() {
        if (this.sseClients.size === 0) return;
        const payload = `event: track\ndata: ${JSON.stringify(this.currentTrackInfo)}\n\n`;
        for (const res of this.sseClients) {
            if (res.writableEnded || res.destroyed) {
                this.sseClients.delete(res);
                continue;
            }
            try { res.write(payload); } catch { this.sseClients.delete(res); }
        }
    }

    _hasActiveStreamListeners() {
        return this.vlcClients.size > 0 || this.radioClients.size > 0 || this.downstreamConsumers.size > 0;
    }

    /**
     * Compute monotonic MPEG-TS -output_ts_offset so consecutive songs keep advancing PCR smoothly
     * for connected VLC & downstream clients without triggering pts_delay inflation or buffering stalls.
     * @returns {number}
     */
    getNextTsOffset() {
        if (!this._hasActiveStreamListeners() || this.maxPcrSec <= 0) {
            this.maxPcrSec = 0;
            this.lastPacketMs = 0;
            return 0;
        }
        const idleSec = this.lastPacketMs > 0
            ? Math.max(0, (Date.now() - this.lastPacketMs) / 1000)
            : 0;
        const targetPcr = this.maxPcrSec + Math.max(0.05, Math.min(idleSec, 60));
        if (targetPcr >= MPEGTS_PCR_WRAP_SECONDS - 3600) {
            this.maxPcrSec = 0;
            this.lastPacketMs = 0;
            return 0;
        }
        return Number(Math.max(0, targetPcr - MPEGTS_MUX_DELAY_SECONDS).toFixed(3));
    }

    /**
     * Build FFmpeg output options for MPEG-TS with fixed PIDs (0x100 Video, 0x101 Opus 510k Audio),
     * monotonic PCR offset, and live MPEG-TS SDT metadata (service_name / service_provider).
     * @param {Object} params
     * @param {boolean} params.hasNativeVideo
     * @param {boolean} params.hasCoverInput
     * @param {Object|null} params.track
     * @returns {string[]}
     */
    buildMpegTsOptions({ hasNativeVideo, hasCoverInput, track }) {
        const tsOffsetSec = this.getNextTsOffset();
        this.tablesVersion = (this.tablesVersion % 31) + 1;

        const displayTitle = typeof track?.getDisplayTitle === 'function'
            ? track.getDisplayTitle()
            : (track?.title || this.radioName);
        const serviceName = sanitizeSdtText(displayTitle, this.radioName);
        const serviceProvider = sanitizeSdtText(track?.uploader, this.radioName);

        const mpegtsStreamOpts = [
            '-output_ts_offset', String(tsOffsetSec),
            '-tables_version', String(this.tablesVersion),
            '-metadata', `service_name=${serviceName}`,
            '-metadata', `service_provider=${serviceProvider}`,
            '-mpegts_flags', '+initial_discontinuity+resend_headers',
            '-pat_period', '0.2',
            '-sdt_period', '0.3',
        ];

        if (hasNativeVideo) {
            return [
                '-map', '0:v?',
                '-map', '0:a',
                '-streamid', '0:256',
                '-streamid', '1:257',
                '-c:v', 'libx264',
                '-preset', 'ultrafast',
                '-tune', 'zerolatency',
                '-pix_fmt', 'yuv420p',
                ...HIGH_QUALITY_AUDIO_OPTS,
                ...mpegtsStreamOpts,
            ];
        }

        if (hasCoverInput) {
            return [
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
                ...HIGH_QUALITY_AUDIO_OPTS,
                ...mpegtsStreamOpts,
            ];
        }

        return [
            '-map', '0:a',
            '-streamid', '0:257',
            ...HIGH_QUALITY_AUDIO_OPTS,
            ...mpegtsStreamOpts,
        ];
    }

    /**
     * Write a data chunk to a map of HTTP clients (handling optional ICY metadata framing + backpressure cap).
     * @param {Map<import('http').ServerResponse, { icy: boolean, bytesUntilMeta: number, lastSentTitle: string|null }>} clientMap
     * @param {Buffer} chunk
     */
    _broadcastToClients(clientMap, chunk) {
        if (clientMap.size === 0) return;
        const currentTitle = this.currentTrackInfo.playing ? this.currentTrackInfo.displayTitle : this.radioName;

        for (const [clientRes, state] of clientMap) {
            if (clientRes.writableEnded || clientRes.destroyed) {
                clientMap.delete(clientRes);
                continue;
            }
            if (clientRes.writableLength > MAX_WEB_CLIENT_BUFFER_BYTES) {
                continue;
            }
            try {
                if (!state.icy) {
                    clientRes.write(chunk);
                    continue;
                }
                let pos = 0;
                while (pos < chunk.length) {
                    const take = Math.min(state.bytesUntilMeta, chunk.length - pos);
                    clientRes.write(chunk.subarray(pos, pos + take));
                    pos += take;
                    state.bytesUntilMeta -= take;
                    if (state.bytesUntilMeta === 0) {
                        if (state.lastSentTitle !== currentTitle) {
                            clientRes.write(buildIcyMetaBlock(currentTitle));
                            state.lastSentTitle = currentTitle;
                        } else {
                            clientRes.write(EMPTY_ICY_META);
                        }
                        state.bytesUntilMeta = ICY_METAINT;
                    }
                }
            } catch {
                clientMap.delete(clientRes);
            }
        }
    }

    /**
     * Broadcast an aligned MPEG-TS chunk to VLC listeners and active downstream consumers.
     * @param {Buffer} chunk
     */
    broadcastMpegTs(chunk) {
        this._broadcastToClients(this.vlcClients, chunk);

        if (this.radioClients.size > 0 && !this.radioTranscoder) {
            this._ensureRadioTranscoder();
        }
        for (const consumer of this.downstreamConsumers) {
            if (consumer.destroyed || consumer.writableEnded) {
                this.downstreamConsumers.delete(consumer);
                continue;
            }
            if (consumer.writableLength > MAX_DOWNSTREAM_BUFFER_BYTES) {
                continue;
            }
            try {
                consumer.write(chunk);
            } catch {
                this.downstreamConsumers.delete(consumer);
            }
        }
    }

    _ensureRadioTranscoder() {
        if (this.radioTranscoder || this.radioClients.size === 0) return;

        const proc = spawn(ffmpegPath, [
            '-hide_banner', '-loglevel', 'error',
            '-probesize', '32768',
            '-analyzeduration', '500000',
            '-fflags', '+genpts+discardcorrupt',
            '-f', 'mpegts', '-i', 'pipe:0',
            '-vn',
            '-c:a', 'libmp3lame', '-b:a', '320k',
            '-ar', '48000', '-ac', '2',
            '-flush_packets', '1',
            '-f', 'mp3', 'pipe:1',
        ], { stdio: ['pipe', 'pipe', 'ignore'] });

        proc.stdin.on('error', () => {});
        this.downstreamConsumers.add(proc.stdin);

        proc.stdout.on('data', (mp3Chunk) => {
            this._broadcastToClients(this.radioClients, mp3Chunk);
        });

        const cleanupTranscoder = () => {
            this.downstreamConsumers.delete(proc.stdin);
            if (this.radioTranscoder && this.radioTranscoder.proc === proc) {
                this.radioTranscoder = null;
            }
        };
        proc.once('error', cleanupTranscoder);
        proc.once('close', cleanupTranscoder);

        this.radioTranscoder = { proc };
    }

    _stopRadioTranscoder() {
        if (!this.radioTranscoder) return;
        const { proc } = this.radioTranscoder;
        this.radioTranscoder = null;
        this.downstreamConsumers.delete(proc.stdin);
        try { proc.stdin.end(); } catch {}
        try { proc.kill(); } catch {}
    }

    /**
     * Create a per-track Transform tap that preserves Node.js backpressure for Discord AudioPlayer
     * while aligning broadcast chunks to 188-byte MPEG-TS boundaries and tracking PCR.
     * @returns {Transform}
     */
    createTapStream() {
        let tsRemainder = Buffer.alloc(0);
        return new Transform({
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
                        this.lastPacketMs = Date.now();
                        if (maxPcr > this.maxPcrSec) {
                            this.maxPcrSec = maxPcr;
                        }
                    }
                    this.broadcastMpegTs(aligned);
                    tsRemainder = data.subarray(offset + usable);
                } else {
                    tsRemainder = data.subarray(offset);
                }
                callback(null, chunk);
            },
        });
    }

    close() {
        this._stopRadioTranscoder();
        for (const [res] of this.vlcClients) { try { res.end(); } catch {} }
        for (const [res] of this.radioClients) { try { res.end(); } catch {} }
        for (const res of this.sseClients) { try { res.end(); } catch {} }
        this.vlcClients.clear();
        this.radioClients.clear();
        this.sseClients.clear();
        if (this.server) {
            try { this.server.close(); } catch {}
            this.server = null;
        }
    }
}

module.exports = {
    WebStreamBroadcaster,
    scanMaxMpegTsPcrSeconds,
    buildIcyMetaBlock,
    ICY_METAINT,
    MPEGTS_PACKET_SIZE,
    HIGH_QUALITY_AUDIO_OPTS,
};
