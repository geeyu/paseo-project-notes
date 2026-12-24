import { PROTOCOL_MARK } from "../../shared/canvas/runtime-constants";

export interface SrcdocBootOptions {
  /** Initial cross-artboard state map injected synchronously before any page script executes. */
  initialState?: Record<string, unknown>;
  /** Initial motion inspector configuration (speed multiplier + prefers-reduced-motion simulation). */
  motion?: { speed?: number; reduced?: boolean };
}

function safeJson(value: unknown): string {
  return JSON.stringify(value ?? {}).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

/**
 * Synchronous bootstrap snippet injected BEFORE iframe runtime and BEFORE any artboard `<script>`:
 * 1. Defines `window.__dcState` synchronously with the parent's latest snapshot (zero boot race).
 * 2. Wraps `window.matchMedia` so `(prefers-reduced-motion: reduce)` can be simulated live by the host.
 */
export function buildSrcdocBootScript(options?: SrcdocBootOptions): string {
  const initState = safeJson(options?.initialState ?? {});
  const initMotion = safeJson({
    speed: typeof options?.motion?.speed === "number" && options.motion.speed > 0 ? options.motion.speed : 1,
    reduced: options?.motion?.reduced === true,
  });
  return [
    "(function(){",
    `var MARK=${JSON.stringify(PROTOCOL_MARK)};`,
    `var store=${initState};if(!store||typeof store!=="object"||Array.isArray(store))store={};`,
    "var subs=[];",
    "function clone(v){try{return JSON.parse(JSON.stringify(v));}catch(e){return v;}}",
    "function emit(){try{window.parent&&window.parent!==window&&window.parent.postMessage({mark:MARK,type:'dc-state-update',state:clone(store)},'*');}catch(e){}}",
    "function notify(){var snap=clone(store);for(var i=0;i<subs.length;i+=1){try{subs[i](snap);}catch(e){}}}",
    "window.__dcState={",
    "get:function(k,fb){return Object.prototype.hasOwnProperty.call(store,k)?clone(store[k]):fb;},",
    "set:function(k,v){if(typeof k!=='string'||!k)return;store[k]=clone(v);notify();emit();},",
    "patch:function(obj){if(!obj||typeof obj!=='object')return;var ks=Object.keys(obj);for(var i=0;i<ks.length;i+=1){store[ks[i]]=clone(obj[ks[i]]);}notify();emit();},",
    "remove:function(k){if(Object.prototype.hasOwnProperty.call(store,k)){delete store[k];notify();emit();}},",
    "reset:function(){store={};notify();emit();},",
    "all:function(){return clone(store);},",
    "subscribe:function(fn){if(typeof fn!=='function')return function(){};subs.push(fn);return function(){var idx=subs.indexOf(fn);if(idx>=0)subs.splice(idx,1);};},",
    "__applyHost:function(next){if(!next||typeof next!=='object'||Array.isArray(next))return;store=clone(next);notify();}",
    "};",
    `var initM=${initMotion};`,
    "window.__DC_INITIAL_MOTION__=initM;",
    "var origMM=typeof window.matchMedia==='function'?window.matchMedia.bind(window):null;",
    "var reducedFlag=initM.reduced===true;",
    "var reducedListeners=[];",
    "function isReducedQuery(q){return /prefers-reduced-motion\\s*:\\s*reduce/i.test(String(q||''));}",
    "if(origMM){",
    "window.matchMedia=function(q){",
    "var mql=origMM(q);if(!isReducedQuery(q))return mql;",
    "var listeners=[];var proxy={media:mql.media,get matches(){return reducedFlag||mql.matches;},onchange:null,",
    "addEventListener:function(t,fn){if(t==='change'&&typeof fn==='function')listeners.push(fn);},",
    "removeEventListener:function(t,fn){var i=listeners.indexOf(fn);if(i>=0)listeners.splice(i,1);},",
    "addListener:function(fn){if(typeof fn==='function')listeners.push(fn);},",
    "removeListener:function(fn){var i=listeners.indexOf(fn);if(i>=0)listeners.splice(i,1);},",
    "dispatchEvent:function(){return true;}};",
    "reducedListeners.push({proxy:proxy,listeners:listeners});return proxy;};",
    "}",
    "window.__dcSetReducedMotion=function(next){",
    "var prev=reducedFlag;reducedFlag=Boolean(next);",
    "if(prev===reducedFlag)return;",
    "for(var i=0;i<reducedListeners.length;i+=1){",
    "var entry=reducedListeners[i];var ev={matches:entry.proxy.matches,media:entry.proxy.media};",
    "if(typeof entry.proxy.onchange==='function'){try{entry.proxy.onchange(ev);}catch(e){}}",
    "for(var j=0;j<entry.listeners.length;j+=1){try{entry.listeners[j](ev);}catch(e){}}",
    "}};",
    "})();",
  ].join("");
}
