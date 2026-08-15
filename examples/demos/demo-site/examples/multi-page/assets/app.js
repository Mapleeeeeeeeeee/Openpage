const dataUrl = document.body.dataset.metricsUrl;
const status = document.querySelector("#data-status");

async function loadMetrics() {
  try {
    const response = await fetch(dataUrl);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    document.querySelectorAll("[data-metric]").forEach((element) => {
      element.textContent = data[element.dataset.metric];
    });
    status.textContent = `已從 ${dataUrl} 載入 JSON`;
  } catch (error) {
    status.textContent = `無法載入範例資料：${error instanceof Error ? error.message : "未知錯誤"}`;
  }
}

loadMetrics();
