#!/usr/bin/env node
/* Zen Tab Archive: upstream Zen/Firefox omni.ja contract checker.
 *
 * Run manually after upgrading Zen Browser / Zen Twilight to verify that the
 * private/internal Zen & Firefox symbols this mod depends on still exist:
 *
 *   node tools/check-zen-contracts.mjs [path-to-zen-install-dir]
 *
 * Defaults to $ZEN_APP_DIR or /home/neikami/.local/bin/zen-twilight.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const zenDir = process.argv[2] || process.env.ZEN_APP_DIR || "/home/neikami/.local/bin/zen-twilight";

const CONTRACTS = [
  {
    archive: "omni.ja",
    file: "moz-src/zen/library/ZenLibrary.mjs",
    symbols: ["zenLibrarySections", "zen.library.last-tab", "activeTab", "static toggle"],
  },
  {
    archive: "omni.ja",
    file: "moz-src/zen/library/sections/ZenLibrarySearchSection.mjs",
    symbols: ["ZenLibrarySearchSection", "PAGE_SIZE", "MS_PER_DAY", "whenFilterGroup"],
  },
  {
    archive: "omni.ja",
    file: "moz-src/browser/components/urlbar/UrlbarTokenizer.sys.mjs",
    symbols: ["getL10nRestrictKeywords"],
  },
  {
    archive: "omni.ja",
    file: "moz-src/browser/components/sessionstore/TabStateFlusher.sys.mjs",
    symbols: ["TabStateFlusher", "flush("],
  },
  {
    archive: "browser/omni.ja",
    file: "chrome/browser/content/browser/zen-sets.js",
    symbols: ["Browser:ShowAllHistory", "key_gotoHistory", "cmd_zenToggleLibrary"],
  },
  {
    archive: "browser/omni.ja",
    file: "modules/zen/ZenWindowSync.sys.mjs",
    symbols: [
      "_zenContentsVisible",
      "zen.window-sync.enabled",
      "zen.window-sync.sync-only-pinned-tabs",
      "#eventHandlingContext",
      "on_TabClose(",
    ],
  },
  {
    archive: "browser/omni.ja",
    file: "chrome/browser/content/browser/zen-components/ZenViewSplitter.mjs",
    symbols: ["_data", "MAX_TABS", "splitTabs("],
  },
  {
    archive: "browser/omni.ja",
    file: "modules/zen/ZenSpaceManager.mjs",
    symbols: ["getContextIdIfNeeded", "privateWindowOrDisabled", "isSpaceLocked", "moveTabToWorkspace"],
  },
  {
    archive: "browser/omni.ja",
    file: "modules/zen/ZenToasts.mjs",
    symbols: ["zen-toast"],
  },
  {
    archive: "browser/omni.ja",
    file: "chrome/browser/content/browser/urlbar/UrlbarShared.mjs",
    symbols: ["LOCAL_SEARCH_MODES", "_resultSourceNamesBySource"],
  },
];

function readFromOmniJa(archivePath, entryPath) {
  // Firefox optimized omni.ja triggers unzip warning exit code 2 even when extraction succeeds.
  const res = spawnSync("unzip", ["-p", archivePath, entryPath], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.error) {
    throw res.error;
  }
  return res.stdout || "";
}

if (!fs.existsSync(path.join(zenDir, "omni.ja"))) {
  console.error(`Error: omni.ja not found in ${zenDir}`);
  console.error("Usage: node tools/check-zen-contracts.mjs <zen-install-dir>");
  process.exit(2);
}

let failures = 0;
let checkedSymbols = 0;

for (const contract of CONTRACTS) {
  const archivePath = path.join(zenDir, contract.archive);
  const content = readFromOmniJa(archivePath, contract.file);
  if (!content) {
    console.error(`[FAIL] Missing file: ${contract.archive} -> ${contract.file}`);
    failures++;
    continue;
  }
  const missing = contract.symbols.filter(sym => !content.includes(sym));
  checkedSymbols += contract.symbols.length;
  if (missing.length) {
    console.error(`[FAIL] ${contract.file} missing: ${missing.join(", ")}`);
    failures++;
  } else {
    console.log(`[PASS] ${contract.file} (${contract.symbols.length} symbols)`);
  }
}

console.log(
  `\nChecked ${CONTRACTS.length} upstream files (${checkedSymbols} contract symbols) in ${zenDir}.`
);
if (failures) {
  console.error(`${failures} contract check(s) FAILED.`);
  process.exit(1);
}
console.log("All upstream Zen/Firefox contracts passed.");
