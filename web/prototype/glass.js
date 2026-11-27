/* 四栏宽度拖动 + 纸张自适应。纯前端，无后端。 */
(() => {
  "use strict";

  const app = document.querySelector(".app");
  const stagePane = document.querySelector("#stagePane");
  const filePane = document.querySelector(".file-pane");
  const paper = document.querySelector(".paper");
  const splitters = Array.from(document.querySelectorAll(".splitter"));

  const MIN = { nav: 200, files: 200, inspector: 280 };
  const MAX = { nav: 320, files: 360, inspector: 420 };
  const DEFAULT = () => {
    if (window.innerWidth <= 1120) return { nav: 200, files: 200, inspector: 280 };
    if (window.innerWidth <= 1320) return { nav: 230, files: 230, inspector: 300 };
    return { nav: 240, files: 240, inspector: 324 };
  };
  const STORE_KEY = "ant-toolbox-panes-v1";

  let widths = readWidths();

  function readWidths() {
    const fallback = DEFAULT();
    try {
      const raw = localStorage.getItem(STORE_KEY);
      if (!raw) return fallback;
      const saved = JSON.parse(raw);
      return {
        nav: Number(saved.nav) || fallback.nav,
        files: Number(saved.files) || fallback.files,
        inspector: Number(saved.inspector) || fallback.inspector,
      };
    } catch (_) {
      return fallback;
    }
  }

  function saveWidths() {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(widths)); } catch (_) { /* noop */ }
  }

  function contentWidth() {
    // 外壳左右 10px 内边距 + 三处 10px 栏间距
    return app.clientWidth - 20 - 30;
  }

  function maxFor(key) {
    const content = contentWidth();
    if (key === "nav") {
      return Math.min(MAX.nav, content - widths.files - widths.inspector - 420);
    }
    if (key === "files") {
      return Math.min(MAX.files, content - widths.nav - widths.inspector - 420);
    }
    return Math.min(MAX.inspector, content - widths.nav - widths.files - 420);
  }

  function clampWidths() {
    widths.nav = Math.max(MIN.nav, Math.min(MAX.nav, widths.nav));
    widths.files = Math.max(MIN.files, Math.min(MAX.files, widths.files));
    widths.inspector = Math.max(MIN.inspector, Math.min(MAX.inspector, widths.inspector));

    // 保证预览至少 420px。必要时先收第三栏，再收文件窗。
    const content = () => contentWidth();
    const over = () => widths.files + widths.inspector + 420 - (content() - widths.nav);
    if (over() > 0) {
      widths.inspector = Math.max(MIN.inspector, widths.inspector - over());
    }
    if (over() > 0) {
      widths.files = Math.max(MIN.files, widths.files - over());
    }
    if (over() > 0) {
      widths.nav = Math.max(MIN.nav, widths.nav - over());
    }
  }

  function apply() {
    clampWidths();
    app.style.setProperty("--nav", `${Math.round(widths.nav)}px`);
    app.style.setProperty("--files", `${Math.round(widths.files)}px`);
    app.style.setProperty("--inspector", `${Math.round(widths.inspector)}px`);
    splitters.forEach((el) => {
      const key = el.dataset.split;
      el.setAttribute("aria-valuemin", String(MIN[key]));
      el.setAttribute("aria-valuemax", String(Math.round(maxFor(key))));
      el.setAttribute("aria-valuenow", String(Math.round(widths[key])));
    });
    fitPaper();
  }

  function fitPaper() {
    if (!stagePane || !paper) return;
    const r = stagePane.getBoundingClientRect();
    if (r.width < 40 || r.height < 40) return;
    const availW = Math.max(240, r.width - 72);
    const availH = Math.max(300, r.height - 120);
    const baseW = 744;
    const baseH = 1052;
    const scale = Math.min(availW / baseW, availH / baseH);
    const w = Math.round(baseW * scale);
    const h = Math.round(baseH * scale);
    paper.style.width = `${w}px`;
    paper.style.height = `${h}px`;
  }

  let drag = null;

  splitters.forEach((el) => {
    const key = el.dataset.split;
    el.addEventListener("pointerdown", (e) => {
      if (compact) return;
      e.preventDefault();
      el.setPointerCapture(e.pointerId);
      drag = { key, startX: e.clientX, start: { ...widths } };
      document.body.classList.add("is-resizing");
    });
    el.addEventListener("pointermove", (e) => {
      if (!drag || drag.key !== key) return;
      const dx = e.clientX - drag.startX;
      if (key === "nav" || key === "files") {
        widths[key] = Math.max(MIN[key], Math.min(maxFor(key), drag.start[key] + dx));
      } else {
        widths.inspector = Math.max(MIN.inspector, Math.min(maxFor("inspector"), drag.start.inspector - dx));
      }
      apply();
    });
    const end = (e) => {
      if (!drag || drag.key !== key) return;
      drag = null;
      document.body.classList.remove("is-resizing");
      saveWidths();
      try { el.releasePointerCapture(e.pointerId); } catch (_) { /* noop */ }
    };
    el.addEventListener("pointerup", end);
    el.addEventListener("pointercancel", end);
    el.addEventListener("dblclick", () => {
      widths = DEFAULT();
      apply();
      saveWidths();
    });
    el.addEventListener("keydown", (e) => {
      const step = e.shiftKey ? 24 : 8;
      let handled = true;
      if (key === "inspector") {
        if (e.key === "ArrowLeft") widths.inspector = Math.min(maxFor(key), widths.inspector + step);
        else if (e.key === "ArrowRight") widths.inspector = Math.max(MIN[key], widths.inspector - step);
        else handled = false;
      } else {
        if (e.key === "ArrowLeft") widths[key] = Math.max(MIN[key], widths[key] - step);
        else if (e.key === "ArrowRight") widths[key] = Math.min(maxFor(key), widths[key] + step);
        else handled = false;
      }
      if (e.key === "Home") { widths[key] = MIN[key]; handled = true; }
      if (e.key === "End") { widths[key] = maxFor(key); handled = true; }
      if (!handled) return;
      e.preventDefault();
      apply();
      saveWidths();
    });
  });

  const ro = new ResizeObserver(() => fitPaper());
  if (stagePane) ro.observe(stagePane);

  // 文件仓：列表 / 缩略图视图
  const viewButtons = Array.from(document.querySelectorAll("[data-view]"));
  const VIEW_KEY = "ant-toolbox-file-view";

  function applyView(view, persist) {
    if (!filePane) return;
    const grid = view === "grid";
    filePane.classList.toggle("is-grid-view", grid);
    filePane.classList.toggle("is-list-view", !grid);
    viewButtons.forEach((btn) => {
      const on = btn.dataset.view === view;
      btn.classList.toggle("is-on", on);
      btn.setAttribute("aria-pressed", String(on));
    });
    if (persist) {
      try { localStorage.setItem(VIEW_KEY, view); } catch (_) { /* noop */ }
    }
  }

  const params = new URLSearchParams(location.search);
  const requestedView = params.get("view");
  let savedView = "list";
  try { savedView = localStorage.getItem(VIEW_KEY) || "list"; } catch (_) { /* noop */ }
  applyView(requestedView === "grid" ? "grid" : requestedView === "list" ? "list" : savedView, false);
  viewButtons.forEach((btn) => {
    btn.addEventListener("click", () => applyView(btn.dataset.view, true));
  });

  // 缩略图视图：从列表行生成独立的网格卡，避免复用列表 flex 造成信息折叠
  const fileGrid = document.querySelector("#fileGrid");
  const fileRows = Array.from(document.querySelectorAll(".filelist .file-row"));

  function buildFileGrid() {
    if (!fileGrid) return;
    fileGrid.innerHTML = "";
    fileRows.forEach((row) => {
      const thumb = row.querySelector(".thumb")?.cloneNode(true);
      const name = row.querySelector(".file-info b")?.textContent || "";
      const meta = row.querySelector(".file-meta")?.textContent || "";
      const statusEl = row.querySelector(".file-status");
      const status = statusEl?.textContent.trim() || "";
      const statusClass = statusEl?.classList.contains("warn") ? "warn" : "ok";
      if (!thumb) return;

      const card = document.createElement("button");
      card.type = "button";
      card.className = "grid-card" + (row.classList.contains("is-on") ? " is-on" : "");
      card.setAttribute("aria-label", `${name}，${status}`);

      thumb.classList.add("grid-thumb");
      card.appendChild(thumb);

      const nameEl = document.createElement("span");
      nameEl.className = "grid-name";
      nameEl.textContent = name;
      card.appendChild(nameEl);

      const metaEl = document.createElement("span");
      metaEl.className = "grid-meta";
      metaEl.textContent = meta;
      card.appendChild(metaEl);

      const statusWrap = document.createElement("span");
      statusWrap.className = `grid-status ${statusClass}`;
      const dot = document.createElement("i");
      dot.className = "dot";
      statusWrap.appendChild(dot);
      statusWrap.appendChild(document.createTextNode(status));
      card.appendChild(statusWrap);

      card.addEventListener("click", () => {
        fileRows.forEach((r) => r.classList.remove("is-on"));
        row.classList.add("is-on");
        fileGrid.querySelectorAll(".grid-card").forEach((c) => c.classList.remove("is-on"));
        card.classList.add("is-on");
      });

      fileGrid.appendChild(card);
    });
  }

  buildFileGrid();

  function selectRow(row) {
    fileRows.forEach((r) => r.classList.toggle("is-on", r === row));
    if (fileGrid) {
      fileGrid.querySelectorAll(".grid-card").forEach((card, index) => {
        card.classList.toggle("is-on", fileRows[index] === row);
      });
    }
  }

  fileRows.forEach((row) => {
    row.addEventListener("click", () => selectRow(row));
  });

  // 紧凑临界点
  const COMPACT = 1180;
  let compact = false;
  function syncCompact() {
    compact = window.innerWidth <= COMPACT;
    app.classList.toggle("is-compact", compact);
    if (!compact) setFileOpen(false);
    fitPaper();
  }
  window.addEventListener("resize", () => {
    if (!compact) apply();
    syncCompact();
  });

  // 紧凑模式：文件仓折叠为一个图标；点开显示完整文件仓
  const previewPane = document.querySelector("#previewPane");
  const fileToggle = document.querySelector(".file-toggle");
  const drawerClose = document.querySelector(".drawer-close");
  function setFileOpen(open) {
    if (!previewPane) return;
    previewPane.classList.toggle("file-open", open);
    if (fileToggle) fileToggle.setAttribute("aria-expanded", String(open));
  }
  if (fileToggle) fileToggle.addEventListener("click", () => {
    setFileOpen(!previewPane.classList.contains("file-open"));
  });
  if (drawerClose) drawerClose.addEventListener("click", () => setFileOpen(false));
  document.querySelectorAll(".drawer-row").forEach((row) => {
    row.addEventListener("click", () => {
      document.querySelectorAll(".drawer-row").forEach((r) => r.classList.remove("is-on"));
      row.classList.add("is-on");
    });
  });
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && previewPane && previewPane.classList.contains("file-open")) {
      setFileOpen(false);
    }
  });

  // 截图/演示参数：?file=1 直接打开文件仓
  const demoParams = new URLSearchParams(location.search);
  if (demoParams.get("file") === "1") {
    setTimeout(() => setFileOpen(true), 120);
  }

  // 初始：先应用宽度，再等一帧量一次纸张
  apply();
  syncCompact();
  requestAnimationFrame(fitPaper);
  window.addEventListener("load", fitPaper);
})();
