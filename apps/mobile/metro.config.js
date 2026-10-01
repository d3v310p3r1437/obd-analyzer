// Expo configures Metro for the pnpm monorepo automatically (SDK 52+). The only addition:
// the shared TS packages (packages/*) use ESM-style "./file.js" imports that point at .ts
// sources; Metro does not map .js -> .ts, so retry those imports without the extension.
const path = require("path");
const { getDefaultConfig } = require("expo/metro-config");

const config = getDefaultConfig(__dirname);
const workspacePackages = path.resolve(__dirname, "../../packages") + path.sep;

config.resolver.resolveRequest = (context, moduleName, platform) => {
  const fromWorkspaceTs =
    moduleName.startsWith(".") &&
    moduleName.endsWith(".js") &&
    context.originModulePath.startsWith(workspacePackages) &&
    /\.tsx?$/.test(context.originModulePath);
  if (fromWorkspaceTs) {
    try {
      return context.resolveRequest(context, moduleName, platform);
    } catch {
      return context.resolveRequest(context, moduleName.slice(0, -3), platform);
    }
  }
  return context.resolveRequest(context, moduleName, platform);
};

module.exports = config;
