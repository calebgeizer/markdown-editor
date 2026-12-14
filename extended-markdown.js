import { gemoji } from 'gemoji';
import highlighter from 'highlight.js/lib/common';
import xml from 'highlight.js/lib/languages/xml';

const htmlScriptTypes = new Map([
  ['module', 'javascript'],
  ['importmap', 'json'],
  ['speculationrules', 'json'],
  ['text/jsx', 'javascript'],
  ['text/tsx', 'typescript'],
  ['text/x-template', 'xml']
]);

function scriptLanguage(attributes) {
  const attribute = /([^\s=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s]+)))?/g;
  for (const [, name, doubleQuoted, singleQuoted, bare] of attributes.matchAll(attribute)) {
    if (name.toLowerCase() !== 'type') continue;
    const type = (doubleQuoted ?? singleQuoted ?? bare ?? '').split(';', 1)[0].trim().toLowerCase();
    if (!type) return 'javascript';
    if (type.endsWith('+json')) return 'json';
    if (/^(?:application|text)\/(?:x-)?(?:java|ecma)script(?:1\.[0-5])?$/.test(type)) return 'javascript';
    const language = type.split('/').at(-1).replace(/^x-/, '');
    return htmlScriptTypes.get(type) ?? language;
  }
}

highlighter.registerLanguage('html-script-types', api => {
  const grammar = xml(api);
  delete grammar.aliases;
  const scriptIndex = grammar.contains.findIndex(mode => mode.keywords?.name === 'script');
  const script = grammar.contains[scriptIndex];
  const languageNames = new Map(api.listLanguages().map(name => [api.getLanguage(name), name]));
  // Each mode must keep a fixed sublanguage. Cache the parsed type across the modes at one tag.
  let opening, language;
  const modes = [...languageNames.values(), null].map(name => ({
    ...script,
    begin: /<script(?=\s((?:"[^"]*"|'[^']*'|[^"'<>])*)>)/,
    'on:begin'(match, response) {
      if (opening !== match[1]) {
        opening = match[1];
        const type = scriptLanguage(opening);
        language = type === undefined ? undefined : languageNames.get(api.getLanguage(type)) ?? null;
      }
      if (name !== language) response.ignoreMatch();
    },
    starts: { ...script.starts, subLanguage:name }
  }));
  grammar.contains.splice(scriptIndex, 0, ...modes);
  return grammar;
});

const emojiByName = new Map(gemoji.flatMap(({ names, emoji }) => names.map(name => [name, emoji])));
export const emojiPattern = /^:([\w+-]+):/;
export const highlightPattern = /^==(?!=)(\S(?:[^\n]*?\S)?)==(?!=)/;
export const headingIdPattern = /[ \t]+\{#([\p{L}\p{N}_.:-]+)\}$/u;
export const wikiLinkPattern = /^\[\[([^\]\n]+)\]\]/;
export const notePattern = /^%%[\s\S]*?%%/;
const escapeHtml = value => value.replace(/[&<>"']/g, character =>
  ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[character]);

export function shortcodeEmoji(shortcode) {
  return emojiByName.get(emojiPattern.exec(shortcode)?.[1]);
}

function highlightCode(source, info) {
  const language = info?.match(/^\S+/)?.[0].toLowerCase();
  const definition = language && highlighter.getLanguage(language);
  // Script examples are also commonly pasted into plain or unlabeled fences.
  const scriptMarkup = (!language || definition === highlighter.getLanguage('plaintext')) &&
    /<script(?=[\s>])/i.test(source);
  const grammar = scriptMarkup || definition === highlighter.getLanguage('xml') ? 'html-script-types' : language;
  if (!scriptMarkup && !definition) return;
  return highlighter.highlight(source, { language:grammar, ignoreIllegals:true }).value;
}

export function codeHighlightRanges(source, info) {
  const html = highlightCode(source, info);
  if (!html) return [];
  const ranges = [], spans = [];
  let offset = 0;
  // Highlight.js emits spans and escaped text. Map those tokens to source offsets.
  for (const match of html.matchAll(/<span class="([^"]*)">|<\/span>|[^<]+/g)) {
    if (match[1]) spans.push({ from:offset, className:match[1] });
    else if (match[0] === '</span>') {
      const span = spans.pop();
      if (span.from < offset) ranges.push({ ...span, to:offset });
    } else {
      offset += match[0].replace(/&(?:amp|lt|gt|quot|#x27);/g, ' ').length;
    }
  }
  return ranges;
}

function inlineFormatting(name, marker, pattern, tag) {
  return {
    name, level:'inline',
    start(source) { return source.indexOf(marker); },
    tokenizer(source) {
      const match = pattern.exec(source);
      if (match) return { type:name, raw:match[0], tokens:this.lexer.inlineTokens(match[1]) };
    },
    renderer({ tokens }) { return `<${tag}>${this.parser.parseInline(tokens)}</${tag}>`; }
  };
}

const definitionStart = /^( {0,3})(?![ \t]|#{1,6}(?:[ \t]|$)|>|\x60{3}|~{3}|[-+*][ \t]|\d{1,9}[.)][ \t]|<|\[\^)[^\n]+\n {0,3}:[ \t]+\S/m;
const definitionTerm = /^[^\n]+\n/;
const definitionBody = /^ {0,3}:[ \t]+([^\n]+(?:\n(?:[ \t]*\n)*(?: {4}|\t)[^\n]*)*)(?:\n|$)/;
const footnoteStart = /^ {0,3}\[\^([^\s\]]+)\]:[ \t]*/m;
const footnoteDefinition = /^ {0,3}\[\^([^\s\]]+)\]:[ \t]*([^\n]*(?:\n(?:[ \t]*\n)*(?: {4}|\t)[^\n]*)*)(?:\n|$)/;
const dedent = source => source.replace(/\n(?: {4}|\t)/g, '\n');

export function extendedMarkdown(renderId, showNotes = () => false) {
  const definitions = new Map();
  const references = new Map();
  const renderedNotes = new Map();
  const noteSlot = `md-footnote-${renderId}-`;
  const noteMarker = new RegExp(`<!--${noteSlot}(\\d+)-->`, 'g');
  const noteGroup = new RegExp(`(?:${noteMarker.source}\\s*)+`, 'g');
  return {
    hooks:{
      preprocess(source) {
        definitions.clear();
        references.clear();
        renderedNotes.clear();
        return source;
      },
      processAllTokens(tokens) {
        // Collect return links after the document is rendered, then fill each definition's slot.
        if (definitions.size) tokens.push({ type:'resolveFootnotes', raw:'' });
        return tokens;
      },
      postprocess(html) {
        return html.replace(noteGroup, group => {
          const items = [...group.matchAll(noteMarker)].map(([, slot]) => renderedNotes.get(Number(slot))).join('');
          return items ? `<section class="footnotes" aria-label="Footnotes"><hr><ol>${items}</ol></section>\n` : '';
        });
      }
    },
    tokenizer:{
      // GFM's single tilde overlaps with subscript. Keep double tildes for strikethrough.
      del(source) { if (source.startsWith('~~')) return false; }
    },
    renderer:{
      heading(token) {
        const match = headingIdPattern.exec(token.text);
        const tail = token.tokens.at(-1);
        if (!match || tail?.type !== 'text' || !tail.text.endsWith(match[0])) return false;
        const tokens = [...token.tokens.slice(0, -1), { ...tail, text:tail.text.slice(0, -match[0].length) }];
        return `<h${token.depth} id="${match[1]}">${this.parser.parseInline(tokens)}</h${token.depth}>\n`;
      },
      code({ text, lang }) {
        // Keep the SVG language class so the document renderer can replace the fence with an image.
        if (/^svg(?:\s|$)/i.test(lang ?? '')) return false;
        const value = highlightCode(text, lang);
        if (value === undefined) return false;
        return `<pre><code class="hljs">${value}\n</code></pre>\n`;
      }
    },
    extensions:[
      {
        name:'privateNoteBlock', level:'block',
        start(source) { return source.search(/^ {0,3}%%/m); },
        tokenizer(source) {
          const match = /^ {0,3}%%(?:(?!%%)[\s\S])*%%[ \t]*(?:\n|$)/.exec(source);
          if (match) return { type:'privateNoteBlock', raw:match[0] };
        },
        renderer({ raw }) { return showNotes() ? `<p>${escapeHtml(raw)}</p>` : ''; }
      },
      {
        name:'privateNote', level:'inline',
        start(source) { return source.indexOf('%%'); },
        tokenizer(source) {
          const match = notePattern.exec(source);
          if (match) return { type:'privateNote', raw:match[0] };
        },
        renderer({ raw }) { return showNotes() ? `<span class="md-private-note">${escapeHtml(raw)}</span>` : ''; }
      },
      {
        name:'wikiLink', level:'inline',
        start(source) { return source.indexOf('[['); },
        tokenizer(source) {
          const match = wikiLinkPattern.exec(source);
          if (!match || this.lexer.state.inLink) return;
          const [target, ...alias] = match[1].split('|');
          if (!target.trim()) return;
          return { type:'wikiLink', raw:match[0], target:target.trim(), label:alias.join('|') || target.trim() };
        },
        renderer({ target, label }) {
          const [path, ...heading] = target.split('#');
          const file = /\.md$/i.test(path) ? path : `${path}.md`;
          const href = file.split('/').map(encodeURIComponent).join('/') +
            (heading.length ? `#${encodeURIComponent(heading.join('#'))}` : '');
          return `<a href="${escapeHtml(href)}" data-md-wiki="${escapeHtml(target)}">${escapeHtml(label)}</a>`;
        }
      },
      inlineFormatting('highlight', '==', highlightPattern, 'mark'),
      inlineFormatting('subscript', '~', /^~(?!~)([^\s~]+)~(?!~)/, 'sub'),
      inlineFormatting('superscript', '^', /^\^(?!\^)([^\s^]+)\^(?!\^)/, 'sup'),
      {
        name:'shortcodeEmoji', level:'inline',
        start(source) {
          // Leave ordinary colons, including the one in a URL scheme, to Marked.
          for (const match of source.matchAll(/(?=:([\w+-]+):)/g)) {
            if (emojiByName.has(match[1])) return match.index;
          }
        },
        tokenizer(source) {
          const match = emojiPattern.exec(source);
          const emoji = match && emojiByName.get(match[1]);
          if (emoji) return { type:'shortcodeEmoji', raw:match[0], emoji };
        },
        renderer({ emoji }) { return emoji; }
      },
      {
        name:'definitionList', level:'block', childTokens:['terms', 'bodies'],
        start(source) { return source.search(definitionStart); },
        tokenizer(source) {
          let rest = source;
          const terms = [], bodies = [];
          while (rest.search(definitionStart) === 0) {
            const term = definitionTerm.exec(rest)[0];
            rest = rest.slice(term.length);
            terms.push(this.lexer.inline(term.trim()));
            const definitions = [];
            let match;
            while ((match = definitionBody.exec(rest))) {
              definitions.push(this.lexer.blockTokens(dedent(match[1]), []));
              rest = rest.slice(match[0].length);
            }
            bodies.push(definitions);
            const next = rest.trimStart();
            if (next.search(definitionStart) === 0) rest = next;
          }
          if (terms.length) return { type:'definitionList', raw:source.slice(0, source.length - rest.length), terms, bodies };
        },
        renderer({ terms, bodies }) {
          const items = terms.map((term, index) => `<dt>${this.parser.parseInline(term)}</dt>` +
            bodies[index].map(tokens => `<dd>${this.parser.parse(tokens)}</dd>`).join(''));
          return `<dl>${items.join('')}</dl>\n`;
        }
      },
      {
        name:'footnoteDefinition', level:'block', childTokens:['tokens'],
        start(source) { return source.search(footnoteStart); },
        tokenizer(source) {
          const match = footnoteDefinition.exec(source);
          if (!match) return;
          const token = { type:'footnoteDefinition', raw:match[0], tokens:[] };
          if (!definitions.has(match[1])) {
            token.slot = definitions.size;
            definitions.set(match[1], token);
            this.lexer.blockTokens(dedent(match[2]), token.tokens);
          }
          return token;
        },
        renderer({ slot }) { return slot === undefined ? '' : `<!--${noteSlot}${slot}-->\n`; }
      },
      {
        name:'footnoteReference', level:'inline',
        start(source) { return source.indexOf('[^'); },
        tokenizer(source) {
          const match = /^\[\^([^\s\]]+)\]/.exec(source);
          if (match && !this.lexer.state.inLink && definitions.has(match[1])) {
            return { type:'footnoteReference', raw:match[0], label:match[1] };
          }
        },
        renderer({ label }) {
          if (!references.has(label)) references.set(label, { number:references.size + 1, count:0 });
          const ref = references.get(label);
          return `<sup><a class="footnote-reference" id="md-fnref-${ref.number}-${++ref.count}" href="#md-fn-${ref.number}" aria-label="Footnote ${ref.number}">${ref.number}</a></sup>`;
        }
      },
      {
        name:'resolveFootnotes',
        renderer() {
          const notes = [];
          // A footnote body can introduce another reference.
          for (const [label, ref] of references) {
            const { slot, tokens } = definitions.get(label);
            notes.push({ slot, ref, body:this.parser.parse(tokens).trimEnd() });
          }
          for (const { slot, ref:{ number, count }, body } of notes) {
            const back = Array.from({ length:count }, (_, i) =>
              `<a class="footnote-return" href="#md-fnref-${number}-${i + 1}" aria-label="Back to footnote ${number}, reference ${i + 1}">↩</a>`).join(' ');
            const content = body.endsWith('</p>') ? `${body.slice(0, -4)} ${back}</p>` : `${body} ${back}`;
            renderedNotes.set(slot, `<li class="footnote-item" id="md-fn-${number}" value="${number}" tabindex="-1">${content}</li>`);
          }
          return '';
        }
      }
    ]
  };
}
