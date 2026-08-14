const button = document.querySelector("#reveal");
const status = document.querySelector("#status");

button.addEventListener("click", () => {
  status.textContent = `外部 JavaScript 載入成功 · ${new Date().toLocaleTimeString("zh-TW")}`;
  button.textContent = "已完成驗證";
});
