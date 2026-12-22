/**
 * Non-invasive browser/WebView runtime polyfills for Obsidian Mobile (iOS & Android).
 * Only fills globals that are undefined so Desktop Electron's native `Buffer`,
 * `process`, and `setImmediate` remain untouched.
 */

import { Buffer } from "buffer";

if (typeof globalThis.Buffer === "undefined") {
  Object.defineProperty(globalThis, "Buffer", {
    value: Buffer,
    writable: true,
    configurable: true,
  });
}

if (typeof globalThis.setImmediate === "undefined") {
  Object.defineProperty(globalThis, "setImmediate", {
    value: (callback: (...args: unknown[]) => void, ...args: unknown[]) =>
      setTimeout(callback, 0, ...args),
    writable: true,
    configurable: true,
  });
}

if (typeof globalThis.clearImmediate === "undefined") {
  Object.defineProperty(globalThis, "clearImmediate", {
    value: (id: unknown) => {
      if (typeof id === "number") {
        clearTimeout(id);
      }
    },
    writable: true,
    configurable: true,
  });
}
