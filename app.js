(() => {
  "use strict";

  const STORAGE_KEYS = {
    VOCAB: "g3_dictation_vocab_v1",
    MISTAKES: "g3_dictation_mistakes_v1",
    HISTORY: "g3_dictation_history_v1",
    SETTINGS: "g3_dictation_settings_v1",
  };

  // 极短静音 WAV，用于在用户手势同步栈内解锁移动端 Safari 唯一的共享 Audio 元素
  const SILENT_WAV_DATA_URI =
    "data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA";

  // ================= 数据与状态 =================

  function clone(obj) {
    return JSON.parse(JSON.stringify(obj));
  }

  function loadVocab() {
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.VOCAB);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && Array.isArray(parsed.lessons) && parsed.lessons.length) {
          return parsed;
        }
      }
    } catch (_) {}
    return clone(window.DEFAULT_VOCAB_DATA);
  }

  function loadJson(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      if (raw) return JSON.parse(raw);
    } catch (_) {}
    return fallback;
  }

  const state = {
    vocab: loadVocab(),
    mistakes: loadJson(STORAGE_KEYS.MISTAKES, {}),
    history: loadJson(STORAGE_KEYS.HISTORY, []),
    settings: Object.assign(
      {
        repeatCount: 2,
        speechRate: 0.96,
        autoDelay: 0, // 0 = 手动切下一词；>0 = 读完停顿 N 秒自动播下一个词
        showCharCount: true,
        enableChime: true,
      },
      loadJson(STORAGE_KEYS.SETTINGS, {})
    ),

    // 选课状态
    selectedLessonIds: new Set(["L01"]),
    sourceFilter: "all", // all | textbook | teacher
    orderMode: "sequential", // sequential | random
    writeMode: "paper", // paper | canvas

    // 词语总表状态
    vocabSearch: "",
    vocabSourceFilter: "all",
    editMode: false,

    // 当前听写会话（统一采用：整组听写 → 听完统一批改）
    session: null,
    // session = {
    //   id, title, lessonIds, writeMode,
    //   items: [{ ...word, lessonId, lessonLabel, lessonTitle, status: 'pending'|'right'|'wrong', revealed: false, pinyinShown: false, snapshots: [], strokesData: [] }],
    //   index: 0,
    //   finished: false,
    //   savedToHistory: false,
    //   historyId: null,
    // }
  };

  // 音频播放与自动连播状态（全局复用唯一 Audio 元素，兼容 iOS/iPadOS Safari 异步自动连播）
  let playbackToken = 0;
  let sharedAudioEl = null;
  let audioUnlocked = false;
  let activePlaybackCleanup = null;
  let isSpeakingWord = false;
  let autoTimerId = null;
  let autoTimerPaused = false;
  let autoTimerRemainingMs = 0;
  let autoTimerTotalMs = 0;
  let autoTimerLastTick = 0;
  let audioCtx = null;

  // 手写画布状态
  let canvasCells = []; // [{ canvas, ctx, size, strokes: [points[]], drawing: false }]
  let globalStrokeOrder = []; // cellIndex stack for global undo

  // ================= 工具函数 =================

  const $ = (id) => document.getElementById(id);

  function saveVocab() {
    localStorage.setItem(STORAGE_KEYS.VOCAB, JSON.stringify(state.vocab));
  }

  function saveMistakes() {
    localStorage.setItem(STORAGE_KEYS.MISTAKES, JSON.stringify(state.mistakes));
  }

  function saveHistory() {
    localStorage.setItem(STORAGE_KEYS.HISTORY, JSON.stringify(state.history.slice(0, 40)));
  }

  function saveSettings() {
    localStorage.setItem(STORAGE_KEYS.SETTINGS, JSON.stringify(state.settings));
  }

  function showToast(msg) {
    const el = $("toast");
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(showToast._tid);
    showToast._tid = setTimeout(() => el.classList.add("hidden"), 2400);
  }

  function getMistakeKey(item) {
    return `${item.lessonId}::${item.word}`;
  }

  function normalizePinyinForSearch(str) {
    return String(str || "")
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/ü/g, "v");
  }

  function computeStats() {
    let tb = 0;
    let tc = 0;
    for (const l of state.vocab.lessons) {
      for (const w of l.words) {
        if (w.source === "textbook") tb++;
        else tc++;
      }
    }
    return {
      lessons: state.vocab.lessons.length,
      textbook: tb,
      teacher: tc,
      total: tb + tc,
      mistakes: Object.keys(state.mistakes).length,
    };
  }

  function getLessonLastScore(lessonId) {
    for (const h of state.history) {
      if (Array.isArray(h.lessonIds) && h.lessonIds.length === 1 && h.lessonIds[0] === lessonId) {
        return h.rate;
      }
    }
    return null;
  }

  function shuffle(arr) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  function formatPageLabel(page) {
    const p = String(page || "");
    if (p.includes("页眉")) return `第${p.replace("页眉", "")}页页眉`;
    if (p.includes("底部")) return `第${p.replace("底部", "")}页底部`;
    return `第${p}页`;
  }

  function escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // ================= 提示音与语音引擎 =================

  function getSharedAudio() {
    if (!sharedAudioEl) {
      sharedAudioEl = new Audio();
      sharedAudioEl.preload = "auto";
      sharedAudioEl.playsInline = true;
    }
    return sharedAudioEl;
  }

  // 在用户点击手势的同步调用栈内解锁唯一共享 Audio 元素与 WebAudio 上下文
  function unlockSharedAudio(forceSilentUnlock = false) {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (Ctx) {
        if (!audioCtx) audioCtx = new Ctx();
        if (audioCtx.state === "suspended") {
          audioCtx.resume().catch(() => {});
        }
      }
    } catch (_) {}

    const audio = getSharedAudio();
    if (audioUnlocked) return;
    if (!forceSilentUnlock && isSpeakingWord) return;

    try {
      audio.muted = true;
      audio.src = SILENT_WAV_DATA_URI;
      const p = audio.play();
      if (p && typeof p.then === "function") {
        p.then(() => {
          // 仅当还没有被真实词语音频接管时才暂停静音占位
          if (audio.src === SILENT_WAV_DATA_URI) {
            audio.pause();
            audio.muted = false;
          }
          audioUnlocked = true;
        }).catch(() => {
          if (audio.src === SILENT_WAV_DATA_URI) {
            audio.muted = false;
          }
        });
      } else {
        if (audio.src === SILENT_WAV_DATA_URI) {
          audio.pause();
          audio.muted = false;
        }
        audioUnlocked = true;
      }
    } catch (_) {
      audio.muted = false;
    }
  }

  function playChime() {
    if (!state.settings.enableChime) return;
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      if (!audioCtx) audioCtx = new Ctx();
      if (audioCtx.state === "suspended") audioCtx.resume().catch(() => {});
      const now = audioCtx.currentTime;
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(660, now);
      osc.frequency.exponentialRampToValueAtTime(880, now + 0.11);
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.exponentialRampToValueAtTime(0.11, now + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.24);
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start(now);
      osc.stop(now + 0.25);
    } catch (_) {}
  }

  function stopAudioAndTimer() {
    playbackToken++;
    isSpeakingWord = false;
    if (activePlaybackCleanup) {
      const fn = activePlaybackCleanup;
      activePlaybackCleanup = null;
      try {
        fn();
      } catch (_) {}
    }
    if (sharedAudioEl) {
      try {
        sharedAudioEl.onended = null;
        sharedAudioEl.onerror = null;
        sharedAudioEl.onloadedmetadata = null;
        sharedAudioEl.onplay = null;
        sharedAudioEl.pause();
      } catch (_) {}
    }
    if ("speechSynthesis" in window) {
      try {
        window.speechSynthesis.cancel();
      } catch (_) {}
    }
    clearAutoTimer();
    const btn = $("btnReplayWord");
    if (btn) btn.classList.remove("playing");
    const label = $("speakerLabel");
    if (label) label.textContent = "点击重读";
  }

  function clearAutoTimer() {
    if (autoTimerId) {
      clearInterval(autoTimerId);
      autoTimerId = null;
    }
    autoTimerPaused = false;
    autoTimerRemainingMs = 0;
    autoTimerTotalMs = 0;
    const wrap = $("autoTimerWrap");
    if (wrap) {
      wrap.classList.add("hidden");
      wrap.classList.remove("paused");
    }
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function speakViaWebSpeech(wordText, rate, token) {
    return new Promise((resolve) => {
      if (token !== playbackToken || !("speechSynthesis" in window)) {
        resolve();
        return;
      }
      let settled = false;
      let watchdogId = null;

      const finish = () => {
        if (settled) return;
        settled = true;
        if (watchdogId) {
          clearTimeout(watchdogId);
          watchdogId = null;
        }
        if (activePlaybackCleanup === finish) activePlaybackCleanup = null;
        resolve();
      };
      activePlaybackCleanup = finish;

      // 安全超时兜底：防止部分浏览器或无语音引擎环境下 speechSynthesis 永不触发 onend
      const charLen = Math.max(1, String(wordText || "").length);
      const safeMs = Math.max(2000, Math.min(6000, Math.ceil((charLen * 480 + 1100) / Math.max(0.7, rate))));
      watchdogId = setTimeout(finish, safeMs);

      try {
        window.speechSynthesis.cancel();
        const utter = new SpeechSynthesisUtterance(wordText);
        utter.lang = "zh-CN";
        utter.rate = Math.max(0.65, Math.min(1.2, rate * 0.92));
        const voices = window.speechSynthesis.getVoices() || [];
        const zhVoice =
          voices.find((v) => /zh[-_]CN/i.test(v.lang) && /Ting|Xiaoxiao|Mei|Google/i.test(v.name)) ||
          voices.find((v) => /zh[-_]CN/i.test(v.lang)) ||
          voices.find((v) => /^zh/i.test(v.lang));
        if (zhVoice) utter.voice = zhVoice;
        utter.onend = finish;
        utter.onerror = finish;
        window.speechSynthesis.speak(utter);
      } catch (_) {
        finish();
      }
    });
  }

  function playSingleWordAudio(wordObj, token) {
    return new Promise((resolve) => {
      if (token !== playbackToken) {
        resolve();
        return;
      }
      const rate = Number(state.settings.speechRate) || 0.96;

      if (wordObj.audio) {
        const audio = getSharedAudio();
        let settled = false;
        let watchdogId = null;

        const clearWatchdog = () => {
          if (watchdogId) {
            clearTimeout(watchdogId);
            watchdogId = null;
          }
        };

        const cleanupListeners = () => {
          audio.onended = null;
          audio.onerror = null;
          audio.onloadedmetadata = null;
          audio.onplay = null;
        };

        const done = (fallback) => {
          if (settled) return;
          settled = true;
          clearWatchdog();
          cleanupListeners();
          if (activePlaybackCleanup === abort) activePlaybackCleanup = null;
          if (fallback && token === playbackToken) {
            speakViaWebSpeech(wordObj.word, rate, token).then(resolve);
          } else {
            resolve();
          }
        };

        const abort = () => {
          try {
            audio.pause();
          } catch (_) {}
          done(false);
        };
        activePlaybackCleanup = abort;

        const armWatchdog = (ms) => {
          clearWatchdog();
          watchdogId = setTimeout(() => {
            try {
              audio.pause();
            } catch (_) {}
            done(false);
          }, ms);
        };

        // 兜底超时：防止音频卡死导致自动连播循环挂起
        armWatchdog(6000);

        const updateWatchdogFromDuration = () => {
          if (settled || token !== playbackToken) return;
          if (Number.isFinite(audio.duration) && audio.duration > 0) {
            const expectedMs = Math.ceil((audio.duration / Math.max(0.5, rate)) * 1000) + 2200;
            armWatchdog(Math.max(3200, Math.min(12000, expectedMs)));
          }
        };

        audio.muted = false;
        audio.defaultPlaybackRate = rate;
        audio.playbackRate = rate;

        audio.onloadedmetadata = () => {
          audio.playbackRate = rate;
          updateWatchdogFromDuration();
        };
        audio.onplay = () => {
          audioUnlocked = true;
          audio.playbackRate = rate;
          updateWatchdogFromDuration();
        };
        audio.onended = () => done(false);
        audio.onerror = () => done(true);

        try {
          const targetHref = new URL(wordObj.audio, window.location.href).href;
          if (audio.src !== targetHref) {
            audio.src = wordObj.audio;
            audio.load();
          } else {
            try {
              audio.currentTime = 0;
            } catch (_) {}
            updateWatchdogFromDuration();
          }
          audio.playbackRate = rate;
          const p = audio.play();
          if (p && typeof p.then === "function") {
            p.then(() => {
              audioUnlocked = true;
            }).catch(() => done(true));
          }
        } catch (_) {
          done(true);
        }
      } else {
        speakViaWebSpeech(wordObj.word, rate, token).then(resolve);
      }
    });
  }

  // 在词表或错词本里点一下快速听一遍
  async function quickPlayWord(wordObj) {
    stopAudioAndTimer();
    const token = playbackToken;
    await playSingleWordAudio(wordObj, token);
  }

  function updateIdleAudioStatus() {
    const status = $("audioStatus");
    if (!status || !state.session || state.session.finished) return;
    const isLast = state.session.index === state.session.items.length - 1;
    const writeHint = state.session.writeMode === "canvas" ? "请在下方田字格手写" : "请在本子上写下这个词";
    if (state.settings.autoDelay > 0) {
      if (autoTimerId) {
        if (autoTimerPaused) {
          status.textContent = "已暂停倒计时，点击「继续计时」恢复自动连播，或直接点下方切词";
        } else {
          status.textContent = isLast
            ? `${writeHint}，倒计时结束将自动完成并进入批改`
            : `${writeHint}，倒计时结束将自动报下一个词`;
        }
      } else {
        status.textContent = "已暂停播报，点击上方「点击重读」继续听写与自动连播";
      }
    } else {
      status.textContent = isLast
        ? `${writeHint}，写好后点下方「全部听完，进入批改」`
        : `${writeHint}，写好后点下方「写好了，听下一个」`;
    }
  }

  // 听写教室按设定遍数朗读当前词
  async function speakCurrentSessionWord(withChime = false) {
    if (!state.session || state.session.finished) return;
    stopAudioAndTimer();
    const token = playbackToken;
    isSpeakingWord = true;

    const item = state.session.items[state.session.index];
    const repeats = Number(state.settings.repeatCount) || 2;

    const btn = $("btnReplayWord");
    const label = $("speakerLabel");
    const status = $("audioStatus");

    btn.classList.add("playing");

    if (withChime && state.settings.enableChime) {
      label.textContent = "准备播报…";
      status.textContent = `准备播报第 ${state.session.index + 1} 个词…`;
      // 在等待叮咚提示音期间先同步解锁全局 Audio 元素（适配 iOS Safari）
      unlockSharedAudio(true);
      playChime();
      await sleep(320);
      if (token !== playbackToken) return;
    }

    for (let i = 1; i <= repeats; i++) {
      if (token !== playbackToken) return;
      label.textContent = `正在读第 ${i}/${repeats} 遍`;
      status.textContent = `老师正在报第 ${state.session.index + 1} 个词（第 ${i}/${repeats} 遍）…`;
      await playSingleWordAudio(item, token);
      if (token !== playbackToken) return;
      if (i < repeats) {
        status.textContent = "停顿一下，准备再读一遍…";
        await sleep(1300);
      }
    }

    if (token !== playbackToken) return;
    isSpeakingWord = false;
    btn.classList.remove("playing");
    label.textContent = "点击重读";

    // 只要设置了自动连播间隔（>0秒），读完设定遍数后立即开始倒计时自动切词
    if (state.settings.autoDelay > 0 && state.session && !state.session.finished) {
      startAutoNextCountdown(state.settings.autoDelay);
    }
    updateIdleAudioStatus();
  }

  function formatCountdownText(secLeft, isLast, paused) {
    const base = isLast
      ? `${secLeft} 秒后自动完成并进入批改`
      : `${secLeft} 秒后自动播下一个词`;
    return paused ? `${base}（已暂停）` : base;
  }

  function startAutoNextCountdown(seconds) {
    clearAutoTimer();
    const sec = Number(seconds) || 0;
    if (!state.session || state.session.finished || sec <= 0) return;

    const sessionId = state.session.id;
    const wordIdx = state.session.index;
    const isLast = wordIdx === state.session.items.length - 1;

    autoTimerTotalMs = sec * 1000;
    autoTimerRemainingMs = autoTimerTotalMs;
    autoTimerPaused = false;
    autoTimerLastTick = Date.now();

    const wrap = $("autoTimerWrap");
    const txt = $("autoTimerText");
    const fill = $("autoTimerFill");
    const pauseBtn = $("btnPauseAuto");

    wrap.classList.remove("hidden", "paused");
    pauseBtn.textContent = "暂停计时";
    fill.style.width = "100%";
    txt.textContent = formatCountdownText(sec, isLast, false);

    autoTimerId = setInterval(() => {
      if (
        !state.session ||
        state.session.finished ||
        state.session.id !== sessionId ||
        state.session.index !== wordIdx
      ) {
        clearAutoTimer();
        return;
      }
      if (autoTimerPaused) {
        autoTimerLastTick = Date.now();
        return;
      }
      const now = Date.now();
      const delta = Math.max(0, now - autoTimerLastTick);
      autoTimerLastTick = now;
      autoTimerRemainingMs -= delta;

      const pct = Math.max(0, (autoTimerRemainingMs / autoTimerTotalMs) * 100);
      fill.style.width = `${pct}%`;
      const secLeft = Math.max(1, Math.ceil(autoTimerRemainingMs / 1000));
      txt.textContent = formatCountdownText(secLeft, isLast, false);

      if (autoTimerRemainingMs <= 0) {
        clearAutoTimer();
        advanceToNextWord();
      }
    }, 100);
  }

  function applyAutoDelay(seconds, { silent = false } = {}) {
    const val = Number(seconds) || 0;
    state.settings.autoDelay = val;
    saveSettings();
    syncAutoDelayUI();

    if (!silent) {
      showToast(val === 0 ? "已切换为手动切下一词" : `已开启自动连播：读完停 ${val} 秒自动切下一词`);
    }

    // 若当前正在听写教室且未结束，立即生效（未在朗读时马上启动/刷新/取消倒计时）
    const inPractice = $("view-practice").classList.contains("active");
    if (inPractice && state.session && !state.session.finished) {
      if (val > 0) {
        unlockSharedAudio(false);
      }
      if (!isSpeakingWord) {
        if (val > 0) {
          startAutoNextCountdown(val);
        } else {
          clearAutoTimer();
        }
        updateIdleAudioStatus();
      }
    }
  }

  // ================= 导航与顶部统计 =================

  function switchTab(tabName) {
    if (tabName !== "practice") {
      captureCurrentHandwriting();
      stopAudioAndTimer();
    }
    document.querySelectorAll(".nav-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.tab === tabName);
    });
    document.querySelectorAll(".view").forEach((v) => {
      v.classList.toggle("active", v.id === `view-${tabName}`);
    });
    if (tabName === "select") renderSelectView();
    if (tabName === "vocab") renderVocabView();
    if (tabName === "mistakes") renderMistakesView();
    if (tabName === "practice") renderPracticeView();
  }

  function refreshGlobalBadges() {
    const st = computeStats();
    $("statTotalWords").textContent = st.total;
    $("statTextbookWords").textContent = st.textbook;
    $("statTeacherWords").textContent = st.teacher;
    $("statMistakeWords").textContent = st.mistakes;
    $("brandSubtitle").textContent = `统编版（2025秋新版）· 课本${st.textbook}词 + 老师补充${st.teacher}词`;

    const badge = $("mistakeBadge");
    if (st.mistakes > 0) {
      badge.textContent = st.mistakes;
      badge.classList.remove("hidden");
    } else {
      badge.classList.add("hidden");
    }

    const dot = $("activeSessionDot");
    if (state.session && !state.session.finished) {
      dot.classList.remove("hidden");
    } else {
      dot.classList.add("hidden");
    }
  }

  function syncWriteModeUI() {
    const el = $("writeMode");
    if (!el) return;
    el.querySelectorAll("button").forEach((b) => {
      b.classList.toggle("active", b.dataset.value === state.writeMode);
    });
  }

  function syncAutoDelayUI() {
    const val = String(state.settings.autoDelay);
    ["homeAutoDelay", "setAutoDelay"].forEach((id) => {
      const el = $(id);
      if (!el) return;
      el.querySelectorAll("button").forEach((b) => {
        b.classList.toggle("active", String(b.dataset.val) === val);
      });
    });

    const bar = $("autoControlBar");
    const sub = $("autoControlSub");
    if (bar && sub) {
      const sec = Number(state.settings.autoDelay) || 0;
      bar.classList.toggle("auto-active", sec > 0);
      sub.textContent = sec > 0 ? `当前：读完 ${sec} 秒自动切词` : "当前：手动切下一词";
    }
  }

  function syncSettingsUI() {
    const setSeg = (id, val) => {
      const el = $(id);
      if (!el) return;
      el.querySelectorAll("button").forEach((b) => {
        b.classList.toggle("active", String(b.dataset.val) === String(val));
      });
    };
    setSeg("setRepeatCount", state.settings.repeatCount);
    setSeg("setSpeechRate", state.settings.speechRate);
    syncAutoDelayUI();
    syncWriteModeUI();
    $("chkShowCharCount").checked = !!state.settings.showCharCount;
    $("chkEnableChime").checked = !!state.settings.enableChime;
  }

  // ================= 视图 1：选课听写 =================

  function collectWordsForLessons(lessonIds, sourceFilter) {
    const out = [];
    for (const lesson of state.vocab.lessons) {
      if (!lessonIds.includes(lesson.id)) continue;
      for (const w of lesson.words) {
        if (sourceFilter !== "all" && w.source !== sourceFilter) continue;
        out.push({
          ...w,
          lessonId: lesson.id,
          lessonLabel: lesson.label,
          lessonTitle: lesson.title,
        });
      }
    }
    return out;
  }

  function buildSelectionTitle(ids) {
    if (ids.length === 1) {
      const firstLesson = state.vocab.lessons.find((l) => l.id === ids[0]);
      if (firstLesson) return `${firstLesson.label}《${firstLesson.title}》`;
    }
    // 如果刚好完整选中某一个单元，显示该单元名
    const unitsMap = new Map();
    for (const l of state.vocab.lessons) {
      if (!unitsMap.has(l.unit)) unitsMap.set(l.unit, []);
      unitsMap.get(l.unit).push(l.id);
    }
    const selectedSet = new Set(ids);
    const matchedUnits = [];
    for (const [unitName, unitIds] of unitsMap.entries()) {
      if (unitIds.every((uid) => selectedSet.has(uid))) {
        matchedUnits.push({ unitName, count: unitIds.length });
      }
    }
    const matchedTotal = matchedUnits.reduce((acc, u) => acc + u.count, 0);
    if (matchedUnits.length === 1 && matchedTotal === ids.length) {
      return `${matchedUnits[0].unitName}（共 ${ids.length} 课）`;
    }
    if (matchedUnits.length > 1 && matchedTotal === ids.length && matchedUnits.length <= 3) {
      return `${matchedUnits.map((u) => u.unitName).join(" + ")}（${ids.length} 课）`;
    }
    return `组合听写（已选 ${ids.length} 课）`;
  }

  function renderSelectView() {
    refreshGlobalBadges();
    syncWriteModeUI();
    syncAutoDelayUI();

    const unitsMap = new Map();
    for (const lesson of state.vocab.lessons) {
      if (!unitsMap.has(lesson.unit)) unitsMap.set(lesson.unit, []);
      unitsMap.get(lesson.unit).push(lesson);
    }

    const container = $("unitLessonsContainer");
    container.innerHTML = "";

    for (const [unitName, lessons] of unitsMap.entries()) {
      const block = document.createElement("div");
      block.className = "unit-block";

      const head = document.createElement("div");
      head.className = "unit-header";
      head.innerHTML = `
        <div class="unit-title">${escapeHtml(unitName)}</div>
        <button type="button" class="ghost-btn unit-toggle-btn"></button>
      `;
      const unitToggleBtn = head.querySelector(".unit-toggle-btn");
      const refreshUnitToggleLabel = () => {
        const allSelected = lessons.every((l) => state.selectedLessonIds.has(l.id));
        unitToggleBtn.textContent = allSelected ? "取消本单元" : "全选本单元";
      };
      refreshUnitToggleLabel();

      unitToggleBtn.addEventListener("click", () => {
        const allSelected = lessons.every((l) => state.selectedLessonIds.has(l.id));
        if (allSelected) {
          lessons.forEach((l) => state.selectedLessonIds.delete(l.id));
        } else {
          lessons.forEach((l) => state.selectedLessonIds.add(l.id));
        }
        renderSelectView();
      });

      const grid = document.createElement("div");
      grid.className = "lessons-grid";

      for (const lesson of lessons) {
        const tbCnt = lesson.words.filter((w) => w.source === "textbook").length;
        const tcCnt = lesson.words.filter((w) => w.source === "teacher").length;
        const isSelected = state.selectedLessonIds.has(lesson.id);
        const lastScore = getLessonLastScore(lesson.id);

        const card = document.createElement("div");
        card.className = `lesson-card${isSelected ? " selected" : ""}`;
        card.innerHTML = `
          <div class="lesson-card-top">
            <label class="lesson-check-wrap">
              <input type="checkbox" class="lesson-checkbox" ${isSelected ? "checked" : ""} />
              <div>
                <div class="lesson-label-row">
                  <span class="lesson-code">${escapeHtml(lesson.label)}</span>
                  <span class="lesson-page">${escapeHtml(formatPageLabel(lesson.page))}</span>
                </div>
                <div class="lesson-name">${escapeHtml(lesson.title)}</div>
              </div>
            </label>
          </div>
          <div class="lesson-counts">
            ${tbCnt > 0 ? `<span class="cnt-tag tb">课本 ${tbCnt}</span>` : ""}
            ${tcCnt > 0 ? `<span class="cnt-tag tc">老师补充 ${tcCnt}</span>` : ""}
            ${lastScore !== null ? `<span class="cnt-tag score">上次 ${lastScore}%</span>` : ""}
          </div>
          <div class="lesson-card-foot">
            <button type="button" class="card-preview-btn">查看词语 (${lesson.words.length})</button>
            <button type="button" class="card-start-btn">▶ 直接听这课</button>
          </div>
        `;

        const cb = card.querySelector(".lesson-checkbox");
        cb.addEventListener("change", () => {
          if (cb.checked) state.selectedLessonIds.add(lesson.id);
          else state.selectedLessonIds.delete(lesson.id);
          card.classList.toggle("selected", cb.checked);
          refreshUnitToggleLabel();
          updateLaunchBar();
        });

        card.querySelector(".card-preview-btn").addEventListener("click", () => {
          // 跳转查看该课词语前重置筛选，确保目标课可见
          state.vocabSearch = "";
          state.vocabSourceFilter = "all";
          $("vocabSearchInput").value = "";
          $("vocabSourceFilter")
            .querySelectorAll("button")
            .forEach((b) => b.classList.toggle("active", b.dataset.value === "all"));
          switchTab("vocab");
          setTimeout(() => {
            const target = document.getElementById(`vocab-${lesson.id}`);
            if (target) target.scrollIntoView({ behavior: "smooth", block: "start" });
          }, 80);
        });

        card.querySelector(".card-start-btn").addEventListener("click", () => {
          const words = collectWordsForLessons([lesson.id], state.sourceFilter);
          if (!words.length) {
            showToast("本课在当前词源筛选下没有词语，请切换为“全部词语”");
            return;
          }
          startSession({
            title: `${lesson.label}《${lesson.title}》`,
            lessonIds: [lesson.id],
            words,
          });
        });

        grid.appendChild(card);
      }

      block.appendChild(head);
      block.appendChild(grid);
      container.appendChild(block);
    }

    updateLaunchBar();
  }

  function updateLaunchBar() {
    const ids = Array.from(state.selectedLessonIds);
    const words = collectWordsForLessons(ids, state.sourceFilter);
    const summaryEl = $("selectionSummary");
    const btn = $("btnStartSelected");
    const btnText = $("btnStartSelectedText");

    if (ids.length === 0) {
      summaryEl.textContent = "请勾选下方课文，或直接点击任意一课的“直接听这课”";
      btn.disabled = true;
      btnText.textContent = "开始听写";
    } else if (words.length === 0) {
      summaryEl.textContent = `已选 ${ids.length} 课，但在当前词源筛选下暂无词语`;
      btn.disabled = true;
      btnText.textContent = "无匹配词语";
    } else {
      const tb = words.filter((w) => w.source === "textbook").length;
      const tc = words.filter((w) => w.source === "teacher").length;
      summaryEl.textContent = `已选 ${ids.length} 课 · 共 ${words.length} 个词（课本 ${tb} + 老师补充 ${tc}）`;
      btn.disabled = false;
      btnText.textContent = `开始听写（${words.length} 词）`;
    }

    const mBtn = $("btnStartMistakesQuick");
    const mCount = Object.keys(state.mistakes).length;
    mBtn.textContent = mCount > 0 ? `🔥 专听错词本 (${mCount})` : "🔥 专听错词本";
    mBtn.disabled = mCount === 0;
  }

  // ================= 视图 2：听写教室 =================

  function startSession({ title, lessonIds, words }) {
    if (!words || !words.length) {
      showToast("没有可听写的词语");
      return;
    }
    const ordered = state.orderMode === "random" ? shuffle(words) : words.slice();
    state.session = {
      id: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      title,
      lessonIds: lessonIds || [],
      writeMode: state.writeMode,
      items: ordered.map((w) => ({
        id: w.id,
        word: w.word,
        pinyin: w.pinyin || "",
        source: w.source || "textbook",
        audio: w.audio || "",
        note: w.note || "",
        lessonId: w.lessonId,
        lessonLabel: w.lessonLabel,
        lessonTitle: w.lessonTitle,
        status: "pending", // pending | right | wrong
        revealed: false,
        pinyinShown: false,
        snapshots: [],
        strokesData: [],
      })),
      index: 0,
      finished: false,
      savedToHistory: false,
      historyId: null,
    };

    // 清除旧画布绑定标记，确保重听同一组词时画布彻底清空
    const grid = $("canvasGrid");
    if (grid) grid.dataset.boundKey = "";

    refreshGlobalBadges();
    switchTab("practice");
    speakCurrentSessionWord(true);
  }

  function renderPracticeView() {
    const emptyEl = $("practiceEmpty");
    const stageEl = $("practiceStage");
    const summaryEl = $("practiceSummary");

    if (!state.session) {
      emptyEl.classList.remove("hidden");
      stageEl.classList.add("hidden");
      summaryEl.classList.add("hidden");
      return;
    }

    emptyEl.classList.add("hidden");
    if (state.session.finished) {
      stageEl.classList.add("hidden");
      summaryEl.classList.remove("hidden");
      renderSummaryView();
      return;
    }

    summaryEl.classList.add("hidden");
    stageEl.classList.remove("hidden");

    const s = state.session;
    const item = s.items[s.index];
    const total = s.items.length;

    $("stageTitle").textContent = `${s.title} · 整组听写`;
    const pct = Math.round(((s.index + 1) / total) * 100);
    $("stageProgressFill").style.width = `${Math.max(4, pct)}%`;
    $("stageProgressText").textContent = `第 ${s.index + 1} / ${total} 词`;

    const toggleWriteBtn = $("btnToggleWriteMode");
    toggleWriteBtn.textContent = s.writeMode === "canvas" ? "📄 切回纸笔听写" : "✍️ 屏幕田字格手写";
    toggleWriteBtn.classList.toggle("active", s.writeMode === "canvas");

    syncAutoDelayUI();

    $("curLessonChip").textContent = `${item.lessonLabel}《${item.lessonTitle}》`;
    const srcChip = $("curSourceChip");
    srcChip.textContent = item.source === "textbook" ? "课本原有" : "老师补充";
    srcChip.className = `source-chip ${item.source}`;

    const charChip = $("curCharCountChip");
    charChip.textContent = `${Array.from(item.word).length} 个字`;
    charChip.classList.toggle("hidden", !state.settings.showCharCount);

    const modeChip = $("curWriteModeChip");
    modeChip.textContent = s.writeMode === "canvas" ? "✍️ 屏幕田字格手写" : "📄 纸笔听写";
    modeChip.className = `mode-chip${s.writeMode === "canvas" ? " canvas" : ""}`;

    // 若非正在朗读，保持状态文案干净同步
    if (!isSpeakingWord) {
      $("btnReplayWord").classList.remove("playing");
      $("speakerLabel").textContent = "点击重读";
      updateIdleAudioStatus();
    }

    // 拼音提示与偷看答案按钮
    const pyEl = $("curPinyinDisplay");
    const pyBtn = $("btnTogglePinyin");
    const peekBtn = $("btnPeekAnswer");
    const showPy = item.revealed || item.pinyinShown;
    pyEl.textContent = item.pinyin || "（暂无拼音）";
    pyEl.classList.toggle("hidden", !showPy);
    pyBtn.classList.toggle("hidden", item.revealed);
    pyBtn.textContent = item.pinyinShown ? "🙈 隐藏拼音" : "💡 看拼音提示";

    peekBtn.textContent = item.revealed ? "🙈 藏起答案" : "👁 偷看答案";
    peekBtn.classList.toggle("active", item.revealed);

    // 标准答案楷体田字格（仅在主动点击“偷看答案”时展示；纸笔模式默认绝不出现空白问号红框）
    const row = $("standardTianzigeRow");
    row.innerHTML = "";
    const chars = Array.from(item.word);
    $("answerBoard").classList.toggle("hidden", !item.revealed);

    if (item.revealed) {
      chars.forEach((ch) => {
        const box = document.createElement("div");
        const compactCls = s.writeMode === "canvas" ? " compact" : "";
        box.className = `tzg-box${compactCls}`;
        const span = document.createElement("span");
        span.className = "tzg-char";
        span.textContent = ch;
        box.appendChild(span);
        row.appendChild(box);
      });
    }

    const noteEl = $("curWordNote");
    if (item.revealed && item.note) {
      noteEl.textContent = `备注：${item.note}`;
      noteEl.classList.remove("hidden");
    } else {
      noteEl.classList.add("hidden");
    }

    // 屏幕田字格手写板区
    const hwPanel = $("handwritePanel");
    if (s.writeMode === "canvas") {
      hwPanel.classList.remove("hidden");
      initHandwriteCanvases(chars.length, item);
    } else {
      hwPanel.classList.add("hidden");
    }

    // 底部主操作按钮
    renderStageActions();
  }

  function renderStageActions() {
    const s = state.session;
    const isLast = s.index === s.items.length - 1;
    const wrap = $("stageActions");
    wrap.innerHTML = "";

    const prevBtn = document.createElement("button");
    prevBtn.type = "button";
    prevBtn.className = "ghost-btn";
    prevBtn.textContent = "← 上一个词";
    prevBtn.disabled = s.index === 0;
    prevBtn.addEventListener("click", goPrevWord);

    const nextBtn = document.createElement("button");
    nextBtn.type = "button";
    nextBtn.className = "primary-cta";
    nextBtn.textContent = isLast ? "✅ 全部听完，进入批改" : "写好了，听下一个 ▶";
    nextBtn.addEventListener("click", () => {
      unlockSharedAudio(false);
      advanceToNextWord();
    });

    wrap.append(prevBtn, nextBtn);
  }

  function goPrevWord() {
    if (!state.session || state.session.finished || state.session.index <= 0) return;
    clearAutoTimer();
    captureCurrentHandwriting();
    state.session.index--;
    renderPracticeView();
    speakCurrentSessionWord(false);
  }

  function advanceToNextWord() {
    if (!state.session || state.session.finished) return;
    clearAutoTimer();
    captureCurrentHandwriting();
    const item = state.session.items[state.session.index];
    if (item.status === "pending") item.status = "right";
    goNextOrFinish();
  }

  function goNextOrFinish() {
    const s = state.session;
    if (!s) return;
    if (s.index < s.items.length - 1) {
      s.index++;
      renderPracticeView();
      speakCurrentSessionWord(true);
    } else {
      stopAudioAndTimer();
      s.finished = true;
      // 整组听写默认先全标“写对”，在统一批改单里点错词即可标红收进错词本
      s.items.forEach((it) => {
        if (it.status === "pending") it.status = "right";
      });
      recordSessionHistory();
      refreshGlobalBadges();
      renderPracticeView();
    }
  }

  // ================= 屏幕田字格手写板 =================

  function drawTianzigeGuide(ctx, size) {
    ctx.save();
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, size, size);

    // 淡红虚线十字中线 + 对角线辅助
    ctx.strokeStyle = "#f1c4c0";
    ctx.lineWidth = 1.2;
    ctx.setLineDash([5, 5]);

    ctx.beginPath();
    ctx.moveTo(0, size / 2);
    ctx.lineTo(size, size / 2);
    ctx.moveTo(size / 2, 0);
    ctx.lineTo(size / 2, size);
    ctx.stroke();

    ctx.strokeStyle = "#f8dfdd";
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(size, size);
    ctx.moveTo(size, 0);
    ctx.lineTo(0, size);
    ctx.stroke();

    ctx.restore();
  }

  function redrawCanvasCell(cell) {
    const { ctx, size, strokes } = cell;
    drawTianzigeGuide(ctx, size);
    ctx.save();
    ctx.strokeStyle = "#1c2420";
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.lineWidth = Math.max(4.2, size * 0.042);

    for (const stroke of strokes) {
      if (!stroke.length) continue;
      ctx.beginPath();
      if (stroke.length === 1) {
        ctx.fillStyle = "#1c2420";
        ctx.arc(stroke[0].x, stroke[0].y, ctx.lineWidth * 0.5, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.moveTo(stroke[0].x, stroke[0].y);
        for (let i = 1; i < stroke.length; i++) {
          const prev = stroke[i - 1];
          const curr = stroke[i];
          const midX = (prev.x + curr.x) / 2;
          const midY = (prev.y + curr.y) / 2;
          ctx.quadraticCurveTo(prev.x, prev.y, midX, midY);
        }
        const last = stroke[stroke.length - 1];
        ctx.lineTo(last.x, last.y);
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  function initHandwriteCanvases(charCount, item) {
    const grid = $("canvasGrid");
    const key = `${state.session.id}::${state.session.index}::${item.word}`;
    if (grid.dataset.boundKey === key && canvasCells.length === charCount) {
      return;
    }

    grid.dataset.boundKey = key;
    grid.innerHTML = "";
    canvasCells = [];
    globalStrokeOrder = [];

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const cssSize = window.innerWidth <= 480 ? 108 : window.innerWidth <= 720 ? 124 : 148;

    for (let idx = 0; idx < charCount; idx++) {
      const cellEl = document.createElement("div");
      cellEl.className = "canvas-cell";

      const canvas = document.createElement("canvas");
      canvas.width = cssSize * dpr;
      canvas.height = cssSize * dpr;
      const ctx = canvas.getContext("2d");
      ctx.scale(dpr, dpr);

      // 若之前写过这个词（例如点了“上一个词”返回修改），还原之前的笔画
      const savedStrokes =
        item.strokesData && Array.isArray(item.strokesData[idx]) ? clone(item.strokesData[idx]) : [];

      const cellObj = {
        canvas,
        ctx,
        size: cssSize,
        strokes: savedStrokes,
        drawing: false,
      };
      if (savedStrokes.length) {
        savedStrokes.forEach(() => globalStrokeOrder.push(idx));
      }
      redrawCanvasCell(cellObj);

      const getPos = (ev) => {
        const rect = canvas.getBoundingClientRect();
        if (!rect.width || !rect.height) return { x: 0, y: 0 };
        return {
          x: ((ev.clientX - rect.left) / rect.width) * cssSize,
          y: ((ev.clientY - rect.top) / rect.height) * cssSize,
        };
      };

      canvas.addEventListener("pointerdown", (ev) => {
        ev.preventDefault();
        try {
          canvas.setPointerCapture(ev.pointerId);
        } catch (_) {}
        cellObj.drawing = true;
        const pt = getPos(ev);
        cellObj.strokes.push([pt]);
        globalStrokeOrder.push(idx);
        redrawCanvasCell(cellObj);
      });

      canvas.addEventListener("pointermove", (ev) => {
        if (!cellObj.drawing) return;
        ev.preventDefault();
        const pt = getPos(ev);
        const cur = cellObj.strokes[cellObj.strokes.length - 1];
        if (cur) {
          const last = cur[cur.length - 1];
          if (!last || Math.hypot(pt.x - last.x, pt.y - last.y) >= 1.5) {
            cur.push(pt);
            redrawCanvasCell(cellObj);
          }
        }
      });

      const endDraw = () => {
        cellObj.drawing = false;
      };
      canvas.addEventListener("pointerup", endDraw);
      canvas.addEventListener("pointercancel", endDraw);

      const clearBtn = document.createElement("button");
      clearBtn.type = "button";
      clearBtn.className = "canvas-cell-clear";
      clearBtn.title = "清空这一格";
      clearBtn.textContent = "×";
      clearBtn.addEventListener("click", () => {
        cellObj.strokes = [];
        globalStrokeOrder = globalStrokeOrder.filter((i) => i !== idx);
        redrawCanvasCell(cellObj);
      });

      const idxLabel = document.createElement("span");
      idxLabel.className = "canvas-cell-idx";
      idxLabel.textContent = `第${idx + 1}字`;

      cellEl.append(canvas, clearBtn, idxLabel);
      grid.appendChild(cellEl);
      canvasCells.push(cellObj);
    }
  }

  function captureCurrentHandwriting() {
    if (!state.session || state.session.finished || state.session.writeMode !== "canvas") return;
    const item = state.session.items[state.session.index];
    if (!item || !canvasCells.length) return;
    const grid = $("canvasGrid");
    const expectedKey = `${state.session.id}::${state.session.index}::${item.word}`;
    if (grid && grid.dataset.boundKey !== expectedKey) return;

    const hasAnyStroke = canvasCells.some((c) => c.strokes.length > 0);
    if (!hasAnyStroke) {
      item.snapshots = [];
      item.strokesData = [];
      return;
    }
    item.strokesData = canvasCells.map((c) => clone(c.strokes));
    item.snapshots = canvasCells.map((c) => c.canvas.toDataURL("image/png"));
  }

  // ================= 批改与总结页 =================

  function renderSummaryView() {
    const s = state.session;
    if (!s) return;

    const total = s.items.length;
    const wrongItems = s.items.filter((it) => it.status === "wrong");
    const wrongCount = wrongItems.length;
    const rightCount = total - wrongCount;
    const rate = total ? Math.round((rightCount / total) * 100) : 100;

    const hasHandwritingMode =
      s.writeMode === "canvas" || s.items.some((it) => it.snapshots && it.snapshots.length > 0);

    $("sumTotal").textContent = total;
    $("sumRight").textContent = rightCount;
    $("sumWrong").textContent = wrongCount;
    $("sumRate").textContent = `${rate}%`;

    $("summaryStars").textContent = rate >= 95 ? "⭐⭐⭐" : rate >= 80 ? "⭐⭐" : "⭐";
    $("summaryHeadline").textContent =
      rate === 100
        ? "太棒了！全部听写完成，目前全对！"
        : `听写完成！当前正确率 ${rate}%（错 ${wrongCount} 词）`;

    $("reviewTip").innerHTML = hasHandwritingMode
      ? "👇 请对照下方<strong>标准答案与孩子手写记录</strong>，<strong>点一下写错的词即可标红并自动收入错词本</strong>，再点一次可改回写对："
      : "👇 请对照孩子的听写本，<strong>点一下写错的词即可标红并自动收入错词本</strong>，再点一次可改回写对：";

    const wrongBtn = $("btnPracticeWrongOnly");
    if (wrongCount > 0) {
      wrongBtn.classList.remove("hidden");
      wrongBtn.textContent = `🔥 只重听写错的 ${wrongCount} 个词`;
    } else {
      wrongBtn.classList.add("hidden");
    }

    const grid = $("reviewGrid");
    grid.innerHTML = "";
    grid.classList.toggle("has-handwriting", hasHandwritingMode);

    s.items.forEach((item, idx) => {
      const isWrong = item.status === "wrong";
      const hasSnaps = item.snapshots && item.snapshots.length > 0;
      const card = document.createElement("div");
      card.className = `review-card${isWrong ? " wrong" : ""}`;

      if (hasHandwritingMode) {
        card.innerHTML = `
          <div class="review-card-head">
            <span>#${idx + 1} · ${escapeHtml(item.lessonLabel)} ${item.source === "teacher" ? "· 补充" : ""}</span>
            <span class="review-status-pill">${isWrong ? "✗ 写错了" : "✓ 写对了"}</span>
          </div>
          <div class="review-compare-wrap">
            <div class="review-std-col">
              <div class="review-std-top">
                <span class="review-col-label">标准答案</span>
                <button type="button" class="tiny-btn review-play-btn" title="重听读音">🔊</button>
              </div>
              <div class="review-word-py">${escapeHtml(item.pinyin)}</div>
              <div class="review-word-han">${escapeHtml(item.word)}</div>
            </div>
            <div class="review-hw-col">
              <span class="review-col-label">孩子手写</span>
              ${
                hasSnaps
                  ? `<div class="review-handwrite-strip">${item.snapshots
                      .map((src, cIdx) => `<img src="${src}" alt="手写第${cIdx + 1}字" />`)
                      .join("")}</div>`
                  : `<span class="review-hw-empty">未在屏幕手写</span>`
              }
            </div>
          </div>
        `;
      } else {
        card.innerHTML = `
          <div class="review-card-head">
            <span>#${idx + 1} · ${escapeHtml(item.lessonLabel)} ${item.source === "teacher" ? "· 补充" : ""}</span>
            <span class="review-status-pill">${isWrong ? "✗ 写错了" : "✓ 写对了"}</span>
          </div>
          <div class="review-word-main">
            <div>
              <div class="review-word-py">${escapeHtml(item.pinyin)}</div>
              <div class="review-word-han">${escapeHtml(item.word)}</div>
            </div>
            <button type="button" class="tiny-btn review-play-btn" title="重听读音">🔊</button>
          </div>
        `;
      }

      card.querySelector(".review-play-btn").addEventListener("click", (ev) => {
        ev.stopPropagation();
        quickPlayWord(item);
      });

      card.addEventListener("click", () => {
        if (item.status === "wrong") {
          item.status = "right";
          removeMistakeIfCountOne(item);
        } else {
          item.status = "wrong";
          addMistake(item);
        }
        updateLatestHistoryRecord();
        refreshGlobalBadges();
        renderSummaryView();
      });

      grid.appendChild(card);
    });
  }

  // ================= 错词本与历史记录 =================

  function addMistake(item) {
    const key = getMistakeKey(item);
    const existing = state.mistakes[key];
    state.mistakes[key] = {
      word: item.word,
      pinyin: item.pinyin,
      source: item.source,
      audio: item.audio || "",
      lessonId: item.lessonId,
      lessonLabel: item.lessonLabel,
      lessonTitle: item.lessonTitle,
      note: item.note || "",
      count: existing ? existing.count + 1 : 1,
      lastWrong: Date.now(),
    };
    saveMistakes();
    refreshGlobalBadges();
  }

  function removeMistakeIfCountOne(item) {
    const key = getMistakeKey(item);
    const existing = state.mistakes[key];
    if (!existing) return;
    if (existing.count <= 1) {
      delete state.mistakes[key];
    } else {
      existing.count -= 1;
    }
    saveMistakes();
    refreshGlobalBadges();
  }

  function recordSessionHistory() {
    const s = state.session;
    if (!s || s.savedToHistory) return;
    s.savedToHistory = true;
    const wrongWords = s.items.filter((i) => i.status === "wrong").map((i) => i.word);
    const total = s.items.length;
    const rate = total ? Math.round(((total - wrongWords.length) / total) * 100) : 100;
    const historyId = Date.now();
    s.historyId = historyId;
    state.history.unshift({
      id: historyId,
      time: new Date().toLocaleString("zh-CN", { hour12: false }),
      title: s.title,
      lessonIds: s.lessonIds,
      total,
      wrongCount: wrongWords.length,
      wrongWords,
      rate,
    });
    saveHistory();
  }

  function updateLatestHistoryRecord() {
    const s = state.session;
    if (!s || !state.history.length) return;
    const target = state.history.find((h) => h.id === s.historyId);
    if (!target) return;
    const wrongWords = s.items.filter((i) => i.status === "wrong").map((i) => i.word);
    target.wrongCount = wrongWords.length;
    target.wrongWords = wrongWords;
    target.rate = s.items.length
      ? Math.round(((s.items.length - wrongWords.length) / s.items.length) * 100)
      : 100;
    saveHistory();
  }

  function renderMistakesView() {
    refreshGlobalBadges();
    const list = Object.entries(state.mistakes).sort(
      (a, b) => b[1].count - a[1].count || b[1].lastWrong - a[1].lastWrong
    );

    $("btnDictateAllMistakes").disabled = list.length === 0;
    $("btnClearAllMistakes").disabled = list.length === 0;

    const container = $("mistakesContainer");
    container.innerHTML = "";

    if (!list.length) {
      container.innerHTML = `
        <div class="empty-card" style="grid-column: 1 / -1; margin: 0;">
          <div class="empty-icon">🎉</div>
          <h2>错词本空空如也！</h2>
          <p>太厉害了，目前没有写错的词语。听写批改时标错的词语会自动收集到这里。</p>
        </div>
      `;
    } else {
      for (const [key, item] of list) {
        const card = document.createElement("div");
        card.className = "mistake-card";
        card.innerHTML = `
          <div class="mistake-card-top">
            <span class="lesson-code">${escapeHtml(item.lessonLabel)}</span>
            <span class="mistake-count-tag">错 ${item.count} 次</span>
          </div>
          <div class="mistake-py">${escapeHtml(item.pinyin)}</div>
          <div class="mistake-word" title="点击听发音">${escapeHtml(item.word)}</div>
          <div class="mistake-foot">
            <button type="button" class="tiny-btn play-m-btn">🔊 听读音</button>
            <button type="button" class="tiny-btn mastered-btn">✓ 已掌握移出</button>
          </div>
        `;
        card.querySelector(".mistake-word").addEventListener("click", () => quickPlayWord(item));
        card.querySelector(".play-m-btn").addEventListener("click", () => quickPlayWord(item));
        card.querySelector(".mastered-btn").addEventListener("click", () => {
          delete state.mistakes[key];
          saveMistakes();
          showToast(`已将「${item.word}」移出错词本`);
          renderMistakesView();
        });
        container.appendChild(card);
      }
    }

    // 渲染历史记录
    const histEl = $("historyContainer");
    histEl.innerHTML = "";
    if (!state.history.length) {
      histEl.innerHTML = `<div style="color: var(--ink-muted); font-size: 13.5px;">暂无听写记录</div>`;
    } else {
      for (const h of state.history.slice(0, 15)) {
        const row = document.createElement("div");
        row.className = "history-row";
        row.innerHTML = `
          <div>
            <strong>${escapeHtml(h.title)}</strong>
            <span style="color:var(--ink-muted); margin-left:8px;">${escapeHtml(h.time)}</span>
          </div>
          <div>
            <span class="cnt-tag score">正确率 ${h.rate}%</span>
            <span class="cnt-tag tb" style="margin-left:6px;">共 ${h.total} 词</span>
            ${
              h.wrongWords && h.wrongWords.length
                ? `<span class="cnt-tag tc" style="margin-left:6px;">错：${escapeHtml(h.wrongWords.join("、"))}</span>`
                : ""
            }
          </div>
        `;
        histEl.appendChild(row);
      }
    }
  }

  // ================= 视图 3：词语总表 & 编辑 =================

  function renderVocabView() {
    const q = state.vocabSearch.trim().toLowerCase();
    const qNorm = normalizePinyinForSearch(q);
    const qNormNoSpace = qNorm.replace(/\s+/g, "");
    const srcFilter = state.vocabSourceFilter;

    $("editModeBanner").classList.toggle("hidden", !state.editMode);
    $("btnResetVocab").classList.toggle("hidden", !state.editMode);
    $("btnToggleEditMode").textContent = state.editMode ? "✅ 退出编辑" : "✏️ 编辑/微调词库";

    // 快捷跳转条
    const jumpBar = $("lessonJumpBar");
    jumpBar.innerHTML = "";
    for (const lesson of state.vocab.lessons) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "jump-chip";
      btn.textContent = lesson.label;
      btn.addEventListener("click", () => {
        const el = document.getElementById(`vocab-${lesson.id}`);
        if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
      });
      jumpBar.appendChild(btn);
    }

    const listEl = $("vocabListContainer");
    listEl.innerHTML = "";
    let totalShown = 0;

    for (const lesson of state.vocab.lessons) {
      const lessonMatchesQuery =
        !q ||
        lesson.label.toLowerCase().includes(q) ||
        lesson.title.toLowerCase().includes(q) ||
        lesson.unit.toLowerCase().includes(q);

      const filteredWords = lesson.words.filter((w) => {
        if (srcFilter === "textbook" && w.source !== "textbook") return false;
        if (srcFilter === "teacher" && w.source !== "teacher") return false;
        if (srcFilter === "noted" && !w.note && !lesson.note) return false;
        if (!q) return true;
        if (lessonMatchesQuery) return true;
        const pyRaw = (w.pinyin || "").toLowerCase();
        const pyNorm = normalizePinyinForSearch(pyRaw);
        const pyNoSpace = pyNorm.replace(/\s+/g, "");
        return (
          w.word.toLowerCase().includes(q) ||
          pyRaw.includes(q) ||
          pyNorm.includes(qNorm) ||
          (qNormNoSpace && pyNoSpace.includes(qNormNoSpace))
        );
      });

      if (srcFilter === "noted" && !lesson.note && !filteredWords.some((w) => w.note)) continue;
      if (!filteredWords.length && !state.editMode) continue;

      totalShown += filteredWords.length;

      const card = document.createElement("div");
      card.className = "vocab-lesson-card";
      card.id = `vocab-${lesson.id}`;

      const tbCnt = lesson.words.filter((w) => w.source === "textbook").length;
      const tcCnt = lesson.words.filter((w) => w.source === "teacher").length;

      card.innerHTML = `
        <div class="vocab-lesson-head">
          <div class="vocab-lesson-title">
            <span class="lesson-code">${escapeHtml(lesson.label)}</span>
            <h3>${escapeHtml(lesson.title)}</h3>
            <span class="lesson-page">${escapeHtml(lesson.unit)} · ${escapeHtml(formatPageLabel(lesson.page))}</span>
            <span class="cnt-tag tb">课本 ${tbCnt}</span>
            <span class="cnt-tag tc">补充 ${tcCnt}</span>
          </div>
          <div class="no-print" style="display:flex; gap:8px;">
            ${state.editMode ? `<button type="button" class="ghost-btn add-word-btn">+ 加词</button>` : ""}
            <button type="button" class="card-start-btn start-this-lesson-btn">▶ 听写这课</button>
          </div>
        </div>
        ${
          lesson.note
            ? `<div class="vocab-lesson-note">📌 核对说明：${escapeHtml(lesson.note)}</div>`
            : ""
        }
        <div class="word-chips-grid"></div>
      `;

      if (state.editMode) {
        card.querySelector(".add-word-btn").addEventListener("click", () => {
          openWordModal(lesson.id, null);
        });
      }

      card.querySelector(".start-this-lesson-btn").addEventListener("click", () => {
        const words = collectWordsForLessons([lesson.id], "all");
        startSession({
          title: `${lesson.label}《${lesson.title}》`,
          lessonIds: [lesson.id],
          words,
        });
      });

      const chipsGrid = card.querySelector(".word-chips-grid");
      for (const w of filteredWords) {
        const chip = document.createElement("div");
        chip.className = `word-chip ${w.source}`;
        chip.title = w.note ? `备注：${w.note}（点击朗读）` : "点击朗读发音";
        chip.innerHTML = `
          <div class="word-chip-body">
            <span class="word-chip-py">${escapeHtml(w.pinyin || "")}</span>
            <span class="word-chip-han">${escapeHtml(w.word)}</span>
          </div>
          ${w.source === "teacher" ? `<span class="word-chip-badge">补充</span>` : ""}
          ${w.note ? `<span class="word-chip-note-dot" title="${escapeHtml(w.note)}">📌</span>` : ""}
          ${state.editMode ? `<button type="button" class="word-chip-edit-btn no-print">✎</button>` : ""}
        `;

        chip.addEventListener("click", () => {
          if (state.editMode) {
            openWordModal(lesson.id, w.id);
          } else {
            quickPlayWord(w);
          }
        });

        chipsGrid.appendChild(chip);
      }

      listEl.appendChild(card);
    }

    if (totalShown === 0 && !state.editMode) {
      listEl.innerHTML = `
        <div class="empty-card">
          <div class="empty-icon">🔍</div>
          <h2>没有找到匹配的词语</h2>
          <p>换个关键词或切换筛选条件试试看。</p>
        </div>
      `;
    }
  }

  // ================= 词库编辑弹窗 =================

  function openWordModal(lessonId, wordId) {
    const lesson = state.vocab.lessons.find((l) => l.id === lessonId);
    if (!lesson) return;

    $("modalLessonId").value = lessonId;
    $("modalWordId").value = wordId || "";

    const delBtn = $("btnModalDelete");
    if (wordId) {
      const w = lesson.words.find((x) => x.id === wordId);
      if (!w) return;
      $("wordModalTitle").textContent = `修改词语 · ${lesson.label}`;
      $("modalWordText").value = w.word;
      $("modalWordPinyin").value = w.pinyin || "";
      $("modalWordNote").value = w.note || "";
      document.querySelector(`input[name="modalSource"][value="${w.source}"]`).checked = true;
      delBtn.classList.remove("hidden");
    } else {
      $("wordModalTitle").textContent = `添加新词 · ${lesson.label}《${lesson.title}》`;
      $("modalWordText").value = "";
      $("modalWordPinyin").value = "";
      $("modalWordNote").value = "";
      document.querySelector(`input[name="modalSource"][value="teacher"]`).checked = true;
      delBtn.classList.add("hidden");
    }

    $("wordModal").classList.remove("hidden");
    setTimeout(() => $("modalWordText").focus(), 40);
  }

  function closeWordModal() {
    $("wordModal").classList.add("hidden");
  }

  // ================= 事件绑定初始化 =================

  function bindSegmented(containerId, onSelect) {
    const el = $(containerId);
    if (!el) return;
    el.querySelectorAll("button").forEach((btn) => {
      btn.addEventListener("click", () => {
        el.querySelectorAll("button").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        onSelect(btn.dataset.value !== undefined ? btn.dataset.value : btn.dataset.val);
      });
    });
  }

  function bindEvents() {
    // 顶部导航
    document.querySelectorAll(".nav-btn").forEach((btn) => {
      btn.addEventListener("click", () => switchTab(btn.dataset.tab));
    });
    $("brandHomeBtn").addEventListener("click", () => switchTab("select"));
    $("statMistakeCard").addEventListener("click", () => switchTab("mistakes"));
    $("btnGoSelectFromEmpty").addEventListener("click", () => switchTab("select"));

    // 选课配置
    bindSegmented("sourceFilter", (val) => {
      state.sourceFilter = val;
      updateLaunchBar();
    });
    bindSegmented("orderMode", (val) => {
      state.orderMode = val;
    });
    bindSegmented("homeAutoDelay", (val) => {
      applyAutoDelay(val);
    });
    bindSegmented("writeMode", (val) => {
      state.writeMode = val;
      syncWriteModeUI();
    });

    $("btnSelectAllLessons").addEventListener("click", () => {
      state.vocab.lessons.forEach((l) => state.selectedLessonIds.add(l.id));
      renderSelectView();
    });
    $("btnClearSelection").addEventListener("click", () => {
      state.selectedLessonIds.clear();
      renderSelectView();
    });
    $("btnRandom20").addEventListener("click", () => {
      const allIds = state.vocab.lessons.map((l) => l.id);
      const pool = collectWordsForLessons(allIds, state.sourceFilter);
      if (!pool.length) {
        showToast("当前词源筛选下暂无词语");
        return;
      }
      const picked = shuffle(pool).slice(0, 20);
      startSession({
        title: `全册随机抽测 ${picked.length} 词`,
        lessonIds: [],
        words: picked,
      });
    });
    $("btnStartMistakesQuick").addEventListener("click", startMistakeDictation);
    $("btnDictateAllMistakes").addEventListener("click", startMistakeDictation);

    $("btnStartSelected").addEventListener("click", () => {
      const ids = Array.from(state.selectedLessonIds);
      const words = collectWordsForLessons(ids, state.sourceFilter);
      if (!words.length) return;
      const title = buildSelectionTitle(ids);
      startSession({ title, lessonIds: ids, words });
    });

    // 听写教室控制
    $("btnExitPractice").addEventListener("click", () => {
      captureCurrentHandwriting();
      stopAudioAndTimer();
      switchTab("select");
    });
    $("btnReplayWord").addEventListener("click", () => speakCurrentSessionWord(false));
    $("btnTogglePinyin").addEventListener("click", () => {
      if (!state.session || state.session.finished) return;
      const item = state.session.items[state.session.index];
      item.pinyinShown = !item.pinyinShown;
      renderPracticeView();
    });
    $("btnPeekAnswer").addEventListener("click", () => {
      if (!state.session || state.session.finished) return;
      const item = state.session.items[state.session.index];
      item.revealed = !item.revealed;
      renderPracticeView();
    });
    $("btnToggleWriteMode").addEventListener("click", () => {
      if (!state.session || state.session.finished) return;
      captureCurrentHandwriting();
      state.session.writeMode = state.session.writeMode === "canvas" ? "paper" : "canvas";
      state.writeMode = state.session.writeMode;
      syncWriteModeUI();
      renderPracticeView();
    });
    $("btnOpenSettings").addEventListener("click", () => {
      const drawer = $("voiceSettingsDrawer");
      const nowHidden = drawer.classList.toggle("hidden");
      $("btnOpenSettings").classList.toggle("active", !nowHidden);
    });

    // 常驻自动连播控制条 + 语音设置项
    bindSegmented("setAutoDelay", (val) => {
      applyAutoDelay(val);
    });
    bindSegmented("setRepeatCount", (val) => {
      state.settings.repeatCount = Number(val);
      saveSettings();
      showToast(`已设为每词朗读 ${val} 遍`);
    });
    bindSegmented("setSpeechRate", (val) => {
      state.settings.speechRate = Number(val);
      saveSettings();
      showToast("语速已更新");
    });
    $("chkShowCharCount").addEventListener("change", (ev) => {
      state.settings.showCharCount = ev.target.checked;
      saveSettings();
      renderPracticeView();
    });
    $("chkEnableChime").addEventListener("change", (ev) => {
      state.settings.enableChime = ev.target.checked;
      saveSettings();
    });

    $("btnPauseAuto").addEventListener("click", () => {
      if (!autoTimerId || !state.session || state.session.finished) return;
      autoTimerPaused = !autoTimerPaused;
      autoTimerLastTick = Date.now();
      $("btnPauseAuto").textContent = autoTimerPaused ? "继续计时" : "暂停计时";
      $("autoTimerWrap").classList.toggle("paused", autoTimerPaused);
      const isLast = state.session.index === state.session.items.length - 1;
      const secLeft = Math.max(1, Math.ceil(autoTimerRemainingMs / 1000));
      $("autoTimerText").textContent = formatCountdownText(secLeft, isLast, autoTimerPaused);
      updateIdleAudioStatus();
      if (!autoTimerPaused) unlockSharedAudio(false);
    });

    // 手写工具
    $("btnUndoStroke").addEventListener("click", () => {
      while (globalStrokeOrder.length > 0) {
        const lastCellIdx = globalStrokeOrder.pop();
        const cell = canvasCells[lastCellIdx];
        if (cell && cell.strokes.length) {
          cell.strokes.pop();
          redrawCanvasCell(cell);
          break;
        }
      }
    });
    $("btnClearAllCanvas").addEventListener("click", () => {
      canvasCells.forEach((cell) => {
        cell.strokes = [];
        redrawCanvasCell(cell);
      });
      globalStrokeOrder = [];
    });

    // 总结页按钮
    $("btnPracticeWrongOnly").addEventListener("click", () => {
      if (!state.session) return;
      const wrongWords = state.session.items.filter((i) => i.status === "wrong");
      if (!wrongWords.length) return;
      startSession({
        title: `错词复听 · ${state.session.title}`,
        lessonIds: [],
        words: wrongWords,
      });
    });
    $("btnRetrySameSet").addEventListener("click", () => {
      if (!state.session) return;
      startSession({
        title: state.session.title,
        lessonIds: state.session.lessonIds,
        words: state.session.items,
      });
    });
    $("btnFinishBackHome").addEventListener("click", () => {
      state.session = null;
      refreshGlobalBadges();
      switchTab("select");
    });

    // 词语总表控制
    $("vocabSearchInput").addEventListener("input", (ev) => {
      state.vocabSearch = ev.target.value;
      renderVocabView();
    });
    bindSegmented("vocabSourceFilter", (val) => {
      state.vocabSourceFilter = val;
      renderVocabView();
    });
    $("btnToggleEditMode").addEventListener("click", () => {
      state.editMode = !state.editMode;
      renderVocabView();
    });
    $("btnCloseEditMode").addEventListener("click", () => {
      state.editMode = false;
      renderVocabView();
    });
    $("btnPrintVocab").addEventListener("click", () => window.print());
    $("btnExportVocab").addEventListener("click", () => {
      const blob = new Blob([JSON.stringify(state.vocab, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "三年级上册语文词库.json";
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast("已导出当前词库 JSON 文件");
    });
    $("btnResetVocab").addEventListener("click", () => {
      if (!confirm("确定要恢复为默认全册词库吗？您在网页上微调的内容将被重置。")) return;
      localStorage.removeItem(STORAGE_KEYS.VOCAB);
      state.vocab = clone(window.DEFAULT_VOCAB_DATA);
      showToast("已恢复默认全册词库");
      refreshGlobalBadges();
      renderVocabView();
    });

    // 词库编辑弹窗
    $("btnModalCancel").addEventListener("click", closeWordModal);
    $("wordModal").addEventListener("click", (ev) => {
      if (ev.target === $("wordModal")) closeWordModal();
    });
    $("wordModalForm").addEventListener("submit", (ev) => {
      ev.preventDefault();
      const lessonId = $("modalLessonId").value;
      const wordId = $("modalWordId").value;
      const wordText = $("modalWordText").value.trim();
      const pinyin = $("modalWordPinyin").value.trim();
      const source = document.querySelector('input[name="modalSource"]:checked').value;
      const note = $("modalWordNote").value.trim();
      if (!wordText) return;

      const lesson = state.vocab.lessons.find((l) => l.id === lessonId);
      if (!lesson) return;

      if (wordId) {
        const w = lesson.words.find((x) => x.id === wordId);
        if (w) {
          const textChanged = w.word !== wordText;
          w.word = wordText;
          w.pinyin = pinyin;
          w.source = source;
          w.note = note;
          // 汉字改了则清空旧录音路径，改用实时中文语音朗读新词
          if (textChanged) w.audio = "";
        }
        showToast(`已更新「${wordText}」`);
      } else {
        lesson.words.push({
          id: "c_" + Date.now(),
          word: wordText,
          pinyin,
          source,
          audio: "",
          note,
        });
        showToast(`已添加到 ${lesson.label}：「${wordText}」`);
      }
      saveVocab();
      closeWordModal();
      refreshGlobalBadges();
      renderVocabView();
    });
    $("btnModalDelete").addEventListener("click", () => {
      const lessonId = $("modalLessonId").value;
      const wordId = $("modalWordId").value;
      const lesson = state.vocab.lessons.find((l) => l.id === lessonId);
      if (!lesson || !wordId) return;
      const target = lesson.words.find((x) => x.id === wordId);
      if (!target || !confirm(`确定删除「${target.word}」吗？`)) return;
      lesson.words = lesson.words.filter((x) => x.id !== wordId);
      saveVocab();
      closeWordModal();
      showToast(`已删除「${target.word}」`);
      refreshGlobalBadges();
      renderVocabView();
    });

    // 错词本操作
    $("btnClearAllMistakes").addEventListener("click", () => {
      if (!confirm("确定清空整个错词本吗？")) return;
      state.mistakes = {};
      saveMistakes();
      renderMistakesView();
      showToast("错词本已清空");
    });
    $("btnClearHistory").addEventListener("click", () => {
      state.history = [];
      saveHistory();
      renderMistakesView();
      showToast("听写记录已清除");
    });

    // 键盘快捷键（电脑端听写极顺手）
    document.addEventListener("keydown", (ev) => {
      if (!$("wordModal").classList.contains("hidden")) {
        if (ev.code === "Escape") closeWordModal();
        return;
      }
      if (["INPUT", "TEXTAREA"].includes(document.activeElement?.tagName)) return;
      if (!$("view-practice").classList.contains("active")) return;
      if (!state.session || state.session.finished) return;

      if (ev.code === "Space") {
        ev.preventDefault();
        speakCurrentSessionWord(false);
      } else if (ev.code === "Enter" || ev.code === "ArrowRight") {
        ev.preventDefault();
        advanceToNextWord();
      } else if (ev.code === "ArrowLeft") {
        ev.preventDefault();
        goPrevWord();
      } else if (ev.key === "p" || ev.key === "P") {
        const item = state.session.items[state.session.index];
        item.pinyinShown = !item.pinyinShown;
        renderPracticeView();
      } else if (ev.key === "a" || ev.key === "A") {
        const item = state.session.items[state.session.index];
        item.revealed = !item.revealed;
        renderPracticeView();
      }
    });
  }

  function startMistakeDictation() {
    const arr = Object.values(state.mistakes);
    if (!arr.length) {
      showToast("错词本还是空的哦");
      return;
    }
    startSession({
      title: `错词本专项听写（${arr.length} 词）`,
      lessonIds: [],
      words: arr,
    });
  }

  // ================= 启动入口 =================

  function init() {
    if (!window.DEFAULT_VOCAB_DATA) {
      alert("未找到词库文件 data.js，请确认文件完整。");
      return;
    }
    syncSettingsUI();
    bindEvents();
    renderSelectView();
    // 预加载浏览器语音列表以备新词回退使用
    if ("speechSynthesis" in window) {
      window.speechSynthesis.getVoices();
    }
  }

  document.addEventListener("DOMContentLoaded", init);
})();
