const button = document.querySelector("#reveal");
const status = document.querySelector("#status");
const reasonButton = document.querySelector("#get-reason");
const reasonPanel = document.querySelector("#reason-panel");
const reason = document.querySelector("#reason");

const NO_AS_A_SERVICE_URL = "https://naas.isalman.dev/no";
let isLoadingReason = false;

button.addEventListener("click", () => {
  status.textContent = `外部 JavaScript 載入成功 · ${new Date().toLocaleTimeString("zh-TW")}`;
  button.textContent = "已完成驗證";
});

async function loadReason() {
  if (isLoadingReason) {
    return;
  }

  isLoadingReason = true;
  reasonButton.disabled = true;
  reasonButton.textContent = "取得中…";
  reasonPanel.dataset.state = "loading";
  reasonPanel.setAttribute("aria-busy", "true");
  reason.textContent = "正在取得拒絕理由…";
  const controller = new AbortController();
  const timeoutId = window.setTimeout(() => controller.abort(), 10_000);

  try {
    const response = await fetch(NO_AS_A_SERVICE_URL, {
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });

    if (!response.ok) {
      throw new Error(`API 回傳 HTTP ${response.status}`);
    }

    const data = await response.json();
    if (!data || typeof data.reason !== "string" || data.reason.trim() === "") {
      throw new Error("API 回應缺少 reason 文字");
    }

    reasonPanel.dataset.state = "success";
    reason.textContent = data.reason;
  } catch (error) {
    reasonPanel.dataset.state = "error";
    if (error instanceof DOMException && error.name === "AbortError") {
      reason.textContent = "目前無法取得內容：API 回應逾時";
    } else if (error instanceof Error) {
      reason.textContent = `目前無法取得內容：${error.message}`;
    } else {
      reason.textContent = "目前無法取得內容，請稍後再試。";
    }
  } finally {
    window.clearTimeout(timeoutId);
    isLoadingReason = false;
    reasonPanel.setAttribute("aria-busy", "false");
    reasonButton.disabled = false;
    reasonButton.textContent = "再取得一個拒絕理由";
  }
}

reasonButton.addEventListener("click", loadReason);
loadReason();
