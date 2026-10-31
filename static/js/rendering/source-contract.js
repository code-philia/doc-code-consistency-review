/** Source mapping: in-memory offsets are Unicode code points, never pixels/UTF-16. */
export const OFFSET_ENCODING = 'unicode-code-point';
export const NORMALIZATION_VERSION = 'source-v2';
export const PROTOCOL_VERSION = 2;

export function normalizeSource(value, type = 'doc', version = NORMALIZATION_VERSION) {
    let source = String(value ?? '').replace(/\r\n?|\n/g, '\n').replace(/\u200b/g, '');
    if (version === 'legacy-v1' && type === 'doc') source = source.replace(/(?<!\$)\$\$(?!\$)/g, '$ $');
    else if (![NORMALIZATION_VERSION, 'legacy-v1'].includes(version)) throw new Error('未知原文规范化版本');
    return source;
}

const offsetIndices=new Map();
export function createOffsetIndex(source) {
    if(offsetIndices.has(source))return offsetIndices.get(source);
    const boundaries = [0], lineStarts=[0];
    let offset = 0;
    for (const character of source) { offset += character.length; boundaries.push(offset); if(character==='\n')lineStarts.push(boundaries.length-1); }
    const toUTF16 = value => {
        if (!Number.isSafeInteger(value) || value < 0 || value >= boundaries.length) throw new RangeError('原文偏移越界');
        return boundaries[value];
    };
    const toCodePoint = (value, bias = 'reject') => {
        if (!Number.isSafeInteger(value) || value < 0 || value > source.length) throw new RangeError('DOM 偏移越界');
        let low = 0, high = boundaries.length - 1;
        while (low <= high) {
            const middle = (low + high) >>> 1;
            if (boundaries[middle] === value) return middle;
            if (boundaries[middle] < value) low = middle + 1; else high = middle - 1;
        }
        if (bias === 'start') return high;
        if (bias === 'end') return low;
        throw new RangeError('偏移不能位于 UTF-16 代理对内部');
    };
    const lineAt=value=>{
        toUTF16(value);let low=0,high=lineStarts.length;
        while(low<high){const middle=(low+high)>>>1;if(lineStarts[middle]<=value)low=middle+1;else high=middle;}
        return low;
    };
    const result={length:boundaries.length-1,toUTF16,toCodePoint,lineStarts,lineAt,
        slice:(start,end)=>source.slice(toUTF16(start),toUTF16(end))};
    offsetIndices.set(source,result);
    if(offsetIndices.size>8)offsetIndices.delete(offsetIndices.keys().next().value);
    return result;
}

export function lineRangeToOffsets(source, startLine, endLine) {
    const index = createOffsetIndex(source);
    const starts = index.lineStarts;
    if (!Number.isInteger(startLine) || !Number.isInteger(endLine) || startLine < 1 || endLine < startLine || startLine > starts.length) throw new RangeError('代码行号无效');
    const end = endLine < starts.length ? starts[endLine] - 1 : index.length;
    return { start: starts[startLine - 1], end };
}

export function offsetsToLineRange(source, start, end) {
    const index = createOffsetIndex(source);
    index.toUTF16(start); index.toUTF16(end);
    if (end < start) throw new RangeError('原文范围倒置');
    const lineAt=index.lineAt;
    return { startLine: lineAt(start), endLine: lineAt(end > start ? end - 1 : end) };
}

/** Session metadata only: never sent to or stored in the business database. */
export function describeSource(source, { file, projectId, type = 'doc' } = {}) {
    let hash=2166136261;
    for(let i=0;i<source.length;i++){hash^=source.charCodeAt(i);hash=Math.imul(hash,16777619);}
    return { protocolVersion:PROTOCOL_VERSION,offsetEncoding:OFFSET_ENCODING,normalizationVersion:NORMALIZATION_VERSION,
        contentRevision:`session:${source.length}:${(hash>>>0).toString(16)}`,file,projectId,type };
}

/** Resolve current coordinates directly; saved content and revisions never gate rendering. */
export function adaptSourceRange(value, source, context, { kind = 'doc' } = {}) {
    const file=value.filename || value.documentId || value.file || '';
    if(!context || file!==context.file)return {status:'unresolved',reason:'wrong-file',value};
    const index=createOffsetIndex(source);
    let start=value.start==null?NaN:Number(value.start),end=value.end==null?NaN:Number(value.end);
    if(kind==='code') {
        const startLine=Number(value.startLine ?? value.start_line ?? value.range?.[0]);
        const endLine=Number(value.endLine ?? value.end_line ?? value.range?.[1] ?? startLine);
        if(Number.isInteger(startLine) && startLine>=1 && Number.isInteger(endLine) && endLine>=startLine) {
            try {
                start=lineRangeToOffsets(source,startLine,endLine).start;
                end=endLine<index.lineStarts.length?index.lineStarts[endLine]:index.length;
            } catch { return {status:'unresolved',reason:'invalid-lines',value}; }
        }
    }
    if(!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start<0 || end<=start || end>index.length)
        return {status:'unresolved',reason:'invalid-range',value};
    return {status:'verified',value:{...value,start,end,file,filename:file,documentId:file,
        content:index.slice(start,end),_sourceContext:context}};
}

export function stripSourceMetadata(value) {
    if(Array.isArray(value))return value.map(stripSourceMetadata);
    if(value && Object.getPrototypeOf(value)===Object.prototype)return Object.fromEntries(Object.entries(value)
        .filter(([key])=>!['_sourceContext','source_contract','sourceContract'].includes(key))
        .map(([key,child])=>[key,stripSourceMetadata(child)]));
    return value;
}

/** Rendering is unified; legacy query parameters no longer select a renderer. */
export function getPaneRenderingMode() { return 'mapped-v2'; }
