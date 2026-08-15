const revealButton = document.querySelector("#reveal");
const status = document.querySelector("#status");
const reasonButton = document.querySelector("#get-reason");
const reasonPanel = document.querySelector("#reason-panel");
const reason = document.querySelector("#reason");
const apiUrl = "https://naas.isalman.dev/no";
let loading = false;

revealButton.addEventListener("click", () => {
  status.textContent = `外部 JavaScript 載入成功 · ${new Date().toLocaleTimeString("zh-TW")}`;
  revealButton.textContent = "已完成驗證";
});

async function loadReason() {
  if (loading) return;
  loading = true;
  reasonButton.disabled = true;
  reasonPanel.dataset.state = "loading";
  reasonPanel.setAttribute("aria-busy", "true");
  reason.textContent = "正在取得拒絕理由…";
  const controller = new AbortController();
  const timeoutId = window.setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await fetch(apiUrl, { headers: { Accept: "application/json" }, signal: controller.signal });
    if (!response.ok) throw new Error(`API 回傳 HTTP ${response.status}`);
    const data = await response.json();
    if (!data || typeof data.reason !== "string" || data.reason.trim() === "") throw new Error("API 回應缺少 reason 文字");
    reasonPanel.dataset.state = "success";
    reason.textContent = data.reason;
  } catch (error) {
    reasonPanel.dataset.state = "error";
    reason.textContent = error instanceof DOMException && error.name === "AbortError" ? "目前無法取得內容：API 回應逾時" : `目前無法取得內容：${error instanceof Error ? error.message : "請稍後再試"}`;
  } finally {
    window.clearTimeout(timeoutId);
    loading = false;
    reasonPanel.setAttribute("aria-busy", "false");
    reasonButton.disabled = false;
    reasonButton.textContent = "再取得一個拒絕理由";
  }
}

reasonButton.addEventListener("click", loadReason);
loadReason();
