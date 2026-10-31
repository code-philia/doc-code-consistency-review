import { createOffsetIndex } from './source-contract.js';
import { literalUnits } from './source-map.js';

export function renderMappedCode(source, { offsetBase = 0, context = {} } = {}) {
    const index = createOffsetIndex(source);
    const wrapper = document.createElement('div'); wrapper.className = 'source-mapped-content';
    wrapper.dataset.sourceRendering = 'mapped-v2'; wrapper.dataset.sourceContract = JSON.stringify(context);
    wrapper.dataset.sourcePageStart = String(offsetBase);
    wrapper.dataset.sourceKind = 'code';
    let offset = 0;
    for (const line of source.match(/[^\n]*\n|[^\n]+$/g) || []) {
        const code = document.createElement('code'); code.className = 'annotation-skip source-code-line';
        code.dataset.sourceStart = String(offsetBase + index.toCodePoint(offset));
        code.dataset.sourceEnd = String(offsetBase + index.toCodePoint(offset + line.length));
        const span = document.createElement('span'); span.className = 'parse-wrapper-span';
        span.setAttribute('parse-start', String(offsetBase + index.toCodePoint(offset)));
        span.setAttribute('parse-end', String(offsetBase + index.toCodePoint(offset + line.length)));
        span.dataset.sourceMap = JSON.stringify(literalUnits(line, offset, index).map(([a, b, c, d]) => [a, b, c + offsetBase, d + offsetBase]));
        span.textContent = line; code.append(span); wrapper.append(code); offset += line.length;
    }
    return wrapper.outerHTML;
}
