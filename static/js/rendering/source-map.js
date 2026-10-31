const punctuation = new Set('!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~');

/** Decode lexical Markdown tokens with their original spans, not text length guesses. */
export function textUnits(raw, rendered, sourceStart, sourceIndex) {
    const tokens = [];
    for (let cursor = 0; cursor < raw.length;) {
        const start = cursor;
        let value;
        if (raw[cursor] === '\\' && punctuation.has(raw[cursor + 1])) {
            value = raw[cursor + 1]; cursor += 2;
        } else {
            const entity = raw.slice(cursor).match(/^&(?:#[xX][\da-fA-F]+|#\d+|[A-Za-z][A-Za-z\d]+);/);
            if (entity) {
                const element = document.createElement('textarea'); element.innerHTML = entity[0];
                if (element.value !== entity[0]) { value = element.value; cursor += entity[0].length; }
            }
            if (value === undefined) { value = String.fromCodePoint(raw.codePointAt(cursor)); cursor += value.length; }
        }
        if (value === '\0') value = '\ufffd';
        for (const char of value) tokens.push({ char, start: sourceStart + start, end: sourceStart + cursor });
    }
    // Continuation lines include quote/list prefixes in the AST source span.
    // Match each decoded line as a whole suffix, so repeated visible '>' or
    // spaces can never accidentally bind to an invisible structural prefix.
    const lines = [[]];
    const newlines = [];
    for (const token of tokens) {
        if (token.char === '\n') { newlines.push(token); lines.push([]); }
        else lines.at(-1).push(token);
    }
    const renderedLines = rendered.split('\n');
    if (lines.length !== renderedLines.length) throw new Error('原文换行与渲染文本不一致');
    const units = [];
    let dom = 0;
    renderedLines.forEach((line, lineIndex) => {
        const visible = [...line];
        const rawLine = lines[lineIndex];
        const skip = rawLine.length - visible.length;
        if (skip < 0 || rawLine.slice(skip).some((token, i) => token.char !== visible[i]) ||
            (skip > 0 && !/^[\t >]*$/.test(rawLine.slice(0, skip).map(token => token.char).join('')))) {
            throw new Error('原文与渲染文本无法建立确定映射');
        }
        const append = token => {
            units.push([dom, dom + token.char.length, sourceIndex.toCodePoint(token.start), sourceIndex.toCodePoint(token.end)]);
            dom += token.char.length;
        };
        rawLine.slice(skip).forEach(append);
        if (lineIndex < renderedLines.length - 1) append(newlines[lineIndex]);
    });
    return units;
}

export function literalUnits(raw, start, index, display = raw) {
    const units = [];
    let cursor = 0;
    for (const char of display) {
        const rawChar = raw.slice(cursor, cursor + char.length);
        if (rawChar !== char) throw new Error('代码文本与原文不一致');
        units.push([cursor, cursor + char.length, index.toCodePoint(start + cursor), index.toCodePoint(start + cursor + char.length)]);
        cursor += char.length;
    }
    return units;
}

export function inlineCodeUnits(raw, value, start, index) {
    const delimiter = raw.match(/^`+/)?.[0];
    if (!delimiter || !raw.endsWith(delimiter)) throw new Error('非法行内代码来源');
    let bodyStart = delimiter.length, bodyEnd = raw.length - delimiter.length;
    const normalized = raw.slice(bodyStart, bodyEnd).replace(/\n/g, ' ');
    if (normalized.startsWith(' ') && normalized.endsWith(' ') && /[^ ]/.test(normalized)) { bodyStart++; bodyEnd--; }
    const units = [];
    let dom = 0;
    for (let cursor = bodyStart; cursor < bodyEnd;) {
        const char = String.fromCodePoint(raw.codePointAt(cursor));
        const display = char === '\n' ? ' ' : char;
        units.push([dom, dom + display.length, index.toCodePoint(start + cursor), index.toCodePoint(start + cursor + char.length)]);
        cursor += char.length; dom += display.length;
    }
    if (dom !== value.length) throw new Error('行内代码规范化不一致');
    return units;
}

export function blockCodeUnits(raw, value, start, index) {
    let bodyStart = 0, bodyEnd = raw.length;
    const opening = raw.match(/^[ \t]{0,3}(`{3,}|~{3,})[^\n]*(?:\n|$)/);
    if (opening) {
        bodyStart = opening[0].length;
        const lines = [...raw.matchAll(/(?:^|\n)([^\n]*)/g)];
        const last = lines.at(-1);
        if (last && last.index >= bodyStart - 1) {
            const closing = last[1].match(/^[ \t>]*(`+|~+)[ \t]*$/);
            if (closing && closing[1][0] === opening[1][0] && closing[1].length >= opening[1].length) bodyEnd = last.index + (raw[last.index] === '\n' ? 1 : 0);
        }
    }
    const body = raw.slice(bodyStart, bodyEnd);
    const rawLines = body.split('\n');
    const displayLines = value ? value.split('\n') : [];
    const units = [];
    let rawOffset = start + bodyStart, domOffset = 0;
    displayLines.forEach((line, lineIndex) => {
        const rawLine = rawLines[lineIndex] ?? '';
        if (!rawLine.endsWith(line)) throw new Error('代码缩进无法映射');
        const prefix = rawLine.length - line.length;
        const mapped = literalUnits(line, rawOffset + prefix, index);
        for(const [a,b,c,d] of mapped)units.push([a+domOffset,b+domOffset,c,d]);
        domOffset += line.length;
        // A code display has a final newline, even in an unclosed/no-newline fence.
        const newline = rawOffset + rawLine.length;
        const exists = newline < start + bodyEnd && rawLines.length > lineIndex + 1;
        const point = index.toCodePoint(Math.min(newline, start + bodyEnd));
        units.push([domOffset, domOffset + 1, point, exists ? point + 1 : point]);
        domOffset++;
        rawOffset += rawLine.length + 1;
    });
    return units;
}

const leafLists=new WeakMap(), leafMappings=new WeakMap();
function mappedLeaves(root) {
    let leaves=leafLists.get(root);
    if(!leaves){leaves=[...root.querySelectorAll('[data-source-map]')].filter(el=>!el.closest('[data-source-decoration]'));leafLists.set(root,leaves);}
    return leaves;
}
function mappingFor(element) {
    const raw=element.dataset.sourceMap;
    let cached=leafMappings.get(element);
    if(!cached || cached.raw!==raw){cached={raw,units:JSON.parse(raw)};leafMappings.set(element,cached);}
    return cached.units;
}
function firstWhere(units,predicate) {
    let low=0,high=units.length;
    while(low<high){const middle=(low+high)>>>1;if(predicate(units[middle]))high=middle;else low=middle+1;}
    return low;
}
function textPoint(element, offset) {
    // Rendered leaves normally have one Text node. Syntax spans also work.
    if(element.childNodes.length===1 && element.firstChild.nodeType===Node.TEXT_NODE)return [element.firstChild,Math.min(offset,element.firstChild.length)];
    const walker=document.createTreeWalker(element,NodeFilter.SHOW_TEXT);let node;
    while((node=walker.nextNode())){if(offset<=node.length)return [node,offset];offset-=node.length;}
    return [element,element.childNodes.length];
}
function collapsed(element,offset) {
    const point=document.createRange();point.setStart(...textPoint(element,offset));point.collapse(true);return point;
}
function localOffset(element,node,offset) {
    if(element.firstChild===node)return offset;
    const range=document.createRange();range.selectNodeContents(element);range.setEnd(node,offset);return range.toString().length;
}

function mappedRoot(root) {
    return root.matches?.('[data-source-rendering="mapped-v2"]') ? root : root.querySelector('[data-source-rendering="mapped-v2"]');
}

export function sourceRangeForDOM(root, selection) {
    if(selection.collapsed)return [0,0];
    const pane = mappedRoot(root);
    if (!pane || !pane.contains(selection.commonAncestorContainer)) throw new Error('选区不属于当前新版面板');
    const selectedStart = selection.cloneRange(); selectedStart.collapse(true);
    const selectedEnd = selection.cloneRange(); selectedEnd.collapse(false);
    const ranges = [];
    for (const element of mappedLeaves(pane)) {
        if(!selection.intersectsNode(element))continue;
        const units=mappingFor(element);
        if(!units.length)continue;
        const from=element.contains(selection.startContainer)?localOffset(element,selection.startContainer,selection.startOffset):0;
        const to=element.contains(selection.endContainer)?localOffset(element,selection.endContainer,selection.endOffset):units.at(-1)[1];
        if(to<=from || collapsed(element,units.at(-1)[1]).compareBoundaryPoints(0,selectedStart)<=0 ||
            collapsed(element,0).compareBoundaryPoints(0,selectedEnd)>=0)continue;
        let first=firstWhere(units,u=>u[1]>from),last=firstWhere(units,u=>u[0]>=to)-1;
        while(first<=last && units[first][3]<=units[first][2])first++;
        while(last>=first && units[last][3]<=units[last][2])last--;
        if(first<=last)ranges.push([units[first][2],units[last][3]]);
    }
    for (const atom of pane.querySelectorAll('[data-source-atom]')) {
        const boundary = document.createRange(); boundary.selectNode(atom);
        const a = boundary.cloneRange(); a.collapse(true);
        const b = boundary.cloneRange(); b.collapse(false);
        if (b.compareBoundaryPoints(0, selectedStart) > 0 && a.compareBoundaryPoints(0, selectedEnd) < 0) {
            ranges.push([Number(atom.getAttribute('parse-start')), Number(atom.getAttribute('parse-end'))]);
        }
    }
    if (!ranges.length) return [0, 0];
    return ranges.reduce(([start,end],range)=>[Math.min(start,range[0]),Math.max(end,range[1])],[Infinity,-Infinity]);
}

export function domRangesForSource(root, start, end, { includeAtoms = true } = {}) {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end <= start) return [];
    const pane = mappedRoot(root);
    if (!pane) throw new Error('需要显式的新版面板');
    const result = [];
    for (const element of mappedLeaves(pane)) {
        const units=mappingFor(element);
        let first=firstWhere(units,u=>u[3]>start),last=firstWhere(units,u=>u[2]>=end)-1;
        while(first<=last && units[first][3]<=units[first][2])first++;
        while(last>=first && units[last][3]<=units[last][2])last--;
        if(first>last)continue;
        const range=document.createRange();
        range.setStart(...textPoint(element,units[first][0]));range.setEnd(...textPoint(element,units[last][1]));result.push(range);
    }
    for (const atom of includeAtoms ? pane.querySelectorAll('[data-source-atom]') : []) {
        if (Number(atom.getAttribute('parse-end')) > start && Number(atom.getAttribute('parse-start')) < end) {
            const range = document.createRange(); range.selectNode(atom); result.push(range);
        }
    }
    result.sort((a, b) => a.compareBoundaryPoints(0, b));
    return result;
}

export function mappedSelection(root, start, end) {
    const ranges = domRangesForSource(root, start, end);
    if (!ranges.length) return null;
    const range = ranges[0].cloneRange(); range.setEnd(ranges.at(-1).endContainer, ranges.at(-1).endOffset); return range;
}

/** Point hit testing uses visible source leaves, never hidden KaTeX descendants. */
export function sourcePointAt(root, x, y) {
    const target = document.elementFromPoint(x, y);
    const atom = target?.closest('[data-source-atom]');
    if (atom && root.contains(atom)) return Number(atom.getAttribute('parse-start'));
    let node, offset;
    if (document.caretPositionFromPoint) {
        const point = document.caretPositionFromPoint(x, y); node = point?.offsetNode; offset = point?.offset;
    } else {
        const range = document.caretRangeFromPoint?.(x, y); node = range?.startContainer; offset = range?.startOffset;
    }
    if (!node || !root.contains(node)) return null;
    const leaf = (node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement)?.closest('[data-source-map]');
    if (!leaf || !root.contains(leaf)) return null;
    const rects = [...leaf.getClientRects()];
    if (!rects.some(r => x >= r.left - 2 && x <= r.right + 2 && y >= r.top && y <= r.bottom)) return null;
    const prefix = document.createRange(); prefix.selectNodeContents(leaf); prefix.setEnd(node, offset);
    const local = prefix.toString().length;
    const units = mappingFor(leaf);
    const nearby=[];
    for(let i=firstWhere(units,u=>u[1]>=local);i<units.length && units[i][0]<=local;i++)nearby.push(units[i]);
    for(const unit of nearby) {
        const range=document.createRange();range.setStart(...textPoint(leaf,unit[0]));range.setEnd(...textPoint(leaf,unit[1]));
        if([...range.getClientRects()].some(r=>x>=r.left && x<r.right && y>=r.top && y<=r.bottom))return unit[2];
    }
    return null;
}

/** Encoded entities and escaped characters have one visible token. */
export function snapTextRange(root,start,end) {
    const pane=mappedRoot(root);
    if(!pane)return {start,end};
    for(const leaf of mappedLeaves(pane)) {
        const units=mappingFor(leaf);
        const first=firstWhere(units,u=>u[3]>start),last=firstWhere(units,u=>u[3]>=end);
        if(units[first] && units[first][2]<start)start=units[first][2];
        if(units[last] && units[last][2]<end && units[last][3]>end)end=units[last][3];
    }
    return {start,end};
}
