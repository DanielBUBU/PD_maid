const { execFile, spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ffmpegPath } = require('ffmpeg-ffprobe-static');

const defaultCoverCache = new Map();

/**
 * Escape special characters for FFmpeg ffmetadata values.
 * @param {string} str
 * @returns {string}
 */
function escapeFfmetaValue(str) {
    return String(str ?? '')
        .replace(/([=;#\\])/g, '\\$1')
        .replace(/\r?\n/g, ' ');
}

/**
 * Build RFC 7845 / FLAC METADATA_BLOCK_PICTURE Base64 string from a JPEG Buffer.
 * @param {Buffer} jpegBuf
 * @returns {string}
 */
function buildFlacPictureBase64(jpegBuf) {
    const mime = Buffer.from('image/jpeg', 'ascii');
    const picBuf = Buffer.alloc(32 + mime.length + jpegBuf.length);
    let off = 0;
    picBuf.writeUInt32BE(3, off); off += 4; // Picture type 3: Cover (front)
    picBuf.writeUInt32BE(mime.length, off); off += 4;
    mime.copy(picBuf, off); off += mime.length;
    picBuf.writeUInt32BE(0, off); off += 4; // Description length (empty)
    picBuf.writeUInt32BE(0, off); off += 4; // Width (0 = unspecified)
    picBuf.writeUInt32BE(0, off); off += 4; // Height
    picBuf.writeUInt32BE(0, off); off += 4; // Color depth
    picBuf.writeUInt32BE(0, off); off += 4; // Indexed colors
    picBuf.writeUInt32BE(jpegBuf.length, off); off += 4;
    jpegBuf.copy(picBuf, off);
    return picBuf.toString('base64');
}

/**
 * Extract embedded cover art from a local audio file and scale to compact JPEG.
 * @param {string} filePath
 * @returns {Promise<Buffer|null>}
 */
function extractEmbeddedCoverJpeg(filePath) {
    return new Promise((resolve) => {
        execFile(
            ffmpegPath,
            [
                '-v', 'error',
                '-i', filePath,
                '-an',
                '-map', '0:v:0',
                '-vf', 'scale=320:-2',
                '-q:v', '5',
                '-frames:v', '1',
                '-f', 'image2pipe',
                '-vcodec', 'mjpeg',
                'pipe:1',
            ],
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
 * Convert an image file on disk to a compact 320px JPEG Buffer.
 * @param {string} imagePath
 * @returns {Promise<Buffer|null>}
 */
function convertImageFileToJpeg(imagePath) {
    return new Promise((resolve) => {
        execFile(
            ffmpegPath,
            [
                '-v', 'error',
                '-i', imagePath,
                '-vf', 'scale=320:-2',
                '-q:v', '5',
                '-frames:v', '1',
                '-f', 'image2pipe',
                '-vcodec', 'mjpeg',
                'pipe:1',
            ],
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
 * Convert an in-memory image Buffer (e.g. PNG/WebP/JPG from HTTP) to a compact 320px JPEG Buffer.
 * @param {Buffer} inputBuf
 * @returns {Promise<Buffer|null>}
 */
function convertImageBufferToJpeg(inputBuf) {
    return new Promise((resolve) => {
        const proc = spawn(ffmpegPath, [
            '-v', 'error',
            '-i', 'pipe:0',
            '-vf', 'scale=320:-2',
            '-q:v', '5',
            '-frames:v', '1',
            '-f', 'image2pipe',
            '-vcodec', 'mjpeg',
            'pipe:1',
        ]);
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
 * Load and cache the default fallback cover image as JPEG Buffer.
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
    const jpeg = await convertImageFileToJpeg(resolved);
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
 * Create a temporary FFmpeg ffmetadata file containing TITLE, ARTIST, and METADATA_BLOCK_PICTURE.
 * @param {Object|null} track
 * @param {string|null} localFilePath
 * @param {string} defaultImagePath
 * @returns {Promise<{ metaPath: string, cleanup: () => void }>}
 */
async function createTrackFfmetadataFile(track, localFilePath, defaultImagePath) {
    const title = track?.title || 'Unknown';
    const artist = track?.uploader || 'Unknown';
    const coverJpeg = await resolveCoverJpeg(track, localFilePath, defaultImagePath);

    let content = `;FFMETADATA1\nTITLE=${escapeFfmetaValue(title)}\nARTIST=${escapeFfmetaValue(artist)}\n`;
    if (coverJpeg) {
        const picB64 = buildFlacPictureBase64(coverJpeg);
        content += `METADATA_BLOCK_PICTURE=${escapeFfmetaValue(picB64)}\n`;
    }

    const fileName = `pdmaid_meta_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.ffmeta`;
    const metaPath = path.join(os.tmpdir(), fileName);
    await fs.promises.writeFile(metaPath, content, 'utf8');

    let cleaned = false;
    const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        fs.promises.unlink(metaPath).catch(() => {});
    };

    return { metaPath, cleanup };
}

/**
 * Splits a continuous byte stream into complete OggS pages and flags BOS / EOS / header pages.
 */
class OggPageSplitter {
    /**
     * @param {(page: Buffer, meta: { isBos: boolean, isEos: boolean, isHeaderPage: boolean }) => void} onPage
     */
    constructor(onPage) {
        this.onPage = onPage;
        this.buffer = Buffer.alloc(0);
    }

    /**
     * Feed raw bytes from an Ogg stream.
     * @param {Buffer} chunk
     */
    push(chunk) {
        if (!chunk || chunk.length === 0) return;
        this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);

        while (this.buffer.length >= 27) {
            if (
                this.buffer[0] !== 0x4f || // 'O'
                this.buffer[1] !== 0x67 || // 'g'
                this.buffer[2] !== 0x67 || // 'g'
                this.buffer[3] !== 0x53    // 'S'
            ) {
                const nextMagic = this.buffer.indexOf('OggS', 1, 'ascii');
                if (nextMagic === -1) {
                    this.buffer = this.buffer.subarray(Math.max(0, this.buffer.length - 3));
                    return;
                }
                this.buffer = this.buffer.subarray(nextMagic);
                if (this.buffer.length < 27) return;
            }

            const segCount = this.buffer[26];
            const headerLen = 27 + segCount;
            if (this.buffer.length < headerLen) return;

            let bodyLen = 0;
            for (let i = 0; i < segCount; i++) {
                bodyLen += this.buffer[27 + i];
            }
            const pageLen = headerLen + bodyLen;
            if (this.buffer.length < pageLen) return;

            const page = Buffer.from(this.buffer.subarray(0, pageLen));
            this.buffer = this.buffer.subarray(pageLen);

            const headerType = page[5];
            const granule = page.readBigInt64LE(6);
            this.onPage(page, {
                isBos: (headerType & 0x02) !== 0,
                isEos: (headerType & 0x04) !== 0,
                isHeaderPage: granule === 0n,
            });
        }
    }
}

module.exports = {
    escapeFfmetaValue,
    buildFlacPictureBase64,
    extractEmbeddedCoverJpeg,
    resolveCoverJpeg,
    createTrackFfmetadataFile,
    OggPageSplitter,
};
