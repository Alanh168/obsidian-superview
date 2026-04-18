const { Plugin } = require("obsidian");

const MERGED_TABS_CLASS = "superview-top-toolbar";
const MERGED_SINGLE_TAB_CLASS = "superview-single-tab";
const MERGED_LEFT_SLOT_CLASS = "superview-top-toolbar-left-slot";
const MERGED_CENTER_SLOT_CLASS = "superview-top-toolbar-center-slot";
const MERGED_RIGHT_SLOT_CLASS = "superview-top-toolbar-right-slot";

class SuperView extends Plugin {
    // { el, parent, nextSibling } records for elements hoisted out of their
    // original view-header into the merged top toolbar — restored on next sync
    // or on unload so we never leave Obsidian's DOM in a weird state.
    movedHeaderEls = [];

    async onload() {
        console.log("SuperView loaded");

        this.registerEvent(
            this.app.workspace.on("active-leaf-change", () => {
                this.syncMergedHeaders();
            })
        );
        this.registerEvent(
            this.app.workspace.on("layout-change", () => {
                this.syncMergedHeaders();
            })
        );
        this.app.workspace.onLayoutReady(() => {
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
