/**
 * Same-origin lightweight playback page served at `/cast/<token>/watch` for Safari, iPadOS,
 * and desktop browsers. Defaults to low-latency fragmented MP4 MSE streaming and falls back
 * cleanly to native HLS / AirPlay when requested or required.
 */
export function buildWatchPageHtml(hlsRelativePath: string, title = 'Fy1Sync 局域网播放'): string {
  const safeTitle = title.replace(/[<>&"']/g, '')
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover" />
<title>${safeTitle}</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; background: #0c0f14; color: #edf1f7; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; display: flex; flex-direction: column; min-height: 100vh; }
  header { padding: 14px 16px 8px; display: flex; align-items: center; justify-content: space-between; gap: 12px; }
  h1 { font-size: 16px; margin: 0; font-weight: 600; }
  .badge { font-size: 12px; color: #9fb0c7; }
  main { flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center; padding: 8px 16px 24px; gap: 14px; }
  video { width: 100%; max-width: 960px; aspect-ratio: 16/9; background: #000; border-radius: 10px; }
  .actions { display: flex; flex-wrap: wrap; gap: 10px; justify-content: center; }
  button { appearance: none; border: 1px solid #2c3748; background: #192230; color: #edf1f7; border-radius: 8px; padding: 10px 14px; font-size: 14px; cursor: pointer; }
  button.primary { background: #2663eb; border-color: #3b76f6; }
  button:disabled { opacity: 0.45; }
  .hint { max-width: 640px; font-size: 13px; color: #9fb0c7; line-height: 1.5; text-align: center; margin: 0; }
  .status { font-size: 13px; color: #7dd3fc; min-height: 18px; }
</style>
</head>
<body>
<header>
  <h1>${safeTitle}</h1>
  <span class="badge">仅当前局域网会话有效</span>
</header>
<main>
  <video id="player" controls playsinline webkit-playsinline x-webkit-airplay="allow" autoplay preload="auto"></video>
  <div class="actions">
    <button id="modeBtn" type="button">切换为 AirPlay / HLS</button>
    <button id="airplay" class="primary" type="button" hidden>隔空播放 (AirPlay)</button>
    <button id="reload" type="button">追回最新直播</button>
    <button id="copy" type="button">复制 HLS 地址</button>
  </div>
  <div id="status" class="status">正在连接低延迟流…</div>
  <p class="hint">iPad / 桌面浏览器默认使用 0.5s 分片 MP4 低延迟直推（本地硬解）；如需隔空播放到 Apple TV，点击「隔空播放」会自动切换至原生 HLS 模式。</p>
</main>
<script>
(() => {
  const video = document.getElementById('player');
  const modeBtn = document.getElementById('modeBtn');
  const airplayBtn = document.getElementById('airplay');
  const reloadBtn = document.getElementById('reload');
  const copyBtn = document.getElementById('copy');
  const statusEl = document.getElementById('status');
  const hlsUrl = new URL('${hlsRelativePath}', location.href).href;
  const mp4Url = new URL('./live.mp4', location.href).href;
  const telemetryUrl = new URL('./telemetry', location.href).href;
  const eventsUrl = new URL('./events', location.href).href;

  let es = null;
  let esReconnectTimer = null;
  let activeMode = 'hls';
  let manualHls = false;
  let autoFallbackRecoverable = false;
  let pausedQuotaDropped = false;
  let modeGen = 0;
  let attachingMse = false;
  let lastFallbackDetail = '';
  let mseAbort = null;
  let mseObjectUrl = null;
  let mseStarted = false;
  let userPaused = false;
  let reconnectTimer = null;
  let segDur = 2.5;
  let headroom = 0.9;
  let lastBufEnd = null;
  let lagSamples = [];
  let gapWaitSince = null;

  function safeTargetLag() {
    return Math.max(1.4, segDur * 0.78 + headroom);
  }

  function jumpAcrossSmallGap(allowImmediate = false) {
    if (video.buffered.length === 0) { gapWaitSince = null; return false; }
    const t = video.currentTime;
    for (let i = 0; i < video.buffered.length; i++) {
      const s = video.buffered.start(i);
      const e = video.buffered.end(i);
      if (t >= s - 0.05 && t < e - 0.05) {
        gapWaitSince = null;
        return false;
      }
      if (s > t && s - t <= 1.5) {
        const now = Date.now();
        if (gapWaitSince === null) gapWaitSince = now;
        const waitedMs = now - gapWaitSince;
        if (waitedMs >= 300 || (allowImmediate && s - t >= 0.15)) {
          gapWaitSince = null;
          try { video.currentTime = s + 0.02; return true; } catch {}
        }
        return false;
      }
    }
    gapWaitSince = null;
    return false;
  }

  function canUseMse(mime) {
    if (!mime || typeof mime !== 'string') return null;
    const candidates = [mime];
    const impls = [];
    if (typeof window.ManagedMediaSource === 'function') impls.push({ ctor: window.ManagedMediaSource, managed: true, name: 'MMS' });
    if (typeof window.MediaSource === 'function') impls.push({ ctor: window.MediaSource, managed: false, name: 'MSE' });
    for (const impl of impls) {
      for (const candidate of candidates) {
        try {
          if (typeof impl.ctor.isTypeSupported === 'function' && impl.ctor.isTypeSupported(candidate)) {
            return { ...impl, mime: candidate };
          }
        } catch {}
      }
    }
    return null;
  }

  function cleanupMse() {
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    if (mseAbort) { try { mseAbort.abort(); } catch {} mseAbort = null; }
    try { video.srcObject = null; } catch {}
    if (mseObjectUrl) { try { URL.revokeObjectURL(mseObjectUrl); } catch {} mseObjectUrl = null; }
    mseStarted = false;
    lastBufEnd = null;
    lagSamples = [];
    gapWaitSince = null;
    video.playbackRate = 1;
  }

  function updateModeLabel() {
    modeBtn.textContent = activeMode === 'fmp4' ? '切换为 AirPlay / HLS' : '切换为低延迟模式';
  }

  function startHls(reason, detail, opts) {
    modeGen += 1;
    attachingMse = false;
    pausedQuotaDropped = false;
    cleanupMse();
    activeMode = 'hls';
    if (reason === 'manual' || reason === 'airplay') {
      manualHls = true;
      autoFallbackRecoverable = false;
    } else if (reason === 'fallback') {
      manualHls = false;
      autoFallbackRecoverable = Boolean(opts && opts.recoverable);
    }
    updateModeLabel();
    video.disableRemotePlayback = false;
    video.setAttribute('x-webkit-airplay', 'allow');
    video.removeAttribute('src');
    video.src = hlsUrl + (reason === 'reload' ? '?r=' + Date.now() : '');
    video.load();
    video.play().catch(() => {});
    if (reason === 'fallback') {
      lastFallbackDetail = detail || '未知原因';
      try { console.warn('[cast-watch] fMP4 fallback to HLS:', lastFallbackDetail); } catch {}
      statusEl.textContent = 'HLS 兼容模式（低延迟回退：' + lastFallbackDetail + '）';
    } else {
      lastFallbackDetail = '';
      statusEl.textContent = 'HLS 兼容模式（支持 AirPlay）';
    }
  }

  async function startLowLatency(retryCount = 0) {
    const gen = ++modeGen;
    lastFallbackDetail = '';
    manualHls = false;
    autoFallbackRecoverable = false;
    pausedQuotaDropped = false;
    cleanupMse();
    activeMode = 'fmp4';
    updateModeLabel();
    if (typeof window.MediaSource !== 'function' && typeof window.ManagedMediaSource !== 'function') {
      startHls('fallback', '当前 Safari 未开放 MediaSource（请在地址栏左侧点「大小」→「请求桌面网站」或升级 iPadOS 17.1+）', { recoverable: false });
      return;
    }
    statusEl.textContent = retryCount > 0 ? '正在等待低延迟流恢复…' : '正在连接低延迟流…';
    const abort = new AbortController();
    mseAbort = abort;

    let response;
    try {
      response = await fetch(mp4Url, { signal: abort.signal, cache: 'no-store' });
    } catch (err) {
      if (abort.signal.aborted || gen !== modeGen) return;
      statusEl.textContent = '低延迟连接中断，正在重试…';
      reconnectTimer = setTimeout(() => { if (activeMode === 'fmp4' && gen === modeGen) void startLowLatency(retryCount); }, 1200);
      return;
    }
    if (abort.signal.aborted || gen !== modeGen) return;
    if (response.status === 503) {
      const castStatus = (response.headers.get('x-cast-status') || '').toLowerCase();
      const retryAfterSec = Number.parseFloat(response.headers.get('retry-after') || '');
      const isRebuilding = castStatus === 'rebuilding';
      const isTransient = isRebuilding || castStatus === 'waiting-keyframe' || castStatus === 'busy' || Number.isFinite(retryAfterSec);
      const maxRetries = isRebuilding ? 20 : 10;
      if (isTransient && retryCount < maxRetries) {
        const baseMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? retryAfterSec * 1000 : 1000;
        const delayMs = Math.min(2500, Math.round(baseMs * (retryCount < 3 ? 1 : 1.5)));
        statusEl.textContent = isRebuilding
          ? '片源重连或切换画质中，等待低延迟流恢复…'
          : '等待低延迟关键帧就绪…';
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          if (activeMode === 'fmp4' && gen === modeGen) void startLowLatency(retryCount + 1);
        }, delayMs);
        return;
      }
      startHls('fallback', 'live.mp4 HTTP 503 (' + (castStatus || 'timeout') + ')', { recoverable: true });
      return;
    }
    if (!response.ok || !response.body) {
      startHls('fallback', !response.ok ? 'live.mp4 HTTP ' + response.status : '浏览器不支持 fetch 流式读取', { recoverable: false });
      return;
    }
    const serverMime = response.headers.get('x-cast-mime') || '';
    if (!serverMime) {
      try { abort.abort(); } catch {}
      startHls('fallback', '服务端未提供编解码器信息', { recoverable: false });
      return;
    }
    const rawSegDur = Number.parseFloat(response.headers.get('x-cast-seg-duration') || '');
    segDur = Number.isFinite(rawSegDur) ? Math.min(5.0, Math.max(1.5, rawSegDur)) : 2.5;
    headroom = 0.9;
    lastBufEnd = null;
    lagSamples = [];
    const mseImpl = canUseMse(serverMime);
    if (!mseImpl) {
      try { abort.abort(); } catch {}
      startHls('fallback', '浏览器不支持编码 ' + serverMime, { recoverable: false });
      return;
    }

    attachingMse = true;
    try { video.pause(); } catch {}

    const ms = new mseImpl.ctor();
    video.disableRemotePlayback = true;
    video.removeAttribute('x-webkit-airplay');
    mseObjectUrl = URL.createObjectURL(ms);
    video.src = mseObjectUrl;

    const opened = await new Promise(resolve => {
      if (ms.readyState === 'open') { resolve(true); return; }
      const timer = setTimeout(() => resolve(false), 5000);
      const onOpen = () => { clearTimeout(timer); resolve(true); };
      ms.addEventListener('sourceopen', onOpen, { once: true });
      abort.signal.addEventListener('abort', () => { clearTimeout(timer); resolve(false); }, { once: true });
    });
    attachingMse = false;
    if (abort.signal.aborted || gen !== modeGen) return;
    if (!opened || ms.readyState !== 'open') {
      try { abort.abort(); } catch {}
      startHls('fallback', mseImpl.name + ' sourceopen 超时', { recoverable: false });
      return;
    }

    let sb;
    try {
      sb = ms.addSourceBuffer(mseImpl.mime);
      try { sb.mode = 'segments'; } catch {}
    } catch (err) {
      try { abort.abort(); } catch {}
      startHls('fallback', 'addSourceBuffer 失败 (' + (err && err.message ? err.message : mseImpl.mime) + ')', { recoverable: false });
      return;
    }

    const queue = [];
    let trimming = false;
    const drain = () => {
      if (abort.signal.aborted || sb.updating || ms.readyState !== 'open') return;
      if (queue.length === 0) {
        // Only trim old history strictly behind currentTime when idle and safely buffered.
        if (video.buffered.length > 0 && !trimming) {
          const start = video.buffered.start(0);
          const end = video.buffered.end(video.buffered.length - 1);
          const trimEnd = video.currentTime - 25;
          if (video.currentTime - start > 50 && trimEnd > start + 1 && end - video.currentTime > 1.8) {
            try {
              trimming = true;
              sb.remove(start, trimEnd);
            } catch { trimming = false; }
          }
        }
        return;
      }
      // Merge small pending chunks to minimize appendBuffer calls.
      let chunk = queue.shift();
      if (queue.length > 0) {
        let total = chunk.byteLength;
        const batch = [chunk];
        while (queue.length > 0 && total < 512 * 1024) {
          const next = queue.shift();
          batch.push(next);
          total += next.byteLength;
        }
        const merged = new Uint8Array(total);
        let offset = 0;
        for (const item of batch) { merged.set(item, offset); offset += item.byteLength; }
        chunk = merged;
      }
      try {
        sb.appendBuffer(chunk);
      } catch (err) {
        if (err && err.name === 'QuotaExceededError' && video.buffered.length > 0) {
          const start = video.buffered.start(0);
          const trimEnd = video.currentTime - 2;
          if (trimEnd > start + 0.5) {
            // Never remove buffered media at or after currentTime.
            queue.unshift(chunk);
            try {
              trimming = true;
              sb.remove(start, trimEnd);
            } catch { trimming = false; }
          } else if (video.paused) {
            // Paused near the front of the buffer: keep future buffer intact and resume live on play.
            queue.length = 0;
            pausedQuotaDropped = true;
            try { abort.abort(); } catch {}
            statusEl.textContent = '已暂停（缓冲已满，继续播放将自动接续最新直播）';
          } else {
            queue.length = 0;
            try { abort.abort(); } catch {}
          }
        }
      }
    };

    sb.addEventListener('updateend', () => {
      trimming = false;
      if (video.buffered.length > 0) {
        const start = video.buffered.start(0);
        const end = video.buffered.end(video.buffered.length - 1);
        if (lastBufEnd !== null) {
          const step = end - lastBufEnd;
          if (step > segDur + 0.35 && step <= 6.0) {
            segDur = Math.min(5.0, step);
          }
        }
        lastBufEnd = end;
        if (!mseStarted) {
          if (end - start >= Math.min(1.0, segDur * 0.45)) {
            mseStarted = true;
            try { video.currentTime = Math.max(start, end - safeTargetLag()); } catch {}
            if (!userPaused) video.play().catch(() => { statusEl.textContent = '低延迟流已就绪，请点画面播放'; });
          }
        } else if (!userPaused && video.readyState < 3) {
          if (jumpAcrossSmallGap(false)) video.play().catch(() => {});
        }
      }
      drain();
    });

    const reader = response.body.getReader();
    try {
      while (!abort.signal.aborted) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          queue.push(value);
          if (queue.length > 160) {
            // Decoder stalled behind live edge; reconnect cleanly on next keyframe instead of slicing raw MP4 bytes.
            break;
          }
          drain();
        }
      }
    } catch {}
    if (!abort.signal.aborted && activeMode === 'fmp4' && !pausedQuotaDropped && gen === modeGen) {
      statusEl.textContent = '流已重建，正在重新连接低延迟流…';
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (activeMode === 'fmp4' && gen === modeGen) void startLowLatency(0);
      }, 700);
    }
  }

  function connectEvents() {
    if (typeof EventSource !== 'function') return;
    if (esReconnectTimer) { clearTimeout(esReconnectTimer); esReconnectTimer = null; }
    try { if (es) { es.close(); es = null; } } catch {}
    try {
      const nextEs = new EventSource(eventsUrl);
      es = nextEs;
      nextEs.addEventListener('ready', () => {
        if (activeMode === 'fmp4' && reconnectTimer && !pausedQuotaDropped) {
          clearTimeout(reconnectTimer);
          reconnectTimer = null;
          void startLowLatency(0);
        }
      });
      nextEs.addEventListener('reload', () => {
        if (activeMode === 'fmp4' || (!manualHls && autoFallbackRecoverable)) {
          void startLowLatency(0);
        } else {
          startHls('reload');
        }
      });
      nextEs.onerror = () => {
        if (es !== nextEs) return;
        if (nextEs.readyState === EventSource.CLOSED && document.visibilityState === 'visible') {
          try { nextEs.close(); } catch {}
          es = null;
          if (!esReconnectTimer) {
            esReconnectTimer = setTimeout(() => {
              esReconnectTimer = null;
              if (document.visibilityState === 'visible' && (!es || es.readyState === EventSource.CLOSED)) {
                connectEvents();
              }
            }, 1500);
          }
        }
      };
    } catch {}
  }
  connectEvents();

  // Burst-aware low-latency live-edge pacer for fMP4 MSE mode:
  // tracks the trough (minimum remaining buffer across a full segment period) so normal
  // 2-3s segment bursts never trigger false seeks or drain the buffer into a stall.
  setInterval(() => {
    if (activeMode !== 'fmp4' || video.paused || video.buffered.length === 0) return;
    const start = video.buffered.start(0);
    const end = video.buffered.end(video.buffered.length - 1);
    if (video.currentTime < start - 0.05) {
      try { video.currentTime = start + 0.02; } catch {}
    } else {
      jumpAcrossSmallGap(false);
    }
    const lag = end - video.currentTime;
    if (!Number.isFinite(lag)) return;
    const now = Date.now();
    const windowMs = Math.max(6000, (segDur * 2 + 1.5) * 1000);
    lagSamples.push({ t: now, lag });
    while (lagSamples.length > 1 && now - lagSamples[0].t > windowMs) lagSamples.shift();

    const spanMs = lagSamples.length > 1 ? now - lagSamples[0].t : 0;
    let minLag = lag;
    for (const s of lagSamples) if (s.lag < minLag) minLag = s.lag;

    if (spanMs >= Math.max(4500, segDur * 1600)) {
      if (minLag > headroom + 3.5) {
        try { video.currentTime = Math.max(start, end - safeTargetLag()); } catch {}
        video.playbackRate = 1;
        lagSamples = [];
      } else if (minLag > headroom + 1.2 && lag > headroom + 1.4) {
        video.playbackRate = 1.03;
      } else if (minLag <= headroom + 0.5 || lag < headroom + 0.6) {
        video.playbackRate = 1;
      }
    } else if (lag > segDur + headroom + 4.0) {
      try { video.currentTime = Math.max(start, end - safeTargetLag()); } catch {}
      video.playbackRate = 1;
      lagSamples = [];
    } else if (lag < headroom + 0.5) {
      video.playbackRate = 1;
    }
    const suffix = video.playbackRate > 1.01 ? '（平滑追赶）' : '';
    statusEl.textContent = '低延迟播放中 · 缓冲 ' + Math.max(0, lag).toFixed(1) + 's' + suffix;
  }, 400);

  function readTelemetry() {
    let pdtMs = null;
    if (activeMode === 'hls' && typeof video.getStartDate === 'function') {
      try {
        const start = video.getStartDate();
        if (start && Number.isFinite(start.getTime()) && Number.isFinite(video.currentTime)) {
          pdtMs = start.getTime() + video.currentTime * 1000;
        }
      } catch {}
    }
    let seekableLagSeconds = null;
    try {
      const ranges = activeMode === 'fmp4' ? video.buffered : video.seekable;
      if (ranges && ranges.length > 0 && Number.isFinite(video.currentTime)) {
        const end = ranges.end(ranges.length - 1);
        if (Number.isFinite(end)) seekableLagSeconds = Math.max(0, end - video.currentTime);
      }
    } catch {}
    const state = video.paused ? 'paused' : (video.readyState < 3 ? 'buffering' : 'playing');
    const mediaTimeSeconds = activeMode === 'fmp4' && Number.isFinite(video.currentTime) ? video.currentTime : null;
    return { mode: activeMode, state, pdtMs, seekableLagSeconds, mediaTimeSeconds };
  }

  function sendTelemetry() {
    const payload = readTelemetry();
    if (payload.pdtMs === null && payload.seekableLagSeconds === null) return;
    fetch(telemetryUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      keepalive: true,
    }).catch(() => {});
  }

  function sendBye() {
    cleanupMse();
    if (esReconnectTimer) { clearTimeout(esReconnectTimer); esReconnectTimer = null; }
    try { if (es) { es.close(); es = null; } } catch {}
    try {
      if (navigator.sendBeacon) {
        navigator.sendBeacon(telemetryUrl, new Blob([JSON.stringify({ event: 'bye' })], { type: 'application/json' }));
      }
    } catch {}
  }

  function onResumeVisible() {
    if (document.visibilityState !== 'visible') return;
    if (!es || es.readyState === EventSource.CLOSED) connectEvents();
    if (activeMode === 'fmp4') {
      if (!mseAbort && !userPaused && !pausedQuotaDropped) {
        void startLowLatency(0);
        return;
      }
      if (video.buffered.length > 0) {
        const end = video.buffered.end(video.buffered.length - 1);
        if (end - video.currentTime > segDur + headroom + 2.0) {
          try { video.currentTime = Math.max(video.buffered.start(0), end - safeTargetLag()); } catch {}
          lagSamples = [];
        }
      }
    }
  }

  window.addEventListener('pagehide', sendBye);
  window.addEventListener('beforeunload', sendBye);
  window.addEventListener('pageshow', onResumeVisible);
  document.addEventListener('visibilitychange', onResumeVisible);

  setInterval(sendTelemetry, 1000);
  video.addEventListener('play', () => {
    userPaused = false;
    if (pausedQuotaDropped && activeMode === 'fmp4') {
      pausedQuotaDropped = false;
      void startLowLatency(0);
    }
  });
  video.addEventListener('playing', () => {
    userPaused = false;
    if (pausedQuotaDropped && activeMode === 'fmp4') {
      pausedQuotaDropped = false;
      void startLowLatency(0);
      return;
    }
    if (activeMode === 'fmp4' && video.buffered.length > 0) {
      const end = video.buffered.end(video.buffered.length - 1);
      if (Number.isFinite(end) && end - video.currentTime > segDur + headroom + 2.5) {
        try { video.currentTime = Math.max(video.buffered.start(0), end - safeTargetLag()); } catch {}
        lagSamples = [];
      }
    } else if (activeMode === 'hls') {
      statusEl.textContent = lastFallbackDetail ? ('HLS 播放中（低延迟回退：' + lastFallbackDetail + '）') : 'HLS 播放中';
    }
    sendTelemetry();
  });
  video.addEventListener('pause', () => { userPaused = true; if (!pausedQuotaDropped) statusEl.textContent = '已暂停'; sendTelemetry(); });
  video.addEventListener('waiting', () => {
    if (activeMode === 'fmp4' && mseStarted && !userPaused) {
      if (!jumpAcrossSmallGap(true)) {
        video.playbackRate = 1;
        headroom = Math.min(1.8, headroom + 0.35);
      }
    }
    statusEl.textContent = '正在缓冲…';
    sendTelemetry();
  });
  video.addEventListener('seeked', sendTelemetry);

  modeBtn.addEventListener('click', () => {
    if (activeMode === 'fmp4') startHls('manual');
    else void startLowLatency(0);
  });

  if (typeof video.webkitShowPlaybackTargetPicker === 'function') {
    airplayBtn.hidden = false;
    airplayBtn.addEventListener('click', () => {
      if (activeMode !== 'hls') startHls('airplay');
      try { video.webkitShowPlaybackTargetPicker(); } catch (err) { statusEl.textContent = '无法唤起隔空播放：' + err; }
    });
  }

  reloadBtn.addEventListener('click', () => {
    if (activeMode === 'fmp4') {
      if (!pausedQuotaDropped && video.buffered.length > 0) {
        const end = video.buffered.end(video.buffered.length - 1);
        if (Number.isFinite(end) && end - video.currentTime > safeTargetLag() + 0.6) {
          try { video.currentTime = Math.max(video.buffered.start(0), end - safeTargetLag()); } catch {}
          lagSamples = [];
          video.play().catch(() => {});
          sendTelemetry();
          return;
        }
      }
      void startLowLatency(0);
      return;
    }
    try {
      if (video.seekable && video.seekable.length > 0) {
        const liveEnd = video.seekable.end(video.seekable.length - 1);
        if (Number.isFinite(liveEnd) && liveEnd - video.currentTime > 3) {
          video.currentTime = Math.max(video.seekable.start(0), liveEnd - 2.5);
          video.play().catch(() => {});
          statusEl.textContent = '已跳至最新直播';
          sendTelemetry();
          return;
        }
      }
    } catch {}
    startHls('reload');
  });

  copyBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(hlsUrl);
      statusEl.textContent = '已复制 HLS 地址';
    } catch {
      prompt('请手动复制 HLS 地址：', hlsUrl);
    }
  });

  video.addEventListener('error', () => {
    if (attachingMse) return;
    if (activeMode === 'fmp4') {
      const err = video.error;
      const detail = err ? ('播放器错误 code=' + err.code + (err.message ? ' ' + err.message : '')) : '播放器错误';
      startHls('fallback', detail, { recoverable: false });
    } else {
      statusEl.textContent = '播放受阻，可点击「追回最新直播」或复制地址到支持 HLS 的播放器。';
    }
  });

  void startLowLatency(0);
})();
</script>
</body>
</html>`
}
