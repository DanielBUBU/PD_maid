(() => {
  const audio = document.getElementById('player');
  const toggleBtn = document.getElementById('toggleBtn');
  const volumeSlider = document.getElementById('vol');
  const coverImg = document.getElementById('cover');
  const badgeEl = document.getElementById('badge');
  const titleEl = document.getElementById('title');
  const artistEl = document.getElementById('artist');
  const statusEl = document.getElementById('status');

  let isPlaying = false;
  let radioName = 'PD_Maid Radio';

  audio.volume = Number(volumeSlider.value);
  volumeSlider.addEventListener('input', () => {
    audio.volume = Number(volumeSlider.value);
  });

  function startPlayback() {
    isPlaying = true;
    toggleBtn.textContent = '⏹ 停止收聽';
    statusEl.textContent = '連線電台中…';
    audio.src = `./audio?t=${Date.now()}`;
    audio.play().then(() => {
      statusEl.textContent = '播放中';
    }).catch((err) => {
      statusEl.textContent = `無法播放：${err?.message || err}`;
    });
  }

  function stopPlayback() {
    isPlaying = false;
    toggleBtn.textContent = '▶ 收聽電台';
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
    statusEl.textContent = '已停止';
  }

  function updateMediaSession(info, displayTitle, coverUrl) {
    if (!('mediaSession' in navigator)) return;
    navigator.mediaSession.metadata = new MediaMetadata({
      title: displayTitle,
      artist: info.uploader || radioName,
      album: radioName,
      artwork: [
        {
          src: new URL(coverUrl, location.href).href,
          sizes: '640x360',
          type: 'image/jpeg',
        },
      ],
    });
    navigator.mediaSession.setActionHandler('play', startPlayback);
    navigator.mediaSession.setActionHandler('pause', stopPlayback);
    navigator.mediaSession.setActionHandler('stop', stopPlayback);
  }

  function applyTrack(info) {
    if (info.radioName) {
      radioName = info.radioName;
    }
    const displayTitle = info.displayTitle || '待機中';
    badgeEl.textContent = info.playing ? (info.sourceLabel || 'RADIO') : 'IDLE';
    titleEl.textContent = displayTitle;
    artistEl.textContent = info.playing ? (info.uploader || '') : radioName;
    document.title = info.playing ? `${displayTitle} - ${radioName}` : radioName;

    const coverUrl = `./cover?v=${info.coverVersion || 0}`;
    coverImg.src = coverUrl;
    updateMediaSession(info, displayTitle, coverUrl);
  }

  toggleBtn.addEventListener('click', () => {
    if (isPlaying) {
      stopPlayback();
    } else {
      startPlayback();
    }
  });

  audio.addEventListener('playing', () => {
    statusEl.textContent = '播放中';
  });

  audio.addEventListener('waiting', () => {
    if (isPlaying) {
      statusEl.textContent = '緩衝中…';
    }
  });

  audio.addEventListener('error', () => {
    if (!isPlaying) return;
    statusEl.textContent = '串流中斷，3 秒後重連…';
    setTimeout(() => {
      if (isPlaying) {
        startPlayback();
      }
    }, 3000);
  });

  const eventSource = new EventSource('./events');
  eventSource.addEventListener('track', (ev) => {
    try {
      applyTrack(JSON.parse(ev.data));
    } catch {
      // Ignore malformed SSE payload
    }
  });
})();
