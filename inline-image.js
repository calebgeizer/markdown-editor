export function matchInlineImage(text) {
  const match = /^!\[\[([^\r\n]*?)\]\]/.exec(text);
  const target = match?.[1].trim();
  if (target) return { raw:match[0], target };
}

export function localFileUrl(path) {
  const normalized = /^[a-z]:[\\/]|^\\\\/i.test(path) ? path.replaceAll('\\', '/') : path;
  const prefix = normalized.startsWith('//') ? 'file:' : normalized.startsWith('/') ? 'file://' : 'file:///';
  return prefix + encodeURI(normalized).replaceAll('#', '%23').replaceAll('?', '%3F');
}

const embeddedImage = /^data:image\/(?:png|jpeg|gif|webp|svg\+xml|avif|bmp|x-icon|vnd\.microsoft\.icon);base64,[a-z0-9+/]+=*$/i;

function resolveImage(target, baseUrl, standard) {
  if (embeddedImage.test(target)) return new URL(target);
  try {
    const base = new URL(baseUrl);
    const localBase = base.protocol === 'file:' || base.protocol === 'chrome-extension:';
    if (localBase && ((!standard && /^\/(?!\/)/.test(target)) || /^[a-z]:[\\/]|^\\\\/i.test(target))) {
      return new URL(localFileUrl(target));
    }
    const url = new URL(target, base);
    if (['http:', 'https:', 'file:'].includes(url.protocol) && !url.username && !url.password) return url;
  } catch {}
}

export function createInlineImage(target, baseUrl, alt) {
  const url = resolveImage(target, baseUrl, alt !== undefined);
  if (!url) {
    const label = document.createElement('span');
    label.textContent = `[Image: ${alt || target}]`;
    return label;
  }
  const image = document.createElement('img');
  let name = url.pathname.split('/').pop() || url.hostname;
  try { name = decodeURIComponent(name); } catch {}
  image.className = 'md-inline-image';
  image.alt = alt ?? (name || 'Embedded image');
  image.referrerPolicy = 'no-referrer';
  image.draggable = false;
  image.src = url.href;
  return image;
}
