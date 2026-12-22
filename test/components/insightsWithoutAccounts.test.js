const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

const SIGNED_OUT_HOOKS = {
  "/hooks/useAuth": `export const useAuth = () => ({ isLoaded: true, isSignedIn: false, user: null });`,
  "/hooks/useHotkey": `export const useHotkey = () => ({ hotkey: "F8" });`,
  "/hooks/useSettings": `
    export const useSettings = () => ({ dataRetentionEnabled: true, insightsSyncEnabled: false });
  `,
  "/hooks/useInsightsSyncOptIn": `
    export const useInsightsSyncOptIn = () => ({
      canToggleSync: false,
      enableInsightsSync: async () => false,
      optInDialog: null,
      syncAllowedByPolicy: true,
      unclaimedCount: 0,
    });
  `,
  "/services/SyncService": `export const syncService = {};`,
  "/services/AnalyticsService": `
    export const getAccountAnalyticsSummary = async () => null;
    export const subscribeToAnalyticsRefresh = () => () => {};
  `,
};

async function renderInsights(t, accounts) {
  const previous = process.env.VITE_ENABLE_OPENWHISPR_ACCOUNTS;
  process.env.VITE_ENABLE_OPENWHISPR_ACCOUNTS = accounts;
  t.after(() => {
    if (previous === undefined) delete process.env.VITE_ENABLE_OPENWHISPR_ACCOUNTS;
    else process.env.VITE_ENABLE_OPENWHISPR_ACCOUNTS = previous;
  });
  installBrowserGlobals(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-insights-",
    mockModules: SIGNED_OUT_HOOKS,
  });
  const { default: InsightsView } = await vite.ssrLoadModule("/components/InsightsView.tsx");
  return renderToStaticMarkup(React.createElement(InsightsView, { onSignIn() {} }));
}

test("without OpenWhispr accounts, Insights is only the user's own usage", async (t) => {
  const markup = await renderInsights(t, "false");

  assert.ok(markup.includes("Words spoken"));
  assert.ok(markup.includes("On this device"));
  assert.doesNotMatch(markup, /role="tab"/);
  assert.doesNotMatch(markup, /leaderboard/i);
});

test("a build with accounts keeps the Leaderboard tab", async (t) => {
  const markup = await renderInsights(t, "true");

  assert.equal(markup.match(/role="tab"/g)?.length, 2);
  assert.ok(markup.includes("Leaderboard"));
});

test("Settings lists the leaderboard switch only with accounts", () => {
  const settings = fs
    .readFileSync(path.join(__dirname, "../../src/components/SettingsPage.tsx"), "utf8")
    .replace(/\r\n/g, "\n");
  assert.match(
    settings,
    /\{ACCOUNTS_ENABLED && \(\s*<SettingsPanelRow>\s*<SettingsRow\s*label=\{t\("insights\.leaderboard\.title"\)\}/
  );
});
