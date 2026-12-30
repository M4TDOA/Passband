// The sites that are on are exactly the sites the user granted, so there is no second list to keep in step.
let queue = Promise.resolve();
const sync = () => (queue = queue.then(async () => {
  const matches = ((await chrome.permissions.getAll()).origins || []).filter(o => /^(https?|\*):/.test(o));
  const have = await chrome.scripting.getRegisteredContentScripts({ ids: ['clean'] });
  if (!matches.length) { if (have.length) await chrome.scripting.unregisterContentScripts({ ids: ['clean'] }); return; }
  const script = { id: 'clean', js: ['page.js'], matches, runAt: 'document_start', world: 'MAIN', allFrames: true };
  await (have.length ? chrome.scripting.updateContentScripts([script]) : chrome.scripting.registerContentScripts([script]));
}).catch(e => console.error(e)));
chrome.permissions.onAdded.addListener(sync);
chrome.permissions.onRemoved.addListener(sync);
chrome.runtime.onInstalled.addListener(sync);
chrome.runtime.onStartup.addListener(sync);
