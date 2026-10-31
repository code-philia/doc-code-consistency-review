import { unified, remarkParse, remarkGfm, remarkMath, remarkRehype, rehypeKatex, rehypeStringify } from '../thirdParty/bundle.js';
import { createOffsetIndex, NORMALIZATION_VERSION, OFFSET_ENCODING } from './source-contract.js';
import { textUnits, inlineCodeUnits, blockCodeUnits } from './source-map.js';

const parser = unified().use(remarkParse).use(remarkGfm).use(remarkMath);
const documents = new Map();
function documentFor(source) {
    if (documents.has(source)) return documents.get(source);
    const document = { tree: parser.parse(source), index: createOffsetIndex(source), html:new Map(), pages:new Map() };
    documents.set(source, document);
    if (documents.size > 6) documents.delete(documents.keys().next().value);
    return document;
}

/** Pages contain complete top-level AST nodes; oversized nodes occupy one page. */
export function getMarkdownPages(source, target = 12000) {
    const document=documentFor(source);
    if(document.pages.has(target))return document.pages.get(target);
    const {tree,index}=document;
    const pages = [];
    let start = 0;
    const nodes=tree.children.filter(node=>node.type!=='definition');
    for (let i=0;i<nodes.length;i++) {
        const node=nodes[i], point=index.toCodePoint(node.position.start.offset), end=index.toCodePoint(node.position.end.offset);
        if(end-start>target && point>start){pages.push({start,end:point});start=point;}
        if(end-point>=target){
            const next=i+1<nodes.length?index.toCodePoint(nodes[i+1].position.start.offset):index.length;
            pages.push({start,end:next});start=next;
        }
    }
    if(start<index.length || !pages.length)pages.push({start,end:index.length});
    document.pages.set(target,pages);
    return pages;
}

export function renderMappedMarkdown(source, options = {}) {
    const full = options.fullSource ?? source;
    const documentRecord=documentFor(full);
    const {index,tree}=documentRecord;
    const base = options.fullSource != null ? 0 : options.offsetBase || 0;
    const attrs = node => node.position ? {
        'parse-start': base + index.toCodePoint(node.position.start.offset),
        'parse-end': base + index.toCodePoint(node.position.end.offset),
    } : {};
    const raw = node => full.slice(node.position.start.offset, node.position.end.offset);
    const element = (tagName, properties = {}, children = []) => ({ type: 'element', tagName, properties, children });
    const leaf = (node, value, units) => element('span', {
        ...attrs(node), className: ['parse-text-wrapper'],
        'data-source-map': JSON.stringify(units.map(([a, b, c, d]) => [a, b, c + base, d + base])),
    }, [{ type: 'text', value }]);
    const container = tag => (state, node) => element(typeof tag === 'function' ? tag(node) : tag, attrs(node), state.all(node));
    const math = display => (state, node) => element(display ? 'div' : 'span', {
        ...attrs(node), 'data-source-atom': 'math', tabindex:0, role:'button', 'aria-label':'选中公式源码', title:'Alt + 单击或按 Enter 选中整条公式', className: ['source-atom', ...(display ? ['source-math-display'] : [])],
    }, [element('code', { className: ['language-math', display ? 'math-display' : 'math-inline'] }, [{ type: 'text', value: node.value }])]);
    const image = (state, node) => element('span', { ...attrs(node), 'data-source-atom': 'image', tabindex:0, role:'button', 'aria-label':'选中图片源码', title:'Alt + 单击或按 Enter 选中图片源码', className: ['source-atom'] }, [
        element('img', { src: options.assetBase && node.url && !/^(?:[a-z][a-z\d+.-]*:|\/|#)/i.test(node.url) ? options.assetBase + encodeURIComponent(node.url) : node.url, alt: node.alt || '', title: node.title || undefined }),
    ]);
    const processor = unified().use(remarkRehype, {
        handlers: {
            paragraph: container('p'), heading: container(node => 'h' + node.depth),
            text: (state, node) => leaf(node, node.value, textUnits(raw(node), node.value, node.position.start.offset, index)),
            break: (state, node) => element('span', { ...attrs(node), 'data-source-atom': 'break', className: ['source-atom'] }, [element('br')]),
            inlineCode: (state, node) => element('code', attrs(node), [leaf(node, node.value, inlineCodeUnits(raw(node), node.value, node.position.start.offset, index))]),
            code: (state, node) => element('pre', attrs(node), [element('code', {
                ...attrs(node), className: node.lang ? ['language-' + node.lang.split(/\s/)[0]] : [],
            }, [leaf(node, node.value ? node.value + '\n' : '', blockCodeUnits(raw(node), node.value, node.position.start.offset, index))])]),
            inlineMath: math(false), math: math(true), image,
            imageReference: (state, node) => {
                const definition = state.definitionById.get(node.identifier.toUpperCase());
                return definition ? image(state, { ...node, url: definition.url, title: definition.title }) : state.all(node);
            },
        },
    }).use(rehypeKatex, { throwOnError: false }).use(rehypeStringify);
    const pageStart = options.pageStart ?? 0, pageEnd = options.pageEnd ?? index.length;
    const cacheKey=JSON.stringify([base,pageStart,pageEnd,options.assetBase || '']);
    let html=documentRecord.html.get(cacheKey);
    if(html===undefined) {
        const visibleTree={...tree,children:tree.children.filter(node=>node.type==='definition' ||
            (index.toCodePoint(node.position.end.offset)>pageStart && index.toCodePoint(node.position.start.offset)<pageEnd))};
        // html=processor.stringify(processor.runSync(structuredClone(visibleTree)));
		html=processor.stringify(processor.runSync(JSON.parse(JSON.stringify(visibleTree))));
        documentRecord.html.set(cacheKey,html);
        if(documentRecord.html.size>6)documentRecord.html.delete(documentRecord.html.keys().next().value);
    }
    const wrapper = document.createElement('div'); wrapper.className = 'source-mapped-content';
    wrapper.dataset.sourceRendering = 'mapped-v2';
    wrapper.dataset.sourceContract = JSON.stringify(options.context || { protocolVersion: 2, offsetEncoding: OFFSET_ENCODING, normalizationVersion: NORMALIZATION_VERSION });
    wrapper.dataset.sourcePageStart = String(options.pageStart ?? base);
    wrapper.innerHTML = html;
    return wrapper.outerHTML;
}
