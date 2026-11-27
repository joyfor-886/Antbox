(() => {
  "use strict";
  const root = document.documentElement;
  const menu = document.querySelector(".theme-menu");
  const trigger = document.querySelector(".theme-trigger");
  const options = Array.from(document.querySelectorAll("[data-theme-set]"));
  const KEY = "ant-toolbox-theme";

  function apply(theme, persist) {
    if (theme && theme !== "default") root.dataset.theme = theme;
    else delete root.dataset.theme;

    options.forEach((option) => {
      const on = option.dataset.themeSet === theme;
      option.classList.toggle("is-on", on);
      option.setAttribute("aria-checked", String(on));
    });

    const label = options.find((o) => o.dataset.themeSet === theme)?.dataset.themeName || "青瓷";
    if (trigger) {
      trigger.setAttribute("aria-label", `切换主题，当前：${label}`);
      trigger.setAttribute("title", `主题：${label}`);
    }

    if (persist) {
      try { localStorage.setItem(KEY, theme); } catch (_) { /* noop */ }
    }
  }

  function setOpen(open, restoreFocus = false) {
    if (!menu || !trigger) return;
    menu.classList.toggle("is-open", open);
    trigger.setAttribute("aria-expanded", String(open));

    if (open) {
      const active = options.find((o) => o.classList.contains("is-on")) || options[0];
      requestAnimationFrame(() => active?.focus());
    } else if (restoreFocus) {
      trigger.focus();
    }
  }

  function focusOption(index) {
    const count = options.length;
    if (!count) return;
    const next = ((index % count) + count) % count;
    options[next].focus();
  }

  const initial = root.dataset.theme || "default";
  apply(initial, false);

  if (trigger) {
    trigger.addEventListener("click", () => {
      const isOpen = menu.classList.contains("is-open");
      setOpen(!isOpen, isOpen);
    });
    trigger.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        setOpen(true);
      }
    });
  }

  options.forEach((option, index) => {
    option.addEventListener("click", () => {
      apply(option.dataset.themeSet, true);
      setOpen(false, true);
    });
    option.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown") { e.preventDefault(); focusOption(index + 1); }
      else if (e.key === "ArrowUp") { e.preventDefault(); focusOption(index - 1); }
      else if (e.key === "Home") { e.preventDefault(); focusOption(0); }
      else if (e.key === "End") { e.preventDefault(); focusOption(options.length - 1); }
      else if (e.key === "Escape") { e.preventDefault(); setOpen(false, true); }
      else if (e.key === "Tab") { e.preventDefault(); setOpen(false, true); }
    });
  });

  document.addEventListener("click", (e) => {
    if (menu && !menu.contains(e.target)) setOpen(false, false);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && menu?.classList.contains("is-open")) {
      setOpen(false, true);
    }
  });

  const params = new URLSearchParams(location.search);
  if (params.get("thememenu") === "1") {
    setTimeout(() => setOpen(true), 120);
  }
})();
