"use strict";

const localFile = location.protocol === "file:";
const origin = localFile ? "null" : location.origin;

window.addEventListener("message", async event => {
  if (event.source !== window || event.origin !== origin) return;
  const message = event.data;
  if (message?.type !== "ref-desk-reader-request" ||
      typeof message.id !== "string" ||
      !["ping", "read"].includes(message.action)) return;
  let response;
  try {
    response = await chrome.runtime.sendMessage({ action: message.action, url: message.url });
  } catch {
    response = { error: "Edgeの拡張機能を確認し、REF DESKを再読み込みしてください。" };
  }
  window.postMessage({ type: "ref-desk-reader-response", id: message.id, response }, localFile ? "*" : origin);
});
