// The app imports Cavvy's core (../src: the protocol, the timeline) and the GUI's
// pure helpers (../gui/src/lib) straight from the repository, so both front
// ends show the same words. Only this app's node_modules are resolved.
const path = require("path");
const { getDefaultConfig } = require("expo/metro-config");

const root = path.resolve(__dirname, "..");
const config = getDefaultConfig(__dirname);

config.watchFolders = [path.join(root, "src"), path.join(root, "gui", "src", "lib")];
config.resolver.nodeModulesPaths = [path.join(__dirname, "node_modules")];
config.resolver.disableHierarchicalLookup = true;
config.resolver.extraNodeModules = { "@shared": path.join(root, "src", "server") };

module.exports = config;
