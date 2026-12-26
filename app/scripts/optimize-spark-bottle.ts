/**
 * Build-time optimizer for `/opt/spark-bottle` and `/opt/deepin-wine8-stable`.
 *
 * Performs four deterministic, lossless size & runtime memory optimizations in
 * the same Docker layer where the `.deb` / `files.7z` archives are extracted:
 *   1. Normalizes `drive_c/users/@current_user@` -> `drive_c/users/wineuser`
 *      and removes dead installer/license artifacts (`LICENSES.chromium.html`,
 *      `unins000.*`, loose `.ilk`/`.pdb`/`.dylib`/`.map` files).
 *   2. Repacks `resources/app.asar` (Chromium 16-byte Pickle header), stripping
 *      MSVC incremental linker `.ilk`/`.pdb` files, macOS `.dylib` binaries,
 *      and source maps (~23.5 MiB), while patching `dist/main/main.js` to
 *      shrink the hardcoded 256 MiB disk cache and neutralize Quark's forked
 *      local server, hidden background share BrowserWindow, auto-loading
 *      background windows, and 10s auto-updater, plus patching the renderer
 *      HTML/JS to add opt-out headless-render and IndexedDB write throttling
 *      (each gated by `QUARK_KEEP_*=1` env escape hatches).
 *   3. Hardlinks identical files >= 64 KiB across `/opt/spark-bottle` (such as
 *      the 71.4 MiB duplicated Flutter engine/FFmpeg DLLs and 5.7 MiB shell
 *      extension DLLs) so Docker's tar layer stores them once.
 *   4. Strips static `.a` archives and man/doc directories from
 *      `/opt/deepin-wine8-stable` when passed as the optional second path.
 */

import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  linkSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  type Stats,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, extname, join } from "node:path";

export interface AsarIntegrity {
  algorithm: "SHA256";
  hash: string;
  blockSize: number;
  blocks: string[];
}

export interface AsarFileNode {
  size: number;
  offset?: string;
  unpacked?: boolean;
  executable?: boolean;
  integrity?: AsarIntegrity;
}

export interface AsarDirectoryNode {
  files: Record<string, AsarNode>;
}

export type AsarNode = AsarFileNode | AsarDirectoryNode;

export interface OptimizeStats {
  removedFiles: number;
  removedBytes: number;
  hardlinkedFiles: number;
  hardlinkedBytes: number;
  asarBeforeBytes: number;
  asarAfterBytes: number;
  asarStrippedEntries: number;
  mainJsPatched: boolean;
  rendererHtmlPatched: boolean;
  rendererJsPatched: boolean;
}

const STRIP_EXTENSIONS = new Set([".ilk", ".pdb", ".dylib", ".map"]);
const LOOSE_REMOVAL_NAMES = new Set([
  "LICENSES.chromium.html",
  "unins000.exe",
  "unins000.dat",
  "unins000.msg",
]);
const HARDLINK_MIN_BYTES = 64 * 1024;

function isDirectoryNode(node: AsarNode): node is AsarDirectoryNode {
  return typeof (node as AsarDirectoryNode).files === "object" &&
    (node as AsarDirectoryNode).files !== null;
}

function align4(n: number): number {
  return (n + 3) & ~3;
}

export function computeAsarIntegrity(
  content: Uint8Array,
  blockSize = 4 * 1024 * 1024,
): AsarIntegrity {
  const fullHash = createHash("sha256").update(content).digest("hex");
  const blocks: string[] = [];
  if (content.byteLength === 0) {
    blocks.push(createHash("sha256").update(new Uint8Array(0)).digest("hex"));
  } else {
    for (let offset = 0; offset < content.byteLength; offset += blockSize) {
      const slice = content.subarray(
        offset,
        Math.min(content.byteLength, offset + blockSize),
      );
      blocks.push(createHash("sha256").update(slice).digest("hex"));
    }
  }
  return {
    algorithm: "SHA256",
    hash: fullHash,
    blockSize,
    blocks,
  };
}

export function encodeAsarHeader(headerObj: AsarDirectoryNode): Uint8Array {
  const jsonBytes = Buffer.from(JSON.stringify(headerObj), "utf8");
  const paddedJsonLen = align4(jsonBytes.byteLength);
  const headerObjSize = paddedJsonLen + 4;
  const headerSize = headerObjSize + 4;
  const out = Buffer.alloc(16 + paddedJsonLen, 0);
  out.writeUInt32LE(4, 0);
  out.writeUInt32LE(headerSize, 4);
  out.writeUInt32LE(headerObjSize, 8);
  out.writeUInt32LE(jsonBytes.byteLength, 12);
  jsonBytes.copy(out, 16);
  return out;
}

export function parseAsarHeader(fd: number): {
  header: AsarDirectoryNode;
  dataOffset: number;
} {
  const preamble = Buffer.alloc(16);
  const read = readSync(fd, preamble, 0, 16, 0);
  if (read !== 16) {
    throw new Error(`Invalid asar archive: expected 16-byte preamble, got ${read}`);
  }
  const pickleSize = preamble.readUInt32LE(0);
  if (pickleSize !== 4) {
    throw new Error(`Unsupported asar preamble size: ${pickleSize}`);
  }
  const headerSize = preamble.readUInt32LE(4);
  const jsonLen = preamble.readUInt32LE(12);
  const dataOffset = 8 + headerSize;
  const jsonBuf = Buffer.alloc(jsonLen);
  const readJson = readSync(fd, jsonBuf, 0, jsonLen, 16);
  if (readJson !== jsonLen) {
    throw new Error(`Truncated asar header JSON: expected ${jsonLen}, got ${readJson}`);
  }
  const parsed = JSON.parse(jsonBuf.toString("utf8")) as AsarDirectoryNode;
  if (!isDirectoryNode(parsed)) {
    throw new Error("Invalid asar root header: missing files map");
  }
  return { header: parsed, dataOffset };
}

/**
 * Patch Quark 3.2.x `dist/main/main.js` to shrink disk cache and neutralize
 * non-essential background processes unless explicitly opted back in via env.
 */
function findMatchingParen(source: string, openIndex: number): number {
  let depth = 0;
  let quote: "'" | '"' | "`" | null = null;
  for (let i = openIndex; i < source.length; i += 1) {
    const ch = source[i];
    if (quote) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      const newline = source.indexOf("\n", i + 2);
      if (newline === -1) return -1;
      i = newline;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      const commentEnd = source.indexOf("*/", i + 2);
      if (commentEnd === -1) return -1;
      i = commentEnd + 1;
      continue;
    }
    if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function patchWindowRegisterAutoLoading(
  source: string,
  windowName: string,
): string {
  const callStartRegex = /windowRegister\s*\.\s*set\s*\(/g;
  let out = "";
  let cursor = 0;
  let found = false;
  let match: RegExpExecArray | null;
  while ((match = callStartRegex.exec(source)) !== null) {
    const openIndex = match.index + match[0].lastIndexOf("(");
    const closeIndex = findMatchingParen(source, openIndex);
    if (closeIndex < 0) continue;
    const args = source.slice(openIndex + 1, closeIndex);
    const nameMatch = /^\s*(["'])([^"']*)\1/.exec(args);
    if (!nameMatch || nameMatch[2] !== windowName) continue;
    const patchedArgs = args.replace(
      /autoLoading\s*:\s*!0/g,
      'autoLoading:process.env.QUARK_KEEP_BG_WINDOWS==="1"',
    );
    if (patchedArgs === args) continue;
    out += source.slice(cursor, openIndex + 1) + patchedArgs;
    cursor = closeIndex;
    found = true;
  }
  if (!found) return source;
  return out + source.slice(cursor);
}

export function patchQuarkMainJs(source: string): {
  code: string;
  changed: boolean;
} {
  let code = source;

  // 1. Reduce hardcoded 256 MiB Chromium disk cache switch to 16 MiB.
  code = code.replace(
    /(appendSwitch\(\s*["']disk-cache-size["']\s*,\s*["'])268435456(["']\s*\))/g,
    "$116777216$2",
  );

  // 2. Neutralize pre-spawned hidden `share-link-window.html` BrowserWindow.
  if (!code.includes("QUARK_KEEP_BG_SHARE")) {
    code = code.replace(
      /\(0,\s*([A-Za-z_$][\w$]*)\.createBackgroundShareWindow\)\(\)/g,
      '(process.env.QUARK_KEEP_BG_SHARE==="1"?(0,$1.createBackgroundShareWindow)():void 0)',
    );
  }

  // 3. Neutralize forked `../server/index.js` background Node child process.
  if (!code.includes("QUARK_KEEP_LOCAL_SERVER")) {
    code = code.replace(
      /\b([A-Za-z_$][\w$]*)\.default\.init\(3e3\)/g,
      '(process.env.QUARK_KEEP_LOCAL_SERVER==="1"?$1.default.init(3e3):void 0)',
    );
  }

  // 4. Neutralize 10s delayed background auto-updater timer.
  if (!code.includes("QUARK_KEEP_AUTO_UPDATER")) {
    code = code.replace(
      /setTimeout\(\(\(\)=>\{([A-Za-z_$][\w$]*)\.default\.init\(\)\}\),\s*1e4\)/g,
      '(process.env.QUARK_KEEP_AUTO_UPDATER==="1"?setTimeout((()=>{$1.default.init()}),1e4):void 0)',
    );
  }

  // 5. Disable auto-loading of two hidden background BrowserWindows while
  // keeping all other window-register entries untouched.
  for (const windowName of ["browserDownloadFloating", "deviceDetect"]) {
    code = patchWindowRegisterAutoLoading(code, windowName);
  }

  return { code, changed: code !== source };
}

const QUARK_HEADLESS_RENDER_SHIM = `(function(){
try{
var env=(typeof process!=="undefined"&&process&&process.env)?process.env:{};
if(env.QUARK_KEEP_RENDER==="1")return;
var win=window;
var doc=document;
var renderStyleText="*,*::before,*::after{animation:none!important;animation-duration:0s!important;animation-delay:0s!important;animation-iteration-count:1!important;transition:none!important;transition-duration:0s!important;transition-delay:0s!important;scroll-behavior:auto!important;backdrop-filter:none!important;-webkit-backdrop-filter:none!important;filter:none!important;box-shadow:none!important}html.quark-no-render #root,html.quark-no-render .boot-section{display:none!important}";
try{
if(doc&&!doc.getElementById("quark-headless-render-style")){
var style=doc.createElement("style");
style.id="quark-headless-render-style";
style.textContent=renderStyleText;
var styleParent=doc.head||doc.documentElement;
if(styleParent&&styleParent.appendChild)styleParent.appendChild(style);
}
}catch(styleErr){}
function hasUidQuery(){
try{
var loc=win.location||{};
var text=String(loc.search||"")+(loc.hash?String(loc.hash):"");
return /[?&]uid=[^&#]+/.test(text);
}catch(err){return false;}
}
function isUserLoggedIn(){
try{
var store=win.store;
var state=store&&typeof store.getState==="function"?store.getState():null;
var user=state&&state.user;
if(user&&user.isLogin===true)return true;
if(user&&user.isLogin===false)return false;
}catch(err){}
return hasUidQuery();
}
function setRenderHidden(hidden){
if(env.QUARK_KEEP_ROOT_DOM==="1")hidden=false;
try{
var docEl=doc&&doc.documentElement;
var cl=docEl&&docEl.classList;
if(!cl)return false;
if(hidden)cl.add("quark-no-render");
else cl.remove("quark-no-render");
return !!hidden;
}catch(err){return false;}
}
win.__QUARK_SET_RENDER_HIDDEN__=function(hidden){return setRenderHidden(!!hidden);};
function refreshRenderHidden(){
var loggedIn=isUserLoggedIn();
setRenderHidden(loggedIn);
return loggedIn;
}
if(env.QUARK_KEEP_ROOT_DOM==="1"){
setRenderHidden(false);
}else{
refreshRenderHidden();
try{setInterval(refreshRenderHidden,5000);}catch(renderTimerErr){}
}
if(env.QUARK_KEEP_RAF!=="1"&&env.QUARK_RAF_THROTTLE_MS!=="0"){
try{
if(typeof win.requestAnimationFrame==="function"){
var nativeRaf=win.requestAnimationFrame;
var nativeCancel=typeof win.cancelAnimationFrame==="function"?win.cancelAnimationFrame:null;
var rafMs=Math.max(0,Number(env.QUARK_RAF_THROTTLE_MS||1000)||1000);
var rafNextId=1073741824;
var rafPending={};
var rafNow=function(){
return (typeof performance!=="undefined"&&performance&&typeof performance.now==="function")?performance.now():Date.now();
};
var rafHidden=function(){
try{
var docEl=doc&&doc.documentElement;
return !!(docEl&&docEl.classList&&docEl.classList.contains("quark-no-render"));
}catch(err){return false;}
};
win.requestAnimationFrame=function(cb){
var id=rafNextId++;
if(rafHidden()){
var timerId=setTimeout(function(){
delete rafPending[id];
cb(rafNow());
},rafMs);
rafPending[id]={timerId:timerId,nativeId:null};
}else{
var nativeId=nativeRaf.call(win,function(ts){
delete rafPending[id];
cb(ts);
});
rafPending[id]={timerId:null,nativeId:nativeId};
}
return id;
};
win.cancelAnimationFrame=function(id){
var entry=rafPending[id];
if(entry){
delete rafPending[id];
if(entry.timerId!==null&&entry.timerId!==undefined){
try{clearTimeout(entry.timerId);}catch(timerCancelErr){}
}
if(entry.nativeId!==null&&entry.nativeId!==undefined&&nativeCancel){
try{nativeCancel.call(win,entry.nativeId);}catch(nativeCancelErr){}
}
}else if(nativeCancel){
try{nativeCancel.call(win,id);}catch(nativeCancelErr){}
}
};
}
}catch(rafErr){}
}
if(env.QUARK_KEEP_IDB_THROTTLE!=="1"){
try{
var throttleRaw=env.QUARK_IDB_THROTTLE_MS||10000;
var throttleMs=Math.max(0,Number(throttleRaw));
if(!isFinite(throttleMs))throttleMs=10000;
var idbStates={};
var idbPending={};
var idbTimer=null;
var hasOwn=function(obj,key){return Object.prototype.hasOwnProperty.call(obj,key);};
var pendingCount=function(){
var count=0;
for(var k in idbPending){if(hasOwn(idbPending,k))count++;}
return count;
};
var stopIdbTimer=function(){
if(idbTimer!==null){
try{clearInterval(idbTimer);}catch(idbTimerErr){}
idbTimer=null;
}
};
var flushKeys=function(keys,now){
var groups=[];
var count=0;
for(var i=0;i<keys.length;i++){
var key=keys[i];
if(!hasOwn(idbPending,key))continue;
var entry=idbPending[key];
delete idbPending[key];
var state=idbStates[key];
if(!state){state=idbStates[key]={lastStatus:undefined,lastFlushedAt:0};}
state.lastStatus=entry.item?entry.item.status:undefined;
state.lastFlushedAt=now;
count++;
var group=null;
for(var g=0;g<groups.length;g++){
if(groups[g].flushFn===entry.flushFn){group=groups[g];break;}
}
if(!group){group={flushFn:entry.flushFn,items:[]};groups.push(group);}
group.items.push(entry.item);
}
for(var j=0;j<groups.length;j++){
try{groups[j].flushFn(groups[j].items);}catch(flushErr){}
}
return count;
};
var flushAllPending=function(){
var now=Date.now();
var keys=[];
for(var key in idbPending){
if(hasOwn(idbPending,key))keys.push(key);
}
var count=flushKeys(keys,now);
stopIdbTimer();
return count;
};
var tickPending=function(){
var now=Date.now();
var due=[];
for(var key in idbPending){
if(!hasOwn(idbPending,key))continue;
var state=idbStates[key];
if(!state||now-state.lastFlushedAt>=throttleMs)due.push(key);
}
if(due.length>0)flushKeys(due,now);
if(pendingCount()===0)stopIdbTimer();
};
var ensureIdbTimer=function(){
if(idbTimer!==null||throttleMs<=0)return;
var tickMs=Math.min(throttleMs,2000);
if(!(tickMs>0))tickMs=2000;
idbTimer=setInterval(tickPending,tickMs);
};
win.__QUARK_FLUSH_IDB__=function(){return flushAllPending();};
win.__QUARK_REMOVE_TASKS__=function(storeName,items){
try{
if(!items||typeof items.length!=="number")return;
if(storeName!=="download"&&storeName!=="download:dir")return;
for(var i=0;i<items.length;i++){
var item=items[i];
if(!item||item.id===undefined||item.id===null)continue;
var key=storeName+":"+String(item.id);
if(hasOwn(idbPending,key))delete idbPending[key];
if(hasOwn(idbStates,key))delete idbStates[key];
}
if(pendingCount()===0)stopIdbTimer();
}catch(removeErr){}
};
win.__QUARK_FILTER_PUT_TASKS__=function(storeName,items,flushFn){
try{
if(!items||typeof items.length!=="number")return items;
if(storeName!=="download"&&storeName!=="download:dir")return items;
if(throttleMs<=0)return items;
var now=Date.now();
var immediate=[];
for(var i=0;i<items.length;i++){
var item=items[i];
if(!item||item.id===undefined||item.id===null){
immediate.push(item);
continue;
}
var key=storeName+":"+String(item.id);
var state=hasOwn(idbStates,key)?idbStates[key]:null;
var shouldFlush=!state||item.status!==state.lastStatus||now-state.lastFlushedAt>=throttleMs;
if(shouldFlush){
if(hasOwn(idbPending,key))delete idbPending[key];
idbStates[key]={lastStatus:item.status,lastFlushedAt:now};
immediate.push(item);
}else{
idbPending[key]={item:item,flushFn:flushFn};
}
}
if(pendingCount()>0)ensureIdbTimer();else stopIdbTimer();
return immediate;
}catch(filterErr){
return items;
}
};
try{win.addEventListener("beforeunload",flushAllPending);}catch(unloadErr){}
try{win.addEventListener("pagehide",flushAllPending);}catch(pagehideErr){}
}catch(idbErr){}
}
}catch(err){}
})();`;

export function patchQuarkRendererHtml(source: string): {
  code: string;
  changed: boolean;
} {
  if (source.includes('id="quark-headless-render-patch"')) {
    return { code: source, changed: false };
  }
  const inlineScript = `<script id="quark-headless-render-patch">\n${QUARK_HEADLESS_RENDER_SHIM}\n</script>`;
  const deferAnchor = "<script defer=defer src=./index.js></script>";
  const deferIndex = source.indexOf(deferAnchor);
  if (deferIndex !== -1) {
    return {
      code: source.slice(0, deferIndex) + inlineScript + source.slice(deferIndex),
      changed: true,
    };
  }
  const headMatch = /<head\b[^>]*>/i.exec(source);
  if (headMatch) {
    const insertAt = headMatch.index + headMatch[0].length;
    return {
      code: source.slice(0, insertAt) + inlineScript + source.slice(insertAt),
      changed: true,
    };
  }
  return { code: source, changed: false };
}

export function patchQuarkRendererJs(source: string): {
  code: string;
  changed: boolean;
} {
  if (
    source.includes("__quarkStoreName") ||
    source.includes("__QUARK_FILTER_PUT_TASKS__") ||
    source.includes("__QUARK_REMOVE_TASKS__")
  ) {
    return { code: source, changed: false };
  }

  const putTasksRegex =
    /putTasks:async function\(([A-Za-z_$][\w$]*)\)\{Date\.now\(\);const\{tr:([A-Za-z_$][\w$]*),os:([A-Za-z_$][\w$]*)\}=await ([A-Za-z_$][\w$]*)\(["']readwrite["']\);\1\.forEach\(\(([A-Za-z_$][\w$]*)=>\{try\{\3\.put\(\5\)\}catch\(([A-Za-z_$][\w$]*)\)\{console\.log\(["']error["'],\6\)\}\}\)\),\2\.commit\(\)\}/g;
  const putMatches = Array.from(source.matchAll(putTasksRegex));
  if (putMatches.length === 0) {
    return { code: source, changed: false };
  }

  const factoryRegex =
    /([A-Za-z_$][\w$]*\.default\s*=\s*function\s*\()([A-Za-z_$][\w$]*)(\s*,\s*[A-Za-z_$][\w$]*\s*\)\s*\{\s*const\s+[A-Za-z_$][\w$]*\s*=\s*)\2(\s*\+\s*[A-Za-z_$][\w$]*\s*;)/g;
  const factoryMatches = Array.from(source.matchAll(factoryRegex));
  const requiredFactories = new Set<number>();
  for (const putMatch of putMatches) {
    const putIndex = putMatch.index ?? 0;
    let enclosing: RegExpMatchArray | undefined;
    for (const factoryMatch of factoryMatches) {
      if ((factoryMatch.index ?? 0) < putIndex) enclosing = factoryMatch;
      else break;
    }
    if (!enclosing) {
      return { code: source, changed: false };
    }
    requiredFactories.add(enclosing.index ?? 0);
  }

  const removeTasksRegex =
    /removeTasks:async function\(([A-Za-z_$][\w$]*)\)\{const\{tr:([A-Za-z_$][\w$]*),os:([A-Za-z_$][\w$]*)\}=await ([A-Za-z_$][\w$]*)\(["']readwrite["']\);\1\.forEach\(\(([A-Za-z_$][\w$]*)=>\{\3\.delete\(\5\.id\)\}\)\),\2\.commit\(\)\}/g;
  const removeMatches = Array.from(source.matchAll(removeTasksRegex)).filter(
    (removeMatch) => {
      const removeIndex = removeMatch.index ?? 0;
      let enclosing: RegExpMatchArray | undefined;
      for (const factoryMatch of factoryMatches) {
        if ((factoryMatch.index ?? 0) < removeIndex) enclosing = factoryMatch;
        else break;
      }
      return enclosing !== undefined && requiredFactories.has(enclosing.index ?? 0);
    },
  );

  const replacements: Array<{ start: number; end: number; text: string }> = [];

  for (const factoryMatch of factoryMatches) {
    const start = factoryMatch.index ?? 0;
    if (!requiredFactories.has(start)) continue;
    const prefix = factoryMatch[1]!;
    const storeParam = factoryMatch[2]!;
    const middle = factoryMatch[3]!;
    const plus = factoryMatch[4]!;
    replacements.push({
      start,
      end: start + factoryMatch[0].length,
      text: `${prefix}${storeParam}${middle}${storeParam}${plus}const __quarkStoreName=${storeParam};`,
    });
  }

  for (const removeMatch of removeMatches) {
    const start = removeMatch.index ?? 0;
    const itemParam = removeMatch[1]!;
    const trVar = removeMatch[2]!;
    const osVar = removeMatch[3]!;
    const openFn = removeMatch[4]!;
    const entryVar = removeMatch[5]!;
    const text = [
      `removeTasks:async function(${itemParam}){`,
      "try{",
      'if(typeof globalThis!=="undefined"&&typeof globalThis.__QUARK_REMOVE_TASKS__==="function"){',
      `globalThis.__QUARK_REMOVE_TASKS__(__quarkStoreName,${itemParam});`,
      "}",
      "}catch(__quarkRemoveErr){}",
      `const{tr:${trVar},os:${osVar}}=await ${openFn}("readwrite");`,
      `${itemParam}.forEach((${entryVar}=>{${osVar}.delete(${entryVar}.id)})),`,
      `${trVar}.commit()`,
      "}",
    ].join("");
    replacements.push({
      start,
      end: start + removeMatch[0].length,
      text,
    });
  }

  for (const putMatch of putMatches) {
    const start = putMatch.index ?? 0;
    const itemParam = putMatch[1]!;
    const trVar = putMatch[2]!;
    const osVar = putMatch[3]!;
    const openFn = putMatch[4]!;
    const text = [
      `putTasks:async function(${itemParam}){`,
      "Date.now();",
      `let __quarkItems=${itemParam};`,
      "try{",
      'if(typeof globalThis!=="undefined"&&typeof globalThis.__QUARK_FILTER_PUT_TASKS__==="function"){',
      `__quarkItems=globalThis.__QUARK_FILTER_PUT_TASKS__(__quarkStoreName,${itemParam},function(__quarkFlushItems){try{const __quarkBatch=Array.isArray(__quarkFlushItems)?__quarkFlushItems:[__quarkFlushItems];if(!__quarkBatch.length)return;Promise.resolve(${openFn}("readwrite")).then(function(__quarkFlushTx){try{if(__quarkFlushTx&&__quarkFlushTx.os&&__quarkFlushTx.os.put){__quarkBatch.forEach(function(__quarkFlushItem){try{__quarkFlushTx.os.put(__quarkFlushItem)}catch(__quarkFlushErr){console.log("error",__quarkFlushErr)}})}}catch(__quarkFlushErr){console.log("error",__quarkFlushErr)}try{if(__quarkFlushTx&&__quarkFlushTx.tr&&__quarkFlushTx.tr.commit){__quarkFlushTx.tr.commit()}}catch(__quarkFlushErr){console.log("error",__quarkFlushErr)}}).catch(function(__quarkFlushErr){console.log("error",__quarkFlushErr)})}catch(__quarkFlushErr){console.log("error",__quarkFlushErr)}});`,
      "}",
      "}catch(__quarkFilterErr){",
      `__quarkItems=${itemParam};`,
      "}",
      "if(!__quarkItems||!__quarkItems.length)return;",
      `const{tr:${trVar},os:${osVar}}=await ${openFn}("readwrite");`,
      `__quarkItems.forEach(function(__quarkItem){try{${osVar}.put(__quarkItem)}catch(__quarkPutErr){console.log("error",__quarkPutErr)}});`,
      `${trVar}.commit()`,
      "}",
    ].join("");
    replacements.push({
      start,
      end: start + putMatch[0].length,
      text,
    });
  }

  replacements.sort((a, b) => a.start - b.start);
  let out = "";
  let cursor = 0;
  for (const replacement of replacements) {
    if (replacement.start < cursor) {
      return { code: source, changed: false };
    }
    out += source.slice(cursor, replacement.start) + replacement.text;
    cursor = replacement.end;
  }
  out += source.slice(cursor);
  return { code: out, changed: out !== source };
}

interface PendingPayloadChunk {
  kind: "slice" | "buffer";
  srcOffset?: number;
  size: number;
  buffer?: Uint8Array;
}

export function optimizeAsarArchive(
  asarPath: string,
  stats: OptimizeStats,
): void {
  if (!existsSync(asarPath)) return;
  const beforeSize = lstatSync(asarPath).size;
  stats.asarBeforeBytes += beforeSize;

  const unpackedRoot = `${asarPath}.unpacked`;
  const srcFd = openSync(asarPath, "r");
  let parsedHeader: AsarDirectoryNode;
  let srcDataOffset: number;
  try {
    const parsed = parseAsarHeader(srcFd);
    parsedHeader = parsed.header;
    srcDataOffset = parsed.dataOffset;

    const chunks: PendingPayloadChunk[] = [];
    let nextOffset = 0;

    const transformDir = (
      dirNode: AsarDirectoryNode,
      relPrefix: string,
    ): AsarDirectoryNode => {
      const outFiles: Record<string, AsarNode> = {};
      for (const [name, child] of Object.entries(dirNode.files)) {
        const relPath = relPrefix ? `${relPrefix}/${name}` : name;
        if (isDirectoryNode(child)) {
          const transformed = transformDir(child, relPath);
          outFiles[name] = transformed;
          continue;
        }

        const ext = extname(name).toLowerCase();
        if (STRIP_EXTENSIONS.has(ext)) {
          stats.asarStrippedEntries += 1;
          if (child.unpacked) {
            const unpackedFile = join(unpackedRoot, relPath);
            if (existsSync(unpackedFile)) {
              rmSync(unpackedFile, { force: true });
            }
          }
          continue;
        }

        if (child.unpacked) {
          outFiles[name] = { ...child };
          continue;
        }

        const origOffset = Number(child.offset ?? "0");
        const origSize = child.size;

        const patchInfo =
          relPath === "dist/main/main.js"
            ? { patch: patchQuarkMainJs, statKey: "mainJsPatched" as const }
            : relPath === "dist/renderer/index.html"
              ? {
                  patch: patchQuarkRendererHtml,
                  statKey: "rendererHtmlPatched" as const,
                }
              : relPath === "dist/renderer/index.js"
                ? {
                    patch: patchQuarkRendererJs,
                    statKey: "rendererJsPatched" as const,
                  }
                : null;

        if (patchInfo) {
          const rawBuf = Buffer.alloc(origSize);
          const got = readSync(
            srcFd,
            rawBuf,
            0,
            origSize,
            srcDataOffset + origOffset,
          );
          if (got !== origSize) {
            throw new Error(`Short read on ${relPath}: expected ${origSize}, got ${got}`);
          }
          const patched = patchInfo.patch(rawBuf.toString("utf8"));
          const finalBuf = patched.changed
            ? Buffer.from(patched.code, "utf8")
            : rawBuf;
          if (patched.changed) {
            stats[patchInfo.statKey] = true;
          }
          const newNode: AsarFileNode = {
            ...child,
            size: finalBuf.byteLength,
            offset: String(nextOffset),
          };
          if (child.integrity) {
            newNode.integrity = computeAsarIntegrity(
              finalBuf,
              child.integrity.blockSize || 4 * 1024 * 1024,
            );
          }
          outFiles[name] = newNode;
          chunks.push({
            kind: "buffer",
            size: finalBuf.byteLength,
            buffer: finalBuf,
          });
          nextOffset += finalBuf.byteLength;
          continue;
        }

        outFiles[name] = {
          ...child,
          size: origSize,
          offset: String(nextOffset),
        };
        chunks.push({
          kind: "slice",
          srcOffset: srcDataOffset + origOffset,
          size: origSize,
        });
        nextOffset += origSize;
      }
      return { files: outFiles };
    };

    const newHeader = transformDir(parsedHeader, "");
    const encodedHeader = encodeAsarHeader(newHeader);
    const tmpPath = `${asarPath}.opt.tmp`;
    const dstFd = openSync(tmpPath, "w", 0o644);
    const copyBuf = Buffer.alloc(1024 * 1024);

    try {
      writeSync(dstFd, encodedHeader, 0, encodedHeader.byteLength);
      for (const chunk of chunks) {
        if (chunk.size === 0) continue;
        if (chunk.kind === "buffer" && chunk.buffer) {
          writeSync(dstFd, chunk.buffer, 0, chunk.buffer.byteLength);
        } else if (chunk.kind === "slice" && chunk.srcOffset !== undefined) {
          let remaining = chunk.size;
          let pos = chunk.srcOffset;
          while (remaining > 0) {
            const toRead = Math.min(copyBuf.byteLength, remaining);
            const n = readSync(srcFd, copyBuf, 0, toRead, pos);
            if (n <= 0) {
              throw new Error(`Unexpected EOF copying asar payload at ${pos}`);
            }
            writeSync(dstFd, copyBuf, 0, n);
            pos += n;
            remaining -= n;
          }
        }
      }
    } finally {
      closeSync(dstFd);
    }

    renameSync(tmpPath, asarPath);
  } finally {
    closeSync(srcFd);
  }

  const afterSize = lstatSync(asarPath).size;
  stats.asarAfterBytes += afterSize;
}

function hashFileSha256(filePath: string): string {
  const fd = openSync(filePath, "r");
  const hash = createHash("sha256");
  const buf = Buffer.alloc(256 * 1024);
  try {
    while (true) {
      const n = readSync(fd, buf, 0, buf.byteLength, null);
      if (n <= 0) break;
      hash.update(buf.subarray(0, n));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

function walkTree(
  root: string,
  onFile: (fullPath: string, st: Stats) => void,
): void {
  if (!existsSync(root)) return;
  const entries = readdirSync(root);
  for (const entry of entries) {
    const fullPath = join(root, entry);
    let st: Stats;
    try {
      st = lstatSync(fullPath);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      walkTree(fullPath, onFile);
    } else if (st.isFile()) {
      onFile(fullPath, st);
    }
  }
}

export function optimizeSparkBottle(
  sparkBottleDir: string,
  wineDir?: string,
): OptimizeStats {
  const stats: OptimizeStats = {
    removedFiles: 0,
    removedBytes: 0,
    hardlinkedFiles: 0,
    hardlinkedBytes: 0,
    asarBeforeBytes: 0,
    asarAfterBytes: 0,
    asarStrippedEntries: 0,
    mainJsPatched: false,
    rendererHtmlPatched: false,
    rendererJsPatched: false,
  };

  // 1. Normalize Spark user profile template directory.
  const templateUserDir = join(sparkBottleDir, "drive_c/users/@current_user@");
  const wineUserDir = join(sparkBottleDir, "drive_c/users/wineuser");
  if (existsSync(templateUserDir)) {
    if (!existsSync(wineUserDir)) {
      renameSync(templateUserDir, wineUserDir);
    } else {
      rmSync(templateUserDir, { recursive: true, force: true });
    }
  }

  // 2. Remove dead installer/license/debug files and discover app.asar archives.
  const asarPaths: string[] = [];
  walkTree(sparkBottleDir, (fullPath, st) => {
    const name = basename(fullPath);
    const ext = extname(name).toLowerCase();
    if (name === "app.asar") {
      asarPaths.push(fullPath);
      return;
    }
    if (LOOSE_REMOVAL_NAMES.has(name) || STRIP_EXTENSIONS.has(ext)) {
      unlinkSync(fullPath);
      stats.removedFiles += 1;
      stats.removedBytes += st.size;
    }
  });

  // 3. Repack and patch resources/app.asar archives.
  for (const asarPath of asarPaths) {
    optimizeAsarArchive(asarPath, stats);
  }

  // 4. Hardlink duplicate files >= 64 KiB across sparkBottleDir.
  const bySize = new Map<number, string[]>();
  walkTree(sparkBottleDir, (fullPath, st) => {
    if (st.size < HARDLINK_MIN_BYTES) return;
    const bucket = bySize.get(st.size);
    if (bucket) bucket.push(fullPath);
    else bySize.set(st.size, [fullPath]);
  });

  for (const [size, candidates] of bySize.entries()) {
    if (candidates.length < 2) continue;
    const canonicalByHash = new Map<string, { path: string; ino: number }>();
    for (const filePath of candidates) {
      let st: Stats;
      try {
        st = lstatSync(filePath);
      } catch {
        continue;
      }
      const digest = hashFileSha256(filePath);
      const canonical = canonicalByHash.get(digest);
      if (!canonical) {
        canonicalByHash.set(digest, { path: filePath, ino: st.ino });
        continue;
      }
      if (canonical.ino === st.ino) {
        continue;
      }
      const tmpLink = `${filePath}.dedup.tmp`;
      try {
        rmSync(tmpLink, { force: true });
        linkSync(canonical.path, tmpLink);
        renameSync(tmpLink, filePath);
        stats.hardlinkedFiles += 1;
        stats.hardlinkedBytes += size;
      } catch {
        rmSync(tmpLink, { force: true });
      }
    }
  }

  // 5. Optional deepin-wine8 cleanup: drop static `.a` libs and docs/manpages.
  if (wineDir && existsSync(wineDir)) {
    for (const docSubdir of ["share/doc", "share/man", "include"]) {
      const target = join(wineDir, docSubdir);
      if (existsSync(target)) {
        rmSync(target, { recursive: true, force: true });
      }
    }
    walkTree(wineDir, (fullPath, st) => {
      const ext = extname(fullPath).toLowerCase();
      if (ext === ".a" || ext === ".la") {
        unlinkSync(fullPath);
        stats.removedFiles += 1;
        stats.removedBytes += st.size;
      }
    });
  }

  return stats;
}

if (import.meta.main) {
  const sparkBottleDir = process.argv[2];
  const wineDir = process.argv[3];
  if (!sparkBottleDir) {
    console.error(
      "usage: optimize-spark-bottle.ts <spark-bottle-dir> [deepin-wine-dir]",
    );
    process.exit(2);
  }
  const result = optimizeSparkBottle(sparkBottleDir, wineDir);
  const mb = (bytes: number) => (bytes / (1024 * 1024)).toFixed(2);
  console.log(
    `[optimize-spark-bottle] removed=${result.removedFiles} (${mb(result.removedBytes)} MiB), ` +
      `asar=${mb(result.asarBeforeBytes)}->${mb(result.asarAfterBytes)} MiB ` +
      `(stripped=${result.asarStrippedEntries}, mainJsPatched=${result.mainJsPatched}, ` +
      `rendererHtmlPatched=${result.rendererHtmlPatched}, rendererJsPatched=${result.rendererJsPatched}), ` +
      `hardlinked=${result.hardlinkedFiles} (${mb(result.hardlinkedBytes)} MiB)`,
  );
}
