let nextId = 0;
let initialized = false;
const diagrams = new Map();

export function showMermaid(element, source) {
  const mermaid = globalThis.MarkdownMermaid?.default;
  if (!mermaid || !source.trim()) return;
  if (!initialized) {
    mermaid.initialize({
      startOnLoad:false, securityLevel:'strict', htmlLabels:false, suppressErrorRendering:true,
      secure:[...mermaid.mermaidAPI.getConfig().secure,
        'htmlLabels', 'suppressErrorRendering', 'themeCSS', 'fontFamily', 'altFontFamily']
    });
    initialized = true;
  }
  if (!diagrams.has(source)) {
    if (diagrams.size >= 32) diagrams.delete(diagrams.keys().next().value);
    const id = `md-mermaid-${++nextId}`;
    diagrams.set(source, mermaid.render(id, source).then(({ svg }) =>
      `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
    ).catch(() => undefined));
  }
  diagrams.get(source).then(url => {
    if (!url) return;
    const image = document.createElement('img');
    image.alt = 'Mermaid diagram';
    image.className = 'md-mermaid-image';
    image.src = url;
    element.replaceChildren(image);
  });
}
