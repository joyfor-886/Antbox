/* 打印 / 导出页：页序、包含、预览、模式与无阻断动作。静态原型，不真的出纸。 */
(function () {
  "use strict";

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  const orderList = $("#orderList");
  const rows = () => $$(".order-row", orderList);
  const previewTitle = $("#previewTitle");
  const previewPage = $("#previewPage");
  const pageCount = $("#pageCount");
  const primary = $("#primaryAction");
  const secondary = $("#secondaryAction");
  const toast = $("#toast");
  const warning = $("#printWarning");
  const psFoot = $(".ps-foot");
  let mode = "print";
  let toastTimer = 0;

  function showToast(message) {
    toast.textContent = message;
    toast.classList.add("is-on");
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => toast.classList.remove("is-on"), 2200);
  }

  function selectedRow() {
    return $(".order-row.is-on", orderList) || rows()[0];
  }

  function includedRows() {
    return rows().filter((r) => $(".include", r).checked);
  }

  function updateCounts() {
    const included = includedRows();
    pageCount.textContent = String(included.length);
    if (mode === "print") {
      primary.textContent = `打印 ${included.length} 页`;
    }
  }

  function selectRow(row) {
    if (!row) return;
    rows().forEach((r) => r.classList.toggle("is-on", r === row));
    const idx = rows().indexOf(row);
    const page = row.dataset.page;
    previewTitle.textContent = `第 ${Number(page)} 页 · ${$(".order-info em", row).textContent}`;
    previewPage.textContent = `第 ${idx + 1} / ${rows().length} 张`;
    if (psFoot) psFoot.textContent = `第 ${Number(page)} 页 · 共 2 页`;
  }

  function renumber() {
    rows().forEach((row, i) => {
      $(".order-seq", row).textContent = String(i + 1).padStart(2, "0");
    });
  }

  function setMode(next) {
    mode = next;
    $$(".mode-seg button").forEach((b) => b.classList.toggle("is-on", b.dataset.mode === next));
    $("#pdfField").hidden = next !== "export";
    if (next === "export") {
      primary.textContent = "导出 PDF";
      secondary.textContent = "返回打印";
    } else {
      updateCounts();
      secondary.textContent = "仅导出 PDF";
    }
  }

  // 选中 / 勾选
  rows().forEach((row) => {
    row.tabIndex = 0;
    row.setAttribute("role", "button");
    row.addEventListener("click", (e) => {
      if (e.target.closest(".include")) return;
      selectRow(row);
    });
    row.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        selectRow(row);
      }
    });
    $(".include", row).addEventListener("change", (e) => {
      row.classList.toggle("is-excluded", !e.target.checked);
      updateCounts();
    });
  });

  // 拖动排序
  let dragRow = null;
  orderList.addEventListener("dragstart", (e) => {
    dragRow = e.target.closest(".order-row");
    if (!dragRow) return;
    dragRow.classList.add("is-dragging");
    e.dataTransfer.effectAllowed = "move";
    try { e.dataTransfer.setData("text/plain", dragRow.dataset.page); } catch (_) {}
  });
  orderList.addEventListener("dragend", () => {
    if (dragRow) dragRow.classList.remove("is-dragging");
    dragRow = null;
    renumber();
  });
  orderList.addEventListener("dragover", (e) => {
    e.preventDefault();
    const target = e.target.closest(".order-row");
    if (!dragRow || !target || target === dragRow) return;
    const rect = target.getBoundingClientRect();
    const after = e.clientY > rect.top + rect.height / 2;
    orderList.insertBefore(dragRow, after ? target.nextSibling : target);
  });

  $("#resetOrder").addEventListener("click", () => {
    rows().sort((a, b) => Number(a.dataset.page) - Number(b.dataset.page)).forEach((r) => orderList.appendChild(r));
    renumber();
    showToast("已恢复导入顺序");
  });

  // 预览翻页
  function step(delta) {
    const list = includedRows().length ? includedRows() : rows();
    const current = selectedRow();
    const at = Math.max(0, list.indexOf(current));
    selectRow(list[(at + delta + list.length) % list.length]);
  }
  $("#prevPage").addEventListener("click", () => step(-1));
  $("#nextPage").addEventListener("click", () => step(1));

  // 份数
  $("#copies").closest(".stepper").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-step]");
    if (!btn) return;
    const el = $("#copies");
    const next = Math.max(1, Math.min(99, Number(el.textContent) + Number(btn.dataset.step)));
    el.textContent = String(next);
  });

  // 模式与动作（C-1 只提示，不阻断）
  $$(".mode-seg button").forEach((b) => b.addEventListener("click", () => setMode(b.dataset.mode)));
  secondary.addEventListener("click", () => setMode(mode === "print" ? "export" : "print"));
  primary.addEventListener("click", () => {
    const n = includedRows().length;
    if (mode === "export") {
      showToast(`已导出 PDF（${$("#pdfName").value || "未命名"}，原型）`);
    } else {
      showToast(`已按当前结果提交打印（${n} 页，原型）`);
    }
  });

  // 待确认提示：只定位，不阻断
  $("#showWarn").addEventListener("click", () => {
    const first = $(".order-row.is-warn", orderList);
    rows().filter((r) => r.dataset.status === "warn").forEach((r) => {
      r.classList.remove("is-flagged");
      void r.offsetWidth;
      r.classList.add("is-flagged");
    });
    if (first) first.scrollIntoView({ block: "center", behavior: "smooth" });
    if (warning) warning.classList.add("is-on");
    showToast("3 页待确认，仍可继续打印");
  });

  // 三栏宽度拖动：与试卷扫描页同一套 pointer / 键盘 / 双击复位 / localStorage
  const app = $(".app.is-print");
  const splitters = $$('.splitter[data-split="nav"], .print-resize', app);
  const splitKey = (el) => el.dataset.resize || "nav";
  const MIN = { nav: 200, order: 260, settings: 320 };
  const MAX = { nav: 320, order: 380, settings: 440 };
  const DEFAULT = () => ({ nav: 240, order: 300, settings: 356 });
  const STORE_KEY = "ant-toolbox-print-panes-v1";

  function readWidths() {
    const fallback = DEFAULT();
    try {
      const raw = localStorage.getItem(STORE_KEY);
      if (!raw) return fallback;
      const saved = JSON.parse(raw);
      return {
        nav: Number(saved.nav) || fallback.nav,
        order: Number(saved.order) || fallback.order,
        settings: Number(saved.settings) || fallback.settings,
      };
    } catch (_) { return fallback; }
  }

  let widths = readWidths();

  function saveWidths() {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(widths)); } catch (_) {}
  }

  function maxFor(key) {
    const c = app.clientWidth;
    if (key === "nav") return Math.min(MAX.nav, c - widths.order - widths.settings - 40 - 380);
    if (key === "order") return Math.min(MAX.order, c - widths.nav - widths.settings - 40 - 380);
    return Math.min(MAX.settings, c - widths.nav - widths.order - 40 - 380);
  }

  function clampWidths() {
    widths.nav = Math.max(MIN.nav, Math.min(MAX.nav, widths.nav));
    widths.order = Math.max(MIN.order, Math.min(MAX.order, widths.order));
    widths.settings = Math.max(MIN.settings, Math.min(MAX.settings, widths.settings));
    const over = () => widths.order + widths.settings + 380 - (app.clientWidth - widths.nav - 40);
    if (over() > 0) widths.settings = Math.max(MIN.settings, widths.settings - over());
    if (over() > 0) widths.order = Math.max(MIN.order, widths.order - over());
    if (over() > 0) widths.nav = Math.max(MIN.nav, widths.nav - over());
  }

  function applyWidths() {
    clampWidths();
    app.style.setProperty("--nav", `${Math.round(widths.nav)}px`);
    app.style.setProperty("--order-w", `${Math.round(widths.order)}px`);
    app.style.setProperty("--settings-w", `${Math.round(widths.settings)}px`);
    splitters.forEach((el) => {
      const key = splitKey(el);
      el.setAttribute("aria-valuemin", String(MIN[key]));
      el.setAttribute("aria-valuemax", String(Math.round(maxFor(key))));
      el.setAttribute("aria-valuenow", String(Math.round(widths[key])));
    });
  }

  let drag = null;
  splitters.forEach((el) => {
    const key = splitKey(el);
    el.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      el.setPointerCapture(e.pointerId);
      drag = { key, startX: e.clientX, start: { ...widths } };
      document.body.classList.add("is-resizing");
    });
    el.addEventListener("pointermove", (e) => {
      if (!drag || drag.key !== key) return;
      const dx = e.clientX - drag.startX;
      if (key === "settings") {
        widths.settings = Math.max(MIN.settings, Math.min(maxFor("settings"), drag.start.settings - dx));
      } else {
        widths[key] = Math.max(MIN[key], Math.min(maxFor(key), drag.start[key] + dx));
      }
      applyWidths();
    });
    const end = (e) => {
      if (!drag || drag.key !== key) return;
      drag = null;
      document.body.classList.remove("is-resizing");
      saveWidths();
      try { el.releasePointerCapture(e.pointerId); } catch (_) {}
    };
    el.addEventListener("pointerup", end);
    el.addEventListener("pointercancel", end);
    el.addEventListener("dblclick", () => {
      widths = DEFAULT();
      applyWidths();
      saveWidths();
    });
    el.addEventListener("keydown", (e) => {
      const step = e.shiftKey ? 24 : 8;
      let handled = true;
      if (key === "settings") {
        if (e.key === "ArrowLeft") widths.settings = Math.min(maxFor(key), widths.settings + step);
        else if (e.key === "ArrowRight") widths.settings = Math.max(MIN[key], widths.settings - step);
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
      applyWidths();
      saveWidths();
    });
  });

  applyWidths();

  // 初始化
  renumber();
  const requestedMode = new URLSearchParams(location.search).get("mode");
  setMode(requestedMode === "export" ? "export" : "print");
  selectRow($(".order-row.is-on", orderList));
})();
