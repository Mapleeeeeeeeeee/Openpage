const status = document.querySelector("#metrics-status");
const metricsUrl = document.body.dataset.metricsUrl;

async function loadMetrics() {
  try {
    const response = await fetch(metricsUrl);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    status.textContent = `已從 ${metricsUrl} 載入：${data.examples} 個範例、${data.htmlPages} 個 HTML 頁面、${data.localAssets} 個本地資源。`;
  } catch (error) {
    status.textContent = `無法讀取 Demo 統計：${error instanceof Error ? error.message : "未知錯誤"}`;
  }
}

loadMetrics();
