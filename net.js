// 檢查更新：讀 version.json（不用快取），版本和遊戲內建的不同就由遊戲顯示「有新版本」
// 按更新時記下新版本號，重新載入後 index.pck / index.wasm 會帶 ?v= 避開舊快取
(function () {
  const bust = sessionStorage.getItem("abBust");
  if (bust) {
    const of = window.fetch.bind(window);
    window.fetch = function (u, o) {
      if (typeof u === "string" && /index\.(pck|wasm)$/.test(u)) u += "?v=" + bust;
      return of(u, o);
    };
  }
  window.ABVer = {
    latest: "",
    check() {
      fetch("version.json?t=" + Date.now(), { cache: "no-store" })
        .then((r) => r.json()).then((j) => { if (j && j.v) window.ABVer.latest = String(j.v); }).catch(() => {});
    },
    update() {
      const v = window.ABVer.latest || String(Date.now());
      sessionStorage.setItem("abBust", v);
      location.replace(location.pathname + "?v=" + v);
    },
    // 遊戲自動更新：同一版只試一次（不會一直重新整理）；先確定連得上網站，免得斷線時變成空白頁。回傳有沒有開始
    autoOk() { return !!window.ABVer.latest && sessionStorage.getItem("abAuto") !== window.ABVer.latest; },
    auto() {
      const v = window.ABVer.latest;
      if (!window.ABVer.autoOk()) return false;
      fetch("version.json?t=" + Date.now(), { cache: "no-store" }).then((r) => r.json()).then((j) => {
        if (!j || !j.v) return;
        window.ABVer.latest = String(j.v);
        sessionStorage.setItem("abAuto", v);
        window.ABVer.update();
      }).catch(() => {});
      return true;
    },
  };
  window.ABVer.check();
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") window.ABVer.check(); });
  setInterval(() => window.ABVer.check(), 5 * 60 * 1000);
})();

// 防多開：同一個瀏覽器只能有一個分頁在玩。用瀏覽器的鎖（Web Locks），分頁關掉或當掉時瀏覽器會自己放開。
// 網頁先 ABOne.wait() 拿到鎖才開始載入遊戲；拿不到就蓋一層「已經在別的分頁開著」，可以按「改在這裡玩」搶過來，
// 被搶的分頁會重新整理（重整後拿不到鎖，就變成蓋住的那頁）。不支援的舊瀏覽器不擋。
// 網頁這邊自己的字（遊戲還沒開、輸入框）：照遊戲選的語言；還沒選過就看瀏覽器的語言
window.ABL = function (zh, en, ja) {
  let k = "";
  try { k = localStorage.getItem("abLang") || ""; } catch (e) {}
  if (!k) k = /[?&]bot=1/.test(location.search) || /^zh/i.test(navigator.language || "zh") ? "zh" : (/^ja/i.test(navigator.language) ? "ja" : "en");
  return k === "en" ? en : (k === "ja" ? ja : zh);
};

window.ABOne = (function () {
  const NAME = "ab_reflux_game";
  let box = null;
  function hold(steal) {
    return new Promise((ok) => {
      navigator.locks.request(NAME, steal ? { steal: true } : { ifAvailable: true }, (lock) => {
        if (!lock) { ok(false); return; }
        ok(true);
        return new Promise(() => {}); // 一直拿著，直到分頁關掉
      }).catch(() => { location.reload(); }); // 被別的分頁搶走了
    });
  }
  function show(onTake) {
    const go = () => {
      box = document.createElement("div");
      box.id = "ab-one";
      box.style.cssText = "position:fixed;inset:0;z-index:99;background:#121b30;color:#ffdf96;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:16px;font:600 20px system-ui;text-align:center;padding:20px";
      box.innerHTML = '<div>' + ABL("遊戲已經在別的分頁開著了", "The game is already open in another tab", "ゲームは別のタブで開いています") + '</div><div style="font-size:14px;color:#c8d0e0;font-weight:400">' + ABL("同一個瀏覽器一次只能開一個遊戲分頁", "Only one game tab at a time in this browser", "このブラウザで開けるゲームのタブは1つだけです") + '</div>' +
        '<button style="font:600 18px system-ui;padding:10px 28px;border-radius:10px;border:2px solid #ffdf96;background:#24365c;color:#ffdf96">' + ABL("改在這裡玩", "Play here", "ここで遊ぶ") + '</button>';
      box.querySelector("button").onclick = onTake;
      document.body.appendChild(box);
    };
    if (document.body) go(); else document.addEventListener("DOMContentLoaded", go);
  }
  function wait() {
    if (!navigator.locks || !navigator.locks.request) return Promise.resolve();
    return hold(false).then((got) => {
      if (got) return;
      return new Promise((start) => {
        show(() => {
          hold(true).then(() => { if (box) box.remove(); box = null; start(); });
        });
      });
    });
  }
  return { wait };
})();

// 動物彈幕 連線橋接（Godot 透過 JavaScriptBridge 呼叫 window.ABNet）
// local：BroadcastChannel，同一個瀏覽器的分頁互連（測試用）
// online：Firebase Realtime Database（狀態用 set 覆蓋，事件用 push）
const abNetMake = function () {
  let q = [];
  let me = null, room = null, mode = null, bc = null, fb = null, st = "idle";
  // 公共野外（房號 PF＝一般、PH＝月夜廢墟）：房間一直開著，只收加入之後的訊息；自己送的訊息 20 秒後刪掉，房間才不會越塞越多
  let mine_ev = [], clean_t = null;
  const isPub = () => typeof room === "string" && /^P[FH]\d\d$/.test(room);
  // 公共野外一起進洞開的臨時房間（C 開頭；好友房是 4 個數字）：用完就丟
  const isTmp = () => typeof room === "string" && /^C[A-Z0-9]{3}$/.test(room);
  // 肉球村（VG01）：一直開著的房間，所有人都在同一間。full＝我最後送出的整份、seen＝每個人最後的時間、gen＝第幾次連線
  const isVil = () => typeof room === "string" && /^VG\d\d$/.test(room);
  let full = null, seen = {}, gen = 0;
  let offset = 0; // 本機時鐘和伺服器的差（Firebase 提供），用來算訊息有多舊
  const now = () => Date.now() + offset;
  // 每則事件帶 ts（送出時間），收到時算 age（毫秒），讓遊戲丟掉太舊的放招訊息
  const withAge = (v) => { if (v && typeof v === "object") v.age = Math.max(0, now() - (v.ts || now())); return v; };
  const FB_VER = "13.4.0";

  function start(m, r, id, cfgJson, host) {
    leave();
    mode = m; room = r; me = id; q = []; full = null; seen = {};
    if (m === "local") {
      bc = new BroadcastChannel("abnet_" + r);
      bc.onmessage = (e) => { q.push(e.data); };
      st = "ok";
    } else if (m === "online") {
      st = "connecting";
      let cfg = {};
      try { cfg = JSON.parse(cfgJson || "{}"); } catch (e) {}
      startFirebase(cfg, host).catch((e) => { st = "error:" + (e && e.message ? e.message : e); });
    }
  }

  async function startFirebase(cfg, host) {
    if (!cfg.apiKey || !cfg.databaseURL) { st = "error:還沒設定 Firebase"; return; }
    const vil = isVil(), my = gen;
    const base = "https://www.gstatic.com/firebasejs/" + FB_VER + "/";
    const appM = await import(base + "firebase-app.js");
    const authM = await import(base + "firebase-auth.js");
    const db = await import(base + "firebase-database.js");
    const app = appM.getApps().find((a) => a.name === "abnet") || appM.initializeApp(cfg, "abnet");
    try { await authM.signInAnonymously(authM.getAuth(app)); } catch (e) { console.warn("匿名登入失敗", e); }
    if (vil && my !== gen) return;   // 還沒連好就離開村莊了
    const d = db.getDatabase(app);
    db.onValue(db.ref(d, ".info/serverTimeOffset"), (s) => { offset = s.val() || 0; });
    const path = "rooms/" + room;
    if (host) { await db.remove(db.ref(d, path)); }
    const sref = db.ref(d, path + "/s");
    const eref = db.ref(d, path + "/e");
    const mine = db.ref(d, path + "/s/" + me);
    // 公共野外：push() 不帶值只會產生一個「現在」的編號，不會寫入；從這個編號之後開始收
    const eq = isPub() ? db.query(eref, db.orderByKey(), db.startAt(db.push(eref).key)) : eref;
    db.onDisconnect(mine).remove();
    const unsub = [];
    const got = (s) => { const v = s.val(); if (isVil() && v) seen[s.key] = v._t || 0; q.push({ k: "s", id: s.key, data: v }); };
    unsub.push(db.onChildAdded(sref, got));
    unsub.push(db.onChildChanged(sref, got));
    unsub.push(db.onChildRemoved(sref, (s) => { delete seen[s.key]; q.push({ k: "s", id: s.key, data: null }); }));
    unsub.push(db.onChildAdded(eq, (s) => {
      const v = s.val();
      if (v && v.from !== me) q.push({ k: "e", data: v });
    }));
    fb = { db, d, mine, eref, unsub, room: db.ref(d, path), sref };
    if (isPub() || isTmp()) {
      clean_t = setInterval(() => {
        const old = now() - 20000;
        while (mine_ev.length && mine_ev[0].t < old) {
          const r = mine_ev.shift().r;
          try { db.remove(r); } catch (e) {}
        }
      }, 5000);
    }
    if (isVil()) {
      // 斷線再連回來：伺服器已經把我刪掉了，補送整份，並重新登記「斷線就刪掉我」
      unsub.push(db.onValue(db.ref(d, ".info/connected"), (s) => {
        if (!s.val() || !full) return;
        db.onDisconnect(mine).remove();
        full._t = now(); db.set(mine, full);
      }));
      // 村莊一直都在：10 分鐘沒消息的（手機直接關掉留下來的）順手清掉
      clean_t = setInterval(() => {
        for (const id of Object.keys(seen)) if (id !== me && seen[id] < now() - 600000) { delete seen[id]; try { db.remove(db.ref(d, path + "/s/" + id)); } catch (e) {} }
      }, 30000);
    }
    st = "ok";
  }

  function setState(json) {
    let v; try { v = JSON.parse(json); } catch (e) { return; }
    v._t = now(); // 送出時間：太久沒更新的人（手機切到背景、斷線）可以當作不在
    full = v;
    if (bc) bc.postMessage({ k: "s", id: me, data: v });
    else if (fb) fb.db.set(fb.mine, v);
  }

  // 只送有變的（村莊走路：位置），其他的雲端留著
  function moveState(json) {
    let v; try { v = JSON.parse(json); } catch (e) { return; }
    if (!full) return;
    v._t = now();
    Object.assign(full, v);
    if (bc) bc.postMessage({ k: "s", id: me, data: full });
    else if (fb) fb.db.update(fb.mine, v);
  }

  function push(json) {
    let v; try { v = JSON.parse(json); } catch (e) { return; }
    v.ts = now();
    if (bc) bc.postMessage({ k: "e", data: v });
    else if (fb) {
      const r = fb.db.push(fb.eref, v);
      if (isPub() || isTmp()) mine_ev.push({ t: v.ts, r: r });
    }
  }

  function poll() {
    if (!q.length) return "";
    for (const m of q) if (m && m.k === "e") withAge(m.data); // 遊戲讀取時才算訊息多舊
    const s = JSON.stringify(q);
    q = [];
    return s;
  }

  // 公共野外：跑怪的人定時清掉超過 ms 的舊事件（有人直接關網頁時，他最後 20 秒的事件刪不到）
  // 事件編號前 8 碼是送出時間，所以「比某個時間點的編號小」就是比那時候早
  const PC = "-0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz";
  function keyAt(ms) { let s = ""; for (let i = 0; i < 8; i++) { s = PC.charAt(ms % 64) + s; ms = Math.floor(ms / 64); } return s; }
  async function prune(ms) {
    if (!fb || !(isPub() || isTmp())) return 0;
    try {
      const d = fb.db;
      const snap = await d.get(d.query(fb.eref, d.orderByKey(), d.endAt(keyAt(Math.floor(now() - (ms || 60000)))), d.limitToFirst(200)));
      const up = {}; let n = 0;
      snap.forEach((c) => { up[c.key] = null; n++; });
      if (n) await d.update(fb.eref, up);
      return n;
    } catch (e) { return 0; }
  }

  // 公共野外：刪掉沒人在的臨時房間（大家都直接關網頁，leave() 沒跑到時會留下來）
  // 條件：房號 C+3 碼、不是自己這間、沒有任何人的狀態、最新的事件超過 2 分鐘（或沒有事件）
  async function sweepTmp() {
    if (!fb || !isPub()) return 0;
    try {
      const d = fb.db, rooms = d.ref(fb.d, "rooms");
      const snap = await d.get(d.query(rooms, d.orderByKey(), d.startAt("C"), d.endAt("C~"), d.limitToFirst(20)));
      const old = keyAt(Math.floor(now() - 120000));
      const up = {}; let n = 0;
      snap.forEach((c) => {
        if (!/^C[A-Z0-9]{3}$/.test(c.key) || c.key === room) return;
        const v = c.val() || {};
        if (v.s && Object.keys(v.s).length) return;
        const ks = Object.keys(v.e || {}).sort();
        if (ks.length && ks[ks.length - 1] >= old) return;
        up[c.key] = null; n++;
      });
      if (n) await d.update(rooms, up);
      return n;
    } catch (e) { return 0; }
  }

  function leave() {
    gen++;
    if (clean_t) { clearInterval(clean_t); clean_t = null; }
    if (fb && mine_ev.length) { for (const m of mine_ev) { try { fb.db.remove(m.r); } catch (e) {} } }
    mine_ev = [];
    if (bc) { try { bc.postMessage({ k: "s", id: me, data: null }); } catch (e) {} bc.close(); bc = null; }
    if (fb) {
      try { fb.unsub.forEach((u) => u()); } catch (e) {}
      try { fb.db.remove(fb.mine); } catch (e) {}
      if (isTmp()) {
        // 臨時房間：最後一個走的人把整個房間刪掉
        const f = fb;
        f.db.get(f.sref).then((s) => {
          const v = s.val() || {}; delete v[me];
          if (!Object.keys(v).length) f.db.remove(f.room);
        }).catch(() => {});
      }
      fb = null;
    }
    st = "idle";
  }

  function status() { return st; }

  window.addEventListener("pagehide", () => {
    if (bc) { try { bc.postMessage({ k: "s", id: me, data: null }); } catch (e) {} }
  });

  return { start, setState, moveState, push, poll, leave, status, now, prune, sweepTmp };
};
window.ABNet = abNetMake();
// 連點程式、腳本的證據（scripts/fair.gd 每場開始、結束拿一次）：只算按的間隔、位置有沒有變、有沒有移動，**不記按了哪個鍵、打了什麼字**
// n 按幾下、sm 跟上一下同一點、k 按鍵幾下、rg 最長連續幾下間隔都一樣、rm 那時候平均隔幾毫秒、un 網頁腳本送的假點擊、mv 手指或滑鼠移動、mk 方向鍵
window.ABTap = (function () {
  const zero = () => ({ n: 0, sm: 0, k: 0, rg: 0, rm: 0, un: 0, mv: 0, mk: 0 });
  const MOVE = { KeyW: 1, KeyA: 1, KeyS: 1, KeyD: 1, ArrowUp: 1, ArrowDown: 1, ArrowLeft: 1, ArrowRight: 1 };
  let s = zero(), px = -99, py = -99, mx = -99, my = -99, mt = 0;
  const qp = { w: "", n: 0, t: 0, m: 0 }, qk = { w: "", n: 0, t: 0, m: 0 };
  // 同一個地方（或同一個鍵）連著按：每次間隔跟平均差不到 15 毫秒（或 3%）才算「一樣」
  function beat(q, w, t) {
    const d = t - q.t;
    if (w === q.w && q.n > 0 && Math.abs(d - q.m) <= Math.max(15, q.m * 0.03)) { q.n++; q.m += (d - q.m) / q.n; }
    else if (w === q.w) { q.n = 1; q.m = d; }
    else { q.n = 0; q.m = 0; }
    q.w = w; q.t = t;
    if (q.n > s.rg) { s.rg = q.n; s.rm = Math.round(q.m); }
  }
  const typing = (e) => !!(e.target && /^(INPUT|TEXTAREA)$/.test(e.target.tagName || ""));
  const on = (k, f) => window.addEventListener(k, (e) => { try { if (!typing(e)) f(e); } catch (x) {} }, { capture: true, passive: true });
  on("pointerdown", (e) => {
    s.n++;
    if (!e.isTrusted) s.un++;
    const same = Math.abs(e.clientX - px) < 1 && Math.abs(e.clientY - py) < 1;
    if (same) s.sm++;
    px = e.clientX; py = e.clientY; mx = px; my = py;
    beat(qp, same ? qp.w : px + "," + py, e.timeStamp);
  });
  const move = (x, y, t) => {
    if (t - mt < 100 || Math.abs(x - mx) + Math.abs(y - my) < 4) return;
    mt = t; mx = x; my = y; s.mv++;
  };
  on("pointermove", (e) => move(e.clientX, e.clientY, e.timeStamp));
  on("touchmove", (e) => { const c = e.changedTouches[0]; if (c) move(c.clientX, c.clientY, e.timeStamp); });   // 有的手機滑動時不送 pointermove
  on("keydown", (e) => {
    if (e.repeat) return;
    s.k++;
    if (!e.isTrusted) s.un++;
    if (MOVE[e.code]) s.mk++;
    beat(qk, e.code, e.timeStamp);
  });
  return { take() { const r = JSON.stringify(s); s = zero(); return r; } };
})();
window.ABNetV = abNetMake();   // 肉球村：在家招待朋友、逛市集都不會搶到同一條
window.ABNetM = abNetMake();   // 市集專用的第二條連線：在家裡招待朋友時也能逛市集

// 雲端存檔：saves/{存檔碼} = {rev: 第幾版, at: 時間, d: 存檔 JSON 字串}
// 遊戲呼叫 load／save 後，用 poll() 拿結果（JSON 字串，沒有就空字串）
window.ABCloud = (function () {
  const FB_VER = "13.4.0";
  let fbp = null, out = [], off = 0, wat = {};
  function fb(cfgJson) {
    if (fbp) return fbp;
    fbp = (async () => {
      const cfg = JSON.parse(cfgJson || "{}");
      if (!cfg.apiKey || !cfg.databaseURL) throw new Error("還沒設定 Firebase");
      const base = "https://www.gstatic.com/firebasejs/" + FB_VER + "/";
      const appM = await import(base + "firebase-app.js");
      const authM = await import(base + "firebase-auth.js");
      const db = await import(base + "firebase-database.js");
      const app = appM.getApps().find((a) => a.name === "abnet") || appM.initializeApp(cfg, "abnet");
      const auth = authM.getAuth(app);
      if (!auth.currentUser) await authM.signInAnonymously(auth);
      const d = db.getDatabase(app);
      try { db.onValue(db.ref(d, ".info/serverTimeOffset"), (x) => { off = x.val() || 0; }); } catch (e) {}
      return { db, d };
    })();
    fbp.catch(() => { fbp = null; });
    return fbp;
  }
  // 讀：結果 {k:"load", tag, ok, rev, by, at, d}（雲端沒有這個存檔碼 → ok:true, rev:-1）。by＝哪一台存的（舊版存的沒有）
  function load(cfgJson, code, tag) {
    fb(cfgJson).then(async (f) => {
      const snap = await f.db.get(f.db.ref(f.d, "saves/" + code));
      const v = snap.val();
      out.push({ k: "load", tag, ok: true, rev: v ? v.rev : -1, by: v && v.by || "", at: v && v.at || 0, d: v ? v.d : "" });
    }).catch((e) => out.push({ k: "load", tag, ok: false, err: String(e && e.message || e) }));
  }
  // 只看雲端是第幾版、哪一台存的（不下載整份）
  async function head(f, code) {
    const g = (k) => f.db.get(f.db.ref(f.d, "saves/" + code + "/" + k));
    const [r, b] = await Promise.all([g("rev"), g("by")]);
    return { rev: r.val() == null ? -1 : r.val(), by: b.val() || "" };
  }
  function peek(cfgJson, code) {
    fb(cfgJson).then(async (f) => out.push({ k: "peek", ok: true, code, ...(await head(f, code)) }))
      .catch((e) => out.push({ k: "peek", ok: false, code, err: String(e && e.message || e) }));
  }
  // 存：base＝這台知道的雲端版本、dev＝這台的編號。雲端比 base 新、又不是這台存的 → 別台玩過了，不蓋掉，回傳 clash
  // 一次只存一份，照順序
  let saving = Promise.resolve();
  function save(cfgJson, code, rev, data, base, dev) {
    saving = saving.then(() => fb(cfgJson)).then(async (f) => {
      const h = await head(f, code);
      if (h.rev > base && h.by !== dev) { out.push({ k: "save", ok: false, clash: true, code, rev }); return; }
      await f.db.set(f.db.ref(f.d, "saves/" + code), { rev: rev, at: Date.now(), by: dev, d: data });
      out.push({ k: "save", ok: true, code, rev });
    }).catch((e) => out.push({ k: "save", ok: false, code, rev, err: String(e && e.message || e) }));
  }
  // 剛切回遊戲（手機從別的 app 回來）：回傳 true 一次
  let back = false;
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") back = true; });
  function cameBack() { const b = back; back = false; return b; }
  // 好友碼：owners/{好友碼} = {s: 存檔碼, uid}（不能讀，用來證明是本人）；profiles/{好友碼} = 公開資料
  // 先認領好友碼（第一次、或換手機後用同一組存檔碼），再寫公開資料。結果 {k:"claim", ok, fc}
  function claim(cfgJson, fc, secret, profileJson) {
    fb(cfgJson).then(async (f) => {
      const { getAuth } = await import("https://www.gstatic.com/firebasejs/" + FB_VER + "/firebase-auth.js");
      const uid = getAuth(f.d.app).currentUser.uid;
      await f.db.set(f.db.ref(f.d, "owners/" + fc), { s: secret, uid: uid });
      const p = JSON.parse(profileJson);
      p.at = f.db.serverTimestamp();
      await f.db.set(f.db.ref(f.d, "profiles/" + fc), p);
      out.push({ k: "claim", ok: true, fc });
    }).catch((e) => out.push({ k: "claim", ok: false, fc, err: String(e && e.message || e) }));
  }
  // 讀好幾個好友的公開資料。結果 {k:"profiles", tag, ok, data:{好友碼: 資料或 null}, now: 伺服器時間}
  function profiles(cfgJson, fcsJson, tag) {
    fb(cfgJson).then(async (f) => {
      const fcs = JSON.parse(fcsJson);
      const data = {};
      await Promise.all(fcs.map(async (fc) => {
        const snap = await f.db.get(f.db.ref(f.d, "profiles/" + fc));
        data[fc] = snap.val();
      }));
      out.push({ k: "profiles", tag, ok: true, data, now: Date.now() });
    }).catch((e) => out.push({ k: "profiles", tag, ok: false, err: String(e && e.message || e) }));
  }
  // 通用：讀／寫／刪一個路徑。結果 {k:"db", tag, ok, v, now, err}
  // 寫入的 JSON 裡 {".sv":"timestamp"} 會變成伺服器時間
  function dbDo(cfgJson, op, path, valJson, tag) {
    fb(cfgJson).then(async (f) => {
      const r = f.db.ref(f.d, path);
      let v = null;
      if (op === "get") v = (await f.db.get(r)).val();
      else if (op === "set") await f.db.set(r, JSON.parse(valJson));
      else if (op === "del") await f.db.remove(r);
      out.push({ k: "db", tag, ok: true, v, now: Date.now() });
    }).catch((e) => out.push({ k: "db", tag, ok: false, now: Date.now(), err: String(e && e.message || e) }));
  }
  // 一次寫好幾個路徑，少一個不准就全部不寫（市集買東西：標記賣掉＋付款單）
  function multi(cfgJson, mapJson, tag) {
    fb(cfgJson).then(async (f) => {
      await f.db.update(f.db.ref(f.d), JSON.parse(mapJson));
      out.push({ k: "db", tag, ok: true, v: null, now: Date.now() });
    }).catch((e) => out.push({ k: "db", tag, ok: false, now: Date.now(), err: String(e && e.message || e) }));
  }
  // 一直盯著一個路徑，有變就把整份交給遊戲（網路上只傳有變的部分）；同一批只留最新一份
  function watch(cfgJson, path, tag) {
    unwatch(tag);
    const w = wat[tag] = { stop: null };
    fb(cfgJson).then((f) => {
      if (wat[tag] !== w) return;
      w.stop = f.db.onValue(f.db.ref(f.d, path), (x) => {
        out = out.filter((o) => o.tag !== tag);
        out.push({ k: "db", tag, ok: true, v: x.val(), now: Date.now() });
      }, (e) => out.push({ k: "db", tag, ok: false, now: Date.now(), err: String(e && e.message || e) }));
    }).catch((e) => out.push({ k: "db", tag, ok: false, now: Date.now(), err: String(e && e.message || e) }));
  }
  function unwatch(tag) { const w = wat[tag]; delete wat[tag]; if (w && w.stop) try { w.stop(); } catch (e) {} }
  function srvNow() { return Date.now() + off; }
  // 兌換碼：網站上的 codes.json 只存碼的 SHA-256（看檔案猜不出碼）。找到就把那一筆和現在時間交給遊戲，領過沒有由遊戲判斷
  function codeCheck(input, tag) {
    const s = String(input).normalize("NFKC").replace(/\s+/g, "").toUpperCase();
    (async () => {
      const r = await fetch("codes.json?x=" + Date.now(), { cache: "no-store" });
      if (!r.ok) throw new Error("codes " + r.status);
      const now = Date.parse(r.headers.get("date") || "") || Date.now();
      const j = await r.json(), list = (j.list || []).concat(j.list2 || []);   // list2＝送新東西的碼：舊版網頁不認得獎勵，看不到才不會領到空的
      const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("ab-code|" + s));
      const h = Array.from(new Uint8Array(d)).map((x) => x.toString(16).padStart(2, "0")).join("");
      const e = list.find((x) => (x.h || []).includes(h));
      out.push({ k: "db", tag, ok: true, v: e ? { id: e.id, t: e.t, till: e.till, g: e.g, now } : null, now: Date.now() });
    })().catch((e) => out.push({ k: "db", tag, ok: false, now: Date.now(), err: String(e && e.message || e) }));
  }
  // 建議箱：sugg/{uid}/{編號} = {t: 內容, fc, n, v: 版本, at: 時間}，同時寫 suggt/{uid} = 時間（規則用它擋 1 分鐘內再送）
  // 玩家不能讀建議箱；作者用 firebase CLI 讀
  function suggest(cfgJson, text, fc, name, ver, tag) {
    fb(cfgJson).then(async (f) => {
      const { getAuth } = await import("https://www.gstatic.com/firebasejs/" + FB_VER + "/firebase-auth.js");
      const uid = getAuth(f.d.app).currentUser.uid;
      const key = f.db.push(f.db.ref(f.d, "sugg/" + uid)).key;
      const ts = f.db.serverTimestamp();
      const up = {};
      up["sugg/" + uid + "/" + key] = { t: String(text).slice(0, 300), fc: String(fc).slice(0, 12), n: String(name).slice(0, 24), v: String(ver).slice(0, 20), at: ts };
      up["suggt/" + uid] = ts;
      await f.db.update(f.db.ref(f.d), up);
      out.push({ k: "db", tag, ok: true, v: null, now: Date.now() });
    }).catch((e) => out.push({ k: "db", tag, ok: false, now: Date.now(), err: String(e && e.message || e) }));
  }
  // 刪除帳號：雲端存檔、公開資料、信箱、邀請、排行榜、市場…一次全刪（少一個不准就全部不動），再刪好友碼登記和匿名帳號
  // paths：遊戲算好的路徑（排行榜、市場…）；信箱這類要先讀才知道有哪些
  function wipe(cfgJson, code, fc, pathsJson, tag) {
    fb(cfgJson).then(async (f) => {
      const d = f.db, up = {};
      for (const p of JSON.parse(pathsJson)) up[p] = null;
      if (fc) for (const box of ["mail", "inv", "tinv", "spay"]) {
        const v = (await d.get(d.ref(f.d, box + "/" + fc))).val();
        for (const k of Object.keys(v || {})) up[box + "/" + fc + "/" + k] = null;
      }
      if (fc) for (const box of ["pm", "pmr", "pmb"]) try {   // 私訊：讀不到就當作沒有
        for (const k of Object.keys((await d.get(d.ref(f.d, box + "/" + fc))).val() || {})) up[box + "/" + fc + "/" + k] = null;
      } catch (e) {}
      up["saves/" + code] = null;
      await d.update(d.ref(f.d), up);
      let own = true;
      if (fc) try { await d.remove(d.ref(f.d, "owners/" + fc)); } catch (e) { own = false; }
      try {
        const authM = await import("https://www.gstatic.com/firebasejs/" + FB_VER + "/firebase-auth.js");
        await authM.deleteUser(authM.getAuth(f.d.app).currentUser);
      } catch (e) {}
      out.push({ k: "db", tag, ok: true, v: own, now: Date.now() });
    }).catch((e) => out.push({ k: "db", tag, ok: false, now: Date.now(), err: String(e && e.message || e) }));
  }
  // 聊天（全服一個頻道）：chat/{編號} = {t: 內容, n: 名字, fc, u: uid, at}，只收最近 50 則。
  // chatt/{uid} 擋 3 秒一則；超過 1 小時的舊訊息誰都可以刪（每次開遊戲順手清一點）
  let chatQ = [], chatOn = false;
  const CPC = "-0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz";
  function ckey(ms) { let s = ""; for (let i = 0; i < 8; i++) { s = CPC.charAt(ms % 64) + s; ms = Math.floor(ms / 64); } return s; }
  function chatStart(cfgJson) {
    if (chatOn) return;
    chatOn = true;
    fb(cfgJson).then(async (f) => {
      const d = f.db, r = d.ref(f.d, "chat");
      const q = d.query(r, d.orderByKey(), d.limitToLast(50));
      d.onChildAdded(q, (s) => { const v = s.val(); if (v && typeof v.t === "string") chatQ.push({ id: s.key, t: v.t, n: String(v.n || ""), fc: String(v.fc || ""), u: String(v.u || ""), at: Number(v.at) || 0 }); });
      d.onChildRemoved(q, (s) => chatQ.push({ id: s.key, del: true }));
      try {
        const old = await d.get(d.query(r, d.orderByKey(), d.endAt(ckey(Date.now() - 3700000)), d.limitToFirst(50)));
        const up = {}; let n = 0;
        old.forEach((c) => { up[c.key] = null; n++; });
        if (n) await d.update(r, up);
      } catch (e) {}
    }).catch(() => { chatOn = false; });
  }
  // ch：頻道（"chat"＝全服，"mchat"＝交易市場），兩個共用 chatt 的 3 秒限制
  function chatSend(cfgJson, text, fc, name, tag, ch) {
    ch = ch === "mchat" ? "mchat" : "chat";
    fb(cfgJson).then(async (f) => {
      const { getAuth } = await import("https://www.gstatic.com/firebasejs/" + FB_VER + "/firebase-auth.js");
      const uid = getAuth(f.d.app).currentUser.uid;
      const key = f.db.push(f.db.ref(f.d, ch)).key;
      const ts = f.db.serverTimestamp();
      const up = {};
      up[ch + "/" + key] = { t: String(text).slice(0, 60), n: String(name).slice(0, 24), fc: String(fc).slice(0, 12), u: uid, at: ts };
      up["chatt/" + uid] = ts;
      await f.db.update(f.db.ref(f.d), up);
      out.push({ k: "db", tag, ok: true, v: null, now: Date.now() });
    }).catch((e) => out.push({ k: "db", tag, ok: false, now: Date.now(), err: String(e && e.message || e) }));
  }
  // 交易市場：讀最後 n 筆（照編號排）；clean＝順便刪掉超過 1 小時的舊市場聊天
  function dbLast(cfgJson, path, n, tag, clean) {
    fb(cfgJson).then(async (f) => {
      const d = f.db, r = d.ref(f.d, path);
      const v = (await d.get(d.query(r, d.orderByKey(), d.limitToLast(n)))).val();
      out.push({ k: "db", tag, ok: true, v, now: Date.now() });
      if (clean) {
        try {
          const old = await d.get(d.query(r, d.orderByKey(), d.endAt(ckey(Date.now() - 3700000)), d.limitToFirst(50)));
          const up = {}; let k = 0;
          old.forEach((c) => { up[c.key] = null; k++; });
          if (k) await d.update(r, up);
        } catch (e) {}
      }
    }).catch((e) => out.push({ k: "db", tag, ok: false, now: Date.now(), err: String(e && e.message || e) }));
  }
  function chatPoll() {
    if (!chatQ.length) return "";
    const s = JSON.stringify(chatQ);
    chatQ = [];
    return s;
  }
  // 複製文字到剪貼簿；都不行就跳出輸入框讓玩家自己長按複製。回傳 true＝應該有複製到
  function copy(text) {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.cssText = "position:fixed;left:0;top:0;opacity:0;font-size:16px";
      document.body.appendChild(ta);
      ta.select();
      ta.setSelectionRange(0, text.length);
      const ok = document.execCommand("copy");
      ta.remove();
      if (ok) return true;
    } catch (e) {}
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).catch(() => window.prompt(ABL("長按下面的字複製", "Hold the text below to copy it", "下の文字を長押しでコピー"), text));
      return true;
    }
    window.prompt(ABL("長按下面的字複製", "Hold the text below to copy it", "下の文字を長押しでコピー"), text);
    return false;
  }
  function poll() {
    if (!out.length) return "";
    const s = JSON.stringify(out);
    out = [];
    return s;
  }
  // def：輸入框預設文字；按取消也回傳 def（＝不改）
  function ask(msg, def) {
    def = def == null ? "" : String(def);
    const r = window.prompt(msg, def);
    return r == null ? def : String(r);
  }
  // ── 下方打字框（像手機聊天 App，在畫面最下面，鍵盤跳出來會跟著往上）──
  // askBar 打開；askPoll 拿結果：""＝還在打，"1"+文字＝送出，"0"＝取消
  // iPhone 要「手指點下去的那一刻」叫出輸入框才會跳鍵盤，所以遊戲先用 armBar 登記「說話」按鈕的位置，
  // 手指在那個位置放開時，這裡直接打開打字框（不用等遊戲下一格才處理）。
  let bar = null, barRes = "", barOpen = false, zones = {};
  function barPlace() {
    if (!bar || !barOpen) return;
    const vv = window.visualViewport;
    const h = vv ? vv.height : window.innerHeight, top = vv ? vv.offsetTop : 0;
    // 安卓全螢幕：鍵盤會直接蓋住下半部（不一定會通知網頁），打字框改放最上面才看得到
    bar.style.top = (window.ABFull && ABFull.full() ? Math.max(0, top) : Math.max(0, top + h - bar.offsetHeight)) + "px";
  }
  function barClose(r) {
    if (!barOpen) return;
    barOpen = false;
    barRes = r;
    bar.style.display = "none";
    try { bar.querySelector("input").blur(); } catch (e) {}
    const cv = document.querySelector("canvas");
    if (cv) try { cv.focus(); } catch (e) {}
  }
  function barMake() {
    if (bar) return;
    bar = document.createElement("div");
    bar.style.cssText = "position:fixed;left:0;right:0;top:0;z-index:999;display:none;gap:6px;padding:6px 8px;"
      + "background:rgba(16,23,43,0.97);border-top:2px solid #f2e3c6;box-sizing:border-box;align-items:center";
    bar.innerHTML = '<input type="text" enterkeyhint="send" autocomplete="off" '
      + 'style="flex:1;min-width:0;font-size:16px;padding:8px 10px;border-radius:6px;border:1px solid #8a7a8a;background:#fff;color:#222">'
      + '<button data-k="s" style="font-size:16px;padding:8px 14px;border-radius:6px;border:0;background:#ffb02e;color:#222"></button>'
      + '<button data-k="c" style="font-size:16px;padding:8px 12px;border-radius:6px;border:0;background:#555;color:#fff"></button>';
    document.body.appendChild(bar);
    const inp = bar.querySelector("input");
    ["keydown", "keyup", "keypress"].forEach((t) => inp.addEventListener(t, (e) => {
      e.stopPropagation();   // 打字時不要讓遊戲收到按鍵（不然 WASD 會走路）
      if (t !== "keydown") return;
      if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); barClose("1" + inp.value); }
      else if (e.key === "Escape") barClose("0");
    }));
    ["pointerdown", "pointerup", "touchstart", "touchend", "mousedown", "mouseup"].forEach((t) =>
      bar.addEventListener(t, (e) => e.stopPropagation()));
    bar.querySelector('[data-k="s"]').addEventListener("click", () => barClose("1" + inp.value));
    bar.querySelector('[data-k="c"]').addEventListener("click", () => barClose("0"));
    if (window.visualViewport) {
      window.visualViewport.addEventListener("resize", barPlace);
      window.visualViewport.addEventListener("scroll", barPlace);
    }
    window.addEventListener("resize", barPlace);
    // 點到登記過的「說話」按鈕 → 立刻打開（在手指放開的事件裡，iPhone 才會跳鍵盤）
    const hit = (x, y) => {
      if (barOpen) return;
      const cv = document.querySelector("canvas");
      if (!cv) return;
      const rc = cv.getBoundingClientRect();
      for (const k in zones) {
        const z = zones[k];
        const sc = rc.width / z.vw;
        const zx = rc.left + z.x * sc, zy = rc.top + z.y * sc;
        if (x >= zx && x <= zx + z.w * sc && y >= zy && y <= zy + z.h * sc) { askBar(z.ph, z.max); return; }
      }
    };
    window.addEventListener("touchend", (e) => { const t = e.changedTouches && e.changedTouches[0]; if (t) hit(t.clientX, t.clientY); }, true);
    window.addEventListener("mouseup", (e) => hit(e.clientX, e.clientY), true);
  }
  function askBar(ph, max) {
    barMake();
    if (barOpen) return;
    const inp = bar.querySelector("input");
    inp.placeholder = ph || "";
    bar.querySelector('[data-k="s"]').textContent = ABL("送出", "Send", "送信");
    bar.querySelector('[data-k="c"]').textContent = ABL("取消", "Cancel", "取消");
    inp.maxLength = max || 60;
    inp.value = "";
    barRes = "";
    barOpen = true;
    bar.style.display = "flex";
    barPlace();
    try { inp.focus(); } catch (e) {}
    setTimeout(barPlace, 250);
    setTimeout(barPlace, 600);
  }
  function askPoll() {
    const r = barRes;
    barRes = "";
    return r;
  }
  function barIsOpen() { return barOpen; }
  // 登記按鈕位置（遊戲座標；vw＝遊戲畫面寬）。w<=0＝取消登記
  function armBar(id, x, y, w, h, vw, ph, max) {
    barMake();
    if (w <= 0) delete zones[id];
    else zones[id] = { x, y, w, h, vw, ph, max };
  }
  return { load, save, peek, cameBack, claim, profiles, dbDo, dbLast, multi, watch, unwatch, srvNow, suggest, wipe, codeCheck, chatStart, chatSend, chatPoll, copy, poll, ask,
    askBar, askPoll, barIsOpen, armBar };
})();

// iPhone 轉橫向時，Safari 有時先送出 resize、畫面還沒轉完，遊戲就用錯的大小（上面變黑一條）。
// 做法：頁面固定不能捲動；轉向或可視範圍改變後，分幾次重新通知遊戲調整大小。
(function () {
  const st = document.createElement("style");
  st.textContent = "html,body{position:fixed;top:0;left:0;right:0;bottom:0;width:100%;height:100%;overflow:hidden}";
  document.head.appendChild(st);
  function fix() {
    window.scrollTo(0, 0);
    window.dispatchEvent(new Event("resize"));
  }
  function later() {
    [60, 250, 600, 1200].forEach(function (t) { setTimeout(fix, t); });
  }
  window.addEventListener("orientationchange", later);
  if (window.screen && screen.orientation) screen.orientation.addEventListener("change", later);
  if (window.visualViewport) window.visualViewport.addEventListener("resize", later);
  window.addEventListener("pageshow", later);
})();
