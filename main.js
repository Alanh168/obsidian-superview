const { Plugin } = require("obsidian");

class SuperView extends Plugin {
    async onload() {
        console.log("SuperView loaded");
    }

    onunload() {
        console.log("SuperView unloaded");
    }
}

module.exports = {
    default: SuperView,
};
