/* 军棋 - 主控制器：布阵、暗战信息过滤、Canvas 棋盘、战斗裁决、计时、复盘、Worker 调度 */
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const canvas = $('boardCanvas');
  const ctx = canvas.getContext('2d');
  const R = window.JunqiRules;
  const AI = window.JunqiAI;
  const S = window.JunqiStorage;
  const A = window.JunqiAudio;

  const W = 720, H = 1580;
  const OX = 108, OY = 100;
  const GAP = 126;
  const PW = 100, PH = 112; // 长方形棋子牌面宽/高
  const DUR = { easy: 100, normal: 250, hard: 600, master: 1200 };
  const DIFF_NAME = { easy: '入门', normal: '普通', hard: '困难', master: '大师' };
  const SETUP_ORDER = [9, 8, 7, 6, 5, 4, 3, 2, 1, 0, -1, -2];

  const state = {
    settings: S.loadSettings(),
    board: R.createBoard(),        // 真实棋盘（含双方全部棋子）
    setupPieces: [],               // 布阵阶段待放置的己方棋子（{side,rank,label}）
    selectedRank: 9,
    selected: null,
    legalTargets: [],
    moves: [],                     // 着法记录
    log: [],                       // 战斗日志
    exposed: new Set(),            // 已暴露的敌方棋子索引
    side: 'r',
    result: null,
    phase: 'setup',                // 'setup'|'playing'|'flip'|'replay'|'over'
    replayIndex: 0,
    hint: null,
    lastMove: null,
    aiThinking: false,
    requestId: 0,
    worker: null,
    rotateNext: 'r',
    clock: { enabled: false, limitMs: 0, remain: { r: 0, b: 0 }, lastTickAt: 0 },
    timerId: null,
  };

  // ---------- 通用 ----------
  let toastTimer;
  function toast(msg) {
    const t = $('toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), 2600);
  }
  function fmtTime(ms) {
    const sec = Math.max(0, Math.ceil(ms / 1000));
    return `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;
  }
  function opponent(s) { return s === 'r' ? 'b' : 'r'; }
  function sideName(s) { return s === 'r' ? '红方' : '黑方'; }
  function cloneBoard(b) { return b.map((p) => p ? { ...p } : null); }

  function showModal(title, bodyHtml, onOk, okText = '确定') {
    $('modalTitle').textContent = title;
    $('modalBody').innerHTML = bodyHtml;
    $('modalOk').textContent = okText;
    $('modal').hidden = false;
    $('modalOk').onclick = () => { closeModal(); if (onOk) onOk(); };
  }
  function closeModal() { $('modal').hidden = true; $('modalOk').onclick = null; }
  $('modalClose').addEventListener('click', closeModal);
  $('modalCancel').addEventListener('click', closeModal);
  document.querySelector('.modal-backdrop').addEventListener('click', closeModal);

  // ---------- 主题与音效 ----------
  function applyTheme() {
    document.documentElement.dataset.theme = state.settings.theme;
    $('themeToggle').textContent = state.settings.theme === 'dark' ? '☀️' : '🌙';
    document.querySelector('meta[name="theme-color"]').content = '#1d1c1a';
    draw();
  }
  $('themeToggle').addEventListener('click', () => {
    state.settings.theme = state.settings.theme === 'dark' ? 'light' : 'dark';
    S.setTheme(state.settings.theme);
    applyTheme();
  });
  function applyMute() {
    A.setMuted(state.settings.muted);
    $('muteToggle').textContent = state.settings.muted ? '🔇' : '🔊';
  }
  $('muteToggle').addEventListener('click', () => {
    state.settings.muted = !state.settings.muted;
    S.setMuted(state.settings.muted);
    applyMute();
    toast(state.settings.muted ? '已静音' : '音效已开启');
  });

  // ---------- Worker ----------
  function resetWorker() {
    state.requestId++;
    if (state.worker) { state.worker.terminate(); state.worker = null; }
    state.aiThinking = false;
    $('thinkingBadge').hidden = true;
  }
  function ensureWorker() {
    if (state.worker) return state.worker;
    try {
      state.worker = new Worker('ai-worker.js');
      state.worker.onmessage = (e) => onWorkerMessage(e.data);
      state.worker.onerror = () => {
        state.aiThinking = false; $('thinkingBadge').hidden = true;
        toast('AI 计算出错');
      };
    } catch (_) { state.worker = null; }
    return state.worker;
  }
  function onWorkerMessage(data) {
    if (!data || data.requestId !== state.requestId) return;
    state.aiThinking = false;
    $('thinkingBadge').hidden = true;
    if (data.type === 'error') { toast('AI 出错：' + data.message); return; }
    if (state.phase !== 'playing' && state.phase !== 'flip') return;
    const m = data.move;
    if (!m) { toast('AI 未找到行动'); return; }
    const aiSide = state.settings.mode === 'setup' ? opponent(state.settings.humanColor) : state.side;
    if (state.side !== aiSide) return;
    if (m.flip != null) { doFlip(m.flip, aiSide); return; }
    if (Number.isInteger(m.from) && Number.isInteger(m.to)) doMove(m.from, m.to, aiSide);
  }
  function scheduleAI() {
    if (state.result || (state.phase !== 'playing' && state.phase !== 'flip')) return;
    if (state.settings.playMode !== 'pve' || state.side !== opponent(state.settings.humanColor)) return;
    resetWorker();
    const id = state.requestId;
    state.aiThinking = true;
    $('thinkingBadge').hidden = false;
    updateUI();
    const view = R.toVisibleBoard(state.board, state.side, state.exposed);
    const opts = {
      difficulty: state.settings.difficulty,
      timeBudgetMs: DUR[state.settings.difficulty],
      exposed: Array.from(state.exposed),
      flipMode: state.phase === 'flip',
    };
    const w = ensureWorker();
    if (w) w.postMessage({ type: 'think', requestId: id, view, side: state.side, opts });
    else setTimeout(() => {
      if (id !== state.requestId) return;
      try {
        const m = AI.chooseMove(view, state.side, { ...opts, timeBudgetMs: 100 });
        onWorkerMessage({ type: 'result', requestId: id, move: m });
      } catch (err) { onWorkerMessage({ type: 'error', requestId: id, message: err.message }); }
    }, 30);
  }

  // ---------- 新局 / 布阵 ----------
  function startNewGame(silent = false) {
    resetWorker(); stopClock();
    state.board = R.createBoard();
    state.setupPieces = [];
    state.moves = []; state.log = [];
    state.exposed = new Set();
    state.result = null;
    state.selected = null; state.legalTargets = []; state.hint = null; state.lastMove = null;
    state.replayIndex = 0;

    if (state.settings.playMode === 'pve') {
      state.settings.humanColor = state.settings.humanColor || state.settings.color || 'r';
      if (state.settings.color === 'rotate') {
        state.settings.humanColor = state.rotateNext;
        state.rotateNext = opponent(state.rotateNext);
      } else state.settings.humanColor = state.settings.color;
    }

    if (state.settings.mode === 'setup') {
      state.side = 'r';
      state.phase = 'setup';
      // 玩家棋子待放置，AI 自动布阵
      const aiSide = state.settings.playMode === 'pve' ? opponent(state.settings.humanColor) : 'b';
      const aiSetup = AI.setup(aiSide, 'balanced');
      for (let i = 0; i < 60; i++) if (aiSetup[i]) state.board[i] = aiSetup[i];
      state.setupPieces = R.PIECE_COUNTS ? buildPiecePool(state.settings.playMode === 'pve' ? state.settings.humanColor : 'r') : [];
      state.selectedRank = state.setupPieces[0]?.rank ?? 9;
      $('setupBar').hidden = false;
      renderSetupPieces();
    } else {
      // 翻棋：50 枚随机背面铺满可站立格
      state.phase = 'flip';
      state.side = 'r';
      $('setupBar').hidden = true;
      initFlipBoard();
      const limit = Number(state.settings.clock) || 0;
      state.clock = { enabled: limit > 0, limitMs: limit, remain: { r: limit, b: limit }, lastTickAt: Date.now() };
      if (state.clock.enabled) startClock();
    }
    $('resultOverlay').hidden = true;
    $('replayBar').hidden = true;
    $('resumeBanner').hidden = true;
    S.clearResume();
    updateUI(); renderLog(); draw();
    if (!silent) toast(state.settings.mode === 'setup' ? '请布阵后点击「开战」' : '翻棋开始，红方先手');
    scheduleAI();
  }

  function buildPiecePool(side) {
    const pool = [];
    for (const rank of SETUP_ORDER) {
      const cnt = R.PIECE_COUNTS[rank];
      for (let i = 0; i < cnt; i++) pool.push({ side, rank, label: R.LABELS[rank] });
    }
    return pool;
  }

  function renderSetupPieces() {
    const counts = {};
    for (const p of state.setupPieces) counts[p.rank] = (counts[p.rank] || 0) + 1;
    $('setupPieces').innerHTML = SETUP_ORDER.map((rank) => {
      const c = counts[rank] || 0;
      const sel = rank === state.selectedRank ? ' sel' : '';
      return `<button type="button" class="setup-piece${sel}${c ? '' : ' empty'}" data-rank="${rank}" ${c ? '' : 'disabled'}>
        ${R.LABELS[rank]} <span class="cnt">×${c}</span></button>`;
    }).join('');
    const allPlaced = state.setupPieces.length === 0;
    $('startBattleBtn').disabled = !allPlaced;
    $('startBattleBtn').textContent = allPlaced ? '⚔ 开战' : `还差 ${state.setupPieces.length} 子`;
  }

  function initFlipBoard() {
    const cells = R.setupCells('r').concat(R.setupCells('b'));
    const pieces = buildPiecePool('r').concat(buildPiecePool('b'));
    // Fisher-Yates 打乱
    for (let i = pieces.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [pieces[i], pieces[j]] = [pieces[j], pieces[i]];
    }
    cells.forEach((idx, i) => {
      state.board[idx] = { ...pieces[i], id: pieces[i].id || `f${i}`, flipped: false };
    });
  }

  $('setupPieces').addEventListener('click', (e) => {
    const b = e.target.closest('[data-rank]');
    if (!b) return;
    state.selectedRank = Number(b.dataset.rank);
    renderSetupPieces();
    draw();
  });
  function applySetupArray(arr, side) {
    // 只清除己方旧棋子，保留对方已布好的 25 子
    for (let i = 0; i < 60; i++) if (state.board[i] && state.board[i].side === side) state.board[i] = null;
    for (let i = 0; i < 60; i++) if (arr[i]) state.board[i] = { ...arr[i] };
    state.setupPieces = [];
    renderSetupPieces(); draw();
  }
  $('randomSetupBtn').addEventListener('click', () => {
    const side = state.settings.playMode === 'pve' ? state.settings.humanColor : 'r';
    applySetupArray(R.randomSetup(side, 'balanced'), side);
    toast('已生成随机合法布阵');
  });
  $('presetSelect').addEventListener('change', (e) => {
    const preset = e.target.value;
    if (!preset) return;
    const side = state.settings.playMode === 'pve' ? state.settings.humanColor : 'r';
    applySetupArray(R.randomSetup(side, preset), side);
    toast(`已应用「${{ balanced: '均衡', attack: '进攻', defense: '防守' }[preset]}」阵型`);
    e.target.value = '';
  });
  $('startBattleBtn').addEventListener('click', () => {
    const side = state.settings.playMode === 'pve' ? state.settings.humanColor : 'r';
    const chk = R.validateSetup(state.board, side);
    if (!chk.ok) { toast('布阵不合法：' + chk.errors[0]); return; }
    const enemy = opponent(side);
    const enemyChk = R.validateSetup(state.board, enemy);
    if (!enemyChk.ok) {
      const enemySetup = AI.setup(enemy, 'balanced');
      for (let i = 0; i < 60; i++) if (enemySetup[i]) state.board[i] = { ...enemySetup[i] };
    }
    const limit = Number(state.settings.clock) || 0;
    state.clock = { enabled: limit > 0, limitMs: limit, remain: { r: limit, b: limit }, lastTickAt: Date.now() };
    if (state.clock.enabled) startClock();
    state.phase = 'playing';
    state.side = 'r';
    $('setupBar').hidden = true;
    addLog('双方布阵完成，红方先手', 'draw');
    updateUI(); draw();
    toast('开战！');
    scheduleAI();
  });

  // ---------- 行动（移动 / 碰撞 / 翻棋） ----------
  function doMove(from, to, mover) {
    const attacker = state.board[from];
    const defender = state.board[to];
    if (!attacker || attacker.side !== mover) return false;
    const moves = R.pseudoMoves(state.board, from, state.lastMove ? state.lastMove.from : null);
    if (!moves.some((m) => m.to === to)) return false;
    // 不能吃己方棋子
    if (defender && defender.side === mover) return false;
    // 暗战/翻棋中不能主动攻击未翻开的棋子（翻棋里未翻开只能翻，不能吃）
    if (defender && defender.flipped === false) return false;

    const before = cloneBoard(state.board);
    let outcome = 'move', battle = null;
    if (defender) {
      battle = R.resolveBattle(attacker, defender);
      outcome = battle.outcome;
    }
    const revealed = [];
    const attackerVisible = state.isRevealed(from, mover);
    const defenderVisible = defender ? state.isRevealed(to, defender.side) : false;

    state.board[to] = attacker;
    state.board[from] = null;
    if (attacker) attacker.flipped = true;

    if (defender) {
      if (outcome === 'attacker_wins') {
        if (defender.rank === -2) {
          // 扛旗获胜
          state.moves.push({ from, to, mover, outcome: 'flag', battle, ts: Date.now(), before, after: cloneBoard(state.board) });
          state.lastMove = { from, to, mover };
          A.play('flag');
          addLog(`${sideName(mover)} ${attackerVisible ? attacker.label : '我方/公开子'} 扛走军旗！`, mover === (state.settings.playMode === 'pve' ? state.settings.humanColor : 'r') ? 'win' : 'lose');
          finishGame({ winner: mover, reason: 'flag' });
          return true;
        }
        if (defender.rank === 0) A.play('mine'); else A.play('battle');
      } else if (outcome === 'both_die') {
        state.board[to] = null;
        A.play('battle');
      } else {
        state.board[to] = defender;
        state.board[from] = null;
        A.play('battle');
      }
      // 暴露规则：胜方或同归于尽时公开双方
      if (outcome === 'attacker_wins' || outcome === 'both_die') {
        if (attacker.side !== mover) revealed.push(to);
        if (defender.side !== mover) revealed.push(from);
        // 己方攻击敌方，敌方子若存活则暴露在 to；我方子若存活则对敌方暴露在 to
        if (outcome === 'attacker_wins' && defender.side !== mover) revealed.push(to);
        if (outcome === 'defender_wins') revealed.push(from); // 我方攻击子阵亡，敌方公开
        revealed.forEach((i) => state.exposed.add(i));
      }
    } else {
      A.play('place');
    }

    const mv = { from, to, mover, outcome, battle, attacker: attacker ? { ...attacker } : null,
      defender: defender ? { ...defender } : null, revealed, ts: Date.now(),
      before, after: cloneBoard(state.board) };
    state.moves.push(mv);
    state.lastMove = { from, to, mover };
    const mySide = state.settings.playMode === 'pve' ? state.settings.humanColor : 'r';
    const atkName = attackerVisible || mover === mySide ? attacker.label : '敌军';
    const defName = defenderVisible || defender?.side === mySide ? defender.label : '敌军';
    let cls = 'draw', desc = '';
    if (!defender) { desc = `${sideName(mover)} ${atkName} 移动`; cls = 'draw'; }
    else if (outcome === 'attacker_wins') { desc = `${sideName(mover)} ${atkName} 消灭 ${defName}`; cls = mover === mySide ? 'win' : 'lose'; }
    else if (outcome === 'defender_wins') { desc = `${sideName(mover)} ${atkName} 进攻 ${defName} 失败` ; cls = mover === mySide ? 'lose' : 'win'; }
    else { desc = `${sideName(mover)} ${atkName} 与 ${defName} 同归于尽`; cls = 'draw'; }
    addLog(desc, cls);

    state.selected = null; state.legalTargets = []; state.hint = null;
    const res = R.checkResult(state.board, opponent(mover), mv);
    if (res.over) { finishGame(res); return true; }
    state.side = opponent(mover);
    if (state.clock.enabled) state.clock.lastTickAt = Date.now();
    updateUI(); renderLog(); draw();
    saveResume();
    scheduleAI();
    return true;
  }

  state.isRevealed = (idx, sideOfPiece) => {
    const viewer = state.settings.playMode === 'pve' ? state.settings.humanColor : state.side;
    if (state.phase === 'replay' || !!state.result || state.settings.variant === 'flip') {
      return sideOfPiece === viewer || state.exposed.has(idx) || state.board[idx]?.flipped === true;
    }
    return sideOfPiece === viewer || state.exposed.has(idx);
  };

  function doFlip(idx, flipper) {
    const piece = state.board[idx];
    if (!piece || piece.flipped) return false;
    piece.flipped = true;
    state.board[idx] = piece;
    const mv = { flip: idx, mover: flipper, side: piece.side, piece: { ...piece }, ts: Date.now(),
      before: cloneBoard(state.board), after: cloneBoard(state.board) };
    state.moves.push(mv);
    state.lastMove = { from: idx, to: idx, mover: flipper };
    A.play('place');
    addLog(`${sideName(flipper)} 翻开 ${piece.side === flipper ? '己方' : '敌方'} ${piece.label}`, piece.side === flipper ? 'win' : 'lose');
    if (state.clock.enabled) state.clock.lastTickAt = Date.now();
    state.side = opponent(flipper);
    updateUI(); renderLog(); draw();
    saveResume();
    scheduleAI();
    return true;
  }

  function finishGame(res) {
    stopClock(); resetWorker();
    state.phase = 'over'; state.result = res;
    S.clearResume();
    const mySide = state.settings.playMode === 'pve' ? state.settings.humanColor : 'r';
    const outcome = res.winner === 'draw' ? 'draw' : (res.winner === mySide ? 'win' : 'lose');
    if (state.settings.playMode === 'pve') S.recordResult({ mode: 'pve', difficulty: state.settings.difficulty, outcome });
    A.play(outcome === 'win' ? 'win' : outcome === 'lose' ? 'lose' : 'place');
    const reasonText = { flag: '扛走军旗', no_moves: '无合法行动', resign: '认输', timeout: '超时判负', draw: '和棋' }[res.reason] || '对局结束';
    $('resultIcon').textContent = res.winner === 'draw' ? '🤝' : (outcome === 'win' || state.settings.playMode === 'pvp' ? '🎉' : '😔');
    $('resultTitle').textContent = res.winner === 'draw' ? '和棋' :
      (state.settings.playMode === 'pvp' ? `${sideName(res.winner)}获胜` : (outcome === 'win' ? '你赢了！' : 'AI 获胜'));
    $('resultDesc').textContent = `${reasonText} · 共 ${state.moves.length} 步`;
    $('resultOverlay').hidden = false;
    updateUI(); renderLog(); draw(); renderStats();
  }

  function addLog(text, cls = 'draw') {
    state.log.push({ text, cls });
    if (state.log.length > 120) state.log.shift();
  }
  function renderLog() {
    $('battleLog').innerHTML = state.log.length
      ? state.log.map((l) => `<div class="log-item ${l.cls}">${l.text.replace(/</g, '&lt;')}</div>`).join('')
      : '<p class="hint">等待开战…</p>';
    $('battleLog').scrollTop = $('battleLog').scrollHeight;
  }

  function saveResume() {
    if (state.result || state.phase !== 'playing' && state.phase !== 'flip') return;
    S.saveResume({
      settings: state.settings, board: state.board, moves: state.moves, log: state.log,
      exposed: Array.from(state.exposed), side: state.side, phase: state.phase,
      result: state.result, clock: state.clock, rotateNext: state.rotateNext, lastMove: state.lastMove,
    });
  }

  // ---------- 计时 ----------
  function startClock() {
    stopClock();
    state.clock.lastTickAt = Date.now();
    state.timerId = setInterval(() => {
      if (!state.clock.enabled || (state.phase !== 'playing' && state.phase !== 'flip') || state.result) return;
      const now = Date.now();
      const dt = now - state.clock.lastTickAt;
      state.clock.lastTickAt = now;
      state.clock.remain[state.side] = Math.max(0, state.clock.remain[state.side] - dt);
      updateClockUI();
      if (state.clock.remain[state.side] === 0) finishGame({ winner: opponent(state.side), reason: 'timeout' });
    }, 100);
  }
  function stopClock() { if (state.timerId) { clearInterval(state.timerId); state.timerId = null; } }
  function updateClockUI() {
    $('clockRedTime').textContent = state.clock.enabled ? fmtTime(state.clock.remain.r) : '--:--';
    $('clockBlackTime').textContent = state.clock.enabled ? fmtTime(state.clock.remain.b) : '--:--';
    const active = (state.phase === 'playing' || state.phase === 'flip') && !state.result ? state.side : null;
    $('clockRed').classList.toggle('active', active === 'r');
    $('clockBlack').classList.toggle('active', active === 'b');
    $('clockRed').classList.toggle('low', state.clock.enabled && state.clock.remain.r < 30000);
    $('clockBlack').classList.toggle('low', state.clock.enabled && state.clock.remain.b < 30000);
  }

  // ---------- Canvas 绘制（按真实陆战棋棋盘还原） ----------
  function px(c) { return OX + c * GAP; }
  function py(r) { return OY + r * GAP; }

  function draw() {
    const dark = state.settings.theme === 'dark';
    ctx.clearRect(0, 0, W, H);

    // 米白宣纸底（真实棋盘色 #f5f0e2）
    const ground = dark ? '#3a4030' : '#b8b286';
    const bgGrad = ctx.createLinearGradient(0, 0, W, H);
    if (dark) { bgGrad.addColorStop(0, '#464d39'); bgGrad.addColorStop(1, '#313628'); }
    else { bgGrad.addColorStop(0, '#aeb68c'); bgGrad.addColorStop(1, '#b8b286'); }
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, W, H);
    ctx.save(); ctx.globalAlpha = dark ? .05 : .07;
    for (let y = 0; y < H; y += 34) { ctx.fillStyle = '#3e4427'; ctx.fillRect(0, y + 32, W, 2); }
    ctx.restore();

    // 外框：双线深棕边
    ctx.strokeStyle = dark ? '#8a6a4a' : '#695238';
    ctx.lineWidth = 3;
    ctx.strokeRect(24, 24, W - 48, H - 48);
    ctx.lineWidth = 1;
    ctx.strokeRect(32, 32, W - 64, H - 64);

    // 铁路双线（真实棋盘：外纵线 + 横线 + 中线短段）
    const railDark = dark ? '#c98a5b' : '#8c5a34';
    const railFill = dark ? '#3a4030' : '#b8b286';
    function railLine(r1, c1, r2, c2) {
      ctx.lineCap = 'round';
      ctx.strokeStyle = railDark; ctx.lineWidth = 9;
      ctx.beginPath(); ctx.moveTo(px(c1), py(r1)); ctx.lineTo(px(c2), py(r2)); ctx.stroke();
      ctx.strokeStyle = railFill; ctx.lineWidth = 4;
      ctx.beginPath(); ctx.moveTo(px(c1), py(r1)); ctx.lineTo(px(c2), py(r2)); ctx.stroke();
    }
    railLine(0, 0, 11, 0); railLine(0, 4, 11, 4);
    for (const r of [1, 5, 6, 10]) railLine(r, 0, r, 4);
    railLine(1, 2, 2, 2); railLine(9, 2, 10, 2);

    // 公路细线（所有相邻正交格）
    ctx.strokeStyle = dark ? 'rgba(190,160,130,.55)' : 'rgba(105,82,56,.55)';
    ctx.lineWidth = 1.4;
    for (let r = 0; r < 12; r++) for (let c = 0; c < 4; c++) {
      ctx.beginPath(); ctx.moveTo(px(c), py(r)); ctx.lineTo(px(c + 1), py(r)); ctx.stroke();
    }
    for (let r = 0; r < 11; r++) for (let c = 0; c < 5; c++) {
      ctx.beginPath(); ctx.moveTo(px(c), py(r)); ctx.lineTo(px(c), py(r + 1)); ctx.stroke();
    }
    // 行营斜线（梅花五点之间的 X 通道）
    for (const [a, b] of R.CAMP_DIAGONAL_PAIRS) {
      ctx.beginPath();
      ctx.moveTo(px(a % 5), py(Math.floor(a / 5)));
      ctx.lineTo(px(b % 5), py(Math.floor(b / 5)));
      ctx.stroke();
    }

    // 前线分隔带 + "前 线" 大字
    const midY = (py(5) + py(6)) / 2;
    ctx.fillStyle = ground;
    ctx.fillRect(36, midY - 32, W - 72, 64);
    ctx.strokeStyle = dark ? 'rgba(190,160,130,.4)' : 'rgba(105,82,56,.35)';
    ctx.lineWidth = 1;
    ctx.setLineDash([6, 5]);
    ctx.beginPath(); ctx.moveTo(40, midY - 32); ctx.lineTo(W - 40, midY - 32); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(40, midY + 32); ctx.lineTo(W - 40, midY + 32); ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = dark ? '#bfa588' : '#7a5f41';
    ctx.font = 'bold 28px "KaiTi", "STKaiti", serif';
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText('前    线', W / 2, midY);

    // 兵站圆角格（陶土橙棕 / 沙棕交替，按真实棋盘）
    for (let r = 0; r < 12; r++) for (let c = 0; c < 5; c++) {
      const x = px(c), y = py(r);
      if (R.isInCamp(r, c)) {
        // 行营：浅米色圆形 + 放射纹
        ctx.save();
        ctx.beginPath(); ctx.arc(x, y, 46, 0, Math.PI * 2);
        ctx.fillStyle = dark ? '#4a4f3b' : '#e6e3bd'; ctx.fill();
        ctx.strokeStyle = dark ? '#a87c55' : '#a88255'; ctx.lineWidth = 1.5; ctx.stroke();
        ctx.strokeStyle = dark ? 'rgba(180,130,85,.4)' : 'rgba(150,115,75,.35)';
        ctx.lineWidth = 1;
        for (let k = 0; k < 8; k++) {
          const ang = k * Math.PI / 4;
          ctx.beginPath(); ctx.moveTo(x + Math.cos(ang) * 16, y + Math.sin(ang) * 16);
          ctx.lineTo(x + Math.cos(ang) * 43, y + Math.sin(ang) * 43); ctx.stroke();
        }
        ctx.restore();
      } else if (R.isHQ(r, c, 'r') || R.isHQ(r, c, 'b')) {
        // 大本营：双框 + 小字
        ctx.save();
        ctx.fillStyle = dark ? '#4a3628' : '#deb887';
        ctx.strokeStyle = dark ? '#c98a5b' : '#8c5a34'; ctx.lineWidth = 2;
        ctx.beginPath(); ctx.roundRect(x - 48, y - 50, 96, 100, 10); ctx.fill(); ctx.stroke();
        ctx.strokeRect(x - 41, y - 43, 82, 86);
        ctx.fillStyle = dark ? '#e8c8a8' : '#7a4f2c';
        ctx.font = '12px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText('大本营', x, y + 38);
        ctx.restore();
      } else {
        // 普通兵站：圆角矩形，上/下半场按真实配色交替
        const isTop = r < 6;
        ctx.save();
        ctx.fillStyle = dark
          ? (isTop ? '#4a3a2d' : '#5a4230')
          : (isTop ? '#deb887' : '#c56a32');
        ctx.strokeStyle = dark ? '#8a6a4a' : '#8c5a34'; ctx.lineWidth = 1.2;
        ctx.beginPath(); ctx.roundRect(x - 42, y - 46, 84, 92, 10); ctx.fill(); ctx.stroke();
        ctx.restore();
      }
    }

    // 布阵区绿底高亮
    const setupSide = state.settings.playMode === 'pve' ? state.settings.humanColor : 'r';
    if (state.phase === 'setup') {
      ctx.save();
      ctx.strokeStyle = 'rgba(18,134,101,.85)'; ctx.lineWidth = 2.5;
      for (const i of R.setupCells(setupSide)) {
        ctx.strokeRect(px(i % 5) - 50, py(Math.floor(i / 5)) - 52, 100, 104);
      }
      ctx.restore();
    }

    // 上一手 / 选中 / 合法落点
    if (state.lastMove && state.phase !== 'setup') {
      ctx.save();
      ctx.strokeStyle = 'rgba(232,93,19,.85)'; ctx.lineWidth = 3;
      ctx.strokeRect(px(state.lastMove.from % 5) - 53, py(Math.floor(state.lastMove.from / 5)) - 56, 106, 112);
      if (state.lastMove.to !== state.lastMove.from)
        ctx.strokeRect(px(state.lastMove.to % 5) - 53, py(Math.floor(state.lastMove.to / 5)) - 56, 106, 112);
      ctx.restore();
    }
    if (state.selected != null) {
      ctx.save();
      ctx.strokeStyle = '#e85d13'; ctx.lineWidth = 3.5;
      ctx.lineWidth = 4; ctx.strokeRect(px(state.selected % 5) - 56, py(Math.floor(state.selected / 5)) - 60, 112, 120);
      for (const to of state.legalTargets) {
        ctx.fillStyle = state.board[to] ? 'rgba(207,63,50,.7)' : 'rgba(18,134,101,.7)';
        ctx.beginPath(); ctx.arc(px(to % 5), py(Math.floor(to / 5)), state.board[to] ? 54 : 13, 0, Math.PI * 2); ctx.fill();
      }
      ctx.restore();
    }
    if (state.hint != null) {
      ctx.save(); ctx.strokeStyle = '#128665'; ctx.lineWidth = 3.5; ctx.setLineDash([6, 4]);
      ctx.strokeRect(px(state.hint % 5) - 56, py(Math.floor(state.hint / 5)) - 60, 112, 120);
      ctx.restore();
    }

    // 棋子（真实红黑实体牌面 + 白字）
    const display = state.phase === 'replay' ? replayBoard() : state.board;
    for (let i = 0; i < 60; i++) {
      const p = display[i];
      if (!p) continue;
      const showReal = state.isRevealed(i, p.side) || p.flipped === true;
      drawPiece(px(i % 5), py(Math.floor(i / 5)), p, showReal);
    }
  }

  function drawPiece(x, y, piece, showReal) {
    const red = piece.side === 'r';
    ctx.save();
    ctx.shadowColor = 'rgba(40,25,10,.38)'; ctx.shadowBlur = 6; ctx.shadowOffsetY = 3;
    const g = ctx.createLinearGradient(x - PW / 2, y - PH / 2, x + PW / 2, y + PH / 2);
    if (!showReal) {
      g.addColorStop(0, '#8e8478'); g.addColorStop(0.62, '#6a6157'); g.addColorStop(1, '#4d453d');
    } else if (red) {
      // 参考站红方木牌：#f3d6ad -> #d89b69 -> #a76545，深红字
      g.addColorStop(0, '#f3d6ad'); g.addColorStop(0.62, '#d89b69'); g.addColorStop(1, '#a76545');
    } else {
      // 参考站黑方蓝灰牌：#537c84 -> #284f5c -> #173944，浅色字
      g.addColorStop(0, '#537c84'); g.addColorStop(0.58, '#284f5c'); g.addColorStop(1, '#173944');
    }
    ctx.beginPath(); ctx.roundRect(x - PW / 2, y - PH / 2, PW, PH, 5);
    ctx.fillStyle = g; ctx.fill();
    ctx.shadowColor = 'transparent';
    ctx.strokeStyle = !showReal ? '#3a3026' : (red ? '#8f4f2e' : '#122e38');
    ctx.lineWidth = 1.5; ctx.stroke();
    // 内高光 + 底部立体边
    ctx.strokeStyle = 'rgba(255,255,255,.22)'; ctx.lineWidth = 1;
    ctx.strokeRect(x - PW / 2 + 3, y - PH / 2 + 3, PW - 6, PH - 6);
    ctx.fillStyle = 'rgba(0,0,0,.10)';
    ctx.fillRect(x - PW / 2 + 3, y + PH / 2 - 6, PW - 6, 3);
    if (!showReal) {
      ctx.strokeStyle = 'rgba(255,248,230,.35)'; ctx.lineWidth = 1;
      ctx.strokeRect(x - PW / 2 + 6, y - PH / 2 + 6, PW - 12, PH - 12);
    }
    ctx.fillStyle = !showReal ? '#f5e6c8' : (red ? '#8f2f29' : '#dce7e7');
    ctx.font = showReal ? '800 32px "KaiTi", "STKaiti", "KaiTi SC", "Microsoft YaHei", serif' : 'bold 30px serif';
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(showReal ? piece.label : '★', x, y + 1);
    ctx.restore();
  }

  function replayBoard() {
    const b = R.createBoard();
    for (let i = 0; i < state.replayIndex && i < state.moves.length; i++) {
      const mv = state.moves[i];
      if (mv.flip != null) { b[mv.flip] = mv.piece; }
      else b = cloneBoard(mv.after);
    }
    return b;
  }

  // ---------- UI ----------
  function updateUI() {
    updateClockUI();
    $('turnStone').className = 'stone-dot ' + state.side;
    let text = state.phase === 'setup' ? '红方布阵' :
      state.phase === 'replay' ? '复盘浏览' :
      (state.result ? '对局结束' : `${sideName(state.side)}行动`);
    if (state.settings.playMode === 'pve' && (state.phase === 'playing' || state.phase === 'flip') && !state.result) {
      text += state.side === state.settings.humanColor ? '（你）' : '（AI）';
    }
    $('turnText').textContent = text;
    $('thinkingBadge').hidden = !state.aiThinking;
    $('stepInfo').textContent = state.phase === 'setup' ? '布阵阶段' : `第 ${state.phase === 'replay' ? state.replayIndex : state.moves.length} 步`;

    const active = (state.phase === 'playing' || state.phase === 'flip') && !state.result;
    $('undoBtn').disabled = !active || state.aiThinking;
    $('hintBtn').disabled = !active || state.aiThinking || state.settings.playMode !== 'pve';
    $('resignBtn').disabled = !active;
    $('saveRecordBtn').disabled = state.moves.length === 0;
    $('replayBar').hidden = state.phase !== 'replay';
    if (state.phase === 'replay') $('replayPos').textContent = `${state.replayIndex} / ${state.moves.length}`;
    $('modeSelect').value = state.settings.mode;
    $('playModeSelect').value = state.settings.playMode;
    $('difficultySelect').value = state.settings.difficulty;
    $('colorSelect').value = state.settings.color;
    $('clockSelect').value = String(state.settings.clock);
    $('difficultyField').hidden = state.settings.playMode !== 'pve';
    $('colorField').hidden = state.settings.playMode !== 'pve';
    $('colorField').hidden = state.settings.playMode !== 'pve';
  }

  function renderStats() {
    const st = S.loadStats();
    $('statsBox').innerHTML = `
      <div class="stat-item"><div class="stat-num">${st.win}</div><div class="stat-label">胜</div></div>
      <div class="stat-item"><div class="stat-num">${st.lose}</div><div class="stat-label">负</div></div>
      <div class="stat-item"><div class="stat-num">${st.draw}</div><div class="stat-label">平</div></div>
      <div class="stats-detail">共 ${st.total} 局 · 连胜 ${st.streak} · 最高 ${st.bestStreak}<br>` +
      Object.keys(DIFF_NAME).map((k) => {
        const d = st.byDifficulty[k] || { win: 0, lose: 0, draw: 0 };
        return `${DIFF_NAME[k]} ${d.win}胜${d.lose}负${d.draw}平`;
      }).join(' · ') + '</div>';
  }
  function renderRecords() {
    const list = S.loadRecords();
    $('recordList').innerHTML = list.length ? list.map((rec) => `
      <div class="record-item" data-id="${rec.id}">
        <div class="record-info">
          <div class="record-name">${(rec.name || '未命名对局').replace(/</g, '&lt;')}</div>
          <div class="record-meta">${rec.moves.length} 步 · ${new Date(rec.createdAt).toLocaleDateString('zh-CN')}</div>
        </div>
        <button class="btn btn-sm" type="button" data-act="load">复盘</button>
        <button class="btn btn-sm" type="button" data-act="del">✕</button>
      </div>`).join('') : '<p class="hint">暂无棋谱</p>';
  }

  // ---------- Canvas 交互 ----------
  function boardPos(e) {
    const rect = canvas.getBoundingClientRect();
    const x = (e.clientX - rect.left) / rect.width * W;
    const y = (e.clientY - rect.top) / rect.height * H;
    const c = Math.round((x - OX) / GAP);
    const r = Math.round((y - OY) / GAP);
    if (r < 0 || r >= 12 || c < 0 || c >= 5) return null;
    if (Math.abs(x - px(c)) > GAP * 0.46 || Math.abs(y - py(r)) > GAP * 0.46) return null;
    return { r, c, idx: r * 5 + c };
  }

  canvas.addEventListener('click', (e) => {
    const p = boardPos(e);
    if (!p) return;
    const idx = p.idx;

    if (state.phase === 'setup') {
      const setupSide = state.settings.playMode === 'pve' ? state.settings.humanColor : 'r';
      const allowed = R.setupCells(setupSide);
      if (!allowed.includes(idx)) { toast('只能在己方布阵区放置棋子'); return; }
      const existing = state.board[idx];
      if (existing && existing.side === setupSide) {
        // 取回棋子
        state.setupPieces.push({ side: existing.side, rank: existing.rank, label: existing.label });
        state.board[idx] = null;
        renderSetupPieces(); draw();
        return;
      }
      const pos = state.setupPieces.findIndex((x) => x.rank === state.selectedRank);
      if (pos < 0) { toast('该兵种已放完'); return; }
      const piece = state.setupPieces.splice(pos, 1)[0];
      state.board[idx] = { ...piece, id: 's' + idx, flipped: true };
      const chk = R.validateSetup(state.board, setupSide);
      if (!chk.ok && !chk.errors.every((x) => x.includes('数量'))) {
        // 实时提示但不阻止，开战时统一校验
        toast('提示：' + chk.errors[0]);
      }
      renderSetupPieces(); draw();
      return;
    }

    if (state.phase !== 'playing' && state.phase !== 'flip') return;
    if (state.aiThinking) { toast('AI 正在思考'); return; }
    if (state.settings.playMode === 'pve' && state.side !== state.settings.humanColor) return;

    const piece = state.board[idx];
    // 翻棋阶段：点击未翻开棋子可翻开（每回合只能翻或走一次）
    if (state.phase === 'flip') {
      if (piece && !piece.flipped) { doFlip(idx, state.side); return; }
    }

    if (state.selected != null && state.legalTargets.includes(idx)) {
      doMove(state.selected, idx, state.side);
      return;
    }
    if (piece && piece.side === state.side && piece.flipped !== false) {
      state.selected = idx;
      state.legalTargets = R.pseudoMoves(state.board, idx, state.lastMove ? state.lastMove.from : null)
        .map((m) => m.to).filter((to) => {
          const d = state.board[to];
          return !d || (d.side !== state.side && d.flipped !== false);
        });
      state.hint = null;
      draw();
    } else {
      state.selected = null; state.legalTargets = []; draw();
    }
  });

  // ---------- 操作 ----------
  $('newGameBtn').addEventListener('click', () => startNewGame());
  $('resultNewBtn').addEventListener('click', () => startNewGame());
  $('resultReplayBtn').addEventListener('click', () => enterReplay());

  function enterReplay() {
    if (!state.moves.length) { toast('尚无步数可复盘'); return; }
    resetWorker(); stopClock();
    state.phase = 'replay';
    state.replayIndex = state.moves.length;
    $('resultOverlay').hidden = true;
    updateUI(); draw();
  }
  $('replayFirst').addEventListener('click', () => { state.replayIndex = 0; updateUI(); draw(); });
  $('replayPrev').addEventListener('click', () => { state.replayIndex = Math.max(0, state.replayIndex - 1); updateUI(); draw(); });
  $('replayNext').addEventListener('click', () => { state.replayIndex = Math.min(state.moves.length, state.replayIndex + 1); updateUI(); draw(); });
  $('replayLast').addEventListener('click', () => { state.replayIndex = state.moves.length; updateUI(); draw(); });
  $('replayExit').addEventListener('click', () => {
    state.phase = state.result ? 'over' : 'playing';
    updateUI(); draw();
    if (state.phase === 'over') $('resultOverlay').hidden = false;
    if ((state.phase === 'playing' || state.phase === 'flip') && state.clock.enabled && !state.result) startClock();
  });

  $('undoBtn').addEventListener('click', () => {
    if (!state.moves.length || state.result) return;
    resetWorker();
    let steps = 1;
    if (state.settings.playMode === 'pve' && state.moves.length >= 2) steps = 2;
    steps = Math.min(steps, state.moves.length);
    const kept = state.moves.slice(0, state.moves.length - steps);
    state.board = kept.length ? cloneBoard(kept[kept.length - 1].after) : R.createBoard();
    state.moves = kept;
    state.log = kept.map(() => null).filter(Boolean); // 简化：日志不清空，重绘近 N 条
    state.exposed = new Set();
    kept.forEach((m) => (m.revealed || []).forEach((i) => state.exposed.add(i)));
    state.lastMove = kept.length ? { from: kept[kept.length - 1].from, to: kept[kept.length - 1].to, mover: kept[kept.length - 1].mover } : null;
    state.side = kept.length ? opponent(kept[kept.length - 1].mover) : 'r';
    state.result = null;
    state.selected = null; state.legalTargets = [];
    if (state.clock.enabled) state.clock.lastTickAt = Date.now();
    updateUI(); renderLog(); draw(); saveResume();
    toast(`已悔棋 ${steps} 步`);
    scheduleAI();
  });

  $('hintBtn').addEventListener('click', () => {
    if (state.aiThinking || state.result) return;
    try {
      const view = R.toVisibleBoard(state.board, state.side, state.exposed);
      const m = AI.chooseMove(view, state.side, { difficulty: 'normal', timeBudgetMs: 120, exposed: Array.from(state.exposed), flipMode: state.phase === 'flip' });
      if (m && m.flip != null) { state.hint = m.flip; draw(); toast('提示：翻开高亮棋子'); }
      else if (m && m.from != null) { state.hint = m.to; draw(); toast('提示：高亮位置可行动'); }
    } catch (_) { toast('提示计算失败'); }
  });

  $('resignBtn').addEventListener('click', () => {
    if (state.result) return;
    const loser = state.settings.playMode === 'pve' ? state.settings.humanColor : state.side;
    finishGame({ winner: opponent(loser), reason: 'resign' });
  });

  function settingsChange(id, key, msg) {
    $(id).addEventListener('change', (e) => {
      const val = e.target.value;
      if (val === state.settings[key]) return;
      const apply = () => {
        state.settings[key] = val;
        S.saveSettings(state.settings);
        startNewGame(true);
        toast(msg);
      };
      if (state.moves.length > 0 && !state.result) showModal('切换设置', '<p>切换此项将开始新局，确定继续吗？</p>', apply, '确定切换');
      else apply();
    });
  }
  settingsChange('modeSelect', 'mode', '已切换玩法模式');
  settingsChange('playModeSelect', 'playMode', '已切换对局模式');
  settingsChange('difficultySelect', 'difficulty', '已切换 AI 难度');
  settingsChange('colorSelect', 'color', '已切换阵营');
  settingsChange('clockSelect', 'clock', '已切换计时设置');

  $('saveRecordBtn').addEventListener('click', () => {
    if (!state.moves.length) return;
    const res = S.saveRecord({
      name: `${state.settings.mode === 'setup' ? '暗战' : '翻棋'} · ${DIFF_NAME[state.settings.difficulty]}`,
      mode: state.settings.mode, difficulty: state.settings.difficulty,
      color: state.settings.color, moves: state.moves, result: state.result, createdAt: Date.now(),
    });
    renderRecords();
    toast(`棋谱已保存（共 ${res.records.length} 局）`);
  });
  $('recordList').addEventListener('click', (e) => {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    const id = b.closest('.record-item').dataset.id;
    if (b.dataset.act === 'del') { S.deleteRecord(id); renderRecords(); toast('已删除棋谱'); return; }
    const rec = S.loadRecords().find((x) => x.id === id);
    if (!rec) return;
    resetWorker(); stopClock(); S.clearResume();
    state.settings = { ...state.settings, ...(rec.settings || {}), mode: rec.mode, difficulty: rec.difficulty, color: rec.color };
    S.saveSettings(state.settings);
    state.moves = rec.moves.slice();
    state.log = []; state.result = rec.result || null;
    state.board = state.moves.length ? cloneBoard(state.moves[state.moves.length - 1].after) : R.createBoard();
    $('resultOverlay').hidden = true; $('setupBar').hidden = true;
    enterReplay();
    toast('棋谱已载入');
  });
  $('resetStatsBtn').addEventListener('click', () => {
    showModal('重置战绩', '<p>确定清空所有战绩统计吗？</p>', () => { S.resetStats(); renderStats(); toast('战绩已重置'); }, '确定重置');
  });

  $('resumeYes').addEventListener('click', () => {
    const d = S.loadResume();
    if (!d) { $('resumeBanner').hidden = true; return; }
    state.settings = { ...state.settings, ...(d.settings || {}) };
    S.saveSettings(state.settings);
    state.board = d.board; state.moves = d.moves || []; state.log = d.log || [];
    state.exposed = new Set(d.exposed || []);
    state.side = d.side || 'r'; state.phase = d.phase || 'playing';
    state.result = d.result || null; state.clock = d.clock || state.clock;
    state.rotateNext = d.rotateNext || state.rotateNext; state.lastMove = d.lastMove || null;
    $('resumeBanner').hidden = true; $('setupBar').hidden = true;
    if (state.clock.enabled) startClock();
    updateUI(); renderLog(); draw();
    toast('已恢复上次对局');
    scheduleAI();
  });
  $('resumeNo').addEventListener('click', () => { S.clearResume(); $('resumeBanner').hidden = true; startNewGame(true); });

  // ---------- 启动 ----------
  function init() {
    state.settings = Object.assign({ mode: 'setup', playMode: 'pve', difficulty: 'normal', color: 'r', clock: 'off' }, S.loadSettings(), state.settings);
    state.settings.humanColor = state.settings.humanColor || state.settings.color || 'r';
    state.settings.theme = S.getTheme() || state.settings.theme || 'light';
    state.settings.muted = S.getMuted();
    applyTheme(); applyMute();
    updateUI(); renderStats(); renderRecords(); draw();
    if (S.loadResume()) $('resumeBanner').hidden = false;
  }
  init();
})();
