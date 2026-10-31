import { domRangesForSource, sourcePointAt, snapTextRange } from './source-map.js';

const controllers = new Map();
const overlaps = (a, b) => a.end > b.start && a.start < b.end;
export function paneRoot(type) {
    const pane = type==='doc' ? document.querySelector('.content-text-doc .doc-content-scroll') || document.querySelector('.content-text-doc') : document.querySelector('.content-text-code');
    return pane?.querySelector('[data-source-rendering="mapped-v2"]') || null;
}
export function controllerFor(type, root = paneRoot(type)) {
    if (!root) return null;
    const old = controllers.get(type);
    if (old?.root === root) return old;
    old?.dispose();
    const controller = new PaneHighlights(root, type);
    controllers.set(type, controller);
    return controller;
}
export function disposePane(type) { controllers.get(type)?.dispose(); controllers.delete(type); }
export function disposeHighlights() { for (const type of [...controllers.keys()]) disposePane(type); }

/** Business ranges remain intact; only visual segments are clipped and merged. */
export function segmentRanges(records, focus = []) {
    const events = new Map();
    for (const record of [...records, ...focus.map(r => ({ ...r, kind: 'focus' }))]) {
        if (!Number.isSafeInteger(record.start) || !Number.isSafeInteger(record.end) || record.end <= record.start) continue;
        if (!events.has(record.start)) events.set(record.start, { add: [], remove: [] });
        if (!events.has(record.end)) events.set(record.end, { add: [], remove: [] });
        events.get(record.start).add.push(record); events.get(record.end).remove.push(record);
    }
    const points = [...events.keys()].sort((a,b) => a-b), active = new Set(), result = [];
    for (let i = 0; i < points.length - 1; i++) {
        const start = points[i], end = points[i+1], event = events.get(start);
        event.remove.forEach(r => active.delete(r)); event.add.forEach(r => active.add(r));
        if (!active.size) continue;
        const owners = [...active];
        const state = owners.some(r => r.kind === 'focus') ? 'focus' : owners.some(r => r.kind === 'alignment') ? 'aligned' : 'uncovered';
        result.push({ start, end, state, blockIds: owners.filter(r => r.kind === 'block').map(r => r.id),
            alignmentIds: [...new Set(owners.filter(r => r.kind === 'alignment').map(r => r.alignmentId))] });
    }
    return result;
}

class PaneHighlights {
    constructor(root, type) {
        this.root = root; this.type = type;
        this.records = []; this.focus = []; this.frame = null; this.disposed = false;
        this.rangeCache=new Map();this.frames=[];this.segmentsDirty=true;
        this.atoms=[...root.querySelectorAll('[data-source-atom]')];
        this.codeLines=[...root.querySelectorAll('.source-code-line')].map(element=>({element,start:Number(element.dataset.sourceStart),end:Number(element.dataset.sourceEnd)}));
        this.layer = document.createElement('div'); this.layer.className = 'source-highlight-layer';this.layer.setAttribute('aria-hidden','true');
        root.append(this.layer);
        this.schedule = () => { if (!this.disposed && !this.frame) this.frame = requestAnimationFrame(() => { this.frame = null; this.render(); }); };
        this.resize = new ResizeObserver(this.schedule); this.resize.observe(root);
        root.addEventListener('load', this.schedule, true); root.addEventListener('error', this.schedule, true);
        document.fonts?.addEventListener('loadingdone', this.schedule);
        document.fonts?.ready.then(this.schedule);
        this.detach = new MutationObserver(() => { if (!root.isConnected) this.dispose(); });
        if (root.parentElement) this.detach.observe(root.parentElement, { childList: true });
    }
    snap(value) {
        let {start,end}=snapTextRange(this.root,value.start,value.end);
        for (const atom of this.atoms) {
            const range = { start: Number(atom.getAttribute('parse-start')), end: Number(atom.getAttribute('parse-end')) };
            if (overlaps({start,end}, range)) { start = Math.min(start, range.start); end = Math.max(end, range.end); }
        }
        return { ...value, start, end };
    }
    setRecords(records) { this.segmentsDirty=true; this.records = records.filter(r => Number.isSafeInteger(r.start) && Number.isSafeInteger(r.end)).map(r => this.snap(r)); this.schedule(); }
    setFocus(ranges) { if(!ranges.length)this.cancelScroll(); this.segmentsDirty=true; this.focus = ranges.map(r => this.snap(r)); this.schedule(); }
    ranges(start,end,options={}) {
        const key=`${start}:${end}:${options.includeAtoms!==false}`;
        if(!this.rangeCache.has(key)) {
            this.rangeCache.set(key,domRangesForSource(this.root,start,end,options));
            if(this.rangeCache.size>512)this.rangeCache.delete(this.rangeCache.keys().next().value);
        }
        return this.rangeCache.get(key);
    }
    hit(x,y) {
        const offset=sourcePointAt(this.root,x,y);
        let records;
        if(offset==null) {
            const bounds=this.root.getBoundingClientRect(),localX=x-bounds.left,localY=y-bounds.top;
            const groups=this.frames.filter(f=>localX>=f.left && localX<=f.left+f.width && localY>=f.top && localY<=f.top+f.height);
            records=[...new Set(groups.flatMap(group=>group.owners))];
        } else records=this.records.filter(r=>r.start<=offset && r.end>offset);
        return records.sort((a,b)=>(a.end-a.start)-(b.end-b.start) || String(a.id).localeCompare(String(b.id)));
    }
    cancelScroll() {
        const pane=this.root.closest(this.type==='doc'?'.doc-content-scroll':'.content-text-code') || this.root.closest('.content-text-doc');
        if(pane)pane.scrollTo({top:pane.scrollTop,left:pane.scrollLeft,behavior:'instant'});
    }
    elements(start,end) {
        return this.ranges(start,end).map(r => {
            const el = r.startContainer.nodeType === Node.ELEMENT_NODE ? r.startContainer.childNodes[r.startOffset] : r.startContainer.parentElement;
            return el?.nodeType === Node.ELEMENT_NODE ? el : r.commonAncestorContainer.parentElement;
        }).filter(Boolean);
    }
    scroll(start,end) {
        const range = this.ranges(start,end)[0];
        if (!range) return;
        const rect = range.getBoundingClientRect();
        const pane = this.root.closest(this.type === 'doc' ? '.doc-content-scroll' : '.content-text-code') || this.root.closest('.content-text-doc');
        if (!pane) return;
        const bounds = pane.getBoundingClientRect();
        pane.scrollTo({ top: Math.max(0,pane.scrollTop+rect.top-bounds.top-pane.clientHeight/2), behavior:'smooth' });
    }
    render() {
        if (this.disposed || !this.root.isConnected) return;
        if(this.segmentsDirty){this.segments=segmentRanges(this.records,this.focus);this.segmentsDirty=false;}
        const segments=this.segments;
        const fragment = document.createDocumentFragment();
        const bounds = this.root.getBoundingClientRect();
        // Measure each logical range once, including rendered math, images and blank lines.
        // Identical block/relation ranges share geometry without losing their click targets.
        const groups=new Map();
        for(const record of [...this.records,...this.focus.map(f=>({...f,kind:'focus'}))]) {
            const key=`${record.start}:${record.end}`;
            if(!groups.has(key))groups.set(key,{start:record.start,end:record.end,owners:[],focused:false});
            const group=groups.get(key);
            if(record.kind==='focus')group.focused=true;else group.owners.push(record);
        }
        const ordered=[...groups.values()].sort((a,b)=>a.start-b.start || b.end-a.end);
        const frames=[];
        for(const group of ordered) {
            const covering=segments.filter(segment=>overlaps(group,segment) && segment.alignmentIds.length);
            const covered=covering.reduce((sum,segment)=>sum+Math.max(0,Math.min(segment.end,group.end)-Math.max(segment.start,group.start)),0);
            const coverage=!covered?'none':covered>=group.end-group.start?'full':'partial';
            for(const owner of group.owners)if(owner.kind==='block')owner.coverage=coverage;
            const rows=this.codeLines.filter(line=>overlaps(group,line));
            const rects=(this.root.dataset.sourceKind==='code'
                ? rows.map(line=>line.element.getBoundingClientRect())
                : this.ranges(group.start,group.end).flatMap(range=>[...range.getClientRects()])).filter(rect=>rect.height>0);
            if(!rects.length)continue;
            const padding=this.root.dataset.sourceKind==='code'?0:2;
            const top=Math.max(0,Math.min(...rects.map(rect=>rect.top))-bounds.top-padding);
            // Off-screen rows belong to the same scrollable content; never clip to viewport/root height.
            const bottom=Math.max(...rects.map(rect=>rect.bottom))-bounds.top+padding;
            if(bottom<=top)continue;
            frames.push({...group,left:0,top,width:this.root.clientWidth,height:bottom-top,
                state:group.focused?'focus':group.owners.some(owner=>owner.kind==='alignment')?'aligned':'uncovered'});
        }
        this.frames=frames;
        // Sweep vertical boundaries so overlapping blocks receive exactly one opaque color.
        // Keep ownership boundaries, while joining all lines within the same logical block.
        const events=new Map();
        for(const frame of frames) {
            for(const [y,key] of [[frame.top,'add'],[frame.top+frame.height,'remove']]) {
                if(!events.has(y))events.set(y,{add:[],remove:[]});
                events.get(y)[key].push(frame);
            }
        }
        const points=[...events.keys()].sort((a,b)=>a-b),active=new Set(),fills=[];
        for(let i=0;i<points.length-1;i++) {
            const top=points[i],bottom=points[i+1],event=events.get(top);
            event.remove.forEach(frame=>active.delete(frame));event.add.forEach(frame=>active.add(frame));
            if(!active.size)continue;
            const state=[...active].some(frame=>frame.state==='focus')?'focus':[...active].some(frame=>frame.state==='aligned')?'aligned':'uncovered';
            const previous=fills.at(-1);
            // Merge only when the same owners continue, preserving separate adjacent blocks.
            if(previous && previous.bottom===top && previous.state===state && previous.owners.size===active.size && [...active].every(frame=>previous.owners.has(frame)))previous.bottom=bottom;
            else fills.push({top,bottom,state,owners:new Set(active)});
        }
        for(const fill of fills) {
            const mark=document.createElement('span');
            mark.className=`source-block-fill source-state-${fill.state}`;
            mark.style.cssText=`left:0;right:0;top:${fill.top}px;height:${fill.bottom-fill.top}px;`;
            fragment.append(mark);
        }
        // Text and atomic nodes retain their source mapping; color belongs only to the block layer.
        for(const atom of this.atoms) {
            atom.classList.remove('source-state-aligned','source-state-focus');
            const img=atom.querySelector('img');
            atom.dataset.sourceStatus=img?(!img.complete?'loading':img.naturalWidth?'ready':'error'):atom.querySelector('.katex-error')?'error':'ready';
        }
        // One pointer-transparent layer; source text nodes are never mutated.
        this.layer.replaceChildren(fragment);
    }
    dispose() {
        if (this.disposed) return; this.disposed = true;
        this.cancelScroll();this.rangeCache.clear();this.frames=[];
        cancelAnimationFrame(this.frame); this.resize.disconnect(); this.detach.disconnect();
        this.root.removeEventListener('load',this.schedule,true); this.root.removeEventListener('error',this.schedule,true);
        document.fonts?.removeEventListener('loadingdone',this.schedule);
        this.layer.remove();
        if(controllers.get(this.type)===this)controllers.delete(this.type);
    }
}
