const { Plugin, Menu, Notice, addIcon, requestUrl: nativeRequestUrl, TFile } = require("obsidian");
const nodePath = require("path");
const nodeFs = require("fs");
const nodeOs = require("os");
const nodeCrypto = require("crypto");
const { getDefaultEaglePluginsDir, normalizeEagleFolderId } = require("./lib/asset-utils");

const VIEW_TYPE = "eaglebridge-note-assets-view";
const EAGLE_HELPER_PLUGIN_ID = "oe-link-helper";
const EAGLE_HELPER_PLUGIN_VERSION = "0.2.16";
const EAGLE_HELPER_PORTS = Array.from({ length: 8 }, (_, index) => 41598 + index);

function getRequestServiceName(request) {
  const url = String(request && request.url || "");
  if (/127\.0\.0\.1:41(?:59[6-9]|60[0-5])/i.test(url)) return "OE Link 辅助插件";
  if (/:41595(?:\/|$)/.test(url)) return "Eagle API";
  if (/:6060(?:\/|$)/.test(url)) return "OE Link 素材服务";
  return "网络素材服务";
}

async function requestResponse(request, serviceName = getRequestServiceName(request), attempt = 0) {
  let response;
  try {
    response = await nativeRequestUrl(request);
  } catch (error) {
    if (attempt === 0 && String(request && request.method || "GET").toUpperCase() === "GET") {
      await new Promise(resolve => setTimeout(resolve, 160));
      return requestResponse(request, serviceName, 1);
    }
    throw new Error(`${serviceName} request failed: ${error && error.message ? error.message : error}`);
  }
  if (response && Number(response.status) >= 500 && attempt === 0 && String(request && request.method || "GET").toUpperCase() === "GET") {
    await new Promise(resolve => setTimeout(resolve, 160));
    return requestResponse(request, serviceName, 1);
  }
  if (!response || Number(response.status) >= 400) {
    const detail = response && response.text ? String(response.text).slice(0, 240) : "";
    throw new Error(`${serviceName} request failed, status ${response && response.status ? response.status : "unknown"}${detail ? `: ${detail}` : ""}`);
  }
  return response;
}

// Preserve legacy raw-response call sites while putting every request behind
// the same network and HTTP-status error boundary.
const requestUrl = request => requestResponse(request);

const DEFAULT_SETTINGS = {
  language: "auto",
  assetViewMode: "normal",
  assetCardSize: 120,
  assetListRowHeight: 58,
  eagleApiBaseUrl: "http://localhost:41595",
  eagleFolderId: "",
  tagManagementEnabled: true,
  folderManagementEnabled: true,
  autoTagOnRefresh: false,
  autoFolderOnImport: false,
  autoImportAttachments: false,
  importExternalLocalAttachments: false,
  useObsidianFolderTree: false,
  eagleFolderNameTemplate: "{{title}}-{{created}}",
  managedEagleFolders: {},
  // Stable source-to-folder records let a global rebuild rename existing
  // dedicated folders instead of creating a new folder for every rule change.
  managedEagleFoldersBySource: {},
  // Exact Eagle item IDs and managed tags observed for each source document.
  // This lets deletion clean only that document's folder membership safely.
  managedSourceAssetAssociations: {},
  noteIdentityDates: {},
  canvasIdentityDates: {},
  noteTagNameTemplate: "Obsidian-{{title}}-{{created}}",
  canvasTagNameTemplate: "Obsidian-cavs-{{title}}-{{created}}",
  eagleBridgeBaseUrl: "http://localhost:6060",
  eagleBridgeLibraryPaths: [],
  eagleProtocolUrl: "eagle://",
  eagleHelperPluginsDir: getDefaultEaglePluginsDir(),
  trashAfterImport: false,
  autoRefreshReferenceView: false,
  replacementTemplate: "![{filename}]({bridgeUrl})"
};

const {
  normalizeAssetViewMode, buildEagleFolderUrl, formatIdentityDate, normalizeIdentityTitle,
  buildTitleDateIdentity, isIdentityDate, getFileIdentityDate, getStableIdentityDate,
  isObsidianManagedTag, isProbablyMarkdownTableLine, indexToLineCh,
  escapeMarkdownTablePipes, makeMarkdownTableSafeReference, splitList, stripExtension,
  getSourceParentPathFromPath,
  vaultPathBasename, normalizeVaultPath, isInsideEagleLibrary, findEagleFolderById, findEagleFolderWithParentById,
  normalizeFolderName, normalizeCreatedEagleFolder, collectEagleFolderIds, isSupportedSourceFile,
  isExternalLink, isSupportedAttachment, isSupportedCanvasAttachment,
  isPreviewableImage, normalizeCanvasNodeSize, getAssetDisplayName, isLikelySameAssetByName, isLikelySameAssetByAnyName,
  getDuplicateRepairSearchNames, getDuplicateRepairExpectedExtension, uniqueItemsById, mapWithConcurrency,
  getEagleItemMatchSignature, isSameEagleAssetSignature, getAssetExtension, getWikiAttachmentTarget,
  cleanEagleBridgeLabel, sanitizeEagleBridgeEmbedLabel, getInternetAttachmentDisplayName,
  cleanLocalCopyCandidateName, normalizeExtension, parseAttachmentReference,
  cleanAttachmentTarget, cleanExternalAttachmentUrl, stripAttachmentSubpath,
  findMarkdownAttachmentReferences, getAttachmentReferenceSignature, preserveAttachmentDisplaySize,
  getItemTime, getEagleItemId, extractEagleBridgeItemIdFromText, isEagleItemTrashed,
  itemHasEagleFolder, getEagleItemFolderIds, findOriginalFileInEagleInfoDir, replaceEagleBridgeIdsInText,
  readJsonFile, compareVersions,
  getTrashBadgeAnchor, removeTrashBadgesForImage,
  stripInfoSuffix, sleep, normalizeFileUrl, fileUrlToLocalPath, externalLocalPathFromTarget,
  eagleLocalPathToFsPath, safeDecode, escapeRegExp,
  unescapeHtmlAttr
} = require("./lib/asset-utils");

const TRANSLATIONS = require("./lib/translations");
const { EagleItemRepository } = require("./lib/eagle-item-repository");
const { KeyedTaskScheduler } = require("./lib/keyed-task-scheduler");
const { mergeAttachmentReplacements } = require("./lib/attachment-import");
const { chooseInObsidianModal } = require("./lib/choice-modal");
const { EagleBridgeProgressModal } = require("./lib/progress-modal");
const { chooseExportFormat } = require("./lib/export-package-modal");
const {
  parseOeLinkReferences, safeFileName, assignExportNames, rewriteReference, applyReplacements,
  copyPackageFiles, listFiles, writeStoredZip, uniqueDestination
} = require("./lib/export-package");
const { createEagleAssetsSettingTab } = require("./lib/settings-tab");
const { createAttachmentElement, createLivePreviewAttachmentExtension, getAttachmentKind, normalizeLegacyNonImageEmbeds } = require("./lib/live-preview-attachments");
const EagleAssetsSettingTab = createEagleAssetsSettingTab({ DEFAULT_SETTINGS, VIEW_TYPE });

const OE_LINK_ICON = `
<svg class="eaglebridge-menu-icon" viewBox="0 0 226 226" fill="none" aria-hidden="true">
  <path d="M189 72C189 52.1178 172.882 36 153 36H72C52.1178 36 36 52.1177 36 72V153C36 172.882 52.1177 189 72 189H153C172.882 189 189 172.882 189 153" stroke="currentColor" stroke-width="20" stroke-linecap="round"/>
  <path d="M189 73H127C122.029 73 118 77.0294 118 82V143C118 147.971 122.029 152 127 152H189" stroke="currentColor" stroke-width="20" stroke-linecap="round"/>
  <path d="M118 113H189" stroke="currentColor" stroke-width="20" stroke-linecap="round"/>
</svg>`;
const EAGLE_ICON = OE_LINK_ICON;
const EAGLE_COMPANION_ICON = OE_LINK_ICON;

const { createEagleAssetsView } = require("./lib/eagle-assets-view");
const EagleAssetsView = createEagleAssetsView({ VIEW_TYPE, DEFAULT_SETTINGS });

module.exports = class EagleBridgeNoteAssetsPlugin extends Plugin {
  async onload() {
    this.unloaded = false;
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    if (this.unloaded) return;
    this.migrateSettings();
    this.desktopDiagnosticEvents = [];
    this.registerDomEvent(document, "error", event => {
      const target = event && event.target;
      const src = target && target.tagName === "IMG" ? String(target.currentSrc || target.src || "") : "";
      if (/\/images\/[^/?#]+\.info/i.test(src)) {
        this.recordDesktopDiagnosticEvent("image-error", { src, status: "error" });
        this.reportDesktopError("image-preview", new Error("Image could not be loaded."));
      }
    }, true);
    const mediaServiceTimer = setTimeout(() => {
      this.syncCompanionMediaService().catch(error => {
        this.reportDesktopError("media-startup", error);
        console.warn("OE Link media service is not ready:", error);
      });
    }, 800);
    this.register(() => clearTimeout(mediaServiceTimer));
    this.eagleItems = new EagleItemRepository({
      request: request => this.requestEagleApiJson(request),
      getBaseUrl: () => this.settings.eagleApiBaseUrl,
      normalizeId: stripInfoSuffix,
      cacheTtlMs: 1200
    });
    this.autoSyncScheduler = new KeyedTaskScheduler();
    this.trashScanScheduler = new KeyedTaskScheduler();
    this.referenceViewRefreshScheduler = new KeyedTaskScheduler();
    this.semanticModifyScheduler = new KeyedTaskScheduler();
    this.attachmentReferenceSignatures = new Map();
    this.sourceRevealGeneration = 0;
    addIcon("eagle-outline", EAGLE_COMPANION_ICON);
    this.registerView(VIEW_TYPE, leaf => new EagleAssetsView(leaf, this));
    this.registerEditorExtension(createLivePreviewAttachmentExtension(this));

    this.addRibbonIcon("eagle-outline", this.t("ribbonShowAssets"), async () => {
      await this.openReferenceView();
    });

    this.addCommand({
      id: "export-error-log",
      name: this.t("exportErrorLog"),
      callback: () => this.exportDesktopErrorLog()
    });

    this.addCommand({
      id: "open-current-note-eagle-assets",
      name: this.t("cmdShowAssets"),
      callback: async () => this.openReferenceView()
    });

    this.addCommand({
      id: "copy-current-note-eagle-tag",
      name: this.t("cmdCopyTag"),
      callback: async () => {
        const context = await this.getCurrentNoteContext();
        if (!context || !(context.tags && context.tags.length)) return;
        await navigator.clipboard.writeText(context.tags[0]);
        new Notice(this.t("noticeCopiedEagleTag", { tag: context.tags[0] }));
      }
    });

    this.addCommand({
      id: "import-current-note-attachments-to-eagle",
      name: this.t("cmdImportAttachments"),
      callback: async () => this.importCurrentNoteAttachments()
    });

    this.addCommand({
      id: "export-current-note-share-package",
      name: this.t("cmdExportSharePackage"),
      callback: async () => this.exportCurrentNoteSharePackage()
    });

    this.registerEvent(this.app.workspace.on("file-menu", (menu, file) => {
      if (!(file instanceof TFile) || file.extension !== "md") return;
      menu.addItem(item => {
        item.setTitle(this.t("menuExportSharePackage")).setIcon("eagle-outline");
        const submenu = item.setSubmenu();
        submenu.addItem(formatItem => formatItem
          .setTitle(this.t("exportZip"))
          .setIcon("archive")
          .onClick(() => this.exportCurrentNoteSharePackage(file, "zip")));
        submenu.addItem(formatItem => formatItem
          .setTitle(this.t("exportFolder"))
          .setIcon("folder")
          .onClick(() => this.exportCurrentNoteSharePackage(file, "folder")));
        if (typeof item.setSection === "function") item.setSection("export");
        window.setTimeout(() => {
          const itemEl = item.dom;
          const parent = itemEl && itemEl.parentElement;
          const pdfItem = parent && Array.from(parent.children).find(candidate =>
            candidate !== itemEl && /PDF/i.test(candidate.querySelector(".menu-item-title")?.textContent || ""));
          if (pdfItem) pdfItem.after(itemEl);
        }, 0);
      });
    }));

    this.registerEvent(this.app.workspace.on("editor-menu", (menu, editor, view) => {
      if (!this.getImportableAttachmentAtCursor(editor, view)) return;
      menu.addItem(item => item
        .setTitle(this.t("menuImportAttachment"))
        .setIcon("eagle-outline")
        .onClick(async () => {
          await this.importAttachmentAtCursor(editor, view);
        }));
    }));

    this.registerDomEvent(document, "contextmenu", event => {
      this.handleRenderedImageContextMenu(event);
    }, true);
    this.renderedImagePointerDown = null;
    this.suppressRenderedImageClickUntil = 0;
    this.registerDomEvent(document, "click", event => {
      this.handleRenderedImageClick(event);
    }, true);
    this.registerDomEvent(document, "pointerdown", event => {
      this.handleRenderedImagePointerDown(event);
    }, true);
    // Live Preview table cells may swallow the final click event. Pointerup
    // keeps real image clicks working, while drag gestures are filtered out.
    this.registerDomEvent(document, "pointerup", event => {
      this.handleRenderedImagePointerUp(event);
    }, true);
    this.registerEvent(this.app.workspace.on("editor-drop", (event, editor) => {
      this.handleEditorDrop(event, editor).catch(error => {
        console.warn("Failed to handle OE Link editor drop:", error);
        new Notice(`导入 Eagle 素材失败：${error.message || "未知错误"}`);
      });
    }));
    if (document && typeof document.addEventListener === "function") {
      const editorDragOverHandler = event => this.handleEditorDragOver(event);
      document.addEventListener("dragover", editorDragOverHandler, true);
      this.register(() => document.removeEventListener("dragover", editorDragOverHandler, true));
    }

    this.registerMarkdownPostProcessor(el => {
      this.decorateEagleBridgeFileLinks(el);
      this.scheduleTrashStatusScan(el);
    });
    this.knownEagleBridgeItemIdsByFile = new Map();
    this.lastCanvasRename = null;
    this.lastNoteRename = null;
    this.referenceViewRefreshing = false;
    this.referenceViewRefreshQueued = false;
    this.referenceViewOperationDepth = 0;
    this.lastRenderedImageActivation = null;
    const initialActiveFile = this.app.workspace && typeof this.app.workspace.getActiveFile === "function"
      ? this.app.workspace.getActiveFile()
      : null;
    this.lastActiveMarkdownLeaf = null;
    this.rememberActiveMarkdownLeaf(this.app.workspace.activeLeaf);
    this.lastReferenceViewActiveFilePath = initialActiveFile instanceof TFile ? initialActiveFile.path : "";
    if (initialActiveFile instanceof TFile) {
      void this.normalizeLegacyNonImageEagleBridgeEmbeds(initialActiveFile);
      this.rememberAttachmentReferenceSignature(initialActiveFile);
    }
    this.registerEvent(this.app.workspace.on("active-leaf-change", leaf => {
      this.rememberActiveMarkdownLeaf(leaf);
      this.scheduleTrashStatusScan(document);
      this.rememberCurrentFileEagleBridgeIds();
      const activeFile = leaf?.view?.file instanceof TFile
        ? leaf.view.file
        : (this.app.workspace && typeof this.app.workspace.getActiveFile === "function"
          ? this.app.workspace.getActiveFile()
          : null);
      const activePath = activeFile instanceof TFile ? activeFile.path : "";
      if (activePath !== this.lastReferenceViewActiveFilePath) {
        this.lastReferenceViewActiveFilePath = activePath;
        this.scheduleReferenceViewRefresh(null, 0);
      }
    }));
    this.registerEvent(this.app.workspace.on("file-open", async file => {
      if (!(file instanceof TFile)) return;
      const activeFile = this.app.workspace && typeof this.app.workspace.getActiveFile === "function"
        ? this.app.workspace.getActiveFile()
        : null;
      if (!(activeFile instanceof TFile) || activeFile.path !== file.path) return;
      await this.normalizeLegacyNonImageEagleBridgeEmbeds(file);
      this.rememberAttachmentReferenceSignature(file);
      this.lastReferenceViewActiveFilePath = file.path;
      this.scheduleReferenceViewRefresh(null, 0);
    }));
    this.registerEvent(this.app.workspace.on("layout-change", () => {
      this.scheduleTrashStatusScan(document);
    }));
    this.registerEvent(this.app.vault.on("modify", file => {
      this.scheduleSemanticSourceModify(file);
    }));
    this.registerEvent(this.app.vault.on("rename", (file, oldPath) => {
      const previousSignature = this.attachmentReferenceSignatures.get(oldPath);
      this.attachmentReferenceSignatures.delete(oldPath);
      if (previousSignature !== undefined && file instanceof TFile) this.attachmentReferenceSignatures.set(file.path, previousSignature);
      this.invalidateLibraryReferenceSummaries();
      this.rememberNoteRename(file, oldPath);
      this.rememberCanvasRename(file, oldPath);
      this.renameManagedSourceAssetAssociation(file, oldPath).catch(error => {
        console.warn("Failed to migrate Eagle source associations after rename:", error);
      });
      this.syncManagedEagleFolderRename(file, oldPath).catch(error => {
        console.warn("Failed to sync managed Eagle folder rename:", error);
      });
      this.scheduleAutoSyncForModifiedFile(file, "full");
      this.scheduleReferenceViewRefresh(file);
    }));
    this.registerEvent(this.app.vault.on("delete", file => {
      if (file && file.path) this.attachmentReferenceSignatures.delete(file.path);
      this.invalidateLibraryReferenceSummaries();
      this.cleanupDeletedSourceFile(file).catch(error => {
        console.warn("Failed to clean Eagle associations after source deletion:", error);
      });
    }));

    this.addSettingTab(new EagleAssetsSettingTab(this.app, this));
  }

  onunload() {
    this.unloaded = true;
    this.diagnosticErrorNotice?.hide();
    this.cancelReferenceViewRefresh();
    this.autoSyncScheduler && this.autoSyncScheduler.clear();
    this.trashScanScheduler && this.trashScanScheduler.clear();
    this.referenceViewRefreshScheduler && this.referenceViewRefreshScheduler.clear();
    this.semanticModifyScheduler && this.semanticModifyScheduler.clear();
    this.eagleItems && this.eagleItems.clear();
    this.app.workspace.detachLeavesOfType(VIEW_TYPE);
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  getCompanionMediaUrl() {
    return String(this.settings.eagleBridgeBaseUrl || DEFAULT_SETTINGS.eagleBridgeBaseUrl)
      .trim()
      .replace(/\/+$/, "") || DEFAULT_SETTINGS.eagleBridgeBaseUrl;
  }

  getEagleApiUrl(path) {
    const base = String(this.settings.eagleApiBaseUrl || DEFAULT_SETTINGS.eagleApiBaseUrl).trim().replace(/\/+$/, "");
    return /^https?:\/\//i.test(String(path || "")) ? path : `${base}/${String(path || "").replace(/^\/+/, "")}`;
  }

  async detectReachableBaseUrl(candidates, path, serviceName) {
    let lastError = null;
    for (const candidate of [...new Set(candidates.map(value => String(value || "").trim().replace(/\/+$/, "")).filter(Boolean))]) {
      try {
        await requestResponse({ url: `${candidate}/${path.replace(/^\/+/, "")}`, method: "GET", timeout: 2500 }, serviceName);
        return candidate;
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError || new Error(`${serviceName} was not detected.`);
  }

  async detectAndFillEagleApiUrl() {
    const value = await this.detectReachableBaseUrl(
      [this.settings.eagleApiBaseUrl, DEFAULT_SETTINGS.eagleApiBaseUrl],
      "api/application/info",
      "Eagle API"
    );
    this.settings.eagleApiBaseUrl = value;
    await this.saveSettings();
    return value;
  }

  async detectAndFillCompanionMediaUrl() {
    const value = await this.detectReachableBaseUrl(
      [this.settings.eagleBridgeBaseUrl, DEFAULT_SETTINGS.eagleBridgeBaseUrl],
      "health",
      "OE Link media service"
    );
    this.settings.eagleBridgeBaseUrl = value;
    await this.saveSettings();
    return value;
  }

  async detectAndFillEagleHelperPluginsDir() {
    const value = this.resolveEagleHelperPluginsDir();
    this.settings.eagleHelperPluginsDir = value;
    await this.saveSettings();
    return value;
  }

  async detectAndFillEagleLibraryPaths() {
    let detected = [];
    try {
      const body = await this.requestEagleHelperJson("library/current", { method: "GET", timeout: 2500 });
      detected = [String(body && body.data && body.data.path || "").trim()];
    } catch (error) {
      const home = nodeOs.homedir();
      const roots = [...new Set([
        home,
        nodePath.join(home, "OneDrive"),
        process.env.OneDrive,
        process.env.OneDriveConsumer,
        process.env.OneDriveCommercial
      ].filter(Boolean))];
      for (const root of roots) {
        try {
          for (const entry of nodeFs.readdirSync(root, { withFileTypes: true })) {
            if (entry.isDirectory() && /\.library$/i.test(entry.name)) detected.push(nodePath.join(root, entry.name));
          }
        } catch (_) {}
      }
    }
    detected = detected.filter(value => value && /\.library$/i.test(value) && nodeFs.existsSync(value));
    if (!detected.length) throw new Error("未检测到 Eagle .library 素材库路径。");
    const paths = [...new Set([...(this.settings.eagleBridgeLibraryPaths || []), ...detected].filter(Boolean))];
    this.settings.eagleBridgeLibraryPaths = paths;
    await this.saveSettings();
    await this.syncCompanionMediaService();
    return paths;
  }

  async requestJson(request, serviceName) {
    const startedAt = Date.now();
    const details = { src: request.url, method: request.method || "GET", service: serviceName };
    try {
      const response = await requestResponse(request, serviceName);
      const body = response && response.json ? response.json : {};
      if (body && body.status && body.status !== "success") {
        throw new Error(body.message || `${serviceName} returned an error.`);
      }
      this.recordDesktopDiagnosticEvent("request", { ...details, status: "success", elapsedMs: Date.now() - startedAt });
      return body;
    } catch (error) {
      this.recordDesktopDiagnosticEvent("request", { ...details, status: "error", elapsedMs: Date.now() - startedAt, error: error.message || error });
      throw error;
    }
  }

  requestEagleApiJson(request) {
    return this.requestJson(request, "Eagle API");
  }

  async detectEagleHelperBaseUrl() {
    if (this.eagleHelperBaseUrl) return this.eagleHelperBaseUrl;
    if (this.eagleHelperProbeFailedAt && Date.now() - this.eagleHelperProbeFailedAt < 5000) {
      throw new Error(`未检测到 OE Link Helper ${EAGLE_HELPER_PLUGIN_VERSION}。`);
    }
    const results = await Promise.all(EAGLE_HELPER_PORTS.map(async port => {
      const base = `http://127.0.0.1:${port}`;
      try {
        const response = await nativeRequestUrl({ url: `${base}/health`, method: "GET", timeout: 350 });
        const body = response && response.json ? response.json : {};
        return body.status === "success" && body.service === "oe-link-helper"
          && compareVersions(String(body.version || "0.0.0"), EAGLE_HELPER_PLUGIN_VERSION) >= 0
          ? base
          : "";
      } catch (_) {
        return "";
      }
    }));
    const base = results.find(Boolean);
    if (base) {
      this.eagleHelperBaseUrl = base;
      this.eagleHelperProbeFailedAt = 0;
      return base;
    }
    this.eagleHelperProbeFailedAt = Date.now();
    this.recordDesktopDiagnosticEvent("helper-discovery", { status: "error", error: `No compatible Helper on ports ${EAGLE_HELPER_PORTS.join(",")}` });
    throw new Error(`未检测到 OE Link Helper ${EAGLE_HELPER_PLUGIN_VERSION}。`);
  }

  async requestEagleHelperJson(path, options = {}) {
    const base = await this.detectEagleHelperBaseUrl();
    try {
      return await this.requestJson(Object.assign({
        url: `${base}/${String(path || "").replace(/^\/+/, "")}`
      }, options), "Eagle helper");
    } catch (error) {
      this.eagleHelperBaseUrl = "";
      this.eagleHelperProbeFailedAt = Date.now();
      throw error;
    }
  }

  getCompanionMediaPort() {
    try {
      const parsed = new URL(this.getCompanionMediaUrl());
      const port = Number.parseInt(parsed.port || "6060", 10);
      return Number.isInteger(port) && port >= 1000 && port <= 9999 ? port : 6060;
    } catch (error) {
      return 6060;
    }
  }

  async syncCompanionMediaService() {
    const payload = await this.requestEagleHelperJson("media/config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        port: this.getCompanionMediaPort(),
        libraryPaths: Array.isArray(this.settings.eagleBridgeLibraryPaths) ? this.settings.eagleBridgeLibraryPaths : []
      })
    });
    return payload.data || {};
  }
  diagnosticHash(value) {
    const text = String(value || "");
    return text ? nodeCrypto.createHash("sha256").update(text).digest("hex").slice(0, 12) : "";
  }
  sanitizeDiagnosticText(value) {
    let text = String(value || "");
    const libraryPaths = Array.isArray(this.settings.eagleBridgeLibraryPaths) ? this.settings.eagleBridgeLibraryPaths : [];
    const paths = [nodeOs.homedir(), ...libraryPaths].filter(Boolean);
    for (const path of paths) {
      text = text.split(path).join("<redacted-path>");
      text = text.split(String(path).replace(/\\/g, "/")).join("<redacted-path>");
    }
    return text
      .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+\/-]+=*/gi, "$1 <redacted>")
      .replace(/(https?:\/\/)[^@\s/]+@/gi, "$1<redacted>@")
      .replace(/(https?:\/\/[^\s?#]+)[?#][^\s]*/gi, "$1?<redacted>")
      .replace(/(["']?(?:password|passwd|token|access_token|refresh_token|api[_-]?key|secret|authorization|cookie|x-oe-link-owner)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, "$1<redacted>")
      .replace(/\b[A-Z]:[\\/][^\r\n"'<>]*/gi, "<redacted-path>")
      .replace(/\\\\[^\s\\]+\\[^\r\n"'<>]*/g, "<redacted-path>")
      .replace(/\/(?:Users|home|tmp|var|Volumes|mnt)\/[^\r\n"'<>]*/g, "<redacted-path>")
      .replace(/(\/images\/)[^\s/?#]+\.info/gi, "$1<item>.info");
  }
  sanitizeDiagnosticUrl(value) {
    try {
      const parsed = new URL(String(value || ""));
      parsed.username = "";
      parsed.password = "";
      parsed.search = "";
      parsed.hash = "";
      return this.sanitizeDiagnosticText(parsed.toString());
    } catch (_) {
      return this.sanitizeDiagnosticText(value);
    }
  }

  recordDesktopDiagnosticEvent(type, data = {}) {
    if (!Array.isArray(this.desktopDiagnosticEvents)) this.desktopDiagnosticEvents = [];
    this.desktopDiagnosticEvents.push({
      time: new Date().toISOString(), type,
      status: String(data.status || ""),
      method: String(data.method || ""),
      service: String(data.service || ""),
      elapsedMs: Number(data.elapsedMs) || 0,
      itemKey: this.diagnosticHash(data.itemId || extractEagleBridgeItemIdFromText(data.src || "")),
      endpoint: data.src ? this.sanitizeDiagnosticUrl(data.src) : "",
      error: this.sanitizeDiagnosticText(data.error).split(data.itemId || "<none>").join("<item>").slice(0, 2000),
      stack: this.sanitizeDiagnosticText(data.stack).split(data.itemId || "<none>").join("<item>").slice(0, 4000)
    });
    if (this.desktopDiagnosticEvents.length > 100) this.desktopDiagnosticEvents.shift();
  }

  reportDesktopError(type, error) {
    this.recordDesktopDiagnosticEvent(type, { status: "error", error: error?.message || error, stack: error?.stack });
    if (this.unloaded || Date.now() - (this.lastDiagnosticNoticeAt || 0) < 30000) return;
    this.lastDiagnosticNoticeAt = Date.now();
    this.diagnosticErrorNotice?.hide();
    const fragment = document.createDocumentFragment();
    fragment.createEl("div", { text: this.t("noticeErrorLogAvailable") });
    const button = fragment.createEl("button", { text: this.t("exportErrorLog") });
    button.addEventListener("click", () => this.exportDesktopErrorLog());
    this.diagnosticErrorNotice = new Notice(fragment, 15000);
  }

  async exportDesktopErrorLog() {
    if (this.errorLogExporting) return;
    this.errorLogExporting = true;
    try {
      const path = `oe-link-error-log-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
      await this.app.vault.adapter.write(path, JSON.stringify({
        schemaVersion: 1, diagnosticLevel: "error-log", exportedAt: new Date().toISOString(),
        environment: { pluginVersion: this.manifest.version, platform: process.platform, osRelease: nodeOs.release() },
        privacy: { redacted: true, noteContentsIncluded: false, sessionOnly: true },
        events: this.desktopDiagnosticEvents || []
      }, null, 2));
      new Notice(this.t("noticeDiagnosticExported", { path }));
      this.diagnosticErrorNotice?.hide();
      return path;
    } catch (error) {
      new Notice(this.t("noticeDesktopDiagnosticFailed", { error: this.sanitizeDiagnosticText(error.message || error) }));
    } finally { this.errorLogExporting = false; }
  }

  async probeDesktopDiagnosticUrl(url, method = "GET") {
    const startedAt = Date.now();
    try {
      const response = await nativeRequestUrl({ url, method });
      const isHealthProbe = method === "GET" && new URL(url).pathname === "/health";
      let health = null;
      if (isHealthProbe) {
        try { health = response.json; } catch (_) { /* A reachable foreign service may return non-JSON. */ }
      }
      return {
        url,
        method,
        status: Number(response && response.status) || 0,
        contentType: String(response && response.headers && (response.headers["content-type"] || response.headers["Content-Type"]) || ""),
        ...(isHealthProbe ? { service: ["oe-link-helper", "media"].includes(health?.service) ? health.service : "other-or-unidentified" } : {}),
        elapsedMs: Date.now() - startedAt
      };
    } catch (error) {
      return { url, method, error: error && error.message ? error.message : String(error), elapsedMs: Date.now() - startedAt };
    }
  }

  async exportDesktopDiagnosticLog() {
    const activeFile = this.app.workspace.getActiveFile();
    const source = activeFile instanceof TFile && isSupportedSourceFile(activeFile)
      ? await this.app.vault.read(activeFile)
      : "";
    const detectedItemIds = Array.from(new Set(this.extractEagleBridgeItemIds(source).map(stripInfoSuffix).filter(Boolean)));
    const itemIds = detectedItemIds.slice(0, 20);
    const mediaBase = this.getCompanionMediaUrl();
    let ipv4MediaBase = mediaBase;
    try {
      const parsed = new URL(mediaBase);
      parsed.hostname = "127.0.0.1";
      ipv4MediaBase = parsed.toString().replace(/\/$/, "");
    } catch (_) {}

    const helperBase = await this.detectEagleHelperBaseUrl().catch(() => "");
    const probes = await Promise.all([
      this.probeDesktopDiagnosticUrl(`${this.getEagleApiUrl("").replace(/\/$/, "")}/api/application/info`),
      ...(helperBase ? [
        this.probeDesktopDiagnosticUrl(`${helperBase}/health`),
        this.probeDesktopDiagnosticUrl(`${helperBase}/diagnostic/status`)
      ] : EAGLE_HELPER_PORTS.map(port => this.probeDesktopDiagnosticUrl(`http://127.0.0.1:${port}/health`))),
      this.probeDesktopDiagnosticUrl(`${mediaBase}/health`),
      this.probeDesktopDiagnosticUrl(`${ipv4MediaBase}/health`)
    ]);
    let eagleApplication;
    try {
      const response = await this.requestEagleApiJson({
        url: `${this.getEagleApiUrl("").replace(/\/$/, "")}/api/application/info`,
        method: "GET"
      });
      const data = response && response.data || {};
      eagleApplication = {
        status: "ok",
        version: String(data.version || ""),
        buildVersion: String(data.buildVersion || ""),
        platform: String(data.platform || "")
      };
    } catch (error) {
      eagleApplication = { status: "error", error: this.sanitizeDiagnosticText(error && error.message ? error.message : error) };
    }
    let helperStatus;
    try {
      const response = await this.requestEagleHelperJson("diagnostic/status");
      const data = response && response.data || {};
      const libraryPaths = Array.isArray(data.libraryPaths) ? data.libraryPaths : [];
      helperStatus = {
        status: "ok",
        helperVersion: String(data.helperVersion || ""),
        controlPort: Number(data.controlPort) || 0,
        mediaHost: String(data.mediaHost || ""),
        mediaPort: Number(data.mediaPort) || 0,
        mediaListening: !!data.mediaListening,
        libraryPathCount: libraryPaths.length,
        existingLibraryPathCount: libraryPaths.filter(entry => entry && entry.exists).length
      };
    } catch (error) {
      helperStatus = { status: "error", error: this.sanitizeDiagnosticText(error && error.message ? error.message : error) };
    }
    const items = await mapWithConcurrency(itemIds, 4, async itemId => {
      let helper = null;
      let helperError = "";
      try {
        const response = await this.requestEagleHelperJson("diagnostic/item", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ itemId })
        });
        helper = response.data || null;
      } catch (error) {
        helperError = error && error.message ? error.message : String(error);
      }
      const media = await Promise.all([
          this.probeDesktopDiagnosticUrl(`${mediaBase}/images/${encodeURIComponent(itemId)}.info`, "HEAD"),
          this.probeDesktopDiagnosticUrl(`${ipv4MediaBase}/images/${encodeURIComponent(itemId)}.info`, "HEAD")
        ]);
      const helperItem = helper && helper.item || {};
      const resolvedFile = helper && helper.resolvedFile;
      return {
        itemKey: this.diagnosticHash(itemId),
        helper: helper ? {
          extension: String(helperItem.extension || helperItem.ext || ""),
          width: Number(helperItem.width) || 0,
          height: Number(helperItem.height) || 0,
          size: Number(helperItem.size) || 0,
          folderCount: Array.isArray(helperItem.folders) ? helperItem.folders.length : 0,
          isDeleted: !!helperItem.isDeleted,
          resolvedFile: resolvedFile ? {
            exists: !!resolvedFile.exists,
            size: Number(resolvedFile.size) || 0,
            extension: nodePath.extname(String(resolvedFile.path || ""))
          } : null,
          resolveError: this.sanitizeDiagnosticText(helper.resolveError).split(itemId).join("<item>")
        } : null,
        helperError: this.sanitizeDiagnosticText(helperError).split(itemId).join("<item>"),
        media: media.map(probe => ({
          ...probe,
          url: this.sanitizeDiagnosticUrl(String(probe.url || "").replace(encodeURIComponent(itemId), "<item>")),
          error: this.sanitizeDiagnosticText(probe.error).split(itemId).join("<item>")
        }))
      };
    });
    const panel = this.app.workspace.getLeavesOfType(VIEW_TYPE).map(leaf => leaf.view).find(Boolean);
    const librarySummary = panel && panel.libraryReferenceSummary;
    const configuredLibraryPaths = Array.isArray(this.settings.eagleBridgeLibraryPaths) ? this.settings.eagleBridgeLibraryPaths : [];
    const events = (this.desktopDiagnosticEvents || []).slice();
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const path = `oe-link-diagnostic-report-${stamp}.json`;
    await this.app.vault.adapter.write(path, JSON.stringify({
      schemaVersion: 1,
      diagnosticLevel: "standard",
      exportedAt: new Date().toISOString(),
      privacy: {
        redacted: true,
        excludes: ["passwords", "tokens", "cookies", "note contents", "absolute paths", "raw item IDs"]
      },
      environment: {
        pluginVersion: this.manifest.version,
        obsidianVersion: typeof this.app.getVersion === "function" ? this.app.getVersion() : "",
        helperRequiredVersion: EAGLE_HELPER_PLUGIN_VERSION,
        platform: process.platform,
        architecture: process.arch,
        osRelease: nodeOs.release(),
        nodeVersion: process.versions && process.versions.node || "",
        electronVersion: process.versions && process.versions.electron || "",
        locale: globalThis.navigator && navigator.language || ""
      },
      activeContext: {
        fileKey: activeFile ? this.diagnosticHash(activeFile.path) : "",
        extension: activeFile ? activeFile.extension : "",
        sourceBytes: Buffer.byteLength(source, "utf8"),
        detectedItemCount: detectedItemIds.length,
        sampledItemCount: itemIds.length,
        panelMode: panel ? (panel.isLibraryMode ? "library" : "current-note") : "closed",
        contextKind: panel && panel.currentContext ? String(panel.currentContext.kind || "") : "",
        selectedCount: panel && panel.selectedAssetItems ? panel.selectedAssetItems.size : 0,
        viewMode: normalizeAssetViewMode(this.settings.assetViewMode)
      },
      configured: {
        connectionMode: "local",
        eagleApiUrl: this.sanitizeDiagnosticUrl(this.settings.eagleApiBaseUrl),
        mediaUrl: this.sanitizeDiagnosticUrl(this.settings.eagleBridgeBaseUrl),
        helperUrl: this.sanitizeDiagnosticUrl(helperBase),
        targetFolderConfigured: !!String(this.settings.eagleFolderId || "").trim(),
        libraryPaths: configuredLibraryPaths.map(pathValue => ({
          key: this.diagnosticHash(pathValue),
          exists: nodeFs.existsSync(pathValue)
        })),
        features: {
          tagManagement: this.settings.tagManagementEnabled !== false,
          folderManagement: this.settings.folderManagementEnabled !== false,
          autoTagOnRefresh: this.settings.autoTagOnRefresh !== false,
          autoFolderOnImport: this.settings.autoFolderOnImport !== false,
          autoImportAttachments: this.settings.autoImportAttachments !== false,
          importExternalLocalAttachments: this.settings.importExternalLocalAttachments === true,
          mirrorObsidianFolderTree: this.settings.useObsidianFolderTree === true,
          trashAfterImport: this.settings.trashAfterImport === true,
          autoRefreshReferenceView: this.settings.autoRefreshReferenceView !== false
        }
      },
      serviceStatus: { eagleApplication, helperStatus },
      panelSummary: librarySummary ? {
        total: librarySummary.total,
        referenced: librarySummary.referenced,
        unreferenced: librarySummary.unreferenced,
        sourceCounts: librarySummary.sourceCounts
      } : null,
      probes: probes.map(probe => ({
        ...probe,
        url: this.sanitizeDiagnosticUrl(probe.url),
        error: this.sanitizeDiagnosticText(probe.error)
      })),
      items,
      events
    }, null, 2));
    new Notice(this.t("noticeDiagnosticExported", { path }));
    return path;
  }

  async openEagleItem(itemId) {
    const cleanItemId = stripInfoSuffix(itemId);
    if (!cleanItemId) return;
    const rawBase = String(this.settings.eagleProtocolUrl || "eagle://").trim() || "eagle://";
    const base = /^eagle:\/+$/i.test(rawBase) ? "eagle://" : `${rawBase.replace(/\/+$/, "")}/`;
    const openProtocol = () => this.openExternalUrl(`${base}item/${encodeURIComponent(cleanItemId)}`);
    const open = () => this.requestEagleHelperJson("item/open", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ itemId: cleanItemId })
    });
    try {
      await open();
      this.recordDesktopDiagnosticEvent("item-open", {
        itemId: cleanItemId,
        status: "success"
      });
    } catch (firstError) {
      openProtocol();
      this.eagleHelperBaseUrl = "";
      void sleep(350).then(open).then(() => {
        this.recordDesktopDiagnosticEvent("item-open", { itemId: cleanItemId, status: "success-after-retry" });
      }).catch(error => {
        const message = error && error.message ? error.message : String(error);
        this.recordDesktopDiagnosticEvent("item-open", { itemId: cleanItemId, status: "fallback", error: message });
      });
    }
  }

  async openAttachmentInDefaultApp(ref) {
    if (ref && ref.localPath) {
      const error = await require("electron").shell.openPath(ref.localPath);
      if (error) throw new Error(error);
      return;
    }
    const itemId = stripInfoSuffix(ref && ref.itemId);
    if (!itemId) return;
    const item = await this.queryEagleItemInfo(itemId, { force: true });
    const fullPath = item && await this.getOriginalPathForEagleItem(item);
    if (!fullPath) throw new Error("无法找到该附件的原始文件。");
    const error = await require("electron").shell.openPath(fullPath);
    if (error) throw new Error(error);
  }

  isPreviewableAttachmentImage(name) {
    return isPreviewableImage(name);
  }

  getEagleHelperInstallPath() {
    const pluginsDir = String(this.settings.eagleHelperPluginsDir || DEFAULT_SETTINGS.eagleHelperPluginsDir || "").trim();
    return pluginsDir ? nodePath.join(pluginsDir, EAGLE_HELPER_PLUGIN_ID) : "";
  }

  resolveEagleHelperPluginsDir() {
    const configuredDir = String(this.settings.eagleHelperPluginsDir || "").trim();
    const defaultDir = String(DEFAULT_SETTINGS.eagleHelperPluginsDir || "").trim();
    const candidates = [...new Set([configuredDir, defaultDir].filter(Boolean))];
    for (const candidate of candidates) {
      try {
        if (nodeFs.existsSync(candidate) && nodeFs.statSync(candidate).isDirectory()) {
          return candidate;
        }
      } catch (_) {
        // Try the next configured directory.
      }
    }
    throw new Error("Eagle 插件目录不存在或不可访问。请填写 Eagle 的 Plugins 目录后重试。");
  }

  async installOrUpdateEagleHelperPlugin() {
    try {
      const helperFiles = require("./lib/eagle-helper-files");
      const pluginsDir = this.resolveEagleHelperPluginsDir();
      const targetDir = nodePath.join(pluginsDir, EAGLE_HELPER_PLUGIN_ID);
      if (this.settings.eagleHelperPluginsDir !== pluginsDir) {
        this.settings.eagleHelperPluginsDir = pluginsDir;
        await this.saveSettings();
      }
      const sourceManifest = JSON.parse(helperFiles["manifest.json"]);
      const targetManifest = readJsonFile(nodePath.join(targetDir, "manifest.json")) || {};
      const sourceVersion = String(sourceManifest.version || EAGLE_HELPER_PLUGIN_VERSION);
      const targetVersion = String(targetManifest.version || "");
      if (targetManifest.id === EAGLE_HELPER_PLUGIN_ID && compareVersions(targetVersion, sourceVersion) >= 0) {
        new Notice(this.t("noticeHelperAlreadyCurrent"));
        return false;
      }
      if (nodeFs.existsSync(targetDir)) {
        nodeFs.rmSync(targetDir, { recursive: true, force: true });
      }
      for (const [name, contents] of Object.entries(helperFiles)) {
        const filePath = nodePath.join(targetDir, name);
        nodeFs.mkdirSync(nodePath.dirname(filePath), { recursive: true });
        nodeFs.writeFileSync(filePath, contents, "utf8");
      }
      new Notice(this.t("noticeHelperInstalled"));
      return true;
    } catch (error) {
      new Notice(this.t("noticeHelperInstallFailed", { message: error && error.message ? error.message : error }));
      console.warn("Failed to install Eagle helper plugin:", error);
      return false;
    }
  }

  getLanguage() {
    const configured = String(this.settings.language || DEFAULT_SETTINGS.language || "auto").toLowerCase();
    if (configured === "zh" || configured === "en") return configured;
    const localeParts = [];
    if (this.app && this.app.vault && typeof this.app.vault.getConfig === "function") {
      localeParts.push(this.app.vault.getConfig("locale"));
    }
    if (this.app && this.app.locale) localeParts.push(this.app.locale);
    if (typeof moment !== "undefined" && moment && typeof moment.locale === "function") localeParts.push(moment.locale());
    if (typeof document !== "undefined" && document.documentElement) localeParts.push(document.documentElement.lang);
    if (typeof navigator !== "undefined" && navigator.language) localeParts.push(navigator.language);
    return /zh|cn|hans|hant/i.test(localeParts.filter(Boolean).join(" ")) ? "zh" : "en";
  }

  t(key, values = {}) {
    const lang = this.getLanguage();
    const text = (TRANSLATIONS[lang] && TRANSLATIONS[lang][key]) || TRANSLATIONS.en[key] || key;
    return String(text).replace(/\{(\w+)\}/g, (match, name) => {
      return Object.prototype.hasOwnProperty.call(values, name) ? String(values[name]) : match;
    });
  }

  scheduleTrashStatusScan(root) {
    if (!root || !root.querySelectorAll) return;
    this.trashScanScheduler.scheduleSequence(root, [100, 600], () => {
      this.markTrashedEagleBridgeImages(root).catch(error => {
        console.warn("Failed to mark Eagle trash status:", error);
      });
    });
  }

  rememberCanvasRename(file, oldPath) {
    if (!(file instanceof TFile) || file.extension !== "canvas" || !oldPath) return;
    const oldName = stripExtension(nodePath.basename(oldPath)).trim();
    const newName = stripExtension(file.name).trim();
    if (!oldName || !newName || oldName === newName) return;
    const oldDate = this.getCanvasIdentityDateForPath(oldPath);
    const date = oldDate || formatIdentityDate(new Date());
    this.moveCanvasIdentityDate(oldPath, file.path, date);
    const oldIdentity = buildTitleDateIdentity(normalizeIdentityTitle(oldName), date);
    const newIdentity = buildTitleDateIdentity(normalizeIdentityTitle(newName), date);
    this.lastCanvasRename = {
      path: file.path,
      oldTags: this.buildCanvasTagCandidates(oldIdentity),
      newTags: this.buildCanvasTagCandidates(newIdentity)
    };
  }

  rememberNoteRename(file, oldPath) {
    if (!(file instanceof TFile) || file.extension !== "md" || !oldPath) return;
    const oldName = stripExtension(nodePath.basename(oldPath)).trim();
    const newName = stripExtension(file.name).trim();
    if (!oldName || !newName || oldName === newName) return;
    const oldDate = this.getNoteIdentityDateForPath(oldPath);
    const date = oldDate || getFileIdentityDate(file);
    this.moveNoteIdentityDate(oldPath, file.path, date);
    const oldIdentity = buildTitleDateIdentity(normalizeIdentityTitle(oldName), date);
    const newIdentity = buildTitleDateIdentity(normalizeIdentityTitle(newName), date);
    this.lastNoteRename = {
      path: file.path,
      oldIdentity,
      newIdentity,
      oldTags: this.buildTagCandidates(oldIdentity),
      newTags: this.buildTagCandidates(newIdentity)
    };
  }

  getNoteIdentityDateForPath(path) {
    if (!path || !this.settings.noteIdentityDates || typeof this.settings.noteIdentityDates !== "object") return "";
    const existing = this.settings.noteIdentityDates[path];
    return isIdentityDate(existing) ? existing : "";
  }

  moveNoteIdentityDate(oldPath, newPath, fallbackDate = "") {
    if (!oldPath || !newPath) return;
    if (!this.settings.noteIdentityDates || typeof this.settings.noteIdentityDates !== "object") {
      this.settings.noteIdentityDates = {};
    }
    const date = this.settings.noteIdentityDates[oldPath] || fallbackDate;
    if (isIdentityDate(date)) {
      this.settings.noteIdentityDates[newPath] = date;
    }
    if (oldPath !== newPath) {
      delete this.settings.noteIdentityDates[oldPath];
    }
    this.saveSettings().catch(error => {
      console.warn("Failed to save note identity date after rename:", error);
    });
  }

  getCanvasIdentityDateForPath(path) {
    if (!path || !this.settings.canvasIdentityDates || typeof this.settings.canvasIdentityDates !== "object") return "";
    const existing = this.settings.canvasIdentityDates[path];
    return isIdentityDate(existing) ? existing : "";
  }

  moveCanvasIdentityDate(oldPath, newPath, fallbackDate = "") {
    if (!oldPath || !newPath) return;
    if (!this.settings.canvasIdentityDates || typeof this.settings.canvasIdentityDates !== "object") {
      this.settings.canvasIdentityDates = {};
    }
    const date = this.settings.canvasIdentityDates[oldPath] || fallbackDate;
    if (isIdentityDate(date)) {
      this.settings.canvasIdentityDates[newPath] = date;
    }
    if (oldPath !== newPath) {
      delete this.settings.canvasIdentityDates[oldPath];
    }
    this.saveSettings().catch(error => {
      console.warn("Failed to save Canvas identity date after rename:", error);
    });
  }

  async markTrashedEagleBridgeImages(root) {
    this.removeAllNoteTrashBadges(root);
    const images = Array.from(root.querySelectorAll ? root.querySelectorAll("img") : []);
    const eagleImages = images.filter(image => {
      if (image.closest(".eaglebridge-note-assets-view")) return false;
      const src = String(image.getAttribute("src") || "");
      return Boolean(extractEagleBridgeItemIdFromText(src));
    });

    await mapWithConcurrency(eagleImages, 4, async image => {
      if (!image.isConnected) return;
      const itemId = extractEagleBridgeItemIdFromText(String(image.getAttribute("src") || ""));
      if (!itemId) return;

      const item = await this.queryEagleItemInfo(itemId);
      if (!image.isConnected) return;
      if (item && isEagleItemTrashed(item)) {
        image.dataset.eaglebridgeTrashChecked = `${itemId}:trash`;
        image.addClass("eaglebridge-image-in-trash");
        image.title = this.t("trashTitle");
        this.ensureTrashBadge(image);
      } else {
        image.dataset.eaglebridgeTrashChecked = `${itemId}:ok`;
        image.removeClass("eaglebridge-image-in-trash");
        image.title = image.title === this.t("trashTitle") ? "" : image.title;
        this.removeTrashBadge(image);
      }
    });
  }

  ensureTrashBadge(image) {
    const anchor = getTrashBadgeAnchor(image);
    removeTrashBadgesForImage(image);
    if (anchor) anchor.classList.add("eaglebridge-trash-anchor");
  }

  removeTrashBadge(image) {
    const anchor = getTrashBadgeAnchor(image);
    if (anchor) anchor.classList.remove("eaglebridge-trash-anchor");
    removeTrashBadgesForImage(image);
  }

  removeAllNoteTrashBadges(root) {
    if (!root || !root.querySelectorAll) return;
    const badges = Array.from(root.querySelectorAll(".eaglebridge-trash-badge"));
    for (const badge of badges) {
      if (!badge.closest(".eaglebridge-note-assets-view")) {
        badge.remove();
      }
    }
  }

  scheduleAutoSyncForModifiedFile(file, mode = "diff") {
    if (!(file instanceof TFile) || !isSupportedSourceFile(file)) return;
    const activeFile = this.app.workspace.getActiveFile();
    if (!activeFile || activeFile.path !== file.path) return;

    this.autoSyncScheduler.schedule(file.path, 500, async () => {
      await this.autoSyncEagleBridgeLinksForFile(file, mode);
    });
  }

  async rememberAttachmentReferenceSignature(file) {
    if (!(file instanceof TFile) || !isSupportedSourceFile(file)) return;
    try {
      const text = await this.app.vault.cachedRead(file);
      this.attachmentReferenceSignatures.set(file.path, getAttachmentReferenceSignature(text, file.extension));
    } catch (_) {}
  }

  scheduleSemanticSourceModify(file) {
    if (!(file instanceof TFile) || !isSupportedSourceFile(file)) return;
    this.semanticModifyScheduler.schedule(file.path, 180, async () => {
      let text;
      try {
        text = await this.app.vault.cachedRead(file);
      } catch (_) {
        return;
      }
      const next = getAttachmentReferenceSignature(text, file.extension);
      const previous = this.attachmentReferenceSignatures.get(file.path);
      this.attachmentReferenceSignatures.set(file.path, next);
      if (previous === next) return;
      this.invalidateLibraryReferenceSummaries();
      this.scheduleAutoSyncForModifiedFile(file);
      this.scheduleTrashStatusScan(document);
      this.scheduleReferenceViewRefresh(file);
    });
  }

  async autoSyncEagleBridgeLinksForFile(file, mode = "diff") {
    try {
      const context = await this.getAssetContext(file, false);
      if (!context) return;
      const text = await this.app.vault.read(file);
      const itemIds = Array.from(new Set(this.extractEagleBridgeItemIds(text)
        .map(id => stripInfoSuffix(id))
        .filter(Boolean)));
      const association = this.getManagedSourceAssetAssociation(file.path);
      const rememberedIds = this.knownEagleBridgeItemIdsByFile.get(file.path)
        || new Set(association ? association.itemIds : []);
      const currentIds = new Set(itemIds);
      const removedIds = Array.from(rememberedIds).filter(id => id && !currentIds.has(id));

      // A removed link must relinquish only this source's ownership.  This is
      // deliberately done before persisting the new association so a later
      // source-file delete cannot touch an already-unlinked Eagle item.
      if (removedIds.length) {
        await this.cleanupRemovedContextReferences(context, removedIds, association);
      }
      await this.rememberManagedSourceAssetAssociation(file, context, itemIds);
      if (this.settings.autoTagOnRefresh === false) {
        this.knownEagleBridgeItemIdsByFile.set(file.path, new Set(itemIds));
        return;
      }
      if (mode === "full") {
        this.knownEagleBridgeItemIdsByFile.set(file.path, new Set(itemIds));
        await this.reconcileCurrentContextEagleBridgeTags(context, text, false);
        return;
      }
      const newIds = itemIds.filter(id => id && !rememberedIds.has(id));
      this.knownEagleBridgeItemIdsByFile.set(file.path, new Set(itemIds));
      if (newIds.length) await this.syncEagleBridgeItemTags(context, newIds, false);
    } catch (error) {
      this.reportDesktopError("auto-tag-sync", error);
      console.warn("Failed to auto-sync EagleBridge link tags:", error);
    }
  }

  async rememberCurrentFileEagleBridgeIds(file = null) {
    const targetFile = file || this.app.workspace.getActiveFile();
    if (!(targetFile instanceof TFile) || !isSupportedSourceFile(targetFile)) return;
    try {
      const text = await this.app.vault.read(targetFile);
      const itemIds = Array.from(new Set(this.extractEagleBridgeItemIds(text)
        .map(id => stripInfoSuffix(id))
        .filter(Boolean)));
      const context = await this.getAssetContext(targetFile, false);
      const association = this.getManagedSourceAssetAssociation(targetFile.path);
      const rememberedIds = this.knownEagleBridgeItemIdsByFile.get(targetFile.path)
        || new Set(association ? association.itemIds : []);
      const currentIds = new Set(itemIds);
      const removedIds = Array.from(rememberedIds).filter(id => id && !currentIds.has(id));
      if (context && removedIds.length) {
        await this.cleanupRemovedContextReferences(context, removedIds, association);
      }
      this.knownEagleBridgeItemIdsByFile.set(targetFile.path, new Set(itemIds));
      if (context) await this.rememberManagedSourceAssetAssociation(targetFile, context, itemIds);
    } catch (error) {
      console.warn("Failed to remember EagleBridge link ids:", error);
    }
  }

  getManagedSourceAssetAssociation(sourcePath) {
    const key = normalizeVaultPath(sourcePath);
    const record = this.settings.managedSourceAssetAssociations && this.settings.managedSourceAssetAssociations[key];
    if (!record || typeof record !== "object") return null;
    return {
      itemIds: Array.from(new Set((record.itemIds || []).map(id => stripInfoSuffix(id)).filter(Boolean))),
      tags: Array.from(new Set((record.tags || []).map(tag => String(tag || "").trim()).filter(Boolean)))
    };
  }

  async rememberManagedSourceAssetAssociation(file, context, itemIds) {
    if (!(file instanceof TFile) || !isSupportedSourceFile(file) || !context) return false;
    const sourcePath = normalizeVaultPath(file.path);
    if (!sourcePath) return false;
    if (!this.settings.managedSourceAssetAssociations || typeof this.settings.managedSourceAssetAssociations !== "object") {
      this.settings.managedSourceAssetAssociations = {};
    }
    const previous = this.getManagedSourceAssetAssociation(sourcePath) || { itemIds: [], tags: [] };
    const next = {
      // This is the source's current direct-reference set.  Removed IDs are
      // cleaned before this record is written, so they must not be retained.
      itemIds: Array.from(new Set((itemIds || []).map(id => stripInfoSuffix(id)).filter(Boolean))),
      tags: Array.from(new Set([...previous.tags, ...this.getContextTagsToClean(context)]))
    };
    if (JSON.stringify(previous) === JSON.stringify(next)) return false;
    this.settings.managedSourceAssetAssociations[sourcePath] = next;
    await this.saveSettings();
    return true;
  }

  async renameManagedSourceAssetAssociation(file, oldPath) {
    if (!(file instanceof TFile) || !isSupportedSourceFile(file)) return false;
    const oldKey = normalizeVaultPath(oldPath);
    const newKey = normalizeVaultPath(file.path);
    if (!oldKey || !newKey || oldKey === newKey) return false;
    const previous = this.getManagedSourceAssetAssociation(oldKey);
    if (!previous) return false;
    const existing = this.getManagedSourceAssetAssociation(newKey) || { itemIds: [], tags: [] };
    this.settings.managedSourceAssetAssociations[newKey] = {
      itemIds: Array.from(new Set([...existing.itemIds, ...previous.itemIds])),
      tags: Array.from(new Set([...existing.tags, ...previous.tags]))
    };
    delete this.settings.managedSourceAssetAssociations[oldKey];
    await this.saveSettings();
    return true;
  }

  async cleanupDeletedSourceFile(file) {
    if (!(file instanceof TFile) || !isSupportedSourceFile(file)) return;
    const sourcePath = normalizeVaultPath(file.path);
    if (!sourcePath) return;

    const association = this.getManagedSourceAssetAssociation(sourcePath);
    const folderRecord = this.settings.managedEagleFoldersBySource && this.settings.managedEagleFoldersBySource[sourcePath];
    const rootId = String(this.settings.eagleFolderId || "").trim();
    const folderId = String(folderRecord && folderRecord.id || "").trim();
    const itemIds = association ? association.itemIds : [];
    let folderDeleted = false;

    try {
      if (folderId && rootId && folderId !== rootId && itemIds.length) {
        for (const itemId of itemIds) {
          try {
            await this.removeEagleItemFoldersViaHelper(itemId, [folderId]);
          } catch (error) {
            console.warn(`Failed to detach deleted source folder from Eagle item ${itemId}:`, error);
          }
        }
      }
      // Removing a deleted note's dedicated folder must not leave an asset
      // unfiled. Preserve every remaining folder; only restore the configured
      // Obsidian root when the asset now has no folder membership at all.
      if (this.settings.folderManagementEnabled !== false && rootId && itemIds.length) {
        for (const itemId of itemIds) {
          try {
            await this.restoreUnfiledEagleItemToRoot(itemId, rootId);
          } catch (error) {
            console.warn(`Failed to restore unfiled Eagle item ${itemId} to the Obsidian root:`, error);
          }
        }
      }
      if (association && association.tags.length) {
        await this.removeEagleTagsFromItemIds(itemIds, association.tags);
      }
      if (folderId && rootId && folderId !== rootId) {
        try {
          folderDeleted = await this.deleteEagleFolderIfEmptyViaHelper(folderId);
        } catch (error) {
          console.warn("Failed to remove empty Eagle folder after source deletion:", error);
        }
      }
    } finally {
      this.knownEagleBridgeItemIdsByFile.delete(file.path);
      if (this.settings.managedSourceAssetAssociations) delete this.settings.managedSourceAssetAssociations[sourcePath];
      if (this.settings.managedEagleFoldersBySource) delete this.settings.managedEagleFoldersBySource[sourcePath];
      if (folderDeleted && this.settings.managedEagleFolders) {
        for (const [path, record] of Object.entries(this.settings.managedEagleFolders)) {
          if (String(record && record.id || "") === folderId) delete this.settings.managedEagleFolders[path];
        }
      }
      if (this.settings.noteIdentityDates) delete this.settings.noteIdentityDates[sourcePath];
      if (this.settings.canvasIdentityDates) delete this.settings.canvasIdentityDates[sourcePath];
      await this.saveSettings();
    }
  }

  async cleanupRemovedContextReferences(context, itemIds, association = null) {
    const uniqueIds = Array.from(new Set((itemIds || [])
      .map(id => stripInfoSuffix(id))
      .filter(Boolean)));
    if (!context || !uniqueIds.length) return { detached: 0, tagsRemoved: 0 };

    const rootId = String(this.settings.eagleFolderId || "").trim();
    const sourcePath = context.file instanceof TFile ? normalizeVaultPath(context.file.path) : "";
    const record = sourcePath && this.settings.managedEagleFoldersBySource
      ? this.settings.managedEagleFoldersBySource[sourcePath]
      : null;
    const folderId = String(record && record.id || await this.findExistingEagleFolderIdForContext(context) || "").trim();
    let detached = 0;

    if (this.settings.folderManagementEnabled !== false && folderId && folderId !== rootId) {
      for (const itemId of uniqueIds) {
        try {
          const removed = await this.removeEagleItemFoldersViaHelper(itemId, [folderId]);
          if (removed) detached += 1;
        } catch (error) {
          console.warn(`Failed to detach removed reference folder from Eagle item ${itemId}:`, error);
        }
      }
    }

    // Preserve all other source folders.  An asset only returns to the
    // configured Obsidian root when removing this source left it unfiled.
    if (this.settings.folderManagementEnabled !== false && rootId) {
      for (const itemId of uniqueIds) {
        try {
          await this.restoreUnfiledEagleItemToRoot(itemId, rootId);
        } catch (error) {
          console.warn(`Failed to restore removed-reference Eagle item ${itemId} to the Obsidian root:`, error);
        }
      }
    }

    const tagsToClean = association && association.tags && association.tags.length
      ? association.tags
      : this.getContextTagsToClean(context);
    const tagsRemoved = tagsToClean.length
      ? await this.removeEagleTagsFromItemIds(uniqueIds, tagsToClean)
      : 0;
    return { detached, tagsRemoved };
  }

  scheduleReferenceViewRefresh(file = null, delay = 250) {
    const activeFile = this.app.workspace.getActiveFile();
    const activePath = activeFile instanceof TFile ? activeFile.path : "";
    if (file instanceof TFile && activePath !== file.path) return;
    this.referenceViewRefreshScheduler.schedule("current-reference-view", delay, async () => {
      await this.refreshReferenceViewsForCurrentNote(file);
    });
  }

  cancelReferenceViewRefresh() {
    this.referenceViewRefreshScheduler && this.referenceViewRefreshScheduler.cancel("current-reference-view");
    this.referenceViewRefreshQueued = false;
  }

  async runWithReferenceViewRefreshPaused(task, refreshFile = null) {
    this.referenceViewRefreshScheduler?.cancel("current-reference-view");
    this.referenceViewOperationDepth += 1;
    try {
      return await task();
    } finally {
      this.referenceViewOperationDepth = Math.max(0, this.referenceViewOperationDepth - 1);
      if (this.referenceViewOperationDepth === 0) {
        this.referenceViewRefreshScheduler?.cancel("current-reference-view");
        await this.refreshReferenceViewsForCurrentNote(refreshFile, { force: true });
      }
    }
  }

  async refreshReferenceViewsForCurrentNote(file = null, options = {}) {
    const force = options.force === true;
    const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE);
    if (!leaves.length) return;

    if (file && file instanceof TFile) {
      const activeFile = this.app.workspace.getActiveFile();
      if (!activeFile || activeFile.path !== file.path) return;
    }

    if (!force && this.referenceViewOperationDepth > 0) {
      this.referenceViewRefreshQueued = true;
      return;
    }

    if (this.referenceViewRefreshing) {
      this.referenceViewRefreshQueued = true;
      return;
    }

    this.referenceViewRefreshing = true;
    try {
      do {
        this.referenceViewRefreshQueued = false;
        for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
          const view = leaf.view;
          if (view && typeof view.loadForCurrentNote === "function") {
            if (force && typeof view.reloadDisplayedContext === "function") await view.reloadDisplayedContext(false);
            else await view.loadForCurrentNote(false);
          }
        }
      } while (this.referenceViewRefreshQueued);
    } catch (error) {
      console.warn("Failed to auto-refresh Eagle side panel:", error);
    } finally {
      this.referenceViewRefreshing = false;
    }
  }

  invalidateLibraryReferenceSummaries() {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
      leaf.view?.invalidateLibraryReferenceSummary?.();
    }
  }

  migrateSettings() {
    let changed = false;
    const eagleFolderId = normalizeEagleFolderId(this.settings.eagleFolderId);
    if (eagleFolderId !== this.settings.eagleFolderId) {
      this.settings.eagleFolderId = eagleFolderId;
      changed = true;
    }
    const oldTemplates = new Set([
      "![{name}]({bridgeUrl})",
      "![{name}]({url})",
      "[{name}|200]({bridgeUrl})",
      "![{name}|200]({bridgeUrl})",
      "![{filename}|200]({bridgeUrl})",
      "![{filename}|undefined|200]({bridgeUrl})",
      "<img src=\"{bridgeUrl}\" alt=\"{name}\" width=\"200\">"
    ]);
    if (oldTemplates.has(this.settings.replacementTemplate)) {
      this.settings.replacementTemplate = DEFAULT_SETTINGS.replacementTemplate;
      changed = true;
    }
    const legacyNotePrefix = splitList(this.settings.tagPrefixes || "Obsidian-")[0] || "Obsidian-";
    const legacyCanvasPrefix = splitList(this.settings.canvasTagPrefixes || "Obsidian-cavs-")[0] || "Obsidian-cavs-";
    if (!this.settings.noteTagNameTemplate || this.settings.noteTagNameTemplate === "{{title}}-{{created}}") {
      this.settings.noteTagNameTemplate = `${legacyNotePrefix}{{title}}-{{created}}`;
      changed = true;
    }
    if (!this.settings.canvasTagNameTemplate || this.settings.canvasTagNameTemplate === "{{title}}-{{created}}") {
      this.settings.canvasTagNameTemplate = `${legacyCanvasPrefix}{{title}}-{{created}}`;
      changed = true;
    }
    if (Object.prototype.hasOwnProperty.call(this.settings, "tagPrefixes")) {
      delete this.settings.tagPrefixes;
      changed = true;
    }
    if (Object.prototype.hasOwnProperty.call(this.settings, "canvasTagPrefixes")) {
      delete this.settings.canvasTagPrefixes;
      changed = true;
    }
    if (!this.settings.managedEagleFolders || typeof this.settings.managedEagleFolders !== "object" || Array.isArray(this.settings.managedEagleFolders)) {
      this.settings.managedEagleFolders = {};
      changed = true;
    }
    if (!this.settings.managedEagleFoldersBySource || typeof this.settings.managedEagleFoldersBySource !== "object" || Array.isArray(this.settings.managedEagleFoldersBySource)) {
      this.settings.managedEagleFoldersBySource = {};
      changed = true;
    }
    if (!this.settings.managedSourceAssetAssociations || typeof this.settings.managedSourceAssetAssociations !== "object" || Array.isArray(this.settings.managedSourceAssetAssociations)) {
      this.settings.managedSourceAssetAssociations = {};
      changed = true;
    }
    if (!this.settings.noteIdentityDates || typeof this.settings.noteIdentityDates !== "object" || Array.isArray(this.settings.noteIdentityDates)) {
      this.settings.noteIdentityDates = {};
      changed = true;
    }
    if (!this.settings.canvasIdentityDates || typeof this.settings.canvasIdentityDates !== "object" || Array.isArray(this.settings.canvasIdentityDates)) {
      this.settings.canvasIdentityDates = {};
      changed = true;
    }
    if (!Array.isArray(this.settings.eagleBridgeLibraryPaths)) {
      this.settings.eagleBridgeLibraryPaths = splitList(this.settings.eagleBridgeLibraryPaths || "");
      changed = true;
    }
    if (this.settings.assetViewMode === "compact") {
      this.settings.assetViewMode = "normal";
      changed = true;
    }
    if (typeof this.settings.assetCardSize !== "number" || !Number.isFinite(this.settings.assetCardSize)) {
      this.settings.assetCardSize = DEFAULT_SETTINGS.assetCardSize;
      changed = true;
    }
    if (typeof this.settings.assetListRowHeight !== "number" || !Number.isFinite(this.settings.assetListRowHeight)) {
      this.settings.assetListRowHeight = DEFAULT_SETTINGS.assetListRowHeight;
      changed = true;
    }
    if (typeof this.settings.tagManagementEnabled !== "boolean") {
      this.settings.tagManagementEnabled = DEFAULT_SETTINGS.tagManagementEnabled;
      changed = true;
    }
    if (typeof this.settings.folderManagementEnabled !== "boolean") {
      this.settings.folderManagementEnabled = DEFAULT_SETTINGS.folderManagementEnabled;
      changed = true;
    }
    if (typeof this.settings.autoTagOnRefresh !== "boolean") {
      this.settings.autoTagOnRefresh = DEFAULT_SETTINGS.autoTagOnRefresh;
      changed = true;
    }
    if (typeof this.settings.autoFolderOnImport !== "boolean") {
      this.settings.autoFolderOnImport = DEFAULT_SETTINGS.autoFolderOnImport;
      changed = true;
    }
    if (typeof this.settings.autoImportAttachments !== "boolean") {
      this.settings.autoImportAttachments = DEFAULT_SETTINGS.autoImportAttachments;
      changed = true;
    }
    if (typeof this.settings.importExternalLocalAttachments !== "boolean") {
      this.settings.importExternalLocalAttachments = DEFAULT_SETTINGS.importExternalLocalAttachments;
      changed = true;
    }
    if (typeof this.settings.useObsidianFolderTree !== "boolean") {
      this.settings.useObsidianFolderTree = DEFAULT_SETTINGS.useObsidianFolderTree;
      changed = true;
    }
    if (!this.settings.eagleHelperPluginsDir) {
      this.settings.eagleHelperPluginsDir = DEFAULT_SETTINGS.eagleHelperPluginsDir;
      changed = true;
    }
    if (changed) {
      this.saveSettings();
    }
  }

  async openReferenceView() {
    const file = this.app.workspace.getActiveFile();
    if (file && !isSupportedSourceFile(file)) {
      new Notice(this.t("noticeOpenNoteOrCanvas"));
      return;
    }
    const context = file ? await this.getAssetContext(file, true) : null;

    let leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE)[0];
    if (file && leaf && leaf.view && leaf.view.currentFilePath === file.path) {
      this.app.workspace.detachLeavesOfType(VIEW_TYPE);
      return;
    }

    if (!leaf) {
      leaf = this.app.workspace.getRightLeaf(false);
      await leaf.setViewState({ type: VIEW_TYPE, active: true });
    }

    this.app.workspace.revealLeaf(leaf);
    if (context) {
      await this.rememberCurrentFileEagleBridgeIds(file);
      await leaf.view.loadForContext(context);
    } else {
      await leaf.view.loadObsidianLibrary();
    }
  }

  async getCurrentNoteContext(showNotice = true) {
    const file = this.app.workspace.getActiveFile();
    if (!file || !isSupportedSourceFile(file)) {
      if (showNotice) new Notice(this.t("noticeOpenNoteOrCanvas"));
      return null;
    }
    return this.getAssetContext(file, showNotice);
  }

  async getAssetContext(file, showNotice) {
    if (!file) return null;
    if (file.extension === "canvas") {
      return this.getCanvasContext(file);
    }
    return this.getNoteContext(file, showNotice);
  }

  async getCanvasContext(file) {
    const identity = await this.getCanvasIdentity(file);
    return {
      file,
      field: "canvas",
      identity,
      tags: this.buildCanvasTagCandidates(identity),
      kind: "canvas"
    };
  }

  async getCanvasIdentity(file) {
    const name = normalizeIdentityTitle(stripExtension(file.name).trim());
    const date = await this.getCanvasIdentityDate(file);
    return buildTitleDateIdentity(name, date);
  }

  async getCanvasIdentityDate(file) {
    if (!this.settings.canvasIdentityDates || typeof this.settings.canvasIdentityDates !== "object") {
      this.settings.canvasIdentityDates = {};
    }
    const existing = this.settings.canvasIdentityDates[file.path];
    const date = getStableIdentityDate(file, existing);
    if (this.settings.canvasIdentityDates[file.path] !== date) {
      this.settings.canvasIdentityDates[file.path] = date;
      await this.saveSettings();
    }
    return date;
  }

  async getNoteContext(file, showNotice) {
    const identity = await this.getNoteIdentity(file);
    return {
      file,
      field: "note",
      identity,
      tags: this.buildNoteTags(identity, file),
      kind: "markdown"
    };
  }

  async getNoteIdentity(file) {
    const name = normalizeIdentityTitle(file && file.basename ? file.basename : "note");
    const date = await this.getNoteIdentityDate(file);
    return buildTitleDateIdentity(name, date);
  }

  async getNoteIdentityDate(file) {
    if (!this.settings.noteIdentityDates || typeof this.settings.noteIdentityDates !== "object") {
      this.settings.noteIdentityDates = {};
    }
    const existing = this.settings.noteIdentityDates[file.path];
    const date = getStableIdentityDate(file, existing);
    if (this.settings.noteIdentityDates[file.path] !== date) {
      this.settings.noteIdentityDates[file.path] = date;
      await this.saveSettings();
    }
    return date;
  }

  buildTagCandidates(identity) {
    if (this.settings.tagManagementEnabled === false) return [];
    return [this.renderTagName(identity, this.settings.noteTagNameTemplate)].filter(Boolean);
  }

  buildNoteTags(identity, file) {
    return this.buildTagCandidates(identity);
  }

  buildCanvasTagCandidates(name) {
    if (this.settings.tagManagementEnabled === false) return [];
    return [this.renderTagName(name, this.settings.canvasTagNameTemplate)].filter(Boolean);
  }

  getManagedTagPrefixes() {
    const templates = [
      this.settings.noteTagNameTemplate || DEFAULT_SETTINGS.noteTagNameTemplate,
      this.settings.canvasTagNameTemplate || DEFAULT_SETTINGS.canvasTagNameTemplate
    ];
    const prefixes = templates
      .map(template => String(template || "").split("{{")[0].trim())
      .filter(Boolean);
    return Array.from(new Set(["Obsidian-", "Obsidian-cavs-", ...prefixes]));
  }

  renderTagName(identity, template) {
    const rawIdentity = String(identity || "").trim();
    const match = rawIdentity.match(/^(.*)-(\d{8})$/);
    const cleanTitle = normalizeIdentityTitle(match ? match[1] : rawIdentity) || "note";
    const cleanDate = match && isIdentityDate(match[2]) ? match[2] : formatIdentityDate(new Date());
    const sourceTemplate = String(template || "{{title}}-{{created}}").trim() || "{{title}}-{{created}}";
    const rendered = sourceTemplate
      .replace(/\{\{\s*title\s*\}\}/gi, cleanTitle)
      .replace(/\{\{\s*created\s*\}\}/gi, cleanDate)
      .replace(/\{\{[^{}]*\}\}/g, "");
    return normalizeIdentityTitle(rendered) || buildTitleDateIdentity(cleanTitle, cleanDate);
  }

  async queryEagleItemsByTags(tags) {
    const seen = new Set();
    const allItems = [];
    for (const tag of tags) {
      const items = await this.queryEagleItemsByTag(tag);
      for (const item of items) {
        const key = item.id || item.fileURL || item.name || JSON.stringify(item);
        if (seen.has(key)) continue;
        seen.add(key);
        allItems.push(item);
      }
    }
    return allItems;
  }

  async queryEagleItemsForNoteContext(context) {
    const items = [];
    const seen = new Set();
    const text = await this.app.vault.read(context.file);
    const itemRefs = this.extractEagleBridgeItemReferences(text);
    const uniqueRefs = [];
    for (const itemRef of itemRefs) {
      const itemId = itemRef.id;
      if (seen.has(itemId)) continue;
      seen.add(itemId);
      uniqueRefs.push(itemRef);
    }

    const eagleItems = await mapWithConcurrency(uniqueRefs, 6, async itemRef => {
      const itemId = itemRef.id;
      const item = await this.queryEagleItemInfo(itemId);
      return Object.assign({}, item || {
        id: itemId,
        name: itemRef.label || itemId,
        __extension: nodePath.extname(itemRef.label || "").toLowerCase(),
        __assetSource: "missing",
        __missingAttachment: true,
        __missingReason: "eagle"
      }, {
        __fromNoteLink: true,
        __noteLinkName: itemRef.label,
        __sourceStart: itemRef.start,
        __sourceEnd: itemRef.end
      });
    });
    items.push(...eagleItems);

    if (context.kind === "canvas") {
      items.push(...this.findCanvasNoteLinks(text, context.file));
    }

    const combined = items.concat(await this.queryNoteAttachmentItemsForFile(context.file, text));
    if (context.kind !== "markdown") return combined;
    return combined
      .map((item, index) => ({ item, index }))
      .sort((left, right) => {
        const leftStart = Number.isFinite(Number(left.item.__sourceStart)) ? Number(left.item.__sourceStart) : Number.MAX_SAFE_INTEGER;
        const rightStart = Number.isFinite(Number(right.item.__sourceStart)) ? Number(right.item.__sourceStart) : Number.MAX_SAFE_INTEGER;
        return leftStart - rightStart || left.index - right.index;
      })
      .map(entry => entry.item);
  }

  async getCurrentContextEagleItems(context, existingText = null) {
    if (!context || !(context.file instanceof TFile)) return [];
    const text = existingText !== null ? existingText : await this.app.vault.read(context.file);
    const seen = new Set();
    const items = [];
    const addItem = async item => {
      const itemId = getEagleItemId(item);
      if (!itemId || seen.has(itemId)) return;
      const detailed = await this.queryEagleItemInfo(itemId) || item;
      if (!detailed) return;
      seen.add(itemId);
      items.push(detailed);
    };

    const directIds = Array.from(new Set(this.extractEagleBridgeItemIds(text)
      .map(id => stripInfoSuffix(id))
      .filter(Boolean)));
    const directItems = await mapWithConcurrency(directIds, 6, async itemId => {
      return this.queryEagleItemInfo(itemId);
    });
    for (const item of directItems) {
      if (!item || !item.id || seen.has(item.id)) continue;
      seen.add(item.id);
      items.push(item);
    }

    if (context.tags && context.tags.length) {
      const taggedItems = await this.queryEagleItemsByTags(context.tags);
      for (const item of taggedItems) {
        await addItem(item);
      }
    }

    return items;
  }

  getImportContextTags(context) {
    if (this.settings.tagManagementEnabled === false || this.settings.autoTagOnRefresh === false) return [];
    return Array.isArray(context && context.tags) ? context.tags : [];
  }

  async organizeCurrentContextEagleItemsIntoFolder(context, existingText = null, options = {}) {
    const summary = { added: 0, already: 0, failed: 0, total: 0 };
    if (this.settings.folderManagementEnabled === false) return options.report ? summary : 0;
    if (!context || !(context.file instanceof TFile)) return options.report ? summary : 0;

    const text = existingText !== null ? existingText : await this.app.vault.read(context.file);
    // A plain note or Canvas must not create a dedicated Eagle folder merely
    // because its reference view refreshes. Only direct EagleBridge links are
    // eligible for dedicated-folder management.
    const directRefIds = new Set(this.extractEagleBridgeItemIds(text)
      .map(id => stripInfoSuffix(id))
      .filter(Boolean));
    if (!directRefIds.size) return options.report ? summary : 0;

    const items = await this.getCurrentContextEagleItems(context, text);
    const directItems = items.filter(item => directRefIds.has(stripInfoSuffix(getEagleItemId(item))));
    summary.total = directRefIds.size;
    summary.failed = directRefIds.size - directItems.length;
    if (!directItems.length) return options.report ? summary : 0;

    const folderId = await this.resolveEagleFolderIdForContext(context, {
      createMissing: options.createMissing !== false
    });
    const rootId = String(this.settings.eagleFolderId || "").trim();
    if (!folderId || folderId === rootId) {
      summary.failed = summary.total;
      return options.report ? summary : 0;
    }

    let changed = 0;

    for (const item of directItems) {
      const itemId = getEagleItemId(item);
      if (!itemId) continue;
      if (itemHasEagleFolder(item, folderId)) {
        summary.already += 1;
        continue;
      }
      const ok = await this.updateEagleItemFolder(itemId, folderId);
      if (ok) {
        changed += 1;
        continue;
      }
      summary.failed += 1;
      if (directRefIds.has(itemId)) {
        console.warn("Eagle helper could not add existing item to folder; skipped reimport to avoid duplicate import:", itemId, folderId);
      }
    }

    summary.added = changed;
    return options.report ? summary : changed;
  }

  async getOriginalPathForEagleItem(item) {
    const directPaths = [
      item && item.fileURL,
      item && item.path,
      item && item.filePath,
      item && item.localPath
    ].map(value => fileUrlToLocalPath(value) || eagleLocalPathToFsPath(value)).filter(Boolean);
    for (const candidate of directPaths) {
      if (nodeFs.existsSync(candidate) && nodeFs.statSync(candidate).isFile()) return candidate;
    }

    const thumbnailUrl = await this.getEagleItemThumbnailUrl(item);
    const thumbnailPath = fileUrlToLocalPath(thumbnailUrl) || eagleLocalPathToFsPath(thumbnailUrl);
    if (!thumbnailPath) return "";
    const infoDir = nodePath.dirname(thumbnailPath);
    return findOriginalFileInEagleInfoDir(infoDir, item);
  }

  async queryNoteAttachmentItemsForFile(file, existingText = null) {
    const text = existingText !== null ? existingText : await this.app.vault.read(file);
    const markdownLinks = file.extension === "canvas" ? null : this.collectMarkdownAttachmentLinks(text, file, { includeMissing: true });
    const localLinks = file.extension === "canvas"
      ? this.findCanvasAttachmentLinks(text, file)
      : markdownLinks.localLinks;
    const items = [];
    const seen = new Set();
    for (const link of localLinks) {
      if (link.__missingAttachment) {
        const key = `missing:${link.target}:${link.start}:${link.end}`;
        if (seen.has(key)) continue;
        items.push({
          id: key,
          name: nodePath.basename(link.target || "") || link.target || "missing attachment",
          __extension: nodePath.extname(link.target || "").toLowerCase(),
          __assetSource: "missing",
          __missingAttachment: true,
          __missingReason: "local",
          __sourceStart: link.start,
          __sourceEnd: link.end
        });
        seen.add(key);
        continue;
      }
      const key = `local:${link.file.path}`;
      if (seen.has(key)) continue;
      const fullPath = this.getFullPath(link.file);
      items.push({
        id: key,
        name: link.file.name,
        fileURL: fullPath ? normalizeFileUrl(fullPath) : "",
        resourceURL: this.getResourcePath(link.file),
        __extension: nodePath.extname(link.file.name).toLowerCase(),
        __assetSource: "local",
        __localFile: link.file,
        __localTarget: link.target,
        __localOriginal: link.original,
        __canvasNodeId: link.canvasNodeId || "",
        __sourceStart: link.start,
        __sourceEnd: link.end
      });
      seen.add(key);
    }
    const externalLocalLinks = file.extension === "canvas"
      ? this.findCanvasExternalLocalAttachmentLinks(text)
      : markdownLinks.externalLocalLinks;
    for (const link of externalLocalLinks) {
      const key = `external-local:${link.localPath}`;
      if (seen.has(key)) continue;
      items.push({
        id: key,
        name: link.name,
        fileURL: normalizeFileUrl(link.localPath),
        resourceURL: normalizeFileUrl(link.localPath),
        __extension: nodePath.extname(link.localPath).toLowerCase(),
        __assetSource: "external-local",
        __externalLocalPath: link.localPath,
        __externalLocalLink: link,
        __canvasNodeId: link.canvasNodeId || "",
        __sourceStart: link.start,
        __sourceEnd: link.end
      });
      seen.add(key);
    }
    const internetLinks = file.extension === "canvas"
      ? this.findCanvasInternetAttachmentLinks(text, file)
      : markdownLinks.internetLinks;
    if (file.extension === "md" || file.extension === "canvas") {
      for (const link of internetLinks) {
        const parsed = parseAttachmentReference({ label: link.name, target: link.url, start: link.start, end: link.end });
        const key = `internet:${parsed.target}`;
        if (seen.has(key)) continue;
        items.push({
          id: key,
          name: parsed.displayName || link.name,
          fileURL: parsed.target,
          resourceURL: parsed.target,
          url: parsed.target,
          __extension: parsed.extension,
          __assetSource: "internet",
          __isImage: internetLinks.some(candidate => candidate.url === link.url && candidate.__isImage),
          __internetLink: link,
          __canvasNodeId: link.canvasNodeId || "",
          __sourceStart: link.start,
          __sourceEnd: link.end
        });
        seen.add(key);
      }
    }
    return items;
  }

  async queryEagleItemsByTag(tag) {
    const body = await this.requestEagleApiJson({
      url: this.getEagleApiUrl(`api/item/list?tags=${encodeURIComponent(tag)}`),
      method: "GET"
    });
    return Array.isArray(body && body.data) ? body.data : [];
  }

  async queryEagleItemsByKeyword(keyword) {
    const value = String(keyword || "").trim();
    if (!value) return [];
    try {
      const body = await this.requestEagleApiJson({
        url: this.getEagleApiUrl(`api/item/list?keyword=${encodeURIComponent(value)}`),
        method: "GET"
      });
      return Array.isArray(body && body.data) ? body.data : [];
    } catch (error) {
      console.warn("Failed to query Eagle items by keyword:", error);
      return [];
    }
  }

  async queryEagleItemsByKeywords(keywords) {
    const seen = new Set();
    const items = [];
    for (const keyword of Array.from(new Set((keywords || []).map(value => String(value || "").trim()).filter(Boolean)))) {
      const matches = await this.queryEagleItemsByKeyword(keyword);
      for (const item of matches) {
        const key = getEagleItemId(item) || item.fileURL || item.url || item.name || JSON.stringify(item);
        if (seen.has(key)) continue;
        seen.add(key);
        items.push(item);
      }
    }
    return items;
  }

  resolveAssetSourceRange(file, text, item) {
    if (!file || !item) return null;
    const source = String(text || "");
    const cachedStart = Number(item.__sourceStart);
    const cachedEnd = Number.isFinite(Number(item.__sourceEnd)) ? Number(item.__sourceEnd) : cachedStart;
    const cachedRange = Number.isFinite(cachedStart) && cachedStart >= 0 && cachedEnd >= cachedStart && cachedEnd <= source.length
      ? { start: cachedStart, end: cachedEnd }
      : null;
    const chooseRange = candidates => {
      if (!candidates.length) return null;
      const exact = candidates.find(candidate => (
        cachedRange && candidate.start === cachedRange.start && candidate.end === cachedRange.end
      ));
      // Never guess between repeated references: the Eagle ID identifies an item,
      // while the saved source range identifies this occurrence of that item.
      return exact || (candidates.length === 1 ? candidates[0] : null);
    };

    const eagleItemId = stripInfoSuffix(getEagleItemId(item));
    if (eagleItemId) {
      const reference = chooseRange(this.extractEagleBridgeItemReferences(source)
        .filter(candidate => stripInfoSuffix(candidate.id) === eagleItemId));
      if (reference) return reference;
    }

    if (item.__assetSource === "local") {
      const localPath = item.__localFile && item.__localFile.path;
      const localTarget = item.__localTarget;
      const reference = chooseRange(this.findLocalAttachmentLinks(source, file, true)
        .filter(candidate => (
          (localPath && candidate.file && candidate.file.path === localPath) ||
          (localTarget && candidate.target === localTarget)
        )));
      if (reference) return reference;
    }

    if (item.__assetSource === "external-local") {
      const localPath = String(item.__externalLocalPath || "");
      const reference = chooseRange(this.findExternalLocalAttachmentLinks(source)
        .filter(candidate => candidate.localPath === localPath));
      if (reference) return reference;
    }

    if (item.__assetSource === "internet") {
      const url = String(item.url || item.fileURL || "");
      const reference = chooseRange(this.findInternetAttachmentLinks(source)
        .filter(candidate => candidate.url === url));
      if (reference) return reference;
    }

    if (cachedRange) {
      const cachedText = source.slice(cachedRange.start, cachedRange.end);
      const stableValue = eagleItemId || item.__localTarget || item.url || item.name;
      if (stableValue && cachedText.includes(String(stableValue))) return cachedRange;
    }
    return null;
  }

  async waitForEditorLayout() {
    if (typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") return;
    await new Promise(resolve => window.requestAnimationFrame(() => {
      window.requestAnimationFrame(resolve);
    }));
  }

  isMarkdownLeafForFile(leaf, filePath = "") {
    const view = leaf && leaf.view;
    const file = view && view.file;
    return file instanceof TFile
      && file.extension === "md"
      && (!filePath || file.path === filePath);
  }

  rememberActiveMarkdownLeaf(leaf = this.app.workspace.activeLeaf) {
    if (this.isMarkdownLeafForFile(leaf)) this.lastActiveMarkdownLeaf = leaf;
  }

  isWorkspaceLeafVisible(leaf) {
    const element = leaf && (leaf.containerEl || (leaf.view && leaf.view.containerEl));
    if (!element || !element.isConnected || typeof element.getBoundingClientRect !== "function") return false;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  findPreferredMarkdownLeaf(filePath, preferredLeaf = null) {
    const workspace = this.app && this.app.workspace;
    const matchingLeaves = workspace && typeof workspace.getLeavesOfType === "function"
      ? workspace.getLeavesOfType("markdown").filter(leaf => this.isMarkdownLeafForFile(leaf, filePath))
      : [];
    const rememberedLeaves = [
      preferredLeaf,
      this.lastActiveMarkdownLeaf,
      workspace && workspace.activeLeaf
    ].filter((leaf, index, leaves) => (
      this.isMarkdownLeafForFile(leaf, filePath)
      && leaves.indexOf(leaf) === index
    ));

    // Sidebar clicks make the sidebar leaf active. Keep navigation tied to the
    // visible Markdown leaf that supplied the sidebar context instead of an
    // arbitrary duplicate/hidden tab whose saved scroll position may win later.
    return rememberedLeaves.find(leaf => this.isWorkspaceLeafVisible(leaf))
      || matchingLeaves.find(leaf => this.isWorkspaceLeafVisible(leaf))
      || rememberedLeaves[0]
      || matchingLeaves[0]
      || null;
  }

  getRenderedAssetCandidates(view, item) {
    const selector = view && view.getMode && view.getMode() === "preview"
      ? ".markdown-preview-view" : ".markdown-source-view";
    const root = view && view.containerEl && view.containerEl.querySelector(selector);
    if (!root || typeof root.querySelectorAll !== "function") return [];
    const candidates = Array.from(root.querySelectorAll("img"))
      .filter(element => {
        const rect = element.getBoundingClientRect();
        return element.isConnected && rect.width > 0 && rect.height > 0;
      })
      .map(element => {
        const score = this.getAssetIdentityScore(item, this.getRenderedAttachmentIdentity(element));
        return { element, score };
      })
      .filter(candidate => candidate.score >= 45)
      .sort((left, right) => right.score - left.score);
    return candidates;
  }

  getAssetIdentityScore(item, identity) {
    const normalize = value => {
      try { return decodeURIComponent(String(value || "")).replace(/\\/g, "/"); }
      catch (_) { return String(value || "").replace(/\\/g, "/"); }
    };
    const src = normalize(identity.src);
    const source = item.__assetSource || "eagle";
    const itemId = source === "eagle" || source === "trash" || item.__fromNoteLink
      ? stripInfoSuffix(getEagleItemId(item)) : "";
    const imageId = extractEagleBridgeItemIdFromText(src);
    if (itemId || imageId) return itemId && itemId === imageId ? 120 : 0;
    const paths = [item.__localFile?.path, item.__externalLocalPath, item.__localTarget];
    if (item.__localFile) paths.push(this.getFullPath(item.__localFile));
    const urls = [item.resourceURL, item.fileURL, item.url].filter(Boolean).map(normalize);
    if (src && urls.includes(src)) return 120;
    const normalizedPaths = paths.filter(Boolean).map(normalize);
    const pathSource = normalize(String(identity.src || "").replace(/[?#].*$/, ""));
    if (normalizedPaths.some(path => pathSource === path || pathSource.endsWith(`/${path}`))) return 110;
    // A known but different source must never match just because names agree.
    if (src && (normalizedPaths.length || urls.length)) return 0;
    const name = getAssetDisplayName(item);
    return name && identity.names?.includes(name) ? 45 : 0;
  }

  async revealReferencedAsset(file, item, preferredLeaf = null) {
    const references = await this.getSourceAttachmentReferences(file);
    const source = item.__assetSource || "eagle";
    const identity = this.getRenderedAttachmentIdentity({
      getAttribute: name => name === "src"
        ? (source === "eagle" || source === "trash" ? this.getEagleBridgeUrl(item)
          : item.resourceURL || item.fileURL || item.url || normalizeFileUrl(item.__externalLocalPath || "")) || "" : "",
      matches: () => true
    });
    const matching = references.filter(candidate => this.getAssetIdentityScore(candidate, identity) >= 100);
    const target = matching.find(candidate => item.__canvasNodeId && candidate.__canvasNodeId === item.__canvasNodeId)
      || matching.find(candidate => file.path === preferredLeaf?.view?.file?.path
      && candidate.__sourceStart === item.__sourceStart
      && candidate.__sourceEnd === item.__sourceEnd) || matching[0];
    if (!target) {
      new Notice("未能确认该素材在目标笔记或白板中的引用位置。");
      return;
    }
    return this.revealAssetInSource(file.path, target, preferredLeaf);
  }

  async getSourceAttachmentReferences(file) {
    const text = await this.app.vault.read(file);
    const items = await this.queryNoteAttachmentItemsForFile(file, text);
    const eagle = this.extractEagleBridgeItemReferences(text).map(ref => ({
      id: ref.id, __fromNoteLink: true, __sourceStart: ref.start, __sourceEnd: ref.end
    }));
    return eagle.concat(items);
  }

  chooseNearestRenderedAsset(candidates) {
    if (!candidates.length) return null;
    const viewportCenter = typeof window !== "undefined" ? window.innerHeight / 2 : 0;
    return candidates.reduce((best, candidate) => {
      const rect = candidate.element.getBoundingClientRect();
      const distance = Math.abs(rect.top + rect.height / 2 - viewportCenter);
      return !best || candidate.score > best.score || (candidate.score === best.score && distance < best.distance)
        ? { ...candidate, distance }
        : best;
    }, null).element;
  }

  async waitForRenderedAssetToSettle(element, generation, timeout = 2200) {
    if (!element || typeof window === "undefined") return false;
    const started = Date.now();
    let previous = "";
    let stableFrames = 0;
    while (Date.now() - started < timeout) {
      await new Promise(resolve => window.requestAnimationFrame(resolve));
      if (generation !== this.sourceRevealGeneration || !element.isConnected) return false;
      const rect = element.getBoundingClientRect();
      const current = `${Math.round(rect.top)}:${Math.round(rect.left)}:${Math.round(rect.width)}:${Math.round(rect.height)}`;
      stableFrames = current === previous ? stableFrames + 1 : 0;
      previous = current;
      if (stableFrames >= 3) return true;
    }
    return false;
  }

  flashRenderedAsset(element, generation) {
    if (!element || generation !== this.sourceRevealGeneration) return false;
    element.classList.remove("eaglebridge-source-target-highlight");
    void element.offsetWidth;
    element.classList.add("eaglebridge-source-target-highlight");
    window.setTimeout(() => element.classList.remove("eaglebridge-source-target-highlight"), 1200);
    return true;
  }

  async expandAssetSourceFolds(view, line, generation) {
    if (generation !== this.sourceRevealGeneration) return false;
    const mode = view.currentMode;
    if (typeof mode?.getFoldInfo !== "function" || typeof mode.applyFoldInfo !== "function") return true;
    const info = mode.getFoldInfo();
    if (!Array.isArray(info?.folds)) return true;
    const headings = this.app.metadataCache.getFileCache(view.file)?.headings || [];
    const containsTarget = fold => {
      let end = fold.to;
      // Reading view reports only the heading section, not its hidden descendants.
      const heading = headings.find(candidate => candidate.position.start.line === fold.from);
      if (heading) {
        const next = headings.find(candidate => candidate.position.start.line > fold.from && candidate.level <= heading.level);
        end = Math.max(end, next ? next.position.start.line - 1 : info.lines - 1);
      }
      return fold.from < line && line <= end;
    };
    const folds = info.folds.filter(fold => !containsTarget(fold));
    if (folds.length === info.folds.length) return true;
    // Remove every enclosing fold, including nested headings, not unrelated folds.
    mode.applyFoldInfo({ ...info, folds });
    await this.waitForEditorLayout();
    return generation === this.sourceRevealGeneration && view.currentMode === mode;
  }

  async scrollAssetIntoView(view, item, line, generation) {
    const mode = view.currentMode;
    const file = view.file;
    const scroller = view.containerEl.querySelector(view.getMode() === "preview"
      ? ".markdown-preview-view" : ".cm-scroller");
    if (!scroller || !scroller.clientHeight || typeof mode?.getScroll !== "function") return null;
    const win = scroller.ownerDocument.defaultView;
    const started = win.performance.now();
    let previousTime = started;
    let settledSince = 0;
    let stalledSince = started;
    let previousTop = scroller.scrollTop;
    const cancel = () => { if (generation === this.sourceRevealGeneration) this.sourceRevealGeneration += 1; };
    scroller.addEventListener("wheel", cancel, { passive: true });
    scroller.addEventListener("pointerdown", cancel, { passive: true });
    try {
      while (win.performance.now() - started < 20000) {
        await new Promise(resolve => win.requestAnimationFrame(resolve));
        if (generation !== this.sourceRevealGeneration || view.currentMode !== mode || view.file !== file || !scroller.isConnected) return null;
        const now = win.performance.now();
        const elapsed = Math.min(40, now - previousTime);
        previousTime = now;
        const viewport = scroller.getBoundingClientRect();
        const element = this.chooseNearestRenderedAsset(this.getRenderedAssetCandidates(view, item));
        let delta;
        let inView = false;
        if (element) {
          const rect = element.getBoundingClientRect();
          delta = rect.top + rect.height / 2 - (viewport.top + viewport.height / 2);
          inView = rect.bottom > viewport.top + 8 && rect.top < viewport.bottom - 8;
        } else {
          const currentLine = mode.getScroll();
          if (!Number.isFinite(currentLine)) return null;
          delta = Math.sign(line - currentLine) * viewport.height;
        }
        const destination = Math.max(0, Math.min(scroller.scrollHeight - scroller.clientHeight, scroller.scrollTop + delta));
        const remaining = destination - scroller.scrollTop;
        if (element && inView && Math.abs(remaining) < 2) {
          if (!settledSince) settledSince = now;
          if (now - settledSince >= 120) {
            this.flashRenderedAsset(element, generation);
            return element;
          }
        } else {
          settledSince = 0;
          // Virtual rendering can change heights and cancel browser smooth scrolls.
          // Advance the visible scroller each frame and remeasure the actual image.
          const step = Math.sign(remaining) * Math.min(Math.abs(remaining), Math.max(1, Math.min(viewport.height * 25, Math.abs(remaining) * 25) * elapsed / 1000));
          scroller.scrollTo({ top: scroller.scrollTop + step, behavior: "instant" });
        }
        if (Math.abs(scroller.scrollTop - previousTop) > 0.1) stalledSince = now;
        previousTop = scroller.scrollTop;
        if (!settledSince && now - stalledSince > 2000) return null;
      }
      return null;
    } finally {
      scroller.removeEventListener("wheel", cancel);
      scroller.removeEventListener("pointerdown", cancel);
    }
  }

  async revealAssetInSource(filePath, item, preferredLeaf = null) {
    if (!filePath || !item) return;
    const generation = ++this.sourceRevealGeneration;
    const file = this.app.vault.getAbstractFileByPath(filePath);
    if (!(file instanceof TFile)) return;
    if (file.extension === "canvas") {
      return this.revealAssetInCanvas(file, item, preferredLeaf);
    }
    if (file.extension !== "md") return;

    const text = await this.app.vault.read(file);
    const sourceRange = this.resolveAssetSourceRange(file, text, item);
    if (!sourceRange) {
      console.warn("Could not resolve the current source range for EagleBridge asset navigation:", item);
      return;
    }
    const from = indexToLineCh(text, sourceRange.start);
    let targetLeaf = this.findPreferredMarkdownLeaf(file.path, preferredLeaf);

    let openedFileInLeaf = false;
    if (!targetLeaf) {
      targetLeaf = this.app.workspace.getLeaf("tab");
      if (targetLeaf) {
        await targetLeaf.openFile(file);
        openedFileInLeaf = true;
      }
    }

    if (!targetLeaf) return;

    this.lastActiveMarkdownLeaf = targetLeaf;
    if (openedFileInLeaf || !this.isWorkspaceLeafVisible(targetLeaf)) {
      this.app.workspace.setActiveLeaf(targetLeaf, { focus: false });
      await this.waitForEditorLayout();
    }
    const view = targetLeaf && targetLeaf.view;
    await this.waitForEditorLayout();
    if (generation !== this.sourceRevealGeneration) return;
    if (!await this.expandAssetSourceFolds(view, from.line, generation)) return;
    return this.scrollAssetIntoView(view, item, from.line, generation);
  }

  async revealAssetInCanvas(file, item, preferredLeaf = null) {
    const generation = ++this.sourceRevealGeneration;
    const text = await this.app.vault.read(file);
    const localPath = item.__localFile && item.__localFile.path;
    const internetUrl = String(item.url || item.fileURL || "");
    const eagleItemId = stripInfoSuffix(getEagleItemId(item));
    let nodeId = String(item.__canvasNodeId || "");
    if (!nodeId) {
      try {
        const canvas = JSON.parse(text);
        const nodes = Array.isArray(canvas && canvas.nodes) ? canvas.nodes : [];
        const node = nodes.find(candidate => candidate && (
          (localPath && candidate.file === localPath)
          || (internetUrl && cleanExternalAttachmentUrl(candidate.url || "") === internetUrl)
          || (eagleItemId && String(candidate.file || candidate.url || "").includes(eagleItemId))
        ));
        nodeId = node ? String(node.id || "") : "";
      } catch (error) {
        console.warn("Failed to resolve Canvas node for EagleBridge asset navigation:", error);
      }
    }
    if (!nodeId) return;
    const leaves = this.app.workspace.getLeavesOfType("canvas");
    let leaf = preferredLeaf && preferredLeaf.view && preferredLeaf.view.file === file
      ? preferredLeaf
      : leaves.find(candidate => candidate.view && candidate.view.file && candidate.view.file.path === file.path && this.isWorkspaceLeafVisible(candidate))
        || leaves.find(candidate => candidate.view && candidate.view.file && candidate.view.file.path === file.path);
    if (!leaf) {
      leaf = this.app.workspace.getLeaf("tab");
      await leaf.openFile(file);
    }
    if (generation !== this.sourceRevealGeneration) return;
    if (!this.isWorkspaceLeafVisible(leaf)) {
      this.app.workspace.setActiveLeaf(leaf, { focus: false });
      await this.waitForEditorLayout();
    }
    if (generation !== this.sourceRevealGeneration) return;
    const root = leaf && leaf.view && leaf.view.containerEl;
    const element = root && Array.from(root.querySelectorAll("[data-node-id]"))
      .find(candidate => candidate.getAttribute("data-node-id") === nodeId);
    const canvas = leaf && leaf.view && leaf.view.canvas;
    const canvasNode = canvas && canvas.nodes && typeof canvas.nodes.get === "function"
      ? canvas.nodes.get(nodeId)
      : null;
    try {
      if (canvasNode && typeof canvas.selectOnly === "function") canvas.selectOnly(canvasNode);
      else if (canvasNode && typeof canvasNode.select === "function") canvasNode.select();
      if (canvas && typeof canvas.zoomToSelection === "function") canvas.zoomToSelection();
    } catch (error) {
      console.warn("Failed to select Canvas node:", error);
    }
    if (element && await this.waitForRenderedAssetToSettle(element, generation, 1200)) {
      this.flashRenderedAsset(element, generation);
    }
  }

  getTransferFiles(dataTransfer) {
    if (!dataTransfer) return [];
    const candidates = [
      ...Array.from(dataTransfer.files || []),
      ...Array.from(dataTransfer.items || [])
        .filter(item => item && item.kind === "file" && typeof item.getAsFile === "function")
        .map(item => item.getAsFile())
        .filter(Boolean)
    ];
    const seen = new Set();
    return candidates.filter(file => {
      const key = [file.name, file.size, file.type, file.lastModified].join("|");
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  getNativeTransferFilePath(file) {
    try {
      const electron = require("electron");
      const resolved = electron && electron.webUtils && typeof electron.webUtils.getPathForFile === "function"
        ? electron.webUtils.getPathForFile(file)
        : "";
      if (resolved) return resolved;
    } catch (_) {
      // Older Obsidian/Electron builds may not expose webUtils.
    }
    return file && typeof file.path === "string" ? file.path : "";
  }

  async materializeTransferFile(file) {
    const nativePath = this.getNativeTransferFilePath(file);
    if (nativePath) return { path: nativePath, temporary: false };
    if (!file || typeof file.arrayBuffer !== "function") return null;

    const tempDir = nodePath.join(nodeOs.tmpdir(), "eaglebridge-companion-drops");
    nodeFs.mkdirSync(tempDir, { recursive: true });
    const safeName = String(file.name || "drop.bin").replace(/[<>:"/\\|?*\x00-\x1f]/g, "-");
    const targetPath = nodePath.join(tempDir, `${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${safeName}`);
    nodeFs.writeFileSync(targetPath, Buffer.from(await file.arrayBuffer()));
    return { path: targetPath, temporary: true };
  }

  scheduleTemporaryDropCleanup(filePath) {
    window.setTimeout(() => {
      try {
        if (filePath && nodeFs.existsSync(filePath)) nodeFs.unlinkSync(filePath);
      } catch (_) {
        // The temporary file is best-effort cleanup only.
      }
    }, 30_000);
  }

  extractEagleItemIdFromDroppedPath(filePath) {
    const normalized = String(filePath || "").replace(/\\/g, "/");
    const match = normalized.match(/\/([^/]+)\.info(?:\/|$)/i);
    return match ? stripInfoSuffix(match[1]) : "";
  }

  getActiveMarkdownDropTarget(editor) {
    const leaf = this.app.workspace.activeLeaf;
    const view = leaf && leaf.view;
    const file = view && view.file;
    if (!(file instanceof TFile) || file.extension !== "md" || !view || !view.editor) return null;
    if (editor && view.editor !== editor) return null;
    return { view, editor: view.editor, file };
  }

  syncEditorCursorToDrop(editor, event) {
    const cm = editor && editor.cm;
    if (!cm || typeof cm.posAtCoords !== "function" || typeof editor.offsetToPos !== "function") return false;
    const offset = cm.posAtCoords({ x: event.clientX, y: event.clientY });
    if (typeof offset !== "number") return false;
    const position = editor.offsetToPos(offset);
    editor.setSelection(position, position);
    return true;
  }

  isEditorFileDrop(event) {
    const target = event && event.target;
    return Boolean(target && typeof target.closest === "function" && target.closest(".cm-editor"));
  }

  handleEditorDragOver(event) {
    if (this.settings.autoImportAttachments === false) return;
    if (!this.isEditorFileDrop(event)) return;
    const files = this.getTransferFiles(event.dataTransfer);
    if (!files.length || !files.every(file => isSupportedAttachment(file.name))) return;
    const target = this.getActiveMarkdownDropTarget();
    if (target) this.syncEditorCursorToDrop(target.editor, event);
  }

  async ensureContextEagleFolder(context, item) {
    if (!item || this.settings.folderManagementEnabled === false) return item;
    const itemId = getEagleItemId(item);
    if (!itemId) return item;
    const folderId = await this.resolveEagleFolderIdForContext(context, {
      createMissing: this.settings.autoFolderOnImport !== false
    });
    if (!folderId || itemHasEagleFolder(item, folderId)) return item;
    const updated = await this.updateEagleItemFolder(itemId, folderId);
    if (!updated) return item;
    return await this.queryEagleItemInfo(itemId, { force: true }) || item;
  }

  async ensureDroppedItemFolder(context, item) {
    return this.ensureContextEagleFolder(context, item);
  }

  async buildDroppedEagleReference(context, transferFile) {
    const materialized = await this.materializeTransferFile(transferFile);
    if (!materialized || !materialized.path) throw new Error(`无法读取拖入的文件：${transferFile.name || "未知文件"}`);

    try {
      const tags = this.getImportContextTags(context);
      const existingItemId = this.extractEagleItemIdFromDroppedPath(materialized.path);
      let item = existingItemId ? await this.queryEagleItemInfo(existingItemId, { force: true }) : null;
      const sourceName = String(transferFile.name || nodePath.basename(materialized.path) || "attachment");

      if (!item) {
        // Match the regular attachment-import path: reuse an exact-content
        // Eagle item before asking Eagle to import, which avoids its duplicate dialog.
        const reusable = await this.findReusableEagleItemForLocalAttachment({ name: sourceName }, materialized.path);
        if (reusable.cancelled) throw new Error("已取消复用已有 Eagle 素材。");
        item = reusable.item;
      }

      if (!item) {
        const addResult = await this.addPathToEagle(await this.withContextEagleFolder({
          path: materialized.path,
          name: stripExtension(sourceName),
          tags,
          annotation: `Imported from Obsidian note: ${context.file.path}`
        }, context));
        item = await this.findImportedEagleItem({ name: sourceName }, tags, addResult);
      }

      item = await this.ensureImportedEagleItemTags(context, item);
      item = await this.ensureDroppedItemFolder(context, item);
      const itemId = getEagleItemId(item);
      const bridgeUrl = this.getEagleBridgeUrl(item);
      const url = await this.getEagleItemEmbedUrl(item);
      if (!item || (!bridgeUrl && !url)) throw new Error(`Eagle 未返回可引用的素材：${transferFile.name || "未知文件"}`);

      return this.buildReplacement({ name: sourceName }, {
        displayName: this.getCanonicalEagleFileName(item, sourceName),
        itemId,
        bridgeUrl: bridgeUrl || url,
        url
      });
    } finally {
      if (materialized.temporary) this.scheduleTemporaryDropCleanup(materialized.path);
    }
  }

  async handleEditorDrop(event, editor) {
    if (this.settings.autoImportAttachments === false) return;
    if (!event || event.defaultPrevented || !this.isEditorFileDrop(event)) return;
    const files = this.getTransferFiles(event.dataTransfer);
    if (!files.length || !files.every(file => isSupportedAttachment(file.name))) return;
    const target = this.getActiveMarkdownDropTarget(editor);
    if (!target) return;

    this.syncEditorCursorToDrop(target.editor, event);
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();

    const context = await this.getAssetContext(target.file, false);
    if (!context) throw new Error("无法取得当前笔记的 Eagle 上下文。");
    const replacements = [];
    for (const file of files) replacements.push(await this.buildDroppedEagleReference(context, file));
    if (!replacements.length) return;
    target.editor.replaceSelection(replacements.join("\n"));
    new Notice(files.length === 1 ? "已写入 Eagle 引用。" : `已写入 ${files.length} 个 Eagle 引用。`);
  }

  async importCurrentNoteAttachments() {
    const context = await this.getCurrentNoteContext();
    if (!context) return;
    await this.importAttachmentsForContext(context);
  }

  async importAttachmentsForContext(context, options = {}) {
    if (!context || this.unloaded || (options.shouldContinue && !options.shouldContinue())) return;
    const run = task => options.refresh === false
      ? task()
      : this.runWithReferenceViewRefreshPaused(task, context.file);
    if (context.kind === "canvas") {
      await run(async () => {
        await this.importCanvasAttachments(context, "", {
          silent: options.silent,
          shouldContinue: options.shouldContinue,
          trashImported: options.trashImported,
          scheduleRefresh: options.refresh !== false
        });
        if (options.organize !== false && !this.unloaded && (!options.shouldContinue || options.shouldContinue())) {
          const moved = await this.organizeCurrentContextEagleItemsIntoFolder(context, null, {
            createMissing: this.settings.autoFolderOnImport !== false
          });
          if (moved && !options.silent) new Notice(this.t("noticeOrganizedEagleFolder", { count: moved }));
        }
      });
      return;
    }

    const text = await this.app.vault.read(context.file);
    const { localLinks, externalLocalLinks, internetLinks } = this.collectMarkdownAttachmentLinks(text, context.file, {
      includeExternal: this.settings.importExternalLocalAttachments === true
    });
    if (!localLinks.length && !externalLocalLinks.length && !internetLinks.length) {
      if (options.organize === false) return;
      const moved = await this.organizeCurrentContextEagleItemsIntoFolder(context, text, {
        createMissing: this.settings.autoFolderOnImport !== false
      });
      if (moved && !options.silent) {
        new Notice(this.t("noticeOrganizedEagleFolder", { count: moved }));
      } else if (!moved && !options.silent) {
        new Notice(this.t("noticeNoLocalAttachments"));
      }
      return;
    }

    await run(async () => {
      await this.importAttachmentLinks(context, [...localLinks, ...externalLocalLinks], internetLinks, {
        silent: options.silent, sourceText: text, trashImported: options.trashImported, shouldContinue: options.shouldContinue
      });
      if (options.organize !== false && !this.unloaded && (!options.shouldContinue || options.shouldContinue())) {
        const moved = await this.organizeCurrentContextEagleItemsIntoFolder(context, null, {
          createMissing: this.settings.autoFolderOnImport !== false
        });
        if (moved && !options.silent) new Notice(this.t("noticeOrganizedEagleFolder", { count: moved }));
      }
    });
  }

  async importLocalAttachmentItemFromPanel(filePath, item, options = {}) {
    const sourceFile = this.app.vault.getAbstractFileByPath(filePath || "");
    if (!(sourceFile instanceof TFile) || !isSupportedSourceFile(sourceFile)) {
      new Notice(this.t("noticeOpenNoteOrCanvas"));
      return;
    }

    const localFile = item && item.__localFile;
    if (!(localFile instanceof TFile)) {
      new Notice(this.t("noticeNoAttachmentAtCursor"));
      return;
    }

    const context = await this.getAssetContext(sourceFile, true);
    if (!context) return;

    return this.runWithReferenceViewRefreshPaused(async () => {
      if (context.kind === "canvas") {
        return this.importCanvasAttachments(context, localFile.path, {
          silent: options.silent,
          trashImported: options.trashImported,
          importedByPath: options.importedByPath
        });
      }

      const text = await this.app.vault.read(sourceFile);
      const links = this.findLocalAttachmentLinks(text, sourceFile)
        .filter(link => link.file.path === localFile.path);
      const exact = links.find(link => (
        typeof item.__sourceStart === "number" &&
        typeof item.__sourceEnd === "number" &&
        link.start === item.__sourceStart &&
        link.end === item.__sourceEnd
      ));
      const selectedLinks = options.allMatches ? links : [exact || links[0]].filter(Boolean);
      if (!selectedLinks.length) {
        new Notice(this.t("noticeNoAttachmentAtCursor"));
        return;
      }
      return this.importAttachmentLinks(context, selectedLinks, [], {
        silent: options.silent,
        importedByPath: options.importedByPath,
        trashImported: options.trashImported,
        sourceText: text
      });
    }, sourceFile);
  }

  async importAttachmentItemFromLibraryReferences(item, sourceFiles, options, importer) {
    const files = (Array.isArray(sourceFiles) ? sourceFiles : [])
      .filter(file => file instanceof TFile && isSupportedSourceFile(file));
    if (!files.length) {
      new Notice(this.t("noticeOpenNoteOrCanvas"));
      return;
    }
    const sharedOptions = {
      ...options,
      silent: true,
      allMatches: true,
      trashImported: false,
      importedByPath: new Map(),
      importedByUrl: new Map()
    };
    const total = { success: 0, reused: 0, failed: 0 };
    for (const file of files) {
      const result = await importer(file.path, item, sharedOptions);
      if (!result) continue;
      total.success += Number(result.success) || 0;
      total.reused += Number(result.reused) || 0;
      total.failed += Number(result.failed) || 0;
    }
    if (!total.failed) {
      await this.trashImportedFiles(Array.from(sharedOptions.importedByPath.values())
        .filter(imported => imported && imported.sourceFile instanceof TFile));
    }
    if (!options.silent) new Notice(this.t("noticeProcessedAttachments", total));
    return total;
  }
  async importLocalAttachmentItemFromLibrary(item, sourceFiles = [], options = {}) {
    const localFile = item && item.__localFile;
    if (!(localFile instanceof TFile)) {
      new Notice(this.t("noticeNoAttachmentAtCursor"));
      return;
    }
    return this.importAttachmentItemFromLibraryReferences(
      item,
      sourceFiles,
      options,
      (filePath, selectedItem, sharedOptions) => this.importLocalAttachmentItemFromPanel(filePath, selectedItem, sharedOptions)
    );
  }

  async importExternalLocalAttachmentItemFromPanel(filePath, item, options = {}) {
    if (this.settings.importExternalLocalAttachments !== true) return;
    const sourceFile = this.app.vault.getAbstractFileByPath(filePath || "");
    if (!(sourceFile instanceof TFile) || !isSupportedSourceFile(sourceFile)) {
      new Notice(this.t("noticeOpenNoteOrCanvas"));
      return;
    }
    const localPath = String(item && item.__externalLocalPath || "");
    if (!localPath) return;
    const context = await this.getAssetContext(sourceFile, true);
    if (!context) return;

    return this.runWithReferenceViewRefreshPaused(async () => {
      if (context.kind === "canvas") {
        return this.importCanvasAttachments(context, localPath, {
          silent: options.silent,
          trashImported: options.trashImported,
          importedByPath: options.importedByPath
        });
      }
      const text = await this.app.vault.read(sourceFile);
      const links = this.findExternalLocalAttachmentLinks(text).filter(link => link.localPath === localPath);
      const exact = links.find(link => (
        typeof item.__sourceStart === "number" && typeof item.__sourceEnd === "number"
        && link.start === item.__sourceStart && link.end === item.__sourceEnd
      ));
      const selectedLinks = options.allMatches ? links : [exact || links[0]].filter(Boolean);
      if (selectedLinks.length) {
        return this.importAttachmentLinks(context, selectedLinks, [], {
          silent: options.silent,
          importedByPath: options.importedByPath,
          trashImported: options.trashImported,
          sourceText: text
        });
      }
    }, sourceFile);
  }

  async importExternalLocalAttachmentItemFromLibrary(item, sourceFiles = [], options = {}) {
    return this.importAttachmentItemFromLibraryReferences(
      item,
      sourceFiles,
      options,
      (filePath, selectedItem, sharedOptions) => this.importExternalLocalAttachmentItemFromPanel(filePath, selectedItem, sharedOptions)
    );
  }

  async importInternetAttachmentItemFromPanel(filePath, item, options = {}) {
    const sourceFile = this.app.vault.getAbstractFileByPath(filePath || "");
    if (!(sourceFile instanceof TFile) || !isSupportedSourceFile(sourceFile)) {
      new Notice(this.t("noticeOpenNoteOrCanvas"));
      return;
    }

    const sourceUrl = String(item && (item.url || item.fileURL || (item.__internetLink && item.__internetLink.url)) || "").trim();
    if (!/^https?:\/\//i.test(sourceUrl)) {
      new Notice(this.t("noticeNoAttachmentAtCursor"));
      return;
    }

    const context = await this.getAssetContext(sourceFile, true);
    if (!context) return;

    return this.runWithReferenceViewRefreshPaused(async () => {
      if (context.kind === "canvas") {
        return this.importCanvasAttachments(context, sourceUrl, {
          silent: options.silent,
          trashImported: options.trashImported,
          importedByUrl: options.importedByUrl
        });
      }
      const text = await this.app.vault.read(sourceFile);
      const links = this.findInternetAttachmentLinks(text)
        .filter(link => link.url === sourceUrl);
      const exact = links.find(link => (
        typeof item.__sourceStart === "number" &&
        typeof item.__sourceEnd === "number" &&
        link.start === item.__sourceStart &&
        link.end === item.__sourceEnd
      ));
      const selectedLinks = options.allMatches ? links : [exact || links[0]].filter(Boolean);
      if (!selectedLinks.length) {
        new Notice(this.t("noticeNoAttachmentAtCursor"));
        return;
      }
      return this.importAttachmentLinks(context, [], selectedLinks, {
        silent: options.silent,
        importedByUrl: options.importedByUrl,
        trashImported: options.trashImported,
        sourceText: text
      });
    }, sourceFile);
  }

  async importInternetAttachmentItemFromLibrary(item, sourceFiles = [], options = {}) {
    return this.importAttachmentItemFromLibraryReferences(
      item,
      sourceFiles,
      options,
      (filePath, selectedItem, sharedOptions) => this.importInternetAttachmentItemFromPanel(filePath, selectedItem, sharedOptions)
    );
  }

  async importCanvasAttachments(context, targetFilePath = "", options = {}) {
    const shouldContinue = () => !this.unloaded && (!options.shouldContinue || options.shouldContinue());
    const raw = options.sourceText !== undefined
      ? options.sourceText
      : await this.app.vault.read(context.file);
    let canvas;
    try {
      canvas = JSON.parse(raw);
    } catch (error) {
      console.warn("Failed to parse Canvas for import:", error);
      if (!options.silent) new Notice(this.t("noticeCanvasImportUnsupported"));
      return { success: 0, failed: 1, reused: 0, changed: false };
    }

    const nodes = Array.isArray(canvas && canvas.nodes) ? canvas.nodes : [];
    const importedByPath = options.importedByPath instanceof Map
      ? options.importedByPath
      : new Map();
    const importedByUrl = options.importedByUrl instanceof Map
      ? options.importedByUrl
      : new Map();
    const importedFiles = [];
    const replacements = new Map();
    let success = 0;
    let failed = 0;
    let reused = 0;
    let changed = false;

    for (const node of nodes) {
      if (!shouldContinue()) break;
      if (!node || typeof node !== "object") continue;
      const rawTarget = typeof node.file === "string" ? node.file : typeof node.url === "string" ? node.url : "";
      if (!rawTarget) continue;
      const internetUrl = /^https?:\/\//i.test(rawTarget) ? cleanExternalAttachmentUrl(rawTarget) : "";
      const externalPath = this.settings.importExternalLocalAttachments === true
        ? externalLocalPathFromTarget(rawTarget)
        : "";
      const cleaned = cleanAttachmentTarget(rawTarget);
      let file = null;
      let importKey = "";
      let importLink = null;
      if (internetUrl && !this.isEagleBridgeAssetUrl(internetUrl)) {
        importKey = internetUrl;
        importLink = {
          kind: "internet",
          original: rawTarget,
          target: internetUrl,
          url: internetUrl,
          name: getInternetAttachmentDisplayName("", internetUrl),
          start: 0,
          end: 0
        };
      } else if (externalPath) {
        try {
          if (!isSupportedCanvasAttachment(externalPath) || !nodeFs.statSync(externalPath).isFile()) continue;
        } catch (_) {
          continue;
        }
        importKey = externalPath;
        importLink = {
          original: rawTarget,
          target: cleaned,
          localPath: externalPath,
          name: nodePath.basename(externalPath),
          start: 0,
          end: 0
        };
      } else {
        if (typeof node.file !== "string" || !cleaned || isExternalLink(cleaned) || !isSupportedCanvasAttachment(cleaned)) continue;
        file = this.app.metadataCache.getFirstLinkpathDest(cleaned, context.file.path);
        if (!(file instanceof TFile) || !isSupportedCanvasAttachment(file.path)) continue;
        importKey = file.path;
        importLink = { original: node.file, target: cleaned, file, start: 0, end: 0 };
      }
      if (targetFilePath && importKey !== targetFilePath) continue;

      try {
        const importedItems = internetUrl ? importedByUrl : importedByPath;
        let imported = importedItems.get(importKey);
        if (imported) {
          reused += 1;
          let item = await this.ensureImportedEagleItemTags(context, imported.item);
          item = await this.ensureContextEagleFolder(context, item);
          imported = { ...imported, item };
          importedItems.set(importKey, imported);
        } else {
          imported = internetUrl
            ? await this.importOneInternetAttachment(context, importLink)
            : await this.importOneAttachment(context, importLink);
          if (imported) {
            importedItems.set(importKey, imported);
            if (imported.sourceFile instanceof TFile) importedFiles.push(imported);
          }
        }

        if (!imported) {
          failed += 1;
          continue;
        }

        const bridgeUrl = this.getEagleBridgeUrl(imported.item);
        if (!bridgeUrl) {
          failed += 1;
          continue;
        }

        replacements.set(node.id, { rawTarget, imported, bridgeUrl });
      } catch (error) {
        console.warn("Failed to import Canvas attachment:", node, error);
        failed += 1;
        if (internetUrl) {
          new Notice(`白板网络附件导入已停止：${importLink.name || internetUrl}\n${error.message || error}`);
          break;
        }
      }
    }

    if (!replacements.size && !failed) {
      if (!options.silent) new Notice(this.t("noticeCanvasImportUnsupported"));
      return { success, failed, reused, changed };
    }

    if (replacements.size && !this.unloaded) {
      const appliedPaths = new Set();
      const remainingPaths = new Set();
      // Import awaits Eagle; merge into the latest file instead of restoring old geometry.
      await this.app.vault.process(context.file, latestText => {
        if (this.unloaded) return latestText;
        const latest = JSON.parse(latestText);
        const latestNodes = Array.isArray(latest.nodes) ? latest.nodes : [];
        for (const node of latestNodes) {
          if (!node) continue;
          const replacement = replacements.get(node.id);
          const target = typeof node.file === "string" ? node.file : node.url;
          if (!replacement || target !== replacement.rawTarget) continue;
          const { imported, bridgeUrl } = replacement;
          const size = normalizeCanvasNodeSize(node, imported.sourceFile.name);
          node.type = "link";
          node.url = this.buildCanvasEagleBridgeUrl(bridgeUrl, imported.sourceFile.name);
          node.width = size.width;
          node.height = size.height;
          delete node.file;
          if (isPreviewableImage(imported.sourceFile.name)) {
            node.eagleBridgeManaged = true;
            node.eagleBridgeSourceUrl = bridgeUrl;
            node.eagleBridgeAspect = size.width / size.height;
            node.eagleBridgeLastWidth = size.width;
            node.eagleBridgeLastHeight = size.height;
          } else {
            delete node.eagleBridgeManaged;
            delete node.eagleBridgeSourceUrl;
            delete node.eagleBridgeAspect;
            delete node.eagleBridgeLastWidth;
            delete node.eagleBridgeLastHeight;
          }
          if (imported.sourceFile instanceof TFile) appliedPaths.add(imported.sourceFile.path);
          success += 1;
        }
        for (const node of latestNodes) {
          if (!node || typeof node.file !== "string") continue;
          const file = this.app.metadataCache.getFirstLinkpathDest(node.file, context.file.path);
          if (file instanceof TFile) remainingPaths.add(file.path);
        }
        changed = success > 0;
        return changed ? `${JSON.stringify(latest, null, 2)}\n` : latestText;
      });
      failed += replacements.size - success;
      if (changed && shouldContinue() && options.trashImported !== false) {
        await this.trashImportedFiles(importedFiles.filter(imported =>
          appliedPaths.has(imported.sourceFile.path) && !remainingPaths.has(imported.sourceFile.path)));
      }
      if (changed && options.scheduleRefresh !== false) this.scheduleReferenceViewRefresh(context.file);
    }

    if (!options.silent || failed) {
      new Notice(this.t("noticeProcessedAttachments", { success, reused, failed }));
    }
    return { success, failed, reused, changed };
  }

  async cleanupLocalCopiesForContext(context, options = {}) {
    if (!context) return { deleted: 0, skipped: 0 };

    const text = await this.app.vault.read(context.file);
    const refs = this.extractEagleBridgeItemReferences(text);
    if (!refs.length) {
      if (!options.silent) new Notice(this.t("noticeNoEagleBridgeLinks"));
      return { deleted: 0, skipped: 0 };
    }

    const protectedLocalPaths = options.protectedLocalPaths instanceof Set
      ? options.protectedLocalPaths
      : await this.getVaultReferencedLocalAttachmentPaths();
    const filesByName = options.filesByName instanceof Map
      ? options.filesByName
      : this.getSupportedVaultFilesByName();
    const filesByStem = options.filesByStem instanceof Map
      ? options.filesByStem
      : this.getSupportedVaultFilesByStem(filesByName);
    const deletedPaths = options.deletedPaths instanceof Set ? options.deletedPaths : new Set();
    const filesToTrash = new Map();
    let skipped = 0;

    for (const ref of refs) {
      const item = ref && ref.id ? await this.queryEagleItemInfo(ref.id) : null;
      if (!item) {
        skipped += 1;
        continue;
      }
      const candidateNames = await this.getLocalCopyCandidateNamesForEagleBridgeRef(ref, item);
      let matched = false;
      for (const name of candidateNames) {
        let files = (filesByName.get(name.toLowerCase()) || [])
          .filter(file => file.path !== context.file.path)
          .filter(file => !protectedLocalPaths.has(file.path))
          .filter(file => !deletedPaths.has(file.path));
        // Eagle may expose a rendered preview extension (for example .png)
        // although the Obsidian source file is .jfif. Only use a stem match
        // when it resolves to one unambiguous local attachment.
        if (!files.length) {
          const stem = stripExtension(name).trim().toLowerCase();
          if (stem) {
            files = (filesByStem.get(stem) || [])
              .filter(file => file.path !== context.file.path)
              .filter(file => !protectedLocalPaths.has(file.path))
              .filter(file => !deletedPaths.has(file.path));
          }
        }
        if (files.length === 1) {
          if (await this.isVerifiedLocalCopyOfEagleItem(files[0], item)) {
            filesToTrash.set(files[0].path, files[0]);
          } else {
            skipped += 1;
          }
          matched = true;
          break;
        }
        if (files.length > 1) {
          skipped += 1;
          matched = true;
          break;
        }
      }
      if (!matched) skipped += 1;
    }

    let deleted = 0;
    for (const file of filesToTrash.values()) {
      try {
        await this.trashLocalFile(file);
        deletedPaths.add(file.path);
        deleted += 1;
      } catch (error) {
        console.warn("Failed to trash local copy:", file.path, error);
        skipped += 1;
      }
    }

    if (!options.silent) {
      new Notice(this.t("noticeCleanedLocalCopies", { deleted, skipped }));
    }
    return { deleted, skipped };
  }

  getSupportedVaultFilesByName(files = this.app.vault.getFiles()) {
    const filesByName = new Map();
    for (const file of files) {
      if (!(file instanceof TFile)) continue;
      if (file.path.startsWith(".trash/") || file.path.startsWith(".obsidian/")) continue;
      if (isInsideEagleLibrary(file.path)) continue;
      if (!isSupportedAttachment(file.path)) continue;
      const key = file.name.toLowerCase();
      if (!filesByName.has(key)) filesByName.set(key, []);
      filesByName.get(key).push(file);
    }
    return filesByName;
  }

  async getVaultReferencedLocalAttachmentPaths(files = this.getAllObsidianAssetSourceFiles()) {
    const paths = new Set();
    for (const file of files) {
      const text = await this.app.vault.read(file);
      let links;
      if (file.extension === "canvas") {
        const canvas = JSON.parse(text);
        if (!canvas || !Array.isArray(canvas.nodes)) throw new Error(`Invalid Canvas: ${file.path}`);
        links = this.findCanvasAttachmentLinks(text, file);
        for (const node of canvas.nodes) {
          if (node?.type === "text" && typeof node.text === "string") {
            links.push(...this.findLocalAttachmentLinks(node.text, file));
          }
        }
      } else {
        links = this.findLocalAttachmentLinks(text, file);
        // An open editor may contain references not yet saved to disk.
        for (const leaf of this.app.workspace?.getLeavesOfType("markdown") || []) {
          if (leaf.view?.file?.path === file.path && leaf.view.editor) {
            links.push(...this.findLocalAttachmentLinks(leaf.view.editor.getValue(), file));
          }
        }
      }
      for (const link of links) {
        if (link.file instanceof TFile) paths.add(link.file.path);
      }
    }
    return paths;
  }

  async filesHaveSameContent(firstPath, secondPath) {
    try {
      const [firstStat, secondStat] = await Promise.all([
        nodeFs.promises.stat(firstPath),
        nodeFs.promises.stat(secondPath)
      ]);
      if (!firstStat.isFile() || !secondStat.isFile() || firstStat.size !== secondStat.size) return false;
      const digest = filePath => new Promise((resolve, reject) => {
        const hash = nodeCrypto.createHash("sha256");
        nodeFs.createReadStream(filePath).on("error", reject).on("data", chunk => hash.update(chunk)).on("end", () => resolve(hash.digest("hex")));
      });
      const [firstHash, secondHash] = await Promise.all([digest(firstPath), digest(secondPath)]);
      return firstHash === secondHash;
    } catch (error) {
      console.warn("Failed to verify local attachment copy:", error);
      return false;
    }
  }

  async isVerifiedLocalCopyOfEagleItem(file, item) {
    const localPath = this.getFullPath(file);
    const eaglePath = await this.getOriginalPathForEagleItem(item);
    return Boolean(localPath && eaglePath && await this.filesHaveSameContent(localPath, eaglePath));
  }

  getSupportedVaultFilesByStem(filesByName) {
    const filesByStem = new Map();
    for (const files of filesByName.values()) {
      for (const file of files) {
        const stem = stripExtension(file.name).trim().toLowerCase();
        if (!filesByStem.has(stem)) filesByStem.set(stem, []);
        filesByStem.get(stem).push(file);
      }
    }
    return filesByStem;
  }

  getAllObsidianAssetSourceFiles(files = this.app.vault.getFiles()) {
    return files
      .filter(file => file instanceof TFile && !isInsideEagleLibrary(file.path) && isSupportedSourceFile(file));
  }

  async getLocalCopyCandidateNamesForEagleBridgeRef(ref, knownItem = null) {
    const names = new Set();
    const addName = value => {
      const cleaned = cleanLocalCopyCandidateName(value);
      if (cleaned && isSupportedAttachment(cleaned)) names.add(cleaned);
    };
    addName(ref && ref.label);

    const item = knownItem || (ref && ref.id ? await this.queryEagleItemInfo(ref.id) : null);
    if (item) {
      addName(item.filename);
      addName(item.fileName);
      addName(item.name);
      addName(item.title);
      const displayName = getAssetDisplayName(item);
      addName(displayName);
      const rawExtension = item.ext || item.extension || getAssetExtension(item);
      const extension = normalizeExtension(rawExtension);
      if (extension) {
        for (const value of [item.name, item.title, displayName]) {
          const cleaned = cleanLocalCopyCandidateName(value);
          if (cleaned && !nodePath.extname(cleaned)) addName(`${cleaned}${extension}`);
        }
      }
    }

    return Array.from(names);
  }

  async handleRenderedImageContextMenu(event) {
    const target = event.target;
    if (!target || !target.closest) return;
    const image = target.closest("img, audio, video, .file-embed, .media-embed, .pdf-embed, .internal-embed, .eaglebridge-file-embed");
    if (!image || image.closest(".eaglebridge-note-assets-view")) return;

    const file = this.getRenderedImageSourceFile(image);
    if (!file || file.extension !== "md") return;

    const range = await this.findAssetRangeForRenderedImage(file, image);
    if (range && range.itemId) {
      const source = await this.app.vault.read(file);
      const reference = source.slice(range.start, range.end);
      const itemId = range.itemId;
      const referencedFiles = [file];
      const descriptors = [
        {
          title: this.t("copyAttachment"),
          icon: "eagle-outline",
          onClick: () => this.copyRenderedEagleAttachment(itemId)
        },
        {
          title: this.t("copyAttachmentReference"),
          icon: "eagle-outline",
          onClick: async () => {
            try {
              await navigator.clipboard.writeText(reference);
            } catch (_) {
              require("electron").clipboard.writeText(reference);
            }
            new Notice(this.t("noticeCopied", { value: reference }));
          }
        },
        {
          title: this.t("openInEagle"),
          icon: "eagle-outline",
          onClick: () => this.openRenderedEagleAttachment(itemId)
        }
      ];
      if (referencedFiles.length) {
        descriptors.push({
          title: "定位到引用位置",
          icon: "map-pin",
          children: referencedFiles.map(referencedFile => ({
            title: referencedFile.basename || referencedFile.path,
            icon: referencedFile.extension === "canvas" ? "layout-dashboard" : "file-text",
            onClick: async () => {
              await this.revealAssetInSource(referencedFile.path, {
                __sourceStart: range.start,
                __sourceEnd: range.end
              });
            }
          }))
        });
      }
      window.setTimeout(() => this.injectItemsIntoNativeMenu(descriptors), 30);
      return;
    }

    const link = range && range.link || await this.findAttachmentLinkForRenderedImage(file, image);
    if (!link) return;
    window.setTimeout(() => this.injectItemsIntoNativeMenu([{
      title: this.t("menuImportAttachment"),
      onClick: async () => {
        const context = await this.getCurrentNoteContext();
        if (!context) return;
        if (link.kind === "internet") {
          await this.importAttachmentLinks(context, [], [link]);
        } else {
          await this.importAttachmentLinks(context, [link]);
        }
      }
    }]), 30);
  }

  async copyRenderedEagleAttachment(itemId) {
    const item = await this.queryEagleItemInfo(itemId);
    const filePath = item && await this.getOriginalPathForEagleItem(item);
    if (!filePath) throw new Error("无法读取此附件的原始文件。");
    const { clipboard, nativeImage } = require("electron");
    const image = nativeImage.createFromPath(filePath);
    if (!image.isEmpty()) {
      clipboard.writeImage(image);
      return;
    }
    clipboard.writeBuffer("application/x-eaglebridge-attachment", nodeFs.readFileSync(filePath));
    clipboard.writeText(`file:///${filePath.replace(/\\/g, "/")}`);
  }

  async openRenderedEagleAttachment(itemId) {
    await this.openEagleItem(itemId);
  }

  injectItemsIntoNativeMenu(descriptors) {
    const menus = Array.from(document.querySelectorAll(".menu"));
    const menu = menus[menus.length - 1];
    if (!menu || menu.querySelector(".eaglebridge-import-rendered-image")) return;

    let activeSubmenu = null;
    const runDescriptor = async descriptor => {
      try {
        document.body.click();
        await descriptor.onClick();
      } catch (error) {
        this.reportDesktopError("attachment-menu", error);
        console.warn(`Failed to ${descriptor.title}:`, error);
        new Notice(`${descriptor.title}失败：${error && error.message ? error.message : error}`);
      }
    };
    const addItem = descriptor => {
      const item = document.createElement("div");
      item.className = "menu-item eaglebridge-import-rendered-image";
      const iconElement = document.createElement("div");
      iconElement.className = "menu-item-icon";
      if (descriptor.icon !== "") require("obsidian").setIcon(iconElement, descriptor.icon || "eagle-outline");
      const titleElement = document.createElement("div");
      titleElement.className = "menu-item-title";
      titleElement.textContent = descriptor.title;
      item.append(iconElement, titleElement);
      const children = Array.isArray(descriptor.children) ? descriptor.children : [];
      if (children.length) {
        item.addClass("has-submenu");
        const submenuIcon = document.createElement("div");
        submenuIcon.className = "menu-item-submenu-icon";
        require("obsidian").setIcon(submenuIcon, "chevron-right");
        item.append(submenuIcon);
      }
      item.addEventListener("mouseenter", () => {
        for (const sibling of menu.querySelectorAll(".menu-item")) {
          sibling.removeClass("selected");
          sibling.removeClass("is-selected");
        }
        item.addClass("selected");
        item.addClass("is-selected");
        if (!children.length) return;
        activeSubmenu?.hide();
        const submenu = new Menu();
        for (const child of children) {
          submenu.addItem(menuItem => menuItem
            .setTitle(child.title)
            .setIcon(child.icon || "file-text")
            .onClick(() => runDescriptor(child)));
        }
        const rect = item.getBoundingClientRect();
        submenu.showAtPosition({ x: rect.right - 4, y: rect.top - 4 });
        activeSubmenu = submenu;
      });
      item.addEventListener("mouseleave", () => {
        item.removeClass("selected");
        item.removeClass("is-selected");
      });
      item.addEventListener("click", event => {
        event.preventDefault();
        event.stopPropagation();
        if (!children.length) void runDescriptor(descriptor);
      });
      return item;
    };

    const items = (Array.isArray(descriptors) ? descriptors : [])
      .filter(item => item && item.title && (typeof item.onClick === "function" || Array.isArray(item.children)))
      .map(addItem);

    const nativeItem = menu.querySelector(".menu-item:not(.eaglebridge-import-rendered-image)");
    const itemContainer = nativeItem && nativeItem.parentElement || menu;
    let separator = nativeItem && nativeItem.previousElementSibling;
    if (!separator || !separator.classList.contains("menu-separator")) {
      separator = document.createElement("div");
      separator.className = "menu-separator";
      itemContainer.insertBefore(separator, nativeItem || itemContainer.firstChild);
    }
    for (const item of items) {
      itemContainer.insertBefore(item, separator);
    }
  }

  handleRenderedImagePointerDown(event) {
    const image = this.getRenderedImageFromEvent(event);
    this.renderedImagePointerDown = image
      ? {
        image,
        pointerId: event.pointerId,
        clientX: Number(event.clientX) || 0,
        clientY: Number(event.clientY) || 0
      }
      : null;
  }

  handleRenderedImagePointerUp(event) {
    const pointer = this.renderedImagePointerDown;
    this.renderedImagePointerDown = null;
    if (!pointer || pointer.pointerId !== event.pointerId) return;

    const deltaX = (Number(event.clientX) || 0) - pointer.clientX;
    const deltaY = (Number(event.clientY) || 0) - pointer.clientY;
    if (Math.hypot(deltaX, deltaY) > 6) {
      this.suppressRenderedImageClickUntil = Date.now() + 450;
      return;
    }
    if (this.getRenderedImageFromEvent(event) !== pointer.image) return;
    void this.handleRenderedImageClick(event);
  }

  async handleRenderedImageClick(event) {
    if (Date.now() < this.suppressRenderedImageClickUntil) return;
    const image = this.getRenderedImageFromEvent(event);
    if (!image) return;

    if (image.closest(".eaglebridge-note-assets-view")) return;

    // A normal click is usually preceded by pointerup. Treat both as one action
    // so special Live Preview embeds can be handled without double-scrolling.
    const now = Date.now();
    const last = this.lastRenderedImageActivation;
    if (last && last.image === image && now - last.at < 500) return;
    this.lastRenderedImageActivation = { image, at: now };

    const file = this.getRenderedImageSourceFile(image);
    if (!file) return;
    if (file.extension === "canvas") {
      const items = await this.getSourceAttachmentReferences(file);
      const identity = this.getRenderedAttachmentIdentity(image);
      const nodeId = image.closest("[data-node-id]")?.getAttribute("data-node-id");
      const matching = items.filter(candidate => this.getAssetIdentityScore(candidate, identity) >= 100);
      const item = matching.find(candidate => nodeId && candidate.__canvasNodeId === nodeId)
        || (matching.length === 1 ? matching[0] : null)
        || (extractEagleBridgeItemIdFromText(identity.src) ? matching[0] : null);
      const itemId = extractEagleBridgeItemIdFromText(identity.src);
      if (item) await this.scrollReferenceViewsToAsset(file.path, { assetKey: item.id, itemId });
      return;
    }
    if (file.extension !== "md") return;
    const sourceView = image.closest && image.closest(".markdown-preview-view, .markdown-source-view");
    if (!sourceView) return;

    const range = await this.findAssetRangeForRenderedImage(file, image);
    if (!range) return;
    await this.scrollReferenceViewsToAsset(file.path, range);
  }

  getRenderedImageFromEvent(event) {
    const target = event && event.target;
    // Do not walk ancestors or descendants here. In a table, for example, a
    // text cell can share an ancestor with an image cell; only the image itself
    // is allowed to drive the side-panel selection.
    return target && target.tagName === "IMG" ? target : null;
  }

  getRenderedImageSourceFile(image) {
    const sourceElement = image && image.closest ? image.closest("[data-path]") : null;
    const sourcePath = sourceElement && sourceElement.getAttribute ? sourceElement.getAttribute("data-path") : "";
    if (sourcePath) {
      const sourceFile = this.app.vault.getAbstractFileByPath(sourcePath);
      if (sourceFile instanceof TFile) return sourceFile;
    }
    const activeFile = this.app.workspace.getActiveFile();
    return activeFile instanceof TFile ? activeFile : null;
  }

  async findAssetRangeForRenderedImage(noteFile, image) {
    const text = await this.app.vault.read(noteFile);
    const identity = this.getRenderedAttachmentIdentity(image);
    const src = identity.src;
    const cleanId = extractEagleBridgeItemIdFromText(src);
    const refs = this.extractEagleBridgeItemReferences(text);

    if (cleanId) {
      const byId = this.chooseRenderedImageReference(noteFile, image, refs.filter(ref => ref.id === cleanId));
      if (byId) return { start: byId.start, end: byId.end, itemId: cleanId };
      return null;
    }

    for (const name of src ? [] : identity.names) {
      const cleanAlt = cleanEagleBridgeLabel(name);
      const byLabel = cleanAlt && this.chooseRenderedImageReference(noteFile, image,
        refs.filter(ref => cleanEagleBridgeLabel(ref.label) === cleanAlt));
      if (byLabel) return { start: byLabel.start, end: byLabel.end, itemId: byLabel.id };
    }

    // EagleBridge URLs carry a stable item ID. Resolve them before matching a
    // local attachment by filename, since local and Eagle copies can share a name.
    const localOrInternet = await this.findAttachmentLinkForRenderedImage(noteFile, image);
    if (localOrInternet) {
      return {
        start: localOrInternet.start,
        end: localOrInternet.end,
        assetKey: localOrInternet.file ? `local:${localOrInternet.file.path}`
          : localOrInternet.localPath ? `external-local:${localOrInternet.localPath}`
          : `internet:${localOrInternet.url}`,
        link: localOrInternet
      };
    }

    return null;
  }

  async scrollReferenceViewsToAsset(filePath, range) {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
      const view = leaf.view;
      if (view && typeof view.scrollToAssetRange === "function") {
        await view.scrollToAssetRange(filePath, range);
      }
    }
  }

  async findAttachmentLinkForRenderedImage(noteFile, image) {
    const text = await this.app.vault.read(noteFile);
    const { localLinks: links, externalLocalLinks, internetLinks } = this.collectMarkdownAttachmentLinks(text, noteFile);

    const identity = this.getRenderedAttachmentIdentity(image);
    const candidates = [
      ...links.map(link => ({ link, item: { __assetSource: "local", __localFile: link.file, __localTarget: link.target, name: link.file.name } })),
      ...externalLocalLinks.map(link => ({ link, item: { __assetSource: "external-local", __externalLocalPath: link.localPath, name: link.name } })),
      ...internetLinks.map(link => ({ link, item: { __assetSource: "internet", url: link.url, name: link.name } }))
    ].map(candidate => ({ ...candidate, score: this.getAssetIdentityScore(candidate.item, identity) }));
    const bestScore = Math.max(0, ...candidates.map(candidate => candidate.score));
    return bestScore ? this.chooseRenderedImageReference(noteFile, image,
      candidates.filter(candidate => candidate.score === bestScore).map(candidate => candidate.link)) : null;
  }

  chooseRenderedImageReference(file, image, candidates) {
    if (candidates.length === 1) return candidates[0];
    const leaf = this.app.workspace.getLeavesOfType("markdown")
      .find(candidate => candidate.view.file?.path === file.path && candidate.view.containerEl.contains(image));
    const cm = leaf?.view.editor?.cm;
    if (!cm?.dom?.contains(image)) return null;
    try {
      const position = cm.posAtDOM(image);
      const exact = candidates.filter(candidate => candidate.start <= position && candidate.end >= position);
      if (exact.length === 1) return exact[0];
      const line = cm.state.doc.lineAt(position);
      const inLine = candidates.filter(candidate => candidate.start >= line.from && candidate.start <= line.to);
      return inLine.length === 1 ? inLine[0] : null;
    } catch (_) { return null; }
  }

  getRenderedAttachmentIdentity(element) {
    const source = element && element.matches && element.matches("[src], [href], [data-href]")
      ? element
      : element && element.querySelector && element.querySelector("[src], [href], [data-href]");
    const read = name => String(source && source.getAttribute(name) || element && element.getAttribute && element.getAttribute(name) || "").trim();
    const src = safeDecode(source?.currentSrc || read("src") || read("data-src") || read("href") || read("data-href"));
    const names = [read("alt"), read("aria-label"), read("data-href"), String(element && element.textContent || "").trim(), safeDecode(nodePath.basename(src.split("?")[0]))]
      .filter(Boolean);
    return { src, names: Array.from(new Set(names)) };
  }

  async prepareEagleBridgeRepairCandidates(ref) {
    const context = await this.getCurrentNoteContext(false);
    if (!context || !ref || !ref.id) return null;

    const text = await this.app.vault.read(context.file);
    const locatedRef = this.resolveRepairRefFromText(text, ref);
    if (!locatedRef) return null;

    const currentText = text.slice(locatedRef.start, locatedRef.end);
    const parsedRef = this.extractEagleBridgeItemReferences(currentText)[0] || {};
    const currentRef = Object.assign({}, locatedRef, parsedRef, {
      label: parsedRef.label || locatedRef.label || ref.label,
      start: locatedRef.start,
      end: locatedRef.end
    });
    const currentItem = await this.queryEagleItemInfo(currentRef.id);
    const candidates = await this.findConservativeDuplicateCandidates(currentRef, currentItem, context);
    return { context, ref: currentRef, candidates };
  }

  resolveRepairRefFromText(text, ref) {
    const refs = this.extractEagleBridgeItemReferences(text);
    const cleanId = stripInfoSuffix(ref && ref.id);
    if (!cleanId) return null;

    if (typeof ref.start === "number" && typeof ref.end === "number") {
      const inRange = refs.find(item => item.start === ref.start && item.end === ref.end);
      if (inRange) return Object.assign({}, inRange, { label: inRange.label || ref.label });
    }

    const sameId = refs.filter(item => item.id === cleanId);
    if (sameId.length === 1) return Object.assign({}, sameId[0], { label: sameId[0].label || ref.label });

    const expectedLabel = cleanEagleBridgeLabel(ref.label);
    if (expectedLabel) {
      const sameLabel = sameId.filter(item => cleanEagleBridgeLabel(item.label) === expectedLabel);
      if (sameLabel.length === 1) return Object.assign({}, sameLabel[0], { label: sameLabel[0].label || ref.label });
    }

    if (sameId.length > 1 && typeof ref.start === "number") {
      const sorted = sameId.slice().sort((a, b) => Math.abs(a.start - ref.start) - Math.abs(b.start - ref.start));
      return Object.assign({}, sorted[0], { label: sorted[0].label || ref.label });
    }

    return null;
  }

  async applyEagleBridgeLinkReplacement(ref, replacementId) {
    const context = await this.getCurrentNoteContext(false);
    if (!context || !ref || !replacementId) return false;

    const text = await this.app.vault.read(context.file);
    const locatedRef = this.resolveRepairRefFromText(text, ref);
    if (!locatedRef) return false;

    const currentText = text.slice(locatedRef.start, locatedRef.end);
    const currentId = stripInfoSuffix(locatedRef.id);
    const nextSegment = currentText.replace(
      new RegExp(`(https?:\\/\\/localhost:\\d+\\/images\\/)${escapeRegExp(currentId)}(\\.info)`, "g"),
      `$1${stripInfoSuffix(replacementId)}$2`
    );
    if (nextSegment === currentText) return false;

    const nextText = text.slice(0, locatedRef.start) + nextSegment + text.slice(locatedRef.end);
    await this.app.vault.modify(context.file, nextText);
    await this.syncEagleBridgeItemTags(context, [replacementId], false);
    await this.rememberCurrentFileEagleBridgeIds(context.file);
    return true;
  }

  async importAttachmentAtCursor(editor, view) {
    const context = await this.getCurrentNoteContext();
    if (!context || !view || !view.file) return;

    const match = this.getImportableAttachmentAtCursor(editor, view);
    if (!match) {
      new Notice(this.t("noticeNoAttachmentAtCursor"));
      return;
    }
    const { cursor, link } = match;
    const sourceText = editor.getValue();
    const offset = editor.posToOffset({ line: cursor.line, ch: 0 });
    await this.importAttachmentLinks(context, [{ ...link, start: offset + link.start, end: offset + link.end }], [], { sourceText });
  }

  getImportableAttachmentAtCursor(editor, view) {
    if (!editor || !view || !view.file) return null;
    const cursor = editor.getCursor();
    const lineText = editor.getLine(cursor.line);
    const links = this.findLocalAttachmentLinks(lineText, view.file)
      .filter(link => link.start <= cursor.ch && cursor.ch <= link.end);
    return links.length ? { cursor, lineText, link: links[0] } : null;
  }

  async importAttachmentLinks(context, links, internetLinks = [], options = {}) {
    const shouldContinue = () => !this.unloaded && (!options.shouldContinue || options.shouldContinue());
    const replacements = [];
    const importedFiles = [];
    const importedByPath = options.importedByPath instanceof Map
      ? options.importedByPath
      : new Map();
    const importedByUrl = options.importedByUrl instanceof Map
      ? options.importedByUrl
      : new Map();
    const sourceText = options.sourceText !== undefined
      ? options.sourceText
      : await this.app.vault.read(context.file);
    const sourceLinks = Object.values(this.collectMarkdownAttachmentLinks(sourceText, context.file)).flat();
    let success = 0;
    let failed = 0;
    let reused = 0;

    for (const link of links) {
      if (!shouldContinue()) break;
      try {
        const importKey = link.file instanceof TFile ? link.file.path : link.localPath;
        if (!importKey) throw new Error("无法确定本地附件路径。");
        let imported = importedByPath.get(importKey);
        if (imported) {
          reused += 1;
          let item = await this.ensureImportedEagleItemTags(context, imported.item);
          item = await this.ensureContextEagleFolder(context, item);
          imported = { ...imported, item };
          importedByPath.set(importKey, imported);
        } else {
          imported = await this.importOneAttachment(context, link);
          if (imported) {
            importedByPath.set(importKey, imported);
            if (imported.sourceFile instanceof TFile) importedFiles.push(imported);
          }
        }
        if (!imported) {
          failed += 1;
          continue;
        }
        const sizedReplacement = preserveAttachmentDisplaySize(link.original, imported.replacement);
        replacements.push({
          link, imported, value: sizedReplacement
        });
      } catch (error) {
        console.warn("Failed to import attachment:", link, error);
        failed += 1;
      }
    }

    for (const link of internetLinks) {
      if (!shouldContinue()) break;
      try {
        const importKey = link.url;
        let imported = importedByUrl.get(importKey);
        if (imported) {
          reused += 1;
          let item = await this.ensureImportedEagleItemTags(context, imported.item);
          item = await this.ensureContextEagleFolder(context, item);
          imported = { ...imported, item };
          importedByUrl.set(importKey, imported);
        } else {
          imported = await this.importOneInternetAttachment(context, link);
          if (imported) {
            importedByUrl.set(importKey, imported);
          }
        }
        if (!imported) {
          failed += 1;
          continue;
        }
        const sizedReplacement = preserveAttachmentDisplaySize(link.original, imported.replacement);
        replacements.push({
          link, imported, value: sizedReplacement
        });
      } catch (error) {
        console.warn("Failed to import internet attachment:", link, error);
        failed += 1;
        new Notice(`网络附件导入已停止：${link.name || link.url}\n${error.message || error}`);
        break;
      }
    }

    // Finish verified imports even when a sidebar refresh cancels the next one.
    if (replacements.length && !this.unloaded) {
      let applied = [];
      await this.app.vault.process(context.file, latestText => {
        if (this.unloaded) return latestText;
        const latestLinks = Object.values(this.collectMarkdownAttachmentLinks(latestText, context.file)).flat();
        const merged = mergeAttachmentReplacements(sourceText, latestText, replacements, sourceLinks, latestLinks);
        applied = merged.applied;
        return merged.text;
      });
      success = applied.length;
      failed += replacements.length - success;
      if (shouldContinue() && options.trashImported !== false) {
        const appliedPaths = new Set(applied.filter(replacement => replacement.imported.sourceFile instanceof TFile)
          .map(replacement => replacement.imported.sourceFile.path));
        await this.trashImportedFiles(importedFiles.filter(imported => appliedPaths.has(imported.sourceFile.path)));
      }
    }
    // Metadata lookup awaits Eagle too; never restore a snapshot if editing continued.
    if (shouldContinue()) {
      const latestText = await this.app.vault.read(context.file);
      const normalizedText = await this.normalizeEagleBridgeReferenceLabels(context, latestText);
      if (normalizedText !== latestText) {
        await this.app.vault.process(context.file, current => shouldContinue() && current === latestText ? normalizedText : current);
      }
    }

    if (!options.silent || failed) {
      new Notice(this.t("noticeProcessedAttachments", { success, reused, failed }));
    }
    return { success, reused, failed };
  }

  async importOneAttachment(context, link) {
    const externalPath = String(link && link.localPath || "");
    const sourceFile = link.file instanceof TFile
      ? link.file
      : { name: link.name || nodePath.basename(externalPath), path: externalPath };
    const fullPath = link.file instanceof TFile ? this.getFullPath(sourceFile) : externalPath;
    if (!fullPath) {
      new Notice(this.t("noticeCannotResolvePath", { path: sourceFile.path }));
      return null;
    }

    const tags = this.getImportContextTags(context);
    const reusable = await this.findReusableEagleItemForLocalAttachment(sourceFile, fullPath);
    if (reusable.cancelled) return null;

    let item = reusable.item;
    if (!item) {
      const name = stripExtension(sourceFile.name);
      const addResult = await this.addPathToEagle(await this.withContextEagleFolder({
        path: fullPath,
        name,
        tags,
        annotation: `Imported from Obsidian note: ${context.file.path}`
      }, context));
      item = await this.findImportedEagleItem(sourceFile, tags, addResult);
    }

    item = await this.ensureImportedEagleItemTags(context, item);
    // Import endpoints may return only partial item data. Read Eagle's stored
    // metadata before composing Markdown so the visible filename is canonical.
    item = await this.getAuthoritativeEagleItem(item);
    item = await this.ensureContextEagleFolder(context, item);
    const itemId = getEagleItemId(item);
    const bridgeUrl = this.getEagleBridgeUrl(item);
    const url = await this.getEagleItemEmbedUrl(item);
    if (!bridgeUrl && !url) {
      new Notice(this.t("noticeNoEmbedUrl", { name: sourceFile.name }));
      return null;
    }

    return {
      item,
      sourceFile,
      replacement: this.buildReplacement(sourceFile, {
        displayName: this.getCanonicalEagleFileName(item, sourceFile.name),
        itemId,
        bridgeUrl: bridgeUrl || url,
        url
      })
    };
  }

  async findReusableEagleItemForLocalAttachment(sourceFile, fullPath) {
    const sourceName = String(sourceFile && sourceFile.name || "");
    const baseName = stripExtension(sourceName).trim();
    const expectedExtension = normalizeExtension(nodePath.extname(sourceName));
    if (!sourceName || !expectedExtension) return { item: null, cancelled: false };

    let sourceSize = 0;
    try {
      sourceSize = Number(nodeFs.statSync(fullPath).size) || 0;
    } catch (error) {
      console.warn("Could not read local attachment size before Eagle import:", error);
      return { item: null, cancelled: false };
    }

    const exactContentMatches = await this.findEagleItemsByContentHash(fullPath, sourceSize, expectedExtension);
    if (exactContentMatches.length) {
      return this.chooseReusableEagleItem(
        exactContentMatches,
        "Eagle 中找到内容完全相同的素材。将复用选中的旧素材，并同步当前笔记的标签、文件夹与引用链接。"
      );
    }

    if (!baseName) return { item: null, cancelled: false };
    const listed = await this.queryEagleItemsByKeyword(baseName);
    const confirmed = [];
    const ambiguous = [];
    for (const listedItem of listed) {
      const candidateId = stripInfoSuffix(getEagleItemId(listedItem));
      if (!candidateId || isEagleItemTrashed(listedItem)) continue;

      const candidate = await this.queryEagleItemInfo(candidateId, { force: true }) || listedItem;
      if (isEagleItemTrashed(candidate)) continue;
      if (!isLikelySameAssetByName(candidate, baseName)) continue;
      if (normalizeExtension(getAssetExtension(candidate)) !== expectedExtension) continue;
      if (!await this.hasEagleItemOriginalFile(candidate)) continue;

      const signature = getEagleItemMatchSignature(candidate);
      const candidateSize = Number(signature && signature.size) || 0;
      if (sourceSize && candidateSize) {
        if (candidateSize === sourceSize) confirmed.push(candidate);
      } else {
        ambiguous.push(candidate);
      }
    }

    const candidates = uniqueItemsById([...confirmed, ...ambiguous]);
    if (!candidates.length) return { item: null, cancelled: false };
    return this.chooseReusableEagleItem(
      candidates,
      "Eagle 中找到名称、扩展名与大小相符的素材。请选择正确项目；取消后不会导入新副本。",
      candidates.length === 1 && confirmed.length === 1
    );
  }

  async findEagleItemsByContentHash(fullPath, sourceSize, extension) {
    try {
      const hash = await this.getLocalFileContentHash(fullPath);
      return await this.findEagleItemsByContentSignature({ hash, size: sourceSize, extension });
    } catch (error) {
      console.warn("Eagle content-hash duplicate lookup unavailable; using name fallback:", error);
      return [];
    }
  }

  async findEagleItemsByContentSignature({ hash, size, extension }) {
    if (!hash || !size) return [];

    let payload;
    try {
      payload = await this.requestEagleHelperJson("item/find-by-content-hash", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          hash,
          size,
          extension,
          algorithm: "sha256"
        })
      });
    } catch (error) {
      // The desktop can verify original bytes through Eagle's ordinary API
      // even when the optional helper service has not started.
      const matches = [];
      const base = this.settings.eagleApiBaseUrl.replace(/\/+$/, "");
      for (let offset = 0; ; offset += 200) {
        const body = await this.requestEagleApiJson({
          url: `${base}/api/item/list?limit=200&offset=${offset}&orderBy=CREATEDATE`, method: "GET"
        });
        if (!Array.isArray(body.data)) throw new Error("Eagle 未返回可验证的素材列表，已停止导入。");
        for (const item of body.data) {
          if (isEagleItemTrashed(item) || Number(item.size) !== size) continue;
          const path = await this.getOriginalPathForEagleItem(item);
          if (!path) throw new Error("无法读取 Eagle 素材原文件以确认是否已导入，已停止导入。");
          if (await this.getLocalFileContentHash(path) === hash) matches.push(item);
        }
        if (body.data.length < 200) break;
      }
      return uniqueItemsById(matches).sort((a, b) => getItemTime(a) - getItemTime(b));
    }

    const helperItems = payload.data && Array.isArray(payload.data.items)
      ? payload.data.items
      : Array.isArray(payload.data)
        ? payload.data
        : Array.isArray(payload.items)
          ? payload.items
          : [];
    const resolved = [];
    for (const helperItem of helperItems) {
      const itemId = stripInfoSuffix(getEagleItemId(helperItem));
      if (!itemId || isEagleItemTrashed(helperItem)) continue;
      const item = await this.queryEagleItemInfo(itemId, { force: true }) || helperItem;
      if (!isEagleItemTrashed(item)) resolved.push(item);
    }
    return uniqueItemsById(resolved)
      .sort((a, b) => getItemTime(a) - getItemTime(b));
  }

  async getLocalFileContentHash(fullPath, algorithm = "sha256") {
    return new Promise((resolve, reject) => {
      const hash = nodeCrypto.createHash(algorithm);
      const stream = nodeFs.createReadStream(fullPath);
      stream.on("error", reject);
      stream.on("data", chunk => hash.update(chunk));
      stream.on("end", () => resolve(hash.digest("hex")));
    });
  }

  async getInternetContentSignature(url, extension) {
    if (!url) return null;

    const response = await requestUrl({ url, method: "GET" });
    const arrayBuffer = response && response.arrayBuffer;
    if (!arrayBuffer || !arrayBuffer.byteLength) return null;

    const bytes = Buffer.from(arrayBuffer);
    // Avoid keeping unexpectedly large remote downloads in the Obsidian process.
    if (bytes.byteLength > 50 * 1024 * 1024) return null;
    return {
      hash: nodeCrypto.createHash("sha256").update(bytes).digest("hex"),
      size: bytes.byteLength,
      extension: normalizeExtension(extension)
    };
  }

  getInternetAttachmentExtension(link) {
    const labeledName = String(link && link.name || "");
    let urlPath = "";
    try {
      urlPath = new URL(String(link && link.url || "")).pathname;
    } catch (_) {
      urlPath = String(link && link.url || "").split("?")[0];
    }
    return normalizeExtension(nodePath.extname(labeledName) || nodePath.extname(urlPath));
  }

  async chooseReusableEagleItem(candidates, description, autoReuseSingle = true) {
    if (!candidates.length) return { item: null, cancelled: false };
    if (candidates.length === 1 && autoReuseSingle) {
      return { item: candidates[0], cancelled: false };
    }

    const choice = await chooseInObsidianModal(
      this.app,
      "选择要复用的 Eagle 素材",
      description,
      candidates.map((candidate, index) => {
        const signature = getEagleItemMatchSignature(candidate);
        const dimensions = signature && signature.width && signature.height
          ? `${signature.width} x ${signature.height}`
          : "尺寸未知";
        const size = signature && signature.size
          ? `${Math.round(signature.size / 1024)} KB`
          : "大小未知";
        return {
          value: getEagleItemId(candidate),
          label: `${getAssetDisplayName(candidate)} · ${dimensions} · ${size} · ${getEagleItemId(candidate)}`,
          cta: index === 0
        };
      }),
      "取消导入"
    );
    if (!choice) return { item: null, cancelled: true };
    return {
      item: candidates.find(candidate => String(getEagleItemId(candidate)) === String(choice)) || null,
      cancelled: false
    };
  }

  async importOneInternetAttachment(context, link) {
    const tags = this.getImportContextTags(context);
    const fileName = link.name || nodePath.basename(String(link.url).split("?")[0]) || "internet-image";
    const name = stripExtension(fileName);
    const extension = this.getInternetAttachmentExtension(link);

    // Eagle's addFromURL duplicate dialog does not return the surviving item ID.
    // Resolve byte-identical remote assets before calling Eagle so a duplicate never
    // enters that ambiguous state and the note can only receive a verified ID.
    let item = null;
    const contentSignature = await this.getInternetContentSignature(link.url, extension);
    if (!contentSignature) throw new Error("无法确认网络附件的内容，已停止导入并保留原链接。");
    const matches = await this.findEagleItemsByContentSignature(contentSignature);
    if (matches.length) item = matches[0];

    if (!item) {
      const addResult = await this.addUrlToEagle(await this.withContextEagleFolder({
        url: link.url,
        name,
        tags,
        annotation: `Imported from internet URL in Obsidian note: ${context.file.path}`
      }, context));
      item = await this.resolveInternetItemAfterAdd(addResult, contentSignature);
      if (!item) {
        throw new Error("Eagle 已接收导入，但未能确认素材 ID。已保留原链接并停止本轮导入；下次将先检查已有素材，不直接重复下载。");
      }
    }

    item = await this.ensureImportedEagleItemTags(context, item);
    // addFromURL frequently returns an id/url stub instead of the final item
    // filename. Always fetch the stored Eagle record before creating Markdown.
    item = await this.getAuthoritativeEagleItem(item);
    item = await this.ensureContextEagleFolder(context, item);
    const itemId = getEagleItemId(item);
    const bridgeUrl = this.getEagleBridgeUrl(item);
    const url = await this.getEagleItemEmbedUrl(item);
    if (!bridgeUrl && !url) {
      new Notice(this.t("noticeNoEmbedUrl", { name: link.name || link.url }));
      return null;
    }

    return {
      item,
      sourceFile: { name: this.getCanonicalEagleFileName(item, fileName) },
      replacement: this.buildReplacement({ basename: name, name: link.name || name }, {
        displayName: this.getCanonicalEagleFileName(item, fileName || link.name || name),
        itemId,
        bridgeUrl: bridgeUrl || url,
        url
      })
    };
  }

  async addPathToEagle(data) {
    const base = this.settings.eagleApiBaseUrl.replace(/\/+$/, "");
    const response = await requestUrl({
      url: `${base}/api/item/addFromPath`,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data)
    });
    const body = response.json;
    if (body && body.status && body.status !== "success") {
      throw new Error(body.message || "Eagle addFromPath failed.");
    }
    return body;
  }

  withEagleFolder(data, folderIdOverride = null) {
    const folderId = String(folderIdOverride || this.settings.eagleFolderId || "").trim();
    if (!folderId) return data;
    return Object.assign({}, data, {
      folderId,
      folderID: folderId
    });
  }

  async withContextEagleFolder(data, context, options = {}) {
    const folderId = await this.resolveEagleFolderIdForContext(context, {
      createMissing: options.createMissing !== false && this.settings.autoFolderOnImport !== false
    });
    return this.withEagleFolder(data, folderId);
  }

  // Folder names share the stable note/Canvas identity used by tags. This
  // prevents ordinary same-title notes from being merged into one Eagle folder.
  async getManagedEagleFolderPathForContext(context) {
    if (!context || !(context.file instanceof TFile)) return "";
    const identity = String(context.identity || await this.getEagleFolderIdentityForFile(context.file) || "").trim();
    return this.buildManagedEagleFolderPath(context.file.path, identity);
  }

  async getEagleFolderIdentityForFile(file) {
    if (!(file instanceof TFile)) return "";
    return file.extension === "canvas"
      ? this.getCanvasIdentity(file)
      : this.getNoteIdentity(file);
  }

  buildManagedEagleFolderPath(filePath, identity) {
    const title = normalizeIdentityTitle(stripExtension(vaultPathBasename(filePath)));
    const date = (String(identity || "").match(/-(\d{8})$/) || [])[1] || formatIdentityDate(new Date());
    const leaf = this.renderEagleFolderName(title, date);
    if (!leaf) return "";
    if (this.settings.useObsidianFolderTree !== true) return leaf;
    const parent = getSourceParentPathFromPath(filePath);
    return parent ? `${parent}/${leaf}` : leaf;
  }

  renderEagleFolderName(title, createdDate) {
    const cleanTitle = normalizeIdentityTitle(title) || "note";
    const cleanDate = isIdentityDate(createdDate) ? String(createdDate) : formatIdentityDate(new Date());
    const template = String(this.settings.eagleFolderNameTemplate || DEFAULT_SETTINGS.eagleFolderNameTemplate).trim()
      || DEFAULT_SETTINGS.eagleFolderNameTemplate;
    const rendered = template
      .replace(/\{\{\s*title\s*\}\}/gi, cleanTitle)
      .replace(/\{\{\s*created\s*\}\}/gi, cleanDate)
      .replace(/\{\{[^{}]*\}\}/g, "");
    return normalizeIdentityTitle(rendered) || buildTitleDateIdentity(cleanTitle, cleanDate);
  }

  async resolveEagleFolderIdForContext(context, options = {}) {
    const rootId = String(this.settings.eagleFolderId || "").trim();
    if (this.settings.folderManagementEnabled === false) return rootId;
    if (!rootId || !context || !(context.file instanceof TFile)) return rootId;

    const targetPath = await this.getManagedEagleFolderPathForContext(context);
    if (!targetPath) return rootId;

    const createMissing = options.createMissing !== false;
    const folderId = await this.resolveEagleFolderIdForVaultPath(targetPath, rootId, true, createMissing);
    if (folderId && folderId !== rootId) {
      await this.rememberManagedEagleFolderForSource(context.file.path, folderId, rootId, targetPath);
    }
    return folderId || rootId;
  }

  async rememberManagedEagleFolderForSource(sourcePath, folderId, rootId, folderPath = "") {
    const cleanSourcePath = normalizeVaultPath(sourcePath);
    const cleanFolderId = String(folderId || "").trim();
    const cleanRootId = String(rootId || this.settings.eagleFolderId || "").trim();
    if (!cleanSourcePath || !cleanFolderId || !cleanRootId) return;
    if (!this.settings.managedEagleFoldersBySource || typeof this.settings.managedEagleFoldersBySource !== "object") {
      this.settings.managedEagleFoldersBySource = {};
    }
    const next = {
      id: cleanFolderId,
      rootId: cleanRootId,
      path: normalizeVaultPath(folderPath)
    };
    const previous = this.settings.managedEagleFoldersBySource[cleanSourcePath];
    if (previous && previous.id === next.id && previous.rootId === next.rootId && previous.path === next.path) return;
    this.settings.managedEagleFoldersBySource[cleanSourcePath] = next;
    await this.saveSettings();
  }

  async resolveEagleFolderIdForVaultPath(vaultPath, rootId = null, remember = true, createMissing = true) {
    const cleanRootId = String(rootId || this.settings.eagleFolderId || "").trim();
    const targetPath = normalizeVaultPath(vaultPath);
    if (!cleanRootId || !targetPath) return cleanRootId;
    try {
      const folders = await this.queryEagleFolders();
      const root = findEagleFolderById(folders, cleanRootId);
      if (!root) return cleanRootId;

      let current = root;
      let currentPath = "";
      for (const segment of targetPath.split("/").map(part => part.trim()).filter(Boolean)) {
        currentPath = currentPath ? `${currentPath}/${segment}` : segment;
        const children = Array.isArray(current.children) ? current.children : [];
        const existing = children.find(folder => normalizeFolderName(folder && folder.name) === normalizeFolderName(segment));
        if (existing) {
          current = existing;
          if (remember) await this.rememberManagedEagleFolder(currentPath, current, cleanRootId);
          continue;
        }
        if (!createMissing) return null;
        const created = await this.createEagleFolder(segment, current.id || cleanRootId);
        if (!created || !created.id) return cleanRootId;
        children.push(created);
        current = created;
        if (remember) await this.rememberManagedEagleFolder(currentPath, current, cleanRootId);
      }
      return current && current.id ? current.id : cleanRootId;
    } catch (error) {
      console.warn("Failed to resolve Eagle folder for Obsidian path:", error);
      return cleanRootId;
    }
  }

  async findExistingEagleFolderForVaultPath(vaultPath, rootId = null) {
    const cleanRootId = String(rootId || this.settings.eagleFolderId || "").trim();
    const targetPath = normalizeVaultPath(vaultPath);
    if (!cleanRootId || !targetPath) return null;
    const folders = await this.queryEagleFolders();
    const root = findEagleFolderById(folders, cleanRootId);
    if (!root) return null;

    let current = root;
    for (const segment of targetPath.split("/").map(part => part.trim()).filter(Boolean)) {
      const children = Array.isArray(current.children) ? current.children : [];
      const next = children.find(folder => normalizeFolderName(folder && folder.name) === normalizeFolderName(segment));
      if (!next) return null;
      current = next;
    }
    return current && current.id ? current : null;
  }

  async rememberManagedEagleFolder(obsidianPath, folder, rootId) {
    if (!obsidianPath || !folder || !folder.id) return;
    if (!this.settings.managedEagleFolders || typeof this.settings.managedEagleFolders !== "object") {
      this.settings.managedEagleFolders = {};
    }
    const key = normalizeVaultPath(obsidianPath);
    const next = {
      id: String(folder.id),
      name: String(folder.name || nodePath.basename(key)),
      rootId: String(rootId || this.settings.eagleFolderId || "")
    };
    const previous = this.settings.managedEagleFolders[key];
    if (previous && previous.id === next.id && previous.name === next.name && previous.rootId === next.rootId) return;
    this.settings.managedEagleFolders[key] = next;
    await this.saveSettings();
  }

  async syncManagedEagleFolderRename(file, oldPath) {
    if (this.settings.folderManagementEnabled === false) return;
    if (!file || !oldPath) return;
    if (!this.settings.managedEagleFolders || typeof this.settings.managedEagleFolders !== "object") return;

    const useTree = this.settings.useObsidianFolderTree === true;
    const currentIdentity = await this.getEagleFolderIdentityForFile(file);
    const identityDate = (String(currentIdentity).match(/-(\d{8})$/) || [])[1] || getFileIdentityDate(file);
    const oldBaseName = stripExtension(nodePath.basename(String(oldPath || "")));
    const oldIdentity = buildTitleDateIdentity(normalizeIdentityTitle(oldBaseName), identityDate);
    const oldFolderPath = file instanceof TFile
      ? this.buildManagedEagleFolderPath(oldPath, oldIdentity)
      : (useTree ? normalizeVaultPath(oldPath) : "");
    const newFolderPath = file instanceof TFile
      ? this.buildManagedEagleFolderPath(file.path, currentIdentity)
      : (useTree ? normalizeVaultPath(file.path) : "");
    if (!oldFolderPath || !newFolderPath || oldFolderPath === newFolderPath) return;

    // Newer releases remember the exact Eagle folder used by a source file.
    // Prefer that stable ID over reconstructing a path from a possibly changed
    // naming rule. Parent moves remain deliberately conservative because the
    // verified Eagle API only supports folder renames, not moves.
    const oldSourcePath = normalizeVaultPath(oldPath);
    const newSourcePath = normalizeVaultPath(file.path);
    const sourceRecords = this.settings.managedEagleFoldersBySource || {};
    const sourceRecord = file instanceof TFile ? sourceRecords[oldSourcePath] : null;
    if (sourceRecord && sourceRecord.id && String(sourceRecord.rootId || "") === String(this.settings.eagleFolderId || "")) {
      const folders = await this.queryEagleFolders();
      const current = findEagleFolderWithParentById(folders, sourceRecord.id);
      const targetParentPath = getSourceParentPathFromPath(newFolderPath);
      const targetParentId = targetParentPath
        ? await this.resolveEagleFolderIdForVaultPath(targetParentPath, this.settings.eagleFolderId, false, true)
        : String(this.settings.eagleFolderId || "");
      if (current && current.folder && String(current.parentId || "") === String(targetParentId || "")) {
        const newName = vaultPathBasename(newFolderPath);
        if (normalizeFolderName(current.folder.name) !== normalizeFolderName(newName)) {
          const updated = await this.updateEagleFolderName(sourceRecord.id, newName);
          if (!updated) return;
        }
        delete this.settings.managedEagleFoldersBySource[oldSourcePath];
        this.settings.managedEagleFoldersBySource[newSourcePath] = {
          id: String(sourceRecord.id),
          rootId: String(sourceRecord.rootId),
          path: normalizeVaultPath(newFolderPath)
        };
        delete this.settings.managedEagleFolders[oldFolderPath];
        this.settings.managedEagleFolders[newFolderPath] = {
          id: String(sourceRecord.id),
          name: newName,
          rootId: String(sourceRecord.rootId)
        };
        await this.saveSettings();
        return;
      }
    }

    const updates = [];
    const entries = Object.entries(this.settings.managedEagleFolders);
    for (const [path, record] of entries) {
      if (path !== oldFolderPath && !path.startsWith(`${oldFolderPath}/`)) continue;
      const suffix = path === oldFolderPath ? "" : path.slice(oldFolderPath.length);
      const nextPath = `${newFolderPath}${suffix}`;
      updates.push({ oldPath: path, nextPath, record });
    }
    let exact = updates.find(update => update.oldPath === oldFolderPath);
    if (!exact) {
      const fallbackFolder = await this.findExistingEagleFolderForVaultPath(oldFolderPath, this.settings.eagleFolderId);
      if (fallbackFolder && fallbackFolder.id) {
        exact = {
          oldPath: oldFolderPath,
          nextPath: newFolderPath,
          record: {
            id: String(fallbackFolder.id),
            name: String(fallbackFolder.name || vaultPathBasename(oldFolderPath)),
            rootId: String(this.settings.eagleFolderId || "")
          }
        };
        updates.push(exact);
      }
    }
    if (!updates.length) return;

    if (exact && exact.record && exact.record.id) {
      const newName = vaultPathBasename(newFolderPath);
      const newParentPath = getSourceParentPathFromPath(newFolderPath);
      const oldParentPath = getSourceParentPathFromPath(oldFolderPath);
      if (newParentPath && newParentPath !== oldParentPath) {
        console.warn("Eagle folder parent move is not supported by the verified local API; rename sync skipped for moved path.");
        return;
      }
      const updated = await this.updateEagleFolderName(exact.record.id, newName);
      if (!updated) return;
      exact.record = Object.assign({}, exact.record, { name: newName });
    }

    for (const update of updates) {
      delete this.settings.managedEagleFolders[update.oldPath];
    }
    for (const update of updates) {
      this.settings.managedEagleFolders[update.nextPath] = update.record;
    }
    await this.saveSettings();
  }

  async queryEagleFolders() {
    const now = Date.now();
    if (this.eagleFolderCache && now - this.eagleFolderCache.time < 30000) {
      return this.eagleFolderCache.folders;
    }
    const base = this.settings.eagleApiBaseUrl.replace(/\/+$/, "");
    const response = await requestUrl({
      url: `${base}/api/folder/list`,
      method: "GET"
    });
    const body = response.json;
    if (body && body.status && body.status !== "success") {
      throw new Error(body.message || "Eagle folder/list failed.");
    }
    const folders = Array.isArray(body && body.data) ? body.data : [];
    this.eagleFolderCache = { time: now, folders };
    return folders;
  }

  async createEagleFolder(name, parentId) {
    const cleanName = String(name || "").trim();
    const cleanParentId = String(parentId || "").trim();
    if (!cleanName || !cleanParentId) return null;

    const base = this.settings.eagleApiBaseUrl.replace(/\/+$/, "");
    try {
      const response = await requestUrl({
        url: `${base}/api/folder/create`,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          folderName: cleanName,
          parent: cleanParentId
        })
      });
      const body = response.json;
      if (body && body.status && body.status !== "success") {
        throw new Error(body.message || "Eagle folder/create failed.");
      }
      this.eagleFolderCache = null;
      const data = body && body.data ? body.data : null;
      if (data && data.id) return normalizeCreatedEagleFolder(data, cleanName);

      const folders = await this.queryEagleFolders();
      const parent = findEagleFolderById(folders, cleanParentId);
      const children = parent && Array.isArray(parent.children) ? parent.children : [];
      return children.find(folder => normalizeFolderName(folder && folder.name) === normalizeFolderName(cleanName)) || null;
    } catch (error) {
      console.warn(`Failed to create Eagle folder "${cleanName}":`, error);
      return null;
    }
  }

  async updateEagleFolderName(folderId, name, parentId = null) {
    const cleanId = String(folderId || "").trim();
    const cleanName = String(name || "").trim();
    const cleanParentId = String(parentId || "").trim();
    if (!cleanId || !cleanName) return null;

    const base = this.settings.eagleApiBaseUrl.replace(/\/+$/, "");
    const baseBodies = [
      { folderId: cleanId, newName: cleanName },
      { folderID: cleanId, newName: cleanName }
    ];
    const bodies = cleanParentId
      ? baseBodies.flatMap(body => [
        Object.assign({}, body, { parent: cleanParentId }),
        Object.assign({}, body, { parentId: cleanParentId }),
        Object.assign({}, body, { parentID: cleanParentId })
      ])
      : baseBodies;
    let lastError = null;
    for (const body of bodies) {
      try {
        const response = await requestUrl({
          url: `${base}/api/folder/update`,
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body)
        });
        const result = response.json;
        if (!result || !result.status || result.status === "success") {
          this.eagleFolderCache = null;
          const verified = await this.verifyEagleFolderUpdate(cleanId, cleanName, cleanParentId);
          if (verified) return result || { status: "success" };
          lastError = new Error("Eagle folder/update returned success but verification failed.");
          continue;
        }
        lastError = new Error(result.message || "Eagle folder/update failed.");
      } catch (error) {
        lastError = error;
      }
    }
    console.warn(`Failed to update Eagle folder "${cleanId}" name to "${cleanName}":`, lastError);
    return null;
  }

  async verifyEagleFolderUpdate(folderId, expectedName, expectedParentId = "") {
    try {
      const folders = await this.queryEagleFolders();
      const info = findEagleFolderWithParentById(folders, folderId);
      if (!info || !info.folder) return false;
      if (normalizeFolderName(info.folder.name) !== normalizeFolderName(expectedName)) return false;
      if (expectedParentId && String(info.parentId || "") !== String(expectedParentId)) return false;
      return true;
    } catch (error) {
      console.warn("Failed to verify Eagle folder update:", error);
      return false;
    }
  }

  async addUrlToEagle(data) {
    const base = this.settings.eagleApiBaseUrl.replace(/\/+$/, "");
    return this.requestEagleApiJson({
      url: `${base}/api/item/addFromURL`, method: "POST",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify(data)
    });
  }

  async findImportedEagleItem(sourceFile, tags, addResult) {
    const resultItem = await this.getItemFromAddResult(addResult);
    if (resultItem) return resultItem;

    const baseName = stripExtension(sourceFile.name).toLowerCase();
    for (let attempt = 0; attempt < 10; attempt += 1) {
      for (const tag of tags) {
        const items = await this.queryEagleItemsByTag(tag);
        const sorted = items.slice().sort((a, b) => (getItemTime(b) - getItemTime(a)));
        const exact = sorted.find(item => String(item.name || "").toLowerCase() === baseName);
        if (exact) return exact;
      }
      await sleep(300);
    }
    const nameMatches = await this.queryEagleItemsByKeyword(baseName);
    const sortedMatches = nameMatches
      .filter(item => String(item.name || "").toLowerCase() === baseName)
      .sort((a, b) => (getItemTime(b) - getItemTime(a)));
    if (sortedMatches[0]) return sortedMatches[0];
    return null;
  }

  async resolveInternetItemAfterAdd(addResult, contentSignature) {
    const directItem = await this.getItemFromAddResult(addResult);
    if (directItem) return directItem;

    // Eagle's addFromURL can acknowledge the request before it exposes an item
    // object. Only match by the exact downloaded bytes afterwards: a generic tag
    // lookup could accidentally select a different asset from the same note.
    for (let attempt = 0; attempt < 40; attempt += 1) {
      if (contentSignature) {
        try {
          const matches = await this.findEagleItemsByContentSignature(contentSignature);
          if (matches.length) return matches[0];
        } catch (error) {
          console.warn("Unable to resolve Eagle URL import by content signature:", error);
        }
      }

      await sleep(350);
    }
    return null;
  }

  async getItemFromAddResult(addResult) {
    const queue = [addResult && Object.prototype.hasOwnProperty.call(addResult, "data") ? addResult.data : addResult];
    const seen = new Set();
    let direct = null;
    let id = "";

    while (queue.length) {
      const value = queue.shift();
      if (value == null) continue;
      if (typeof value === "string" || typeof value === "number") {
        id = String(value).trim();
        if (id) break;
        continue;
      }
      if (typeof value !== "object" || seen.has(value)) continue;
      seen.add(value);
      if (Array.isArray(value)) {
        queue.push(...value);
        continue;
      }
      if (value.fileURL || value.thumbnailURL || value.url) {
        direct = value;
        break;
      }
      id = String(value.id || value.itemId || value.itemID || value.item_id || "").trim();
      if (id) break;
      for (const key of ["item", "items", "result", "data", "file", "asset"]) {
        if (value[key] != null) queue.push(value[key]);
      }
    }

    if (direct) return direct;
    if (!id) return null;
    const item = await this.queryEagleItemInfo(id);
    return item || { id };
  }

  async ensureImportedEagleItemTags(context, item) {
    const itemId = getEagleItemId(item);
    const tags = this.getImportContextTags(context);
    if (!itemId || !tags.length) return item;

    const detailedItem = await this.queryEagleItemInfo(itemId) || item;
    const existingTags = Array.isArray(detailedItem && detailedItem.tags) ? detailedItem.tags : [];
    const removableTags = this.getRemovableTagsForContext(context, existingTags);
    const keptTags = existingTags.filter(tag => !removableTags.includes(tag));
    const mergedTags = Array.from(new Set([...keptTags, ...tags]));
    const alreadySynced = mergedTags.length === existingTags.length && mergedTags.every(tag => existingTags.includes(tag));
    if (!alreadySynced) {
      await this.updateEagleItemTags(itemId, mergedTags);
      return await this.queryEagleItemInfo(itemId) || Object.assign({}, detailedItem, { tags: mergedTags });
    }
    return detailedItem;
  }

  invalidateEagleItemInfo(itemId) {
    this.eagleItems.invalidate(itemId);
  }

  async queryEagleItemInfo(itemId, options = {}) {
    return this.eagleItems.get(itemId, options);
  }

  async syncCurrentNoteEagleBridgeLinkTags(context, existingText = null, showNotice = true) {
    if (this.settings.tagManagementEnabled === false) return;
    try {
      const text = existingText !== null ? existingText : await this.app.vault.read(context.file);
      const itemIds = this.extractEagleBridgeItemIds(text);
      if (!itemIds.length) return;

      const updated = await this.syncEagleBridgeItemTags(context, itemIds, showNotice);
      if (updated && showNotice) {
        new Notice(this.t("noticeSyncedTags", { count: updated }));
      }
    } catch (error) {
      console.warn("Failed to sync EagleBridge link tags:", error);
    }
  }

  async syncEagleBridgeItemTags(context, itemIds, showNotice = true) {
    if (this.settings.tagManagementEnabled === false) return 0;
    let updated = 0;
    const uniqueIds = Array.from(new Set((itemIds || []).map(id => stripInfoSuffix(id)).filter(Boolean)));
    for (const itemId of uniqueIds) {
      const item = await this.queryEagleItemInfo(itemId);
      if (!item) continue;
      const existingTags = Array.isArray(item && item.tags) ? item.tags : [];
      const removableTags = this.getRemovableTagsForContext(context, existingTags);
      const keptTags = existingTags.filter(tag => !removableTags.includes(tag));
      const mergedTags = Array.from(new Set([...keptTags, ...context.tags]));
      if (mergedTags.length === existingTags.length && mergedTags.every(tag => existingTags.includes(tag))) {
        continue;
      }
      await this.updateEagleItemTags(itemId, mergedTags);
      updated += 1;
    }
    return updated;
  }

  async findConservativeDuplicateCandidates(ref, currentItem, context = null) {
    const labelName = cleanEagleBridgeLabel(ref.label);
    const searchNames = getDuplicateRepairSearchNames(labelName || getAssetDisplayName(currentItem));
    if (!searchNames.length) return [];

    const candidates = await this.queryEagleItemsByKeywords(searchNames);
    const currentSignature = getEagleItemMatchSignature(currentItem);
    const expectedExtension = getDuplicateRepairExpectedExtension(
      labelName,
      currentItem ? getAssetDisplayName(currentItem) : "",
      currentItem ? getAssetExtension(currentItem) : ""
    );
    const matches = [];

    for (const candidate of candidates) {
      const candidateId = getEagleItemId(candidate);
      if (!candidateId || candidateId === ref.id) continue;
      if (isEagleItemTrashed(candidate)) continue;
      if (!isLikelySameAssetByAnyName(candidate, searchNames)) continue;
      if (expectedExtension && normalizeExtension(getAssetExtension(candidate)) !== expectedExtension) continue;
      if (currentSignature && !isSameEagleAssetSignature(currentSignature, getEagleItemMatchSignature(candidate))) continue;
      if (!await this.hasEagleItemOriginalFile(candidate)) continue;
      matches.push(candidate);
    }

    return uniqueItemsById(matches);
  }

  async hasEagleItemOriginalFile(item) {
    const thumbnailUrl = await this.getEagleItemThumbnailUrl(item);
    const thumbnailPath = fileUrlToLocalPath(thumbnailUrl) || eagleLocalPathToFsPath(thumbnailUrl);
    if (!thumbnailPath) return false;

    const infoDir = nodePath.dirname(thumbnailPath);
    let names = [];
    try {
      names = nodeFs.readdirSync(infoDir);
    } catch (error) {
      return false;
    }

    const expectedExtension = normalizeExtension(getAssetExtension(item));
    return names.some(name => {
      if (!name || /^metadata(?:-|\.)/i.test(name)) return false;
      if (/_thumbnail\.[^.]+$/i.test(name)) return false;
      const extension = normalizeExtension(nodePath.extname(name));
      return expectedExtension ? extension === expectedExtension : !!extension;
    });
  }

  async removeEagleTagsFromItemIds(itemIds, tagsToClean) {
    if (this.settings.tagManagementEnabled === false) return 0;
    const tagSet = new Set((tagsToClean || []).map(tag => String(tag || "").trim()).filter(Boolean));
    if (!tagSet.size) return 0;

    let updated = 0;
    const uniqueIds = Array.from(new Set((itemIds || []).map(id => stripInfoSuffix(id)).filter(Boolean)));
    for (const itemId of uniqueIds) {
      const item = await this.queryEagleItemInfo(itemId);
      const existingTags = Array.isArray(item && item.tags) ? item.tags : [];
      const nextTags = existingTags.filter(tag => !tagSet.has(tag));
      if (nextTags.length === existingTags.length) continue;
      await this.updateEagleItemTags(itemId, nextTags);
      updated += 1;
    }
    return updated;
  }

  async clearObsidianTagsForCurrentContext(context, scope = "all") {
    if (!context || !context.file) return 0;
    const text = await this.app.vault.read(context.file);
    const itemIds = this.extractEagleBridgeItemIds(text);
    const uniqueIds = Array.from(new Set(itemIds.map(id => stripInfoSuffix(id)).filter(Boolean)));
    if (!uniqueIds.length) return 0;
    const contextTags = new Set(this.getContextTagsToClean(context));

    let updated = 0;
    for (const itemId of uniqueIds) {
      const item = await this.queryEagleItemInfo(itemId);
      const existingTags = Array.isArray(item && item.tags) ? item.tags : [];
      const nextTags = existingTags.filter(tag => {
        if (scope === "current") return !contextTags.has(tag);
        return !isObsidianManagedTag(tag);
      });
      if (nextTags.length === existingTags.length) continue;
      await this.updateEagleItemTags(itemId, nextTags);
      updated += 1;
    }
    return updated;
  }

  async clearObsidianFoldersForCurrentContext(context, scope = "all") {
    if (!context || !context.file) return { updated: 0 };
    const rootId = String(this.settings.eagleFolderId || "").trim();
    if (!rootId) return { updated: 0 };

    const text = await this.app.vault.read(context.file);
    const itemIds = this.extractEagleBridgeItemIds(text);
    const uniqueIds = Array.from(new Set(itemIds.map(id => stripInfoSuffix(id)).filter(Boolean)));
    const currentFolderId = await this.findExistingEagleFolderIdForContext(context);

    const managedFolderIds = scope === "current"
      ? [currentFolderId].filter(Boolean)
      : await this.getObsidianManagedEagleFolderIds(rootId);

    let updated = 0;
    if (managedFolderIds.length) {
      for (const itemId of uniqueIds) {
        const removed = await this.removeEagleItemFoldersViaHelper(itemId, managedFolderIds);
        if (removed > 0) updated += 1;
      }
    }

    return { updated };
  }

  async collectVaultEagleBridgePlan(onProgress = null) {
    const files = this.getAllObsidianAssetSourceFiles();
    const records = [];
    const tagsByItemId = new Map();

    for (let index = 0; index < files.length; index += 1) {
      const file = files[index];
      if (typeof onProgress === "function") {
        onProgress({ completed: index, total: files.length, detail: file.path });
      }

      try {
        const text = await this.app.vault.read(file);
        const itemIds = Array.from(new Set(this.extractEagleBridgeItemIds(text)
          .map(id => stripInfoSuffix(id))
          .filter(Boolean)));
        if (!itemIds.length) continue;

        const context = await this.getAssetContext(file, false);
        if (!context) continue;
        records.push({ context, text, itemIds });
        for (const itemId of itemIds) {
          if (!tagsByItemId.has(itemId)) tagsByItemId.set(itemId, new Set());
          for (const tag of context.tags || []) {
            if (tag) tagsByItemId.get(itemId).add(tag);
          }
        }
      } catch (error) {
        console.warn("Failed to scan vault source file for Eagle rebuild:", file.path, error);
      }

      // Yield occasionally so the progress modal can paint during large vault scans.
      if (index % 8 === 7) await sleep(0);
    }

    if (typeof onProgress === "function") {
      onProgress({ completed: files.length, total: files.length, detail: "" });
    }
    return { files, records, tagsByItemId };
  }

  async collectManagedRootEagleItems(rootId) {
    const folderIds = await this.getObsidianManagedEagleFolderIds(rootId);
    if (!folderIds.length) return [];
    try {
      const items = await this.queryObsidianLibraryItemsViaHelper(folderIds, []);
      if (items.every(item => stripInfoSuffix(getEagleItemId(item)))) {
        return uniqueItemsById(items);
      }
      throw new Error("Eagle helper returned non-serializable item records.");
    } catch (error) {
      console.warn("Failed to collect managed Eagle items through helper:", error);
      const pager = await this.createObsidianLibraryPager();
      const items = [];
      while (true) {
        const page = await pager.nextPage(100);
        items.push(...page.items);
        if (!page.hasMore) break;
      }
      return uniqueItemsById(items);
    }
  }

  async collectEagleItemsForVaultPlan(plan, rootId) {
    const byId = new Map();
    for (const item of await this.collectManagedRootEagleItems(rootId)) {
      const itemId = stripInfoSuffix(getEagleItemId(item));
      if (itemId) byId.set(itemId, item);
    }
    for (const itemId of plan.tagsByItemId.keys()) {
      if (byId.has(itemId)) continue;
      const item = await this.queryEagleItemInfo(itemId);
      if (item) byId.set(itemId, item);
    }
    return Array.from(byId.values());
  }

  async getManagedFoldersBelowRoot(rootId) {
    const folders = await this.queryEagleFolders();
    const root = findEagleFolderById(folders, rootId);
    if (!root) return [];
    const nodes = [];
    const visit = (folder, depth) => {
      for (const child of Array.isArray(folder && folder.children) ? folder.children : []) {
        if (!child || !child.id) continue;
        visit(child, depth + 1);
        nodes.push({ id: String(child.id), depth });
      }
    };
    visit(root, 1);
    return nodes;
  }

  async getEagleItemsAssignedToFolder(folderId) {
    const items = [];
    let offset = 0;
    const limit = 100;
    while (true) {
      const page = await this.queryEagleItemsByFolderPage(folderId, offset, limit);
      items.push(...page);
      offset += page.length;
      if (page.length < limit) break;
      await sleep(0);
    }
    return uniqueItemsById(items);
  }

  recordManagedFolderForRebuild(context, folderId, rootId, folderPath) {
    if (!context || !context.file || !folderId || !rootId) return;
    const sourcePath = normalizeVaultPath(context.file.path);
    const targetPath = normalizeVaultPath(folderPath);
    const store = this._folderRebuildNextRecords || this.settings;
    if (!store.managedEagleFolders || typeof store.managedEagleFolders !== "object") store.managedEagleFolders = {};
    if (!store.managedEagleFoldersBySource || typeof store.managedEagleFoldersBySource !== "object") {
      store.managedEagleFoldersBySource = {};
    }
    store.managedEagleFolders[targetPath] = {
      id: String(folderId),
      name: vaultPathBasename(targetPath),
      rootId: String(rootId)
    };
    store.managedEagleFoldersBySource[sourcePath] = {
      id: String(folderId),
      rootId: String(rootId),
      path: targetPath
    };
  }

  async findLegacyManagedFolderForRebuild(record, rootId, managedFolderIds) {
    const context = record && record.context;
    if (!context || !context.file) return null;
    const sourcePath = normalizeVaultPath(context.file.path);
    const remembered = this._folderRebuildPreviousRecords || this.settings;
    const folders = await this.queryEagleFolders();

    const sourceRecord = remembered.managedEagleFoldersBySource && remembered.managedEagleFoldersBySource[sourcePath];
    if (sourceRecord && String(sourceRecord.rootId || "") === String(rootId || "") && managedFolderIds.has(String(sourceRecord.id))) {
      const fromSource = findEagleFolderById(folders, sourceRecord.id);
      if (fromSource) return fromSource;
    }

    const targetPath = await this.getManagedEagleFolderPathForContext(context);
    const exact = await this.findExistingEagleFolderForVaultPath(targetPath, rootId);
    if (exact && managedFolderIds.has(String(exact.id))) return exact;

    // Versions before 0.4.130 only remembered folder paths. The former default
    // naming rule was title-date, so it is a safe first migration fallback.
    const identity = String(context.identity || await this.getEagleFolderIdentityForFile(context.file) || "");
    const date = (identity.match(/-(\d{8})$/) || [])[1] || getFileIdentityDate(context.file);
    const legacyLeaf = buildTitleDateIdentity(
      normalizeIdentityTitle(stripExtension(vaultPathBasename(context.file.path))),
      date
    );
    const legacyParent = this.settings.useObsidianFolderTree === true
      ? getSourceParentPathFromPath(context.file.path)
      : "";
    const legacyPath = legacyParent ? `${legacyParent}/${legacyLeaf}` : legacyLeaf;
    const legacyRecord = remembered.managedEagleFolders && remembered.managedEagleFolders[legacyPath];
    if (legacyRecord && managedFolderIds.has(String(legacyRecord.id))) {
      const found = findEagleFolderById(folders, legacyRecord.id);
      if (found) return found;
    }

    // Last resort for legacy data: infer ownership from the current direct
    // references. A tie is deliberately ignored rather than renaming a folder
    // that may belong to a different note with shared assets.
    const scores = new Map();
    for (const itemId of record.itemIds || []) {
      const item = await this.queryEagleItemInfo(itemId, { force: true });
      for (const folderId of getEagleItemFolderIds(item)) {
        const cleanFolderId = String(folderId || "");
        if (!managedFolderIds.has(cleanFolderId)) continue;
        scores.set(cleanFolderId, (scores.get(cleanFolderId) || 0) + 1);
      }
    }
    const ranked = Array.from(scores.entries()).sort((a, b) => b[1] - a[1]);
    if (!ranked.length || (ranked[1] && ranked[0][1] === ranked[1][1])) return null;
    return findEagleFolderById(folders, ranked[0][0]) || null;
  }

  async resolveRebuildFolderForRecord(record, rootId, managedFolderIds) {
    const context = record.context;
    const targetPath = await this.getManagedEagleFolderPathForContext(context);
    const targetName = vaultPathBasename(targetPath);
    const targetParentPath = getSourceParentPathFromPath(targetPath);
    const targetParentId = targetParentPath
      ? await this.resolveEagleFolderIdForVaultPath(targetParentPath, rootId, false, true)
      : rootId;
    const existing = await this.findLegacyManagedFolderForRebuild(record, rootId, managedFolderIds);

    if (existing && existing.id) {
      const folders = await this.queryEagleFolders();
      const parentInfo = findEagleFolderWithParentById(folders, existing.id);
      const sameParent = parentInfo && String(parentInfo.parentId || "") === String(targetParentId || "");
      if (sameParent) {
        if (normalizeFolderName(existing.name) !== normalizeFolderName(targetName)) {
          const renamed = await this.updateEagleFolderName(existing.id, targetName);
          if (!renamed) throw new Error(`无法重命名 Eagle 文件夹：${existing.name}`);
        }
        this.recordManagedFolderForRebuild(context, existing.id, rootId, targetPath);
        return { id: String(existing.id), reused: true, targetPath };
      }
    }

    const createdId = await this.resolveEagleFolderIdForVaultPath(targetPath, rootId, false, true);
    if (!createdId || createdId === rootId) {
      throw new Error(`无法创建 Eagle 专属文件夹：${targetPath}`);
    }
    this.recordManagedFolderForRebuild(context, createdId, rootId, targetPath);
    return { id: String(createdId), reused: false, targetPath };
  }

  async rebuildAllVaultTags() {
    if (this.settings.tagManagementEnabled === false) {
      throw new Error("标签管理当前已关闭。请先在设置中开启后再重建。");
    }
    const rootId = String(this.settings.eagleFolderId || "").trim();
    if (!rootId) {
      throw new Error("请先在设置中填写 Eagle 文件夹 ID，再执行全库标签重建。");
    }
    return this.runVaultRebuildTask({
      title: "重新生成所有标签",
      description: "正在扫描全库、清理旧的 Obsidian 管理标签，并按当前规则统一写回。",
      run: async update => {
        const plan = await this.collectVaultEagleBridgePlan(progress => {
          update({ phase: "扫描笔记和白板", ...progress });
        });
        const items = await this.collectEagleItemsForVaultPlan(plan, rootId);
        const cleanupTotal = items.length;
        let cleared = 0;
        update({ phase: "清理旧标签", completed: 0, total: cleanupTotal });
        for (let index = 0; index < items.length; index += 1) {
          const item = items[index];
          const itemId = stripInfoSuffix(getEagleItemId(item));
          if (!itemId) continue;
          const current = await this.queryEagleItemInfo(itemId, { force: true }) || item;
          const existingTags = Array.isArray(current.tags) ? current.tags : [];
          const nextTags = existingTags.filter(tag => !isObsidianManagedTag(tag));
          if (nextTags.length !== existingTags.length) {
            await this.updateEagleItemTags(itemId, nextTags);
            cleared += 1;
          }
          update({ phase: "清理旧标签", completed: index + 1, total: cleanupTotal, detail: getAssetDisplayName(current) });
          if (index % 8 === 7) await sleep(0);
        }

        const assignments = Array.from(plan.tagsByItemId.entries());
        let written = 0;
        update({ phase: "写入当前标签规则", completed: 0, total: assignments.length });
        for (let index = 0; index < assignments.length; index += 1) {
          const [itemId, tagSet] = assignments[index];
          const current = await this.queryEagleItemInfo(itemId, { force: true });
          if (!current) continue;
          const existingTags = Array.isArray(current.tags) ? current.tags : [];
          const desiredTags = Array.from(tagSet);
          const nextTags = Array.from(new Set([
            ...existingTags.filter(tag => !isObsidianManagedTag(tag)),
            ...desiredTags
          ]));
          if (nextTags.length !== existingTags.length || nextTags.some(tag => !existingTags.includes(tag))) {
            await this.updateEagleItemTags(itemId, nextTags);
            written += 1;
          }
          update({ phase: "写入当前标签规则", completed: index + 1, total: assignments.length, detail: getAssetDisplayName(current) });
          if (index % 8 === 7) await sleep(0);
        }
        return `完成：扫描 ${plan.files.length} 个笔记/白板；清理 ${cleared} 个素材；重新写入 ${written} 个素材。`;
      }
    });
  }

  async rebuildAllVaultFolders() {
    if (this.settings.folderManagementEnabled === false) {
      throw new Error("文件夹管理当前已关闭。请先在设置中开启后再重建。");
    }
    const rootId = String(this.settings.eagleFolderId || "").trim();
    if (!rootId) {
      throw new Error("请先在设置中填写 Eagle 文件夹 ID，再执行全库文件夹重建。");
    }
    return this.runVaultRebuildTask({
      title: "重新生成所有文件夹",
      description: "正在扫描全库，复用并重命名已有专属文件夹，再按当前引用重建文件夹归属。素材本身不会删除。",
      run: async update => {
        const plan = await this.collectVaultEagleBridgePlan(progress => {
          update({ phase: "扫描笔记和白板", ...progress });
        });
        const managedFolders = await this.getManagedFoldersBelowRoot(rootId);
        const managedFolderIds = new Set(managedFolders.map(folder => String(folder.id)));
        this._folderRebuildPreviousRecords = {
          managedEagleFolders: Object.assign({}, this.settings.managedEagleFolders || {}),
          managedEagleFoldersBySource: Object.assign({}, this.settings.managedEagleFoldersBySource || {})
        };
        this._folderRebuildNextRecords = {
          managedEagleFolders: {},
          managedEagleFoldersBySource: {}
        };
        let detached = 0;
        let added = 0;
        let reused = 0;
        let created = 0;
        try {
          update({ phase: "复用并更新专属文件夹", completed: 0, total: plan.records.length });
          for (let index = 0; index < plan.records.length; index += 1) {
            const record = plan.records[index];
            const folder = await this.resolveRebuildFolderForRecord(record, rootId, managedFolderIds);
            if (folder.reused) reused += 1;
            else {
              created += 1;
              managedFolderIds.add(String(folder.id));
            }

            // A dedicated folder may still contain references deleted from the
            // note later on. Clear only this folder membership, then rebuild it
            // from the current direct references. Other Eagle folders stay intact.
            const assigned = await this.getEagleItemsAssignedToFolder(folder.id);
            for (const item of assigned) {
              const itemId = stripInfoSuffix(getEagleItemId(item));
              if (!itemId) continue;
              const removed = await this.removeEagleItemFoldersViaHelper(itemId, [folder.id]);
              if (removed > 0) detached += 1;
            }

            for (const itemId of record.itemIds) {
              const item = await this.queryEagleItemInfo(itemId, { force: true });
              if (!item || itemHasEagleFolder(item, folder.id)) continue;
              if (await this.updateEagleItemFolder(itemId, folder.id)) added += 1;
            }
            update({ phase: "复用并写入当前文件夹规则", completed: index + 1, total: plan.records.length, detail: record.context.file.path });
            if (index % 3 === 2) await sleep(0);
          }
          this.settings.managedEagleFolders = this._folderRebuildNextRecords.managedEagleFolders;
          this.settings.managedEagleFoldersBySource = this._folderRebuildNextRecords.managedEagleFoldersBySource;
          this.eagleFolderCache = null;
          await this.saveSettings();
        } finally {
          delete this._folderRebuildPreviousRecords;
          delete this._folderRebuildNextRecords;
        }
        return `完成：扫描 ${plan.files.length} 个笔记/白板；复用 ${reused} 个专属文件夹，新建 ${created} 个；更新 ${detached} 个旧归属并加入 ${added} 个当前归属。`;
      }
    });
  }

  async runVaultRebuildTask({ title, description, run }) {
    const modal = new EagleBridgeProgressModal(this.app, title, description);
    modal.open();
    await sleep(0);
    try {
      const result = await run(update => modal.update(update));
      modal.finish(result);
      this.invalidateLibraryReferenceSummaries();
      await this.refreshReferenceViewsForCurrentNote(null, { force: true });
      return result;
    } catch (error) {
      console.error("Vault rebuild failed:", error);
      const message = `重建失败：${error && error.message ? error.message : String(error)}`;
      modal.finish(message, true);
      // The modal is the user-facing error surface. Do not rethrow here,
      // otherwise a failed rebuild can also leave an unhandled settings-page promise.
      return null;
    }
  }

  async confirmAndRebuildAllTags() {
    const choice = await chooseInObsidianModal(
      this.app,
      "重新生成所有标签",
      "将扫描整个库，清理相关素材上所有以 Obsidian 开头的标签，再按当前命名规则统一写回；其他标签会保留。大量素材时可能需要等待一会儿。",
      [{ value: "continue", label: "开始重建", cta: true }],
      "取消"
    );
    if (choice !== "continue") return;
    await this.rebuildAllVaultTags();
  }

  async confirmAndRebuildAllFolders() {
    const choice = await chooseInObsidianModal(
      this.app,
      "重新生成所有文件夹",
      "将扫描整个库，在原有专属文件夹基础上按当前规则重命名并重建素材归属，不会删除原有文件夹或 Eagle 素材；没有专属文件夹时才会新建。大量素材时可能需要等待一会儿。",
      [{ value: "continue", label: "开始重建", cta: true }],
      "取消"
    );
    if (choice !== "continue") return;
    await this.rebuildAllVaultFolders();
  }

  async confirmAndNormalizeAllEagleReferenceLabels() {
    const choice = await chooseInObsidianModal(
      this.app,
      this.t("settingNormalizeAllReferencesName"),
      "将扫描整个库的 Markdown 笔记与白板，按照当前替换模板统一现有 OE Link 引用，修正 undefined、重复句点和表格图片尺寸分隔符，并保留文件名和显示宽度。不会重新导入，也不会改动 Eagle 素材、标签或文件夹。",
      [{ value: "continue", label: this.t("settingNormalizeAllReferencesButton"), cta: true }],
      "取消"
    );
    if (choice !== "continue") return;
    await this.normalizeAllEagleReferenceLabels();
  }

  async normalizeAllEagleReferenceLabels() {
    return this.runVaultRebuildTask({
      title: this.t("settingNormalizeAllReferencesName"),
      description: "正在统一修正历史 Eagle 引用文本。",
      run: async update => this.runWithReferenceViewRefreshPaused(async () => {
        const files = this.getAllObsidianAssetSourceFiles();
        let updatedFiles = 0;
        let updatedLinks = 0;

        for (let index = 0; index < files.length; index += 1) {
          const file = files[index];
          const source = await this.app.vault.read(file);
          const result = this.normalizeLegacyEagleBridgeReferenceLabels(source);
          if (result.text !== source) {
            await this.app.vault.modify(file, result.text);
            updatedFiles += 1;
            updatedLinks += result.changed;
          }
          update(`正在检查 ${index + 1}/${files.length}：${file.path}`);
        }

        if (!updatedLinks) return "没有需要修正的 Eagle 引用链接。";
        return `已在 ${updatedFiles} 个文件中修正 ${updatedLinks} 条 Eagle 引用链接。`;
      })
    });
  }

  async getObsidianManagedEagleFolderIds(rootId = null) {
    const cleanRootId = String(rootId || this.settings.eagleFolderId || "").trim();
    if (!cleanRootId) return [];
    const folders = await this.queryEagleFolders();
    const root = findEagleFolderById(folders, cleanRootId);
    if (!root) return [cleanRootId];
    return collectEagleFolderIds(root);
  }

  async queryEagleItemsByFolderPage(folderId, offset = 0, limit = 24) {
    const cleanFolderId = String(folderId || "").trim();
    if (!cleanFolderId) return [];
    const params = new URLSearchParams({
      folders: cleanFolderId,
      offset: String(Math.max(0, Number(offset) || 0)),
      limit: String(Math.max(1, Number(limit) || 24))
    });
    const body = await this.requestEagleApiJson({
      url: this.getEagleApiUrl(`api/item/list?${params.toString()}`),
      method: "GET"
    });
    return Array.isArray(body && body.data) ? body.data : [];
  }

  async createObsidianLibraryPager(filterItem = null) {
    const folderIds = await this.getObsidianManagedEagleFolderIds();
    const plugin = this;
    const seen = new Set();
    let folderIndex = 0;
    let offset = 0;
    let exhausted = !folderIds.length;

    return {
      async nextPage(limit = 24) {
        const page = [];
        const pageLimit = Math.max(1, Number(limit) || 24);
        while (!exhausted && page.length < pageLimit) {
          const folderId = folderIds[folderIndex];
          const items = await plugin.queryEagleItemsByFolderPage(folderId, offset, pageLimit);
          offset += items.length;
          if (items.length < pageLimit) {
            folderIndex += 1;
            offset = 0;
            if (folderIndex >= folderIds.length) exhausted = true;
          }
          for (const item of items) {
            const itemId = getEagleItemId(item);
            const key = itemId || item.fileURL || item.name || JSON.stringify(item);
            if (seen.has(key)) continue;
            seen.add(key);
            if (typeof filterItem === "function" && !filterItem(item)) continue;
            page.push(item);
            if (page.length >= pageLimit) break;
          }
          if (!items.length && !exhausted) continue;
        }
        return { items: page, hasMore: !exhausted };
      }
    };
  }

  createArrayPager(items, filterItem = null) {
    const source = Array.isArray(items) ? items : [];
    let offset = 0;
    return {
      async nextPage(limit = 24) {
        const page = [];
        const pageLimit = Math.max(1, Number(limit) || 24);
        while (offset < source.length && page.length < pageLimit) {
          const item = source[offset++];
          if (typeof filterItem === "function" && !filterItem(item)) continue;
          page.push(item);
        }
        return { items: page, hasMore: offset < source.length };
      }
    };
  }

  getLibraryAssetKey(item) {
    if (!item) return "";
    if (item.__libraryKey) return String(item.__libraryKey);
    const source = String(item.__assetSource || "eagle");
    const id = source === "eagle" || source === "trash"
      ? stripInfoSuffix(getEagleItemId(item))
      : String(item.id || "");
    return id ? `${source}:${id}` : "";
  }

  async queryObsidianLibraryItemsViaHelper(folderIds, tagPrefixes, referencedItemIds = []) {
    const cleanFolderIds = Array.from(new Set((folderIds || []).map(value => String(value || "").trim()).filter(Boolean)));
    const cleanTagPrefixes = Array.from(new Set((tagPrefixes || []).map(value => String(value || "").trim()).filter(Boolean)));
    const request = () => Promise.race([
      this.requestEagleHelperJson("item/list-obsidian", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          folderIds: cleanFolderIds,
          tagPrefixes: cleanTagPrefixes,
          referencedItemIds: []
        })
      }),
      new Promise((_, reject) => setTimeout(() => reject(new Error("Eagle helper list request timed out.")), 5000))
    ]);
    let body;
    try {
      body = await request();
    } catch (firstError) {
      await sleep(160);
      body = await request().catch(secondError => {
        secondError.cause = firstError;
        throw secondError;
      });
    }
    return Array.isArray(body.data && body.data.items) ? body.data.items : [];
  }

  async collectObsidianLibrarySourceAssets() {
    const vaultFiles = this.app.vault.getFiles()
      .filter(file => file instanceof TFile && !isInsideEagleLibrary(file.path));
    const sourceFiles = vaultFiles
      .filter(file => file.extension === "md" || file.extension === "canvas");
    const eagleReferenceFilesById = new Map();
    const localItemsByPath = new Map();
    const externalLocalItemsByPath = new Map();
    const internetItemsByUrl = new Map();
    const readSource = typeof this.app.vault.cachedRead === "function"
      ? file => this.app.vault.cachedRead(file)
      : file => this.app.vault.read(file);

    const addReference = (map, key, filePath) => {
      if (!key || !filePath) return;
      if (!map.has(key)) map.set(key, new Set());
      map.get(key).add(filePath);
    };

    const createLocalItem = file => {
      const key = file.path;
      const fullPath = this.getFullPath(file);
      return {
        id: `local:${key}`,
        name: file.name,
        fileURL: fullPath ? normalizeFileUrl(fullPath) : "",
        resourceURL: this.getResourcePath(file),
        __extension: nodePath.extname(file.name).toLowerCase(),
        __assetSource: "local",
        __localFile: file,
        __libraryKey: `local:${key}`
      };
    };

    await mapWithConcurrency(sourceFiles, 8, async file => {
      try {
        const text = await readSource(file);
        const markdownLinks = file.extension === "canvas" ? null : this.collectMarkdownAttachmentLinks(text, file);
        for (const id of this.extractEagleBridgeItemIds(text)) {
          addReference(eagleReferenceFilesById, stripInfoSuffix(id), file.path);
        }

        const localLinks = file.extension === "canvas"
          ? this.findCanvasAttachmentLinks(text, file)
          : markdownLinks.localLinks;
        for (const link of localLinks) {
          if (!(link.file instanceof TFile)) continue;
          const key = link.file.path;
          let item = localItemsByPath.get(key);
          if (!item) {
            item = createLocalItem(link.file);
            localItemsByPath.set(key, item);
          }
          addReference(item.__libraryReferences || (item.__libraryReferences = new Map()), item.__libraryKey, file.path);
        }

        const externalLocalLinks = file.extension === "canvas"
          ? this.findCanvasExternalLocalAttachmentLinks(text)
          : markdownLinks.externalLocalLinks;
        for (const link of externalLocalLinks) {
          const key = link.localPath;
          let item = externalLocalItemsByPath.get(key);
          if (!item) {
            item = {
              id: `external-local:${key}`,
              name: link.name || nodePath.basename(key),
              fileURL: normalizeFileUrl(key),
              resourceURL: normalizeFileUrl(key),
              __extension: nodePath.extname(key).toLowerCase(),
              __assetSource: "external-local",
              __externalLocalPath: key,
              __externalLocalLink: link,
              __libraryKey: `external-local:${key}`
            };
            externalLocalItemsByPath.set(key, item);
          }
          addReference(item.__libraryReferences || (item.__libraryReferences = new Map()), item.__libraryKey, file.path);
        }

        const internetLinks = file.extension === "canvas"
          ? this.findCanvasInternetAttachmentLinks(text, file)
          : markdownLinks.internetLinks;
        for (const link of internetLinks) {
          const key = String(link.url || "");
          if (!key) continue;
          let item = internetItemsByUrl.get(key);
          if (!item) {
            item = {
              id: `internet:${key}`,
              name: link.name,
              fileURL: key,
              resourceURL: key,
              url: key,
              __extension: nodePath.extname(key.split("?")[0]).toLowerCase(),
              __assetSource: "internet",
              __isImage: !!link.__isImage,
              __internetLink: link,
              __libraryKey: `internet:${key}`
            };
            internetItemsByUrl.set(key, item);
          } else if (link.__isImage) item.__isImage = true;
          addReference(item.__libraryReferences || (item.__libraryReferences = new Map()), item.__libraryKey, file.path);
        }
      } catch (error) {
        console.warn("Failed to scan Obsidian library source file:", file.path, error);
      }
    });

    // Add every vault attachment after reference parsing. This lets the global
    // library surface unreferenced PDFs, design files, media, archives, and
    // other attachments without treating notes or Obsidian configuration as assets.
    for (const file of vaultFiles) {
      if (file.extension === "md" || file.extension === "canvas") continue;
      if (file.path.startsWith(".obsidian/") || file.path.startsWith(".trash/")) continue;
      if (!isSupportedAttachment(file.path)) continue;
      if (!localItemsByPath.has(file.path)) {
        localItemsByPath.set(file.path, createLocalItem(file));
      }
    }

    const sourceReferences = new Map();
    for (const item of [...localItemsByPath.values(), ...externalLocalItemsByPath.values(), ...internetItemsByUrl.values()]) {
      const references = item.__libraryReferences && item.__libraryReferences.get(item.__libraryKey);
      if (references && references.size) sourceReferences.set(item.__libraryKey, references);
      delete item.__libraryReferences;
    }
    return {
      eagleReferenceFilesById,
      sourceReferences,
      localItems: Array.from(localItemsByPath.values()),
      externalLocalItems: Array.from(externalLocalItemsByPath.values()),
      internetItems: Array.from(internetItemsByUrl.values())
    };
  }

  async collectObsidianTrashLibraryItems() {
    const adapter = this.app.vault && this.app.vault.adapter;
    if (!adapter || typeof adapter.list !== "function") return [];

    const filePaths = [];
    const walk = async folderPath => {
      let listing;
      try {
        listing = await adapter.list(folderPath);
      } catch (_error) {
        // A vault without a local .trash directory simply has no local trash items.
        return;
      }
      for (const filePath of Array.isArray(listing && listing.files) ? listing.files : []) {
        if (isSupportedAttachment(filePath)) filePaths.push(filePath);
      }
      for (const childPath of Array.isArray(listing && listing.folders) ? listing.folders : []) {
        await walk(childPath);
      }
    };

    await walk(".trash");
    return mapWithConcurrency(filePaths, 6, async filePath => {
      let stat = null;
      try {
        stat = typeof adapter.stat === "function" ? await adapter.stat(filePath) : null;
      } catch (_error) {
        // Keep the card usable even if its file changed during the scan.
      }
      const resourceURL = typeof adapter.getResourcePath === "function"
        ? adapter.getResourcePath(filePath)
        : "";
      const name = nodePath.basename(filePath);
      return {
        id: `local-trash:${filePath}`,
        name,
        fileURL: resourceURL,
        resourceURL,
        __extension: nodePath.extname(name).toLowerCase(),
        __assetSource: "local",
        __inObsidianTrash: true,
        __localTrashPath: filePath,
        __libraryKey: `local-trash:${filePath}`,
        size: stat && stat.size,
        mtime: stat && stat.mtime
      };
    });
  }

  async getObsidianLibraryReferenceSummary() {
    const collected = await this.collectObsidianLibrarySourceAssets();
    let folderIds;
    try {
      folderIds = await this.getObsidianManagedEagleFolderIds();
    } catch (error) {
      console.warn("Failed to expand the Eagle folder tree; continuing with the configured root and tags:", error);
      folderIds = [String(this.settings.eagleFolderId || "").trim()].filter(Boolean);
    }
    const tagPrefixes = this.getManagedTagPrefixes();
    let eagleItems = [];
    try {
      const helperItems = await this.queryObsidianLibraryItemsViaHelper(
        folderIds,
        tagPrefixes,
        Array.from(collected.eagleReferenceFilesById.keys())
      );
      // Older helper builds can serialize Eagle item objects as [{}...]. Do not
      // treat that as an empty library: use the stable folder pager instead.
      if (helperItems.length && helperItems.some(item => !stripInfoSuffix(getEagleItemId(item)))) {
        throw new Error("Eagle helper returned non-serializable item records.");
      }
      eagleItems = helperItems;
    } catch (error) {
      console.warn("Failed to read the complete Obsidian Eagle library through helper; falling back to folders:", error);
      const pager = await this.createObsidianLibraryPager();
      while (true) {
        const page = await pager.nextPage(100);
        eagleItems.push(...page.items);
        if (!page.hasMore) break;
      }
    }

    const referencedIds = new Set(collected.eagleReferenceFilesById.keys());
    const activeEagleItemIds = new Set(
      eagleItems
        .map(item => stripInfoSuffix(getEagleItemId(item)))
        .filter(Boolean)
    );
    // Eagle's list APIs omit trashed items. Probe only IDs that Obsidian still
    // references but which are absent from the active Eagle result set.
    const missingReferencedIds = Array.from(referencedIds)
      .filter(itemId => !activeEagleItemIds.has(itemId));
    if (missingReferencedIds.length) {
      const trashedReferencedItems = await mapWithConcurrency(
        missingReferencedIds,
        6,
        async itemId => {
          try {
            const item = await this.queryEagleItemInfo(itemId);
            return item && isEagleItemTrashed(item) ? item : null;
          } catch (error) {
            console.warn(`Skipping unavailable Eagle item ${itemId}:`, error);
            return null;
          }
        }
      );
      eagleItems.push(...trashedReferencedItems.filter(Boolean));
    }
    const referencedFilesById = collected.eagleReferenceFilesById;
    const assetReferenceFilesByKey = new Map(collected.sourceReferences);
    const libraryItemIds = new Set();
    const items = [];
    for (const rawItem of eagleItems) {
      const itemId = stripInfoSuffix(getEagleItemId(rawItem));
      if (!itemId || libraryItemIds.has(itemId)) continue;
      libraryItemIds.add(itemId);
      const item = Object.assign({}, rawItem, {
        __assetSource: isEagleItemTrashed(rawItem) ? "trash" : "eagle",
        __libraryKey: `eagle:${itemId}`
      });
      const references = referencedFilesById.get(itemId);
      if (references && references.size) assetReferenceFilesByKey.set(item.__libraryKey, references);
      items.push(item);
    }
    const localTrashItems = await this.collectObsidianTrashLibraryItems();
    items.push(...collected.localItems, ...localTrashItems, ...collected.externalLocalItems, ...collected.internetItems);
    const referenced = items.filter(item => {
      const refs = assetReferenceFilesByKey.get(this.getLibraryAssetKey(item));
      return !!(refs && refs.size);
    }).length;
    const sourceCounts = { eagle: 0, local: 0, "external-local": 0, internet: 0, trash: 0, localTrash: 0 };
    for (const item of items) {
      if (item.__inObsidianTrash) {
        sourceCounts.localTrash += 1;
        continue;
      }
      const source = String(item.__assetSource || "eagle");
      if (Object.prototype.hasOwnProperty.call(sourceCounts, source)) sourceCounts[source] += 1;
    }
    return {
      referencedIds,
      referencedFilesById,
      assetReferenceFilesByKey,
      libraryItemIds,
      items,
      sourceCounts,
      total: items.length,
      referenced,
      unreferenced: Math.max(0, items.length - referenced)
    };
  }

  async reconcileCurrentContextEagleBridgeTags(context, existingText = null, showNotice = true) {
    if (this.settings.tagManagementEnabled === false) return;
    const text = existingText !== null ? existingText : await this.app.vault.read(context.file);
    await this.syncCurrentNoteEagleBridgeLinkTags(context, text, showNotice);
    await this.removeStaleContextTags(context, text, showNotice);
  }

  async removeStaleContextTags(context, existingText = null, showNotice = true) {
    if (this.settings.tagManagementEnabled === false) return;
    try {
      const text = existingText !== null ? existingText : await this.app.vault.read(context.file);
      const currentIds = new Set(this.extractEagleBridgeItemIds(text).map(id => stripInfoSuffix(id)));
      const tagsToClean = this.getContextTagsToClean(context);
      if (!tagsToClean.length) return;

      const taggedItems = await this.queryEagleItemsByTags(tagsToClean);
      let updated = 0;
      for (const item of taggedItems) {
        const itemId = getEagleItemId(item);
        if (!itemId || currentIds.has(itemId)) continue;
        const detailedItem = await this.queryEagleItemInfo(itemId) || item;
        const existingTags = Array.isArray(detailedItem && detailedItem.tags) ? detailedItem.tags : [];
        const nextTags = existingTags.filter(tag => !tagsToClean.includes(tag));
        if (nextTags.length === existingTags.length) continue;
        await this.updateEagleItemTags(itemId, nextTags);
        updated += 1;
      }
      if (updated && showNotice) {
        new Notice(this.t("noticeRemovedStaleTags", { count: updated }));
      }
    } catch (error) {
      console.warn("Failed to remove stale EagleBridge link tags:", error);
    }
  }

  getContextTagsToClean(context) {
    const tags = new Set(context.tags || []);
    const noteRename = this.lastNoteRename;
    if (context && context.kind === "markdown" && noteRename && noteRename.path === context.file.path) {
      for (const tag of noteRename.oldTags || []) tags.add(tag);
    }
    const rename = this.lastCanvasRename;
    if (context && context.kind === "canvas" && rename && rename.path === context.file.path) {
      for (const tag of rename.oldTags || []) tags.add(tag);
    }
    return Array.from(tags).filter(Boolean);
  }

  getRemovableTagsForContext(context, existingTags = []) {
    if (context && context.kind === "canvas") {
      const rename = this.lastCanvasRename;
      if (!rename || rename.path !== context.file.path) return [];
      const hasNewTag = rename.newTags.some(tag => context.tags.includes(tag));
      if (!hasNewTag) return [];
      return rename.oldTags.filter(tag => existingTags.includes(tag));
    }
    const tags = [];
    const rename = this.lastNoteRename;
    if (context && context.kind === "markdown" && rename && rename.path === context.file.path) {
      const hasNewTag = rename.newTags.some(tag => context.tags.includes(tag));
      if (hasNewTag) {
        tags.push(...rename.oldTags.filter(tag => existingTags.includes(tag)));
      }
    }
    return Array.from(new Set(tags));
  }

  extractEagleBridgeItemIds(text) {
    return this.extractEagleBridgeItemReferences(text).map(ref => ref.id);
  }

  extractEagleBridgeItemReferences(text) {
    const refs = [];
    const seen = new Set();
    const source = String(text || "");
    const addRef = (id, label = "", start = 0, end = 0) => {
      const cleanId = stripInfoSuffix(safeDecode(id));
      if (!cleanId || seen.has(cleanId)) return;
      seen.add(cleanId);
      refs.push({ id: cleanId, label: cleanEagleBridgeLabel(label), start, end });
    };

    const mdRe = /!?\[([^\]]*)\]\((https?:\/\/[^)\s"'<>]+\/images\/([^)\s"'<>]+)\.info)\)/g;
    let match;
    while ((match = mdRe.exec(source)) !== null) {
      if (!this.isEagleBridgeAssetUrl(match[2])) continue;
      addRef(match[3], match[1], match.index, match.index + match[0].length);
    }

    for (const ref of parseOeLinkReferences(source, url => this.isEagleBridgeAssetUrl(url))) {
      addRef(ref.id, "", ref.start, ref.end);
    }

    const canvasUrlRe = /https?:\/\/[^\s"'<>]+\/__eaglebridge__\/canvas-(?:image|resource)\?[^\s"'<>]+/g;
    while ((match = canvasUrlRe.exec(source)) !== null) {
      const url = cleanExternalAttachmentUrl(match[0]);
      if (!this.isEagleBridgeAssetUrl(url)) continue;
      const idMatch = url.match(/\/images\/([^/?#]+)\.info(?:$|[?#/])/i);
      if (idMatch) addRef(idMatch[1], "", match.index, match.index + match[0].length);
    }

    return refs;
  }

  async updateEagleItemTags(itemId, tags) {
    const base = this.settings.eagleApiBaseUrl.replace(/\/+$/, "");
    try {
      const response = await requestUrl({
        url: `${base}/api/item/update`,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: itemId, tags })
      });
      const body = response.json;
      if (body && body.status && body.status !== "success") {
        throw new Error(body.message || "Eagle item/update failed.");
      }
      this.invalidateEagleItemInfo(itemId);
      return body;
    } catch (error) {
      const response = await requestUrl({
        url: `${base}/api/item/update?id=${encodeURIComponent(itemId)}&tags=${encodeURIComponent(JSON.stringify(tags))}`,
        method: "POST"
      });
      const body = response.json;
      if (body && body.status && body.status !== "success") {
        throw new Error(body.message || error.message || "Eagle item/update failed.");
      }
      this.invalidateEagleItemInfo(itemId);
      return body;
    }
  }

  async updateEagleItemFolder(itemId, folderId, options = {}) {
    const cleanItemId = String(itemId || "").trim();
    const cleanFolderId = String(folderId || "").trim();
    if (!cleanItemId || !cleanFolderId) return false;

    const removeIds = new Set((options.removeFolderIds || []).map(String).filter(id => id !== cleanFolderId));
    const current = await this.queryEagleItemInfo(cleanItemId, { force: true });
    if (!current) return false;
    const nextFolders = Array.from(new Set([...getEagleItemFolderIds(current), cleanFolderId]))
      .filter(id => !removeIds.has(id));
    const isUpdated = item => itemHasEagleFolder(item, cleanFolderId)
      && Array.from(removeIds).every(id => !itemHasEagleFolder(item, id));
    if (isUpdated(current)) return true;
    const base = this.settings.eagleApiBaseUrl.replace(/\/+$/, "");
    try {
      await this.requestEagleApiJson({
        url: `${base}/api/v2/item/update`,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: cleanItemId, folders: nextFolders })
      });
      this.invalidateEagleItemInfo(cleanItemId);
      if (isUpdated(await this.queryEagleItemInfo(cleanItemId, { force: true }))) return true;
    } catch (error) {
      console.warn("Eagle V2 folder update unavailable; trying helper:", error);
    }
    const helperOk = await this.addEagleItemToFolderViaHelper(cleanItemId, cleanFolderId);
    if (!helperOk) return false;
    try {
      if (removeIds.size) await this.removeEagleItemFoldersViaHelper(cleanItemId, Array.from(removeIds));
      return isUpdated(await this.queryEagleItemInfo(cleanItemId, { force: true }));
    } catch (error) {
      console.warn("Failed to remove Eagle root folder assignment:", error);
    }
    return false;
  }

  async addEagleItemToFolderViaHelper(itemId, folderId) {
    try {
      const body = await this.requestEagleHelperJson("item/add-folder", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ itemId, folderId })
      });
      this.invalidateEagleItemInfo(itemId);
      const updated = await this.queryEagleItemInfo(itemId, { force: true });
      return itemHasEagleFolder(updated, folderId);
    } catch (error) {
      console.warn("Eagle helper add-folder failed:", error);
      return false;
    }
  }

  async restoreUnfiledEagleItemToRoot(itemId, rootId) {
    const cleanItemId = stripInfoSuffix(String(itemId || "").trim());
    const cleanRootId = String(rootId || "").trim();
    if (!cleanItemId || !cleanRootId) return false;

    const item = await this.queryEagleItemInfo(cleanItemId, { force: true });
    if (!item || isEagleItemTrashed(item) || getEagleItemFolderIds(item).length > 0) return false;

    return this.addEagleItemToFolderViaHelper(cleanItemId, cleanRootId);
  }

  async removeEagleItemFoldersViaHelper(itemId, folderIds) {
    const ids = Array.from(new Set((folderIds || []).map(id => String(id || "").trim()).filter(Boolean)));
    if (!ids.length) return 0;
    const body = await this.requestEagleHelperJson("item/remove-folders", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ itemId, folderIds: ids })
    });
    this.invalidateEagleItemInfo(itemId);
    const data = body.data || {};
    return Number(data.removed || 0);
  }

  async deleteEagleFolderIfEmptyViaHelper(folderId) {
    const cleanFolderId = String(folderId || "").trim();
    if (!cleanFolderId) return false;
    const body = await this.requestEagleHelperJson("folder/delete-if-empty", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ folderId: cleanFolderId })
    });
    return Boolean(body.data && body.data.deleted);
  }

  async moveEagleItemsToTrashViaHelper(itemIds) {
    const ids = Array.from(new Set((itemIds || []).map(id => stripInfoSuffix(id)).filter(Boolean)));
    if (!ids.length) return 0;
    const health = await this.requestEagleHelperJson("health", { method: "GET" });
    if (health.status !== "success" || compareVersions(String(health.version || "0.0.0"), EAGLE_HELPER_PLUGIN_VERSION) < 0) {
      throw new Error(`OE Link 辅助插件版本过旧（当前 ${health.version || "未知"}，需要 ${EAGLE_HELPER_PLUGIN_VERSION}）。请在 Obsidian 设置中安装/更新辅助插件，然后重启 Eagle。`);
    }
    const body = await this.requestEagleHelperJson("item/move-to-trash", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ itemIds: ids })
    });
    ids.forEach(itemId => this.invalidateEagleItemInfo(itemId));
    return Number((body.data && body.data.moved) || ids.length);
  }

  async getEagleItemEmbedUrl(item) {
    if (!item) return "";
    if (item.fileURL) return normalizeFileUrl(item.fileURL);
    if (item.url && /^file:\/\//i.test(item.url)) return item.url;
    if (item.thumbnailURL) {
      if (/\/api\/item\/thumbnail/i.test(item.thumbnailURL)) {
        return await this.resolveEaglePathEndpoint(item.thumbnailURL);
      }
      return normalizeFileUrl(item.thumbnailURL);
    }
    if (item.id) {
      const base = this.settings.eagleApiBaseUrl.replace(/\/+$/, "");
      return await this.resolveEaglePathEndpoint(`${base}/api/item/thumbnail?id=${encodeURIComponent(item.id)}`);
    }
    return "";
  }

  async getEagleItemThumbnailUrl(item) {
    if (!item) return "";
    if (item.thumbnailURL) {
      if (/\/api\/item\/thumbnail/i.test(item.thumbnailURL)) {
        return await this.resolveEaglePathEndpoint(item.thumbnailURL);
      }
      return normalizeFileUrl(item.thumbnailURL);
    }
    const itemId = getEagleItemId(item);
    if (itemId) {
      const base = this.settings.eagleApiBaseUrl.replace(/\/+$/, "");
      const resolved = await this.resolveEaglePathEndpoint(`${base}/api/item/thumbnail?id=${encodeURIComponent(itemId)}`);
      if (resolved) return resolved;
    }
    if (item.fileURL) return normalizeFileUrl(item.fileURL);
    if (item.url && /^file:\/\//i.test(item.url)) return item.url;
    return "";
  }

  getEagleBridgeUrl(item) {
    const itemId = getEagleItemId(item);
    if (!itemId) return "";
    const base = this.getCompanionMediaUrl();
    return `${base}/images/${encodeURIComponent(stripInfoSuffix(itemId))}.info`;
  }

  isEagleBridgeAssetUrl(url) {
    const text = String(url || "").trim();
    if (!/^https?:\/\//i.test(text)) return false;
    const configuredBase = this.getCompanionMediaUrl().toLowerCase();
    const lower = text.toLowerCase();
    if (configuredBase && lower.startsWith(`${configuredBase}/images/`) && /\.info(?:$|[?#/])/i.test(text)) {
      return true;
    }
    return /^https?:\/\/(?:localhost|127\.0\.0\.1):\d+\/images\/[^/?#]+\.info(?:$|[?#/])/i.test(text);
  }

  buildCanvasEagleBridgeUrl(bridgeUrl, fileName) {
    try {
      const parsedUrl = new URL(bridgeUrl);
      if (isPreviewableImage(fileName)) {
        return `${parsedUrl.origin}/__eaglebridge__/canvas-image?src=${encodeURIComponent(bridgeUrl)}`;
      }
      return `${parsedUrl.origin}/__eaglebridge__/canvas-resource?src=${encodeURIComponent(bridgeUrl)}&filename=${encodeURIComponent(fileName || "")}`;
    } catch (error) {
      return bridgeUrl;
    }
  }

  async resolveEaglePathEndpoint(url) {
    try {
      const response = await requestUrl({ url, method: "GET" });
      const body = response.json;
      if (body && body.status && body.status !== "success") return "";
      if (typeof (body && body.data) === "string") {
        return normalizeFileUrl(body.data);
      }
      return "";
    } catch (error) {
      console.warn("Failed to resolve Eagle path endpoint:", error);
      return "";
    }
  }

  async trashImportedFiles(importedItems) {
    if (!this.settings.trashAfterImport) return;
    const seen = new Set();
    const verified = [];
    for (const imported of importedItems) {
      const file = imported && imported.sourceFile;
      if (!(file instanceof TFile) || seen.has(file.path) || isInsideEagleLibrary(file.path)) continue;
      seen.add(file.path);
      if (await this.isVerifiedLocalCopyOfEagleItem(file, imported.item)) verified.push(file);
    }
    if (!verified.length) return;
    let protectedPaths;
    try {
      protectedPaths = await this.getVaultReferencedLocalAttachmentPaths();
    } catch (error) {
      console.warn("Cannot verify vault references; retaining imported attachments:", error);
      new Notice(this.t("noticeImportedTrashFailed", { name: verified.map(file => file.name).join(", ") }));
      return;
    }
    for (const file of verified) {
      if (this.unloaded) return;
      if (protectedPaths.has(file.path)) continue;
      try {
        await this.trashLocalFile(file);
      } catch (error) {
        console.warn("Failed to trash imported attachment:", file.path, error);
        new Notice(this.t("noticeImportedTrashFailed", { name: file.name }));
      }
    }
  }

  async trashLocalFile(file) {
    const sourcePath = String(file && file.path || "").trim();
    const currentFile = this.app.vault.getAbstractFileByPath(sourcePath);
    if (!(currentFile instanceof TFile)) {
      const error = new Error(`Local attachment no longer exists: ${sourcePath}`);
      error.code = "ENOENT";
      throw error;
    }

    // Let Obsidian manage its special .trash folder and any duplicate names.
    if (typeof this.app.vault.trash === "function") {
      await this.app.vault.trash(currentFile, false);
      return sourcePath;
    }

    // Older Obsidian builds still expose FileManager's native trash command.
    if (this.app.fileManager && typeof this.app.fileManager.trashFile === "function") {
      await this.app.fileManager.trashFile(currentFile);
      return sourcePath;
    }

    throw new Error("This Obsidian version does not provide a local trash API.");
  }

  async getAuthoritativeEagleItem(item) {
    const itemId = stripInfoSuffix(getEagleItemId(item));
    if (!itemId) return item;
    try {
      return await this.queryEagleItemInfo(itemId, { force: true }) || item;
    } catch (error) {
      console.warn("Unable to read authoritative Eagle item metadata:", error);
      return item;
    }
  }

  async normalizeEagleBridgeReferenceLabels(context, sourceText) {
    const source = String(sourceText || "");
    const refs = this.extractEagleBridgeItemReferences(source);
    if (!context || !refs.length) return source;

    const namesById = new Map();
    for (const ref of refs) {
      const itemId = stripInfoSuffix(ref.id);
      if (!itemId || namesById.has(itemId)) continue;
      const item = await this.getAuthoritativeEagleItem({ id: itemId });
      const fallback = sanitizeEagleBridgeEmbedLabel(ref.label);
      const canonicalName = this.getCanonicalEagleFileName(item, fallback);
      if (canonicalName) namesById.set(itemId, canonicalName);
    }

    const markdownRef = /(!?\[)([^\]]*)(\]\((https?:\/\/[^)\s"'<>]+\/images\/([^\)\s"'<>]+)\.info)\))/g;
    return source.replace(markdownRef, (full, opening, label, closing, url, rawId, offset) => {
      if (!this.isEagleBridgeAssetUrl(url)) return full;
      const canonicalName = namesById.get(stripInfoSuffix(safeDecode(rawId)));
      const parts = String(label || "").replace(/\\\|/g, "|").split("|");
      const width = parts.map(part => String(part || "").trim()).find(part => /^\d{1,5}$/.test(part));
      const normalizedLabel = sanitizeEagleBridgeEmbedLabel(canonicalName || parts[0]);
      if (!normalizedLabel) return full;
      const nextLabel = [normalizedLabel, width].filter(Boolean).join("|");
      return makeMarkdownTableSafeReference(source, offset, `${opening}${nextLabel}${closing}`);
    });
  }

  normalizeLegacyEagleBridgeReferenceLabels(sourceText) {
    const source = String(sourceText || "");
    let changed = 0;
    const markdownRef = /(!?\[)([^\]]*)(\]\((https?:\/\/[^)\s"'<>]+\/images\/([^\)\s"'<>]+)\.info)\))/g;
    const text = source.replace(markdownRef, (full, opening, label, closing, url, rawId, offset) => {
      if (!this.isEagleBridgeAssetUrl(url)) return full;
      const parts = String(label || "").replace(/\\\|/g, "|").split("|");
      const filename = sanitizeEagleBridgeEmbedLabel(parts[0]);
      const width = parts.map(part => String(part || "").trim()).find(part => /^\d{1,5}$/.test(part));
      if (!filename) return full;
      const itemId = stripInfoSuffix(safeDecode(rawId));
      const templateReference = this.buildReplacement({ name: filename }, {
        displayName: filename,
        itemId,
        bridgeUrl: url,
        url
      });
      const sizedReference = preserveAttachmentDisplaySize(full, templateReference);
      const nextReference = makeMarkdownTableSafeReference(source, offset, sizedReference);
      if (nextReference === full) return full;
      changed += 1;
      return nextReference;
    });
    return { text, changed };
  }

  getCanonicalEagleFileName(item, fallbackName = "") {
    const fallback = String(fallbackName || "").trim();
    const eagleName = String(item && (item.name || item.filename || item.fileName || item.title) || "").trim();
    const baseName = eagleName || fallback || "attachment";
    // Preserve the extension from Obsidian's original link whenever it is
    // known. Eagle can return a PNG preview name for formats such as JFIF.
    const sourceExtension = normalizeExtension(nodePath.extname(fallback));
    const extension = sourceExtension || normalizeExtension(getAssetExtension(item) || nodePath.extname(baseName));
    const stem = nodePath.extname(baseName) ? stripExtension(baseName) : baseName;
    return extension ? `${stem}${extension}` : baseName;
  }

  buildReplacement(sourceFile, values = {}) {
    const displayName = sanitizeEagleBridgeEmbedLabel(values.displayName || sourceFile.name) || "attachment";
    if (!isPreviewableImage(displayName)) {
      return `[${displayName}](${values.bridgeUrl || values.url || ""})`;
    }
    const template = this.settings && this.settings.replacementTemplate || DEFAULT_SETTINGS.replacementTemplate;
    return template
      .replaceAll("{name}", stripExtension(displayName))
      .replaceAll("{filename}", displayName)
      .replaceAll("{itemId}", values.itemId || "")
      .replaceAll("{bridgeUrl}", values.bridgeUrl || "")
      .replaceAll("{url}", values.url || "");
  }

  async normalizeLegacyNonImageEagleBridgeEmbeds(file) {
    if (!(file instanceof TFile) || file.extension !== "md") return 0;
    const source = await this.app.vault.read(file);
    const normalized = normalizeLegacyNonImageEmbeds(source, this);
    if (normalized.count) await this.app.vault.modify(file, normalized.text);
    return normalized.count;
  }

  decorateEagleBridgeFileLinks(root) {
    if (!root || typeof root.querySelectorAll !== "function") return;
    const sources = [];
    if (root.matches && root.matches("a[href], img[src]")) sources.push(root);
    sources.push(...root.querySelectorAll("a[href], img[src]"));
    for (const source of sources) {
      if (source.closest(".eaglebridge-note-assets-view")) continue;
      const isLegacyImage = source.tagName === "IMG";
      const url = source.getAttribute(isLegacyImage ? "src" : "href") || source.href || source.src || "";
      const displayName = sanitizeEagleBridgeEmbedLabel(isLegacyImage ? source.getAttribute("alt") : source.textContent) || "attachment";
      if (isPreviewableImage(displayName)) continue;
      if (this.isEagleBridgeAssetUrl(url)) {
        const idMatch = url.match(/\/images\/([^/?#]+)\.info(?:$|[?#/])/i);
        if (!idMatch) continue;
        source.replaceWith(createAttachmentElement(this, {
          name: displayName,
          url,
          itemId: stripInfoSuffix(safeDecode(idMatch[1])),
          kind: getAttachmentKind(displayName)
        }));
        continue;
      }
      const localPath = externalLocalPathFromTarget(url);
      if (!localPath) continue;
      source.replaceWith(createAttachmentElement(this, {
        name: displayName,
        url: normalizeFileUrl(localPath),
        localPath,
        kind: getAttachmentKind(displayName)
      }));
    }
  }

  getFullPath(file) {
    const adapter = this.app.vault.adapter;
    if (adapter && typeof adapter.getFullPath === "function") {
      return adapter.getFullPath(file.path);
    }
    return "";
  }

  async buildCurrentNoteExportPlan(file, text) {
    const entriesByKey = new Map();
    const replacements = [];
    const missingByKey = new Map();
    const addMissing = (key, label, reason) => {
      if (!missingByKey.has(key)) missingByKey.set(key, { label, reason });
    };
    const addResolved = (key, sourcePath, desiredName, suffix, ref) => {
      const sourceKey = `file:${nodePath.resolve(sourcePath).toLowerCase()}`;
      let entry = entriesByKey.get(sourceKey);
      if (!entry) {
        entry = { key, sourcePath, desiredName, suffix, refs: [] };
        entriesByKey.set(sourceKey, entry);
      }
      entry.refs.push(ref);
    };

    const oeRefs = parseOeLinkReferences(text, url => this.isEagleBridgeAssetUrl(url));
    const { localLinks: localRefs, externalLocalLinks: externalRefs } = this.collectMarkdownAttachmentLinks(text, file, {
      includeMissing: true,
      includeInternet: false
    });
    const resolvedEagle = new Map();
    await mapWithConcurrency(Array.from(new Set(oeRefs.map(ref => stripInfoSuffix(ref.id)))), 6, async id => {
      try {
        const item = await this.queryEagleItemInfo(id, { force: true });
        const sourcePath = item && await this.getOriginalPathForEagleItem(item);
        if (!sourcePath || !nodeFs.existsSync(sourcePath)) throw new Error(this.t("exportMissingEagleFile"));
        resolvedEagle.set(id, { sourcePath, desiredName: nodePath.basename(sourcePath), suffix: id.slice(-8) });
      } catch (error) {
        resolvedEagle.set(id, { error: error && error.message ? error.message : String(error) });
      }
    });
    for (const ref of oeRefs) {
      const id = stripInfoSuffix(ref.id);
      const resolved = resolvedEagle.get(id);
      if (!resolved || resolved.error) addMissing(`eagle:${id}`, id, resolved && resolved.error || this.t("exportMissingEagleFile"));
      else addResolved(`eagle:${id}`, resolved.sourcePath, resolved.desiredName, resolved.suffix, ref);
    }

    for (const ref of localRefs) {
      if (ref.__missingAttachment || !(ref.file instanceof TFile)) {
        addMissing(`local:${ref.target}`, ref.target, this.t("exportMissingVaultFile"));
        continue;
      }
      const sourcePath = this.getFullPath(ref.file);
      if (!sourcePath || !nodeFs.existsSync(sourcePath)) addMissing(`local:${ref.file.path}`, ref.file.path, this.t("exportMissingVaultFile"));
      else addResolved(`local:${ref.file.path}`, sourcePath, nodePath.basename(sourcePath), "", ref);
    }

    for (const ref of externalRefs) {
      if (ref.__missingAttachment || !nodeFs.existsSync(ref.localPath)) {
        addMissing(`external:${ref.localPath}`, ref.localPath, this.t("exportMissingExternalFile"));
        continue;
      }
      addResolved(`external:${ref.localPath}`, ref.localPath, nodePath.basename(ref.localPath), "", ref);
    }

    const entries = Array.from(entriesByKey.values());
    const renames = assignExportNames(entries);
    for (const entry of entries) {
      const target = `attachments/${entry.exportName}`;
      for (const ref of entry.refs) replacements.push({
        start: ref.start,
        end: ref.end,
        replacement: rewriteReference(ref.original, target)
      });
    }
    return {
      entries,
      renames,
      missing: Array.from(missingByKey.values()),
      referenceCount: oeRefs.length + localRefs.length + externalRefs.length,
      noteText: applyReplacements(text, replacements)
    };
  }

  async chooseExportParentDirectory() {
    let dialog = null;
    try { dialog = require("@electron/remote").dialog; } catch (_) {
      try { dialog = require("electron").remote && require("electron").remote.dialog; } catch (_) { /* fall through */ }
    }
    if (dialog && typeof dialog.showOpenDialog === "function") {
      const result = await dialog.showOpenDialog({
        title: this.t("exportChooseDirectory"),
        properties: ["openDirectory", "createDirectory"]
      });
      return result && !result.canceled && result.filePaths && result.filePaths[0] || "";
    }
    const downloads = nodePath.join(nodeOs.homedir(), "Downloads");
    return nodeFs.existsSync(downloads) ? downloads : nodeOs.homedir();
  }

  async exportCurrentNoteSharePackage(targetFile = null, preferredFormat = "") {
    const file = targetFile || this.app.workspace.getActiveFile();
    if (!(file instanceof TFile) || file.extension !== "md") {
      new Notice(this.t("noticeOpenMarkdown"));
      return;
    }
    try {
      new Notice(this.t("exportScanning"));
      const source = await this.app.vault.read(file);
      const plan = await this.buildCurrentNoteExportPlan(file, source);
      const format = await chooseExportFormat(this.app, plan, {
        title: this.t("exportTitle"), summary: this.t("exportSummary"), missingTitle: this.t("exportMissingTitle"),
        renameTitle: this.t("exportRenameTitle"), ignorePrefix: this.t("exportIgnorePrefix"),
        folder: this.t("exportFolder"), zip: this.t("exportZip"), cancel: this.t("cancel")
      }, preferredFormat);
      if (!format) return;
      const parent = await this.chooseExportParentDirectory();
      if (!parent) return;

      const baseName = safeFileName(file.basename, "OE-Link-export");
      const workRoot = await nodeFs.promises.mkdtemp(nodePath.join(parent, ".oe-link-export-"));
      const packageRoot = nodePath.join(workRoot, baseName);
      try {
        await nodeFs.promises.mkdir(packageRoot, { recursive: true });
        await copyPackageFiles(packageRoot, file.name, plan.noteText, plan.entries);
        let destination;
        if (format === "folder") {
          destination = uniqueDestination(parent, baseName);
          await nodeFs.promises.rename(packageRoot, destination);
        } else {
          destination = uniqueDestination(parent, baseName, ".zip");
          const temporaryZip = nodePath.join(workRoot, `${baseName}.zip`);
          await writeStoredZip(temporaryZip, await listFiles(workRoot));
          await nodeFs.promises.rename(temporaryZip, destination);
        }
        new Notice(this.t("exportComplete", { path: destination }), 10000);
      } finally {
        await nodeFs.promises.rm(workRoot, { recursive: true, force: true });
      }
    } catch (error) {
      console.error("OE Link export failed:", error);
      new Notice(this.t("exportFailed", { error: error && error.message ? error.message : error }), 10000);
    }
  }

  getResourcePath(file) {
    if (this.app.vault && typeof this.app.vault.getResourcePath === "function") {
      return this.app.vault.getResourcePath(file);
    }
    return "";
  }

  collectMarkdownAttachmentLinks(text, sourceFile, options = {}) {
    const includeMissing = options.includeMissing === true;
    return {
      localLinks: this.findLocalAttachmentLinks(text, sourceFile, includeMissing),
      externalLocalLinks: options.includeExternal === false ? [] : this.findExternalLocalAttachmentLinks(text, includeMissing),
      internetLinks: options.includeInternet === false ? [] : this.findInternetAttachmentLinks(text)
    };
  }

  findLocalAttachmentLinks(text, sourceFile, includeMissing = false) {
    const links = [];
    const seenRanges = new Set();
    const sourcePath = sourceFile.path;

    const addLink = (matchText, rawPath, start, end) => {
      const cleaned = cleanAttachmentTarget(rawPath);
      if (!cleaned || isExternalLink(cleaned) || externalLocalPathFromTarget(cleaned)) return;
      if (!isSupportedAttachment(cleaned)) return;
      const file = this.app.metadataCache.getFirstLinkpathDest(cleaned, sourcePath);
      if (!(file instanceof TFile)) {
        if (includeMissing) {
          const key = `${start}:${end}:${cleaned}`;
          if (seenRanges.has(key)) return;
          seenRanges.add(key);
          links.push({
            original: matchText,
            target: cleaned,
            file: null,
            start,
            end,
            __missingAttachment: true
          });
        }
        return;
      }
      if (!isSupportedAttachment(file.path)) return;
      const key = `${start}:${end}:${file.path}`;
      if (seenRanges.has(key)) return;
      seenRanges.add(key);
      links.push({ original: matchText, target: cleaned, file, start, end });
    };

    const wikiRe = /!?\[\[((?:\\\||[^\]])+)\]\]/g;
    let match;
    while ((match = wikiRe.exec(text)) !== null) {
      addLink(match[0], getWikiAttachmentTarget(match[1]), match.index, match.index + match[0].length);
    }

    for (const mdLink of findMarkdownAttachmentReferences(text)) {
      addLink(mdLink.original, mdLink.target, mdLink.start, mdLink.end);
    }

    const htmlAttrRe = /<(?:img|video|audio|source|embed|object|a)\b[^>]*?\s(?:src|href|data)=["']([^"']+)["'][^>]*>/gi;
    while ((match = htmlAttrRe.exec(text)) !== null) {
      addLink(match[0], match[1], match.index, match.index + match[0].length);
    }

    return links;
  }

  findExternalLocalAttachmentLinks(text, includeMissing = false) {
    const links = [];
    const seenRanges = new Set();
    const addLink = (matchText, rawPath, start, end, label = "") => {
      const localPath = externalLocalPathFromTarget(rawPath);
      if (!localPath || !isSupportedAttachment(localPath)) return;
      let missing = false;
      try { missing = !nodeFs.statSync(localPath).isFile(); } catch (_) { missing = true; }
      if (missing && !includeMissing) return;
      const key = `${start}:${end}:${localPath}`;
      if (seenRanges.has(key)) return;
      seenRanges.add(key);
      const parsed = parseAttachmentReference({ label, target: rawPath, start, end });
      links.push({
        kind: "external-local",
        original: matchText,
        target: cleanAttachmentTarget(rawPath),
        localPath,
        name: parsed.displayName || nodePath.basename(localPath),
        start,
        end,
        __missingAttachment: missing
      });
    };

    for (const mdLink of findMarkdownAttachmentReferences(text)) {
      addLink(mdLink.original, mdLink.target, mdLink.start, mdLink.end, mdLink.label);
    }

    const htmlAttrRe = /<(?:img|video|audio|source|embed|object|a)\b[^>]*?\s(?:src|href|data)=["']([^"']+)["'][^>]*>/gi;
    let match;
    while ((match = htmlAttrRe.exec(text)) !== null) {
      const altMatch = match[0].match(/\salt=["']([^"']*)["']/i);
      addLink(match[0], match[1], match.index, match.index + match[0].length, altMatch ? unescapeHtmlAttr(altMatch[1]) : "");
    }
    return links;
  }

  findInternetAttachmentLinks(text) {
    const links = [];
    const seenRanges = new Set();

    const addLink = (matchText, rawUrl, start, end, label = "", allowExtensionless = false, isImage = false) => {
      const url = cleanExternalAttachmentUrl(String(rawUrl || "").trim());
      if (!/^https?:\/\//i.test(url)) return;
      if (this.isEagleBridgeAssetUrl(url)) return;
      if (!allowExtensionless && !isSupportedAttachment(url)) return;
      const key = `${start}:${end}:${url}`;
      if (seenRanges.has(key)) return;
      seenRanges.add(key);
      const name = getInternetAttachmentDisplayName(label, url);
      links.push({ kind: "internet", original: matchText, target: url, url, name, start, end, __isImage: isImage });
    };

    for (const mdLink of findMarkdownAttachmentReferences(text)) {
      addLink(mdLink.original, mdLink.target, mdLink.start, mdLink.end, mdLink.label, !!mdLink.isEmbed, !!mdLink.isEmbed);
    }

    const htmlTagRe = /<(img|video|audio|source|embed|object|a)\b[^>]*>/gi;
    let match;
    while ((match = htmlTagRe.exec(text)) !== null) {
      const tag = match[1].toLowerCase();
      const altMatch = match[0].match(/\salt=["']([^"']*)["']/i);
      const attrRe = /\s(src|href|data|srcset)=["']([^"']+)["']/gi;
      let attr;
      while ((attr = attrRe.exec(match[0])) !== null) {
        const attribute = attr[1].toLowerCase();
        const allowExtensionless = (tag === "img" || tag === "source") && (attribute === "src" || attribute === "srcset");
        const urls = attribute === "srcset"
          ? attr[2].split(",").map(value => value.trim().split(/\s+/)[0]).filter(Boolean)
          : [attr[2]];
        for (const rawUrl of urls) {
          addLink(match[0], rawUrl, match.index, match.index + match[0].length, altMatch ? unescapeHtmlAttr(altMatch[1]) : "", allowExtensionless, tag === "img");
        }
      }
    }

    return links;
  }

  findCanvasAttachmentLinks(text, sourceFile) {
    const links = [];
    const seen = new Set();

    const addFilePath = (rawPath, original = "", start = 0, end = 0, canvasNodeId = "") => {
      const cleaned = cleanAttachmentTarget(rawPath);
      if (!cleaned || isExternalLink(cleaned) || externalLocalPathFromTarget(cleaned)) return;
      if (!isSupportedCanvasAttachment(cleaned)) return;
      const file = this.app.metadataCache.getFirstLinkpathDest(cleaned, sourceFile.path);
      if (!(file instanceof TFile)) return;
      if (!isSupportedCanvasAttachment(file.path)) return;
      if (seen.has(file.path)) return;
      seen.add(file.path);
      links.push({
        original: original || cleaned,
        target: cleaned,
        file,
        start,
        end,
        canvasNodeId
      });
    };

    try {
      const canvas = JSON.parse(text);
      const nodes = Array.isArray(canvas && canvas.nodes) ? canvas.nodes : [];
      for (const node of nodes) {
        if (!node || typeof node !== "object") continue;
        if (typeof node.file === "string") {
          addFilePath(node.file, node.file, 0, 0, String(node.id || ""));
        }
      }
    } catch (error) {
      console.warn("Failed to parse Canvas attachments:", error);
    }

    return links;
  }

  findCanvasInternetAttachmentLinks(text, sourceFile) {
    const links = [];
    const seen = new Set();
    try {
      const canvas = JSON.parse(text);
      const nodes = Array.isArray(canvas && canvas.nodes) ? canvas.nodes : [];
      for (const node of nodes) {
        if (!node || typeof node.url !== "string" || !/^https?:\/\//i.test(node.url)) continue;
        const url = cleanExternalAttachmentUrl(node.url);
        if (this.isEagleBridgeAssetUrl(url) || seen.has(url)) continue;
        seen.add(url);
        links.push({
          kind: "internet",
          original: node.url,
          target: url,
          url,
          name: getInternetAttachmentDisplayName("", url),
          start: 0,
          end: 0,
          canvasNodeId: String(node.id || "")
        });
      }
    } catch (error) {
      console.warn("Failed to parse Canvas network attachments:", error);
    }
    return links;
  }

  findCanvasExternalLocalAttachmentLinks(text) {
    const links = [];
    const seen = new Set();
    try {
      const canvas = JSON.parse(text);
      const nodes = Array.isArray(canvas && canvas.nodes) ? canvas.nodes : [];
      for (const node of nodes) {
        if (!node || typeof node !== "object") continue;
        const rawPath = typeof node.url === "string" ? node.url : typeof node.file === "string" ? node.file : "";
        const localPath = externalLocalPathFromTarget(rawPath);
        if (!localPath || seen.has(localPath) || !isSupportedCanvasAttachment(localPath)) continue;
        try {
          if (!nodeFs.statSync(localPath).isFile()) continue;
        } catch (_) {
          continue;
        }
        seen.add(localPath);
        links.push({
          kind: "external-local",
          original: rawPath,
          target: cleanAttachmentTarget(rawPath),
          localPath,
          name: nodePath.basename(localPath),
          start: 0,
          end: 0,
          canvasNodeId: String(node.id || "")
        });
      }
    } catch (error) {
      console.warn("Failed to parse Canvas external local attachments:", error);
    }
    return links;
  }

  findCanvasNoteLinks(text, sourceFile) {
    const links = [];
    const seen = new Set();

    const addNotePath = rawPath => {
      const cleaned = cleanAttachmentTarget(rawPath);
      if (!cleaned || isExternalLink(cleaned)) return;
      if (nodePath.extname(stripAttachmentSubpath(cleaned)).toLowerCase() !== ".md") return;
      const file = this.app.metadataCache.getFirstLinkpathDest(cleaned, sourceFile.path);
      if (!(file instanceof TFile) || file.extension !== "md") return;
      if (seen.has(file.path)) return;
      seen.add(file.path);
      links.push({
        id: `note:${file.path}`,
        name: file.name,
        filename: file.name,
        __extension: ".md",
        __assetSource: "note",
        __noteFile: file
      });
    };

    try {
      const canvas = JSON.parse(text);
      const nodes = Array.isArray(canvas && canvas.nodes) ? canvas.nodes : [];
      for (const node of nodes) {
        if (!node || typeof node !== "object") continue;
        if (typeof node.file === "string") {
          addNotePath(node.file);
        }
      }
    } catch (error) {
      console.warn("Failed to parse Canvas note links:", error);
    }

    return links;
  }

  openExternalUrl(url) {
    if (!url) return;
    try {
      const electron = require("electron");
      if (electron && electron.shell) {
        electron.shell.openExternal(url);
        return;
      }
      window.open(url);
    } catch (error) {
      try {
        window.open(url);
      } catch (innerError) {
        console.warn("Failed to open Eagle:", error, innerError);
      }
    }
  }

  openEagleApp() {
    this.openExternalUrl(this.settings.eagleProtocolUrl);
  }

  async openEagleForContext(context, options = {}) {
    const activeFile = this.app.workspace.getActiveFile();
    const preferActive = options.preferActive !== false;
    if (preferActive && activeFile && isSupportedSourceFile(activeFile)) {
      const contextFilePath = context && context.file instanceof TFile ? context.file.path : "";
      if (contextFilePath !== activeFile.path) {
        context = await this.getAssetContext(activeFile, true);
      }
    } else {
      context = null;
    }
    const folderId = await this.resolveEagleFolderIdForContext(context);
    if (folderId) {
      this.openExternalUrl(buildEagleFolderUrl(this.settings.eagleProtocolUrl, folderId));
      return;
    }
    this.openEagleApp();
  }

  async findExistingEagleFolderIdForContext(context) {
    const rootId = String(this.settings.eagleFolderId || "").trim();
    if (this.settings.folderManagementEnabled === false) return "";
    if (!rootId || !context || !(context.file instanceof TFile)) return "";
    const targetPath = await this.getManagedEagleFolderPathForContext(context);
    if (!targetPath) return "";
    try {
      const folder = await this.findExistingEagleFolderForVaultPath(targetPath, rootId);
      return folder && folder.id ? String(folder.id) : "";
    } catch (error) {
      console.warn("Failed to find matching Eagle folder for current context:", error);
      return "";
    }
  }
};
