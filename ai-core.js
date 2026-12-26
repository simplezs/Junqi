/* 军棋 AI 核心：纯函数、只依据 toVisibleBoard() 给出的可见棋盘决策，不读取任何全局真实棋盘。
 * 暴露全局 JunqiAI：chooseMove(view, side, opts)、setup(side, preset)。
 * 棋盘 60 格，索引 r*5+c；隐藏敌子为 {side:enemy, rank:'?', hidden:true}。
 */
(function (root) {
  'use strict';

  var SIZE = 60;
  var MATERIAL = {
    '9': 90, '8': 80, '7': 70, '6': 60, '5': 50, '4': 40,
    '3': 30, '2': 20, '1': 25, '0': 35, '-1': 45, '-2': 1000
  };
  var BUDGETS = { easy: 100, normal: 250, hard: 600, master: 1200 };
  var MATE = 50000;
  var INVASION = 9;
  var INF = 1e9;
  var DISCOUNT = 0.8;

  function rules() { return root.JunqiRules; }
  function now() {
    if (typeof performance !== 'undefined' && performance && typeof performance.now === 'function') {
      return performance.now();
    }
    return Date.now();
  }
  function other(side) { return side === 'r' ? 'b' : 'r'; }
  function rowOf(i) { return (i / 5) | 0; }
  function colOf(i) { return i % 5; }
  function ownDepth(side, r) { return side === 'b' ? r : 11 - r; }
  function gridDist(a, b) {
    return Math.abs(rowOf(a) - rowOf(b)) + Math.abs(colOf(a) - colOf(b));
  }
  function isHidden(p) { return !p || p.rank === '?' || p.hidden === true; }
  function isFaceDown(p) { return !!p && (p.flipped === false || p.faceDown === true); }
  function randNoise(amp) { return (Math.random() - 0.5) * 2 * amp; }

  // 复制并屏蔽未翻开的己方棋子（翻棋模式 view 中己方未翻开棋子仍带真实 rank）。
  function sanitizeView(view, side) {
    var out = new Array(SIZE);
    for (var i = 0; i < SIZE; i++) {
      var p = view && view[i];
      if (!p) { out[i] = null; continue; }
      if (isFaceDown(p) || (p.side === side && isHidden(p))) {
        out[i] = {
          side: p.side === side ? null : p.side,
          rank: '?', hidden: true, faceDown: true, label: '?'
        };
      } else {
        out[i] = { side: p.side, rank: p.rank, hidden: p.hidden === true, label: p.label };
      }
    }
    return out;
  }

  // 依据 JunqiRules.pseudoMoves 生成合法着法；排除己方子、未翻开子与行营内敌子。
  function generateMoves(board, mover, lastPos, allowHiddenSources) {
    var R = rules();
    var res = [];
    for (var from = 0; from < SIZE; from++) {
      var p = board[from];
      if (!p || p.side !== mover || isFaceDown(p)) continue;
      if (!allowHiddenSources && isHidden(p)) continue;
      var moves = R.pseudoMoves(board, from, lastPos);
      for (var k = 0; k < moves.length; k++) {
        var to = moves[k].to;
        var d = board[to];
        if (d && (d.side === mover || isFaceDown(d))) continue;
        res.push({ from: from, to: to });
      }
    }
    return res;
  }

  function findFlag(board, side) {
    for (var i = 0; i < SIZE; i++) {
      var p = board[i];
      if (p && p.side === side && p.rank === -2 && !isHidden(p)) return i;
    }
    return -1;
  }

  // 剩余未知敌方兵种分布 = 编制总数 - 可见已暴露敌方兵种。
  function unknownDist(board, mover) {
    var R = rules();
    var enemy = other(mover);
    var dist = Object.create(null);
    var keys = Object.keys(R.PIECE_COUNTS);
    for (var i = 0; i < keys.length; i++) dist[keys[i]] = R.PIECE_COUNTS[keys[i]];
    for (var idx = 0; idx < SIZE; idx++) {
      var p = board[idx];
      if (p && p.side === enemy && !isHidden(p) && !isFaceDown(p)) {
        var key = String(p.rank);
        if (dist[key] > 0) dist[key]--;
      }
    }
    return dist;
  }

  function makeCtx(board, mover, heuristics) {
    return {
      dist: unknownDist(board, mover),
      heuristics: !!heuristics,
      flag: { r: findFlag(board, 'r'), b: findFlag(board, 'b') }
    };
  }

  // 某格隐藏敌子可能的兵种权重：依据布阵约束（雷/旗仅后两排非行营、炸弹不在首排、旗仅大本营）。
  function allowedWeights(dist, idx, enemySide) {
    var R = rules();
    var r = rowOf(idx), c = colOf(idx);
    var d = ownDepth(enemySide, r);
    var list = [], total = 0;
    var keys = Object.keys(dist);
    for (var i = 0; i < keys.length; i++) {
      var rank = Number(keys[i]), n = dist[keys[i]];
      if (n <= 0) continue;
      if (rank === -2) {
        if (!R.isHQ(r, c, enemySide)) continue;
      }
      if (rank === 0 && (d > 1 || R.isInCamp(r, c))) continue;
      if (rank === -1 && d < 1) continue;
      var w = n * (rank === -2 ? 4 : 1);
      list.push({ rank: rank, weight: w });
      total += w;
    }
    if (!list.length) {
      for (var j = 0; j < keys.length; j++) {
        var k2 = Number(keys[j]);
        if (dist[keys[j]] > 0) { list.push({ rank: k2, weight: dist[keys[j]] }); total += dist[keys[j]]; }
      }
    }
    return { list: list, total: total };
  }

  function expectedMaterial(aw) {
    if (aw.total <= 0) return 40;
    var sum = 0;
    for (var i = 0; i < aw.list.length; i++) {
      sum += aw.list[i].weight * (MATERIAL[String(aw.list[i].rank)] || 0);
    }
    return sum / aw.total;
  }

  // 工兵向已知地雷（或敌方后两排隐藏子）靠近的启发式奖励。
  function engineerBonus(board, S, idx, ctx) {
    var enemy = other(S), best = 0;
    for (var i = 0; i < SIZE; i++) {
      var p = board[i];
      if (!p || p.side !== enemy) continue;
      var d = gridDist(idx, i);
      if (p.rank === 0 && !isHidden(p)) {
        var v = 24 - 4 * d;
        if (v > best) best = v;
      } else if (p.rank === 0 && isHidden(p) && ownDepth(enemy, rowOf(i)) <= 1) {
        // 后两排隐藏子可能是地雷：温和鼓励工兵靠近排查。
        var vHidden = 12 - 2.5 * d;
        if (vHidden > best) best = vHidden;
      }
    }
    return Math.max(0, best);
  }

  // 炸弹向已暴露高军衔敌子靠近的启发式奖励。
  function bombBonus(board, S, idx, ctx) {
    var enemy = other(S), best = 0;
    for (var i = 0; i < SIZE; i++) {
      var p = board[i];
      if (!p || p.side !== enemy || isHidden(p) || p.rank < 6) continue;
      var d = gridDist(idx, i);
      var v = (18 - 3 * d) * (p.rank / 9);
      if (v > best) best = v;
    }
    return Math.max(0, best);
  }

  // 单子对 S 方的价值（子力 + 位置 + 护旗/威胁局部项）。
  function pieceScore(board, S, idx, p, ctx) {
    var R = rules();
    var enemy = other(S);
    var r = rowOf(idx), c = colOf(idx);
    var hidden = isHidden(p);
    var rank = p.rank;
    var score = hidden ? expectedMaterial(allowedWeights(ctx.dist, idx, enemy)) : (MATERIAL[String(rank)] || 0);
    var depth = ownDepth(S, r);

    if (!hidden) {
      if (rank >= 1 || rank === -1) {
        score += (depth - 4) * (rank === 1 ? 2.2 : (rank === -1 ? 1.6 : 1.0));
        if (R.isInCamp(r, c)) score += rank >= 6 ? 16 : 11;
        if (ctx.heuristics) {
          if (rank === 1) score += engineerBonus(board, S, idx, ctx);
          if (rank === -1) score += bombBonus(board, S, idx, ctx);
        }
        var ownFlag = ctx.flag[S], enemyFlag = ctx.flag[enemy];
        if (ownFlag >= 0 && gridDist(idx, ownFlag) <= 2) score += 4;
        if (enemyFlag >= 0) {
          var df = gridDist(idx, enemyFlag);
          if (df <= 3) score += (4 - df) * (rank >= 5 ? 4 : 2);
        }
        // 向敌方腹地推进（工兵挖雷/炸弹找大子/主力压境）。
        score += INVASION * Math.max(0, ownDepth(enemy, r) - 4);
      } else if (rank === 0) {
        score += depth <= 1 ? 6 : -8;
        if (R.isInCamp(r, c)) score -= 10;
        if (ctx.flag[S] >= 0 && gridDist(idx, ctx.flag[S]) <= 2) score += 6;
      }
    } else {
      // 隐藏敌子逼近己方纵深时提高警惕估值。
      score += Math.max(0, depth - 5) * 0.8;
    }
    return score;
  }

  function evaluate(board, side, heuristics) {
    var ctx = makeCtx(board, side, heuristics);
    var enemy = other(side), total = 0;
    for (var i = 0; i < SIZE; i++) {
      var p = board[i];
      if (!p) continue;
      if (p.side === side) total += pieceScore(board, side, i, p, ctx);
      else if (p.side === enemy) total -= pieceScore(board, enemy, i, p, ctx);
    }
    return total;
  }

  function outcomeDelta(outcome, afterOwn, enemyPieceScore, defenderRank) {
    if (outcome === 'attacker_wins') {
      return afterOwn + enemyPieceScore + (defenderRank === -2 ? MATE : 0);
    }
    if (outcome === 'both_die') return enemyPieceScore;
    return 0;
  }

  // 着法增量评估：对隐藏敌子按剩余未知分布求期望（resolveBattle 逐一裁决）。
  function expectedMoveDelta(board, mv, mover, ctx) {
    var R = rules();
    var enemy = other(mover);
    var attacker = board[mv.from], defender = board[mv.to];
    var before = pieceScore(board, mover, mv.from, attacker, ctx);
    var after = pieceScore(board, mover, mv.to, attacker, ctx);
    if (!defender) return after - before;

    if (isHidden(defender)) {
      var aw = allowedWeights(ctx.dist, mv.to, enemy);
      var exp = 0;
      for (var i = 0; i < aw.list.length; i++) {
        var rank = aw.list[i].rank;
        var hyp = { side: enemy, rank: rank, label: R.LABELS[String(rank)] || '?' };
        var ds = pieceScore(board, enemy, mv.to, hyp, ctx);
        var battle = R.resolveBattle(attacker, hyp);
        exp += (aw.list[i].weight / aw.total) * outcomeDelta(battle.outcome, after, ds, rank);
      }
      return exp - before;
    }
    var defScore = pieceScore(board, enemy, mv.to, defender, ctx);
    var real = R.resolveBattle(attacker, defender);
    return outcomeDelta(real.outcome, after, defScore, defender.rank) - before;
  }

  // 仅在结果确定（空格或已暴露敌子）时构造后继棋盘；碰撞隐藏子不可确定性展开。
  function concreteSuccessor(board, mv, mover) {
    var R = rules();
    var attacker = board[mv.from], defender = board[mv.to];
    if (isHidden(defender) || isFaceDown(defender)) return null;
    var outcome = defender ? R.resolveBattle(attacker, defender).outcome : 'move';
    var next = board.slice();
    next[mv.from] = null;
    if (!defender || outcome === 'attacker_wins') next[mv.to] = attacker;
    else if (outcome === 'both_die') next[mv.to] = null;
    else next[mv.to] = defender;
    return next;
  }

  function isVisibleOrCamp(board, mv) {
    var R = rules();
    var d = board[mv.to];
    return !!d || R.isInCamp(rowOf(mv.to), colOf(mv.to)) || R.isInCamp(rowOf(mv.from), colOf(mv.from));
  }

  function negamax(board, mover, depth, alpha, beta, deadline, box) {
    if (depth <= 0 || now() >= deadline) return 0;
    var moves = generateMoves(board, mover, null, false);
    if (!moves.length) return 0;
    var ctx = makeCtx(board, mover, box.heuristics);
    var scored = [];
    for (var i = 0; i < moves.length; i++) {
      scored.push({ mv: moves[i], d: expectedMoveDelta(board, moves[i], mover, ctx) });
    }
    scored.sort(function (a, b) { return b.d - a.d; });
    var count = 0;
    var best = -INF;
    for (var k = 0; k < scored.length; k++) {
      if (count >= box.branchLimit || ((box.nodes++ & 31) === 0 && now() >= deadline)) break;
      var item = scored[k];
      var succ = concreteSuccessor(board, item.mv, mover);
      if (!succ) continue;
      count++;
      var val = item.d;
      if (depth > 1) {
        val -= DISCOUNT * negamax(succ, other(mover), depth - 1, -beta, -alpha, deadline, box);
      }
      if (val > best) best = val;
      if (best > alpha) alpha = best;
      if (alpha >= beta) break;
    }
    return best === -INF ? 0 : best;
  }

  // 1~2 层确定性风险检查：避开会被已暴露高子/炸弹立即吃掉的送子。
  function immediateRisk(board, c, side, ctx) {
    var R = rules();
    var enemy = other(side);
    var target = board[c.to];
    var mover = board[c.from];
    if (R.isInCamp(rowOf(c.to), colOf(c.to))) return 0;
    var risk = 0;
    for (var i = 0; i < SIZE; i++) {
      var e = board[i];
      if (!e || e.side !== enemy || isHidden(e) || isFaceDown(e)) continue;
      var reply = R.pseudoMoves(board, i);
      var hits = false;
      for (var k = 0; k < reply.length; k++) if (reply[k].to === c.to) { hits = true; break; }
      if (!hits) continue;
      var battle = R.resolveBattle(e, mover);
      if (battle.outcome === 'attacker_wins') {
        risk += (target ? 0.35 : 0.75) * pieceScore(board, side, c.to, mover, ctx);
        if (e.rank === -1) risk += 12;
      }
    }
    return risk;
  }

  function budgetFor(opts) {
    var b = BUDGETS[opts && opts.difficulty] || BUDGETS.normal;
    if (opts && typeof opts.timeBudgetMs === 'number' && isFinite(opts.timeBudgetMs) && opts.timeBudgetMs > 0) {
      return Math.max(10, opts.timeBudgetMs);
    }
    return b;
  }

  function chooseByDifficulty(candidates, difficulty, topCount, temperature, randomChance) {
    if (!candidates.length) return null;
    if (difficulty === 'easy' && Math.random() < randomChance) {
      return candidates[Math.floor(Math.random() * candidates.length)];
    }
    var pool = candidates.slice(0, Math.min(topCount, candidates.length));
    var weights = [], total = 0;
    for (var i = 0; i < pool.length; i++) {
      var w = Math.exp(Math.max(-40, (pool[i].score - pool[0].score) / temperature));
      weights.push(w);
      total += w;
    }
    var pick = Math.random() * total;
    for (var j = 0; j < pool.length; j++) {
      pick -= weights[j];
      if (pick <= 0) return pool[j];
    }
    return pool[0];
  }

  function flipScore(view, board, idx, side, difficulty) {
    var score = 12;
    var ownOpen = 0;
    for (var i = 0; i < SIZE; i++) {
      var p = board[i];
      if (!p) continue;
      var d = gridDist(idx, i);
      if (p.side === side && !isHidden(p) && !isFaceDown(p)) {
        ownOpen++;
        if (d <= 2) score += Math.max(0, 4 - d) * 2.5;
      } else if (p.side === other(side) && d <= 1) {
        score += 2;
      }
    }
    if (ownOpen < 3) score += 10;
    score += Math.max(0, 4 - Math.abs(colOf(idx) - 2)) * 0.6;
    score += randNoise(difficulty === 'easy' ? 25 : difficulty === 'normal' ? 6 : 2);
    return score;
  }

  function chooseMove(view, side, opts) {
    var start = now();
    opts = opts || {};
    var R = rules();
    if (!R || !view || view.length !== SIZE || (side !== 'r' && side !== 'b')) {
      return { from: -1, to: -1, score: 0, nodes: 0, elapsedMs: now() - start };
    }
    var difficulty = opts.difficulty || 'normal';
    if (!BUDGETS[difficulty]) difficulty = 'normal';
    var budget = budgetFor(opts);
    var deadline = start + Math.max(10, budget - 4);
    var flipMode = !!opts.flipMode;
    var deep = difficulty === 'hard' || difficulty === 'master';
    var board = sanitizeView(view, side);
    var box = {
      nodes: 0,
      heuristics: deep,
      branchLimit: difficulty === 'master' ? 10 : 8
    };
    var lastPos = typeof opts.lastPos === 'number' ? opts.lastPos : null;
    var moves = generateMoves(board, side, lastPos, true);
    var ctx = makeCtx(board, side, box.heuristics);
    var candidates = [];
    var noiseAmp = difficulty === 'easy' ? 45 : difficulty === 'normal' ? 7 : difficulty === 'hard' ? 2 : 0.5;

    for (var i = 0; i < moves.length; i++) {
      var mv = moves[i];
      var d = expectedMoveDelta(board, mv, side, ctx);
      candidates.push({ from: mv.from, to: mv.to, score: d + randNoise(noiseAmp), immediate: d });
      box.nodes++;
    }
    // 可见/行营着法优先获得有限前瞻。
    candidates.sort(function (a, b) {
      var va = isVisibleOrCamp(board, a) ? 1 : 0;
      var vb = isVisibleOrCamp(board, b) ? 1 : 0;
      if (va !== vb) return vb - va;
      return b.immediate - a.immediate;
    });

    if (deep && candidates.length) {
      var lookaheadDepth = difficulty === 'master' ? 3 : 2;
      var lookaheadCount = Math.min(candidates.length, difficulty === 'master' ? 26 : 18);
      for (var k = 0; k < lookaheadCount; k++) {
        if ((box.nodes & 15) === 0 && now() >= deadline) break;
        var c = candidates[k];
        if (!isVisibleOrCamp(board, c)) continue;
        var succ = concreteSuccessor(board, c, side);
        if (!succ) continue;
        var reply = negamax(succ, other(side), lookaheadDepth - 1, -INF, INF, deadline, box);
        c.score = c.immediate - DISCOUNT * reply - immediateRisk(board, c, side, ctx) + randNoise(noiseAmp);
        box.nodes++;
      }
    }

    candidates.sort(function (a, b) { return b.score - a.score; });

    // 翻棋模式：未翻开的己方棋子可提议翻开（优先靠近已翻开己方子/敌方子）。
    var flipCandidates = [];
    if (flipMode) {
      for (var f = 0; f < SIZE; f++) {
        var p = view[f];
        if (p && p.side === side && (isFaceDown(p) || isHidden(p))) {
          flipCandidates.push({ flip: f, score: flipScore(view, board, f, side, difficulty) });
        }
      }
    }

    var all = candidates.concat(flipCandidates);
    if (!all.length) {
      return { from: -1, to: -1, score: 0, nodes: box.nodes, elapsedMs: now() - start };
    }
    all.sort(function (a, b) { return b.score - a.score; });

    var chosen;
    if (flipCandidates.length && difficulty === 'easy') {
      // 入门难度在翻棋时更愿意随机翻子。
      var mixed = all.slice(0, Math.min(10, all.length));
      chosen = mixed[Math.floor(Math.random() * mixed.length)];
    } else if (difficulty === 'easy') {
      chosen = chooseByDifficulty(all, 'easy', 10, 40, 0.3);
    } else if (difficulty === 'normal') {
      chosen = chooseByDifficulty(all, 'normal', 5, 9, 0);
    } else {
      chosen = all[0];
    }

    var result = {
      score: Math.round(chosen.score * 100) / 100,
      nodes: box.nodes,
      elapsedMs: Math.round((now() - start) * 100) / 100
    };
    if (chosen.flip != null) {
      result.flip = chosen.flip;
      result.isFlip = true;
    } else {
      result.from = chosen.from;
      result.to = chosen.to;
    }
    return result;
  }

  function setup(side, preset) {
    var R = rules();
    if (!R) throw new Error('JunqiRules is required');
    return R.randomSetup(side, preset);
  }

  root.JunqiAI = { chooseMove: chooseMove, setup: setup };
})(typeof window !== 'undefined' ? window : (typeof self !== 'undefined' ? self : globalThis));
