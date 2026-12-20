"use strict";
// Start-up: show the business name on the login screen, then resume a saved login.

// Welcome screen greeting by time of day, and the login Show/Hide password button.
(function loginTouches() {
  const h = new Date().getHours();
  const greet = h < 5 ? "Hello, night owl" : h < 12 ? "Good morning" : h < 17 ? "Good afternoon" : "Good evening";
  const emoji = h < 5 ? "🌙" : h < 12 ? "☀️" : h < 17 ? "👋" : "🌙";
  $("#welcome-greet").innerHTML = `${greet} <span class="wave">${emoji}</span>`;
  const pw = $("#login-form").password;
  const btn = $("#login-form .pw-toggle");
  btn.addEventListener("click", () => {
    const show = pw.type === "password";
    pw.type = show ? "text" : "password";
    btn.textContent = show ? "Hide" : "Show";
    btn.setAttribute("aria-label", show ? "Hide password" : "Show password");
  });
  $("#login-form").addEventListener("reset", () => { pw.type = "password"; btn.textContent = "Show"; });
})();

(async function init() {
  fetch("/api/public-info")
    .then((r) => r.json())
    .then((d) => setBrand(d))
    .catch(() => {});
  if (!state.token) return logout();
  try {
    const { user } = await api("/auth/me");
    enterApp(user);
  } catch {
    logout();
  }
})();
