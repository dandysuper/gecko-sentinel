/* ApeGuard site navigation: collapsible mobile menu + IntersectionObserver active-section highlight. CSP-safe. */
(() => {
  const nav = document.getElementById("nav");
  const linksWrap = document.getElementById("navLinks");
  const menuBtn = document.getElementById("navMenuBtn");
  if (!nav || !linksWrap) return;

  const links = Array.from(linksWrap.querySelectorAll('a[href^="#"]'));
  const linkById = new Map();
  const sections = [];
  for (const a of links) {
    const id = a.getAttribute("href").slice(1);
    const sec = document.getElementById(id);
    if (!sec) continue;
    linkById.set(id, a);
    sections.push(sec);
  }

  /* ---------- mobile collapsible menu ---------- */
  function setOpen(open) {
    nav.classList.toggle("open", open);
    if (menuBtn) menuBtn.setAttribute("aria-expanded", open ? "true" : "false");
  }

  if (menuBtn) {
    menuBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      setOpen(!nav.classList.contains("open"));
    });
    document.addEventListener("click", (e) => {
      if (nav.classList.contains("open") && !nav.contains(e.target)) setOpen(false);
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && nav.classList.contains("open")) {
        setOpen(false);
        menuBtn.focus();
      }
    });
    if (window.matchMedia) {
      const mq = window.matchMedia("(min-width: 721px)");
      const onChange = (ev) => { if (ev.matches) setOpen(false); };
      if (mq.addEventListener) mq.addEventListener("change", onChange);
      else if (mq.addListener) mq.addListener(onChange);
    }
  }

  /* ---------- active-section highlight ---------- */
  let currentId = "";
  const reducedMotion = () => window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  function setActive(id) {
    if (!id || id === currentId || !linkById.has(id)) return;
    currentId = id;
    for (const [key, a] of linkById) {
      const on = key === id;
      a.classList.toggle("active", on);
      if (on) a.setAttribute("aria-current", "location");
      else a.removeAttribute("aria-current");
    }
    const activeEl = linkById.get(id);
    if (activeEl && !nav.classList.contains("open") && linksWrap.scrollWidth > linksWrap.clientWidth) {
      const left = activeEl.offsetLeft - (linksWrap.clientWidth - activeEl.offsetWidth) / 2;
      linksWrap.scrollTo({ left: Math.max(0, left), behavior: reducedMotion() ? "auto" : "smooth" });
    }
  }

  for (const a of links) {
    a.addEventListener("click", () => {
      setActive(a.getAttribute("href").slice(1));
      setOpen(false);
    });
  }

  window.addEventListener("hashchange", () => {
    const id = location.hash.replace(/^#/, "");
    if (linkById.has(id)) setActive(id);
  });

  if (sections.length) {
    const initial = location.hash.replace(/^#/, "");
    setActive(linkById.has(initial) ? initial : sections[0].id);

    if ("IntersectionObserver" in window) {
      const visible = new Set();
      const io = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (entry.isIntersecting) visible.add(entry.target.id);
            else visible.delete(entry.target.id);
          }
          if (visible.size) {
            // Pick the first section in document order that intersects the reading band.
            const first = sections.find((s) => visible.has(s.id));
            if (first) setActive(first.id);
          } else {
            // Fallback for tall sections between intersection bands: pick the last section above 35% vh.
            const cut = window.innerHeight * 0.35;
            let best = sections[0].id;
            for (const s of sections) {
              if (s.getBoundingClientRect().top <= cut) best = s.id;
            }
            setActive(best);
          }
        },
        { rootMargin: "-20% 0px -55% 0px", threshold: [0, 0.1, 0.25] },
      );
      for (const s of sections) io.observe(s);
    }
  }
})();
