const $ = id => document.getElementById(id);
chrome.tabs.query({ active: true, currentWindow: true }).then(async ([tab]) => {
  let url; try { url = new URL(tab.url); } catch { /* a page without an address */ }
  if (!url || !/^https?:$/.test(url.protocol)) { $('row').hidden = true; $('about').textContent = 'Open the website you want to record on, then select this icon again.'; return; }
  const site = { origins: [`${url.protocol}//${url.hostname}/*`] };
  $('site').textContent = url.hostname; $('on').checked = await chrome.permissions.contains(site);
  $('on').onchange = async () => {
    const want = $('on').checked;
    // The browser asks for confirmation here and may close this window. background.js does the rest.
    try { await (want ? chrome.permissions.request(site) : chrome.permissions.remove(site)); } catch (e) { $('about').textContent = String(e.message || e); }
    $('on').checked = await chrome.permissions.contains(site); $('reload').hidden = $('on').checked !== want;
  };
  $('reload').onclick = () => { chrome.tabs.reload(tab.id); window.close(); };
});
