const path = require('path');

const rawConfig = require(path.join(process.cwd(), 'config.json'));
// HTTP 伺服器監聽埠號（由環境變數 PORT 決定，未設定則預設 4000）
const port = Number(process.env.PORT) || 4000;

const config = {
    // =========================================================================
    // 必要設定（Required）
    // =========================================================================

    // Discord Bot 登入憑證（必填，缺少將無法登入 Discord）
    token: undefined,

    // Discord Bot 的 Application / Client ID（註冊斜線指令與啟用 RPC 時必須提供）
    clientId: undefined,

    // 文字訊息指令前綴，例如 "??" 或 "/"（使用前綴指令時必須設定）
    globalPrefix: '',

    // 授權使用者 ID 清單（允許播放本機路徑、執行 /dltmsg 與 /talk、繞過 personalLock 及受 APS 保護）
    authed_user_id: [],

    // =========================================================================
    // 非必要設定（Optional，未填寫時會套用下方預設值）
    // =========================================================================

    // --- 啟動與伺服器分配 ---
    // 二維伺服器 ID 清單：每個非空子陣列會分配一個獨立子進程處理該組伺服器
    guildId: [[]],

    // 是否自動抓取不在 guildId 清單內的其餘已加入伺服器，並額外啟動子進程處理
    handleRequestFromJoinedGuild: true,

    // 是否於啟動主程式時自動向所有已加入伺服器重新註冊斜線指令
    buildSlashCommandOnStartup: false,

    // 是否每小時定時及切換歌曲時自動清除終端機畫面
    clear_console: true,

    // 是否啟用本機 Discord Rich Presence 狀態顯示（需同時設定 clientId）
    rpc: false,

    // --- 音樂播放與快取 ---
    // 本機音樂暫存與快取檔案目錄
    music_temp_dir: 'music_temp/',

    // 是否先以 yt-dlp 下載 YouTube 音訊至本機快取再播放（false 時改用 ytdl-core 即時串流）
    YTCache: true,

    // 啟用 YTCache 時，是否改轉為 .opus 並嵌入縮圖（false 時預設為 .webm）
    OPUSDownload: false,

    // YouTube Cookie 字串（僅在 YTCache 為 false 使用 ytdl-core 串流時使用）
    YT_COOKIE: '',

    // 從 Google Drive 下載音訊時的單次讀取區塊大小（單位：bytes，預設 4 MB）
    download_chunk_size: 4194304,

    // Queue 分頁每頁顯示的待播曲目數（實際上限會限制為 9，加上置頂播放中曲目最多 10 張 Embed）
    show_queue_len: 5,

    // 預設封面／面板圖片路徑（用於控制面板、/help 以及無內嵌封面音檔的 VLC 串流縮圖）
    defaultCoverImage: './assets/disgust.png',

    // --- 網路廣播 / HTTP 保活 ---
    // 是否啟動 Express HTTP 伺服器，提供 /<index>.hls 音訊串流、/<index>.m3u 清單與 / 保活端點
    webAwakeLock: false,

    // 產生 .m3u 播放清單時所使用的對外網址前綴（例如 "http://yourdomain:8080"）
    InternetUrl: `http://127.0.0.1:${port}`,

    // --- 權限鎖定與安全防護 ---
    // 是否啟用私人鎖定模式（開啟後僅 authed_user_id 內的使用者可觸發非全域事件）
    personalLock: false,

    // 是否啟用自動防護（自動踢出新加入的機器人、刪除機器人提及 authed_user_id 的訊息）
    APS: false,

    // 誘餌頻道 ID 清單（任何非機器人使用者於此頻道發言將自動封鎖並刪除近 10 分鐘訊息）
    trapChannels: [],

    // 以使用者 config.json 內容覆蓋上方預設值
    ...rawConfig,
    port,
};

// Bot 閒置與啟動時的預設 Discord 狀態
const DEFAULT_BOT_PRESENCE = {
    activities: [{
        name: 'cute,funny,and brutal',
        type: 1,
        url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    }],
};

module.exports = {
    ...config,
    DEFAULT_BOT_PRESENCE,
};
