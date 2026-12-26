/* Web Worker 包装：在后台线程加载 rules.js 与 ai-core.js，仅基于可见棋盘调用 JunqiAI.chooseMove。 */
importScripts('rules.js','ai-core.js');

self.onmessage = function (e) {
  var msg = e.data || {};
  if (msg.type !== 'think') return;
  var requestId = msg.requestId;
  try {
    if (!self.JunqiAI || !self.JunqiRules) throw new Error('AI modules not loaded');
    var view = msg.view;
    if (!Array.isArray(view) || view.length !== self.JunqiRules.SIZE) {
      throw new Error('Invalid visible board');
    }
    var move = self.JunqiAI.chooseMove(view, msg.side, msg.opts || {});
    self.postMessage({ type: 'result', requestId: requestId, move: move });
  } catch (err) {
    self.postMessage({
      type: 'error',
      requestId: requestId,
      message: err && err.message ? err.message : String(err)
    });
  }
};
