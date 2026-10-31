import { renderMappedMarkdown } from './rendering/markdown-renderer.js';
import { renderMappedCode } from './rendering/code-renderer.js';
import { sourceRangeForDOM } from './rendering/source-map.js';
import { normalizeSource, offsetsToLineRange } from './rendering/source-contract.js';
import { controllerFor } from './rendering/highlight-controller.js';

// All callers, including previews and annotation, use the same parser and maps.
export function renderMarkdownSync(content, options = {}) { return renderMappedMarkdown(String(content ?? ''), options); }
export async function renderMarkdown(content, options = {}) { return renderMarkdownSync(content,options); }
export function formatCodeWithLineNumbers(content, options = {}) { return renderMappedCode(String(content ?? ''),options); }
export function regularizeFileContent(content,type) { return normalizeSource(content,type); }
export function getSourceDocumentRange(root,range) { return sourceRangeForDOM(root,range); }
export function convertOffsetToLineNumbers(content,start,end) { return offsetsToLineRange(content,start,end); }
export function splitLines(text, emptyLastLine=false) {
    const lines=String(text).match(/[^\n]*\n|[^\n]+$/g)||[];
    if (emptyLastLine && text.endsWith('\n')) lines.push('');
    return lines;
}
export function normalizePath(path) { return String(path || '').replace(/\\/g,'/').replace(/\/{2,}/g,'/'); }
export function scrollToRange(start,end,type='doc') { const c=controllerFor(type); c?.setFocus([{start,end}]); c?.scroll(start,end); }
export function removeTemporaryHighlights(type) { for(const t of type?[type]:['doc','code']) controllerFor(t)?.setFocus([]); }
export function highlightRange(start,end,type='doc',annotationId=null) {
    const c=controllerFor(type); if(!c)return [];
    c.setRecords([...c.records,{start,end,id:annotationId||`annotation-${start}-${end}`,kind:'alignment',alignmentId:annotationId}]);
    return c.elements(start,end);
}
export function renderDecompositionBlock(start,end,type='doc',isAligned=false) {
    const c=controllerFor(type);if(!c)return;
    c.setRecords([...c.records,{start,end,id:`block-${start}-${end}`,kind:'block'},...(isAligned?[{start,end,id:`aligned-${start}-${end}`,kind:'alignment'}]:[])]);
}
export function clearDecompositionHighlights(type) { for(const t of type?[type]:['doc','code']) {const c=controllerFor(t);if(c)c.setRecords(c.records.filter(r=>r.kind!=='block'));} }
export function removeAllHighlights(type='doc') {const c=controllerFor(type);c?.setRecords([]);c?.setFocus([]);}
export function removeAnnotationHighlights(id,type='doc') {const c=controllerFor(type);if(c)c.setRecords(c.records.filter(r=>r.id!==id));}
export function updateHighlightPositions(type='doc') {controllerFor(type)?.schedule();}
export function updateDecompositionPositions(type) {for(const t of type?[type]:['doc','code'])controllerFor(t)?.schedule();}
export function ensureEditorPositioning() {for(const t of ['doc','code'])controllerFor(t)?.schedule();}

export function generateUUIDLike() {
    const timestamp = Date.now().toString(36);
    const randomStr = () => Math.random().toString(36).slice(2, 10);
    const y = (Math.random() * 16 | 0).toString(16);
    return `${randomStr()}-${timestamp.slice(-4)}-${'4' + randomStr().slice(1)}-${(y & 0x3 | 0x8).toString(16) + randomStr().slice(1)}-${randomStr()}`;
}

/**
 * 从markdown文本中提取纯文本，去除markdown元素
 * @param {string} markdownText - 包含markdown格式的文本
 * @param {number} maxLength - 最大长度，默认20个字符
 * @returns {string} 提取的纯文本
 */
export function extractPlainTextFromMarkdown(markdownText, maxLength = 20) {
    if (!markdownText || typeof markdownText !== 'string') {
        return '';
    }

    let plainText = markdownText
        // 去除代码块
        .replace(/```[\s\S]*?```/g, '')
        .replace(/`[^`]*`/g, '')
        // 去除链接，保留链接文本
        .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
        // 去除图片
        .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
        // 去除标题标记
        .replace(/^#{1,6}\s+/gm, '')
        // 去除粗体和斜体标记
        .replace(/\*\*([^*]*)\*\*/g, '$1')
        .replace(/\*([^*]*)\*/g, '$1')
        .replace(/__([^_]*)__/g, '$1')
        .replace(/_([^_]*)_/g, '$1')
        // 去除删除线
        .replace(/~~([^~]*)~~/g, '$1')
        // 去除列表标记
        .replace(/^[\s]*[-*+]\s+/gm, '')
        .replace(/^[\s]*\d+\.\s+/gm, '')
        // 去除引用标记
        .replace(/^>\s+/gm, '')
        // 去除水平线
        .replace(/^[-*_]{3,}$/gm, '')
        // 去除多余的空白字符
        .replace(/\s+/g, ' ')
        .trim();

    // 截取前几个字符作为名称
    if (plainText.length > maxLength) {
        plainText = plainText.substring(0, maxLength) + '...';
    }

    return plainText || '需求点';
}
