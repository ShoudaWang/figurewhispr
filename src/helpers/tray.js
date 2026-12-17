const { Tray, Menu, nativeImage, app, systemPreferences } = require("electron");
const path = require("path");
const fs = require("fs");
const debugLogger = require("./debugLogger");
const { i18nMain } = require("./i18nMain");
const { windowsTrayIdentity } = require("../../package.json");
const {
  TRAY_STATUS,
  TRAY_STATUS_COLORS,
  resolveTrayStatus,
  drawStatusBadge,
} = require("./trayStatusIcon");

// Badged icons are drawn at this size and scaled down by the OS.
const STATUS_ICON_SIZE = 32;
// macOS draws template icons in one color, so the status rides beside the icon.
const MACOS_STATUS_TITLES = Object.freeze({
  [TRAY_STATUS.LISTENING]: "🔴",
  [TRAY_STATUS.PROCESSING]: "🟠",
  [TRAY_STATUS.MEETING]: "🟣",
});

// Permanent identity for signed production Windows builds; keep across releases.
// Windows binds an unsigned executable's GUID to its path, so only builds from the
// signed config, which sets windowsTrayIdentity, may use it.
const WINDOWS_PRODUCTION_TRAY_GUID = "9afd9bd5-53da-42ef-8334-6e2b494c66fe";

// macOS saves the menu-bar position under this GUID, so changing it resets every
// user's placement. Electron lowercases the GUID before handing it to macOS, so
// it stays lowercase here or the position key below matches no item.
const MACOS_TRAY_GUID = "eb809902-04b5-5b08-b12a-f81d6f27e185";
const MACOS_TRAY_POSITION_KEY = `NSStatusItem Preferred Position ${MACOS_TRAY_GUID}`;

class TrayManager {
  constructor() {
    this.tray = null;
    this.mainWindow = null;
    this.controlPanelWindow = null;
    this.windowManager = null;
    this.attachedControlPanels = new WeakSet();
    this.baseIcon = null;
    this.statusIcons = new Map();
    // A new tray is created with the plain icon.
    this.shownStatus = TRAY_STATUS.IDLE;
  }

  setWindows(mainWindow, controlPanelWindow) {
    this.mainWindow = mainWindow;
    this.controlPanelWindow = controlPanelWindow;

    if (this.mainWindow) {
      this.mainWindow.on("show", () => this.updateTrayMenu?.());
      this.mainWindow.on("hide", () => this.updateTrayMenu?.());
      this.mainWindow.on("minimize", () => this.updateTrayMenu?.());
      this.mainWindow.on("restore", () => this.updateTrayMenu?.());
    }

    if (this.controlPanelWindow) {
      this.attachControlPanelListeners(this.controlPanelWindow);
    }

    this.updateTrayMenu?.();
  }

  setWindowManager(windowManager) {
    this.windowManager = windowManager;
  }

  setCreateControlPanelCallback(callback) {
    this.createControlPanelCallback = callback;
  }

  attachControlPanelListeners(window) {
    if (!window || this.attachedControlPanels.has(window)) {
      return;
    }

    this.attachedControlPanels.add(window);

    window.on("show", () => {
      this.updateTrayMenu?.();
    });

    window.on("hide", () => {
      this.updateTrayMenu?.();
    });

    window.on("minimize", () => {
      this.updateTrayMenu?.();
    });

    window.on("restore", () => {
      this.updateTrayMenu?.();
    });

    window.on("destroyed", () => {
      this.controlPanelWindow = null;
      this.updateTrayMenu?.();
    });
  }

  syncControlPanelWindow() {
    if (this.windowManager) {
      this.controlPanelWindow = this.windowManager.controlPanelWindow || this.controlPanelWindow;
    }
    this.attachControlPanelListeners(this.controlPanelWindow);
    return this.controlPanelWindow;
  }

  isControlPanelVisible() {
    const win = this.syncControlPanelWindow();
    return !!win && !win.isDestroyed() && win.isVisible() && !win.isMinimized();
  }

  // On Linux a window parked on another workspace still reports as visible, so
  // the first click hides it and the next re-shows it on the current workspace.
  async toggleControlPanelFromTray() {
    if (this.isControlPanelVisible()) {
      this.windowManager?.hideControlPanelToTray();
      return;
    }

    await this.showControlPanelFromTray();
  }

  async showControlPanelFromTray() {
    try {
      this.syncControlPanelWindow();

      if (this.controlPanelWindow && !this.controlPanelWindow.isDestroyed()) {
        this.windowManager.showControlPanel();
        if (this.controlPanelWindow.webContents.isCrashed()) {
          this.controlPanelWindow.webContents.reload();
        }
        return;
      }

      if (this.createControlPanelCallback) {
        await this.createControlPanelCallback();
        this.syncControlPanelWindow();
        this.windowManager.showControlPanel();
        return;
      }

      debugLogger.error("No control panel callback available", undefined, "tray");
    } catch (error) {
      debugLogger.error("Failed to open control panel", { error: error?.message }, "tray");
    }
  }

  async createTray() {
    try {
      const trayIcon = await this.loadTrayIcon();
      if (!trayIcon || trayIcon.isEmpty()) {
        debugLogger.error("Failed to load tray icon", undefined, "tray");
        return;
      }
      this.baseIcon = trayIcon;

      if (process.platform === "darwin") {
        // The position key is an undocumented AppKit default, so placement is best
        // effort. Position 0 starts the icon as far right as macOS allows, beside
        // the system icons. A registered default only fills in for a missing value,
        // so once the user drags the icon, their saved position wins.
        systemPreferences.registerDefaults({ [MACOS_TRAY_POSITION_KEY]: 0 });
        this.tray = new Tray(trayIcon, MACOS_TRAY_GUID);
        this.tray.setIgnoreDoubleClickEvents(true);
      } else if (
        process.platform === "win32" &&
        process.env.OPENWHISPR_CHANNEL === "production" &&
        windowsTrayIdentity === true
      ) {
        // Other channels have their own profile and single-instance lock, so they can
        // run beside production and must not claim its GUID.
        this.tray = new Tray(trayIcon, WINDOWS_PRODUCTION_TRAY_GUID);
      } else {
        this.tray = new Tray(trayIcon);
      }

      this.updateTrayMenu();
      this.setupTrayEventHandlers();
    } catch (error) {
      debugLogger.error("Error creating tray icon", { error: error.message }, "tray");
    }
  }

  async loadTrayIcon() {
    const platform = process.platform;
    const isDevelopment = process.env.NODE_ENV === "development";

    const candidatePaths = [];

    if (platform === "darwin") {
      if (isDevelopment) {
        candidatePaths.push(path.join(__dirname, "..", "assets", "iconTemplate@3x.png"));
      } else {
        candidatePaths.push(
          path.join(process.resourcesPath, "src", "assets", "iconTemplate@3x.png"),
          path.join(process.resourcesPath, "assets", "iconTemplate@3x.png"),
          path.join(
            process.resourcesPath,
            "app.asar.unpacked",
            "src",
            "assets",
            "iconTemplate@3x.png"
          ),
          path.join(__dirname, "..", "..", "src", "assets", "iconTemplate@3x.png"),
          path.join(app.getAppPath(), "src", "assets", "iconTemplate@3x.png")
        );
      }
    } else {
      const fileName = platform === "win32" ? "icon.ico" : "icon.png";
      if (isDevelopment) {
        candidatePaths.push(
          path.join(__dirname, "..", "assets", fileName),
          path.join(__dirname, "..", "assets", "icon.png")
        );
      } else {
        candidatePaths.push(
          path.join(process.resourcesPath, "src", "assets", fileName),
          path.join(process.resourcesPath, "assets", fileName),
          path.join(process.resourcesPath, "app.asar.unpacked", "src", "assets", fileName),
          path.join(__dirname, "..", "..", "src", "assets", fileName),
          path.join(app.getAppPath(), "src", "assets", fileName)
        );
      }
    }

    for (const testPath of candidatePaths) {
      try {
        if (fs.existsSync(testPath)) {
          const icon = nativeImage.createFromPath(testPath);
          if (icon && !icon.isEmpty()) {
            if (platform === "darwin") {
              icon.setTemplateImage(true);
            }
            debugLogger.debug("Using tray icon", { path: testPath }, "tray");
            return icon;
          }
        }
      } catch (error) {
        debugLogger.error(
          "Error checking tray icon path",
          { path: testPath, error: error.message },
          "tray"
        );
      }
    }

    debugLogger.error("Could not find tray icon in any expected location", undefined, "tray");
    return this.createFallbackIcon();
  }

  createFallbackIcon() {
    try {
      // Create a simple 16x16 PNG icon programmatically
      const { createCanvas } = require("canvas");
      const canvas = createCanvas(16, 16);
      const ctx = canvas.getContext("2d");

      ctx.fillStyle = "#000000";
      ctx.beginPath();
      ctx.arc(8, 8, 6, 0, 2 * Math.PI);
      ctx.fill();

      const buffer = canvas.toBuffer("image/png");
      const fallbackIcon = nativeImage.createFromBuffer(buffer);
      debugLogger.info("Created fallback tray icon", undefined, "tray");
      return fallbackIcon;
    } catch (fallbackError) {
      debugLogger.warn("Canvas not available, creating minimal fallback icon", undefined, "tray");
      // Create a minimal 16x16 black square PNG as fallback
      const pngData = Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44,
        0x52, 0x00, 0x00, 0x00, 0x10, 0x00, 0x00, 0x00, 0x10, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90,
        0x91, 0x68, 0x36, 0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41, 0x54, 0x28, 0x53, 0x63, 0x08,
        0x05, 0x00, 0x00, 0x02, 0x00, 0x01, 0xe5, 0x27, 0xde, 0xfc, 0x00, 0x00, 0x00, 0x00, 0x49,
        0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
      ]);

      const fallbackIcon = nativeImage.createFromBuffer(pngData);
      debugLogger.info("Created minimal fallback tray icon", undefined, "tray");
      return fallbackIcon;
    }
  }

  buildContextMenuTemplate() {
    const dictationVisible = this.windowManager?.isDictationPanelVisible?.() ?? false;
    const dictating = this.windowManager?.isDictating?.() ?? false;

    return [
      {
        label: dictating
          ? i18nMain.t("app.commandMenu.stopListening")
          : i18nMain.t("app.commandMenu.startListening"),
        click: () =>
          dictating
            ? this.windowManager?.sendStopDictation()
            : this.windowManager?.sendStartDictation(),
      },
      {
        label: i18nMain.t("app.commandMenu.askAssistant"),
        click: () => this.windowManager?.openAgentWindow(),
      },
      {
        // Starts in the main process, like the meeting hotkey, which refuses
        // it under policy; the pill's menu hides it then, the tray disables it.
        label: i18nMain.t("app.commandMenu.startMeetingRecording"),
        enabled: !this.windowManager?.getMeetingRecordingRefusal?.(),
        click: () => this.windowManager?.startManualMeeting(),
      },
      { type: "separator" },
      {
        label: dictationVisible
          ? i18nMain.t("tray.toggleDictation.hide")
          : i18nMain.t("tray.toggleDictation.show"),
        click: () => {
          if (!this.windowManager) return;
          if (this.windowManager.isDictationPanelVisible()) {
            this.windowManager.hideDictationPanel();
          } else {
            this.windowManager.showDictationPanel({ focus: true, reposition: true });
          }
          this.updateTrayMenu();
        },
      },
      {
        // A monitor change can leave the pill off every screen while it still
        // counts as shown, so Show/Hide alone can't bring it back.
        label: i18nMain.t("tray.moveDictationHere"),
        click: () => {
          if (this.windowManager?.bringDictationPanelToCursorDisplay?.()) this.updateTrayMenu();
        },
      },
      {
        label: this.isControlPanelVisible()
          ? i18nMain.t("tray.hideControlPanel")
          : i18nMain.t("tray.openControlPanel"),
        click: () => {
          void this.toggleControlPanelFromTray();
        },
      },
      { type: "separator" },
      {
        label: i18nMain.t("tray.quit"),
        click: () => {
          debugLogger.info("Quitting app via tray menu", undefined, "tray");
          app.quit();
        },
      },
    ];
  }

  updateTrayMenu() {
    if (!this.tray) return;

    const contextMenu = Menu.buildFromTemplate(this.buildContextMenuTemplate());
    this.tray.setContextMenu(contextMenu);
    this.updateTrayStatus();
  }

  getTrayStatus() {
    return this.windowManager?.getTrayStatus?.() ?? resolveTrayStatus();
  }

  // The icon and tooltip say whether the app is listening, processing or
  // recording a meeting, so the state shows even with the pill hidden.
  updateTrayStatus() {
    if (!this.tray) return;
    const status = this.getTrayStatus();
    const tooltip =
      status === TRAY_STATUS.IDLE
        ? i18nMain.t("tray.tooltip")
        : `${i18nMain.t("tray.tooltip")} (${i18nMain.t(`tray.status.${status}`)})`;
    this.tray.setToolTip(tooltip);
    if (status === this.shownStatus) return;
    this.shownStatus = status;

    if (process.platform === "darwin") {
      this.tray.setTitle(MACOS_STATUS_TITLES[status] ?? "");
      return;
    }
    const image = this.getStatusIcon(status);
    if (image) this.tray.setImage(image);
  }

  getStatusIcon(status) {
    if (!this.baseIcon) return null;
    if (status === TRAY_STATUS.IDLE) return this.baseIcon;
    if (this.statusIcons.has(status)) return this.statusIcons.get(status);
    let icon = null;
    try {
      const size = STATUS_ICON_SIZE;
      const base = this.baseIcon.resize({ width: size, height: size, quality: "best" });
      const bitmap = drawStatusBadge(base.toBitmap(), size, TRAY_STATUS_COLORS[status]);
      icon = nativeImage.createFromBitmap(bitmap, { width: size, height: size });
    } catch (error) {
      debugLogger.warn(
        "Could not draw tray status icon",
        { status, error: error?.message },
        "tray"
      );
    }
    // A failed draw keeps the plain icon; the tooltip still says the status.
    this.statusIcons.set(status, icon ?? this.baseIcon);
    return this.statusIcons.get(status);
  }

  setupTrayEventHandlers() {
    if (!this.tray) {
      return;
    }

    if (process.platform !== "darwin") {
      this.tray.on("click", () => {
        void this.toggleControlPanelFromTray();
      });
    }

    this.tray.on("destroyed", () => {
      debugLogger.debug("Tray icon destroyed", undefined, "tray");
      this.tray = null;
    });
  }
}

module.exports = TrayManager;
