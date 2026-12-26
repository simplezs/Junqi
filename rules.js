/* 军棋（Junqi）规则引擎 — 纯浏览器 JS，无模块依赖，暴露全局 window.JunqiRules
 *
 * 棋盘：Array(60)，索引 = r*5+c；r=0..11（0 顶部黑方，11 底部红方），c=0..4。
 * 棋子：{ id, side:'r'|'b', rank, label } 或 null。
 *   rank: 9司令 8军长 7师长 6旅长 5团长 4营长 3连长 2排长 1工兵
 *         0地雷 -1炸弹 -2军旗
 *
 * 拓扑（全部按 180° 旋转 (r,c)->(11-r,4-c) 对称）：
 *   黑方后两排 r=0..1；黑方布阵区 r=2..4；前线 r=5..6；
 *   红方布阵区 r=7..9；红方后两排 r=10..11。
 *   大本营：黑 {(0,1),(0,3)}，红 {(11,1),(11,3)}。
 *   行营（安全区，梅花五点，按真实陆战棋棋盘）：
 *       黑 {(2,1),(2,3),(3,2),(4,1),(4,3)}，
 *       红 {(9,1),(9,3),(8,2),(7,1),(7,3)}（180° 对称）。
 *   铁路：c=0、c=4 全部行；r=1、r=5、r=6、r=10 全部列；c=2 的 r=1..2 与 r=9..10。
 *   公路：相邻正交一格。行营斜走：仅相邻行营之间（见 CAMP_DIAGONAL_PAIRS）。
 */
(function (root) {
  'use strict';

  var ROWS = 12;
  var COLS = 5;
  var SIZE = ROWS * COLS;

  var PIECE_COUNTS = Object.freeze({
    '9': 1, '8': 1, '7': 2, '6': 2, '5': 2, '4': 2,
    '3': 3, '2': 3, '1': 3, '0': 3, '-1': 2, '-2': 1
  });

  var LABELS = Object.freeze({
    '9': '司令', '8': '军长', '7': '师长', '6': '旅长', '5': '团长',
    '4': '营长', '3': '连长', '2': '排长', '1': '工兵', '0': '地雷',
    '-1': '炸弹', '-2': '军旗'
  });

  var RANKS = Object.freeze({
    MARSHAL: 9, CORPS: 8, DIVISION: 7, BRIGADE: 6, REGIMENT: 5,
    BATTALION: 4, COMPANY: 3, PLATOON: 2, ENGINEER: 1,
    MINE: 0, BOMB: -1, FLAG: -2
  });

  function idx(r, c) { return r * COLS + c; }
  function rowOf(i) { return Math.floor(i / COLS); }
  function colOf(i) { return i % COLS; }
  function validRC(r, c) { return r >= 0 && r < ROWS && c >= 0 && c < COLS; }
  function validIdx(i) { return typeof i === 'number' && i >= 0 && i < SIZE && i % 1 === 0; }
  function opponent(side) { return side === 'r' ? 'b' : 'r'; }
  // 己方纵深：0 = 己方首排，1 = 己方第二排，4 = 己方最前布阵排。
  function ownDepth(side, r) { return side === 'b' ? r : ROWS - 1 - r; }

  var HQ = {
    b: [idx(0, 1), idx(0, 3)],
    r: [idx(11, 1), idx(11, 3)]
  };

  var CAMP_COORDS = {
    b: [[2, 1], [2, 3], [3, 2], [4, 1], [4, 3]],
    r: [[9, 1], [9, 3], [8, 2], [7, 1], [7, 3]]
  };

  var CAMP_SET = Object.create(null);
  Object.keys(CAMP_COORDS).forEach(function (side) {
    CAMP_COORDS[side].forEach(function (rc) { CAMP_SET[idx(rc[0], rc[1])] = true; });
  });

  // 相邻行营斜向通道（梅花五点之间的 8 对，180° 对称）。
  var CAMP_DIAGONAL_PAIRS = [
    [idx(2, 1), idx(3, 2)], [idx(2, 3), idx(3, 2)],
    [idx(3, 2), idx(4, 1)], [idx(3, 2), idx(4, 3)],
    [idx(9, 1), idx(8, 2)], [idx(9, 3), idx(8, 2)],
    [idx(8, 2), idx(7, 1)], [idx(8, 2), idx(7, 3)]
  ];

  var CAMP_DIAGONALS = Object.create(null);
  CAMP_DIAGONAL_PAIRS.forEach(function (pair) {
    (CAMP_DIAGONALS[pair[0]] || (CAMP_DIAGONALS[pair[0]] = [])).push(pair[1]);
    (CAMP_DIAGONALS[pair[1]] || (CAMP_DIAGONALS[pair[1]] = [])).push(pair[0]);
  });

  // 铁路坐标表：显式列出，避免隐式公式出错。
  var RAIL_COORDS = [];
  (function buildRails() {
    var seen = Object.create(null);
    function addRail(r, c) {
      var i = idx(r, c);
      if (!seen[i]) { seen[i] = true; RAIL_COORDS.push([r, c]); }
    }
    var r, c;
    for (r = 0; r < ROWS; r++) { addRail(r, 0); addRail(r, 4); }
    [1, 5, 6, 10].forEach(function (rr) {
      for (c = 0; c < COLS; c++) addRail(rr, c);
    });
    [1, 2, 9, 10].forEach(function (rr) { addRail(rr, 2); });
    RAIL_COORDS.sort(function (a, b) { return idx(a[0], a[1]) - idx(b[0], b[1]); });
  })();

  var RAIL_SET = Object.create(null);
  RAIL_COORDS.forEach(function (rc) { RAIL_SET[idx(rc[0], rc[1])] = true; });

  function isInCamp(r, c) { return validRC(r, c) && !!CAMP_SET[idx(r, c)]; }
  function isRail(r, c) { return validRC(r, c) && !!RAIL_SET[idx(r, c)]; }
  function isHQ(r, c, side) {
    if (!validRC(r, c) || (side !== 'r' && side !== 'b')) return false;
    var i = idx(r, c);
    return HQ[side][0] === i || HQ[side][1] === i;
  }

  // 己方合法布阵格：黑 r=0..4，红 r=7..11，各 25 格。
  function setupCells(side) {
    if (side !== 'r' && side !== 'b') return [];
    var cells = [];
    var start = side === 'b' ? 0 : 7;
    for (var r = start; r < start + 5; r++) {
      for (var c = 0; c < COLS; c++) cells.push(idx(r, c));
    }
    return cells;
  }

  function createBoard() {
    var board = new Array(SIZE);
    for (var i = 0; i < SIZE; i++) board[i] = null;
    return board;
  }

  var nextId = 1;
  function makePiece(side, rank, id) {
    return {
      id: id !== undefined && id !== null ? id : (side + '-' + rank + '-' + (nextId++)),
      side: side,
      rank: rank,
      label: LABELS[String(rank)] || '?'
    };
  }

  function validateSetup(board, side) {
    var errors = [];
    if (!board || board.length !== SIZE) {
      errors.push('棋盘必须为 60 格');
      return { ok: false, errors: errors };
    }
    if (side !== 'r' && side !== 'b') {
      errors.push('阵营必须为 r 或 b');
      return { ok: false, errors: errors };
    }
    var allowed = Object.create(null);
    setupCells(side).forEach(function (i) { allowed[i] = true; });

    var counts = Object.create(null);
    var flagCount = 0;
    for (var i = 0; i < SIZE; i++) {
      var p = board[i];
      if (!p || p.side !== side) continue;
      var r = rowOf(i), c = colOf(i), key = String(p.rank);
      counts[key] = (counts[key] || 0) + 1;
      if (!allowed[i]) {
        errors.push('(' + r + ',' + c + ') 不属于' + side + '方布阵区');
      }
      if (p.rank === -2) {
        flagCount++;
        if (!isHQ(r, c, side)) errors.push('军旗必须在己方大本营');
        if (isInCamp(r, c)) errors.push('行营内不可布置军旗');
      }
      if (p.rank === 0) {
        if (ownDepth(side, r) > 1) errors.push('地雷只能布置在己方后两排');
        if (isInCamp(r, c)) errors.push('行营内不可布置地雷');
      }
      if (p.rank === -1 && ownDepth(side, r) === 0) {
        errors.push('炸弹不可布置在己方首排');
      }
    }

    Object.keys(PIECE_COUNTS).forEach(function (key) {
      var actual = counts[key] || 0;
      if (actual !== PIECE_COUNTS[key]) {
        errors.push('rank ' + key + ' 应有 ' + PIECE_COUNTS[key] + ' 枚，实际 ' + actual + ' 枚');
      }
    });
    Object.keys(counts).forEach(function (key) {
      if (!(key in PIECE_COUNTS)) errors.push('非法兵种 rank ' + key);
    });
    if (flagCount !== 1) errors.push('必须且只能有 1 面军旗');
    return { ok: errors.length === 0, errors: errors };
  }

  function drawWeighted(pool, weightFn, rng) {
    var weights = [], total = 0, i;
    for (i = 0; i < pool.length; i++) {
      var w = weightFn(pool[i], rng);
      weights.push(w > 0 ? w : 0);
      total += weights[i];
    }
    var pick;
    if (total <= 0) {
      pick = Math.floor(rng() * pool.length);
    } else {
      var t = rng() * total;
      pick = pool.length - 1;
      for (i = 0; i < pool.length; i++) {
        t -= weights[i];
        if (t <= 0) { pick = i; break; }
      }
    }
    return { item: pool[pick], index: pick };
  }

  function takeWeighted(pool, weightFn, count, rng) {
    var remaining = pool.slice(), picked = [];
    while (picked.length < count && remaining.length > 0) {
      var res = drawWeighted(remaining, weightFn, rng);
      picked.push(res.item);
      remaining.splice(res.index, 1);
    }
    return picked;
  }

  function shuffle(arr, rng) {
    for (var i = arr.length - 1; i > 0; i--) {
      var j = Math.floor(rng() * (i + 1));
      var tmp = arr[i]; arr[i] = arr[j]; arr[j] = tmp;
    }
    return arr;
  }

  // 生成仅含 side 棋子的 60 格完整棋盘；preset 影响布雷/军旗/子力倾向。
  function randomSetup(side, preset, rng) {
    if (side !== 'r' && side !== 'b') throw new Error('invalid side');
    var rand = typeof rng === 'function' ? rng : Math.random;
    var mode = preset === 'attack' || preset === 'defense' ? preset : 'balanced';

    for (var attempt = 0; attempt < 60; attempt++) {
      var board = createBoard();
      var cells = setupCells(side);
      var hqCells = HQ[side].slice();
      var flagCell = hqCells[Math.floor(rand() * hqCells.length)];
      var flagC = colOf(flagCell);
      board[flagCell] = makePiece(side, -2);

      // 地雷：己方后两排、非行营、非军旗格，共 3 枚。
      var minePool = cells.filter(function (i) {
        var r = rowOf(i), c = colOf(i);
        return ownDepth(side, r) <= 1 && !isInCamp(r, c) && i !== flagCell;
      });
      var mineWeight = function (i) {
        var d = ownDepth(side, rowOf(i)), c = colOf(i);
        var jitter = 0.7 + rand() * 0.6;
        if (mode === 'defense') {
          return (d === 1 ? 4 : 1) * (Math.abs(c - flagC) <= 1 ? 2 : 1) * jitter;
        }
        if (mode === 'attack') return (d === 0 ? 4 : 1) * jitter;
        return jitter;
      };
      var mineCells = takeWeighted(minePool, mineWeight, PIECE_COUNTS['0'], rand);
      mineCells.forEach(function (i) { board[i] = makePiece(side, 0); });

      var freeCells = cells.filter(function (i) { return !board[i]; });
      // 炸弹：不可在己方首排，共 2 枚。
      var bombPool = freeCells.filter(function (i) { return ownDepth(side, rowOf(i)) >= 1; });
      var bombWeight = function (i) {
        var d = ownDepth(side, rowOf(i));
        var jitter = 0.7 + rand() * 0.6;
        if (mode === 'attack') return (d >= 3 ? 4 : 1) * jitter;
        if (mode === 'defense') return (d <= 2 ? 3 : 1) * jitter;
        return jitter;
      };
      var bombCells = takeWeighted(bombPool, bombWeight, PIECE_COUNTS['-1'], rand);
      bombCells.forEach(function (i) { board[i] = makePiece(side, -1); });

      // 其余 19 枚军衔子（9..1）填入剩余 19 格。
      var rankPool = [];
      for (var rank = 9; rank >= 1; rank--) {
        for (var n = 0; n < PIECE_COUNTS[String(rank)]; n++) rankPool.push(rank);
      }
      var restCells = freeCells.filter(function (i) { return !board[i]; });
      if (rankPool.length !== restCells.length) continue;
      if (mode === 'balanced') {
        shuffle(rankPool, rand);
        shuffle(restCells, rand);
      } else {
        var bias = mode === 'attack' ? 1 : -1;
        var scored = restCells.map(function (i) {
          return { i: i, score: bias * ownDepth(side, rowOf(i)) + rand() * 6 };
        });
        scored.sort(function (a, b) { return b.score - a.score; });
        restCells = scored.map(function (x) { return x.i; });
      }
      for (var k = 0; k < restCells.length; k++) {
        board[restCells[k]] = makePiece(side, rankPool[k]);
      }

      var check = validateSetup(board, side);
      if (check.ok) return board;
    }
    throw new Error('randomSetup failed to produce a legal board');
  }

  function pseudoMoves(board, from, lastPos) {
    var moves = [];
    if (!board || board.length !== SIZE || !validIdx(from)) return moves;
    var piece = board[from];
    if (!piece || piece.rank === 0 || piece.rank === -2) return moves;
    if (piece.side !== 'r' && piece.side !== 'b') return moves;
    var side = piece.side;
    var r = rowOf(from), c = colOf(from);
    var seen = Object.create(null);

    function tryAdd(to) {
      if (!validIdx(to) || to === from || seen[to]) return;
      if (lastPos !== undefined && lastPos !== null && to === lastPos) return;
      var tr = rowOf(to), tc = colOf(to);
      if (isHQ(tr, tc, side)) return; // 不得进入己方大本营
      var target = board[to];
      if (target) {
        if (target.side === side) return;
        if (isInCamp(tr, tc)) return; // 行营内棋子不可被攻击
      }
      seen[to] = true;
      moves.push({ from: from, to: to });
    }

    // 公路：正交一步。
    tryAdd(idx(r - 1, c));
    tryAdd(idx(r + 1, c));
    tryAdd(idx(r, c - 1));
    tryAdd(idx(r, c + 1));

    // 铁路：沿连续直线铁路任意距离，遇子即止（可吃非行营敌子）。
    if (isRail(r, c)) {
      var dirs = [[-1, 0], [1, 0], [0, -1], [0, 1]];
      for (var k = 0; k < dirs.length; k++) {
        var dr = dirs[k][0], dc = dirs[k][1], nr = r + dr, nc = c + dc;
        while (validRC(nr, nc) && isRail(nr, nc)) {
          var to = idx(nr, nc);
          tryAdd(to);
          if (board[to]) break;
          nr += dr;
          nc += dc;
        }
      }
    }

    // 行营斜走：相邻行营之间。
    var diags = CAMP_DIAGONALS[from];
    if (diags) {
      for (var d = 0; d < diags.length; d++) tryAdd(diags[d]);
    }
    return moves;
  }

  function resolveBattle(attacker, defender) {
    var a = attacker.rank, d = defender.rank;
    var aLabel = attacker.label || LABELS[String(a)] || '?';
    var dLabel = defender.label || LABELS[String(d)] || '?';
    if (a === -1 || d === -1) {
      return { outcome: 'both_die', label: '炸弹同归于尽' };
    }
    if (d === -2) {
      return { outcome: 'attacker_wins', label: '扛旗' };
    }
    if (d === 0) {
      if (a === 1) return { outcome: 'attacker_wins', label: '工兵挖雷' };
      return { outcome: 'both_die', label: '触雷同归于尽' };
    }
    if (a === -2) {
      return { outcome: 'defender_wins', label: '军旗被歼' };
    }
    if (a === d) {
      return { outcome: 'both_die', label: '同级同归于尽' };
    }
    if (a > d) {
      return { outcome: 'attacker_wins', label: aLabel + '胜' };
    }
    return { outcome: 'defender_wins', label: dLabel + '胜' };
  }

  function toVisibleBoard(truth, viewerSide, exposed) {
    var result = new Array(SIZE);
    if (!truth || truth.length !== SIZE) return result;
    var enemy = opponent(viewerSide);
    var exposedSet = exposed instanceof Set ? exposed : new Set(exposed || []);
    for (var i = 0; i < SIZE; i++) {
      var p = truth[i];
      if (!p) { result[i] = null; continue; }
      if (p.side === viewerSide || exposedSet.has(i)) {
        result[i] = p;
      } else {
        result[i] = { side: enemy, rank: '?', hidden: true, label: '?' };
      }
    }
    return result;
  }

  function hasAnyMove(board, side) {
    for (var i = 0; i < SIZE; i++) {
      var p = board[i];
      if (p && p.side === side && pseudoMoves(board, i).length > 0) return true;
    }
    return false;
  }

  // side 为下一手行棋方（app.js 传入 opponent(mover)）；无 lastMove 时同样解释为下一手行棋方。
  // 判定顺序：认输 -> 军旗被吃 -> 下一手行棋方无合法着法。
  function checkResult(board, side, lastMove) {
    var none = { over: false, winner: null, reason: null };
    if (!board || board.length !== SIZE) return none;
    if (side !== 'r' && side !== 'b') return none;
    var other = opponent(side);

    if (lastMove && (lastMove.resign || lastMove.type === 'resign')) {
      var resigner = lastMove.side === 'r' || lastMove.side === 'b' ? lastMove.side : other;
      return { over: true, winner: opponent(resigner), reason: 'resign' };
    }

    // 仅当本步真正扛走对方军旗（或对方认输）才判旗胜；
    // 不因棋盘上"找不到军旗"推测胜负，避免布阵/悔棋/翻棋状态下误判 WIN。
    if (lastMove && ((lastMove.captured && lastMove.captured.rank === -2) || lastMove.outcome === 'flag')) {
      return { over: true, winner: other, reason: 'flag' };
    }

    if (!hasAnyMove(board, side)) return { over: true, winner: other, reason: 'no_moves' };
    return none;
  }

  root.JunqiRules = {
    ROWS: ROWS, COLS: COLS, SIZE: SIZE,
    PIECE_COUNTS: PIECE_COUNTS, LABELS: LABELS, RANKS: RANKS,
    HQ: HQ, CAMP_COORDS: CAMP_COORDS, CAMP_DIAGONAL_PAIRS: CAMP_DIAGONAL_PAIRS,
    RAIL_COORDS: RAIL_COORDS,
    createBoard: createBoard,
    makePiece: makePiece,
    validateSetup: validateSetup,
    randomSetup: randomSetup,
    isInCamp: isInCamp,
    isRail: isRail,
    isHQ: isHQ,
    setupCells: setupCells,
    pseudoMoves: pseudoMoves,
    resolveBattle: resolveBattle,
    toVisibleBoard: toVisibleBoard,
    checkResult: checkResult
  };
})(typeof window !== 'undefined' ? window : globalThis);
