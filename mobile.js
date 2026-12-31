const nativeFetch = window.fetch.bind(window);
window.fetch = async function (resource, options) {
    const url = new URL(resource instanceof Request ? resource.url : resource, location.href);
    if (url.origin !== location.origin || url.pathname !== new URL("index.wasm", location.href).pathname) {
        return nativeFetch(resource, options);
    }
    const compressed = await nativeFetch("engine.bin", options);
    if (!compressed.ok) throw new Error(ABL("遊戲載入失敗，請重新整理頁面。", "The game did not load. Please reload the page.", "読み込みに失敗しました。ページを再読み込みしてください。"));
    if (!window.DecompressionStream) throw new Error(ABL("請使用新版 Safari 或 Chrome 開啟遊戲。", "Please use the latest Safari or Chrome.", "最新のSafariかChromeで開いてください。"));
    const bytes = compressed.body.pipeThrough(new DecompressionStream("gzip"));
    return new Response(bytes, {headers: {"Content-Type":"application/wasm","Content-Length":"39514754"}});
};


// 安卓全螢幕（返回鍵那排、網址列都收起來）。iPhone 不支援也不需要，完全不動
// 1. 加到主畫面：manifest 寫 fullscreen，從主畫面打開就是全螢幕
// 2. 用瀏覽器開：手指第一次離開畫面時進全螢幕（瀏覽器規定要使用者碰過才可以）；看影片、跳提示離開後，再點一下就回來
// 設定頁可以關（localStorage abFull = "0"）
window.ABFull = (function () {
    const droid = /Android/i.test(navigator.userAgent);
    const isOn = () => { try { return localStorage.getItem("abFull") !== "0"; } catch (e) { return true; } };
    const isFull = () => !!document.fullscreenElement || matchMedia("(display-mode: fullscreen)").matches;
    async function enter() {
        const el = document.documentElement;
        if (!droid || !isOn() || isFull() || !el.requestFullscreen) return;
        if (document.activeElement && document.activeElement.tagName === "INPUT") return; // 正在打字：不要切，鍵盤會被關掉
        try {
            await el.requestFullscreen({ navigationUI: "hide" });
            await screen.orientation.lock("landscape");
        } catch (e) {} // 不支援（例如在 LINE、IG 裡打開）就照原本的樣子玩
    }
    function set(on) {
        try { localStorage.setItem("abFull", on ? "1" : "0"); } catch (e) {}
        if (on) enter();
        else if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    }
    if (droid) {
        const l = document.createElement("link");
        l.rel = "manifest"; l.href = "manifest.json";
        document.head.appendChild(l);
        // 有鏡頭挖孔的手機：沒寫 viewport-fit=cover 的話，全螢幕時瀏覽器會留一條黑邊、把畫面往旁邊推，另一邊就被切掉
        const vp = document.querySelector('meta[name="viewport"]');
        if (vp && !vp.content.includes("viewport-fit")) vp.content += ", viewport-fit=cover";
        const st = document.createElement("style");
        st.textContent = "#canvas{max-width:100%;max-height:100%}"; // 保險：遊戲畫面不會比螢幕還大
        document.head.appendChild(st);
        window.addEventListener("touchend", enter, { capture: true, passive: true });
    }
    return { droid, isOn, set, full: () => droid && isFull() };
})();
