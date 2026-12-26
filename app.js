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

  // 艾宾浩斯复习阶梯（按本地自然日计算）：
  // 0=刚错待补(当天), 1=1天后, 2=2天后, 3=4天后, 4=7天后, 5=15天后, 6=已牢记
  const EBBINGHAUS_INTERVALS = [0, 1, 2, 4, 7, 15];
  const MASTERED_STAGE = 6;

  // ================= 日期与无损数据迁移工具 =================

  function toDateKey(input) {
    if (typeof input === "string" && /^\d{4}-\d{2}-\d{2}$/.test(input)) return input;
    const d = input instanceof Date ? input : new Date(Number(input) || Date.now());
    if (Number.isNaN(d.getTime())) {
      const fallback = new Date();
      return `${fallback.getFullYear()}-${String(fallback.getMonth() + 1).padStart(2, "0")}-${String(fallback.getDate()).padStart(2, "0")}`;
    }
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }

  function todayKey() {
    return toDateKey(new Date());
  }

  function parseDateKey(key) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(key || ""));
    if (!m) {
      const now = new Date();
      return new Date(now.getFullYear(), now.getMonth(), now.getDate());
    }
    return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  }

  function addDaysToKey(dateKey, days) {
    const d = parseDateKey(dateKey);
    d.setDate(d.getDate() + Number(days || 0));
    return toDateKey(d);
  }

  function diffDays(fromKey, toKey) {
    const a = parseDateKey(fromKey);
    const b = parseDateKey(toKey);
    return Math.round((b.getTime() - a.getTime()) / 86400000);
  }

  function formatFriendlyDate(dateKey, today = todayKey()) {
    const delta = diffDays(dateKey, today);
    if (delta === 0) return "今天";
    if (delta === 1) return "昨天";
    if (delta === 2) return "前天";
    const d = parseDateKey(dateKey);
    const nowYear = parseDateKey(today).getFullYear();
    const md = `${d.getMonth() + 1}月${d.getDate()}日`;
    return d.getFullYear() === nowYear ? md : `${d.getFullYear()}年${md}`;
  }

  function formatDateHeading(dateKey, today = todayKey()) {
    const d = parseDateKey(dateKey);
    const md = `${d.getMonth() + 1}月${d.getDate()}日`;
    const delta = diffDays(dateKey, today);
    if (delta === 0) return `今天 · ${md}`;
    if (delta === 1) return `昨天 · ${md}`;
    if (delta === 2) return `前天 · ${md}`;
    const nowYear = parseDateKey(today).getFullYear();
    return d.getFullYear() === nowYear ? md : `${d.getFullYear()}年${md}`;
  }

  function formatNextReviewLabel(entry, today = todayKey()) {
    if (entry.status === "mastered" || entry.stage >= MASTERED_STAGE) return "已牢记";
    if (entry.stage <= 0) return "刚错待补";
    const d = diffDays(today, entry.nextReviewDate || today);
    if (d < 0) return `已超期 ${-d} 天`;
    if (d === 0) return "今日到期复查";
    if (d === 1) return "明天复查";
    return `${d} 天后复查`;
  }

  function isMistakeDue(entry, today = todayKey()) {
    if (!entry || entry.status === "mastered" || entry.stage >= MASTERED_STAGE) return false;
    if ((entry.stage || 0) <= 0) return true;
    return (entry.nextReviewDate || today) <= today;
  }

  // 无损升级单条错词记录：保留全部老字段，仅补全日期与艾宾浩斯进度
  function normalizeMistakeEntry(raw) {
    if (!raw || typeof raw !== "object" || !raw.word) return null;
    const now = Date.now();
    const lastWrong = Number(raw.lastWrong) || now;
    const firstWrong = Number(raw.firstWrong) || lastWrong;
    const lastWrongDate = raw.lastWrongDate && /^\d{4}-\d{2}-\d{2}$/.test(raw.lastWrongDate)
      ? raw.lastWrongDate
      : toDateKey(lastWrong);
    const firstWrongDate = raw.firstWrongDate && /^\d{4}-\d{2}-\d{2}$/.test(raw.firstWrongDate)
      ? raw.firstWrongDate
      : toDateKey(firstWrong);

    const dateSet = new Set();
    if (Array.isArray(raw.wrongDates)) {
      raw.wrongDates.forEach((d) => {
        if (typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d)) dateSet.add(d);
      });
    }
    dateSet.add(lastWrongDate);
    dateSet.add(firstWrongDate);
    const wrongDates = Array.from(dateSet).sort().reverse();

    const rawStage = Number.isInteger(raw.stage) ? raw.stage : 0;
    const status = raw.status === "mastered" || rawStage >= MASTERED_STAGE ? "mastered" : "active";
    const stage = status === "mastered" ? MASTERED_STAGE : Math.max(0, Math.min(MASTERED_STAGE - 1, rawStage));

    let nextReviewDate = raw.nextReviewDate && /^\d{4}-\d{2}-\d{2}$/.test(raw.nextReviewDate)
      ? raw.nextReviewDate
      : "";
    if (!nextReviewDate) {
      if (status === "mastered") {
        nextReviewDate = "";
      } else if (stage === 0) {
        nextReviewDate = lastWrongDate;
      } else {
        const baseDate = raw.lastRightDate && /^\d{4}-\d{2}-\d{2}$/.test(raw.lastRightDate)
          ? raw.lastRightDate
          : lastWrongDate;
        nextReviewDate = addDaysToKey(baseDate, EBBINGHAUS_INTERVALS[stage] || 1);
      }
    }

    return Object.assign({}, raw, {
      word: String(raw.word),
      pinyin: raw.pinyin || "",
      source: raw.source || "textbook",
      audio: raw.audio || "",
      lessonId: raw.lessonId || "",
      lessonLabel: raw.lessonLabel || "",
      lessonTitle: raw.lessonTitle || "",
      note: raw.note || "",
      count: Math.max(1, Number(raw.count) || 1),
      lastWrong,
      firstWrong,
      firstWrongDate,
      lastWrongDate,
      wrongDates,
      lastSessionId: raw.lastSessionId || null,
      stage,
      status,
      nextReviewDate,
      streak: Math.max(0, Number(raw.streak) || 0),
      rightCount: Math.max(0, Number(raw.rightCount) || 0),
      lastRightAt: raw.lastRightAt || null,
      lastRightDate: raw.lastRightDate || null,
      masteredAt: raw.masteredAt || (status === "mastered" ? lastWrong : null),
    });
  }

  function normalizeMistakesMap(rawMap) {
    if (!rawMap || typeof rawMap !== "object" || Array.isArray(rawMap)) return {};
    const out = {};
    for (const [key, val] of Object.entries(rawMap)) {
      const norm = normalizeMistakeEntry(val);
      if (norm) out[key] = norm;
    }
    return out;
  }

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
    mistakes: normalizeMistakesMap(loadJson(STORAGE_KEYS.MISTAKES, {})),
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
    selectedLessonIds: new Set(),
    sourceFilter: "all", // all | textbook | teacher
    orderMode: "sequential", // sequential | random
    writeMode: "paper", // paper | canvas

    // 词语总表状态
    vocabSearch: "",
    vocabSourceFilter: "all",
    editMode: false,

    // 批改与错词本视图状态
    reviewFilter: "all", // all | wrong
    mistakeTab: "due", // due | byDate | all | mastered
    mistakePickMode: false,
    pickedMistakeKeys: new Set(),

    // 当前听写会话（统一采用：整组听写 → 听完统一批改）
    session: null,
    // session = {
    //   id, title, lessonIds, writeMode,
    //   items: [{ ...word, lessonId, lessonLabel, lessonTitle, status: 'pending'|'right'|'wrong', pinyinShown: false, snapshots: [], strokesData: [], _preMistake, _gradeFeedback }],
    //   index: 0,
    //   finished: false,
    //   savedToHistory: false,
    //   historyId: null,
    //   gradedDate: null,
    //   gradedAt: null,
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

  const icon = (name) => `<svg class="ico ico-${name}" aria-hidden="true"><use href="#i-${name}"/></svg>`;
  let catalogTop = 0;

  function saveVocab() {
    localStorage.setItem(STORAGE_KEYS.VOCAB, JSON.stringify(state.vocab));
  }

  function saveMistakes() {
    try {
      localStorage.setItem(STORAGE_KEYS.MISTAKES, JSON.stringify(state.mistakes));
    } catch (_) {
      showToast("错词本未能保存，请先别关闭页面");
    }
  }

  function saveHistory() {
    // 先舍弃最早的笔迹和批改快照，始终优先保留原有的成绩与错词记录。
    state.history.length = Math.min(state.history.length, 40);
    const records = state.history;
    for (const h of records.slice(15)) delete h.review;
    // 为后续点错词、改词库预留空间，避免大批量手写耗尽浏览器配额。
    for (;;) {
      const data = JSON.stringify(records);
      const oldest = [...records].reverse().find(h => h.review);
      if (!oldest || data.length <= 1800000) {
        try {
          localStorage.setItem(STORAGE_KEYS.HISTORY, data);
          return;
        } catch (err) {
          if (!oldest || err.name !== "QuotaExceededError") {
            showToast("听写记录未保存，请先别关闭本页");
            return;
          }
        }
      }
      if (oldest.review.ink) {
        delete oldest.review.ink;
        if (oldest === records[0]) showToast("存储空间不足，本次笔迹仅在当前页保留");
      } else {
        delete oldest.review;
        if (oldest === records[0]) showToast("空间不足，请在关闭本页前完成批改");
      }
    }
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
    const today = todayKey();
    let dueMistakes = 0;
    let activeMistakes = 0;
    let masteredMistakes = 0;
    for (const entry of Object.values(state.mistakes)) {
      if (entry.status === "mastered" || entry.stage >= MASTERED_STAGE) {
        masteredMistakes++;
      } else {
        activeMistakes++;
        if (isMistakeDue(entry, today)) dueMistakes++;
      }
    }
    return {
      lessons: state.vocab.lessons.length,
      textbook: tb,
      teacher: tc,
      total: tb + tc,
      mistakes: dueMistakes,
      dueMistakes,
      activeMistakes,
      reviewingMistakes: Math.max(0, activeMistakes - dueMistakes),
      masteredMistakes,
      totalMistakeRecords: activeMistakes + masteredMistakes,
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
    if (label) label.textContent = "再听一遍";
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
    if (state.settings.autoDelay > 0 && !autoTimerId) {
      status.textContent = "已暂停，点重听继续";
    } else {
      status.textContent = state.session.writeMode === "canvas" ? "请在田字格里写" : "请在本子上写";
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
      status.textContent = "仔细听";
      // 在等待叮咚提示音期间先同步解锁全局 Audio 元素（适配 iOS Safari）
      unlockSharedAudio(true);
      playChime();
      await sleep(320);
      if (token !== playbackToken) return;
    }

    for (let i = 1; i <= repeats; i++) {
      if (token !== playbackToken) return;
      label.textContent = `正在读第 ${i}/${repeats} 遍`;
      status.textContent = "点上方可以重听";
      await playSingleWordAudio(item, token);
      if (token !== playbackToken) return;
      if (i < repeats) {
        status.textContent = "稍后再读一遍";
        await sleep(1300);
      }
    }

    if (token !== playbackToken) return;
    isSpeakingWord = false;
    btn.classList.remove("playing");
    label.textContent = "再听一遍";

    // 只要设置了自动连播间隔（>0秒），读完设定遍数后立即开始倒计时自动切词
    if (state.settings.autoDelay > 0 && state.session && !state.session.finished) {
      startAutoNextCountdown(state.settings.autoDelay);
    }
    updateIdleAudioStatus();
  }

  function formatCountdownText(secLeft, isLast, paused) {
    const base = isLast
      ? `${secLeft} 秒后进入批改`
      : `${secLeft} 秒后读下一个词`;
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

    // 在设置中读完的词，保留完整的书写时间。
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
    if ($("prefs").open && $("prefs").dataset.mode === "settings") {
      resumeTimer = true;
      toggleCountdown();
    }
  }

  function toggleCountdown() {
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
  }

  function applyAutoDelay(seconds) {
    const val = Number(seconds) || 0;
    state.settings.autoDelay = val;
    saveSettings();
    syncAutoDelayUI();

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
    const current = document.querySelector(".view.active")?.id;
    if (current === "view-select" && tabName !== "select") catalogTop = window.scrollY;
    if (tabName !== "practice") {
      captureCurrentHandwriting();
      stopAudioAndTimer();
    }
    document.querySelectorAll(".nav-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.tab === tabName);
      if (b.dataset.tab === tabName) b.setAttribute("aria-current","page");
      else b.removeAttribute("aria-current");
    });
    document.querySelectorAll(".view").forEach((v) => {
      v.classList.toggle("active", v.id === `view-${tabName}`);
    });
    if (tabName !== "mistakes" && state.mistakePickMode) {
      state.mistakePickMode = false;
      state.pickedMistakeKeys.clear();
    }
    if (tabName === "today") openTodayPicker();
    if (tabName === "select") renderSelectView();
    if (tabName === "vocab") renderVocabView();
    if (tabName === "mistakes") {
      const b = getMistakeBuckets();
      if (getCurrentMistakeTabPairs(b).length === 0) {
        if (b.due.length > 0) state.mistakeTab = "due";
        else if (b.active.length > 0) state.mistakeTab = "all";
      }
      renderMistakesView();
    }
    if (tabName === "practice") renderPracticeView();
    window.scrollTo(0, tabName === "select" && current !== "view-select" ? catalogTop : 0);
  }

  function refreshGlobalBadges() {
    const st = computeStats();
    $("statTotalWords").textContent = st.total;
    $("statTextbookWords").textContent = st.textbook;
    $("statTeacherWords").textContent = st.teacher;
    $("statMistakeWords").textContent = st.dueMistakes;

    const subEl = $("statMistakeSub");
    if (subEl) {
      const parts = [];
      if (st.reviewingMistakes > 0) parts.push(`计划巩固中 ${st.reviewingMistakes} 词`);
      if (st.masteredMistakes > 0) parts.push(`已牢记 ${st.masteredMistakes} 词`);
      subEl.textContent = parts.length ? ` · ${parts.join(" · ")}` : "";
    }

    const paper = lastPaper();
    const when = paper && new Date(paper.timestamp || paper.id).toLocaleTimeString("zh-CN",
      {hour:"2-digit", minute:"2-digit",hour12:false});
    photoReview?.home(state.session && !state.session.finished ? "听写结束后再拍照" :
      paper ? "最近一次 · " + when + " · " + paper.total + " 词" : "");
    const practice = state.history.find(h => h.dateKey === todayKey() && !h.reviewCleared);
    document.querySelectorAll(".today-entry small").forEach(el => {
      el.textContent = practice ? new Date(practice.timestamp || practice.id).toLocaleTimeString("zh-CN",
        {hour:"2-digit", minute:"2-digit",hour12:false}) + " · " + practice.total + " 词" : "直接选错词";
    });
    const latest = !state.session && getReviewData(state.history[0]);
    const showPractice = !!(state.session || latest);
    $("navPracticeBtn").classList.toggle("hidden", !showPractice);
    $("resumeLabel").textContent = latest?.manual || state.session?.manualTotal
      ? "补记错词" : latest || state.session?.finished ? "继续批改" : "听写中";
    document.querySelector(".topbar").classList.toggle("has-session", showPractice);

    const badge = $("mistakeBadge");
    if (st.dueMistakes > 0) {
      badge.textContent = st.dueMistakes;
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
    const writing = $("view-practice").classList.contains("active") && state.session ? state.session.writeMode : state.writeMode;
    markChoice("writeMode", writing);
    $("homeWriteLabel").textContent = state.writeMode === "canvas" ? "屏幕手写" : "纸笔听写";
    $("openWriting").querySelector("use").setAttribute("href", state.writeMode === "canvas" ? "#i-phone" : "#i-pencil");
  }

  function syncAutoDelayUI() {
    const seconds = Number(state.settings.autoDelay);
    ["homeAutoDelay", "setAutoDelay"].forEach(id => markChoice(id, seconds));
    const label = seconds ? `${seconds} 秒连播` : "手动切词";
    $("homeDelayLabel").textContent = $("autoControlSub").textContent = label;
    $("autoControlBar").classList.toggle("auto-active", seconds > 0);
  }

  function syncSettingsUI() {
    markChoice("sourceFilter", state.sourceFilter);
    markChoice("setRepeatCount", state.settings.repeatCount);
    markChoice("setSpeechRate", state.settings.speechRate);
    syncAutoDelayUI();
    syncWriteModeUI();
    $("chkShowCharCount").checked = !!state.settings.showCharCount;
    $("chkEnableChime").checked = !!state.settings.enableChime;
  }

  // 选课与听写范围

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
      if (firstLesson?.label.startsWith("语文园地")) return firstLesson.label;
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

  // 补改不需要重新播放。优先使用原批次，历史不全时仍可从错词本和词库补选。
  let todayPicker;
  function openTodayPicker() {
    const date = todayKey();
    const yesterday = addDaysToKey(date, -1);
    const all = collectWordsForLessons(state.vocab.lessons.map(l => l.id), "all");
    const words = new Map(all.map(w => [getMistakeKey(w), w]));
    const sources = new Map();
    const latest = new Map();
    const seenToday = new Set();
    const yesterdayKeys = new Set();
    for (const h of state.history) {
      if (h.dateKey !== date || h.reviewCleared) continue;
      const review = getReviewData(h, true);
      if (!review) continue;
      const session = state.session?.historyId === h.id ? state.session : buildReviewSession(h, review, false);
      const keys = [];
      for (const item of session.items) {
        const key = getMistakeKey(item);
        const m = state.mistakes[key];
        if (review.manual && item.status !== "wrong" &&
            !(m?.lastRightAt && Number(h.sessionId.split("_")[0]) <= m.lastRightAt && m.lastRightAt <= h.timestamp)) continue;
        keys.push(key);
        if (!words.has(key)) words.set(key, item);
        if (!latest.has(key)) latest.set(key, {session, item});
        seenToday.add(key);
      }
      if (keys.length && !review.manual) {
        const time = new Date(h.timestamp || h.id).toLocaleTimeString("zh-CN", {hour:"2-digit", minute:"2-digit", hour12:false});
        sources.set(String(h.id), {label: time + " · " + h.title, keys, session});
      }
    }
    for (const [key, m] of Object.entries(state.mistakes)) {
      if (!words.has(key)) words.set(key, m);
      if (m.lastRightDate === date || m.lastWrongDate === date) seenToday.add(key);
      if (m.wrongDates.includes(yesterday)) yesterdayKeys.add(key);
    }
    const scope = $("todayScope");
    const lastId = state.history[0]?.id;
    const previous = todayPicker?.date === date && todayPicker.lastId === lastId ? scope.value : "";
    const onlyManual = seenToday.size && [...seenToday].every(key =>
      !latest.has(key) && state.mistakes[key]?.lastSessionId === "manual_" + date);
    const allToday = {label: "今天有记录的词", keys:[...seenToday]};
    if (seenToday.size) sources.set("today", allToday);
    if (yesterdayKeys.size) sources.set("yesterday", {label:"昨天的错词", keys:[...yesterdayKeys]});
    sources.set("all", {label:"全部词库", keys:[...words.keys()]});
    scope.replaceChildren();
    for (const [value, source] of sources) {
      scope.add(new Option(source.label + (source.session ? "" : " · " + source.keys.length + " 词"), value));
    }
    if (sources.has(previous)) scope.value = previous;
    else if (onlyManual) scope.value = "all";
    todayPicker = {date, words, sources, latest, seenToday, lastId};
    $("todaySearch").value = "";
    renderTodayWords();
  }

  function renderTodayWords() {
    const {words, sources, latest, seenToday, date} = todayPicker;
    const scope = $("todayScope").value;
    const source = sources.get(scope);
    const q = $("todaySearch").value.trim().toLowerCase();
    const query = normalizePinyinForSearch(q).replace(/\s/g, "");
    const list = $("todayWords");
    list.replaceChildren();
    const hint = scope === "yesterday" ? "从昨天的错词里选出今天又写错的词。昨天的记录会保留。" :
      !seenToday.size ? "这里没有今天的听写记录。请对照本子选出写错的词，点一下就保存。" :
      "点一下写错的词，再点一次取消。每次选择都会自动保存。";
    $("todayHint").textContent = hint;
    const current = source.session && state.history.find(h => h.id === source.session.historyId);
    $("todayScan").hidden = !photoReview || !current || !canScan(source.session,current);
    $("todayScan").onclick = () => startPhotoReview(current);
    const byKey = source.session && new Map(source.session.items.map(w => [getMistakeKey(w), w]));
    let count = 0;
    let visible = 0;
    let group;
    let lessonId;
    for (const key of source.keys) {
      const binding = byKey ? {session:source.session, item:byKey.get(key)} : latest.get(key);
      const w = binding?.item || words.get(key);
      const m = state.mistakes[key];
      const marked = binding ? w.status === "wrong" : m?.lastWrongDate === date && !(m.lastRightAt > m.lastWrong);
      if (marked) count++;
      if (q && ![w.word,w.lessonLabel,w.lessonTitle].join(" ").includes(q) &&
        !normalizePinyinForSearch(w.pinyin).replace(/\s/g,"").includes(query)) continue;
      if (!group || (scope === "all" && lessonId !== w.lessonId)) {
        lessonId = w.lessonId;
        if (scope === "all") {
          const title = document.createElement("h3");
          title.textContent = [w.lessonLabel, w.lessonTitle].filter(Boolean).join("  ");
          list.append(title);
        }
        group = document.createElement("div");
        group.className = "today-group";
        list.append(group);
      }
      const button = document.createElement("button");
      button.type = "button";
      button.className = "today-word";
      button.textContent = w.word;
      button.setAttribute("aria-pressed", String(!!marked));
      button.onclick = () => {
        if (date !== todayKey()) return openTodayPicker();
        if (binding) {
          if (w._locked) return showToast(w._locked);
          w.status = marked ? "right" : "wrong";
          if (w.photo) w.parentChecked = true;
          syncItemMistakeState(w, binding.session);
          updateLatestHistoryRecord(binding.session);
        } else if (marked) {
          // 仅撤销本次补选。没有原始快照时不清除历史错词。
          if (!m.todayUndo || m.todayUndo.at !== m.lastWrong) return showToast("这条旧记录已标错，原批改进度未保存");
          if (m.todayUndo.before) state.mistakes[key] = m.todayUndo.before;
          else delete state.mistakes[key];
        } else {
          const before = m ? {...m} : null;
          if (before) delete before.todayUndo;
          const prior = before?.lastRightDate === date
            ? {...before, rightCount:Math.max(0,before.rightCount-1), lastRightAt:null, lastRightDate:null}
            : before;
          const now = Date.now();
          syncItemMistakeState({...w, status:"wrong", _preMistake:prior}, {id:"manual_"+date, gradedAt:now, gradedDate:date});
          state.mistakes[key].todayUndo = {at:now, before};
        }
        saveMistakes();
        refreshGlobalBadges();
        if (!marked) seenToday.add(key);
        renderTodayWords();
        list.querySelectorAll("button")[index]?.focus({preventScroll:true});
      };
      const index = visible++;
      group.append(button);
    }
    if (!group) list.textContent = "没找到这个词，试试输入一个字，或切换到全部词库。";
    $("todayCount").textContent = "已标错 " + count + " 词";
  }

  function mistakeReviews(date) {
    return state.history.filter(h => h.dateKey === date && !h.lessonIds?.length &&
      !h.title?.startsWith("全册随机抽测") && getReviewData(h));
  }

  function renderReviewShortcuts(records, emptyMessage = "") {
    const box = $("reviewShortcuts");
    box.hidden = !records.length && !emptyMessage;
    box.replaceChildren();
    if (!records.length) box.textContent = emptyMessage;
    for (const h of records) {
      const row = document.createElement("button");
      row.className = "resume-review";
      row.type = "button";
      const when = new Date(h.timestamp || h.id).toLocaleTimeString("zh-CN", {hour:"2-digit",minute:"2-digit",hour12:false});
      row.innerHTML = `<span><strong></strong><small></small></span><b></b>`;
      row.querySelector("strong").textContent = `错词复习 · ${h.total} 词`;
      row.querySelector("small").textContent = `${formatFriendlyDate(h.dateKey)} ${when} · 已标错 ${h.wrongCount} 词`;
      row.querySelector("b").textContent = getReviewData(h).manual ? "补记错词" : "继续批改";
      row.onclick = () => resumeReview(h);
      box.append(row);
    }
  }

  // 指定日期和词数范围的本机快捷入口。链接本身不含词单，打开不写入成绩。
  function openReviewLink() {
    if (location.hash === "#today") return switchTab("today");
    if (location.hash === "#photo-settings" && photoReview) {
      if (!document.querySelector("dialog[open]") && !$("view-practice").classList.contains("active"))
        photoReview.configure();
      return;
    }
    const params = new URLSearchParams(location.hash.slice(1));
    const date = params.get("review");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date || "")) return;
    const records = mistakeReviews(date);
    const matches = records.filter(h => h.total >= Number(params.get("min") || 0) &&
      h.total <= Number(params.get("max") || Infinity));
    if (matches.length === 1) return resumeReview(matches[0]);
    if (!records.length && date === todayKey()) return switchTab("today");
    switchTab("select");
    renderReviewShortcuts(matches.length ? matches : records,
      "这里没有找到当天的错词复习记录。请用听写时的设备和浏览器打开，或到错词本底部查看听写记录。");
    window.scrollTo(0, 0);
  }

  function renderSelectView() {
    refreshGlobalBadges();
    renderReviewShortcuts([]);
    syncSettingsUI();
    const units = new Map();
    for (const lesson of state.vocab.lessons) {
      if (!units.has(lesson.unit)) units.set(lesson.unit, []);
      units.get(lesson.unit).push(lesson);
    }
    const picker = $("unitFilter");
    if (!picker.options.length) {
      picker.add(new Option("全部单元", ""));
      for (const name of units.keys()) picker.add(new Option(name, name));
    }
    $("unitLabel").textContent = picker.value || "全部单元";
    const container = $("unitLessonsContainer");
    container.replaceChildren();
    container.classList.toggle("single", !!picker.value);
    // 保持教材顺序，筛选单元时保留跨单元勾选。
    let index = 0;
    for (const [unitName, lessons] of units) {
      index++;
      if (picker.value && picker.value !== unitName) continue;
      const block = document.createElement("section");
      block.className = "unit-block";
      block.dataset.color = (index - 1) % 4;
      block.innerHTML = `<div class="unit-header">
        <h3 class="unit-title">${icon("flag")}${escapeHtml(unitName)}</h3>
        <button class="unit-toggle-btn" type="button"></button>
      </div>`;
      const toggle = block.querySelector(".unit-toggle-btn");
      toggle.addEventListener("click", () => {
        const all = lessons.every(l => state.selectedLessonIds.has(l.id));
        lessons.forEach(l => all ? state.selectedLessonIds.delete(l.id) : state.selectedLessonIds.add(l.id));
        updateLaunchBar();
      });
      for (const lesson of lessons) {
        const card = document.createElement("div");
        const name = lesson.label.startsWith("语文园地") ? lesson.label : lesson.title;
        const label = name === lesson.label ? "" : lesson.label;
        const last = getLessonLastScore(lesson.id);
        const tb = lesson.words.filter(w => w.source === "textbook").length;
        const count = lesson.words.length;
        const desc = `${formatPageLabel(lesson.page)} · 课本 ${tb} 词 · 老师补充 ${count - tb} 词`;
        card.className = "lesson-card";
        card.dataset.id = lesson.id;
        card.innerHTML = `
          <label class="lesson-check-wrap">
            <input class="lesson-checkbox" type="checkbox" aria-label="选择${escapeHtml(lesson.label + lesson.title)}">
            <span class="lesson-info"><span class="lesson-code">${escapeHtml(label)}</span>
              <span class="lesson-name">${escapeHtml(name)}</span>
              ${last === null ? "" : `<small>上次 ${Number(last)}%</small>`}
            </span>
          </label>
          <button type="button" class="card-preview-btn" aria-label="查看${escapeHtml(name)}的 ${count} 个词" title="查看词语 · ${escapeHtml(desc)}">${count} 词${icon("right")}</button>
          <button type="button" class="card-start-btn" aria-label="直接听写${escapeHtml(name)}" title="直接听写这课">${icon("play")}</button>`;
        card.querySelector("input").addEventListener("change", (ev) => {
          if (ev.target.checked) state.selectedLessonIds.add(lesson.id);
          else state.selectedLessonIds.delete(lesson.id);
          updateLaunchBar();
        });
        card.querySelector(".card-preview-btn").addEventListener("click", () => {
          state.vocabSearch = $("vocabSearchInput").value = "";
          state.vocabSourceFilter = "all";
          markChoice("vocabSourceFilter", "all");
          switchTab("vocab");
          $("vocab-" + lesson.id)?.scrollIntoView({ block: "start" });
        });
        card.querySelector(".card-start-btn").addEventListener("click", () => {
          const words = collectWordsForLessons([lesson.id], state.sourceFilter);
          if (!words.length) {
            showToast("这课没有符合条件的词，请调整听写范围");
            return;
          }
          startSession({title: buildSelectionTitle([lesson.id]), lessonIds: [lesson.id], words});
        });
        block.append(card);
      }
      container.append(block);
    }
    updateLaunchBar();
  }

  function updateLaunchBar() {
    markChoice("orderMode", state.orderMode);
    markChoice("launchOrder", state.orderMode);
    const ids = [...state.selectedLessonIds];
    const words = collectWordsForLessons(ids, state.sourceFilter);
    const total = words.length;
    const tb = words.filter(w => w.source === "textbook").length;
    const all = ids.length === state.vocab.lessons.length;
    $("btnSelectAllLessons").textContent = all ? "取消全选" : "选整册";
    document.querySelectorAll(".unit-block").forEach(block => {
      const rows = [...block.querySelectorAll(".lesson-card")];
      let count = 0;
      rows.forEach(row => {
        const selected = state.selectedLessonIds.has(row.dataset.id);
        row.querySelector("input").checked = selected;
        row.classList.toggle("selected", selected);
        if (selected) count++;
      });
      const btn = block.querySelector(".unit-toggle-btn");
      const full = count === rows.length;
      btn.textContent = full ? "取消全选" : "全选";
      btn.setAttribute("aria-label", (full ? "取消全选" : "全选") + block.querySelector("h3").textContent);
      btn.setAttribute("aria-pressed", full ? "true" : count ? "mixed" : "false");
    });
    $("launchBar").classList.toggle("hidden", !ids.length);
    $("view-select").classList.toggle("has-selection", !!ids.length);
    $("selectionSummary").textContent = `已选 ${ids.length} 课 · ${total} 词`;
    $("selectionDetails").textContent = total ? `课本 ${tb} 个，老师补充 ${total - tb} 个` : "请调整听写范围";
    $("btnStartSelected").disabled = !total;
    $("btnStartSelectedText").textContent = total ? "开始听写" : "暂无词语";
    const st = computeStats();
    const quickWrongBtn = $("btnStartMistakesQuick");
    const hasQuick = st.dueMistakes > 0 || st.activeMistakes > 0;
    quickWrongBtn.classList.toggle("hidden", !hasQuick);
    quickWrongBtn.disabled = !hasQuick;
    const quickSpan = quickWrongBtn.querySelector("span");
    if (quickSpan) {
      if (st.dueMistakes > 0) {
        quickSpan.textContent = `今日复习 (${st.dueMistakes})`;
      } else if (st.activeMistakes > 0) {
        quickSpan.textContent = `错词本 (${st.activeMistakes})`;
      } else {
        quickSpan.textContent = "练错词";
      }
    }
    const options = [];
    if (state.sourceFilter !== "all") options.push(state.sourceFilter === "teacher" ? "只听老师补充" : "只听课本词语");
    if (!ids.length && state.orderMode === "random") options.push("随机顺序");
    $("activeOptions").classList.toggle("hidden", !options.length);
    $("activeOptions").innerHTML = options.join(" · ") + icon("down");
  }

  // 打开设置期间不跳词。关闭时仅恢复原本正在运行的倒计时。
  let resumeTimer = false;
  function openPrefs(mode) {
    const practice = $("view-practice").classList.contains("active");
    const dialog = $("prefs");
    const full = mode === "settings";
    const quickTime = mode === "interval";
    dialog.dataset.mode = mode;
    $("prefsTitle").textContent = full ? "听写设置" : quickTime ? "自动连播" : "书写方式";
    $("writingGroup").hidden = !full && mode !== "writing";
    $("intervalGroup").hidden = !full && !quickTime;
    $("filtersGroup").hidden = practice || !full;
    $("voiceSettingsDrawer").hidden = !full;
    $("photoSettings").hidden = !full || !photoReview;
    $("homeAutoDelay").hidden = practice;
    $("setAutoDelay").hidden = !practice;
    $("donePrefs").hidden = !full;
    resumeTimer = practice && autoTimerId && !autoTimerPaused;
    if (resumeTimer) toggleCountdown();
    syncSettingsUI();
    dialog.showModal();
    dialog.scrollTop = 0;
  }

  function markChoice(id, value) {
    $(id).querySelectorAll("button").forEach(button => {
      const pressed = (button.dataset.val ?? button.dataset.value) === String(value);
      button.classList.toggle("active", pressed);
      button.setAttribute("aria-pressed", String(pressed));
    });
  }

  function setWriting(value) {
    const inSession = $("view-practice").classList.contains("active") && state.session && !state.session.finished;
    if (inSession && state.session.writeMode !== value) {
      captureCurrentHandwriting();
      state.session.writeMode = value;
      renderPracticeView();
    }
    state.writeMode = value;
    syncWriteModeUI();
  }

  // ================= 视图 2：听写教室 =================

  function startSession({ title, lessonIds, words }) {
    if (!words || !words.length) {
      showToast("没有可听写的词语");
      return;
    }
    photoReview?.forget();
    const ordered = state.orderMode === "random" ? shuffle(words) : words.slice();
    state.reviewFilter = "all";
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
        pinyinShown: false,
        snapshots: [],
        strokesData: [],
        _preMistake: undefined,
        _gradeFeedback: null,
      })),
      index: 0,
      finished: false,
      savedToHistory: false,
      historyId: null,
      gradedDate: null,
      gradedAt: null,
    };

    // 新一轮不保留上一轮的批改内容和画布绑定。
    $("reviewGrid").replaceChildren();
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

    $("stageTitle").textContent = s.title;
    const pct = Math.round(((s.index + 1) / total) * 100);
    $("stageProgressFill").style.width = `${Math.max(4, pct)}%`;
    $("stageProgressText").textContent = `第 ${s.index + 1} / ${total} 词`;

    const toggleWriteBtn = $("btnToggleWriteMode");
    toggleWriteBtn.innerHTML = s.writeMode === "canvas" ? icon("pencil")+"改用纸笔" : icon("phone")+"屏幕手写";
    stageEl.classList.toggle("is-writing", s.writeMode === "canvas");
    toggleWriteBtn.classList.toggle("active", s.writeMode === "canvas");

    syncAutoDelayUI();

    $("curLessonChip").textContent = item.lessonLabel;
    $("curLessonChip").title = item.lessonTitle;
    $("curLessonChip").hidden = s.lessonIds.length === 1;
    const srcChip = $("curSourceChip");
    srcChip.textContent = item.source === "textbook" ? "课本原有" : "老师补充";
    srcChip.className = `source-chip ${item.source}`;

    const charChip = $("curCharCountChip");
    const charCount = Array.from(item.word).length;
    charChip.textContent = `${charCount} 个字`;
    charChip.classList.toggle("hidden", !state.settings.showCharCount);



    // 若非正在朗读，保持状态文案干净同步
    if (!isSpeakingWord) {
      $("btnReplayWord").classList.remove("playing");
      $("speakerLabel").textContent = "再听一遍";
      updateIdleAudioStatus();
    }

    // 听写中只提示拼音。整组完成后在批改页显示汉字。
    const pyEl = $("curPinyinDisplay");
    const pyBtn = $("btnTogglePinyin");
    const pinyin = /\p{Script=Han}/u.test(item.pinyin) ? "" : item.pinyin;
    pyEl.textContent = item.pinyinShown ? (pinyin || "（暂无拼音）") : "";
    pyEl.classList.toggle("hidden", !item.pinyinShown);
    pyBtn.textContent = item.pinyinShown ? "隐藏拼音" : "看拼音";
    pyBtn.setAttribute("aria-pressed", String(item.pinyinShown));

    // 屏幕田字格手写板区
    const hwPanel = $("handwritePanel");
    if (s.writeMode === "canvas") {
      hwPanel.classList.remove("hidden");
      initHandwriteCanvases(charCount, item);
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
    prevBtn.innerHTML = icon("left") + "上一个词";
    prevBtn.disabled = s.index === 0;
    prevBtn.addEventListener("click", goPrevWord);

    const nextBtn = document.createElement("button");
    nextBtn.type = "button";
    nextBtn.className = "primary-cta";
    nextBtn.innerHTML = isLast ? "对照批改" + icon("check") : "下一个词" + icon("next");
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
      s.gradedDate = s.gradedDate || todayKey();
      s.gradedAt = s.gradedAt || Date.now();
      state.reviewFilter = "all";
      window.scrollTo(0, 0);
      // 整组听写默认先全标“写对”，并记录批改前错词本快照以支持无损切换错/对和艾宾浩斯推进
      s.items.forEach((it) => {
        const key = getMistakeKey(it);
        if (it._preMistake === undefined) {
          it._preMistake = state.mistakes[key] ? clone(state.mistakes[key]) : null;
        }
        if (it.status === "pending") it.status = "right";
        syncItemMistakeState(it, s);
      });
      saveMistakes();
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
    const key = `${state.session.id}::${state.session.index}`;
    if (grid.dataset.boundKey === key && canvasCells.length === charCount) {
      return;
    }

    grid.dataset.boundKey = key;
    grid.innerHTML = "";
    canvasCells = [];
    globalStrokeOrder = [];

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    // 固定笔画坐标，横竖屏切换只调整显示大小。
    const cssSize = 148;
    grid.style.setProperty("--cells", String(Math.min(4, charCount)));

    for (let idx = 0; idx < charCount; idx++) {
      const cellEl = document.createElement("div");
      cellEl.className = "canvas-cell";

      const canvas = document.createElement("canvas");
      canvas.setAttribute("aria-label", `手写第 ${idx + 1} 个字`);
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
      clearBtn.title = `清空第 ${idx + 1} 格`;
      clearBtn.setAttribute("aria-label", clearBtn.title);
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
    const expectedKey = `${state.session.id}::${state.session.index}`;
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

  // 基于“本轮批改前原始快照”幂等计算单条词的错词本 & 艾宾浩斯状态
  // 无论家长在批改页反复点错/取消多少次，都绝不重复累加错次、不丢旧日期、不误删写对的旧错词
  function syncItemMistakeState(item, session, mistakes = state.mistakes) {
    const key = getMistakeKey(item);
    const prev = item._preMistake ? normalizeMistakeEntry(clone(item._preMistake)) : null;
    const today = (session && session.gradedDate) || todayKey();
    const now = (session && session.gradedAt) || Date.now();

    if (item.status === "check") {
      // 不把看不清的词算作答对，也不推进此前的错词复习。
      if (prev) mistakes[key] = prev;
      else delete mistakes[key];
      item._gradeFeedback = null;
      return;
    }
    if (item.status === "wrong") {
      const wrongDates = prev ? Array.from(new Set([today, ...(prev.wrongDates || [])])).sort().reverse() : [today];
      mistakes[key] = normalizeMistakeEntry({
        word: item.word,
        pinyin: item.pinyin || (prev && prev.pinyin) || "",
        source: item.source || (prev && prev.source) || "textbook",
        audio: item.audio || (prev && prev.audio) || "",
        lessonId: item.lessonId || (prev && prev.lessonId) || "",
        lessonLabel: item.lessonLabel || (prev && prev.lessonLabel) || "",
        lessonTitle: item.lessonTitle || (prev && prev.lessonTitle) || "",
        note: item.note || (prev && prev.note) || "",
        count: prev ? prev.count + 1 : 1,
        firstWrong: prev ? prev.firstWrong : now,
        firstWrongDate: prev ? prev.firstWrongDate : today,
        lastWrong: now,
        lastWrongDate: today,
        wrongDates,
        lastSessionId: session ? session.id : null,
        ...(item.photo?.status === "wrong" ? {
          photoSpelling:item.photo.text, photoIssue:item.photo.issue || "replace"
        } : {}),
        stage: 0,
        status: "active",
        nextReviewDate: today,
        streak: 0,
        rightCount: prev ? prev.rightCount : 0,
        lastRightAt: prev ? prev.lastRightAt : null,
        lastRightDate: prev ? prev.lastRightDate : null,
        masteredAt: null,
      });
      item._gradeFeedback = prev
        ? { type: "reset", text: `再次写错 · 已退回今日待补（累计错 ${prev.count + 1} 次）` }
        : { type: "new", text: "新入错词 · 今日待补" };
      return;
    }

    if (item._legacyRight) {
      mistakes[key] = item._legacyRight;
      item._gradeFeedback = null;
      return;
    }
    // item.status === "right"
    if (!prev) {
      // 本轮前不在错词本中，且本次写对（或误点错后取消）→ 保持不在错词本
      delete mistakes[key];
      item._gradeFeedback = null;
      return;
    }

    // 本轮前已在错词本中，且本次写对 → 绝不直接删除，按艾宾浩斯遗忘曲线稳步晋升
    if (prev.status === "mastered" || prev.stage >= MASTERED_STAGE) {
      mistakes[key] = normalizeMistakeEntry(
        Object.assign({}, prev, {
          rightCount: prev.rightCount + 1,
          lastRightAt: now,
          lastRightDate: today,
        })
      );
      item._gradeFeedback = { type: "mastered", text: "✓ 抽查过关 · 保持已牢记" };
      return;
    }

    const dueNow = isMistakeDue(prev, today);
    if (!dueNow) {
      // 未到下次复习日提前复习答对：记录练对次数，保持原定艾宾浩斯节奏，避免同天连刷毕业
      mistakes[key] = normalizeMistakeEntry(
        Object.assign({}, prev, {
          rightCount: prev.rightCount + 1,
          lastRightAt: now,
          lastRightDate: today,
        })
      );
      item._gradeFeedback = {
        type: "keep",
        text: `✓ 写对了 · 仍按第${prev.stage}阶 ${formatNextReviewLabel(prev, today)}`,
      };
      return;
    }

    const nextStage = prev.stage + 1;
    if (nextStage >= MASTERED_STAGE) {
      mistakes[key] = normalizeMistakeEntry(
        Object.assign({}, prev, {
          stage: MASTERED_STAGE,
          status: "mastered",
          nextReviewDate: "",
          streak: prev.streak + 1,
          rightCount: prev.rightCount + 1,
          lastRightAt: now,
          lastRightDate: today,
          masteredAt: now,
        })
      );
      item._gradeFeedback = { type: "mastered", text: "★ 6 轮过关 · 升级为已牢记" };
      return;
    }

    const intervalDays = EBBINGHAUS_INTERVALS[nextStage] || 1;
    const nextDate = addDaysToKey(today, intervalDays);
    mistakes[key] = normalizeMistakeEntry(
      Object.assign({}, prev, {
        stage: nextStage,
        status: "active",
        nextReviewDate: nextDate,
        streak: prev.streak + 1,
        rightCount: prev.rightCount + 1,
        lastRightAt: now,
        lastRightDate: today,
        masteredAt: null,
      })
    );
    const whenText = intervalDays === 1 ? "明天" : `${intervalDays} 天后`;
    item._gradeFeedback = {
      type: "up",
      text: `↑ 巩固第${nextStage}阶 · ${whenText}再复查`,
    };
  }

  // 拍照结果只绑定有本轮完整词序的记录。旧版推算的顺序不参与自动批改。
  let photoReview;
  let recordsChangedElsewhere = false;
  window.addEventListener("storage", ev => {
    if (!ev.key || [STORAGE_KEYS.MISTAKES, STORAGE_KEYS.HISTORY].includes(ev.key))
      recordsChangedElsewhere = true;
  });
  function lastPaper() {
    // 不使用旧版推算出来的顺序，也不绕过后续练习对旧词的锁定。
    return state.history.find(h => !h.reviewCleared && h.review?.writeMode === "paper" &&
      !h.review.legacy && !h.review.ink && h.review.items?.length === h.total && h.total);
  }
  function startPhotoReview(h) {
    if (!photoReview) return;
    if (state.session && !state.session.finished) return showToast("请先完成正在进行的听写");
    if (!h) {
      if (!photoReview.configured()) return photoReview.configure();
      return showToast("请先完成一轮纸笔听写，听完就可以拍照批改");
    }
    if (recordsChangedElsewhere) return showToast("其他页面修改了记录，请刷新后再批改");
    resumeReview(h);
    if (state.session?.historyId !== h.id) return;
    if (canScan(state.session,h)) photoReview.open();
    else showToast("这次听写没有可自动批改的词，请核对手动批改记录");
  }
  function canScan(s, record) {
    if (s.legacy || s.manualTotal || s.writeMode !== "paper" || !record?.review?.items ||
        record.review.ink || record.sessionId !== s.id || record.review.items.length !== s.items.length)
      return false;
    const keys = s.items.map(getMistakeKey);
    return new Set(keys).size === keys.length &&
      s.items.every((i,n) => getMistakeKey(record.review.items[n]) === keys[n]) &&
      s.items.some(i => !i._locked && !i.parentChecked && (i.status !== "wrong" || i.photo));
  }

  function syncRecordMarks(target, items) {
    const wrong = items.filter(i => i.status === "wrong");
    target.wrongCount = wrong.length;
    target.wrongWords = wrong.map(i => i.word);
    target.wrongKeys = wrong.map(getMistakeKey);
    const pending = items.filter(i => i.status === "check").length;
    if (pending) target.pendingCount = pending;
    else delete target.pendingCount;
    target.rate = pending ? null : Math.round(100 * (target.total - wrong.length) / target.total);
    if (target.review?.items?.length === items.length) {
      target.review.items.forEach((word,i) => {
        if (items[i].parentChecked) word.parentChecked = true;
        if (items[i].photo) word.photo = items[i].photo;
        else delete word.photo;
      });
    }
  }

  // 先在副本里算完整批次，再保存。识别失败、取消、切换记录或存储失败不部分记错。
  function applyScan(s, results) {
    const record = state.history.find(h => h.id === s.historyId);
    if (state.session !== s || !s.finished || !canScan(s, record) || recordsChangedElsewhere)
      throw Error("这次听写记录已变动，请刷新后打开对应批次。");
    const updated = clone(record);
    const mistakes = {...state.mistakes};
    const items = s.items.map((old,n) => {
      if (old._locked || old.parentChecked || (old.status === "wrong" && !old.photo)) return old;
      if (!results && !old.photo) return old;
      const item = {...old};
      if (results) {
        const {status,text,issue,extras} = results[n];
        item.photo = status === "right" ? {status} : {status,text,issue};
        if (extras) item.photo.extras = extras.map(({after,text}) => ({after,text}));
        item.status = status;
      } else {
        delete item.photo;
        item.status = "right";
      }
      syncItemMistakeState(item, s, mistakes);
      return item;
    });
    syncRecordMarks(updated, items);
    const history = state.history.map(h => h === record ? updated : h);
    const previous = localStorage.getItem(STORAGE_KEYS.MISTAKES);
    try {
      localStorage.setItem(STORAGE_KEYS.MISTAKES,JSON.stringify(mistakes));
      localStorage.setItem(STORAGE_KEYS.HISTORY,JSON.stringify(history));
    } catch {
      if (previous === null) localStorage.removeItem(STORAGE_KEYS.MISTAKES);
      else localStorage.setItem(STORAGE_KEYS.MISTAKES,previous);
      throw Error("浏览器空间不足，未保存自动批改。请先保留纸面答案。");
    }
    state.mistakes = mistakes;
    state.history = history;
    s.items = items;
    state.reviewFilter = "all";
    refreshGlobalBadges();
    renderSummaryView();
  }

  function locateWord(index) {
    if (!state.session) return;
    if (state.reviewFilter !== "all") {
      state.reviewFilter = "all";
      renderSummaryView();
    }
    const card = $("reviewGrid").querySelector('[data-round-index="' + index + '"]');
    if (!card) return;
    card.scrollIntoView({block:"center"});
    (card.querySelector(".scan-judge button") || card).focus({preventScroll:true});
    card.classList.add("scan-focus");
    setTimeout(() => card.classList.remove("scan-focus"),1800);
  }
  function focusCheck() {
    state.reviewFilter = "all";
    renderSummaryView();
    const target = document.querySelector(".scan-judge button");
    if (target) {
      target.scrollIntoView({block:"center"});
      target.focus({preventScroll:true});
    }
  }

  function renderSummaryView() {
    const s = state.session;
    if (!s) return;

    const total = s.manualTotal || s.items.length;
    const wrongItems = s.items.filter((it) => it.status === "wrong");
    const wrongCount = wrongItems.length;
    const pending = s.items.filter(i => i.status === "check").length;
    const rightCount = total - wrongCount - pending;
    const rate = total ? Math.round((rightCount / total) * 100) : 100;
    const hasExistingMistakes = s.items.some((it) => !!it._preMistake);

    const hasHandwritingMode =
      s.writeMode === "canvas" || s.items.some((it) => it.snapshots && it.snapshots.length > 0);

    $("sumTotal").textContent = total;
    $("sumRight").textContent = rightCount;
    $("sumWrong").textContent = wrongCount;
    $("sumRate").textContent = pending ? "待确认" : `${rate}%`;

    $("reviewTip").textContent = hasExistingMistakes
      ? "点写错的词会退回今日待补；写对的旧错词不会删掉，会按艾宾浩斯计划延后复查。"
      : "点一下写错的词，自动加入错词本。再点一次可取消。";

    if (s.legacy) $("reviewTip").textContent = "旧记录的顺序可能不同。请对照本子点写错的词，补标后会自动保存。";
    const manual = !!s.manualTotal;
    const query = $("reviewSearch").value.trim().toLowerCase();
    $("reviewSearchWrap").hidden = !manual;
    $("btnRetrySameSet").hidden = manual;
    $("summaryHeadline").textContent = manual ? "补记错词" : "对照批改";
    if (manual) $("reviewTip").textContent = "旧版没有留下完整词单。请对照本子，在词库中搜出写错的词，点一下补记。清空搜索可查看已标的错词。";
    const record = state.history.find(h => h.id === s.historyId);
    $("reviewInfo").textContent = record ? record.title + " · " + record.time : "";
    photoReview?.render(s, canScan(s,record), record?.time || "");
    if (!pending && s.items.some(i => i.photo)) $("reviewTip").textContent =
      ($("scanFlags").childElementCount ? "点标注可定位到原题。" : "") + "识别有误时，点词卡就能更正。";
    if (pending) $("reviewTip").textContent = s.items.some(i => i.status === "check" && !i._locked)
      ? `还有 ${pending} 个词待确认。请对照本子，选「写对了」或「写错了」。`
      : "未确认的词已在后续听写中批改，本次不再改动。";
    if (wrongCount === 0 && state.reviewFilter === "wrong") {
      state.reviewFilter = "all";
    }

    const filterBar = $("reviewFilterBar");
    if (filterBar) {
      filterBar.classList.toggle("hidden", manual || wrongCount === 0);
      $("btnReviewFilterAll").textContent = `全部 (${total})`;
      $("btnReviewFilterWrong").textContent = `只看错词 (${wrongCount})`;
      markChoice("reviewFilterSeg", state.reviewFilter);
    }

    const wrongBtn = $("btnPracticeWrongOnly");
    if (wrongCount > 0) {
      wrongBtn.classList.remove("hidden");
      wrongBtn.textContent = `重听错词 (${wrongCount})`;
    } else {
      wrongBtn.classList.add("hidden");
    }

    const grid = $("reviewGrid");
    grid.innerHTML = "";
    grid.classList.toggle("has-handwriting", hasHandwritingMode);

    s.items.forEach((item, idx) => {
      if (state.reviewFilter === "wrong" && item.status !== "wrong") return;
      const isWrong = item.status === "wrong";
      if (manual) {
        if (!query && !isWrong) return;
        const label = [item.word, item.lessonLabel, item.lessonTitle].join(" ");
        if (query && !label.includes(query) &&
            !normalizePinyinForSearch(item.pinyin).replace(/ /g,"").includes(normalizePinyinForSearch(query).replace(/ /g,""))) return;
      }
      const hasSnaps = item.snapshots && item.snapshots.length > 0;
      const fb = item._locked ? {type: "keep", text: item._locked} : item._gradeFeedback;
      const fbHtml = fb
        ? `<div class="review-eb-tag ${escapeHtml(fb.type)}">${escapeHtml(fb.text)}</div>`
        : "";

      const card = document.createElement("div");
      card.className = `review-card${isWrong ? " wrong" : ""}`;
      card.dataset.roundIndex = idx;
      card.tabIndex = 0;
      card.setAttribute("role", "checkbox");
      card.setAttribute("aria-checked", String(isWrong));
      card.setAttribute("aria-label", `第 ${idx + 1} 词 ${item.word}，标记为错词`);
      card.addEventListener("keydown", (ev) => {
        if (ev.target === card && ["Enter", "Space"].includes(ev.code)) {
          ev.preventDefault();
          card.click();
          const targetIdx = manual || state.reviewFilter === "wrong" ? 0 : idx;
          grid.children[targetIdx]?.focus({ preventScroll: true });
        }
      });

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
                <button type="button" class="tiny-btn review-play-btn" title="重听读音" aria-label="重听${escapeHtml(item.word)}">${icon("audio")}</button>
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
          ${fbHtml}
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
            <button type="button" class="tiny-btn review-play-btn" title="重听读音" aria-label="重听${escapeHtml(item.word)}">${icon("audio")}</button>
          </div>
          ${fbHtml}
        `;
      }

      if (manual) {
        card.querySelector(".review-card-head span").textContent = item.lessonLabel;
        if (!isWrong) card.querySelector(".review-status-pill").textContent = "点此补记";
      }
      if (item._locked) card.setAttribute("aria-disabled","true");
      card.querySelector(".review-play-btn").addEventListener("click", (ev) => {
        ev.stopPropagation();
        quickPlayWord(item);
      });

      function decide(status) {
        if (item._locked) return showToast(item._locked);
        if (manual && !isWrong && wrongCount >= total) return showToast("已达到本次听写词数");
        if (recordsChangedElsewhere) return showToast("其他页面修改了记录，请刷新后再批改");
        item.status = status;
        if (item.photo) item.parentChecked = true;
        syncItemMistakeState(item, s);
        saveMistakes();
        updateLatestHistoryRecord();
        refreshGlobalBadges();
        renderSummaryView();
      }
      photoReview?.decorate(card,item,decide);
      card.addEventListener("click", () => {
        if (item.status !== "check") decide(item.status === "wrong" ? "right" : "wrong");
      });

      grid.appendChild(card);
    });
    if (manual && !grid.childElementCount) grid.textContent = query ? "没找到这个词，试试只输入一个字。" : "还没有标错的词。";
  }

  // ================= 错词本、艾宾浩斯与历史记录 =================

  function snapshotReview(s) {
    // 保留原顺序及批改前状态。错对以同一条历史的 wrongKeys 为准。
    const items = s.items.map(({status, pinyinShown, snapshots, strokesData, _gradeFeedback, ...word}) => word);
    const review = {items, gradedAt: s.gradedAt, writeMode: s.writeMode, legacy: s.legacy};
    if (s.items.some(it => it.strokesData?.length)) {
      review.ink = s.items.map(it => it.strokesData.map(cell =>
        cell.map(stroke => stroke.map(p => [Math.round(p.x), Math.round(p.y)]))));
    }
    return review;
  }

  function restoreInk(cells) {
    if (!cells?.length) return [];
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 148;
    const ctx = canvas.getContext("2d");
    return cells.map(cell => {
      const strokes = cell.map(stroke => stroke.map(([x,y]) => ({x,y})));
      redrawCanvasCell({ctx, size: 148, strokes});
      return canvas.toDataURL();
    });
  }

  function getReviewData(h, includeCandidates = false) {
    if (!h || h.reviewCleared || !h.total) return null;
    if (h.review?.items?.length === h.total) return h.review;
    if (!h.sessionId || !Array.isArray(h.wrongKeys)) return null;
    // v4 只存课号、总词数和错词。仅采用范围唯一、包含全部已标错词的词单。
    const wrong = new Set(h.wrongKeys);
    const end = h.timestamp || h.id;
    const start = Number(h.sessionId.split("_")[0]);
    const inRound = t => t && start <= t && t <= end;
    let words;
    if (h.lessonIds?.length && !h.manualMarks) {
      const all = collectWordsForLessons(h.lessonIds, "all");
      const matches = [all, ...["textbook","teacher"].map(src => all.filter(w => w.source === src))]
        .filter(group => group.length === h.total && group.filter(w => wrong.has(getMistakeKey(w))).length === wrong.size);
      if (matches.length && matches.every(group => group[0] === matches[0][0])) words = matches[0];
    } else if (!h.manualMarks) {
      // 旧错词复习会给整批写对的词打上同一时间戳，写错的则有本轮编号。
      const entries = Object.values(state.mistakes).filter(m =>
        wrong.has(getMistakeKey(m)) ? m.lastSessionId === h.sessionId : inRound(m.lastRightAt));
      const times = new Set(entries.map(m => wrong.has(getMistakeKey(m)) ? m.lastWrong : m.lastRightAt));
      if (entries.length === h.total && times.size === 1 &&
          entries.filter(m => wrong.has(getMistakeKey(m))).length === wrong.size) {
        // 旧版默认先读刚写错的词，再读到期复习词。第一阶对应本轮刚从待补升阶的词。
        if (!wrong.size && /^(今日错词复习|今天新错专项听写|往日待补错词听写)/.test(h.title)) {
          const fresh = entries.filter(m => m.stage === 1)
            .sort((a,b) => b.lastWrong - a.lastWrong || b.count - a.count);
          entries.splice(0, entries.length, ...fresh, ...entries.filter(m => m.stage !== 1));
        }
        words = entries.map(({word, pinyin, source, audio, note, lessonId, lessonLabel, lessonTitle}) =>
          ({word, pinyin, source, audio, note, lessonId, lessonLabel, lessonTitle}));
      }
    }
    // 随机抽测等缺词单的旧记录只补记家长指定的错词，绝不把全册计入成绩。
    const manual = !words;
    if (manual) {
      if (!includeCandidates) return {manual, items: []};
      words = collectWordsForLessons(state.vocab.lessons.map(l => l.id), "all");
      const known = new Set(words.map(getMistakeKey));
      for (const w of resolveHistoryWrongWords(h)) {
        if (!known.has(getMistakeKey(w))) words.push(w);
      }
    }
    const items = words.map(w => {
      const key = getMistakeKey(w);
      if (h.manualMarks?.[key]) return h.manualMarks[key];
      const m = state.mistakes[key];
      const item = {...w, _preMistake: null};
      if (!m) return item;
      if (wrong.has(key)) {
        // 有多次旧错记录时，旧版没有保存上次的复习阶数，不能安全撤销。
        if (m.count > 1 || m.lastSessionId !== h.sessionId) item._locked = "旧版未保存此前的复习进度";
      } else if (inRound(m.lastRightAt)) {
        // 旧版已默认记过一次写对。补标时扣回这一次，取消时原样还原。
        item._legacyRight = m;
        item._preMistake = {...m, rightCount: Math.max(0, m.rightCount - 1), lastRightAt: null, lastRightDate: null};
      } else {
        item._locked = "复习进度已变更";
      }
      return item;
    });
    return {items, gradedAt: end, writeMode: "paper", legacy: true, manual};
  }

  function resumeReview(h) {
    const review = getReviewData(h, true);
    if (!review) return showToast("旧记录中没有完整词单");
    if (state.session?.historyId === h.id) return switchTab("practice");
    if (state.session && !state.session.finished &&
        !confirm("还有听写没完成，结束当前听写并打开这次批改吗？")) return;
    stopAudioAndTimer();
    $("reviewSearch").value = "";
    state.session = buildReviewSession(h, review);
    state.reviewFilter = "all";
    refreshGlobalBadges();
    switchTab("practice");
  }

  function buildReviewSession(h, review, includeInk = true) {
    const wrong = new Set(h.wrongKeys);
    const newer = new Set();
    for (const record of state.history) {
      if (record === h) break;
      for (const word of getReviewData(record)?.items || []) newer.add(getMistakeKey(word));
    }
    const s = {
      id: h.sessionId, title: h.title, lessonIds: h.lessonIds, historyId: h.id,
      gradedAt: review.gradedAt, gradedDate: h.dateKey || toDateKey(h.timestamp || h.id),
      writeMode: review.writeMode, finished: true, savedToHistory: true, legacy: review.legacy,
      index: h.total - 1, items: [], manualTotal: review.manual ? h.total : 0,
    };
    s.items = review.items.map((word, i) => {
      const key = getMistakeKey(word);
      const m = state.mistakes[key];
      const item = {...word, status: wrong.has(key) ? "wrong" : "right",
        snapshots: includeInk ? restoreInk(review.ink?.[i]) : [], strokesData: []};
      if (!item.parentChecked && item.photo?.status === "check") item.status = "check";
      if (newer.has(key) || Math.max(m?.lastWrong || 0, m?.lastRightAt || 0) > h.timestamp) {
        item._locked = "已在后续听写中批改";
      }
      // 只计算提示文字，打开批改页本身不改写错词本、不推进复习。
      if (!s.legacy) syncItemMistakeState(item, s, {});
      return item;
    });
    return s;
  }

  function recordSessionHistory() {
    const s = state.session;
    if (!s || s.savedToHistory) return;
    s.savedToHistory = true;
    const wrongItems = s.items.filter((i) => i.status === "wrong");
    const wrongWords = wrongItems.map((i) => i.word);
    const wrongKeys = wrongItems.map((i) => getMistakeKey(i));
    const total = s.items.length;
    const rate = total ? Math.round(((total - wrongWords.length) / total) * 100) : 100;
    const historyId = Date.now();
    s.historyId = historyId;
    state.history.unshift({
      id: historyId,
      sessionId: s.id,
      timestamp: historyId,
      dateKey: s.gradedDate || todayKey(),
      time: new Date().toLocaleString("zh-CN", { hour12: false }),
      title: s.title,
      lessonIds: s.lessonIds,
      total,
      wrongCount: wrongWords.length,
      wrongWords,
      wrongKeys,
      rate,
      review: snapshotReview(s),
    });
    saveHistory();
  }

  function updateLatestHistoryRecord(s = state.session) {
    if (!s || !state.history.length) return;
    const target = state.history.find((h) => h.id === s.historyId);
    if (!target) return;
    // 首次补改旧记录时固定词单，后续不再依赖词库或复习时间推断。
    if (s.manualTotal) {
      const marks = snapshotReview({...s, items:s.items.filter(i => i.status === "wrong")}).items;
      target.manualMarks = Object.fromEntries(marks.map(w => [getMistakeKey(w), w]));
    } else if (!target.review) target.review = snapshotReview(s);
    syncRecordMarks(target,s.items);
    saveHistory();
  }

  function findVocabWordObject(lessonId, wordText) {
    if (lessonId) {
      const lesson = state.vocab.lessons.find((l) => l.id === lessonId);
      const found = lesson?.words.find((w) => w.word === wordText);
      if (found) {
        return {
          ...found,
          lessonId: lesson.id,
          lessonLabel: lesson.label,
          lessonTitle: lesson.title,
        };
      }
    }
    for (const lesson of state.vocab.lessons) {
      const found = lesson.words.find((w) => w.word === wordText);
      if (found) {
        return {
          ...found,
          lessonId: lesson.id,
          lessonLabel: lesson.label,
          lessonTitle: lesson.title,
        };
      }
    }
    return null;
  }

  function resolveHistoryWrongWords(h) {
    if (!h) return [];
    const out = [];
    const seen = new Set();
    if (Array.isArray(h.wrongKeys) && h.wrongKeys.length) {
      for (const key of h.wrongKeys) {
        if (seen.has(key)) continue;
        seen.add(key);
        if (state.mistakes[key]) {
          out.push(state.mistakes[key]);
          continue;
        }
        const [lessonId, ...wordParts] = String(key).split("::");
        const wordText = wordParts.join("::");
        const fromVocab = findVocabWordObject(lessonId, wordText);
        if (fromVocab) out.push(fromVocab);
        else if (wordText) {
          out.push({
            id: `hist_${key}`,
            word: wordText,
            pinyin: "",
            source: "textbook",
            audio: "",
            note: "",
            lessonId: lessonId || "",
            lessonLabel: "",
            lessonTitle: "",
          });
        }
      }
      return out;
    }

    if (Array.isArray(h.wrongWords) && h.wrongWords.length) {
      const lessonHint = Array.isArray(h.lessonIds) && h.lessonIds.length === 1 ? h.lessonIds[0] : "";
      for (const wordText of h.wrongWords) {
        if (!wordText || seen.has(wordText)) continue;
        seen.add(wordText);
        const mHit = Object.values(state.mistakes).find(
          (m) => m.word === wordText && (!lessonHint || m.lessonId === lessonHint)
        ) || Object.values(state.mistakes).find((m) => m.word === wordText);
        if (mHit) {
          out.push(mHit);
          continue;
        }
        const fromVocab = findVocabWordObject(lessonHint, wordText);
        if (fromVocab) out.push(fromVocab);
        else {
          out.push({
            id: `hist_${wordText}`,
            word: wordText,
            pinyin: "",
            source: "textbook",
            audio: "",
            note: "",
            lessonId: lessonHint,
            lessonLabel: "",
            lessonTitle: "",
          });
        }
      }
    }
    return out;
  }

  function getMistakeBuckets(today = todayKey()) {
    const entries = Object.entries(state.mistakes);
    const active = [];
    const mastered = [];
    for (const pair of entries) {
      const e = pair[1];
      if (e.status === "mastered" || e.stage >= MASTERED_STAGE) mastered.push(pair);
      else active.push(pair);
    }

    const freshDue = active
      .filter(([, e]) => (e.stage || 0) <= 0)
      .sort((a, b) => b[1].lastWrong - a[1].lastWrong || b[1].count - a[1].count);

    const todayFreshDue = freshDue.filter(([, e]) => (e.lastWrongDate || toDateKey(e.lastWrong)) === today);
    const olderFreshDue = freshDue.filter(([, e]) => (e.lastWrongDate || toDateKey(e.lastWrong)) !== today);

    const scheduledDue = active
      .filter(([, e]) => (e.stage || 0) > 0 && isMistakeDue(e, today))
      .sort(
        (a, b) =>
          (a[1].nextReviewDate || "").localeCompare(b[1].nextReviewDate || "") ||
          a[1].stage - b[1].stage ||
          b[1].count - a[1].count
      );

    const due = [...todayFreshDue, ...olderFreshDue, ...scheduledDue];

    const allSorted = active.slice().sort((a, b) => {
      const aFresh = (a[1].stage || 0) === 0 ? 0 : 1;
      const bFresh = (b[1].stage || 0) === 0 ? 0 : 1;
      if (aFresh !== bFresh) return aFresh - bFresh;
      if (aFresh === 0) return b[1].lastWrong - a[1].lastWrong;
      const aDue = isMistakeDue(a[1], today) ? 0 : 1;
      const bDue = isMistakeDue(b[1], today) ? 0 : 1;
      if (aDue !== bDue) return aDue - bDue;
      return (
        (a[1].nextReviewDate || "").localeCompare(b[1].nextReviewDate || "") ||
        a[1].stage - b[1].stage ||
        b[1].lastWrong - a[1].lastWrong
      );
    });

    const dateMap = new Map();
    for (const pair of active) {
      const dk = pair[1].lastWrongDate || toDateKey(pair[1].lastWrong);
      if (!dateMap.has(dk)) dateMap.set(dk, []);
      dateMap.get(dk).push(pair);
    }
    const byDate = Array.from(dateMap.entries())
      .sort((a, b) => b[0].localeCompare(a[0]))
      .map(([dateKey, items]) => {
        items.sort((a, b) => {
          const aStage = (a[1].stage || 0) === 0 ? 0 : 1;
          const bStage = (b[1].stage || 0) === 0 ? 0 : 1;
          if (aStage !== bStage) return aStage - bStage;
          return b[1].lastWrong - a[1].lastWrong || b[1].count - a[1].count;
        });
        return {
          dateKey,
          heading: formatDateHeading(dateKey, today),
          shortLabel: formatFriendlyDate(dateKey, today),
          items,
        };
      });

    mastered.sort((a, b) => (b[1].masteredAt || b[1].lastWrong) - (a[1].masteredAt || a[1].lastWrong));

    return { active, freshDue, todayFreshDue, olderFreshDue, scheduledDue, due, allSorted, byDate, mastered };
  }

  function getRecentWrongBatch(buckets) {
    // 1) 优先取最近一条带错词的听写记录（只要其中至少还有 1 个未标为已牢记，或就是今天刚考的）
    const today = todayKey();
    for (const h of state.history) {
      if (!h.wrongCount || !h.wrongWords || !h.wrongWords.length) continue;
      const words = resolveHistoryWrongWords(h);
      if (!words.length) continue;
      const stillActiveCount = words.filter((w) => {
        const m = state.mistakes[getMistakeKey(w)];
        return m && m.status !== "mastered";
      }).length;
      if (stillActiveCount === 0 && h.dateKey !== today) continue;
      const pendingFreshCount = words.filter((w) => {
        const m = state.mistakes[getMistakeKey(w)];
        return m && m.status !== "mastered" && (m.stage || 0) === 0;
      }).length;
      return {
        source: "history",
        title: h.title || "最近一次听写",
        timeLabel: h.time ? String(h.time).replace(/^\d{4}\//, "") : "",
        words,
        pendingFreshCount,
      };
    }

    // 2) 若听写记录被清空，但存在刚错待补的词，则按最新一批 sessionId 或最新日期汇总
    if (buckets.freshDue.length) {
      const latestEntry = buckets.freshDue[0][1];
      let batch;
      if (latestEntry.lastSessionId) {
        batch = buckets.freshDue.filter(([, e]) => e.lastSessionId === latestEntry.lastSessionId);
      } else {
        batch = buckets.freshDue.filter(([, e]) => e.lastWrongDate === latestEntry.lastWrongDate);
      }
      if (batch.length) {
        return {
          source: "mistakes",
          title: `${formatFriendlyDate(latestEntry.lastWrongDate, today)}刚错`,
          timeLabel: "",
          words: batch.map(([, e]) => e),
          pendingFreshCount: batch.length,
        };
      }
    }
    return null;
  }

  function getCurrentMistakeTabPairs(buckets) {
    if (state.mistakeTab === "due") return buckets.due;
    if (state.mistakeTab === "byDate") return buckets.byDate.flatMap((g) => g.items);
    if (state.mistakeTab === "all") return buckets.allSorted;
    if (state.mistakeTab === "mastered") return buckets.mastered;
    return buckets.due;
  }

  function renderStageDotsHtml(stage, isMastered) {
    if (isMastered) return `<span class="eb-mastered-pill">${icon("check")}已牢记</span>`;
    let dots = "";
    for (let i = 1; i <= 5; i++) {
      dots += `<i class="eb-dot${i <= stage ? " on" : ""}"></i>`;
    }
    return `<span class="eb-dots" aria-hidden="true">${dots}</span>`;
  }

  function createMistakeCardElement(key, item, today) {
    const isMastered = item.status === "mastered" || item.stage >= MASTERED_STAGE;
    const isFresh = !isMastered && (item.stage || 0) <= 0;
    const isDue = !isMastered && isMistakeDue(item, today);
    const isPicked = state.mistakePickMode && state.pickedMistakeKeys.has(key);

    const card = document.createElement("div");
    card.className = `mistake-card${isFresh ? " is-fresh" : isDue ? " is-due" : isMastered ? " is-mastered" : " is-scheduled"}${state.mistakePickMode ? " is-pickable" : ""}${isPicked ? " is-picked" : ""}`;
    card.dataset.key = key;

    const dateTag = formatFriendlyDate(item.lastWrongDate || toDateKey(item.lastWrong), today);
    const statusText = isMastered
      ? `累计练对 ${item.rightCount || 0} 次`
      : isFresh
      ? "刚错待补"
      : `第${item.stage}阶 · ${formatNextReviewLabel(item, today)}`;

    card.innerHTML = `
      <div class="mistake-card-top">
        <span class="mistake-meta-left">
          <span class="lesson-code">${escapeHtml(item.lessonLabel)}</span>
          <span class="mistake-date-tag">${escapeHtml(dateTag)}错</span>
        </span>
        ${
          state.mistakePickMode
            ? `<span class="pick-check-badge${isPicked ? " checked" : ""}" aria-hidden="true">${isPicked ? icon("check") : ""}</span>`
            : `<span class="mistake-count-tag">错 ${item.count} 次</span>`
        }
      </div>
      <div class="mistake-py">${escapeHtml(item.pinyin)}</div>
      <div class="mistake-word" title="${state.mistakePickMode ? "点击勾选此词" : "点击听发音"}">${escapeHtml(item.word)}</div>
      <div class="eb-progress-row">
        ${renderStageDotsHtml(item.stage || 0, isMastered)}
        <span class="eb-status-text ${isFresh ? "fresh" : isDue ? "due" : isMastered ? "mastered" : "wait"}">${escapeHtml(statusText)}</span>
      </div>
      <div class="mistake-foot">
        <button type="button" class="tiny-btn play-m-btn">${icon("audio")}听读音</button>
        ${
          isMastered
            ? `<button type="button" class="tiny-btn relearn-btn">再巩固</button>`
            : ""
        }
      </div>
    `;

    if (item.photoIssue || item.photoSpelling) photoReview?.mistake(card,item);
    if (state.mistakePickMode) {
      card.addEventListener("click", (ev) => {
        if (ev.target.closest("button")) return;
        if (state.pickedMistakeKeys.has(key)) state.pickedMistakeKeys.delete(key);
        else state.pickedMistakeKeys.add(key);
        renderMistakesView();
      });
    } else {
      card.querySelector(".mistake-word").addEventListener("click", () => quickPlayWord(item));
    }

    card.querySelector(".play-m-btn").addEventListener("click", (ev) => {
      ev.stopPropagation();
      quickPlayWord(item);
    });

    const relearnBtn = card.querySelector(".relearn-btn");
    if (relearnBtn) {
      relearnBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        if (!state.mistakes[key]) return;
        const t = todayKey();
        state.mistakes[key] = normalizeMistakeEntry(
          Object.assign({}, state.mistakes[key], {
            stage: 0,
            status: "active",
            nextReviewDate: t,
            streak: 0,
            masteredAt: null,
          })
        );
        saveMistakes();
        showToast(`已将「${item.word}」放回今日待复习`);
        renderMistakesView();
      });
    }

    return card;
  }

  function buildMistakeGroupSection({ title, subtitle, pairs, today, sessionTitle, playLabel }) {
    const sec = document.createElement("section");
    sec.className = "mistake-group";
    const head = document.createElement("div");
    head.className = "mistake-group-head";
    head.innerHTML = `
      <div class="mistake-group-meta">
        <h3>${escapeHtml(title)} <span>${pairs.length} 词</span></h3>
        ${subtitle ? `<p>${escapeHtml(subtitle)}</p>` : ""}
      </div>
      <div class="mistake-group-actions">
        <button type="button" class="tiny-btn group-play-btn">${icon("play")}${escapeHtml(playLabel || "听写这批")}</button>
      </div>
    `;
    const words = pairs.map(([, e]) => e);
    head.querySelector(".group-play-btn").addEventListener("click", () => {
      startSession({ title: sessionTitle || `${title}（${words.length} 词）`, lessonIds: [], words });
    });

    const grid = document.createElement("div");
    grid.className = "mistakes-grid";
    for (const [k, item] of pairs) {
      grid.appendChild(createMistakeCardElement(k, item, today));
    }
    sec.append(head, grid);
    return sec;
  }

  function renderMistakesView() {
    refreshGlobalBadges();
    const today = todayKey();
    const buckets = getMistakeBuckets(today);
    const totalAllRecords = buckets.active.length + buckets.mastered.length;

    // 清理已不存在的勾选项
    for (const k of Array.from(state.pickedMistakeKeys)) {
      if (!state.mistakes[k]) state.pickedMistakeKeys.delete(k);
    }

    const toolbar = $("mistakesToolbar");
    toolbar.classList.toggle("hidden", totalAllRecords === 0);
    $("cntMistakeDue").textContent = buckets.due.length;
    $("cntMistakeDate").textContent = buckets.active.length;
    $("cntMistakeAll").textContent = buckets.active.length;
    $("cntMistakeMastered").textContent = buckets.mastered.length;
    markChoice("mistakeTabBar", state.mistakeTab);

    const ebHint = $("ebbinghausHint");
    if (ebHint) {
      if (state.mistakeTab === "all" && buckets.active.length > 0) {
        ebHint.textContent = "遗忘曲线巩固规则：写对依次在 1 天 → 2 天 → 4 天 → 7 天 → 15 天后再次出现，6 轮跨天全对才自动移入「已牢记」；写错会退回重新巩固。";
        ebHint.classList.remove("hidden");
      } else if (state.mistakeTab === "byDate" && buckets.byDate.length > 0) {
        ebHint.textContent = "按最近写错的日期自动分开，昨天补过的和今天新错的互不混杂，可按天查看或单独听写。";
        ebHint.classList.remove("hidden");
      } else {
        ebHint.classList.add("hidden");
      }
    }

    // 最近一次刚错提醒条
    const recentBanner = $("recentWrongBanner");
    const recentBatch = getRecentWrongBatch(buckets);
    if (recentBatch && totalAllRecords > 0) {
      const previewWords = recentBatch.words.slice(0, 10).map((w) => w.word).join("、");
      const moreSuffix = recentBatch.words.length > 10 ? ` 等 ${recentBatch.words.length} 词` : "";
      const freshHint = recentBatch.pendingFreshCount > 0
        ? `仍有 ${recentBatch.pendingFreshCount} 词待补`
        : "本批已补过，可随时再强化";
      recentBanner.classList.remove("hidden");
      recentBanner.innerHTML = `
        <div class="recent-wrong-info">
          <div class="recent-wrong-title">
            <span class="recent-tag">最近刚错</span>
            <strong>${escapeHtml(recentBatch.title)} · 错 ${recentBatch.words.length} 词</strong>
            ${recentBatch.timeLabel ? `<span class="recent-time">${escapeHtml(recentBatch.timeLabel)}</span>` : ""}
          </div>
          <p class="recent-wrong-words">${escapeHtml(previewWords + moreSuffix)} <em>（${escapeHtml(freshHint)}）</em></p>
        </div>
        <div class="recent-wrong-btns">
          <button type="button" class="tiny-btn recent-play-btn" id="btnRecentPlay">${icon("play")}重听这 ${recentBatch.words.length} 词</button>
        </div>
      `;
      $("btnRecentPlay").addEventListener("click", () => {
        startSession({
          title: `重听最近错词（${recentBatch.words.length} 词）`,
          lessonIds: [],
          words: recentBatch.words,
        });
      });
    } else {
      recentBanner.classList.add("hidden");
      recentBanner.innerHTML = "";
    }

    const currentPairs = getCurrentMistakeTabPairs(buckets);
    const currentWords = currentPairs.map(([, e]) => e);

    // 顶部操作按钮状态
    document.querySelector(".mistakes-actions").hidden = totalAllRecords === 0;
    $("btnClearAllMistakes").disabled = totalAllRecords === 0;
    $("btnClearHistory").hidden = !state.history.length;

    const pickToggleBtn = $("btnToggleMistakePick");
    pickToggleBtn.classList.toggle("hidden", currentPairs.length === 0);
    pickToggleBtn.textContent = state.mistakePickMode ? "完成挑词" : "挑词";
    pickToggleBtn.classList.toggle("active-pick", state.mistakePickMode);

    const dictateBtn = $("btnDictateAllMistakes");
    const dictateLabel = $("btnDictateMistakesLabel");
    dictateBtn.disabled = currentWords.length === 0;
    const tabBtnLabels = {
      due: `听写今日待复习 (${currentWords.length})`,
      byDate: `听写全部错词 (${currentWords.length})`,
      all: `听写全部错词 (${currentWords.length})`,
      mastered: `抽查已牢记 (${currentWords.length})`,
    };
    dictateLabel.textContent = currentWords.length ? tabBtnLabels[state.mistakeTab] || "听写错词" : "听写错词";

    // 主列表渲染
    const container = $("mistakesContainer");
    container.innerHTML = "";
    container.classList.remove("is-grouped");

    if (totalAllRecords === 0) {
      state.mistakePickMode = false;
      state.pickedMistakeKeys.clear();
      container.innerHTML = `
        <div class="empty-card" style="grid-column: 1 / -1; margin: 0;">
          <div class="empty-icon">${icon("note")}</div>
          <h2>暂时没有错词</h2>
          <p>批改时点一下写错的词，会自动按日期和艾宾浩斯遗忘曲线安排复习。</p>
        </div>
      `;
    } else if (state.mistakeTab === "due") {
      if (!buckets.due.length) {
        const nextUp = buckets.allSorted.find(([, e]) => (e.stage || 0) > 0);
        const nextTip = nextUp
          ? `下一次复习：${formatNextReviewLabel(nextUp[1], today)}（共 ${buckets.active.length} 词正在按遗忘曲线巩固中）。`
          : `已有 ${buckets.mastered.length} 个词归入「已牢记」。`;
        container.innerHTML = `
          <div class="empty-card" style="grid-column: 1 / -1; margin: 0;">
            <div class="empty-icon">${icon("check")}</div>
            <h2>今日错词已全部复习完</h2>
            <p>${escapeHtml(nextTip)}</p>
            ${
              buckets.active.length
                ? `<button type="button" class="secondary-cta empty-jump-btn" id="btnJumpToAllMistakes">查看巩固计划 (${buckets.active.length})</button>`
                : ""
            }
          </div>
        `;
        const jumpBtn = $("btnJumpToAllMistakes");
        if (jumpBtn) {
          jumpBtn.addEventListener("click", () => {
            state.mistakeTab = "all";
            renderMistakesView();
          });
        }
      } else {
        const dueGroups = [];
        if (buckets.todayFreshDue.length) {
          dueGroups.push({
            title: "今天新错",
            subtitle: "今天刚写错的词，照着写几遍后可单独听写过关",
            pairs: buckets.todayFreshDue,
            sessionTitle: `今天新错专项听写（${buckets.todayFreshDue.length} 词）`,
            playLabel: "听写今天",
          });
        }
        if (buckets.olderFreshDue.length) {
          dueGroups.push({
            title: "往日待补",
            subtitle: "之前错后尚未听写过关的词，和今天新错分开看更清楚",
            pairs: buckets.olderFreshDue,
            sessionTitle: `往日待补错词听写（${buckets.olderFreshDue.length} 词）`,
            playLabel: "听写这批",
          });
        }
        if (buckets.scheduledDue.length) {
          dueGroups.push({
            title: "今日到期复查",
            subtitle: "以前补过、按遗忘曲线今天到期该复习的词",
            pairs: buckets.scheduledDue,
            sessionTitle: `到期复查听写（${buckets.scheduledDue.length} 词）`,
            playLabel: "听写复查",
          });
        }
        if (dueGroups.length > 1) {
          container.classList.add("is-grouped");
          for (const g of dueGroups) {
            container.appendChild(buildMistakeGroupSection({ ...g, today }));
          }
        } else {
          for (const [k, item] of buckets.due) {
            container.appendChild(createMistakeCardElement(k, item, today));
          }
        }
      }
    } else if (state.mistakeTab === "byDate") {
      if (!buckets.byDate.length) {
        container.innerHTML = `
          <div class="empty-card" style="grid-column: 1 / -1; margin: 0;">
            <div class="empty-icon">${icon("check")}</div>
            <h2>当前没有待巩固的错词</h2>
            <p>已牢记的词可以在「已牢记」分类里随时查看。</p>
          </div>
        `;
      } else {
        container.classList.add("is-grouped");
        for (const group of buckets.byDate) {
          const freshCnt = group.items.filter(([, e]) => (e.stage || 0) === 0).length;
          const sub = freshCnt > 0
            ? `${freshCnt} 词待补写，${group.items.length - freshCnt} 词已补过按曲线巩固中`
            : "当天错词均已补过，正在按艾宾浩斯曲线巩固";
          container.appendChild(
            buildMistakeGroupSection({
              title: group.heading,
              subtitle: sub,
              pairs: group.items,
              today,
              sessionTitle: `${group.shortLabel}错词专项听写（${group.items.length} 词）`,
              playLabel: "听写这天",
            })
          );
        }
      }
    } else if (state.mistakeTab === "all") {
      if (!buckets.allSorted.length) {
        container.innerHTML = `
          <div class="empty-card" style="grid-column: 1 / -1; margin: 0;">
            <div class="empty-icon">${icon("check")}</div>
            <h2>全部错词都已牢记啦</h2>
            <p>可在「已牢记」里随时抽查，或继续听写新课文。</p>
          </div>
        `;
      } else {
        for (const [k, item] of buckets.allSorted) {
          container.appendChild(createMistakeCardElement(k, item, today));
        }
      }
    } else if (state.mistakeTab === "mastered") {
      if (!buckets.mastered.length) {
        container.innerHTML = `
          <div class="empty-card" style="grid-column: 1 / -1; margin: 0;">
            <div class="empty-icon">${icon("note")}</div>
            <h2>还没有已牢记的错词</h2>
            <p>错词按遗忘曲线依次在 1→2→4→7→15 天后听写全部写对，才会自动移入这里，防止手滑误删。</p>
          </div>
        `;
      } else {
        for (const [k, item] of buckets.mastered) {
          container.appendChild(createMistakeCardElement(k, item, today));
        }
      }
    }

    // 更新挑词悬浮栏
    const pickBar = $("mistakePickBar");
    const showPickBar = state.mistakePickMode && currentPairs.length > 0;
    pickBar.classList.toggle("hidden", !showPickBar);
    $("view-mistakes").classList.toggle("has-selection", showPickBar);
    if (showPickBar) {
      const visibleKeys = new Set(currentPairs.map(([k]) => k));
      const pickedInView = Array.from(state.pickedMistakeKeys).filter((k) => visibleKeys.has(k));
      $("mistakePickSummary").textContent = `已选 ${pickedInView.length} 词`;
      const allPicked = currentPairs.length > 0 && pickedInView.length === currentPairs.length;
      $("btnPickSelectAll").textContent = allPicked ? "取消全选" : "全选当前";
      $("btnDictatePicked").disabled = pickedInView.length === 0;
    }

    // 渲染历史记录（带快捷重听这批错词）
    const histEl = $("historyContainer");
    histEl.innerHTML = "";
    if (!state.history.length) {
      histEl.innerHTML = `<div style="color: var(--ink-muted); font-size: 13.5px;">暂无听写记录</div>`;
    } else {
      for (const h of state.history.slice(0, 15)) {
        const wrongList = resolveHistoryWrongWords(h);
        const canReview = getReviewData(h);
        const row = document.createElement("div");
        row.className = "history-row";
        row.innerHTML = `
          <div class="history-main">
            <div>
              <strong>${escapeHtml(h.title)}</strong>
              <span style="color:var(--ink-muted); margin-left:8px;">${escapeHtml(h.time)}</span>
            </div>
            <div class="history-tags">
              <span class="cnt-tag score">${h.pendingCount ? `待确认 ${Number(h.pendingCount)} 词` : `正确率 ${Number(h.rate)}%`}</span>
              <span class="cnt-tag tb" style="margin-left:6px;">共 ${h.total} 词</span>
              ${
                h.wrongWords && h.wrongWords.length
                  ? `<span class="cnt-tag tc" style="margin-left:6px;">错：${escapeHtml(h.wrongWords.join("、"))}</span>`
                  : ""
              }
            </div>
          </div>
          ${
            canReview || wrongList.length
              ? `<div class="history-wrong-actions">
                  ${canReview ? `<button type="button" class="tiny-btn hist-review-btn">${canReview.manual ? "补记错词" : "继续批改"}</button>` : ""}
                  ${wrongList.length ? `<button type="button" class="tiny-btn hist-play-btn">${icon("play")}重听错词 (${wrongList.length})</button>` : ""}
                </div>`
              : ""
          }
        `;
        if (canReview) row.querySelector(".hist-review-btn").onclick = () => resumeReview(h);
        if (wrongList.length) {
          row.querySelector(".hist-play-btn").addEventListener("click", () => {
            startSession({
              title: `错词复听 · ${h.title}`,
              lessonIds: [],
              words: wrongList,
            });
          });
        }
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
    $("btnToggleEditMode").innerHTML = state.editMode ? icon("check")+"完成" : icon("pencil")+"编辑";

    // 快捷跳转条
    const jumpBar = $("lessonJumpBar");
    jumpBar.replaceChildren(new Option("选择课文", ""));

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
      jumpBar.add(new Option(`${lesson.label}  ${lesson.title}`, lesson.id));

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
          <div class="vocab-lesson-buttons no-print">
            ${state.editMode ? `<button type="button" class="ghost-btn add-word-btn">+ 加词</button>` : ""}
            <button type="button" class="card-start-btn start-this-lesson-btn">${icon("play")}听这课</button>
          </div>
        </div>
        ${
          lesson.note
            ? `<div class="vocab-lesson-note">${escapeHtml(lesson.note)}</div>`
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
          title: buildSelectionTitle([lesson.id]),
          lessonIds: [lesson.id],
          words,
        });
      });

      const chipsGrid = card.querySelector(".word-chips-grid");
      for (const w of filteredWords) {
        const chip = document.createElement("div");
        chip.className = `word-chip ${w.source}`;
        chip.tabIndex = 0;
        chip.setAttribute("role", "button");
        chip.setAttribute("aria-label", (state.editMode ? "编辑" : "朗读") + w.word);
        chip.addEventListener("keydown", e => {
          if (["Space","Enter"].includes(e.code)) { e.preventDefault(); chip.click(); }
        });
        chip.title = w.note ? `备注：${w.note}（点击朗读）` : "点击朗读发音";
        chip.innerHTML = `
          <div class="word-chip-body">
            <span class="word-chip-py">${escapeHtml(w.pinyin || "")}</span>
            <span class="word-chip-han">${escapeHtml(w.word)}</span>
          </div>
          ${w.source === "teacher" ? `<span class="word-chip-badge">补充</span>` : ""}
          ${w.note ? `<span class="word-chip-note-dot" title="${escapeHtml(w.note)}">•</span>` : ""}
          ${state.editMode ? `<span class="word-chip-edit-btn no-print">${icon("pencil")}</span>` : ""}
        `;

        chip.addEventListener("click", () => {
          if (state.editMode) {
            openWordModal(lesson.id, w.id);
          } else {
            quickPlayWord(w);
            if (w.note) showToast(w.note);
          }
        });

        chipsGrid.appendChild(chip);
      }

      listEl.appendChild(card);
    }

    if (totalShown === 0 && !state.editMode) {
      listEl.innerHTML = `
        <div class="empty-card">
          <div class="empty-icon">${icon("search")}</div>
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
        markChoice(containerId, btn.dataset.value ?? btn.dataset.val);
        onSelect(btn.dataset.value !== undefined ? btn.dataset.value : btn.dataset.val);
        if ($("prefs").open && $("prefs").dataset.mode !== "settings") $("prefs").close();
      });
    });
  }

  function bindEvents() {
    document.querySelectorAll(".today-entry").forEach(button => {
      button.onclick = () => switchTab("today");
    });
    $("todayDone").onclick = () => switchTab("mistakes");
    $("todayScope").onchange = () => {
      $("todaySearch").value = "";
      renderTodayWords();
    };
    $("todaySearch").oninput = renderTodayWords;

    // 顶部导航
    document.querySelectorAll(".nav-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (btn.dataset.tab === "practice" && !state.session) resumeReview(state.history[0]);
        else switchTab(btn.dataset.tab);
      });
    });
    $("brandHomeBtn").addEventListener("click", () => {
      catalogTop = 0;
      switchTab("select");
    });
    $("unitFilter").addEventListener("change", renderSelectView);
    $("lessonJumpBar").addEventListener("change", e => {
      const id = e.target.value;
      if (id) $("vocab-" + id)?.scrollIntoView({block:"start"});
      e.target.value = "";
    });
    document.querySelectorAll("[data-open]").forEach(btn => {
      btn.addEventListener("click", () => openPrefs(btn.dataset.open));
    });
    const prefs = $("prefs");
    $("closePrefs").onclick = $("donePrefs").onclick = () => prefs.close();
    prefs.addEventListener("click", ev => { if (ev.target === prefs) prefs.close(); });
    prefs.addEventListener("close", () => {
      if (resumeTimer && autoTimerPaused) toggleCountdown();
      resumeTimer = false;
    });
    $("btnGoSelectFromEmpty").addEventListener("click", () => switchTab("select"));

    // 选课配置
    bindSegmented("sourceFilter", (val) => {
      state.sourceFilter = val;
      updateLaunchBar();
    });
    function setOrderMode(val) {
      state.orderMode = val;
      updateLaunchBar();
    }
    bindSegmented("orderMode", setOrderMode);
    bindSegmented("launchOrder", setOrderMode);
    bindSegmented("homeAutoDelay", (val) => {
      applyAutoDelay(val);
    });
    bindSegmented("writeMode", (val) => {
      setWriting(val);
    });

    $("btnSelectAllLessons").addEventListener("click", () => {
      if (state.selectedLessonIds.size === state.vocab.lessons.length) state.selectedLessonIds.clear();
      else state.vocab.lessons.forEach((l) => state.selectedLessonIds.add(l.id));
      updateLaunchBar();
    });
    $("btnClearSelection").addEventListener("click", () => {
      state.selectedLessonIds.clear();
      updateLaunchBar();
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
    $("btnStartMistakesQuick").addEventListener("click", startQuickMistakeDictation);
    $("btnDictateAllMistakes").addEventListener("click", startCurrentTabMistakeDictation);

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
    $("btnToggleWriteMode").addEventListener("click", () => {
      if (!state.session || state.session.finished) return;
      setWriting(state.session.writeMode === "canvas" ? "paper" : "canvas");
    });

    // 选课和听写共用一个设置面板
    bindSegmented("setAutoDelay", (val) => {
      applyAutoDelay(val);
    });
    bindSegmented("setRepeatCount", (val) => {
      state.settings.repeatCount = Number(val);
      saveSettings();

    });
    bindSegmented("setSpeechRate", (val) => {
      state.settings.speechRate = Number(val);
      saveSettings();

    });
    $("chkShowCharCount").addEventListener("change", (ev) => {
      state.settings.showCharCount = ev.target.checked;
      saveSettings();
      if ($("view-practice").classList.contains("active")) renderPracticeView();
    });
    $("chkEnableChime").addEventListener("change", (ev) => {
      state.settings.enableChime = ev.target.checked;
      saveSettings();
    });

    $("btnPauseAuto").addEventListener("click", toggleCountdown);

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

    // 总结页筛选与按钮
    $("reviewSearch").addEventListener("input", renderSummaryView);
    bindSegmented("reviewFilterSeg", (val) => {
      state.reviewFilter = val;
      renderSummaryView();
    });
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
      // 返回选课仍保留本轮，切换到新听写后也能从听写记录重新打开。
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
    bindSegmented("mistakeTabBar", (val) => {
      state.mistakeTab = val;
      state.pickedMistakeKeys.clear();
      renderMistakesView();
    });
    $("btnToggleMistakePick").addEventListener("click", () => {
      state.mistakePickMode = !state.mistakePickMode;
      state.pickedMistakeKeys.clear();
      renderMistakesView();
    });
    $("btnPickSelectAll").addEventListener("click", () => {
      const buckets = getMistakeBuckets();
      const pairs = getCurrentMistakeTabPairs(buckets);
      const allSelected = pairs.length > 0 && pairs.every(([k]) => state.pickedMistakeKeys.has(k));
      if (allSelected) {
        pairs.forEach(([k]) => state.pickedMistakeKeys.delete(k));
      } else {
        pairs.forEach(([k]) => state.pickedMistakeKeys.add(k));
      }
      renderMistakesView();
    });
    $("btnPickCancel").addEventListener("click", () => {
      state.mistakePickMode = false;
      state.pickedMistakeKeys.clear();
      renderMistakesView();
    });
    $("btnDictatePicked").addEventListener("click", () => {
      const words = Array.from(state.pickedMistakeKeys)
        .map((k) => state.mistakes[k])
        .filter(Boolean);
      if (!words.length) return;
      state.mistakePickMode = false;
      state.pickedMistakeKeys.clear();
      startSession({
        title: `自选错词专项听写（${words.length} 词）`,
        lessonIds: [],
        words,
      });
    });

    $("btnClearAllMistakes").addEventListener("click", () => {
      if (!confirm("确定清空全部错词（含巩固中和已牢记的词）？听写成绩会保留，之前的批改页将关闭。")) return;
      state.mistakes = {};
      if (state.session?.finished) state.session = null;
      photoReview?.forget();
      for (const h of state.history) {
        delete h.review;
        delete h.manualMarks;
        h.reviewCleared = true;
      }
      saveHistory();
      state.mistakePickMode = false;
      state.pickedMistakeKeys.clear();
      saveMistakes();
      renderMistakesView();
      showToast("错词本已清空");
    });
    $("btnClearHistory").addEventListener("click", () => {
      if (!confirm("清除全部听写记录和批改页？错词本会保留。")) return;
      if (state.session?.finished) state.session = null;
      photoReview?.forget();
      state.history = [];
      saveHistory();
      renderMistakesView();
      showToast("听写记录已清除");
    });

    // 键盘快捷键（电脑端听写极顺手）
    let keyboardFocus = false;
    document.addEventListener("pointerdown", () => keyboardFocus = false, true);
    document.addEventListener("keydown", (ev) => {
      if (ev.code === "Tab") keyboardFocus = true;
      if ($("prefs").open || ev.ctrlKey || ev.metaKey || ev.altKey) return;
      if (!$("wordModal").classList.contains("hidden")) {
        if (ev.code === "Escape") closeWordModal();
        return;
      }
      if (["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName)) return;
      if (["Space","Enter"].includes(ev.code) && keyboardFocus && document.activeElement?.matches("button")) return;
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
      }
    });
  }

  function startQuickMistakeDictation() {
    const buckets = getMistakeBuckets();
    if (buckets.due.length) {
      const words = buckets.due.map(([, e]) => e);
      startSession({
        title: `今日错词复习（${words.length} 词）`,
        lessonIds: [],
        words,
      });
      return;
    }
    if (buckets.active.length) {
      state.mistakeTab = "all";
      switchTab("mistakes");
      showToast("今天的错词已复习完，可在巩固计划中查看");
      return;
    }
    showToast("错词本还是空的哦");
  }

  function startCurrentTabMistakeDictation() {
    const buckets = getMistakeBuckets();
    const words = getCurrentMistakeTabPairs(buckets).map(([, e]) => e);
    if (!words.length) {
      showToast("当前分类暂时没有需要听写的词");
      return;
    }
    const titleMap = {
      due: `今日错词复习（${words.length} 词）`,
      byDate: `全部错词专项听写（${words.length} 词）`,
      all: `全部错词专项听写（${words.length} 词）`,
      mastered: `已牢记词汇抽查（${words.length} 词）`,
    };
    startSession({
      title: titleMap[state.mistakeTab] || `错词专项听写（${words.length} 词）`,
      lessonIds: [],
      words,
    });
  }

  // ================= 启动入口 =================

  function init() {
    if (!window.DEFAULT_VOCAB_DATA) {
      alert("未找到词库文件 data.js，请确认文件完整。");
      return;
    }
    if ($("scanDialog") && window.createPhotoReview) {
      photoReview = window.createPhotoReview({
        apply:applyScan, focusCheck, locateWord, notify:showToast, stale:() => recordsChangedElsewhere,
        undo(s) {
          try {
            applyScan(s,null);
            photoReview.forget();
            showToast("已撤销自动批改，保留手动批改");
          } catch (err) { showToast(err.message); }
        }
      });
    }
    if (photoReview) $("homeScan").onclick = () => startPhotoReview(lastPaper());
    syncSettingsUI();
    bindEvents();
    renderSelectView();
    openReviewLink();
    window.addEventListener("hashchange", openReviewLink);
    // 预加载浏览器语音列表以备新词回退使用
    if ("speechSynthesis" in window) {
      window.speechSynthesis.getVoices();
    }
  }

  document.addEventListener("DOMContentLoaded", init);
})();
