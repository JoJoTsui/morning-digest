/* Pre-rendered reading, progressively enhanced with filters and archive navigation. */
(function (root) {
  'use strict';

  // Read marks are browser-local. They record which reader rows the visitor has
  // consumed; they never enter the digest pipeline or public editions.
  const READ_STORAGE_KEY = 'digest-read-v1';
  const READ_LIMIT = 5000;
  const READ_TTL_MS = 365 * 24 * 60 * 60 * 1000;

  // The same parameter list the Python data layer drops when it deduplicates a
  // story, so a tracked and untracked spelling of one URL share a read mark.
  const READ_TRACKING_PARAMS = new Set([
    'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content',
    'utm_name', 'utm_id', 'ref', 'ref_src', 'ref_url', 'source', 'spm',
    'fbclid', 'gclid', 'mc_cid', 'mc_eid', 'igshid', 's', 'si',
  ]);

  function paperDoiFromUrl(url) {
    let path;
    try { path = decodeURIComponent(url.pathname); } catch (_) { return ''; }
    const hostname = url.hostname.toLowerCase();
    const host = hostname.replace(/^www\./, '');
    let doi = '';
    let match;
    // Keep this recognized-path vocabulary aligned with digest/papers.py.
    if (['doi.org', 'dx.doi.org', 'www.doi.org'].includes(hostname)) {
      doi = path.replace(/^\/+/, '').replace(/^doi\s*:\s*/i, '').trim();
    } else if (['biomedcentral.com', 'link.springer.com'].includes(host) && ['/openurl', '/openurl/fulltext'].includes(path)) {
      doi = (url.searchParams.get('doi') || url.searchParams.get('id') || '').replace(/^doi\s*:\s*/i, '').trim();
    } else if (host === 'biorxiv.org' || host === 'medrxiv.org') {
      match = path.match(/^\/content\/(10\.\d{4,9}\/.+?)(?:v\d+)?(?:\.full(?:\.pdf)?|\.abstract)?\/?$/);
    } else if (['nature.com', 'link.springer.com', 'link.springernature.com'].includes(host)) {
      match = path.match(/^\/(?:articles?|doi)\/(10\.\d{4,9}\/.+?)(?:\.pdf)?\/?$/);
      if (!match && host === 'nature.com') {
        const nature = path.match(/^\/articles\/((?:s\d{5}-[\w-]+|n(?:meth|bt)\.[\w.-]+))(?:\.pdf)?\/?$/);
        if (nature) doi = '10.1038/' + nature[1].replace(/\.pdf$/, '');
      }
    }
    doi = doi || (match ? match[1] : '');
    return /^10\.\d{4,9}\/[^\s<>]+$/i.test(doi) ? doi.toLowerCase() : '';
  }

  function normalizeReadUrl(value) {
    let url;
    try { url = new URL(String(value || '').trim()); } catch (_) { return ''; }
    if (!/^https?:$/.test(url.protocol)) return '';
    const doi = paperDoiFromUrl(url);
    if (doi) return 'https://doi.org/' + doi;
    let host = url.hostname.toLowerCase();
    if (host.indexOf('www.') === 0) host = host.slice(4);
    let path = url.pathname || '/';
    if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);
    const kept = [];
    url.searchParams.forEach(function (parameter, name) {
      if (!READ_TRACKING_PARAMS.has(name.toLowerCase())) kept.push([name, parameter]);
    });
    kept.sort(function (left, right) {
      if (left[0] !== right[0]) return left[0] < right[0] ? -1 : 1;
      if (left[1] !== right[1]) return left[1] < right[1] ? -1 : 1;
      return 0;
    });
    const query = kept.map(function (pair) {
      return encodeURIComponent(pair[0]) + '=' + encodeURIComponent(pair[1]);
    }).join('&');
    return url.protocol + '//' + host + path + (query ? '?' + query : '');
  }

  function normalizedReadText(value) {
    return String(value || '').replace(/\s+/g, ' ').trim().toLowerCase();
  }

  function hashReadText(value) {
    let first = 0x811c9dc5;
    let second = 0x9e3779b9;
    for (let index = 0; index < value.length; index += 1) {
      const code = value.charCodeAt(index);
      first ^= code;
      first = Math.imul(first, 0x01000193);
      second ^= code;
      second = Math.imul(second, 0x85ebca6b);
    }
    return (first >>> 0).toString(16).padStart(8, '0') + (second >>> 0).toString(16).padStart(8, '0');
  }

  function readKeyForItem(links, text) {
    const urls = Array.from(new Set(Array.from(links || []).map(normalizeReadUrl).filter(Boolean))).sort();
    if (urls.length) return 'l:' + urls.join(' ');
    const words = normalizedReadText(text).slice(0, 300);
    return words ? 't:' + hashReadText(words) : '';
  }

  function migrateReadMarks(marks) {
    const migrated = {};
    Object.keys(marks || {}).forEach(function (key) {
      const timestamp = marks[key];
      if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) return;
      let canonical = key;
      if (key.startsWith('l:')) {
        const links = key.slice(2).split(' ');
        // An invalid old key must not become a mark for only part of a row.
        if (links.every(function (link) { return Boolean(normalizeReadUrl(link)); })) canonical = readKeyForItem(links);
      }
      if (!Object.prototype.hasOwnProperty.call(migrated, canonical) || timestamp > migrated[canonical]) migrated[canonical] = timestamp;
    });
    return migrated;
  }

  function isSafeUrl(value) {
    const url = String(value || '');
    if (!url || /[\u0000-\u0020\u007f\\]/.test(url) || url.startsWith('//')) return false;
    const scheme = url.match(/^([a-z][a-z\d+.-]*):/i);
    return !scheme || /^(https?)$/i.test(scheme[1]);
  }

  function isValidDate(value) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value || '')) return false;
    const date = new Date(value + 'T12:00:00Z');
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
  }

  function createMarkdownRenderer(MarkdownIt) {
    let factory = MarkdownIt || root.markdownit;
    if (!factory && typeof require === 'function') factory = require('./markdown-it.min.js');
    if (!factory) throw new Error('The Markdown reader could not be loaded.');
    const renderer = factory({ html: false, linkify: false, typographer: false, breaks: false });
    const defaultValidate = renderer.validateLink.bind(renderer);
    renderer.validateLink = function (url) { return defaultValidate(url) && isSafeUrl(url); };
    const defaultLink = renderer.renderer.rules.link_open || function (tokens, index, options, env, self) { return self.renderToken(tokens, index, options); };
    renderer.renderer.rules.link_open = function (tokens, index, options, env, self) {
      const token = tokens[index];
      const href = token.attrGet('href') || '';
      if (/^https?:/i.test(href)) {
        token.attrSet('target', '_blank');
        token.attrSet('rel', 'noopener noreferrer');
      }
      return defaultLink(tokens, index, options, env, self);
    };
    const defaultImage = renderer.renderer.rules.image;
    renderer.renderer.rules.image = function (tokens, index, options, env, self) {
      tokens[index].attrSet('loading', 'lazy');
      tokens[index].attrSet('decoding', 'async');
      tokens[index].attrSet('referrerpolicy', 'no-referrer');
      return defaultImage(tokens, index, options, env, self);
    };
    return renderer;
  }

  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, function (character) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character];
    });
  }

  function inlineText(tokens) {
    return (tokens || []).map(function (token) {
      return token.children ? inlineText(token.children) : token.content;
    }).join('');
  }

  function collectReadableLinks(tokens, links) {
    (tokens || []).forEach(function (token) {
      if (token.type === 'link_open' && !token.attrGet('data-source-credit') && !token.attrGet('data-raw-url')) {
        const href = token.attrGet('href');
        if (href) links.push(href);
      }
      if (token.children) collectReadableLinks(token.children, links);
    });
  }

  function annotateSourceCredits(tokens) {
    const credits = [];
    (tokens || []).forEach(function (token, index) {
      if (token.type === 'link_open') {
        const marker = (token.attrGet('title') || '').match(/^digest-source:([\s\S]+)$/);
        if (!marker || !marker[1].trim()) return;
        const label = [];
        for (let cursor = index + 1; cursor < tokens.length && tokens[cursor].type !== 'link_close'; cursor += 1) label.push(tokens[cursor]);
        const name = inlineText(label).trim();
        if (!name) return;
        token.attrJoin('class', 'source-credit');
        token.attrSet('data-source-credit', marker[1]);
        token.attrs = token.attrs.filter(function (attribute) { return attribute[0] !== 'title'; });
        credits.push({ id: marker[1], title: name });
      }
      if (token.children) credits.push.apply(credits, annotateSourceCredits(token.children));
    });
    return credits;
  }

  function annotateRawUrls(tokens) {
    (tokens || []).forEach(function (token) {
      if (token.type === 'link_open' && token.attrGet('title') === 'digest-raw-url') {
        token.attrJoin('class', 'raw-url');
        token.attrSet('data-raw-url', 'true');
        token.attrSet('title', token.attrGet('href') || '');
      }
      if (token.children) annotateRawUrls(token.children);
    });
  }

  function wrapInlineTokens(tokens, start, end, className) {
    if (end <= start) return;
    const Token = tokens[start].constructor;
    const open = new Token('span_open', 'span', 1);
    const close = new Token('span_close', 'span', -1);
    open.attrs = [['class', className]];
    tokens.splice(end, 0, close);
    tokens.splice(start, 0, open);
  }

  function structureArticleSummary(tokens) {
    const titleClose = tokens.findIndex(token => token.type === 'link_close');
    let metaOpen = tokens.findIndex(token => token.type === 'em_open');
    const rawOpen = tokens.findIndex(token => token.type === 'link_open' && token.attrGet('data-raw-url'));
    if (titleClose < 0 || metaOpen <= titleClose || rawOpen < metaOpen) return;
    let rawClose = tokens.findIndex((token, index) => index > rawOpen && token.type === 'link_close');
    const metaClose = tokens.findIndex((token, index) => index > rawClose && token.type === 'em_close');
    if (rawClose < 0 || metaClose < 0) return;

    // Keep the title, concise summary, and source action as separate visual
    // blocks. These are renderer tokens, not raw HTML from an edition.
    const firstSummaryToken = tokens[titleClose + 1];
    const lastSummaryToken = tokens[metaOpen - 1];
    if (firstSummaryToken?.type === 'text') firstSummaryToken.content = firstSummaryToken.content.replace(/^\s+/, '');
    if (lastSummaryToken?.type === 'text') lastSummaryToken.content = lastSummaryToken.content.replace(/\s+$/, '');
    wrapInlineTokens(tokens, titleClose + 1, metaOpen, 'article-summary');
    metaOpen = tokens.findIndex(token => token.type === 'em_open');
    rawClose = tokens.findIndex((token, index) => index > metaOpen && token.type === 'link_close');
    tokens[metaOpen].attrJoin('class', 'article-meta');
    const separator = tokens[rawClose + 1];
    if (separator?.type === 'text') separator.content = separator.content.replace(/^\s*·\s*/, '');
    const updatedMetaClose = tokens.findIndex((token, index) => index > rawClose && token.type === 'em_close');
    if (tokens.slice(rawClose + 1, updatedMetaClose).some(token => token.type !== 'text' || token.content.trim())) {
      wrapInlineTokens(tokens, rawClose + 1, updatedMetaClose, 'article-credits');
    }
  }

  function annotateReadableItems(tokens) {
    for (let index = 0; index < tokens.length; index += 1) {
      const token = tokens[index];
      if (token.type !== 'list_item_open') continue;
      let end = index + 1;
      while (end < tokens.length && !(tokens[end].type === 'list_item_close' && tokens[end].level === token.level)) end += 1;
      const links = [];
      const text = [];
      const credits = [];
      for (let cursor = index + 1; cursor < end; cursor += 1) {
        const inner = tokens[cursor];
        if (inner.type === 'inline' && inner.children) {
          // Remove literal inline formatting from older syndication titles.
          let label = false;
          for (const child of inner.children) {
            if (child.type === 'link_open') label = true;
            if (child.type === 'link_close') label = false;
            if (label && child.type === 'text') child.content = child.content.replace(/<\/?(?:i|b|em|strong|sub|sup)>/gi, '');
          }
          const sources = annotateSourceCredits(inner.children);
          annotateRawUrls(inner.children);
          credits.push.apply(credits, sources);
          text.push(inlineText(inner.children));
          collectReadableLinks(inner.children, links);
          if (inner.children[0]?.type === 'link_open' && inner.children.at(-1)?.type === 'em_close') {
            // Title and publication credit occupy separate lines in the reader.
            inner.children.forEach(function (child, i, children) {
              if (child.type !== 'text') return;
              if (children[i - 1]?.type === 'link_close') child.content = child.content.replace(/^ — /, ' ');
              if (children[i + 1]?.type === 'em_open') child.content = child.content.replace(/ — $/, ' ');
            });
            structureArticleSummary(inner.children);
          }
        } else if (inner.type === 'link_open') {
          const href = inner.attrGet('href');
          if (href) links.push(href);
        }
      }
      const key = readKeyForItem(links, text.join(' '));
      if (key) token.attrSet('data-read-key', key);
      if (credits.length) {
        token.attrSet('data-source-id', credits[0].id);
        token.attrSet('data-source-name', credits[0].title);
        token.attrSet('data-source-ids', JSON.stringify(Array.from(new Set(credits.map(function (credit) { return credit.id; })))));
      }
      // A nested list belongs to its outer row; only the outer row is a card.
      index = end;
    }
  }

  // One registry for the index tabs and the section marks: the first entry
  // whose pattern matches a section title names the line the section belongs to.
  // CSS paints a colour per data-line; a section with no match gets none.
  const LINES = [
    ['highlights', 'Highlights'],
    ['research', 'Research', /Single-cell|Variants? &|Variant Calling|Immunotherapy|Bio × AI reading|undated discoveries/i],
    ['tools', 'Tools', /Tools & technology/i],
    ['learning', 'Learning', /Learning/i, 'courses'],
    ['jobs', 'Jobs', /Jobs, internships/i, 'boards'],
    ['github', 'GitHub', /GitHub|Watched|Organizations/i],
    ['wikipedia', 'Wikipedia', /Wikipedia|维基百科/i],
  ];

  // The rail reads in page order: a tab sits where its target sits, so the
  // index can never disagree with the page it points into. Ties keep the
  // registry order, and a target the page does not contain goes last.
  function orderLinksByPage(links, pageOrder) {
    const rank = new Map(pageOrder.map(function (id, index) { return [id, index]; }));
    return links
      .map(function (entry, index) {
        const id = entry[1];
        return { entry: entry, index: index, rank: rank.has(id) ? rank.get(id) : Number.MAX_SAFE_INTEGER };
      })
      .sort(function (left, right) { return (left.rank - right.rank) || (left.index - right.index); })
      .map(function (item) { return item.entry; });
  }

  function headingText(title) {
    return title.replace(/^[\p{Extended_Pictographic}\uFE0F\u200D]+\s*/u, '');
  }

  function lineOf(section) {
    if (section.highlight) return 'highlights';
    const match = LINES.find(([, , pattern]) => pattern && pattern.test(section.title));
    return match ? match[0] : '';
  }

  function connectHighlights(sections) {
    const entries = new Map();
    const highlights = [];
    // Use the same parsed tokens for the static page and archived editions.
    for (const section of sections) {
      for (const block of section.blocks) {
        let row;
        for (const token of block) {
          if (token.type === 'list_item_open') row = token;
          if (!row || token.type !== 'inline') continue;
          const key = row.attrGet('data-read-key');
          if (key && section.highlight) highlights.push({ key, row, children: token.children });
          else if (key) entries.set(key, { row, children: token.children });
          row = null;
        }
      }
    }
    highlights.forEach(function ({ key, row, children }, index) {
      const entry = entries.get(key);
      const link = children.find(c => c.type === 'link_open');
      if (!entry || !link) return;
      if (index === 0) {
        const start = children.findIndex(c => c.attrGet('class') === 'article-summary');
        const end = children.findIndex((c, i) => i > start && c.type === 'span_close');
        const meta = entry.children.findIndex(c => c.attrGet('class') === 'article-meta');
        const title = entry.children.findIndex(c => c.type === 'link_close');
        if (start >= 0 && end > start && title >= 0 && meta > title) {
          // Show the lead's evidence in place when filtering hides Highlights.
          entry.children.splice(title + 1, meta - title - 1, ...children.slice(start, end + 1));
          entry.row.attrJoin('class', 'lead-reference');
        }
      } else if (!row.attrGet('data-source-id')) {
        entry.row.attrSet('id', 'entry-' + index);
        entry.row.attrSet('tabindex', '-1');
        link.attrSet('href', '#entry-' + index);
        const text = children[children.findIndex(c => c.type === 'link_close') + 1];
        if (text?.type === 'text') text.content = text.content.replace(/^ — /, '');
      }
    });
  }

  function renderEdition(markdown, renderer) {
    renderer = renderer || createMarkdownRenderer();
    const tokens = renderer.parse(markdown, {});
    annotateReadableItems(tokens);
    const intro = [];
    const coverage = [];
    const notes = [];
    const sections = [];
    let current = intro;
    for (let index = 0; index < tokens.length;) {
      const first = tokens[index];
      let end = index + 1;
      if (first.nesting === 1) {
        while (end < tokens.length && !(tokens[end].level === first.level && tokens[end].nesting === -1)) end += 1;
        end += 1;
      }
      const block = tokens.slice(index, end);
      const text = inlineText(block.filter(function (token) { return token.type === 'inline'; }));
      if (first.type === 'heading_open' && first.tag === 'h1') {
        // The page header already contains the edition title.
      } else if (first.type === 'heading_open' && first.tag === 'h2') {
        const section = { id: 'section-' + sections.length, title: text, blocks: [], highlight: /today[’']s highlights|bio\s*[×x]\s*ai highlights/i.test(text), wikipedia: /\bWikipedia\b|维基百科/i.test(text) };
        sections.push(section);
        current = section.blocks;
      } else if (first.type === 'paragraph_open' && /^📡 /.test(text.trim())) {
        coverage.push(text.trim().slice(3));
      } else if (first.type === 'paragraph_open' && (/^🗑️?/.test(text.trim()) ||
          (current === intro && /^☀️?\s*\*{0,2}Morning digest/.test(text.trim())))) {
        notes.push(block);
      } else {
        if (first.type === 'paragraph_open' && /^⚠️?/.test(text.trim())) first.attrSet('class', 'source-warning');
        current.push(block);
      }
      index = end;
    }
    connectHighlights(sections);
    const renderBlocks = function (blocks) { return blocks.map(function (block) { return renderer.renderer.render(block, renderer.options, {}); }).join(''); };
    const renderSection = function (section) {
      const count = new Set(section.blocks.flat().filter(token => token.type === 'list_item_open')
        .map(token => token.attrGet('data-read-key')).filter(Boolean)).size;
      const classes = (section.highlight ? 'highlights' : 'source-section') + (section.wikipedia ? ' wikipedia-section' : '') + ' prose';
      const entryLabel = /\bGitHub\b/i.test(section.title) ? ' grouped entries' : ' entries';
      const badge = section.highlight ? '' : '<span class="section-count" aria-label="' + count + entryLabel + '">' + count + '</span>';
      const attributed = section.blocks.some(function (block) { return block.some(function (token) { return token.type === 'list_item_open' && token.attrGet('data-source-id'); }); });
      return '<section class="' + classes + '" data-title="' + escapeHtml(section.title) + '" data-count="' + count + '"' + (attributed ? ' data-attributed="true"' : '') + ' aria-labelledby="' + section.id + '" data-line="' + lineOf(section) + '"><h2 id="' + section.id + '">' + escapeHtml(headingText(section.title)) + badge + '</h2>' + renderBlocks(section.blocks) + '</section>';
    };
    const failures = coverage.length ? intro.filter(block => block[0].attrGet('class') === 'source-warning') : [];
    const feedStatus = coverage.length ? '<details class="feed-status"><summary>' +
      (failures.length ? '<strong>Partial coverage</strong> · ' : '') + escapeHtml(coverage[0]) +
      '</summary>' + renderBlocks(failures) + coverage.slice(1).map(line => '<p>' + escapeHtml(line) + '</p>').join('') + '</details>' : '';
    const introduction = renderBlocks(intro.filter(block => !failures.includes(block))) + feedStatus;
    return (introduction.trim() ? '<div class="edition-intro prose">' + introduction + '</div>' : '') +
      sections.filter(function (section) { return !section.wikipedia; }).map(renderSection).join('') +
      (notes.length ? '<details class="selection-notes prose"><summary>Selection notes</summary>' +
        '<p>Each paper counts once, including when highlighted. A grouped GitHub row counts once. The source totals below count individual items before grouping.</p>' +
        renderBlocks(notes) + '</details>' : '') +
      sections.filter(function (section) { return section.wikipedia; }).map(renderSection).join('');
  }

  if (typeof module === 'object' && module.exports) module.exports = { createMarkdownRenderer, renderEdition, escapeHtml, isSafeUrl, isValidDate, normalizeReadUrl, readKeyForItem, migrateReadMarks, loadReadMarks, orderLinksByPage, matchingEntries, markEditionRead };
  if (!root.document) return;

  const document = root.document;
  const byId = function (id) { return document.getElementById(id); };
  const siteRoot = new URL('.', root.location.href);
  const state = {
    dates: [], selected: '', source: 'all', sections: [], sources: [], controller: null,
    request: 0, renderer: null, rendererPromise: null, editions: new Map(),
    entries: new Map(), readMarks: {}, beforeMarkAll: null, unreadOnly: false,
  };
  const dateFormat = new Intl.DateTimeFormat('en', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
  const shortDateFormat = new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', timeZone: 'UTC' });

  function formatDate(date, short) { return (short ? shortDateFormat : dateFormat).format(new Date(date + 'T12:00:00Z')); }
  function normalized(value) { return value.toLocaleLowerCase().replace(/\s+/g, ' ').trim(); }
  function searchableText(element) {
    if (element.dataset && element.dataset.searchText !== undefined) return element.dataset.searchText;
    const images = Array.from(element.querySelectorAll('img')).map(function (image) { return image.alt; }).join(' ');
    return normalized(element.textContent + ' ' + images);
  }
  function rowSources(row) {
    const sources = new Map();
    row.querySelectorAll('a[data-source-credit]').forEach(function (link) {
      sources.set(link.dataset.sourceCredit, { id: 'source:' + link.dataset.sourceCredit, title: link.textContent });
    });
    return Array.from(sources.values());
  }
  function editionUrl(date) { const url = new URL(siteRoot); url.searchParams.set('date', date); return url; }
  function showStatus(message, error) {
    const status = byId('status');
    status.textContent = message;
    status.hidden = !message;
    status.classList.toggle('is-error', Boolean(error));
  }

  function readStorage() {
    try { return root.localStorage; } catch (_) { return null; }
  }

  function pruneReadMarks(marks) {
    const now = Date.now();
    const kept = Object.keys(marks || {}).filter(function (key) {
      return typeof marks[key] === 'number' && Number.isFinite(marks[key]) && now - marks[key] <= READ_TTL_MS;
    }).map(function (key) { return [key, marks[key]]; });
    kept.sort(function (left, right) { return right[1] - left[1]; });
    const pruned = {};
    kept.slice(0, READ_LIMIT).forEach(function (entry) { pruned[entry[0]] = entry[1]; });
    return pruned;
  }

  function loadReadMarks(storage = readStorage()) {
    if (!storage) return {};
    try {
      const parsed = JSON.parse(storage.getItem(READ_STORAGE_KEY) || '{}');
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      const migrated = pruneReadMarks(migrateReadMarks(parsed));
      if (JSON.stringify(migrated) !== JSON.stringify(parsed)) {
        try { storage.setItem(READ_STORAGE_KEY, JSON.stringify(migrated)); } catch (_) { /* Read marks still migrate for this visit when storage is read-only. */ }
      }
      return migrated;
    } catch (_) { return {}; }
  }

  function saveReadMarks() {
    state.readMarks = pruneReadMarks(state.readMarks);
    const storage = readStorage();
    if (!storage) return;
    try { storage.setItem(READ_STORAGE_KEY, JSON.stringify(state.readMarks)); } catch (_) { /* The marks still work for this visit. */ }
  }

  function isRead(key) {
    return Boolean(key) && Object.prototype.hasOwnProperty.call(state.readMarks, key);
  }

  function markEditionRead(keys, marks) {
    const updated = { ...marks };
    const now = Date.now();
    for (const key of keys) if (!Object.hasOwn(marks, key)) updated[key] = now;
    return updated;
  }

  function applyReadState(row) {
    const read = isRead(row.dataset.readKey);
    row.classList.toggle('is-read', read);
    const button = Array.from(row.children).find(function (child) {
      return child.classList && child.classList.contains('read-toggle');
    });
    if (!button) return;
    button.setAttribute('aria-pressed', read ? 'true' : 'false');
    button.title = read ? 'Mark as unread' : 'Mark as read';
    button.setAttribute('aria-label', button.title + ': ' + row.dataset.searchText.slice(0, 80));
  }

  function updateReadControls() {
    const unread = Array.from(state.entries.keys()).filter(key => !isRead(key)).length;
    const filter = byId('unread-filter');
    if (filter) {
      const count = filter.querySelector('.read-count');
      if (count) count.textContent = String(unread);
      filter.setAttribute('aria-label', 'Unread only (' + unread + ')');
      filter.setAttribute('aria-pressed', state.unreadOnly ? 'true' : 'false');
      filter.disabled = state.entries.size === 0;
    }
    const markAll = byId('mark-all-read');
    if (markAll) {
      markAll.disabled = unread === 0;
      markAll.textContent = 'Mark entire edition read' + (unread ? ' (' + unread + ')' : '');
    }
    byId('undo-read').hidden = !state.beforeMarkAll;
  }

  function decorateReadableItem(row) {
    row.dataset.searchText = searchableText(row);
    row.classList.add('readable-item');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'read-toggle';
    button.innerHTML = '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="3"/><path d="m8 12 3 3 5-6"/></svg>';
    button.addEventListener('click', function (event) {
      event.preventDefault();
      event.stopPropagation();
      setRead(row.dataset.readKey, !isRead(row.dataset.readKey));
    });
    row.append(button);
    applyReadState(row);
  }

  function setRead(key, read) {
    if (!key) return;
    // An explicit choice after the bulk action must survive Undo.
    const now = Date.now();
    for (const marks of [state.readMarks, state.beforeMarkAll]) {
      if (!marks) continue;
      if (read) marks[key] = now;
      else delete marks[key];
    }
    saveReadMarks();
    state.entries.get(key).forEach(row => applyReadState(row.element));
    updateReadControls();
    applyFilters();
  }

  function markReadFromLink(event) {
    const target = event.target;
    if (!target || !target.closest) return;
    const link = target.closest('a[href]');
    if (!link || link.hasAttribute('data-source-credit')) return;
    const row = link.closest('.readable-item');
    if (!row || !/^https?:\/\//i.test(link.getAttribute('href') || '')) return;
    setRead(row.dataset.readKey, true);
  }

  function initializeTheme() {
    byId('appearance').hidden = false;
    let theme = 'system';
    try { theme = root.localStorage.getItem('digest-theme') || theme; } catch (_) { /* Storage may be unavailable in private browsing. */ }
    if (!['system', 'light', 'dark'].includes(theme)) theme = 'system';
    function apply(value) {
      document.documentElement.dataset.theme = value;
      byId('theme').value = value;
    }
    apply(theme);
    byId('theme').addEventListener('change', function (event) {
      apply(event.target.value);
      try { root.localStorage.setItem('digest-theme', event.target.value); } catch (_) { /* The choice still works for this visit. */ }
    });
  }

  function renderArchive() {
    const list = byId('edition-list');
    const restoreArchiveFocus = list.contains(document.activeElement);
    let selectedLink = null;
    list.replaceChildren();
    if (!state.dates.length) {
      const item = document.createElement('li');
      item.className = 'muted';
      item.textContent = 'No recent editions listed.';
      list.append(item);
      return;
    }
    state.dates.forEach(function (date, index) {
      const item = document.createElement('li');
      const link = document.createElement('a');
      link.href = editionUrl(date).href;
      link.dataset.date = date;
      const label = document.createElement('span');
      label.textContent = formatDate(date, true);
      const detail = document.createElement('span');
      detail.className = 'edition-detail';
      detail.textContent = index === 0 ? 'Latest' : date.slice(0, 4);
      link.append(label, detail);
      if (date === state.selected) {
        link.setAttribute('aria-current', 'page');
        selectedLink = link;
      }
      link.addEventListener('click', function (event) {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        navigate(date);
      });
      item.append(link);
      list.append(item);
    });
    if (restoreArchiveFocus && selectedLink) selectedLink.focus({ preventScroll: true });
  }

  function hydrateEdition() {
    state.source = 'all';
    state.unreadOnly = false;
    state.beforeMarkAll = null;
    state.entries.clear();
    byId('search').value = '';
    state.sections = Array.from(byId('digest').querySelectorAll('.source-section, .highlights')).map(function (element) {
      return { id: element.querySelector('h2').id, title: element.dataset.title, element, highlight: element.classList.contains('highlights') };
    });
    const sources = new Map();
    for (const section of state.sections) {
      const headings = [];
      for (const block of section.element.children) {
        if (block.matches('h2, h3, h4, h5, h6')) {
          // Index the original heading without the changing count badge.
          const level = Number(block.tagName.slice(1));
          headings.length = level;
          headings[level] = normalized(level === 2 ? section.title : block.textContent);
          continue;
        }
        if (!block.matches('ul, ol')) continue;
        for (const row of block.children) {
          const key = row.dataset.readKey;
          if (!key) continue;
          decorateReadableItem(row);
          const credits = section.highlight ? [] : rowSources(row);
          if (!section.highlight && !credits.length) credits.push({ id: section.id, title: section.title });
          for (const source of credits) {
            if (!sources.has(source.id)) sources.set(source.id, { ...source, keys: new Set() });
            sources.get(source.id).keys.add(key);
          }
          const text = headings.concat(row.dataset.searchText).join('\n');
          if (!state.entries.has(key)) state.entries.set(key, []);
          state.entries.get(key).push({ element: row, highlight: section.highlight, text, sources: credits });
        }
      }
    }
    state.sources = Array.from(sources.values());
    const status = byId('edition-status');
    if (status) {
      const entries = state.entries.size;
      status.textContent = entries + (entries === 1 ? ' entry' : ' entries') + ' · ' +
        state.sections.length + (state.sections.length === 1 ? ' section' : ' sections');
      status.hidden = false;
    }
    updateReadControls();
    renderFilters();
    applyFilters();
  }

  function ensureRenderer() {
    if (state.renderer) return Promise.resolve(state.renderer);
    if (!state.rendererPromise) {
      state.rendererPromise = new Promise(function (resolve, reject) {
        const script = document.createElement('script');
        script.src = new URL('assets/markdown-it.min.js', siteRoot).href;
        script.onload = function () {
          try { state.renderer = createMarkdownRenderer(); resolve(state.renderer); }
          catch (error) { state.rendererPromise = null; reject(error); }
        };
        script.onerror = function () { script.remove(); state.rendererPromise = null; reject(new Error('The archive reader could not be loaded. Please try again.')); };
        document.head.append(script);
      });
    }
    return state.rendererPromise;
  }

  function renderFilters() {
    const filters = byId('source-filters');
    filters.replaceChildren();
    filters.add(new Option('All sources', 'all'));
    state.sources.forEach(function (source) {
      filters.add(new Option(headingText(source.title) + ' (' + source.keys.size + ')', source.id));
    });
    byId('reading-controls').hidden = false;
  }

  function renderContents() {
    const visible = state.sections.filter(section => !section.element.hidden);
    const links = LINES.map(([line, label, pattern, fallback]) => [
      label,
      pattern ? visible.find(section => pattern.test(section.title))?.id || fallback : visible.find(section => section.highlight)?.id,
      line,
    ]).filter(([, id]) => Boolean(id));
    const pageOrder = Array.from(document.querySelectorAll('[id]'), element => element.id);
    const nav = byId('contents');
    nav.replaceChildren();
    for (const [label, id, line] of orderLinksByPage(links, pageOrder)) {
      if (!id) continue;
      const link = document.createElement('a');
      link.href = '#' + id;
      link.textContent = label;
      link.dataset.line = line;
      link.addEventListener('click', function () {
        const target = byId(id);
        if (target.matches('details')) target.open = true;
      });
      nav.append(link);
    }
    nav.hidden = false;
    markCurrentSection();
  }

  function markCurrentSection() {
    const nav = byId('contents');
    if (nav.hidden) return;
    let current = null;
    let nearest = -Infinity;
    const line = nav.parentElement.getBoundingClientRect().bottom + 65;
    const atEnd = root.scrollY + root.innerHeight >= document.documentElement.scrollHeight - 1;
    for (const link of nav.children) {
      const target = byId(link.hash.slice(1));
      if (target.matches('details:not([open])')) continue;
      const top = target.getBoundingClientRect().top;
      // On quiet days the library and boards follow Wikipedia. Near the end
      // of the page their headings cannot scroll up to the sticky index.
      if (atEnd && link.hash === root.location.hash && top >= 0 && top < root.innerHeight) {
        current = link;
        break;
      }
      if (!current) current = link;
      if (top <= line && top > nearest) {
        current = link;
        nearest = top;
      }
    }
    for (const link of nav.children) {
      if (link === current && !link.hasAttribute('aria-current')) link.setAttribute('aria-current', 'location');
      if (link !== current) link.removeAttribute('aria-current');
    }
  }

  function matchingEntries(entries, query, source, readMarks) {
    const matches = new Map();
    for (const [key, rows] of entries) {
      if (readMarks && Object.hasOwn(readMarks, key)) continue;
      if (query && !rows.some(row => row.text.includes(query))) continue;
      const eligible = source === 'all' ? rows : rows.filter(row => row.sources.some(credit => credit.id === source));
      // A pointer may carry the matching phrase. Prefer its full destination,
      // but keep standalone highlights from older editions searchable.
      const result = eligible.find(row => !row.highlight && row.text.includes(query)) ||
        eligible.find(row => !row.highlight) || eligible[0];
      if (result) matches.set(key, result);
    }
    return matches;
  }

  function filterSection(section, matches) {
    const children = Array.from(section.element.children);
    const visible = new Set();
    for (const block of children) {
      if (block.matches('h1, h2, h3, h4, h5, h6')) continue;
      if (!block.matches('ul, ol')) {
        block.hidden = Boolean(matches);
        continue;
      }
      let any = false;
      for (const row of block.children) {
        const key = row.dataset.readKey;
        row.hidden = Boolean(matches) && matches.get(key)?.element !== row;
        if (!row.hidden) {
          any = true;
          if (key) visible.add(key);
        }
      }
      block.hidden = !any;
    }
    children.forEach(function (element, index) {
      if (!element.matches('h3, h4, h5, h6')) return;
      const level = Number(element.tagName.slice(1));
      let hasContent = false;
      for (let next = index + 1; next < children.length; next += 1) {
        const sibling = children[next];
        if (/^H[1-6]$/.test(sibling.tagName) && Number(sibling.tagName.slice(1)) <= level) break;
        if (!/^H[1-6]$/.test(sibling.tagName) && !sibling.hidden) hasContent = true;
      }
      element.hidden = !hasContent;
    });
    section.element.hidden = Boolean(matches) && !visible.size;
    const badge = section.element.querySelector('.section-count');
    if (badge) {
      badge.textContent = String(visible.size);
      const grouped = /\bGitHub\b/i.test(section.title) ? ' grouped' : '';
      badge.setAttribute('aria-label', visible.size + grouped + (visible.size === 1 ? ' entry' : ' entries'));
    }
  }

  function applyFilters() {
    const query = normalized(byId('search').value);
    const filtering = Boolean(query) || state.source !== 'all' || state.unreadOnly;
    const matches = filtering ? matchingEntries(state.entries, query, state.source, state.unreadOnly ? state.readMarks : null) : null;
    byId('digest').classList.toggle('is-filtering', filtering);
    for (const section of state.sections) filterSection(section, matches);
    const notes = byId('digest').querySelector('.selection-notes');
    if (notes) notes.hidden = filtering;
    byId('filters').classList.toggle('active', state.source !== 'all');
    byId('clear-source').hidden = state.source === 'all';
    const summary = byId('filter-summary');
    if (matches) {
      const source = state.sources.find(source => source.id === state.source);
      const count = new Set(Array.from(matches.values()).flatMap(row => row.sources.map(credit => credit.id))).size;
      const label = source ? headingText(source.title) : count + (count === 1 ? ' source' : ' sources');
      summary.textContent = matches.size + ' matching ' + (matches.size === 1 ? 'entry' : 'entries') + ' · ' + label;
    } else {
      summary.textContent = '';
    }
    const noResults = byId('no-results');
    noResults.textContent = state.unreadOnly
      ? 'No unread entries match this view. Turn off Unread to include read entries.'
      : 'No matching entries in this edition. Try another search or source.';
    noResults.hidden = !matches || matches.size > 0;
    renderContents();
  }

  function changeSource(source) {
    state.source = source;
    byId('source-filters').value = source;
    byId('filters').open = false;
    byId('filters').querySelector('summary').focus({ preventScroll: true });
    showFilterResults();
  }

  function showFilterResults() {
    applyFilters();
    const first = state.sections.find(section => !section.element.hidden);
    const target = first ? byId(first.id) : byId('no-results');
    const bar = byId('contents').parentElement;
    root.scrollBy(0, target.getBoundingClientRect().top - bar.offsetHeight - 16);
  }

  function updateEditionHeading(date) {
    state.selected = date;
    byId('edition-date').value = date;
    byId('edition-label').textContent = formatDate(date);
    document.title = 'Morning Digest · ' + date + ' — Bio × AI';
    renderArchive();
  }

  function completeEdition(date) {
    hydrateEdition();
    const original = byId('markdown-link');
    original.href = 'https://github.com/JoJoTsui/morning-digest/blob/main/editions/' + date + '.md';
    original.target = '_blank';
    original.rel = 'noopener noreferrer';
    original.hidden = false;
    showStatus('');
  }

  async function loadEdition(date) {
    if (!isValidDate(date)) { showStatus('Choose a valid edition date in YYYY-MM-DD format.', true); return; }
    if (state.controller) state.controller.abort();
    const controller = new AbortController();
    state.controller = controller;
    const request = ++state.request;
    updateEditionHeading(date);
    byId('digest').replaceChildren();
    byId('contents').hidden = true;
    byId('reading-controls').hidden = true;
    byId('filter-summary').textContent = '';
    byId('clear-source').hidden = true;
    byId('edition-status').hidden = true;
    byId('no-results').hidden = true;
    byId('markdown-link').hidden = true;
    byId('digest').setAttribute('aria-busy', 'true');
    showStatus('Loading ' + formatDate(date) + '…');
    try {
      let html = state.editions.get(date);
      if (html === undefined) {
        const result = await Promise.all([
          root.fetch(new URL('editions/' + date + '.md', siteRoot), { signal: controller.signal }),
          ensureRenderer()
        ]);
        const response = result[0];
        if (!response.ok) throw new Error(response.status === 404 ? 'There is no published edition for this date. Try a recent edition or the full archive.' : 'This edition could not be loaded. Please try again.');
        const markdown = await response.text();
        if (request !== state.request) return;
        if (!markdown.trim()) { showStatus('This edition is empty. Choose another date.'); return; }
        html = renderEdition(markdown, result[1]);
        state.editions.set(date, html);
      }
      if (request !== state.request) return;
      byId('digest').innerHTML = html;
      completeEdition(date);
    } catch (error) {
      if (request !== state.request || error.name === 'AbortError') return;
      showStatus(error.message || 'This edition could not be loaded. Please try again.', true);
    } finally {
      if (request === state.request) byId('digest').setAttribute('aria-busy', 'false');
    }
  }

  function navigate(date) {
    if (!isValidDate(date)) { showStatus('Choose a valid edition date.', true); return; }
    byId('archive').open = false;
    byId('main').focus({ preventScroll: true });
    root.scrollTo(0, 0);
    root.history.pushState({ date: date }, '', editionUrl(date));
    loadEdition(date);
  }

  function requestedDate() { return new URL(root.location.href).searchParams.get('date'); }

  async function start() {
    state.readMarks = loadReadMarks();
    initializeTheme();
    for (const panel of [byId('archive'), byId('filters')]) {
      document.addEventListener('click', function (event) {
        if (!panel.contains(event.target)) panel.open = false;
      });
      panel.addEventListener('keydown', function (event) {
        if (event.key === 'Escape') {
          panel.open = false;
          panel.querySelector('summary').focus();
        }
      });
    }
    byId('source-filters').addEventListener('change', function (event) {
      changeSource(event.target.value);
    });
    byId('clear-source').addEventListener('click', () => changeSource('all'));
    byId('reset').addEventListener('click', function () {
      byId('search').value = '';
      state.unreadOnly = false;
      updateReadControls();
      changeSource('all');
      byId('search').focus({ preventScroll: true });
    });
    byId('date-form').hidden = false;
    byId('date-form').addEventListener('submit', function (event) { event.preventDefault(); navigate(byId('edition-date').value); });
    byId('unread-filter').addEventListener('click', function () {
      state.unreadOnly = !state.unreadOnly;
      updateReadControls();
      showFilterResults();
    });
    function updateEditionMarks() {
      saveReadMarks();
      byId('digest').querySelectorAll('.readable-item').forEach(applyReadState);
      updateReadControls();
      applyFilters();
    }
    byId('mark-all-read').addEventListener('click', function () {
      state.beforeMarkAll = state.readMarks;
      state.readMarks = markEditionRead(state.entries.keys(), state.readMarks);
      updateEditionMarks();
      byId('undo-read').focus({ preventScroll: true });
    });
    byId('undo-read').addEventListener('click', function () {
      state.readMarks = state.beforeMarkAll;
      state.beforeMarkAll = null;
      updateEditionMarks();
      const markAll = byId('mark-all-read');
      (markAll.disabled ? byId('reset') : markAll).focus({ preventScroll: true });
    });
    byId('digest').addEventListener('click', markReadFromLink);
    byId('digest').addEventListener('auxclick', function (event) {
      if (event.button === 1) markReadFromLink(event);
    });
    byId('search').addEventListener('input', showFilterResults);
    root.addEventListener('scroll', markCurrentSection, { passive: true });
    root.addEventListener('hashchange', markCurrentSection);
    byId('courses').addEventListener('toggle', markCurrentSection);
    byId('boards').addEventListener('toggle', markCurrentSection);
    document.addEventListener('keydown', function (event) {
      const target = event.target;
      if (event.key === '/' && !event.metaKey && !event.ctrlKey && !event.altKey && !byId('reading-controls').hidden && !target.matches('input, textarea, select') && !target.isContentEditable) {
        event.preventDefault();
        byId('search').focus();
      }
    });
    root.addEventListener('popstate', function () {
      const date = requestedDate() || state.dates[0];
      if (date && date !== state.selected) loadEdition(date);
    });
    const requested = requestedDate();
    if (requested !== null && !isValidDate(requested)) { showStatus('This edition link has an invalid date. Choose a date or open a recent edition.', true); return; }
    let initial;
    try { initial = JSON.parse(byId('edition-data').textContent); } catch (_) { /* Unbuilt local templates can still use the archive. */ }
    if (initial && isValidDate(initial.date) && Array.isArray(initial.dates) && initial.dates.every(isValidDate)) {
      state.dates = initial.dates;
      state.editions.set(initial.date, byId('digest').innerHTML);
      updateEditionHeading(initial.date);
      completeEdition(initial.date);
      if (requested && requested !== initial.date) await loadEdition(requested);
      return;
    }
    // Only an unbuilt local template needs the feed to discover its latest date.
    let feedError = false;
    try {
      const response = await root.fetch(new URL('feed.xml', siteRoot));
      if (!response.ok) throw new Error('Feed unavailable');
      const xml = new DOMParser().parseFromString(await response.text(), 'application/xml');
      if (xml.querySelector('parsererror')) throw new Error('Invalid feed');
      state.dates = Array.from(new Set(Array.from(xml.querySelectorAll('item > guid')).map(function (guid) { return guid.textContent.trim(); }).filter(isValidDate))).sort().reverse().slice(0, 30);
    } catch (_) { feedError = true; }
    renderArchive();
    const date = requested || state.dates[0];
    if (!date) { showStatus(feedError ? 'Recent editions could not be loaded. Enter an edition date above, or browse the full archive.' : 'No editions have been published yet. Check back after the next digest.'); return; }
    await loadEdition(date);
  }

  start();
})(typeof globalThis !== 'undefined' ? globalThis : this);
