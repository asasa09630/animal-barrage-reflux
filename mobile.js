const nativeFetch = window.fetch.bind(window);
window.fetch = async function (resource, options) {
    const url = new URL(resource instanceof Request ? resource.url : resource, location.href);
    if (url.origin !== location.origin || url.pathname !== new URL("index.wasm", location.href).pathname) {
        return nativeFetch(resource, options);
    }
    const compressed = await nativeFetch("engine.bin", options);
    if (!compressed.ok) throw new Error("遊戲載入失敗，請重新整理頁面。");
    if (!window.DecompressionStream) throw new Error("請使用新版 Safari 或 Chrome 開啟遊戲。");
    const bytes = compressed.body.pipeThrough(new DecompressionStream("gzip"));
    return new Response(bytes, {headers: {"Content-Type":"application/wasm","Content-Length":"39514754"}});
};

