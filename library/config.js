const path = require('path');

const rawConfig = require(path.join(process.cwd(), 'config.json'));
const port = Number(process.env.PORT) || 4000;

const config = {
    buildSlashCommandOnStartup: false,
    clientId: undefined,
    rpc: false,
    guildId: [[]],
    clear_console: true,
    handleRequestFromJoinedGuild: true,
    token: undefined,
    webAwakeLock: false,
    InternetUrl: `http://127.0.0.1:${port}`,
    YT_COOKIE: '',
    music_temp_dir: 'music_temp/',
    authed_user_id: [],
    download_chunk_size: 4194304,
    YTCache: true,
    show_queue_len: 5,
    OPUSDownload: false,
    personalLock: false,
    APS: false,
    globalPrefix: '',
    trapChannels: [],
    ...rawConfig,
    port,
};

const DEFAULT_BOT_PRESENCE = {
    activities: [{
        name: 'cute,funny,and brutal',
        type: 1,
        url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    }],
};

module.exports = {
    ...config,//把 config 內的所有欄位（port、clientId、APS、show_queue_len 等）直接平鋪到 module.exports 最外層
    DEFAULT_BOT_PRESENCE,
};
