const { Plugin, PluginSettingTab, Setting } = require("obsidian");

const MERGED_TABS_CLASS = "superview-top-toolbar";
const MERGED_SINGLE_TAB_CLASS = "superview-single-tab";
const MERGED_LEFT_SLOT_CLASS = "superview-top-toolbar-left-slot";
const MERGED_CENTER_SLOT_CLASS = "superview-top-toolbar-center-slot";
const MERGED_RIGHT_SLOT_CLASS = "superview-top-toolbar-right-slot";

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

    async onload() {
        console.log("SuperView loaded");

        await this.loadSettings();
        this.addSettingTab(new SuperViewSettingTab(this));

        this.registerEvent(
            this.app.workspace.on("active-leaf-change", (newActiveLeaf) => {
                if (newActiveLeaf?.view?.getViewType() === "markdown") {
                    this.primeEditorValue(newActiveLeaf.view);
                }
                this.syncMergedHeaders();
            })
        );
        this.registerEvent(
            this.app.workspace.on("layout-change", () => {
                this.syncMergedHeaders();
            })
        );
        this.registerEvent(
            this.app.workspace.on("editor-change", (editor, info) => {
                this.maybeSortCompletedCheckboxes(editor, info);
            })
        );
        this.app.workspace.onLayoutReady(() => {
            for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
                this.primeEditorValue(leaf.view);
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
            // Preserve where the USER's cursor was — not the toggled item's
            // new home. setValue resets the cursor to (0,0), so without this
            // the cursor would jump every time a box is checked.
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
        // Top-level .workspace-tabs under the main editor area only (skip
        // nested tabs-in-tabs setups to avoid double-syncing).
        return Array.from(
            document.querySelectorAll(
                ".workspace-split.mod-root .workspace-tabs"
            )
        ).filter((el) => !el.parentElement?.closest(".workspace-tabs"));
    }

    syncMergedHeaders() {
        // Defer to the next animation frame so DOM updates from the triggering
        // event (tab close, leaf swap) have settled — otherwise the tab-count
        // query can read a stale count and miss the single-tab transition.
        if (!this.mergedSyncScheduled) {
            this.mergedSyncScheduled = true;
            this.mergedSyncRaf = requestAnimationFrame(() => {
                this.mergedSyncScheduled = false;
                this.mergedSyncRaf = 0;
                this.syncMergedHeadersNow();
            });
        }
        // Obsidian animates tab removal, so the just-closed header can still
        // be in the DOM on the next frame. Without this re-sync the tab count
        // reads stale and single-tab mode fails to reapply when closing the
        // second tab.
        if (this.mergedSyncTimeout) clearTimeout(this.mergedSyncTimeout);
        this.mergedSyncTimeout = setTimeout(() => {
            this.mergedSyncTimeout = 0;
            this.syncMergedHeadersNow();
        }, 300);
    }

    syncMergedHeadersNow() {
        // Put everything back to where it came from first, then re-hoist based
        // on the current DOM. Simpler than diffing and keeps the state clean
        // when tabs open/close or leaves swap panes.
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

        // Tab count drives whether the center slot's title or the tab strip
        // is shown — CSS handles the swap.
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
                    // Original leaf is gone; detach so the orphan doesn't
                    // stay visible in the merged slot.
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

module.exports = {
    default: SuperView,
};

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
