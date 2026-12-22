/* 把 game/index.html 的核心 7 個 script 區塊（01_indicators ~ 55_game_data）
   載進 Node 執行。那 7 塊完全沒碰 DOM，只需要 5 個瀏覽器 API 墊片。 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export function loadEngine(htmlPath = path.join(HERE, '..', 'game', 'index.html')) {
  const html = readFileSync(htmlPath, 'utf8');
  const blocks = [...html.matchAll(/<script(?![^>]*src)[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1]);
  const core = blocks.slice(0, 7).join('\n;\n');

  // 記憶體版 localStorage：掃描時我們自己用磁碟快取，不需要它持久化
  const store = new Map();
  const localStorage = {
    getItem: k => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => void store.set(k, String(v)),
    removeItem: k => void store.delete(k),
    key: i => [...store.keys()][i] ?? null,
    get length() { return store.size; },
  };

  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    performance, fetch, URL, URLSearchParams, TextDecoder, TextEncoder,
    Float64Array, Int32Array, Uint8Array, Math, Date, JSON, Promise,
    localStorage, sessionStorage: localStorage,
    MessageChannel,                     // Node 18+ 原生有
    navigator: { onLine: true, userAgent: 'node' },
    location: { protocol: 'https:', href: 'https://local/scan' },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  // const/let 的頂層宣告不會掛到 globalThis（只有 function 宣告會），
  // 所以附一段橋接把需要的名字顯式搬出來。
  const NAMES = ['API','CFG','MARKETS','MK','STRATS','NA','TD','MIN_BARS','P','S',
    'G_GRADES','G_MIN_TRADES','G_RTP','G_STALE_DAYS','DEMO_TW','DEMO_US',
    'isNA','nz','mean','retsOf','commission','crossover','crossunder','hlc3','konst',
    'sleep','ymd','anPc','anPu','anNf','FM_TOKEN','withToken','TOKEN_KEY'];
  const bridge = '\n;globalThis.__X = {' +
    NAMES.map(n => `${n}: (typeof ${n} !== 'undefined' ? ${n} : undefined)`).join(',') + '};';

  vm.createContext(sandbox);
  vm.runInContext(core + bridge, sandbox, { filename: 'quantlab-core.js' });
  Object.assign(sandbox, sandbox.__X);     // 攤平到 sandbox 方便取用

  /* 換市場一定要走這裡。頁面裡是 `let MK = MARKETS.TW`，頂層 let/const 不會掛到
     globalThis，所以在外面寫 E.MK = ... 只是改沙箱上的同名屬性，引擎內部那個
     MK 綁定完全沒動——美股第一次掃描就是這樣整批跑成 TW 設定、基準抓 0 根。
     在同一個 context 裡再跑一段程式才改得到真正的綁定。 */
  sandbox.setMarket = key => {
    const out = vm.runInContext(`(() => {
      const m = MARKETS[${JSON.stringify(key)}];
      if (!m) throw new Error('沒有這個市場：' + ${JSON.stringify(key)});
      MK = m;                                  // 和頁面的 gApplyMarket 一致
      Object.assign(CFG, MK.cost);
      CFG.bench = MK.bench;
      return { key: MK.key, bench: CFG.bench, ds: MK.ds };
    })()`, sandbox, { filename: 'set-market.js' });
    Object.assign(sandbox, sandbox.__X, { MK: vm.runInContext('MK', sandbox) });
    return out;
  };
  return sandbox;
}
