/* Runs before first paint (no flash): apply stored theme, else the OS preference. */
(function () {
  var t = null;
  try { t = localStorage.getItem("ag-theme"); } catch (e) {}
  if (!t) t = window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
  document.documentElement.setAttribute("data-theme", t);
})();
