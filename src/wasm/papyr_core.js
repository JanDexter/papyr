/* @ts-self-types="./papyr_core.d.ts" */
import * as wasm from "./papyr_core_bg.wasm";
import { __wbg_set_wasm } from "./papyr_core_bg.js";

__wbg_set_wasm(wasm);
wasm.__wbindgen_start();
export {
    SyncTex, bibEntryLabel, formatBibEntry, indexDocument, parseBib, parseBibKeys, parseLatex, parseLog, parseOutline, splitDocument, suggestCiteKey, syncTexBasename, upsertBibEntry, wordCount
} from "./papyr_core_bg.js";
