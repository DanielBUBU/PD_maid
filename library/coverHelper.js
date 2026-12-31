const { execFile, spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ffmpegPath } = require('ffmpeg-ffprobe-static');

const defaultCoverCache = new Map();

const JPEG_OUTPUT_ARGS = [
    '-vf', 'scale=640:-2',
    '-q:v', '4',
    '-frames:v', '1',
    '-f', 'image2pipe',
    '-vcodec', 'mjpeg',
    'pipe:1',
];

/**
 * Shared FFmpeg file-to-JPEG conversion helper.
 * @param {string} inputPath
 * @param {string[]} [extraArgs=[]]
 * @returns {Promise<Buffer|null>}
 */
function runFfmpegFileToJpeg(inputPath, extraArgs = []) {
    return new Promise((resolve) => {
        execFile(
            ffmpegPath,
            ['-v', 'error', '-i', inputPath, ...extraArgs, ...JPEG_OUTPUT_ARGS],
            { encoding: 'buffer', maxBuffer: 5 * 1024 * 1024, timeout: 8000 },
            (err, stdout) => {
                if (err || !stdout || stdout.length === 0) {
                    return resolve(null);
                }
                resolve(stdout);
            }
        );
    });
}

/**
 * Extract embedded cover art from a local audio file and scale to JPEG.
 * @param {string} filePath
 * @returns {Promise<Buffer|null>}
 */
function extractEmbeddedCoverJpeg(filePath) {
    return runFfmpegFileToJpeg(filePath, ['-an', '-map', '0:v:0']);
}

/**
 * Convert an in-memory image Buffer (PNG/WebP/JPG) to JPEG Buffer.
 * @param {Buffer} inputBuf
 * @returns {Promise<Buffer|null>}
 */
function convertImageBufferToJpeg(inputBuf) {
    return new Promise((resolve) => {
        const proc = spawn(ffmpegPath, ['-v', 'error', '-i', 'pipe:0', ...JPEG_OUTPUT_ARGS]);
        const chunks = [];
        const timer = setTimeout(() => {
            proc.kill('SIGKILL');
            resolve(null);
        }, 8000);

        proc.stdout.on('data', (c) => chunks.push(c));
        proc.on('error', () => {
            clearTimeout(timer);
            resolve(null);
        });
        proc.on('close', (code) => {
            clearTimeout(timer);
            const out = Buffer.concat(chunks);
            resolve(code === 0 && out.length > 0 ? out : null);
        });
        proc.stdin.on('error', () => {});
        proc.stdin.end(inputBuf);
    });
}

/**
 * Load and cache the configured defaultCoverImage as JPEG Buffer.
 * @param {string} defaultImagePath
 * @returns {Promise<Buffer|null>}
 */
async function getDefaultCoverJpeg(defaultImagePath) {
    if (!defaultImagePath) return null;
    const resolved = path.resolve(defaultImagePath);
    if (defaultCoverCache.has(resolved)) {
        return defaultCoverCache.get(resolved);
    }
    if (!fs.existsSync(resolved)) {
        return null;
    }
    const jpeg = await runFfmpegFileToJpeg(resolved);
    if (jpeg) {
        defaultCoverCache.set(resolved, jpeg);
    }
    return jpeg;
}

/**
 * Resolve cover art JPEG in priority order:
 * 1) Embedded cover inside local audio file (zero network)
 * 2) Track thumbnail HTTP URL (e.g. YouTube)
 * 3) Configured defaultCoverImage (cached in memory)
 * @param {Object|null} track
 * @param {string|null} localFilePath
 * @param {string} defaultImagePath
 * @returns {Promise<Buffer|null>}
 */
async function resolveCoverJpeg(track, localFilePath, defaultImagePath) {
    if (localFilePath && fs.existsSync(localFilePath)) {
        const embedded = await extractEmbeddedCoverJpeg(localFilePath);
        if (embedded) return embedded;
    }

    if (track?.thumbnail && String(track.thumbnail).startsWith('http')) {
        try {
            const res = await fetch(track.thumbnail, { signal: AbortSignal.timeout(5000) });
            if (res.ok) {
                const rawBuf = Buffer.from(await res.arrayBuffer());
                const jpeg = await convertImageBufferToJpeg(rawBuf);
                if (jpeg) return jpeg;
            }
        } catch (err) {
            // Fall through to default cover image
        }
    }

    return getDefaultCoverJpeg(defaultImagePath);
}

/**
 * Write the resolved cover JPEG to a temporary file for FFmpeg input, with cleanup callback.
 * @param {Object|null} track
 * @param {string|null} localFilePath
 * @param {string} defaultImagePath
 * @returns {Promise<{ coverPath: string, coverJpeg: Buffer, cleanup: () => void }|null>}
 */
async function createTrackCoverFile(track, localFilePath, defaultImagePath) {
    const coverJpeg = await resolveCoverJpeg(track, localFilePath, defaultImagePath);
    if (!coverJpeg) {
        return null;
    }

    const fileName = `pdmaid_cover_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.jpg`;
    const coverPath = path.join(os.tmpdir(), fileName);
    await fs.promises.writeFile(coverPath, coverJpeg);

    let cleaned = false;
    const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        fs.promises.unlink(coverPath).catch(() => {});
    };

    return { coverPath, coverJpeg, cleanup };
}

module.exports = {
    extractEmbeddedCoverJpeg,
    getDefaultCoverJpeg,
    resolveCoverJpeg,
    createTrackCoverFile,
};
