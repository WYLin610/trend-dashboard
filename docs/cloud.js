(function () {
  "use strict";
  const ENCRYPTED_URL = "data.enc.json";
  const AAD = new TextEncoder().encode("portfolio-dashboard-v1");
  const TE = new TextEncoder();
  const TD = new TextDecoder();
  const loginView = document.getElementById("loginView");
  const app = document.getElementById("app");
  const form = document.getElementById("loginForm");
  const passwordInput = document.getElementById("password");
  const button = document.getElementById("loginButton");
  const errorBox = document.getElementById("loginError");
  let sessionKey = null;
  let lastStamp = null;
  let currentBundle = null;
  let busy = false;
  let marketBusy = false;

  function fromBase64(text) {
    const raw = atob(text);
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  }

  async function fetchEnvelope() {
    const response = await fetch(ENCRYPTED_URL + "?t=" + Date.now(), { cache: "no-store", credentials: "omit" });
    if (!response.ok) throw new Error("云端数据暂时不可用");
    return response.json();
  }

  async function deriveKey(password, envelope) {
    if (!window.crypto || !window.crypto.subtle) throw new Error("当前浏览器不支持本地解密，请换用新版浏览器");
    const material = await crypto.subtle.importKey("raw", TE.encode(password), "PBKDF2", false, ["deriveKey"]);
    return crypto.subtle.deriveKey(
      { name: "PBKDF2", salt: fromBase64(envelope.salt), iterations: envelope.iterations, hash: "SHA-256" },
      material, { name: "AES-GCM", length: 256 }, false, ["decrypt"]
    );
  }

  async function decryptBundle(envelope, key) {
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromBase64(envelope.iv), additionalData: AAD }, key, fromBase64(envelope.ciphertext));
    const bundle = JSON.parse(TD.decode(plain));
    if (!bundle || !bundle.dashboard) throw new Error("云端数据格式异常");
    return bundle;
  }

  function stampLabel(iso) {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return "";
    const local = new Date(date.getTime() + 8 * 3600 * 1000);
    const pad = function (n) { return String(n).padStart(2, "0"); };
    return pad(local.getUTCMonth() + 1) + "-" + pad(local.getUTCDate()) + " " + pad(local.getUTCHours()) + ":" + pad(local.getUTCMinutes());
  }

  function setSync(title, meta, error) {
    const box = document.getElementById("syncBox");
    if (!box) return;
    box.classList.toggle("error", !!error);
    const strong = box.querySelector("strong");
    const small = box.querySelector("small");
    if (strong) strong.textContent = title;
    if (small && meta) small.textContent = meta;
  }

  function showError(message) {
    errorBox.textContent = message;
    errorBox.hidden = false;
  }

  function renderDashboard(data, title, meta, error) {
    window.V6_DASHBOARD_DATA = data;
    window.V6DashboardAPI.render(data);
    setSync(title, meta, error);
  }

  function showBundle(bundle, envelope) {
    currentBundle = bundle;
    window.V6_DASHBOARD_DATA = bundle.dashboard;
    window.V6DashboardAPI.render(bundle.dashboard);
    setSync("已解密云端快照", "正在获取最新已收盘净值并重算…");
  }

  async function updateMarket() {
    if (!sessionKey || !currentBundle || marketBusy) return;
    marketBusy = true;
    try {
      if (!window.PortfolioEngine) throw new Error("重算组件未加载");
      const result = await window.PortfolioEngine.compute(currentBundle);
      if (!sessionKey) return;
      const title = result.waiting_for_today ? "等待今日正式净值" : (result.pending_schedule ? "等待今日确认时间" : (result.updated ? "已重算至最新收盘" : "云端已同步"));
      renderDashboard(result.dashboard, title, "每60秒自动重算 · " + result.note);
    } catch (error) {
      if (!sessionKey) return;
      renderDashboard(currentBundle.dashboard, "已显示已保存快照", "净值源暂不可用，稍后自动重试；密文快照仍可查看");
    } finally {
      marketBusy = false;
    }
  }

  form.addEventListener("submit", async function (event) {
    event.preventDefault();
    if (busy) return;
    errorBox.hidden = true;
    busy = true;
    button.disabled = true;
    button.textContent = "正在本地解密…";
    const password = passwordInput.value;
    try {
      const envelope = await fetchEnvelope();
      if (envelope.alg !== "AES-256-GCM" || envelope.kdf !== "PBKDF2-SHA256") throw new Error("云端加密格式不受支持");
      const key = await deriveKey(password, envelope);
      let bundle;
      try { bundle = await decryptBundle(envelope, key); }
      catch (_) { throw new Error("密码不正确，或加密数据无法解密"); }
      sessionKey = key;
      lastStamp = envelope.generated_at;
      passwordInput.value = "";
      loginView.classList.add("cloud-hidden");
      app.classList.remove("cloud-hidden");
      showBundle(bundle, envelope);
      window.scrollTo(0, 0);
    } catch (error) {
      showError(error && error.message ? error.message : "暂时无法打开看板");
      passwordInput.select();
    } finally {
      busy = false;
      button.disabled = false;
      button.textContent = "进入看板";
    }
    if (sessionKey) updateMarket();
  });

  async function refresh(manual) {
    if (!sessionKey || busy) return;
    busy = true;
    let changed = false;
    try {
      const envelope = await fetchEnvelope();
      if (envelope.generated_at !== lastStamp) {
        let bundle;
        try { bundle = await decryptBundle(envelope, sessionKey); }
        catch (_) { throw new Error("解密失败"); }
        lastStamp = envelope.generated_at;
        currentBundle = bundle;
        changed = true;
      }
    } catch (_) {
      setSync("云端密文读取失败", "保留上次内容；稍后自动重试", true);
    } finally {
      busy = false;
    }
    if (changed) {
      renderDashboard(currentBundle.dashboard, "云端快照已更新", "每60秒自动重算 · 正在核对最新收盘…");
    }
    if (document.visibilityState !== "hidden") updateMarket();
  }

  window.V6_CLOUD_REFRESH = function (manual) { refresh(manual); };
  setInterval(function () { refresh(false); }, 60000);
})();
