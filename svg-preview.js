const svgNamespace = 'http://www.w3.org/2000/svg';

function parseSvg(source) {
  const root = new DOMParser().parseFromString(source, 'image/svg+xml').documentElement;
  if (root.localName === 'svg' && (root.namespaceURI === svgNamespace || root.namespaceURI === null)) return root;
}

export function pastedSvg(source) {
  const text = source?.trim().replace(/\r\n?/g, '\n');
  if (text?.startsWith('<') && parseSvg(text)) return text;
}

export function showSvg(element, source) {
  const root = parseSvg(source);
  if (!root) {
    element.textContent = source;
    return null;
  }
  if (!root.namespaceURI) root.setAttribute('xmlns', svgNamespace);
  const image = document.createElement('img');
  image.alt = root.querySelector('title')?.textContent.trim() || 'SVG diagram';
  image.className = 'md-svg-image';
  // Load as an image so SVG scripts and external resources are disabled.
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(root))}`;
  element.replaceChildren(image);
  return image;
}
