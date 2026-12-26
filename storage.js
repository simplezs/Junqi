/* 军棋本地持久化：全部 localStorage 键以 junqi_ 开头，暴露全局 JunqiStorage */
(function (root) {
  'use strict';

  var PREFIX = 'junqi_';
  var KEYS = {
    settings: PREFIX + 'settings',
    stats: PREFIX + 'stats',
    records: PREFIX + 'records',
    resume: PREFIX + 'resume',
    theme: PREFIX + 'theme',
    muted: PREFIX + 'muted'
  };
  var MAX_RECORDS = 20;
  var DIFFICULTIES = ['easy', 'normal', 'hard', 'master'];
  var OUTCOMES = ['win', 'lose', 'draw'];

  var DEFAULT_SETTINGS = {
    mode: 'setup',
    playMode: 'pve',
    difficulty: 'normal',
    color: 'r',
    clock: 'off'
  };
  var ALLOWED_SETTINGS = {
    mode: ['setup', 'flip'],
    playMode: ['pve', 'pvp'],
    difficulty: DIFFICULTIES,
    color: ['r', 'b', 'rotate'],
    clock: ['off', '300000', '900000']
  };

  function getLS() {
    try {
      return root.localStorage || null;
    } catch (err) {
      return null; // 隐私模式或受限 iframe 下读取 localStorage 本身可能抛错
    }
  }

  function readRaw(key) {
    try {
      var ls = getLS();
      return ls ? ls.getItem(key) : null;
    } catch (err) {
      return null;
    }
  }

  function writeRaw(key, text) {
    try {
      var ls = getLS();
      if (!ls) return false;
      ls.setItem(key, text);
      return true;
    } catch (err) {
      return false; // 配额不足或存储不可用时不中断游戏
    }
  }

  function removeKey(key) {
    try {
      var ls = getLS();
      if (!ls) return false;
      ls.removeItem(key);
      return true;
    } catch (err) {
      return false;
    }
  }

  function readJSON(key, fallback) {
    try {
      var text = readRaw(key);
      if (text === null || text === '') return fallback;
      var parsed = JSON.parse(text);
      return parsed === undefined ? fallback : parsed;
    } catch (err) {
      return fallback; // 损坏的 JSON 回退到默认值
    }
  }

  function writeJSON(key, value) {
    try {
      return writeRaw(key, JSON.stringify(value));
    } catch (err) {
      return false;
    }
  }

  // 将 Int8Array 等类型化数组及嵌套结构转为纯 JSON 数据
  function toPlain(value, seen) {
    if (value === null || value === undefined) return null;
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value !== 'object') return value;
    if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(value)) {
      return Array.prototype.slice.call(value);
    }
    seen = seen || new WeakSet();
    if (seen.has(value)) return null;
    seen.add(value);
    if (Array.isArray(value)) {
      return value.map(function (item) { return toPlain(item, seen); });
    }
    var out = {};
    Object.keys(value).forEach(function (key) {
      out[key] = toPlain(value[key], seen);
    });
    return out;
  }

  function normalizeSettings(raw) {
    var source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    var out = {};
    Object.keys(DEFAULT_SETTINGS).forEach(function (key) {
      var value = source[key];
      if (value === undefined || value === null) {
        out[key] = DEFAULT_SETTINGS[key];
        return;
      }
      var text = String(value);
      if (key === 'clock') {
        out[key] = ALLOWED_SETTINGS.clock.indexOf(text) !== -1 || /^\d+$/.test(text)
          ? text : DEFAULT_SETTINGS[key];
      } else if (ALLOWED_SETTINGS[key].indexOf(text) !== -1) {
        out[key] = text;
      } else {
        out[key] = DEFAULT_SETTINGS[key];
      }
    });
    // 保留应用层附加偏好（如 theme / muted），不写入非法值
    Object.keys(source).forEach(function (key) {
      if (Object.prototype.hasOwnProperty.call(out, key)) return;
      var value = source[key];
      if (key === 'theme') out.theme = value === 'dark' ? 'dark' : 'light';
      else if (key === 'muted') out.muted = Boolean(value);
      else if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        out[key] = value;
      }
    });
    return out;
  }

  function count(value) {
    var n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  }

  function emptyDifficulty() {
    return { win: 0, lose: 0, draw: 0 };
  }

  function emptyStats() {
    var byDifficulty = {};
    DIFFICULTIES.forEach(function (diff) {
      byDifficulty[diff] = emptyDifficulty();
    });
    return {
      total: 0, win: 0, lose: 0, draw: 0, streak: 0, bestStreak: 0,
      byDifficulty: byDifficulty
    };
  }

  function normalizeStats(raw) {
    var stats = emptyStats();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return stats;
    stats.win = count(raw.win);
    stats.lose = count(raw.lose);
    stats.draw = count(raw.draw);
    stats.total = stats.win + stats.lose + stats.draw;
    stats.streak = count(raw.streak);
    stats.bestStreak = Math.max(count(raw.bestStreak), stats.streak);
    var bd = raw.byDifficulty && typeof raw.byDifficulty === 'object' && !Array.isArray(raw.byDifficulty)
      ? raw.byDifficulty : {};
    DIFFICULTIES.forEach(function (diff) {
      var entry = bd[diff] && typeof bd[diff] === 'object' && !Array.isArray(bd[diff]) ? bd[diff] : {};
      stats.byDifficulty[diff] = {
        win: count(entry.win),
        lose: count(entry.lose),
        draw: count(entry.draw)
      };
    });
    return stats;
  }

  function createdAtOf(rec) {
    var value = rec && rec.createdAt;
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string') {
      var parsed = Date.parse(value);
      if (Number.isFinite(parsed)) return parsed;
    }
    return 0;
  }

  function sortNewestFirst(list) {
    return list.sort(function (a, b) {
      return createdAtOf(b) - createdAtOf(a); // 稳定排序，同时间戳时新记录在前
    });
  }

  function makeId() {
    return 'rec_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
  }

  function readMutedValue() {
    var text = readRaw(KEYS.muted);
    if (text === null) return false;
    var value = String(text).trim().toLowerCase();
    return value === 'true' || value === '1' || value === '"true"';
  }

  var JunqiStorage = {
    loadSettings: function () {
      return normalizeSettings(readJSON(KEYS.settings, null));
    },

    saveSettings: function (obj) {
      var base = this.loadSettings();
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        Object.keys(obj).forEach(function (key) {
          base[key] = obj[key];
        });
      }
      var normalized = normalizeSettings(base);
      writeJSON(KEYS.settings, normalized);
      // 仅在显式传入时同步独立偏好键，避免覆盖 getTheme / getMuted 的既有值
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        if (Object.prototype.hasOwnProperty.call(obj, 'theme')) this.setTheme(obj.theme);
        if (Object.prototype.hasOwnProperty.call(obj, 'muted')) this.setMuted(obj.muted);
      }
      return normalized;
    },

    loadStats: function () {
      return normalizeStats(readJSON(KEYS.stats, null));
    },

    recordResult: function (arg) {
      var stats = this.loadStats();
      var info = arg && typeof arg === 'object' ? arg : {};
      if (info.mode === 'pve' && OUTCOMES.indexOf(info.outcome) !== -1) {
        var outcome = info.outcome;
        stats[outcome] += 1;
        stats.total = stats.win + stats.lose + stats.draw;
        if (outcome === 'win') {
          stats.streak += 1;
          if (stats.streak > stats.bestStreak) stats.bestStreak = stats.streak;
        } else {
          stats.streak = 0;
        }
        var diff = DIFFICULTIES.indexOf(info.difficulty) !== -1 ? info.difficulty : 'normal';
        stats.byDifficulty[diff][outcome] += 1;
        writeJSON(KEYS.stats, stats);
      }
      return stats;
    },

    resetStats: function () {
      writeJSON(KEYS.stats, emptyStats());
    },

    saveRecord: function (rec) {
      var list = this.loadRecords();
      if (!rec || typeof rec !== 'object' || Array.isArray(rec)) {
        return { ok: false, id: null, records: list };
      }
      var plain = toPlain(rec);
      var id = plain.id !== undefined && plain.id !== null && String(plain.id).trim() !== ''
        ? String(plain.id) : makeId();
      plain.id = id;
      if (plain.createdAt === undefined || plain.createdAt === null || plain.createdAt === '') {
        plain.createdAt = Date.now();
      }
      list = list.filter(function (item) { return String(item.id) !== id; });
      list.unshift(plain);
      list = sortNewestFirst(list).slice(0, MAX_RECORDS);
      return { ok: writeJSON(KEYS.records, list), id: id, records: list };
    },

    loadRecords: function () {
      var parsed = readJSON(KEYS.records, []);
      if (!Array.isArray(parsed)) return [];
      var list = [];
      for (var i = 0; i < parsed.length; i++) {
        var item = parsed[i];
        if (item && typeof item === 'object' && !Array.isArray(item)) {
          list.push(toPlain(item));
        }
      }
      return sortNewestFirst(list).slice(0, MAX_RECORDS);
    },

    deleteRecord: function (id) {
      var target = String(id);
      var list = this.loadRecords().filter(function (item) {
        return String(item.id) !== target;
      });
      writeJSON(KEYS.records, list);
    },

    saveResume: function (state) {
      if (!state || typeof state !== 'object') {
        removeKey(KEYS.resume);
        return;
      }
      writeJSON(KEYS.resume, toPlain(state));
    },

    loadResume: function () {
      var parsed = readJSON(KEYS.resume, null);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      return toPlain(parsed);
    },

    clearResume: function () {
      removeKey(KEYS.resume);
    },

    getTheme: function () {
      var text = readRaw(KEYS.theme);
      return (text === 'dark' || text === '"dark"') ? 'dark' : 'light';
    },

    setTheme: function (v) {
      return writeRaw(KEYS.theme, String(v) === 'dark' ? 'dark' : 'light');
    },

    getMuted: function () {
      return readMutedValue();
    },

    setMuted: function (v) {
      return writeRaw(KEYS.muted, v ? 'true' : 'false');
    }
  };

  root.JunqiStorage = JunqiStorage;
})(typeof window !== 'undefined' ? window : globalThis);
