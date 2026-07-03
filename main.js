const { Plugin, PluginSettingTab, Setting, debounce } = require("obsidian");

const MERGED_TABS_CLASS = "superview-top-toolbar";
const MERGED_SINGLE_TAB_CLASS = "superview-single-tab";
const MERGED_LEFT_SLOT_CLASS = "superview-top-toolbar-left-slot";
const MERGED_CENTER_SLOT_CLASS = "superview-top-toolbar-center-slot";
const MERGED_RIGHT_SLOT_CLASS = "superview-top-toolbar-right-slot";

// --- Minimap tuning -----------------------------------------------------
// Body lines are deliberately ~3px each (not 2px like VSCode) so a typical
// note is taller than the minimap gutter and the canvas must scroll
// internally as the editor scrolls — Xcode-style, not VSCode's "whole
// document at once".
// Minimap width adapts to pane size: target is a fraction of the pane's
// current width, clamped to [MIN, MAX]. Tuned to approximate Xcode's
// behavior — the gutter grows with the editor up to a ceiling and never
// collapses past a floor when the window is narrow.
const MIN_MINIMAP_WIDTH = 79;
const MAX_MINIMAP_WIDTH = 130;
const MINIMAP_WIDTH_RATIO = 0.15;
const MINIMAP_BODY_LINE_HEIGHT = 5;
// Headings claim the same vertical slot as body lines — no artificial
// scaling. Still rendered as white text (not grey blocks) for legibility.
const MINIMAP_HEADING_LINE_HEIGHT = MINIMAP_BODY_LINE_HEIGHT;
const MINIMAP_WORD_WIDTH_PER_CHAR = 1.4;
const MINIMAP_WORD_GAP = 1;
const MINIMAP_VERTICAL_PADDING = 8;
const MINIMAP_HAS_CLASS = "superview-has-minimap";

const DEFAULT_SETTINGS = {
    sortCompletedToTop: true,
};

class SuperViewSettingTab extends PluginSettingTab {
    constructor(plugin) {
        super(plugin.app, plugin);
        this.plugin = plugin;
    }

    display() {
        const { containerEl } = this;
        containerEl.empty();

        new Setting(containerEl)
            .setName("Auto-sort completed checkboxes")
            .setDesc(
                "When you check a checkbox, move it to the top of its checklist block (after any already-checked items at the same indent)."
            )
            .addToggle((toggle) => {
                toggle
                    .setValue(this.plugin.settings.sortCompletedToTop)
                    .onChange((value) => {
                        this.plugin.settings.sortCompletedToTop = value;
                        this.plugin.saveSettings();
                    });
            });
    }
}

class SuperView extends Plugin {
    // { el, parent, nextSibling } records for elements hoisted out of their
    // original view-header into the merged top toolbar — restored on next sync
    // or on unload so we never leave Obsidian's DOM in a weird state.
    movedHeaderEls = [];
    lastEditorValues = new Map(); // filePath: editor text at last seen change
    isApplyingChecklistSort = false;
    minimaps = new Map(); // leafId: Minimap

    async onload() {
        console.log("SuperView loaded");

        await this.loadSettings();
        this.addSettingTab(new SuperViewSettingTab(this));

        this.debouncedRerenderActiveMinimap = debounce(
            () => this.rerenderActiveMinimap(),
            200,
            true
        );

        this.registerEvent(
            this.app.workspace.on("active-leaf-change", (newActiveLeaf) => {
                if (newActiveLeaf?.view?.getViewType() === "markdown") {
                    this.primeEditorValue(newActiveLeaf.view);
                    this.ensureMinimap(newActiveLeaf);
                }
                this.syncMergedHeaders();
            })
        );
        this.registerEvent(
            this.app.workspace.on("layout-change", () => {
                this.cleanupClosedMinimaps();
                this.syncMergedHeaders();
            })
        );
        this.registerEvent(
            this.app.workspace.on("file-open", () => {
                const activeLeaf = this.app.workspace.activeLeaf;
                if (activeLeaf?.view?.getViewType() === "markdown") {
                    this.ensureMinimap(activeLeaf);
                    const mm = this.minimaps.get(activeLeaf.id);
                    mm?.render();
                }
            })
        );
        this.registerEvent(
            this.app.workspace.on("editor-change", (editor, info) => {
                this.maybeSortCompletedCheckboxes(editor, info);
                this.debouncedRerenderActiveMinimap();
            })
        );
        this.app.workspace.onLayoutReady(() => {
            for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
                this.primeEditorValue(leaf.view);
                this.ensureMinimap(leaf);
            }
            this.syncMergedHeaders();
        });
    }

    onunload() {
        if (this.mergedSyncRaf) {
            cancelAnimationFrame(this.mergedSyncRaf);
            this.mergedSyncRaf = 0;
        }
        if (this.mergedSyncTimeout) {
            clearTimeout(this.mergedSyncTimeout);
            this.mergedSyncTimeout = 0;
        }
        this.restoreMergedHeaders();

        for (const mm of this.minimaps.values()) mm.destroy();
        this.minimaps.clear();

        console.log("SuperView unloaded");
    }

    async loadSettings() {
        this.settings = Object.assign(
            {},
            DEFAULT_SETTINGS,
            await this.loadData()
        );
    }

    async saveSettings() {
        await this.saveData(this.settings);
    }

    // --- Minimap orchestration ---

    ensureMinimap(leaf) {
        if (!leaf?.id) return;
        if (this.minimaps.has(leaf.id)) return;
        if (leaf.view?.getViewType() !== "markdown") return;
        // View can fire file-open before its DOM is fully mounted; bail out
        // silently and let the next active-leaf-change/layout-change retry.
        if (!leaf.view?.contentEl) return;
        try {
            const mm = new Minimap(this, leaf);
            this.minimaps.set(leaf.id, mm);
        } catch (e) {
            console.error("SuperView: failed to create minimap", e);
        }
    }

    cleanupClosedMinimaps() {
        const openIds = new Set(
            this.app.workspace.getLeavesOfType("markdown").map((l) => l.id)
        );
        for (const [id, mm] of this.minimaps.entries()) {
            if (!openIds.has(id)) {
                mm.destroy();
                this.minimaps.delete(id);
            }
        }
    }

    rerenderActiveMinimap() {
        const activeLeaf = this.app.workspace.activeLeaf;
        if (!activeLeaf?.id) return;
        this.minimaps.get(activeLeaf.id)?.render();
    }

    // --- Auto-sort completed checkboxes ---

    primeEditorValue(view) {
        const key = view?.file?.path;
        const value = view?.editor?.getValue?.();
        if (key && typeof value === "string") {
            this.lastEditorValues.set(key, value);
        }
    }

    maybeSortCompletedCheckboxes(editor, info) {
        if (this.isApplyingChecklistSort) return;
        if (!this.settings.sortCompletedToTop) return;
        if (typeof editor?.getValue !== "function") return;

        const key = info?.file?.path;
        if (!key) return;

        const nextValue = editor.getValue();
        const previousValue = this.lastEditorValues.get(key);
        this.lastEditorValues.set(key, nextValue);

        if (!previousValue || previousValue === nextValue) return;

        const toggled = findNewlyCheckedLine(previousValue, nextValue);
        if (toggled === null) return;

        const cursor =
            typeof editor.getCursor === "function" ? editor.getCursor() : null;
        const sorted = sortCompletedCheckboxesToTop(nextValue);
        if (!sorted.changed) return;

        this.isApplyingChecklistSort = true;
        try {
            editor.setValue(sorted.text);
            const originalLine = cursor?.line;
            const remappedLine =
                typeof originalLine === "number"
                    ? sorted.lineMap.get(originalLine)
                    : undefined;
            if (
                cursor &&
                typeof remappedLine === "number" &&
                typeof editor.setCursor === "function"
            ) {
                const lineText =
                    typeof editor.getLine === "function"
                        ? editor.getLine(remappedLine) ?? ""
                        : "";
                editor.setCursor({
                    line: remappedLine,
                    ch: Math.min(cursor.ch ?? 0, lineText.length),
                });
            }
            this.lastEditorValues.set(key, sorted.text);
        } finally {
            setTimeout(() => {
                this.isApplyingChecklistSort = false;
            }, 0);
        }
    }

    // --- Merged top toolbar ---
    // Moves back/forward, title, and view-actions from each root tab-container's
    // active leaf's view-header into slots inside its tab-header-container, so
    // Obsidian's two top rows visually collapse into one. CSS hides the now-
    // empty view-header.

    getRootTabsEls() {
        return Array.from(
            document.querySelectorAll(
                ".workspace-split.mod-root .workspace-tabs"
            )
        ).filter((el) => !el.parentElement?.closest(".workspace-tabs"));
    }

    syncMergedHeaders() {
        if (!this.mergedSyncScheduled) {
            this.mergedSyncScheduled = true;
            this.mergedSyncRaf = requestAnimationFrame(() => {
                this.mergedSyncScheduled = false;
                this.mergedSyncRaf = 0;
                this.syncMergedHeadersNow();
            });
        }
        if (this.mergedSyncTimeout) clearTimeout(this.mergedSyncTimeout);
        this.mergedSyncTimeout = setTimeout(() => {
            this.mergedSyncTimeout = 0;
            this.syncMergedHeadersNow();
        }, 300);
    }

    syncMergedHeadersNow() {
        this.restoreMovedHeaderEls();
        for (const tabsEl of this.getRootTabsEls()) {
            this.syncMergedHeaderForTabs(tabsEl);
        }
    }

    syncMergedHeaderForTabs(tabsEl) {
        const headerContainer = tabsEl.querySelector(
            ":scope > .workspace-tab-header-container"
        );
        if (!headerContainer) {
            tabsEl.classList.remove(MERGED_TABS_CLASS, MERGED_SINGLE_TAB_CLASS);
            return;
        }

        const leftSlot = this.ensureHeaderSlot(
            headerContainer,
            MERGED_LEFT_SLOT_CLASS
        );
        const centerSlot = this.ensureHeaderSlot(
            headerContainer,
            MERGED_CENTER_SLOT_CLASS
        );
        const rightSlot = this.ensureHeaderSlot(
            headerContainer,
            MERGED_RIGHT_SLOT_CLASS
        );

        const activeLeafEl = tabsEl.querySelector(
            ".workspace-tab-container > .workspace-leaf.mod-active"
        );
        if (!activeLeafEl) {
            tabsEl.classList.remove(MERGED_TABS_CLASS, MERGED_SINGLE_TAB_CLASS);
            return;
        }

        const viewHeader = activeLeafEl.querySelector(".view-header");
        const navButtons = viewHeader?.querySelector(".view-header-nav-buttons");
        const titleContainer = viewHeader?.querySelector(
            ".view-header-title-container"
        );
        const viewActions = viewHeader?.querySelector(".view-actions");

        if (navButtons) this.moveHeaderElement(navButtons, leftSlot);
        if (titleContainer) this.moveHeaderElement(titleContainer, centerSlot);
        if (viewActions) this.moveHeaderElement(viewActions, rightSlot);

        tabsEl.classList.add(MERGED_TABS_CLASS);

        const tabCount = headerContainer.querySelectorAll(
            ":scope > .workspace-tab-header-container-inner > .workspace-tab-header"
        ).length;
        tabsEl.classList.toggle(MERGED_SINGLE_TAB_CLASS, tabCount <= 1);
    }

    ensureHeaderSlot(headerContainer, className) {
        let slot = headerContainer.querySelector(`:scope > .${className}`);
        if (!slot) {
            slot = document.createElement("div");
            slot.className = className;
            headerContainer.appendChild(slot);
        }
        return slot;
    }

    moveHeaderElement(el, targetSlot) {
        if (el.parentElement === targetSlot) return;
        this.movedHeaderEls.push({
            el,
            parent: el.parentElement,
            nextSibling: el.nextSibling,
        });
        targetSlot.appendChild(el);
    }

    restoreMovedHeaderEls() {
        for (const { el, parent, nextSibling } of this.movedHeaderEls) {
            if (!el) continue;
            try {
                if (parent?.isConnected) {
                    const anchor =
                        nextSibling && nextSibling.parentElement === parent
                            ? nextSibling
                            : null;
                    parent.insertBefore(el, anchor);
                } else if (el.parentElement) {
                    el.parentElement.removeChild(el);
                }
            } catch (_) {
                // swallow — best-effort restore
            }
        }
        this.movedHeaderEls = [];
    }

    restoreMergedHeaders() {
        this.restoreMovedHeaderEls();
        document
            .querySelectorAll(
                `.${MERGED_LEFT_SLOT_CLASS}, .${MERGED_CENTER_SLOT_CLASS}, .${MERGED_RIGHT_SLOT_CLASS}`
            )
            .forEach((el) => el.remove());
        document.querySelectorAll(`.${MERGED_TABS_CLASS}`).forEach((el) => {
            el.classList.remove(MERGED_TABS_CLASS, MERGED_SINGLE_TAB_CLASS);
        });
    }
}

// ------------------------------------------------------------------------
// Minimap — canvas-based document overview in the right gutter.
// Renders headings as legible bands and body text as grey word-blocks.
// Scrolls its canvas internally when the document exceeds the gutter
// height, keeping the viewport highlight aligned with editor scroll.
// ------------------------------------------------------------------------
class Minimap {
    constructor(plugin, leaf) {
        this.plugin = plugin;
        this.leaf = leaf;
        this.view = leaf.view;
        this.contentEl = this.view.contentEl;

        this.containerEl = document.createElement("div");
        this.containerEl.className = "superview-minimap";

        this.canvasWrapper = document.createElement("div");
        this.canvasWrapper.className = "superview-minimap-canvas-wrapper";

        this.canvas = document.createElement("canvas");
        this.canvas.className = "superview-minimap-canvas";
        this.canvasWrapper.appendChild(this.canvas);
        this.containerEl.appendChild(this.canvasWrapper);

        this.highlight = document.createElement("div");
        this.highlight.className = "superview-minimap-highlight";
        this.containerEl.appendChild(this.highlight);

        this.contentEl.classList.add(MINIMAP_HAS_CLASS);
        this.contentEl.appendChild(this.containerEl);

        this.canvasTotalHeight = 0;
        this.minimapWidth = MIN_MINIMAP_WIDTH;
        this._justDragged = false;
        this._dragState = null;

        this._onEditorScroll = this.onEditorScroll.bind(this);
        this._onCanvasClick = this.onCanvasClick.bind(this);
        this._onHighlightMouseDown = this.onHighlightMouseDown.bind(this);
        this._onWheel = this.onWheel.bind(this);
        this._onMouseMove = this.onMouseMove.bind(this);
        this._onMouseUp = this.onMouseUp.bind(this);
        this._onResize = this.onPaneResize.bind(this);

        this.updateMinimapWidth();
        this.attachListeners();
        this.render();
    }

    // Compute minimap width from the current pane width. Publishes via
    // --superview-minimap-width on the contentEl so CSS can size both the
    // minimap container and the scroller's padding-right off one source.
    updateMinimapWidth() {
        const paneW = this.contentEl?.clientWidth || 0;
        const target = paneW * MINIMAP_WIDTH_RATIO;
        const newWidth = Math.round(
            Math.max(
                MIN_MINIMAP_WIDTH,
                Math.min(MAX_MINIMAP_WIDTH, target)
            )
        );
        if (newWidth === this.minimapWidth) return false;
        this.minimapWidth = newWidth;
        this.contentEl.style.setProperty(
            "--superview-minimap-width",
            `${newWidth}px`
        );
        return true;
    }

    onPaneResize() {
        if (this.updateMinimapWidth()) {
            // Width changed — re-render so the canvas updates to the new
            // width. render() also re-runs updateHighlight.
            this.render();
        } else {
            this.updateHighlight();
        }
    }

    attachListeners() {
        const scroller = this.getScroller();
        if (scroller) {
            scroller.addEventListener("scroll", this._onEditorScroll, {
                passive: true,
            });
        }
        this.canvas.addEventListener("click", this._onCanvasClick);
        this.containerEl.addEventListener("wheel", this._onWheel, {
            passive: false,
        });
        this.highlight.addEventListener("mousedown", this._onHighlightMouseDown);
        this.resizeObserver = new ResizeObserver(this._onResize);
        this.resizeObserver.observe(this.contentEl);
    }

    detachListeners() {
        const scroller = this.getScroller();
        if (scroller) {
            scroller.removeEventListener("scroll", this._onEditorScroll);
        }
        this.canvas.removeEventListener("click", this._onCanvasClick);
        this.containerEl.removeEventListener("wheel", this._onWheel);
        this.highlight.removeEventListener("mousedown", this._onHighlightMouseDown);
        document.removeEventListener("mousemove", this._onMouseMove);
        document.removeEventListener("mouseup", this._onMouseUp);
        this.resizeObserver?.disconnect();
    }

    getScroller() {
        return (
            this.contentEl.querySelector(".cm-scroller") ||
            this.contentEl.querySelector(".markdown-preview-view")
        );
    }

    getDocText() {
        return (
            this.view.editor?.getValue?.() ??
            this.view.data ??
            ""
        );
    }

    render() {
        const text = this.getDocText();
        const lines = text.split("\n");

        const lineInfo = [];
        let y = MINIMAP_VERTICAL_PADDING;
        for (const raw of lines) {
            const isHeading = /^#{1,6}\s/.test(raw);
            const h = isHeading
                ? MINIMAP_HEADING_LINE_HEIGHT
                : MINIMAP_BODY_LINE_HEIGHT;
            lineInfo.push({ text: raw, isHeading, y, h });
            y += h;
        }
        const totalH = Math.max(1, y + MINIMAP_VERTICAL_PADDING);

        const dpr = window.devicePixelRatio || 1;
        const cssW = this.minimapWidth;
        const cssH = totalH;
        this.canvas.style.width = `${cssW}px`;
        this.canvas.style.height = `${cssH}px`;
        this.canvas.width = Math.round(cssW * dpr);
        this.canvas.height = Math.round(cssH * dpr);
        this.canvasWrapper.style.width = `${cssW}px`;
        this.canvasWrapper.style.height = `${cssH}px`;

        const ctx = this.canvas.getContext("2d");
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, cssW, cssH);

        for (const info of lineInfo) {
            if (info.isHeading) {
                this.drawHeading(ctx, info, cssW);
            } else if (info.text.trim()) {
                this.drawBodyLine(ctx, info, cssW);
            }
        }

        this.canvasTotalHeight = totalH;
        this.lineInfo = lineInfo;
        this.updateHighlight();
    }

    drawHeading(ctx, info, W) {
        const { text, y, h } = info;
        const m = /^(#{1,6})\s+(.*)$/.exec(text);
        const title = (m ? m[2] : text).trim() || " ";

        ctx.fillStyle = "rgba(255, 255, 255, 0.92)";
        ctx.font = `bold ${Math.max(3, h - 2)}px var(--font-interface, sans-serif)`;
        ctx.textBaseline = "middle";
        ctx.fillText(title, 4, y + h / 2, W - 8);
    }

    drawBodyLine(ctx, info, W) {
        const { text, y, h } = info;
        const leading = text.match(/^\s*/)?.[0].length ?? 0;
        const indentPx = Math.min(leading * 0.6, W / 3);
        const trimmed = text.trim();
        if (!trimmed) return;

        const tokens = tokenizeBodyLine(trimmed);
        const bodyColor = "rgba(200, 200, 200, 0.45)";
        const linkColor = this.getLinkColor();
        let x = 2 + indentPx;
        const blockH = Math.max(1, h - 2);

        for (const token of tokens) {
            const remaining = W - x - 2;
            if (remaining <= 0) break;

            if (token.type === "link") {
                ctx.fillStyle = linkColor;
                const blockW = Math.min(
                    token.text.length * MINIMAP_WORD_WIDTH_PER_CHAR,
                    remaining
                );
                if (blockW > 0) {
                    ctx.fillRect(x, y + 1, blockW, blockH);
                    x += blockW + MINIMAP_WORD_GAP;
                }
            } else {
                ctx.fillStyle = bodyColor;
                const words = token.text.split(/\s+/).filter((w) => w);
                for (const word of words) {
                    const rem = W - x - 2;
                    if (rem <= 0) break;
                    const blockW = Math.min(
                        word.length * MINIMAP_WORD_WIDTH_PER_CHAR,
                        rem
                    );
                    ctx.fillRect(x, y + 1, blockW, blockH);
                    x += blockW + MINIMAP_WORD_GAP;
                }
            }
        }
    }

    getLinkColor() {
        if (this._linkColor) return this._linkColor;
        const style = getComputedStyle(document.documentElement);
        const accent = (style.getPropertyValue("--interactive-accent") || "").trim();
        // Fallback to a green-ish link tint so bracketed tokens remain
        // visually distinct even if the theme variable is empty.
        this._linkColor = accent || "rgba(120, 200, 130, 0.85)";
        return this._linkColor;
    }

    // Map editor scroll → exact top/bottom line → cumulative minimap Y.
    // CM6's lineBlockAtHeight gives pixel-accurate line positions even for
    // virtualized (off-screen) lines because CM maintains a height cache,
    // so this avoids the drift caused by editor headings being taller than
    // body lines. Falls back to linear-in-line-number if the CM API isn't
    // available (e.g., reading mode).
    updateHighlight() {
        const scroller = this.getScroller();
        if (!scroller) return;
        const lineCount = this.lineInfo?.length || 0;
        if (lineCount === 0) return;

        const { scrollTop, scrollHeight, clientHeight } = scroller;
        const displayH = this.containerEl.clientHeight || 1;
        const canvasH = this.canvasTotalHeight || 0;

        const topFracLine = this.editorYToFractionalLine(scrollTop);
        const bottomFracLine = Math.min(
            lineCount,
            this.editorYToFractionalLine(scrollTop + clientHeight)
        );
        const topMinimapY = this.lineNumToMinimapY(topFracLine);
        const bottomMinimapY = this.lineNumToMinimapY(bottomFracLine);
        const highlightH = Math.max(12, bottomMinimapY - topMinimapY);

        const maxEditorScroll = Math.max(1, scrollHeight - clientHeight);
        const progress = Math.min(1, Math.max(0, scrollTop / maxEditorScroll));
        const canvasScroll =
            canvasH > displayH ? progress * (canvasH - displayH) : 0;
        this.canvasWrapper.style.transform = `translateY(${-canvasScroll}px)`;
        this.highlight.style.top = `${topMinimapY - canvasScroll}px`;
        this.highlight.style.height = `${highlightH}px`;
    }

    // editor pixel Y → 0-indexed fractional line number. Uses CM6's exact
    // block heights when available, otherwise linear approximation.
    editorYToFractionalLine(editorY) {
        const cm = this.view?.editor?.cm;
        const lineCount = this.lineInfo?.length || 0;
        if (cm?.lineBlockAtHeight && cm.state?.doc) {
            try {
                const block = cm.lineBlockAtHeight(Math.max(0, editorY));
                const line = cm.state.doc.lineAt(block.from);
                const within =
                    block.height > 0
                        ? Math.max(0, Math.min(1, (editorY - block.top) / block.height))
                        : 0;
                return line.number - 1 + within;
            } catch (_) {
                // fall through
            }
        }
        const scroller = this.getScroller();
        const sh = Math.max(1, scroller?.scrollHeight || 1);
        return (editorY / sh) * lineCount;
    }

    // 0-indexed fractional line number → exact editor scrollTop for the
    // top of that line. Uses CM6's block cache when available.
    fractionalLineToEditorY(lineNum) {
        const cm = this.view?.editor?.cm;
        if (cm?.lineBlockAt && cm.state?.doc) {
            try {
                const total = cm.state.doc.lines;
                const lineNumber = Math.max(
                    1,
                    Math.min(total, Math.floor(lineNum) + 1)
                );
                const line = cm.state.doc.line(lineNumber);
                const block = cm.lineBlockAt(line.from);
                return block.top;
            } catch (_) {
                // fall through
            }
        }
        const scroller = this.getScroller();
        const lineCount = this.lineInfo?.length || 1;
        return (lineNum / lineCount) * (scroller?.scrollHeight || 0);
    }

    lineNumToMinimapY(lineNum) {
        const info = this.lineInfo;
        if (!info || info.length === 0) return 0;
        const maxIdx = info.length - 1;
        if (lineNum <= 0) return info[0].y;
        if (lineNum >= maxIdx) {
            const last = info[maxIdx];
            return last.y + last.h;
        }
        const idx = Math.floor(lineNum);
        const frac = lineNum - idx;
        return info[idx].y + info[idx].h * frac;
    }

    minimapYToLineNum(minimapY) {
        const info = this.lineInfo;
        if (!info || info.length === 0) return 0;
        if (minimapY <= info[0].y) return 0;
        const last = info[info.length - 1];
        if (minimapY >= last.y + last.h) return info.length;
        let lo = 0;
        let hi = info.length - 1;
        while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            const row = info[mid];
            if (minimapY < row.y) hi = mid - 1;
            else if (minimapY >= row.y + row.h) lo = mid + 1;
            else return mid + (minimapY - row.y) / row.h;
        }
        return lo;
    }

    onEditorScroll() {
        this.updateHighlight();
    }

    onCanvasClick(e) {
        if (this._justDragged) {
            this._justDragged = false;
            return;
        }
        const target = this.clickYToEditorScrollTop(e.clientY);
        if (target == null) return;
        this.scrollEditorTo(target);
    }

    // Convert a screen-space Y inside the minimap container to a target
    // editor scrollTop. Inverse of updateHighlight: minimap Y → fractional
    // line → CM6 block position (exact). Accounts for the canvas's current
    // vertical offset since the canvas is translated upward when the doc
    // exceeds the gutter.
    clickYToEditorScrollTop(clientY) {
        const scroller = this.getScroller();
        const lineCount = this.lineInfo?.length || 0;
        if (!scroller || lineCount === 0) return null;
        const rect = this.containerEl.getBoundingClientRect();
        const yInContainer = clientY - rect.top;

        const displayH = this.containerEl.clientHeight || 1;
        const canvasH = this.canvasTotalHeight || 0;

        let canvasScroll = 0;
        if (canvasH > displayH) {
            const { scrollTop, scrollHeight, clientHeight } = scroller;
            const maxEditorScroll = Math.max(1, scrollHeight - clientHeight);
            const progress = Math.min(1, Math.max(0, scrollTop / maxEditorScroll));
            canvasScroll = progress * (canvasH - displayH);
        }
        const absY = yInContainer + canvasScroll;
        const lineNum = this.minimapYToLineNum(absY);
        const editorY = this.fractionalLineToEditorY(lineNum);

        const maxEditorScroll = Math.max(
            0,
            scroller.scrollHeight - scroller.clientHeight
        );
        // Center the clicked line in the editor viewport (Xcode behavior).
        const halfViewport = scroller.clientHeight / 2;
        return Math.min(
            maxEditorScroll,
            Math.max(0, editorY - halfViewport)
        );
    }

    scrollEditorTo(scrollTop) {
        const scroller = this.getScroller();
        if (!scroller) return;
        scroller.scrollTop = scrollTop;
    }

    onHighlightMouseDown(e) {
        e.preventDefault();
        e.stopPropagation();
        const scroller = this.getScroller();
        if (!scroller) return;

        this._dragState = {
            startClientY: e.clientY,
            startScrollTop: scroller.scrollTop,
            // Pixel ratio: moving the highlight 1px on screen corresponds to
            // (editor scrollHeight / canvasTotalHeight) editor pixels.
            scale:
                this.canvasTotalHeight > 0
                    ? scroller.scrollHeight / this.canvasTotalHeight
                    : 1,
        };
        this.highlight.classList.add("dragging");
        document.addEventListener("mousemove", this._onMouseMove);
        document.addEventListener("mouseup", this._onMouseUp);
    }

    onMouseMove(e) {
        if (!this._dragState) return;
        const scroller = this.getScroller();
        if (!scroller) return;
        const dy = e.clientY - this._dragState.startClientY;
        const editorDy = dy * this._dragState.scale;
        scroller.scrollTop = this._dragState.startScrollTop + editorDy;
        this._justDragged = true;
    }

    onMouseUp() {
        if (!this._dragState) return;
        this.highlight.classList.remove("dragging");
        this._dragState = null;
        document.removeEventListener("mousemove", this._onMouseMove);
        document.removeEventListener("mouseup", this._onMouseUp);
    }

    onWheel(e) {
        // Forward the wheel to the editor instead of letting it scroll the
        // minimap container (which would decouple the two views).
        e.preventDefault();
        const scroller = this.getScroller();
        if (!scroller) return;
        scroller.scrollTop += e.deltaY;
    }

    destroy() {
        this.detachListeners();
        this.containerEl.remove();
        this.contentEl?.classList.remove(MINIMAP_HAS_CLASS);
    }
}

module.exports = {
    default: SuperView,
};

// --- Minimap body-line tokenizer ---
// Splits a body line into runs of normal text and "link" tokens so the
// minimap can color bracketed segments (internal links, wikilinks, inline
// references) differently from plain prose. Task checkboxes `[ ]` / `[x]`
// are intentionally treated as normal tokens so they don't paint green.
function tokenizeBodyLine(text) {
    const tokens = [];
    const re = /(\[\[[^\]]+\]\])|(\[[^\]]+\](?:\([^)]*\))?)/g;
    let lastIdx = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
        const start = m.index;
        const end = start + m[0].length;
        if (start > lastIdx) {
            tokens.push({ type: "normal", text: text.substring(lastIdx, start) });
        }
        const inner = m[0].replace(/^\[+/, "").replace(/\](?:\([^)]*\))?\]?$/, "");
        if (/^[ xX]$/.test(inner)) {
            tokens.push({ type: "normal", text: m[0] });
        } else {
            tokens.push({ type: "link", text: m[0] });
        }
        lastIdx = end;
    }
    if (lastIdx < text.length) {
        tokens.push({ type: "normal", text: text.substring(lastIdx) });
    }
    return tokens;
}

// --- Checkbox auto-sort helpers ---

const CHECKBOX_LINE_RE = /^([ \t]*)([-*+])\s+\[([^\]])\](.*)$/;

function parseCheckboxLine(text) {
    if (typeof text !== "string") return null;
    const m = text.match(CHECKBOX_LINE_RE);
    if (!m) return null;
    const marker = m[3];
    return {
        indent: m[1].length,
        bullet: m[2],
        marker,
        checked: marker === "x" || marker === "X",
        body: m[4],
    };
}

function getLineIndent(text) {
    if (typeof text !== "string") return 0;
    const m = text.match(/^[ \t]*/);
    return m ? m[0].length : 0;
}

function isCheckboxLine(text) {
    return CHECKBOX_LINE_RE.test(text ?? "");
}

function isCheckedCheckbox(text) {
    const parsed = parseCheckboxLine(text);
    return parsed ? parsed.checked : false;
}

// Returns the index of the line that went from unchecked to checked, or null.
// Requires an exact line-count match so unrelated edits don't mis-trigger.
function findNewlyCheckedLine(previousValue, nextValue) {
    const prevLines = previousValue.split("\n");
    const nextLines = nextValue.split("\n");
    if (prevLines.length !== nextLines.length) return null;

    for (let i = 0; i < prevLines.length; i++) {
        const p = parseCheckboxLine(prevLines[i]);
        const n = parseCheckboxLine(nextLines[i]);
        if (!p || !n) continue;
        if (
            p.indent === n.indent &&
            p.bullet === n.bullet &&
            p.body === n.body &&
            !p.checked &&
            n.checked
        ) {
            return i;
        }
    }
    return null;
}

function sortCompletedCheckboxesToTop(value) {
    const originalLines = value
        .split("\n")
        .map((text, originalIndex) => ({ text, originalIndex }));
    const sortedLines = sortChecklistBlock(originalLines);
    const text = sortedLines.map((line) => line.text).join("\n");
    return {
        changed: text !== value,
        text,
        lineMap: new Map(
            sortedLines.map((line, newIndex) => [line.originalIndex, newIndex])
        ),
    };
}

// Walk lines. Whenever we hit a run of same-indent checkbox items, stable-sort
// them (checked first). Each "item" carries its indented sub-lines with it, and
// those sub-lines are sorted recursively so nested lists sort within their own
// indent level, not the document.
function sortChecklistBlock(lines) {
    const result = [];
    let i = 0;

    while (i < lines.length) {
        if (!isCheckboxLine(lines[i].text)) {
            result.push(lines[i]);
            i += 1;
            continue;
        }

        const indent = getLineIndent(lines[i].text);
        const items = [];
        while (
            i < lines.length &&
            isCheckboxLine(lines[i].text) &&
            getLineIndent(lines[i].text) === indent
        ) {
            const end = findChecklistItemEnd(lines, i, indent);
            const [head, ...tail] = lines.slice(i, end);
            const sortedTail = tail.length ? sortChecklistBlock(tail) : [];
            items.push({
                checked: isCheckedCheckbox(head.text),
                order: items.length,
                lines: [head, ...sortedTail],
            });
            i = end;
        }

        items.sort(
            (a, b) =>
                Number(b.checked) - Number(a.checked) || a.order - b.order
        );
        for (const item of items) result.push(...item.lines);
    }

    return result;
}

// An item owns all following lines that are more-indented than its head. Blank
// lines are only absorbed when a more-indented non-blank line follows; otherwise
// a blank line ends the item (and breaks the block).
function findChecklistItemEnd(lines, startIndex, indent) {
    let i = startIndex + 1;
    while (i < lines.length) {
        const text = lines[i].text;
        if (!text.trim()) {
            let j = i + 1;
            while (j < lines.length && !lines[j].text.trim()) j += 1;
            if (j < lines.length && getLineIndent(lines[j].text) > indent) {
                i = j;
                continue;
            }
            break;
        }
        if (getLineIndent(text) <= indent) break;
        i += 1;
    }
    return i;
}
