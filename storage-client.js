async function requestStorage(type, fields) {
  const response = await chrome.runtime.sendMessage({ type, ...fields });
  if (!response?.ok) throw new Error('Markdown storage is unavailable.');
  return response.result;
}

function localMarkdownPath(url) {
  let path = url.pathname;
  try { path = decodeURIComponent(path); } catch {}
  if (url.hostname) return `//${url.hostname}${path}`;
  return /^\/[a-z]:\//i.test(path) ? path.slice(1).replaceAll('/', '\\') : path;
}
