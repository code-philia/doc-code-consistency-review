import { getMarkdownPages } from './rendering/markdown-renderer.js';
import { controllerFor, disposePane, disposeHighlights } from './rendering/highlight-controller.js';
import { sourceRangeForDOM, mappedSelection, domRangesForSource } from './rendering/source-map.js';
import { createOffsetIndex, lineRangeToOffsets, offsetsToLineRange, adaptSourceRange, normalizeSource, describeSource, stripSourceMetadata } from './rendering/source-contract.js';
// Keep the one-file integration usable with the current project template.
if(!document.querySelector('link[data-source-rendering]')) {
    const link=document.createElement('link');link.rel='stylesheet';link.dataset.sourceRendering='true';
    link.href=new URL('../css/source-rendering.css',import.meta.url).href;document.head.append(link);
}
const sourceLoadEpoch = { doc: 0, code: 0 };
const sourceLoadAbort = { doc: null, code: null };
const sourceContexts = new Map();
axios.interceptors.request.use(config => {
    if(typeof config.data==='string'){
        try{config.data=JSON.stringify(stripSourceMetadata(JSON.parse(config.data)));}catch{}
    }else if(config.data && !(config.data instanceof FormData))config.data=stripSourceMetadata(config.data);
    return config;
});
const sliceFileSource = (source, start, end) => createOffsetIndex(source).slice(start, end);
const convertOffsetToLineNumbers = (source, start, end) => offsetsToLineRange(source, start, end);
function metadataForExistingRange(value, source, type, file) {
    const context = sourceContexts.get(type + ':' + file);
    const result = context && adaptSourceRange(value, source, context, { kind: type });
    if (!result || !result.status.startsWith('verified')) throw new Error('所选范围的坐标无效，不能直接写回');
    return { _sourceContext: context, start:result.value.start, end:result.value.end };
}
function selectionSourceMetadata(type) {
    const pane = document.querySelector(type === 'doc' ? '.content-text-doc' : '.content-text-code');
    const mapped = pane?.querySelector('[data-source-rendering="mapped-v2"]');
    if (!mapped) throw new Error('原文映射尚未准备好，请重新加载文件');
    return { _sourceContext: JSON.parse(mapped.dataset.sourceContract) };
}
/****************************
 * 全局状态与配置
 ****************************/
// import flatten from "./thirdParty/katex/contrib/render-a11y-string.mjs";

let activeView = 'alignmentView'; // 当前活动视图

const { createApp, ref, onMounted, onUnmounted, onBeforeUnmount, computed, nextTick, watch, reactive } = Vue;
const { ElMessage, ElMessageBox, ElLoading } = ElementPlus;
import {
    renderMarkdownSync, formatCodeWithLineNumbers, getSourceDocumentRange, generateUUIDLike, updateHighlightPositions, extractPlainTextFromMarkdown, removeAllHighlights,
    clearDecompositionHighlights, updateDecompositionPositions
} from './utils.js';
import { mermaid } from './thirdParty/bundle.js';
mermaid.initialize({
    startOnLoad: false,
    securityLevel: 'strict',
    flowchart: {
        htmlLabels: false,
        useMaxWidth: false,
    },
});

/****************************
 * 工具函数
 ****************************/
/**
 * 切换视图
 * @param {string} viewName - 'stats'、'alignment' 或 'detail'
 */
function switchView(viewName) {
    // 隐藏所有视图
    ['statsView', 'alignmentView', 'detailView'].forEach((id) => {
        const element = document.getElementById(id);
        if (element) element.style.display = 'none';
    });

    // 显示当前视图
    const viewElement = document.getElementById(viewName + 'View');
    if (!viewElement) return;
    viewElement.style.display = (viewName === 'stats') ? 'block' : 'flex';
    activeView = viewName + 'View';

    // 更新按钮状态
    ['statsButton', 'alignmentButton', 'detailButton'].forEach((id) => {
        const button = document.getElementById(id);
        if (button) button.classList.remove('active');
    });
    const activeButton = document.getElementById(viewName + 'Button');
    if (activeButton) activeButton.classList.add('active');
}
window.switchView = switchView;

/****************************
 * Vue 应用
 ****************************/

const app = createApp({
    delimiters: ['${', '}'],
    setup() {
        /***********************
         * 基础状态
         ***********************/
        // ================== 文件上传任务状态（多卡片版） ==================
        const uploadTasks = ref([])   // [{id, taskId, text, percent, timer}]
        let uploadTaskSeq = 0         // 卡片自增 id
        // 文件上传
        const uploadTaskState = ref({ show: false, text: '', percent: null })
        let uploadPollTimer = null

        const SECRET_LEVEL_EXTENSION_MAP = {
            'public': '公开',
            'internal': '内部',
            'secret': '秘密',
            'confidential': '机密'
        }

        // 匹配块和问题单
        const issueAlignmentIds = ref(new Set())
        // code分页
        const codePage = ref(1)
        const codeTotal = ref(0)

        // doc分页
        const docPage = ref(1)
        const docTotal = ref(0)
        //问题单分类
        const issuesSelectedCategory = ref('')
        const issuesCategoryOptions = ref([
            { label: '全部分类', value: '' },
            { label: '纯代码审查', value: 'codeReview' },
            { label: '需求->代码', value: 'req2code' },
            { label: '代码->需求', value: 'code2req' }
        ])
        const issueCategoryMap = {
            'req2code': '需求->代码',
            'code2req': '代码->需求',
            'codeReview': '纯代码审查'
        }

        // 对齐加载部分
        const blockLoading = ref(false)
        const issuesLoading = ref(false)
        // 问题单分页
        const zhCnLocale = {
            name: 'zh-cn',
            el: {
                pagination: {
                    pagesize: '条/页',
                    total: '共 {total} 条',
                    goto: '前往',
                    pageClassifier: '页'
                }
            }
        }
        
        const issuePage = ref(1)
        const issuePageSize = ref(100)
        const issueTotal = ref(0)
        const statsRefreshing = ref(false)
        const issueStatusStats = ref({
            all: 0,
            confirmed: 0,
            false_positive: 0,
            unchecked: 0
        })
//        const issues = ref([])

        // 问题单导出
        const exportTasks = ref([])
        const isRefreshing = ref(false)
        const pollTimerIssues = ref(null)
        const showHistoryExportDialog = ref(false)
        // 需求反生成
        const showReverseDialog = ref(false);
        const selectedReverse = ref([]);
        const isReverseRequirement = ref(false);
        const docTocRef = ref(null);
        const activeDocRangeId = ref(null);
        const isDocTocCollapsed = ref(false);
        const sectionRef = ref(null);
        const tocRef = ref(null);
        const activeRangeId = ref(null);
        const isTocCollapsed = ref(false)
        const urlParams = new URLSearchParams(window.location.search);
        const projectName = ref(urlParams.get('name') || '未命名项目');
        
        const projectPath = ref(urlParams.get('path') || '未知路径');
        const errorMax = 0.5 * 60 * 5
        const errorCount = ref(0)
        const AlignTaskId = ref(null);
        const ReviewTaskId = ref(null);
        const ReverseTaskId = ref(null);
        const nextTaskId = ref(null);
        const AlignCurrentTotal = ref(0);
        const ReviewCurrentTotal = ref(0);
        const ReverseCurrentTotal = ref(0);
        const nextTaskCurrent = ref(0)
        const nextTaskTotal = ref(0);
        const STORAGE_ALIGN_KEY = () => `align_task_state_${getProjectId()}`
        const STORAGE_REVIEW_KEY = () => `review_task_state_${getProjectId()}`
        const pollingTimer = ref(null);
        const pollingTimerReview = ref(null);
        const pollingTimerReverse = ref(null);
        const pollCount = ref(0);
        const pollCountReview = ref(0);
        const pollCountReverse = ref(0);
        const MAX_POLL_COUNT = 9999999;
        const projectFiles = ref({
            code_files: [],
            doc_files: [],
            meta_files: ['metadata.json']
        });
        
        const selectedDocFile = ref('');
        const selectedCodeFile = ref('');
        const selectedDocContent = ref('');
        const selectedCodeContent = ref('');
        const selectedDocRawContent = ref('');
        const selectedCodeRawContent = ref('');
        const docPageRanges = ref([]);
        const currentDocPage = ref(1);
        const codePageRanges = ref([]);
        const currentCodePage = ref(1);
        const codePageStartLine = ref(1);
        
        const dialogParseDocMethodVisible = ref(false);
        const parseDocMethod = ref('default');
        const manualImportExpandCallGraph = ref(false);
        const manualImportCallGraphDepth = ref(1);
        const docFileTree = ref([]);
        const codeFileTree = ref([]);

        const alignmentResults = ref([]);
        const sidebarAlignmentItems = ref([]);
        const isAutoAligning = ref(false);
        const isAutoReviewing = ref(false);
        const alignmentProgress = ref({ current: 0, total: 0 });
        const reviewProgress = ref({ current: 0, total: 0 });
        const reverseProgress = ref({ current: 0, total: 0 });
        const showAlignmentDialog = ref(false);
        const showCodeSelectionDialog = ref(false);
        const currentSelection = ref(null);
        const manualAlignFromBlock = ref(false);
        const currentCodeSelectionBlock = ref(null);
        const projectCallGraphMetadata = ref({ status: 'unavailable', error_message: '', source_file_count: 0 });
        const callGraphEnabled = ref(false);
        const callGraphStartMode = ref('line');
        const callGraphBidirectional = ref(false);
        const callGraphDepth = ref(3);
        const callGraphLoading = ref(false);
        const callGraphError = ref('');
        const callGraphWarnings = ref([]);
        const detailCallGraphWarnings = ref([]);
        const callGraphMermaid = ref('');
        const callGraphPreviewItems = ref([]);
        const callGraphResolvedCodeRanges = ref([]);
        const callGraphCenterBlock = ref(null);
        const callGraphCenterFunction = ref(null);
        const callGraphZoom = ref(1);
        const callGraphPanX = ref(0);
        const callGraphPanY = ref(0);
        const newAlignmentName = ref('');
        const showReviewDialog = ref(false);
        const detailCallGraphLoading = ref(false);
        const detailCallGraphError = ref('');
        const detailCallGraphMermaid = ref('');
        const detailCallGraphFunction = ref(null);
        const detailCallGraphCanvas = ref(null);
        const detailCallGraphViewport = ref(null);
        const detailCallGraphWrapper = ref(null);
        const detailCallGraphZoom = ref(1);
        const detailCallGraphPanX = ref(0);
        const detailCallGraphPanY = ref(0);
        let detailCallGraphRequestSeq = 0;
        const showAlignmentDirectionDialog = ref(false);
        const alignmentDirectionMode = ref('auto');
        const selectedReviewAlignment = ref(null);
        const reviewDialogSource = ref('alignment');
        const reviewDialogBlockType = ref(null);
        const reviewDialogCurrentBlockKey = ref(null);
        const currentReviewIssueId = ref(null);
        const activeReviewTab = ref('issues');
        const editingIssueId = ref(null);
        const issueContentBeforeEdit = ref('');
        // 控制提示词设置弹窗
        const showPromptDialog = ref(false)
        const outerActive = ref('moduleA')
        const innerActiveA = ref('req-code-align') // 默认对齐页
        const innerActiveB = ref('req-code-align-kbs') // 默认对齐页
        const showAlignPromptDialog = ref(false); // 控制对齐提示词设置弹窗
        const AddAlignPrompt = ref('');
        const currentReq2CodeAlignPrompt = ref('');
        const currentCode2ReqAlignPrompt = ref('');
        const defaultReq2CodeAlignPrompt = ref('');
        const defaultCode2ReqAlignPrompt = ref('');
        const currentReq2CodeAlignPromptKbs = ref('');
        const currentCode2ReqAlignPromptKbs = ref('');
        const defaultReq2CodeAlignPromptKbs = ref('');
        const defaultCode2ReqAlignPromptKbs = ref('');
        const showReviewPromptDialog = ref(false); // 控制审查提示词设置弹窗
        const AddReviewPrompt = ref('');
        const showRestartReview = ref(false)
        const showSingleReview = ref(false)
        const showReview = ref(false)
        const reviewMode = ref('default')
        const reviewModeKbs = ref('default')
        const currentReviewPrompt = ref('');
        const currentCodeReviewPrompt = ref('');
        const defaultReviewPrompt = ref('');
        const defaultCodeReviewPrompt = ref('');
        const currentReviewPromptKbs = ref('');
        const currentCodeReviewPromptKbs = ref('');
        const defaultReviewPromptKbs = ref('');
        const defaultCodeReviewPromptKbs = ref('');
        // 筛选相关状态
        const filteredAlignments = ref(null);
        const isFiltered = ref(false);
        const viewMode = ref('all');
        const statusFilters = ref(['unaligned', 'unreviewed', 'reviewed']);
        
        // 联动交互状态
        const currentSelectedAlignmentId = ref(null);
        const currentDocBlockIndex = ref(0);
        const currentCodeBlockIndex = ref(0);

        let linkedAlignmentIdPersist = null;

        // 分解块数据
        const docBlocks = ref([]);
        const codeBlocks = ref([]);
        const currentDocBlocksForHighlight = ref([]);
        const currentCodeBlocksForHighlight = ref([]);
        const alignType = ref('req2code')
        const alignmentPage = ref(1);
        const alignmentPageSize = ref(100); // 对齐视图分页的每页展示数量
        const alignmentTotal = ref(0);
        const docBlockPage = ref(1);
        const docBlockPageSize = ref(100);  // 以后端返回的分页大小为准
        const docBlockTotal = ref(0);
        const codeBlockPage = ref(1);
        const codeBlockPageSize = ref(100);
        const codeBlockTotal = ref(0);
        const allAlignments = ref({});

        // 手动对齐弹窗：已有对齐关系选项卡
        const manualActionTab = ref('existing');
        const existingAlignTab = ref('req2code');
        const selectedExistingAlignmentId = ref('');
        const newBlockName = ref('');
        const manualAlignmentOptions = ref([]);
        const manualAlignmentOptionTotal = ref(0);
        const manualAlignmentOptionPage = ref(1);
        const manualAlignmentOptionPageSize = 20;
        const manualAlignmentOptionQuery = ref('');
        const manualAlignmentOptionLoading = ref(false);
        let manualAlignmentOptionEpoch = 0;
        let manualAlignmentSearchTimer = null;
        const currentExistingAlignments = computed(() => manualAlignmentOptions.value);
        const existingAlignmentsReq2Code = computed(() =>
            manualAlignmentOptions.value.filter(item => item.align_type === 'req2code'));
        const existingAlignmentsCode2Req = computed(() =>
            manualAlignmentOptions.value.filter(item => item.align_type === 'code2req'));
        const manualAlignmentHasMore = computed(() =>
            manualAlignmentOptions.value.length < manualAlignmentOptionTotal.value);
        const hasExistingManualAlignments = computed(() =>
            manualAlignmentOptionTotal.value > 0 || manualAlignmentOptions.value.length > 0);
        const loadManualAlignmentOptions = async ({ reset = false } = {}) => {
            if (!projectPath.value) return;
            if (reset) {
                manualAlignmentOptionPage.value = 1;
                manualAlignmentOptions.value = [];
                manualAlignmentOptionTotal.value = 0;
            }
            const epoch = ++manualAlignmentOptionEpoch;
            manualAlignmentOptionLoading.value = true;
            try {
                const response = await axios.get('/project/alignment-options', { params: {
                    path: projectPath.value,
                    project_id: new URLSearchParams(window.location.search).get('project_id'),
                    align_type: existingAlignTab.value,
                    keyword: manualAlignmentOptionQuery.value,
                    page: manualAlignmentOptionPage.value,
                    page_size: manualAlignmentOptionPageSize,
                }});
                if (epoch !== manualAlignmentOptionEpoch) return;
                const rows = response.data.status === 'success' ? response.data.data || [] : [];
                manualAlignmentOptions.value = reset
                    ? rows
                    : [...new Map([...manualAlignmentOptions.value, ...rows].map(item => [item.id, item])).values()];
                manualAlignmentOptionTotal.value = Number(response.data.total || 0);
            } catch (error) {
                if (epoch !== manualAlignmentOptionEpoch) return;
                console.error('加载已有对齐关系选项失败:', error);
                manualAlignmentOptions.value = [];
                manualAlignmentOptionTotal.value = 0;
            } finally {
                if (epoch === manualAlignmentOptionEpoch) manualAlignmentOptionLoading.value = false;
            }
        };
        const searchManualAlignmentOptions = keyword => {
            manualAlignmentOptionQuery.value = String(keyword || '').trim();
            clearTimeout(manualAlignmentSearchTimer);
            manualAlignmentSearchTimer = setTimeout(() => loadManualAlignmentOptions({ reset: true }), 250);
        };
        const loadMoreManualAlignmentOptions = async () => {
            if (manualAlignmentOptionLoading.value || !manualAlignmentHasMore.value) return;
            manualAlignmentOptionPage.value += 1;
            await loadManualAlignmentOptions();
        };
        const handleManualAlignmentSelectVisible = visible => {
            if (visible && !manualAlignmentOptions.value.length && !manualAlignmentOptionLoading.value) {
                loadManualAlignmentOptions({ reset: true });
            }
        };
        const getAlignmentDocPreviewRanges = (alignment) => {
            if (!alignment || !Array.isArray(alignment.docRanges)) {
                return [];
            }
            return alignment.docRanges
                .filter(range => range && (range.content || range.filename || range.documentId))
                .slice(0, 3);
        };
        const getAlignmentDocPreviewCount = (alignment) => {
            return Array.isArray(alignment?.docRanges) ? alignment.docRanges.length : 0;
        };
        watch(existingAlignTab, () => {
            selectedExistingAlignmentId.value = '';
            manualAlignmentOptionQuery.value = '';
            if (manualActionTab.value === 'existing') loadManualAlignmentOptions({ reset: true });
        });
        watch(manualActionTab, tab => {
            if (tab === 'existing') loadManualAlignmentOptions({ reset: true });
        });
        const clearCallGraphPreviewState = () => {
            callGraphLoading.value = false;
            callGraphError.value = '';
            callGraphMermaid.value = '';
            callGraphPreviewItems.value = [];
            callGraphResolvedCodeRanges.value = [];
            callGraphCenterBlock.value = null;
            callGraphCenterFunction.value = null;
            callGraphZoom.value = 1;
            callGraphPanX.value = 0;
            callGraphPanY.value = 0;
        };
        watch(callGraphEnabled, async (enabled) => {
            if (!showCodeSelectionDialog.value) {
                return;
            }
            if (!enabled) {
                clearCallGraphPreviewState();
                return;
            }
            await refreshCallGraphPreview();
        });
        watch(callGraphStartMode, async (mode, previousMode) => {
            if (mode === previousMode) {
                return;
            }
            if (showCodeSelectionDialog.value && callGraphEnabled.value) {
                await refreshCallGraphPreview();
            }
        });
        watch(callGraphBidirectional, async (enabled, previousEnabled) => {
            if (enabled === previousEnabled) {
                return;
            }
            if (showCodeSelectionDialog.value && callGraphEnabled.value) {
                await refreshCallGraphPreview();
            }
        });
        watch(callGraphDepth, async (depth, previousDepth) => {
            if (depth === previousDepth) {
                return;
            }
            const numericDepth = Math.max(1, Math.min(Number(depth) || 3, 8));
            if (numericDepth !== depth) {
                callGraphDepth.value = numericDepth;
                return;
            }
            if (showCodeSelectionDialog.value && callGraphEnabled.value) {
                await refreshCallGraphPreview();
            }
        });
        const normalizeCallGraphMetadata = (metadata) => ({
            status: metadata?.status || 'unavailable',
            updated_at: metadata?.updated_at || null,
            error_message: metadata?.error_message || '',
            source_file_count: Number(metadata?.source_file_count || 0),
        });
        const callGraphStatusMessage = computed(() => {
            const metadata = projectCallGraphMetadata.value || {};
            const status = metadata.status || 'unavailable';
            const labelMap = {
                ready: '调用图已就绪',
                building: '调用图正在后台重建',
                failed: '调用图构建失败',
                stale: '调用图需要重建',
                unavailable: '当前项目不可用调用图',
            };
            const base = labelMap[status] || '调用图状态未知';
            return metadata.error_message ? `${base}: ${metadata.error_message}` : base;
        });
        const isCallGraphBlockType = (block) => {
            const type = (block?.type || '').toString().toLowerCase();
            return new Set([
                'function', 'task', 'procedure',
                'module', 'interface', 'program', 'entity', 'architecture',
                'package', 'package_body', 'process', 'always', 'initial'
            ]).has(type);
        };
        const currentCodeSelectionSupportsCallGraph = computed(() => {
            if (!currentSelection.value || currentSelection.value.type !== 'code') {
                return false;
            }
            if (callGraphStartMode.value === 'line') {
                return true;
            }
            if (!manualAlignFromBlock.value) {
                return true;
            }
            const block = currentCodeSelectionBlock.value;
            return isCallGraphBlockType(block);
        });
        const callGraphSupportsViewportControls = computed(() => {
            return (
                callGraphPreviewItems.value.length === 1 &&
                !!callGraphMermaid.value &&
                !callGraphLoading.value &&
                !callGraphError.value
            );
        });
        const currentCodeSelectionCallGraphHint = computed(() => {
            if (!currentSelection.value || currentSelection.value.type !== 'code') {
                return '请先选择代码';
            }
            if (
                callGraphStartMode.value === 'function' &&
                manualAlignFromBlock.value &&
                !isCallGraphBlockType(currentCodeSelectionBlock.value)
            ) {
                return '仅函数或 HDL 结构块支持调用图';
            }
            const status = projectCallGraphMetadata.value?.status || 'unavailable';
            if (status === 'ready') {
                return callGraphStartMode.value === 'line'
                    ? (callGraphBidirectional.value
                        ? '将基于当前选中行的函数，分别双向展开调用关系'
                        : '将基于当前选中行的函数，分别向外展开调用关系')
                    : (callGraphBidirectional.value
                        ? '将按当前行所在函数双向展开调用关系'
                        : '将按当前行所在函数向外展开被调用关系');
            }
            if (status === 'building') {
                return '调用图正在后台重建；开启后会优先检查现有图文件，缺失时自动构建';
            }
            return callGraphStartMode.value === 'line'
                ? (callGraphBidirectional.value
                    ? '开启后会先检查调用图文件；若不存在，将自动构建，再按当前选中行的函数分别双向查询'
                    : '开启后会先检查调用图文件；若不存在，将自动构建，再按当前选中行的函数分别查询')
                : (callGraphBidirectional.value
                    ? '开启后会先检查调用图文件；若不存在，将自动构建，再按当前行所在函数双向查询调用关系'
                    : '开启后会先检查调用图文件；若不存在，将自动构建，再按当前行所在函数向外查询调用关系');
        });
        
        // KB Application State
        const showKbAppDialog = ref(false);
        const kbAppList = ref([]);
        const kbAppSearch = ref('');
        const kbAppFilterType = ref('all');
        const selectedKbAppItems = ref([]);
        const isSavingKbApp = ref(false);

        /***********************
         * 知识库应用逻辑
         ***********************/
        const openKbAppDialog = () => {
            showKbAppDialog.value = true;
        };

        const fetchKbAppData = async () => {
            try {
                // 1. 获取所有知识库
                const res = await axios.get('/api/list-kbs');
                if (res.data.status === 'success') {
                    kbAppList.value = res.data.kbs;
                }
                
                // 2. 获取当前项目元数据中的 selected_kbs
                const metaRes = await axios.get('/project/metadata', {
                    params: { path: projectPath.value }
                });
                if (metaRes.data.status === 'success') {
                    selectedKbAppItems.value = metaRes.data.metadata.selected_kbs || [];
                }
            } catch (e) {
                console.error("Fetch KB App Data Error:", e);
                ElMessage.error("获取知识库数据失败");
            }
        };
        
        const normalizeKbType = (type) => {
            const typeMap = {
                'rule': 'coding_rule',
                'issue': 'history_issue',
                'history_align': 'align',
                'case': 'typical_case',
            };
            return typeMap[type] || type || 'other';
        };

        const shouldRenderAlignmentAsAlignedBlock = (alignment) => {
            if (!alignment) return false;
            if (Number(alignment.is_code_review ?? alignment.isCodeReview ?? 0) === 1) {
                return !!alignment.isReviewed;
            }
            // A manually created relation can contain only the selected side.
            // is_alignment tracks business completeness, not whether its saved ranges are visible.
            return (Array.isArray(alignment.docRanges) && alignment.docRanges.length > 0) ||
                (Array.isArray(alignment.codeRanges) && alignment.codeRanges.length > 0);
        };

        const getKbSelectionKey = (kb) => {
            return `${normalizeKbType(kb?.type)}::${kb?.name || ''}`;
        };
        
        
        const filteredKbAppList = computed(() => {
            let list = kbAppList.value;
            
            // Search filter
            if (kbAppSearch.value) {
                const q = kbAppSearch.value.toLowerCase();
                list = list.filter(kb => kb.name.toLowerCase().includes(q));
            }
            
            // Type filter
            if (kbAppFilterType.value !== 'all') {
                list = list.filter(kb => normalizeKbType(kb.type) === kbAppFilterType.value);
            }
            
            return list;
        });

        const areAllFilteredKbAppsSelected = computed(() => {
            if (filteredKbAppList.value.length === 0) {
                return false;
            }

            return filteredKbAppList.value.every(kb => isKbSelected(kb));
        });

        const hasAnyFilteredKbAppsSelected = computed(() => {
            return filteredKbAppList.value.some(kb => isKbSelected(kb));
        });

        const isKbSelected = (kb) => {
            const currentType = normalizeKbType(kb.type);
            return selectedKbAppItems.value.some(item => item.name === kb.name && normalizeKbType(item.type) === currentType);
        };

        const toggleKbSelection = (kb) => {
            const currentType = normalizeKbType(kb.type);
            const index = selectedKbAppItems.value.findIndex(item => item.name === kb.name && normalizeKbType(item.type) === currentType);
            if (index > -1) {
                selectedKbAppItems.value.splice(index, 1);
            } else {
                selectedKbAppItems.value.push({ name: kb.name, type: kb.type });
            }
        };

        const selectAllFilteredKbApps = () => {
            if (filteredKbAppList.value.length === 0) {
                ElMessage.warning('当前没有可选择的知识库');
                return;
            }

            const selectedKeys = new Set(
                selectedKbAppItems.value.map(item => getKbSelectionKey(item))
            );

            let addedCount = 0;
            filteredKbAppList.value.forEach((kb) => {
                const key = getKbSelectionKey(kb);
                if (selectedKeys.has(key)) {
                    return;
                }
                selectedKbAppItems.value.push({ name: kb.name, type: kb.type });
                selectedKeys.add(key);
                addedCount += 1;
            });

            if (addedCount === 0) {
                ElMessage.info('当前搜索结果已全部选中');
                return;
            }

            ElMessage.success(`已选中当前结果中的 ${addedCount} 个知识库`);
        };

        const clearAllFilteredKbAppsSelection = () => {
            if (filteredKbAppList.value.length === 0) {
                ElMessage.warning('当前没有可取消的知识库');
                return;
            }

            const filteredKeys = new Set(
                filteredKbAppList.value.map(kb => getKbSelectionKey(kb))
            );
            const originalLength = selectedKbAppItems.value.length;

            selectedKbAppItems.value = selectedKbAppItems.value.filter(
                item => !filteredKeys.has(getKbSelectionKey(item))
            );

            const removedCount = originalLength - selectedKbAppItems.value.length;
            if (removedCount === 0) {
                ElMessage.info('当前结果中没有已选中的知识库');
                return;
            }

            ElMessage.success(`已取消当前结果中的 ${removedCount} 个知识库`);
        };

        const saveKbAppSelection = async () => {
            isSavingKbApp.value = true;
            try {
                const res = await axios.post('/project/save-kbs', {
                    projectPath: projectPath.value,
                    selectedKbs: selectedKbAppItems.value
                });
                
                if (res.data.status === 'success') {
                    ElMessage.success("知识库配置已保存");
                    showKbAppDialog.value = false;
                } else {
                    ElMessage.error(res.data.message);
                }
            } catch (e) {
                console.error(e);
                ElMessage.error("保存失败");
            } finally {
                isSavingKbApp.value = false;
            }
        };

        // Helper for UI
        const getKbColor = (type) => {
            const map = {
                'coding_rule': '#409EFF',
                'history_issue': '#E6A23C',
                'align': '#67C23A',
                'typical_case': '#9B59B6',
                'checklist': '#F39C12',
                'other': '#909399'
            };
            return map[normalizeKbType(type)] || '#909399';
        };
        
        const getKbTypeName = (type) => {
            const map = {
                'coding_rule': '编码规则',
                'history_issue': '历史问题',
                'align': '历史对齐',
                'typical_case': '典型案例',
                'checklist': '必查清单',
                'other': '其他'
            };
            const normalizedType = normalizeKbType(type);
            return map[normalizedType] || normalizedType || '未知';
        };

        const parseLocalDateTime = (value) => {
            if (!value) return null;
            if (value instanceof Date) {
                return Number.isNaN(value.getTime()) ? null : value;
            }

            const raw = String(value).trim();
            const localMatch = raw.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?$/);
            if (localMatch) {
                const [, year, month, day, hour, minute, second = '0'] = localMatch;
                return new Date(
                    Number(year),
                    Number(month) - 1,
                    Number(day),
                    Number(hour),
                    Number(minute),
                    Number(second)
                );
            }

            const parsed = new Date(raw);
            return Number.isNaN(parsed.getTime()) ? null : parsed;
        };
        
        // Format time helper (duplicate from welcome.js but needed here)
        const formatRelativeTime = (isoString) => {
            if (!isoString) return '未知时间';
            const now = new Date();
            const past = parseLocalDateTime(isoString);
            if (!past) return '未知时间';
            const diffInSeconds = Math.floor((now - past) / 1000);
            if (diffInSeconds < 60) return '刚刚';
            const diffInMinutes = Math.floor(diffInSeconds / 60);
            if (diffInMinutes < 60) return `${diffInMinutes}分钟前`;
            const diffInHours = Math.floor(diffInMinutes / 60);
            if (diffInHours < 24) return `${diffInHours}小时前`;
            const diffInDays = Math.floor(diffInHours / 24);
            return `${diffInDays}天前`;
        };
        
        // 右侧侧边栏视图模式
        const rightSidebarMode = ref('alignment'); // 'alignment' | 'block'
        const blockType = ref('doc'); // 'doc' | 'code'
        const isRightSidebarControlsCollapsed = ref(false);
        const batchSelectionMode = ref(false);
        const batchDeleting = ref(false);
        const selectedBatchAlignments = ref([]);
        const selectedBatchBlocks = ref([]);

        // 计算属性：当前显示的块列表
        const displayedBlocks = computed(() => {
            return (blockType.value === 'doc' ? docBlocks.value : codeBlocks.value).filter(Boolean);
        });

        const getBatchBlockKey = (block, type = blockType.value) => {
            if (block?.id !== undefined && block?.id !== null && block?.id !== '') {
                return `${type}:id:${block.id}`;
            }
            if (type === 'doc') {
                return `doc:${block?.filename || block?.documentId || ''}:${block?.start}:${block?.end}`;
            }
            const lineRange = Array.isArray(block?.range) ? block.range : [block?.startLine, block?.endLine];
            return `code:${block?.file || block?.filename || block?.documentId || ''}:${lineRange[0]}:${lineRange[1]}`;
        };
        const isBatchAlignmentSelected = alignment => selectedBatchAlignments.value.some(item => item.id === alignment.id);
        const isBatchBlockSelected = block => selectedBatchBlocks.value.some(item => getBatchBlockKey(item) === getBatchBlockKey(block));
        const allPageAlignmentsSelected = computed(() =>
            sidebarAlignments.value.length > 0 && sidebarAlignments.value.every(isBatchAlignmentSelected)
        );
        const somePageAlignmentsSelected = computed(() =>
            sidebarAlignments.value.some(isBatchAlignmentSelected) && !allPageAlignmentsSelected.value
        );
        const allPageBlocksSelected = computed(() =>
            displayedBlocks.value.length > 0 && displayedBlocks.value.every(isBatchBlockSelected)
        );
        const somePageBlocksSelected = computed(() =>
            displayedBlocks.value.some(isBatchBlockSelected) && !allPageBlocksSelected.value
        );

        const clearBatchSelection = () => {
            selectedBatchAlignments.value = [];
            selectedBatchBlocks.value = [];
        };
        const toggleBatchSelectionMode = () => {
            batchSelectionMode.value = !batchSelectionMode.value;
            clearBatchSelection();
        };
        const toggleBatchAlignment = alignment => {
            const items = [...selectedBatchAlignments.value];
            const index = items.findIndex(item => item.id === alignment.id);
            if (index === -1) items.push(alignment);
            else items.splice(index, 1);
            selectedBatchAlignments.value = items;
        };
        const toggleBatchBlock = block => {
            const key = getBatchBlockKey(block);
            const items = [...selectedBatchBlocks.value];
            const index = items.findIndex(item => getBatchBlockKey(item) === key);
            if (index === -1) items.push(block);
            else items.splice(index, 1);
            selectedBatchBlocks.value = items;
        };
        const toggleSelectAllPageAlignments = () => {
            const pageIds = new Set(sidebarAlignments.value.map(item => item.id));
            if (allPageAlignmentsSelected.value) {
                selectedBatchAlignments.value = selectedBatchAlignments.value.filter(item => !pageIds.has(item.id));
                return;
            }
            const merged = new Map(selectedBatchAlignments.value.map(item => [item.id, item]));
            sidebarAlignments.value.forEach(item => merged.set(item.id, item));
            selectedBatchAlignments.value = [...merged.values()];
        };
        const toggleSelectAllPageBlocks = () => {
            const pageKeys = new Set(displayedBlocks.value.map(item => getBatchBlockKey(item)));
            if (allPageBlocksSelected.value) {
                selectedBatchBlocks.value = selectedBatchBlocks.value.filter(item => !pageKeys.has(getBatchBlockKey(item)));
                return;
            }
            const merged = new Map(selectedBatchBlocks.value.map(item => [getBatchBlockKey(item), item]));
            displayedBlocks.value.forEach(item => merged.set(getBatchBlockKey(item), item));
            selectedBatchBlocks.value = [...merged.values()];
        };
        
        
        // 对左侧视图中，单个文件的删除
        const removeFile = async (path, fileName, fileType, nodeType = 'file') => {
            const isDirectory = nodeType === 'directory';
            try {
                await ElMessageBox.confirm(
                    isDirectory
                        ? `确定删除目录 "${fileName}" 吗？目录中的所有${fileType === 'doc' ? '需求文档' : '代码文件'}都会被递归删除。`
                        : `确定删除${fileType === 'doc' ? '需求文档' : '代码文件'} "${fileName}" 吗？`,
                    isDirectory ? '删除目录' : '删除文件',
                    {
                        confirmButtonText: '删除',
                        cancelButtonText: '取消',
                        type: 'warning',
                        confirmButtonClass: 'el-button--danger'
                    }
                );
            } catch (error) {
                if (error === 'cancel' || error === 'close') return;
                ElMessage.error("删除确认失败: " + error.message);
                return;
            }
            // const tmpSelectedDocFile = selectedDocFile.value
            try {
                const response = await axios.get(`/project/file-remove?path=${encodeURIComponent(projectPath.value)}&filename=${encodeURIComponent(path)}&type=${fileType}&node_type=${nodeType}`);
                if (response.data.status !== 'success') {
                    ElMessage.warning(response.data.message);
                    return;
                }

                const isSelectedDocAffected = fileType === 'doc' && selectedDocFile.value &&
                    (selectedDocFile.value === path || selectedDocFile.value.startsWith(`${path}/`));
                const isSelectedCodeAffected = fileType === 'code' && selectedCodeFile.value &&
                    (selectedCodeFile.value === path || selectedCodeFile.value.startsWith(`${path}/`));

                if (isSelectedDocAffected) {
                    selectedDocFile.value = '';
                    selectedDocContent.value = '';
                    selectedDocRawContent.value = '';
                    docPageRanges.value = [];
                    currentDocPage.value = 1;
                }

                if (isSelectedCodeAffected) {
                    selectedCodeFile.value = '';
                    selectedCodeContent.value = '';
                    selectedCodeRawContent.value = '';
                    codePageRanges.value = [];
                    currentCodePage.value = 1;
                    codePageStartLine.value = 1;
                }

                await fetchProjectMetadata();
                if (fileType === 'doc') {
                    await loadAndRenderDocBlocks(true);
                } else {
                    await loadAndRenderCodeBlocks(true);
                }
                removealldocRange(fileName)

                ElMessage.success(`${isDirectory ? '目录' : '文件'} "${fileName}" 删除成功`);
            } catch (error) {
                ElMessage.error("删除失败: " + error.message);
            }
        };
		
        const codeFileLines = ref({});
        const codeScale = ref(0);

        // 流程图相关状态
        const currentFlowchart = ref(null);
        const isGeneratingFlowchart = ref(false);
        const flowchartError = ref(null);
        
        // 需求反生成相关状态
        const currentReverseRequirement = ref(null);
        const isGeneratingReverse = ref(false);
        const reverseError = ref(null);
        const isViewingFlowchart = ref(false);
		let reverseRequestSeq = 0;

        // 进度显示相关状态
        const showProgress = ref(false);
        const progressTitle = ref('');
        const currentProcessingFile = ref('');
        const progressCurrent = ref(0);
        const progressTotal = ref(0);
        const progressPercentage = computed(() => {
            if (progressTotal.value === 0) return 0;
            return (progressCurrent.value / progressTotal.value) * 100;
        });
        

        /***********************
         * 文件加载相关方法
         ***********************/
        // 存储所有文档的对齐数据
        //const allAlignments = ref({});

        // 监听对齐数据变化，更新高亮
        watch(alignmentResults, async () => {
            if (selectedDocFile.value) {
                await loadAndRenderDocBlocks(false);
            }
            if (selectedCodeFile.value) {
                await loadAndRenderCodeBlocks(false);
            }
        }, { deep: true });

        let sidebarAlignmentEpoch=0,sidebarBlocksEpoch=0;
        const fetchAlignmentSidebarPage = async () => {
            const epoch=++sidebarAlignmentEpoch;
            if (!projectPath.value) return;
//            if (resetPage) alignmentPage.value = 1;

            if (statusFilters.value.length === 0) {
                sidebarAlignmentItems.value = [];
                alignmentTotal.value = 0;
                return;
            }

            try {
                const urlParams = new URLSearchParams(window.location.search);
                const projectId = urlParams.get('project_id');
                const response = await axios.get('/project/alignments', {
                    params: {
                        path: projectPath.value,
                        project_id: projectId,
                        page: alignmentPage.value,
                        page_size: alignmentPageSize.value,
                        view_mode: viewMode.value,
                        selected_doc_file: selectedDocFile.value || '',
                        selected_code_file: selectedCodeFile.value || '',
                        status_filters: statusFilters.value.join(','),
                        include_code_review: alignType.value === 'code2req' ? 'reviewed_only' : 0,
                        align_type: alignType.value,
                        keyword: alignmentSearchKeyword.value
                    }
                });

                if(epoch!==sidebarAlignmentEpoch)return;
                if (response.data.status === 'success') {
                    sidebarAlignmentItems.value = response.data.data || [];
                    alignmentTotal.value = response.data.total;

                } else {
                    sidebarAlignmentItems.value = [];
                    alignmentTotal.value = 0;
                }
            } catch (error) {
                if(epoch!==sidebarAlignmentEpoch)return;
                console.error('获取对齐分页数据出错:', error);
                sidebarAlignmentItems.value = [];
                alignmentTotal.value = 0;
            }
        };

        // 搜索对齐数据
        const alignmentSearchKeyword = ref('');
        let alignmentSearchTimer = null;

        // 输入防抖 300ms, 自动搜索
        const handleAlignmentSearch = () => {
          clearTimeout(alignmentSearchTimer);
          alignmentSearchTimer = setTimeout(() => {
            alignmentPage.value = 1; // 搜索时回到第一页
            fetchAlignmentSidebarPage();
          }, 300);
        };

        const alignHandleSizeChange = (val) => {

            alignmentPageSize.value = val
            alignmentPage.value = 1
            fetchAlignmentSidebarPage()
        }

        const alignHandleCurrentChange = (val) => {
            alignmentPage.value = val
            fetchAlignmentSidebarPage()
        }

        const fetchSidebarBlocksPage = async (resetPage = false) => {
            const epoch=++sidebarBlocksEpoch;
            if (!projectPath.value) return;
            const urlParams = new URLSearchParams(window.location.search);
            const projectId = urlParams.get('project_id');
            const isDoc = blockType.value === 'doc';
            const pageRef = isDoc ? docBlockPage : codeBlockPage;
            const pageSizeRef = isDoc ? docBlockPageSize : codeBlockPageSize;
            const totalRef = isDoc ? docBlockTotal : codeBlockTotal;
            const targetRef = isDoc ? docBlocks : codeBlocks;
            const currentFile = isDoc ? selectedDocFile.value : selectedCodeFile.value;

            try {
                blockLoading.value = true;
                const endpoint = isDoc ? '/api/get-doc-blocks' : '/api/get-code-blocks';
                const response = await axios.get(endpoint, {
                    params: {
                        projectPath: projectPath.value,
                        project_id: projectId,
                        page: pageRef.value,
                        page_size: pageSizeRef.value,
                        filename: viewMode.value === 'current' ? currentFile : ''
                    }
                });

                if(epoch!==sidebarBlocksEpoch)return;
                if (response.data.status === 'success') {
                    targetRef.value = response.data.data || [];
                    totalRef.value = response.data.total

                } else {
                    targetRef.value = [];
                    totalRef.value = 0;
                }
            } catch (error) {
                if(epoch!==sidebarBlocksEpoch)return;
                console.error('获取块分页数据失败:', error);
                targetRef.value = [];
                totalRef.value = 0;
            } finally {
                if(epoch===sidebarBlocksEpoch)blockLoading.value = false;
            }
        };

        const blockCurrentPage = computed({
            get: () => blockType.value === 'doc' ? docBlockPage.value : codeBlockPage.value,
            set: (val) => {
                if (blockType.value === 'doc') {
                    docBlockPage.value = val;
                } else {
                    codeBlockPage.value = val;
                }
            }
        })

        const blockCurrentPageSize = computed({
            get: () => blockType.value === 'doc' ? docBlockPageSize.value : codeBlockPageSize.value,
            set: (val) => {
                if (blockType.value === 'doc') {
                    docBlockPageSize.value = val;
                } else {
                    codeBlockPageSize.value = val;
                }
            }
        })

        const blockCurrentTotal = computed(() => {
            return blockType.value === 'doc' ? docBlockTotal.value : codeBlockTotal.value
        })

        const blockHandleSizeChange = (val) => {

            const isDoc = blockType.value === 'doc';
            const pageRef = isDoc ? docBlockPage : codeBlockPage;
            const pageSizeRef = isDoc ? docBlockPageSize : codeBlockPageSize;
            pageSizeRef.value = val
            pageRef.value = 1
            fetchSidebarBlocksPage()
        }

        const blockHandleCurrentChange = (val) => {
            const isDoc = blockType.value === 'doc';
            const pageRef = isDoc ? docBlockPage : codeBlockPage;
            pageRef.value = val
            fetchSidebarBlocksPage()
        }
         
        // 加载并渲染需求分解块
        const highlightFetchEpoch={doc:0,code:0};
        const refreshPaneHighlights = async (type, reload = true) => {
            const file = type === 'doc' ? selectedDocFile.value : selectedCodeFile.value;
            if (!projectPath.value || !file) return;
            const epoch = sourceLoadEpoch[type], highlightEpoch=++highlightFetchEpoch[type];
            try {
                const response = await axios.get(`/api/get-${type}-blocks`, { params: {
                    projectPath: projectPath.value, project_id: new URLSearchParams(location.search).get('project_id'), filename: file,
                }});
                if (highlightEpoch!==highlightFetchEpoch[type] || sourceLoadEpoch[type] !== epoch || file !== (type === 'doc' ? selectedDocFile.value : selectedCodeFile.value)) return;
                const source = await ensureCurrentRawFileContent(type);
                if (highlightEpoch!==highlightFetchEpoch[type] || sourceLoadEpoch[type] !== epoch) return;
                const context = sourceContexts.get(type + ':' + file);
                if (!context) return;
                const blocks = response.data.status === 'success' ? response.data.data || [] : [];
                if (type === 'doc') currentDocBlocksForHighlight.value = blocks;
                else currentCodeBlocksForHighlight.value = blocks;
                const records = []; let blocked = 0;
                const add = (value, extra) => {
                    if ((value.filename || value.file || value.documentId) !== file) return;
                    const checked = adaptSourceRange(value,source,context,{kind:type});
                    if (!checked.status.startsWith('verified')) { blocked++; return; }
                    records.push({...checked.value,...extra});
                };
                blocks.forEach(block => add(block,{id:`block:${block.id}`,kind:'block',label:block.name || '未命名块',block}));
                for (const alignment of alignmentResults.value || []) {
                    const review = Number(alignment.is_code_review ?? alignment.isCodeReview ?? 0) === 1;
                    if (!review && !shouldRenderAlignmentAsAlignedBlock(alignment)) continue;
                    (alignment[type+'Ranges'] || []).forEach((range,index) => add(range,{
                        id:`alignment:${alignment.id}:${index}`,kind:review?'review':'alignment',alignmentId:alignment.id,
                        label:alignment.name || alignment.id,alignment,rangeIndex:index,
                    }));
                }
                renderingRangeWarnings.value = {...renderingRangeWarnings.value,[type]:blocked};
                const c = controllerFor(type); c?.setRecords(records);
                const focus = paneFocus[type];
                if (focus && focus.file === file) c?.setFocus([focus]);
            } catch (error) { console.error('加载范围失败:',error); }
        };
        const loadAndRenderDocBlocks = (reload=true) => refreshPaneHighlights('doc',reload);
        const loadAndRenderCodeBlocks = (reload=true) => refreshPaneHighlights('code',reload);
        const getOffsetsFromLineRange = (content,startLine,endLine) => lineRangeToOffsets(content,Number(startLine),Number(endLine));

        const refreshBlocks = async () => {
             await fetchSidebarBlocksPage(true);
             if (selectedDocFile.value) await loadAndRenderDocBlocks(true);
             if (selectedCodeFile.value) await loadAndRenderCodeBlocks(true);
             ElMessage.success('块列表已刷新');
        };

        const handleDeleteBlock = async (block) => {
            if (!projectPath.value) return;
            
            try {
                const urlParams = new URLSearchParams(window.location.search);
                const projectId = urlParams.get('project_id');
                const response = await axios.post('/api/delete-block', {
                    projectPath: projectPath.value,
                    blockType: blockType.value,
                    blockData: block,
                    project_id: projectId
                });
                
                if (response.data.status === 'success') {
                    ElMessage.success(response.data.message);
                    // Refresh blocks
                    if (blockType.value === 'doc') {
                        await loadAndRenderDocBlocks(true);
                    } else {
                        await loadAndRenderCodeBlocks(true);
                    }
                    await fetchSidebarBlocksPage(false);
                    await fetchAlignments();
                    await fetchAlignmentSidebarPage();
                } else {
                    ElMessage.warning(response.data.message);
                }
            } catch (error) {
                console.error("删除块失败:", error);
                ElMessage.error("删除失败: " + error.message);
            }
        };
        
        const refreshAfterBatchDelete = async () => {
            clearLinkedAll();
            alignmentNavigationEpoch++;
            currentSelectedAlignmentId.value = null;
            currentSelectedBlockIndex.value = -1;
            await fetchAllAlignments();
            await fetchAlignments();
            await fetchAlignmentSidebarPage();
            if (sidebarAlignmentItems.value.length === 0 && alignmentPage.value > 1) {
                alignmentPage.value -= 1;
                await fetchAlignmentSidebarPage();
            }
            await fetchSidebarBlocksPage(false);
            const activeBlockPage = blockType.value === 'doc' ? docBlockPage : codeBlockPage;
            if (displayedBlocks.value.length === 0 && activeBlockPage.value > 1) {
                activeBlockPage.value -= 1;
                await fetchSidebarBlocksPage(false);
            }
            if (selectedDocFile.value) await loadAndRenderDocBlocks(true);
            if (selectedCodeFile.value) await loadAndRenderCodeBlocks(true);
            await refreshStatsData({ silent: true });
        };
        const deleteSelectedAlignments = async () => {
            const selected = [...selectedBatchAlignments.value];
            if (!selected.length || batchDeleting.value) return;
            try {
                await ElMessageBox.confirm(
                    `确定删除选中的 ${selected.length} 条对齐关系吗？关联的问题单也会一并删除。`,
                    '批量删除对齐关系',
                    {
                        confirmButtonText: '删除',
                        cancelButtonText: '取消',
                        type: 'warning',
                        confirmButtonClass: 'el-button--danger'
                    }
                );
                batchDeleting.value = true;
                const projectId = new URLSearchParams(window.location.search).get('project_id');
                const response = await axios.post('/api/batch-delete-alignments', {
                    projectPath: projectPath.value,
                    project_id: projectId,
                    alignmentIds: selected.map(item => item.id)
                });
                if (response.data.status !== 'success') throw new Error(response.data.message || '批量删除失败');
                selectedBatchAlignments.value = [];
                await refreshAfterBatchDelete();
                ElMessage.success(response.data.message || `已删除 ${selected.length} 条对齐关系`);
            } catch (error) {
                if (error === 'cancel' || error === 'close') return;
                ElMessage.error(`批量删除失败：${error.response?.data?.message || error.message}`);
            } finally {
                batchDeleting.value = false;
            }
        };
        const deleteSelectedBlocks = async () => {
            const selected = [...selectedBatchBlocks.value];
            if (!selected.length || batchDeleting.value) return;
            const typeLabel = blockType.value === 'doc' ? '需求块' : '代码块';
            try {
                await ElMessageBox.confirm(
                    `确定删除选中的 ${selected.length} 个${typeLabel}吗？涉及的对齐关系会同步更新或删除。`,
                    `批量删除${typeLabel}`,
                    {
                        confirmButtonText: '删除',
                        cancelButtonText: '取消',
                        type: 'warning',
                        confirmButtonClass: 'el-button--danger'
                    }
                );
                batchDeleting.value = true;
                const projectId = new URLSearchParams(window.location.search).get('project_id');
                const response = await axios.post('/api/batch-delete-blocks', {
                    projectPath: projectPath.value,
                    project_id: projectId,
                    blockType: blockType.value,
                    blocks: selected
                });
                if (response.data.status !== 'success') throw new Error(response.data.message || '批量删除失败');
                selectedBatchBlocks.value = [];
                await refreshAfterBatchDelete();
                ElMessage.success(response.data.message || `已删除 ${selected.length} 个${typeLabel}`);
            } catch (error) {
                if (error === 'cancel' || error === 'close') return;
                ElMessage.error(`批量删除失败：${error.response?.data?.message || error.message}`);
            } finally {
                batchDeleting.value = false;
            }
        };
        
        let alignmentFetchEpoch=0;
        const fetchAlignments = async () => {
            const epoch=++alignmentFetchEpoch;
            if (!projectPath.value) return;

            try {
                const urlParams = new URLSearchParams(window.location.search);
                const projectId = urlParams.get('project_id');
                const response = await axios.get('/project/alignments', {
                    params: {
                        path: projectPath.value,
                        project_id: projectId,
                        view_mode: 'current',
                        selected_doc_file: selectedDocFile.value || '',
                        selected_code_file: selectedCodeFile.value || ''
                    }
                });
                if(epoch!==alignmentFetchEpoch)return;
                if (response.data.status === 'success' && response.data.data) {
                    alignmentResults.value = Object.values(response.data.data || {});
                } else {
                    alignmentResults.value = [];
                    ElMessage.warning(response.data.message || '获取对齐关系失败');
                }
            } catch (error) {
                if(epoch!==alignmentFetchEpoch)return;
                console.error('获取对齐关系出错:', error);
                alignmentResults.value = [];
                ElMessage.error('获取对齐关系出错: ' + error.message);
            }
        };

        const fetchAlignmentById = async (alignmentId) => {
            if (!alignmentId || !projectPath.value) return null;
            const existing = (alignmentResults.value || []).find(item => item.id === alignmentId) ||
                (sidebarAlignmentItems.value || []).find(item => item.id === alignmentId) ||
                (filteredAlignments.value || []).find(item => item.id === alignmentId);
            //console.log(existing)
            //if (existing) return existing;

            try {
                const response = await axios.get('/project/alignment-by-id', {
                    params: {
                        path: projectPath.value,
                        id: alignmentId,
                        project_id: new URLSearchParams(window.location.search).get('project_id')
                    }
                });

                if (response.data.status === 'success') {
                    return response.data.data || null;
                }
            } catch (error) {
                console.error('按 ID 获取对齐关系失败:', error);
            }
            return null;
        };

        // ***********新的结果导出改成异步***********
        //轮询配置
        const EXPORT_POLL_INTERVAL = 2000;      //轮询间隔 2s
		const EXPORT_POLL_MAX_COUNT = 60*100;   //最大轮询此时，防超时

		const exportPollTimer = ref(null);
		const exportPollCount = ref(0);

		const startExporPolling = (taskId) => {
		    if (exportPollTimer.value) return;

		    exportPollCount.value = 0

		    exportPollTimer.value = setInterval(async () => {
		        exportPollCount.value++
		        // if (exportPollCount.value >= EXPORT_POLL_MAX_COUNT) {
		        //     stopExportPolling()
                //     ElMessage.error('导出任务超时')
                //     return
                // }

		        try {
		            const response = await axios.get('/project/export-tasks', {
		                params: { project_id: getProjectId(), is_result: 1}
                    })

                    if (response.data.status !== 'success') return

                    const tasks = response.data.data || []

                    const task = taskId
                        ? tasks.find(t => t.task_id === taskId)
                        : tasks[tasks.length - 1]

                    if (!task) return

                    if (task.status === 'success') {
                        stopExportPolling()
                        ElMessage.success('导出成功， 正在下载文件')
                        handleDownload(task.filename, { is_result: 1 })
                        return
                    }

                    if (task.status === 'failure') {
                        stopExportPolling()
                        ElMessage.error('导出失败： ' + (task.error_msg || '未知错误'))
                        return
                    }
                } catch (error) {
                    ElMessageBox.alert('网络发生波动，请重新发起任务!', '提示', {
                            confirmButtonText: '知道了',
                            type: 'error'
                    });
		        }
            }, EXPORT_POLL_INTERVAL)
        };

        const stopExportPolling = () => {
		    if (exportPollTimer.value) {
		        clearInterval(exportPollTimer.value)
                exportPollTimer.value = null
            }
        };

        const exportConfirmedAlignments = async () => {
            if (!projectPath.value) {
                ElMessage.warning('请先选择项目路径！');
                return;
            }

            try {
                const urlParams = new URLSearchParams(window.location.search)
                const projectId = urlParams.get('project_id')
                const secretLevel =  urlParams.get('secretLevel')

                const response = await axios({
                  method: 'GET',
                  url: `/project/export?path=${encodeURIComponent(projectPath.value)}&project_id=${projectId}&secret_level=${secretLevel}`,
                })

                if (response.data.status !== 'success') {
                    ElMessage.error(response.data.message || '导出任务创建失败')
                    return
                }

                const taskId = response.data.task_id
                            || response.data.data?.task.id
                            || null

                ElMessage.success('导出任务已创建， 正在生成文件...')
                startExporPolling(taskId)

            } catch (error) {
                console.error('导出流程失败： ', error)
                ElMessage.error(`导出失败：${error.response?.message || error.message}`)
            }
        };

        const exportResults = async () => {
		  try {
			// 1. 弹出确认框
			await ElMessageBox.confirm(
			  '确定要导出结果吗？',
			  '导出确认',
			  {
				confirmButtonText: '确定',
				cancelButtonText: '取消',
				type: 'info'
			  }
			)

			// 2. 创建导出任务并自动轮询下载（文件由服务器异步生成）
			await exportConfirmedAlignments()

		  } catch (error) {
			if (error !== 'cancel') {
			  ElMessage.error('导出取消或失败：' + error.message)
			} else {
			  ElMessage.info('已取消导出')
			}
		  }
		};

        // 以下两个函数exportResults_old，exportConfirmedAlignments_old弃用，改成上面异步结构
        // 导出结果功能
		// 接口已改为从SQLite读取数据
		const exportResults_old = async () => {
		  try {
			// 1. 弹出确认框（参考 confirmExport 的确认逻辑）
			await ElMessageBox.confirm(
			  '确定要导出结果吗？',
			  '导出确认',
			  {
				confirmButtonText: '确定',
				cancelButtonText: '取消',
				type: 'info'
			  }
			);

			// 2. 调用核心导出函数（参考 exportConfirmedIssues 逻辑）
			const exportfilename = await exportConfirmedAlignments();
            //console.log(exportfilename)
            
            //删除临时文件
            if (!exportfilename) return;
            const res = await axios.post('/project/delete-export-files', {
               filename: exportfilename
            });
            
            
		  } catch (error) {
			if (error !== 'cancel') {
			  ElMessage.error('导出取消或失败：' + error.message);
			} else {
			  ElMessage.info('已取消导出');
			}
		  }
		};

		const exportConfirmedAlignments_old = async () => {
		  if (!projectPath.value) {
			ElMessage.warning('请先选择项目路径！');
			return;
		  }

		  try {
		    const urlParams = new URLSearchParams(window.location.search);
            const projectId = urlParams.get('project_id');
            const secretLevel =  urlParams.get('secretLevel');

			// 步骤1：调用后端获取文件流
			const response = await axios({
			  method: 'GET',
			  url: `/project/export?path=${encodeURIComponent(projectPath.value)}&project_id=${projectId}&secret_level=${secretLevel}`,
			  responseType: 'blob',
			  timeout: 30000
			});
			const contentType = response.headers['content-type'];
			if (contentType && contentType.includes('application/json')){
			    const text = await response.data.text();
			    const json = JSON.parse(text);

			    if (json.status === 'warning' || json.status === 'error'){
			        ElMessage.warning(json.message);
			        return;
			    }
			}
            
            // 获取 Content-Disposition 头
            const contentDisposition = response.headers['content-disposition'];

            // 从 content-disposition 中提取文件名
            let filename = 'download.docx'; // 默认名
            if (contentDisposition) {
              const filenameMatch = contentDisposition.match(/filename="(.+?)"/);
              if (filenameMatch) {
                filename = filenameMatch[1];
              } else {
                const filenameMatch2 = contentDisposition.match(/filename\*?=(?:UTF-8''|'')(.+)/);
                if (filenameMatch2) {
                  filename = decodeURIComponent(filenameMatch2[1]);
                }
              }
            }
            //console.log(filename)
            
			// ========== 核心：仅保留Electron原生文件夹选择窗口（无上传、无输入） ==========
			let selectedFolder = '';
			// 仅在Electron环境下弹出原生文件夹选择窗口（可视化选文件夹）
			if (window.require) {
			  try {
				// 引入Electron对话框模块（核心：弹出系统原生文件夹选择窗口）
				const electron = window.require('electron');
				const dialog = electron.remote?.dialog || electron.dialog;
				
				// 弹出「选择文件夹」窗口（系统原生，可视化选择）
				const dialogResult = await dialog.showOpenDialog({
				  title: '选择Excel导出文件夹', // 窗口标题
				  properties: ['openDirectory', 'createDirectory'], // 仅选文件夹 + 允许新建文件夹
				  defaultPath: process.cwd() // 默认打开当前目录（可选）
				});

				// 处理取消选择
				if (dialogResult.canceled || dialogResult.filePaths.length === 0) {
				  ElMessage.info('已取消选择导出文件夹');
				  return filename;
				}

				// 获取选中的文件夹路径（可视化选择的结果）
				selectedFolder = dialogResult.filePaths[0];
			  } catch (err) {
				ElMessage.error('打开文件夹选择窗口失败：' + err.message);
				return;
			  }
			} else { // 我们的平台走这个流程
			  // 非Electron环境提示（无原生窗口，仅告知）
			  //ElMessage.warning('当前环境不支持文件夹选择窗口，将自动下载文件');

			  const link = document.createElement('a');
			  link.href = URL.createObjectURL(response.data);
			  link.download = `结果_${new Date().getTime()}(${SECRET_LEVEL_EXTENSION_MAP[secretLevel]}).docx`;
			  link.click();
			  URL.revokeObjectURL(link.href);
			  return filename;
			}

			// 步骤2：将文件写入选中的文件夹（无上传，纯保存）
			const fs = window.require('fs');
			const path = window.require('path');
			// 拼接完整保存路径：选中的文件夹 + 自定义文件名
			const excelSavePath = path.join(selectedFolder, `导出结果_${new Date().getTime()}(${SECRET_LEVEL_EXTENSION_MAP[secretLevel]}).docx`);
			
			// 把后端返回的文件流写入选中的文件夹
			const buffer = Buffer.from(await response.data.arrayBuffer());

			fs.writeFile(excelSavePath, buffer, (writeErr) => {

			  if (writeErr) {
				ElMessage.error(`结果保存失败：${writeErr.message}`);
			  } else {
				ElMessage.success(`结果已成功导出至：${excelSavePath}`);
			  }
			});

            return filename;
            

		  } catch (error) {
			console.error('导出流程失败：', error);
			ElMessage.error(`导出失败：${error.response?.data?.message || error.message}`);
		  }
		};
        

        /***********************
         * Markdown渲染功能
         ***********************/
        const editorRefs = reactive({});
        const editStates = reactive(new Map());


        const getEditState = (index) => {
            const key = selectedReviewAlignment.value.id + '_' + index;
            if (!editStates.has(key)){
                editStates.set(key, { isEditing: false, editingContent: ''});
            }
            return editStates.get(key);
        };


        const saveDocRangeContent = async (rangeItem, id, index) => {
            const project_id = urlParams.get('project_id');
            try {
                // 1. 必须用 POST, 参数放 data 走 JSON 请求体(axios 会自动设置 Content-Type: application/json)
                const response = await axios.post('/api/detail/updateRequirements', {
                    project_id,
                    file_name: rangeItem.filename,
                    start: rangeItem.start,
                    end: rangeItem.end,
                    new_content: rangeItem.content,
                    alignment_id: id,
                    content_index: index,
                });

                // 2. 后端业务成功约定为 code === 200
                if (response.data && response.data.code === 200) {
                    ElMessage.success(`需求内容更新成功`);
                    console.log('需求内容更新成功:', response.data.msg);
                    return true;
                }

                // 3. 后端返回了非成功 code(理论上不会走到这里, 因为非 2xx 已被 axios 抛异常)
                console.error('需求内容更新失败:', response.data && response.data.msg);
                return false;
            } catch (e) {
                // 4. 400/404/500 等非 2xx 状态会走到这里, 错误信息在 e.response.data.msg
                console.error('需求内容更新失败:', e.response ? e.response.data : e);
                return false;
            }
        };


        const toggleEdit = async (index, rangeItem) => {
            const state = getEditState(index);
            if (!state.isEditing) {
                // 备份
                state.backupCpntent = rangeItem.content;

                state.editingContent = rangeItem.content;
                state.isEditing = true;
                nextTick(() => {
                    const el =  editorRefs[index];
                    if (el) {
                        el.focus();
                        autoResizeTextarea(index);
                    }
                });
            } else {
                if (state.editingContent !== rangeItem.content) {
                    rangeItem.content = state.editingContent;
                    await saveDocRangeContent(rangeItem, selectedReviewAlignment.value.id, index);
                }
                else {
                    ElMessage.warning(`内容未发生变化, 请先编辑内容!`);
                    console.log('内容未变化，未保存')
                }
                state.editingContent = '';
                state.isEditing = false;
            }
        } ;


        const handleRangeInput = (event, index) => {
            getEditState(index).editingContent = event.target.value;
            autoResizeTextarea(index);
        };


        // 切换对象的时候清空状态
        watch(() => selectedReviewAlignment.value, () => {
            editStates.clear();
        });


        const setEditorRef = (el, index) => {
           if (el) {
              editorRefs[index] = el;
           } else {
              delete editorRefs[index];
           }
        };


        const autoResizeTextarea = (index) => {
            const el = editorRefs[index];
            if (!el || !el.style) return;
            el.style.height = 'auto';
            el.style.height = el.scrollHeight + 'px'
        };


        const renderMarkdownWithLatex = content => renderMarkdownSync(content || '');

        const manualDocSelectionContent = computed(() => {
            return renderMarkdownWithLatex(currentSelection.value?.content || '');
        });
        const manualCodeSelectionContent = computed(() => {
            return formatCodeWithLineNumbers(currentSelection.value?.content || '');
        });
        const manualCodeSelectionCounterStart = computed(() => {
            const selectionStartLine = Number(currentSelection.value?.startLine);
            if (Number.isFinite(selectionStartLine) && selectionStartLine > 0) {
                return Math.max(0, selectionStartLine - 1);
            }
            const block = currentCodeSelectionBlock.value;
            const startLine = block?.range?.[0] || block?.startLine || 1;
            return Math.max(0, Number(startLine) - 1);
        });

        const totalDocPages = computed(() => docPageRanges.value.length || 1);
        const totalCodePages = computed(() => codePageRanges.value.length || 1);
        const alignmentTotalPages = computed(() => Math.max(1, Math.ceil(alignmentTotal.value / alignmentPageSize.value)));
        const docBlockTotalPages = computed(() => Math.max(1, Math.ceil(docBlockTotal.value / docBlockPageSize.value)));
        const codeBlockTotalPages = computed(() => Math.max(1, Math.ceil(codeBlockTotal.value / codeBlockPageSize.value)));

        const renderingRangeWarnings = ref({ doc: 0, code: 0 });
        const paneFocus = reactive({ doc:null, code:null });
        const paneNavigationEpoch = { doc:0, code:0 };
        const loadPanePage = async (type,file,page=1) => {
            if (!file) return;
            const epoch = ++sourceLoadEpoch[type];
            sourceLoadAbort[type]?.abort();
            const abort = sourceLoadAbort[type] = new AbortController();
            try {
                const cached=type==='doc'?selectedDocRawContent.value:selectedCodeRawContent.value;
                const response=cached && sourceContexts.has(type+':'+file)
                    ? {data:{status:'success',content:cached}}
                    : await axios.get('/project/file-content',{params:{path:projectPath.value,filename:file,type},signal:abort.signal});
                if (epoch !== sourceLoadEpoch[type] || file !== (type==='doc'?selectedDocFile.value:selectedCodeFile.value)) return;
                if (response.data.status !== 'success') throw new Error(response.data.message || '原文不可用');
                const source=normalizeSource(response.data.content || '',type),context=describeSource(source,{file,projectId:new URLSearchParams(location.search).get('project_id'),type});
                sourceContexts.set(type+':'+file,context);
                let pages;
                if (type === 'doc') pages = getMarkdownPages(source);
                else {
                    pages=[];let start=0, offset=0, count=0;
                    for (const char of source) {offset++;if(char==='\n' && ++count===500){pages.push({start,end:offset});start=offset;count=0;}}
                    if(start<offset || !pages.length)pages.push({start,end:offset});
                }
                const current=Math.max(1,Math.min(Number(page)||1,pages.length));
                const range=pages[current-1];
                const options={context,offsetBase:range.start};
                const html=type==='doc'?renderMarkdownSync(source,{...options,fullSource:source,pageStart:range.start,pageEnd:range.end}):formatCodeWithLineNumbers(createOffsetIndex(source).slice(range.start,range.end),options);
                if(epoch!==sourceLoadEpoch[type])return;
                disposePane(type);
                if(type==='doc') {
                    selectedDocRawContent.value=source;selectedDocContent.value=html;
                    docPageRanges.value=pages;docPage.value=current;currentDocPage.value=current;docTotal.value=pages.length;
                } else {
                    selectedCodeRawContent.value=source;selectedCodeContent.value=html;
                    codePageRanges.value=pages;codePage.value=current;currentCodePage.value=current;codeTotal.value=pages.length;
                    codePageStartLine.value=createOffsetIndex(source).slice(0,range.start).split('\n').length;
                }
                await nextTick();
                if(epoch!==sourceLoadEpoch[type])return;
                controllerFor(type);
                await refreshPaneHighlights(type,false);
                if(epoch===sourceLoadEpoch[type]){if(type==='doc')highlightDocKeyword();else highlightCodeKeyword();}
            } catch(error) {if(!abort.signal.aborted && epoch===sourceLoadEpoch[type])ElMessage.error(`加载文件失败: ${error.message}`);}
        };
        const focusPageInfo = computed(() => Object.fromEntries(['doc','code'].map(type=>{
            const focus=paneFocus[type], file=type==='doc'?selectedDocFile.value:selectedCodeFile.value;
            const pages=type==='doc'?docPageRanges.value:codePageRanges.value;
            const current=type==='doc'?currentDocPage.value:currentCodePage.value;
            const indices=focus?.file===file?pages.flatMap((page,index)=>page.end>focus.start && page.start<focus.end?[index+1]:[]):[];
            return [type,{pages:indices,total:indices.length,position:indices.indexOf(current)+1}];
        })));
        const stepFocusPage = async (type,direction) => {
            const focus=paneFocus[type],state=focusPageInfo.value[type];
            if(!focus || !state.total)return;
            const next=state.position?Math.min(state.total-1,Math.max(0,state.position-1+direction)):direction<0?state.total-1:0;
            const intent=paneNavigationEpoch[type];
            await loadPanePage(type,focus.file,state.pages[next]);
            if(intent===paneNavigationEpoch[type] && paneFocus[type]===focus)controllerFor(type)?.scroll(focus.start,focus.end);
        };
        const fetchDocFiles = () => loadPanePage('doc',selectedDocFile.value,docPage.value);
        const fetchCodeFiles = () => loadPanePage('code',selectedCodeFile.value,codePage.value);
        const docFileHandleCurrentChange = page => {docPage.value=page;return fetchDocFiles();};
        const codeFileHandleCurrentChange = page => {codePage.value=page;return fetchCodeFiles();};
        const renderDocPage = (page=1,file=selectedDocFile.value) => loadPanePage('doc',file,page);
        const renderCodePage = (page=1,file=selectedCodeFile.value) => loadPanePage('code',file,page);
        const ensureCurrentRawFileContent = async type => {
            const file=type==='doc'?selectedDocFile.value:selectedCodeFile.value;
            const target=type==='doc'?selectedDocRawContent:selectedCodeRawContent;
            if(!file)return '';
            if(target.value)return target.value;
            const content=await fetchRawFileContentOnly(file,type);
            if(file===(type==='doc'?selectedDocFile.value:selectedCodeFile.value))target.value=content;
            return content;
        };

        // ========== 通用高亮函数：currentIdx 为当前命中的序号（页内） ==========
        const searchEpoch={doc:0,code:0},searchNavigationEpoch={doc:0,code:0};
        let searchHighlightStyle=null;
        const clearSearchPaint = type => {
            globalThis.CSS?.highlights?.delete(`project-search-${type}`);
            globalThis.CSS?.highlights?.delete(`project-search-current-${type}`);
            document.querySelectorAll(`.source-search-layer[data-type="${type}"]`).forEach(layer=>layer.remove());
        };
        const collectSearchHits = (source,keyword,pages) => {
            const escaped=keyword.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
            const regex=new RegExp(escaped,'gi'),index=createOffsetIndex(source),groups=new Map();
            for(const match of source.matchAll(regex)) {
                const start=index.toCodePoint(match.index),end=index.toCodePoint(match.index+match[0].length);
                let low=0,high=pages.length;
                while(low<high){const middle=(low+high)>>>1;if(pages[middle].end>start)high=middle;else low=middle+1;}
                const page=Math.min(low+1,pages.length || 1);
                if(!groups.has(page))groups.set(page,{page,count:0,ranges:[]});
                const group=groups.get(page);group.count++;group.ranges.push({start,end});
            }
            return [...groups.values()];
        };
        // Source-based search keeps text nodes and KaTeX internals untouched.
        const highlightKeywordInContainer = (containerSelector,keyword,markClass,currentIdx=0) => {
            const type=markClass==='doc-hit'?'doc':'code';clearSearchPaint(type);
            if(!keyword)return 0;
            const container=document.querySelector(containerSelector);
            const root=container?.querySelector('[data-source-rendering="mapped-v2"]');
            if(!root)return 0;
            const page=type==='doc'?currentDocPage.value:currentCodePage.value;
            const group=(type==='doc'?docSearchHits.value:codeSearchHits.value).find(hit=>hit.page===page);
            if(!group)return 0;
            const all=[],current=[];
            group.ranges.forEach((hit,index)=>{
                const ranges=domRangesForSource(root,hit.start,hit.end);
                (index===currentIdx?current:all).push(...ranges);
            });
            if(globalThis.CSS?.highlights && globalThis.Highlight) {
                const normal=new Highlight(...all),active=new Highlight(...current);
                normal.priority=2;active.priority=3;
                CSS.highlights.set(`project-search-${type}`,normal);CSS.highlights.set(`project-search-current-${type}`,active);
                if(!searchHighlightStyle) {
                    searchHighlightStyle=document.createElement('style');
                    searchHighlightStyle.textContent=['doc','code'].map(t=>`::highlight(project-search-${t}){background:#ffe58f}::highlight(project-search-current-${t}){background:#ffa940}`).join('');
                    document.head.append(searchHighlightStyle);
                }
            } else {
                const bounds=root.getBoundingClientRect(),layer=document.createElement('div'),seen=new Set();
                layer.className='source-search-layer';layer.dataset.type=type;
                layer.style.cssText='position:absolute;inset:0;pointer-events:none;z-index:3;mix-blend-mode:multiply';
                for(const [ranges,color] of [[all,'#ffe58f'],[current,'#ffa940']])for(const range of ranges)for(const rect of range.getClientRects()) {
                    const key=[rect.left,rect.top,rect.width,rect.height].join(':');if(!rect.width || !rect.height || seen.has(key))continue;seen.add(key);
                    const mark=document.createElement('span');mark.style.cssText=`position:absolute;pointer-events:none;left:${rect.left-bounds.left}px;top:${rect.top-bounds.top}px;width:${rect.width}px;height:${rect.height}px;background:${color}`;layer.append(mark);
                }
                root.append(layer);
            }
            const target=current[0];
            if(target){const bounds=container.getBoundingClientRect(),rect=target.getBoundingClientRect();container.scrollTo({top:Math.max(0,container.scrollTop+rect.top-bounds.top-container.clientHeight/3),behavior:'smooth'});}
            return group.count;
        };

        // ========== doc 搜索 ==========
        const docSearchKeyword = ref('');
        const docSearching = ref(false);
        const docSearchHits = ref([]); // [{page, count}]
        const docHitIndex = ref(-1);   // 当前在 hits 里的第几页
        const docHitMarkIdx = ref(0);  // 当前页内第几处

        // 全局序号：跨页累计
        const docGlobalIdx = computed(() => {
          let n = 0;
          for (let i = 0; i < docHitIndex.value; i++) n += docSearchHits.value[i].count;
          return n + docHitMarkIdx.value;
        });
        const docTotalCount = computed(() => {
          let n = 0;
          for (const h of docSearchHits.value) n += h.count;
          return n;
        });

        const highlightDocKeyword = () => {
          const keyword = docSearchKeyword.value.trim();
          highlightKeywordInContainer('.doc-content-scroll', keyword, 'doc-hit', docHitMarkIdx.value);
        };

        // 跳到 hits 第 idx 页的第 markIdx 处
        const goToDocHit = async (idx, markIdx = 0) => {
          const epoch=searchEpoch.doc,navigation=++searchNavigationEpoch.doc;if(!docSearchHits.value[idx])return;
          docHitIndex.value = idx;
          docHitMarkIdx.value = markIdx;
          const hit = docSearchHits.value[idx];
          await renderDocPage(hit.page, selectedDocFile.value);
          if(epoch!==searchEpoch.doc || navigation!==searchNavigationEpoch.doc)return;
          docPage.value = hit.page
          await nextTick();
          highlightDocKeyword();
        };

        const searchDocContent = async () => {
            const keyword=docSearchKeyword.value.trim(),file=selectedDocFile.value;
            if(!keyword || !file)return;
            const epoch=++searchEpoch.doc;docSearching.value=true;
            try {
                const source=await ensureCurrentRawFileContent('doc');
                if(epoch!==searchEpoch.doc || file!==selectedDocFile.value)return;
                docSearchHits.value=collectSearchHits(source,keyword,docPageRanges.value);
                clearSearchPaint('doc');
                if(docSearchHits.value.length)await goToDocHit(0,0);
                else { docHitIndex.value=-1;docHitMarkIdx.value=0;ElMessage.warning('未找到相关内容'); }
            } catch(error) {if(epoch===searchEpoch.doc)ElMessage.error(`搜索失败：${error.message}`);}
            finally {if(epoch===searchEpoch.doc)docSearching.value=false;}
        };

        // 上一个/下一个：先页内走，走完翻页，末尾循环
        const jumpToDocHit = async (step) => {
          const total = docSearchHits.value.length;
          if (!total) return;
          const hit = docSearchHits.value[docHitIndex.value];
          let newIdx = docHitIndex.value;
          let newMarkIdx = docHitMarkIdx.value + step;

          if (newMarkIdx >= hit.count) {
            newIdx = (newIdx + 1) % total;
            await goToDocHit(newIdx, 0);
          } else if (newMarkIdx < 0) {
            newIdx = (newIdx - 1 + total) % total;
            await goToDocHit(newIdx, docSearchHits.value[newIdx].count - 1);
          } else {
            // 页内移动，不翻页，只移动高亮
            docHitMarkIdx.value = newMarkIdx;
            highlightDocKeyword();
          }
        };

        const resetDocSearch = () => {
          searchEpoch.doc++;searchNavigationEpoch.doc++;docSearching.value=false;clearSearchPaint('doc');
          docSearchHits.value = [];
          docHitIndex.value = -1;
          docHitMarkIdx.value = 0;
        };

        // ========== code 搜索 ==========
        const codeSearchKeyword = ref('');
        const codeSearching = ref(false);
        const codeSearchHits = ref([]);
        const codeHitIndex = ref(-1);
        const codeHitMarkIdx = ref(0);

        const codeGlobalIdx = computed(() => {
          let n = 0;
          for (let i = 0; i < codeHitIndex.value; i++) n += codeSearchHits.value[i].count;
          return n + codeHitMarkIdx.value;
        });
        const codeTotalCount = computed(() => {
          let n = 0;
          for (const h of codeSearchHits.value) n += h.count;
          return n;
        });

        const highlightCodeKeyword = () => {
          const keyword = codeSearchKeyword.value.trim();
          highlightKeywordInContainer('.content-text-code', keyword, 'code-hit', codeHitMarkIdx.value);
        };

        const goToCodeHit = async (idx, markIdx = 0) => {
          const epoch=searchEpoch.code,navigation=++searchNavigationEpoch.code;if(!codeSearchHits.value[idx])return;
          codeHitIndex.value = idx;
          codeHitMarkIdx.value = markIdx;
          const hit = codeSearchHits.value[idx];
          await renderCodePage(hit.page, selectedCodeFile.value);
          if(epoch!==searchEpoch.code || navigation!==searchNavigationEpoch.code)return;
          codePage.value = hit.page;
          await nextTick();
          highlightCodeKeyword();
        };

        const searchCodeContent = async () => {
            const keyword=codeSearchKeyword.value.trim(),file=selectedCodeFile.value;
            if(!keyword || !file)return;
            const epoch=++searchEpoch.code;codeSearching.value=true;
            try {
                const source=await ensureCurrentRawFileContent('code');
                if(epoch!==searchEpoch.code || file!==selectedCodeFile.value)return;
                codeSearchHits.value=collectSearchHits(source,keyword,codePageRanges.value);
                clearSearchPaint('code');
                if(codeSearchHits.value.length)await goToCodeHit(0,0);
                else { codeHitIndex.value=-1;codeHitMarkIdx.value=0;ElMessage.warning('未找到相关内容'); }
            } catch(error) {if(epoch===searchEpoch.code)ElMessage.error(`搜索失败：${error.message}`);}
            finally {if(epoch===searchEpoch.code)codeSearching.value=false;}
        };

        const jumpToCodeHit = async (step) => {
          const total = codeSearchHits.value.length;
          if (!total) return;
          const hit = codeSearchHits.value[codeHitIndex.value];
          let newIdx = codeHitIndex.value;
          let newMarkIdx = codeHitMarkIdx.value + step;

          if (newMarkIdx >= hit.count) {
            newIdx = (newIdx + 1) % total;
            await goToCodeHit(newIdx, 0);
          } else if (newMarkIdx < 0) {
            newIdx = (newIdx - 1 + total) % total;
            await goToCodeHit(newIdx, codeSearchHits.value[newIdx].count - 1);
          } else {
            codeHitMarkIdx.value = newMarkIdx;
            highlightCodeKeyword();
          }
        };

        const resetCodeSearch = () => {
          searchEpoch.code++;searchNavigationEpoch.code++;codeSearching.value=false;clearSearchPaint('code');
          codeSearchHits.value = [];
          codeHitIndex.value = -1;
          codeHitMarkIdx.value = 0;
        };

        // 三个搜索框的展开状态，默认收起
        const showAlignmentSearch = ref(false);
        const showDocSearch = ref(false);
        const showCodeSearch = ref(false);

        // 展开时聚焦输入框；收起时清空关键词并重置列表/状态
        const toggleAlignmentSearch = async () => {
          showAlignmentSearch.value = !showAlignmentSearch.value;
          if (!showAlignmentSearch.value && alignmentSearchKeyword.value) {
            alignmentSearchKeyword.value = '';
            alignmentPage.value = 1;
            await fetchAlignmentSidebarPage(); // 收起时恢复完整列表
          }
        };

        const toggleDocSearch = () => {
          showDocSearch.value = !showDocSearch.value;
          if (!showDocSearch.value) {
            docSearchKeyword.value = '';
            resetDocSearch();
            // 重新渲染一次当前页，清掉残留高亮
            renderDocPage(currentDocPage.value, selectedDocFile.value);
          }
        };

        const toggleCodeSearch = () => {
          showCodeSearch.value = !showCodeSearch.value;
          if (!showCodeSearch.value) {
            codeSearchKeyword.value = '';
            resetCodeSearch();
            renderCodePage(currentCodePage.value, selectedCodeFile.value);
          }
        };

        // 清空 doc 搜索: 重置状态并去掉页面高亮
        const clearDocSearch = () => {
          docSearchKeyword.value = '';
          resetDocSearch();
          renderDocPage(currentDocPage.value, selectedDocFile.value)
        }

        // 清空 code 搜索
        const clearCodeSearch = () => {
          codeSearchKeyword.value = '';
          resetCodeSearch();
          renderCodePage(currentCodePage.value, selectedCodeFile.value)
        }


        const goToDocFirstPage = async () => {
            if (currentDocPage.value === 1) return;
            await renderDocPage(1);
        };

        const goToDocPrevPage = async () => {
            if (currentDocPage.value <= 1) return;
            await renderDocPage(currentDocPage.value - 1);
        };

        const goToDocNextPage = async () => {
            if (currentDocPage.value >= totalDocPages.value) return;
            await renderDocPage(currentDocPage.value + 1);
        };

        const goToDocLastPage = async () => {
            if (currentDocPage.value === totalDocPages.value) return;
            await renderDocPage(totalDocPages.value);
        };

        const goToCodeFirstPage = async () => {
            if (currentCodePage.value === 1) return;
            await renderCodePage(1);
        };

        const goToCodePrevPage = async () => {
            if (currentCodePage.value <= 1) return;
            await renderCodePage(currentCodePage.value - 1);
        };

        const goToCodeNextPage = async () => {
            if (currentCodePage.value >= totalCodePages.value) return;
            await renderCodePage(currentCodePage.value + 1);
        };

        const goToCodeLastPage = async () => {
            if (currentCodePage.value === totalCodePages.value) return;
            await renderCodePage(totalCodePages.value);
        };

        const getDocRangeFile = (docRange) => {
            return docRange?.documentId || docRange?.filename || '';
        };

        const getCodeRangeFile = (codeRange) => {
            return codeRange?.documentId || codeRange?.filename || '';
        };

        const getElementNumericRange = (element) => {
            if (!element) return null;
            const start = Number.parseInt(
                element.getAttribute('data-range-start') || element.getAttribute('parse-start'),
                10
            );
            const end = Number.parseInt(
                element.getAttribute('data-range-end') || element.getAttribute('parse-end'),
                10
            );
            if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
                return null;
            }
            return { start, end };
        };

        const hasStrictRangeOverlap = (leftStart, leftEnd, rightStart, rightEnd) => {
            return Math.max(leftStart, rightStart) < Math.min(leftEnd, rightEnd);
        };

        const pickBestElementForRange = (elements, targetStart, targetEnd, preferredClass = '') => {
            const uniqueElements = [...new Set(elements || [])];
            const scored = uniqueElements
                .map((element, index) => {
                    const range = getElementNumericRange(element);
                    if (!range || !hasStrictRangeOverlap(range.start, range.end, targetStart, targetEnd)) {
                        return null;
                    }
                    const overlap = Math.min(range.end, targetEnd) - Math.max(range.start, targetStart);
                    const exact = range.start === targetStart && range.end === targetEnd;
                    const preferred = preferredClass && element.classList.contains(preferredClass);
                    return {
                        element,
                        index,
                        exact,
                        preferred,
                        overlap,
                        length: range.end - range.start,
                        distance: Math.abs(range.start - targetStart) + Math.abs(range.end - targetEnd)
                    };
                })
                .filter(Boolean);

            scored.sort((a, b) => {
                if (a.exact !== b.exact) return a.exact ? -1 : 1;
                if (a.preferred !== b.preferred) return a.preferred ? -1 : 1;
                if (a.overlap !== b.overlap) return b.overlap - a.overlap;
                if (a.length !== b.length) return a.length - b.length;
                if (a.distance !== b.distance) return a.distance - b.distance;
                return a.index - b.index;
            });

            return scored[0]?.element || null;
        };

        const getDocPageIndicesForRange = (start, end) => {
            const pages = docPageRanges.value || [];
            if (!pages.length) return [0];

            const rangeStart = Number(start);
            const rangeEnd = Number(end);
            const effectiveStart = Number.isFinite(rangeStart) ? rangeStart : 0;
            const effectiveEnd = Number.isFinite(rangeEnd) && rangeEnd > effectiveStart ? rangeEnd : effectiveStart + 1;

            const matches = [];
            pages.forEach((page, index) => {
                if (effectiveStart < page.end && effectiveEnd > page.start) {
                    matches.push(index);
                }
            });

            if (matches.length > 0) return matches;

            const containingIndex = pages.findIndex(page => effectiveStart >= page.start && effectiveStart < page.end);
            if (containingIndex !== -1) return [containingIndex];

            if (effectiveStart <= pages[0].start) return [0];
            return [pages.length - 1];
        };

        const verifyNavigationSourceRange = async (value, type, file) => {
            const source = await ensureCurrentRawFileContent(type);
            const context = sourceContexts.get(type + ':' + file);
            const result = context && adaptSourceRange(value, source, context, { kind: type });
            if (!result || !result.status.startsWith('verified')) {
                ElMessage.warning('此范围的行号或字符偏移无效，无法定位');
                return false;
            }
            return result.value;
        };

        const getDocElementsInCurrentPageForRange = range => controllerFor('doc')?.elements(Number(range.start),Number(range.end)) || [];

        const ensureDocFileAndPageForRange = async (docRange) => {
            const intent=paneNavigationEpoch.doc;
            const fileName = getDocRangeFile(docRange);
            if (!fileName) return [];

            if (selectedDocFile.value !== fileName) {
                await fetchFileContent(fileName, 'doc', true);
            }

            if(intent!==paneNavigationEpoch.doc || selectedDocFile.value!==fileName)return [];
            docRange=await verifyNavigationSourceRange(docRange,'doc',fileName);
            if(!docRange)return [];
            if(intent!==paneNavigationEpoch.doc)return [];

            const candidatePages = getDocPageIndicesForRange(docRange.start, docRange.end);
            const orderedPages = candidatePages;

            for (const pageIndex of orderedPages) {
                if (currentDocPage.value !== pageIndex + 1) {
//                    await renderDocPage(pageIndex + 1);
                    docPage.value = pageIndex + 1
                    await fetchDocFiles()
                } else {
                    await nextTick();
                }

                if(intent!==paneNavigationEpoch.doc || selectedDocFile.value!==fileName)return [];
                const elements = getDocElementsInCurrentPageForRange(docRange);
                if (elements.length > 0) {
                    return elements;
                }
            }

            await nextTick();
            return getDocElementsInCurrentPageForRange(docRange);
        };

        const getCodeElementsInCurrentFileForRange = range => controllerFor('code')?.elements(Number(range.start),Number(range.end)) || [];

        const getCodePageIndicesForRange = (start, end) => {
            const pages = codePageRanges.value || [];
            if (!pages.length) return [0];

            const effectiveStart = Number.isFinite(Number(start)) ? Number(start) : 0;
            const effectiveEnd = Number.isFinite(Number(end)) ? Number(end) : effectiveStart;
            const indices = [];

            pages.forEach((page, index) => {
                if (effectiveStart < page.end && effectiveEnd > page.start) {
                    indices.push(index);
                }
            });

            if (indices.length) return indices;

            const containingIndex = pages.findIndex(page => effectiveStart >= page.start && effectiveStart < page.end);
            if (containingIndex !== -1) return [containingIndex];
            if (effectiveStart <= pages[0].start) return [0];
            return [pages.length - 1];
        };

        const ensureCodeFileForRange = async (codeRange) => {
            const intent=paneNavigationEpoch.code;
            const fileName = getCodeRangeFile(codeRange);
            if (!fileName) return [];
            if (selectedCodeFile.value !== fileName) {
                await fetchFileContent(fileName, 'code', true);
            }

            if(intent!==paneNavigationEpoch.code || selectedCodeFile.value!==fileName)return [];
            codeRange=await verifyNavigationSourceRange(codeRange,'code',fileName);
            if(!codeRange)return [];
            if(intent!==paneNavigationEpoch.code)return [];

            // 兼容修复前导入的数据：旧记录只有行号，没有跳转所需的字符偏移。
            let rangeStart = Number(codeRange.start);
            let rangeEnd = Number(codeRange.end);
            if (!Number.isFinite(rangeStart) || !Number.isFinite(rangeEnd) || rangeEnd <= rangeStart) {
                const startLine = Number(codeRange.startLine ?? codeRange.range?.[0]);
                const endLine = Number(codeRange.endLine ?? codeRange.range?.[1]);
                if (Number.isFinite(startLine) && Number.isFinite(endLine)) {
                    const rawContent = await ensureCurrentRawFileContent('code');
                    const offsets = getOffsetsFromLineRange(rawContent, startLine, endLine);
                    rangeStart = offsets.start;
                    rangeEnd = offsets.end;
                    codeRange.start = rangeStart;
                    codeRange.end = rangeEnd;
                }
            }

            const candidatePages = getCodePageIndicesForRange(rangeStart, rangeEnd);
            const orderedPages = candidatePages;

            for (const pageIndex of orderedPages) {
                if (currentCodePage.value !== pageIndex + 1) {
//                    await renderCodePage(pageIndex + 1);
                    codePage.value = pageIndex + 1
                    await fetchCodeFiles()
                } else {
                    await nextTick();
                }

                if(intent!==paneNavigationEpoch.code || selectedCodeFile.value!==fileName)return [];
                const elements = getCodeElementsInCurrentFileForRange(codeRange);
                if (elements.length > 0) {
                    return elements;
                }
            }

            await nextTick();
            return getCodeElementsInCurrentFileForRange(codeRange);
        };

        // 进度管理辅助函数
        const startProgress = (title, total, current) => {
            showProgress.value = true;
            progressTitle.value = title;
            progressCurrent.value = current || 0;
            progressTotal.value = total;
            currentProcessingFile.value = '';
        };

        const updateProgress = (current, fileName = '') => {
            progressCurrent.value = current;
            if (fileName) {
                currentProcessingFile.value = fileName;
            }
        };

        const stopProgress = () => {
            showProgress.value = false;
            progressTitle.value = '';
            progressCurrent.value = 0;
            progressTotal.value = 0;
            currentProcessingFile.value = '';
        };

        /***********************
         * 自动审查功能
         ***********************/

        /**
         * 清理 localStorage (任务完成/失败/过期时调用)
         *
         */
         const clearReviewTaskState = async () => {
            // 调用后端清理
            const projectId = getProjectId()
            try {
                await axios.post('/api/task-snapshot/clear', {project_id: projectId, category: 'review'});
            } catch (e) {
                // 静默失败
            }

            localStorage.removeItem(STORAGE_REVIEW_KEY())
        }


        const forceResetReviewState = () => {
            if (pollingTimerReview.value) {
                clearInterval(pollingTimerReview.value)
                pollingTimerReview.value = null
            }
            ReviewTaskId.value = ''
            nextTaskId.value = null
            nextTaskTotal.value = 0
            ReviewCurrentTotal.value = 0
            isAutoReviewing.value = false
            stopProgress()
        }

        /**
         * 页面刷新后恢复任务状态
         * 先读 localStorage, 在调后端 //get-progress/<task_id> 确认Celery任务还活着
         */
        const restoreReviewTaskState = async () => {
            const projectId = getProjectId()
            if (!projectId) return;

            try {

                // 从后端读快照，代替localStorage
                const resp = await axios.get(`/api/task-snapshot/${projectId}/review`);
                const snap = resp.data?.data;

                // 没有进行中的任务
                if (!snap || !snap.isRunning) return;

                // 恢复变量
                ReviewTaskId.value = snap.taskId ?? ''
                ReviewCurrentTotal.value = snap.currentTotal ?? 0

                if (!ReviewTaskId.value) return;

                // 1. 先查当前任务在 Celery 里的真实状态
                const statusResp = await axios.get(`/get-progress/${ReviewTaskId.value}`);
                const data = statusResp.data?.data || {};
                const celeryState = data.state ?? 'PENDING';

                // 2. 根据状态决定怎么恢复
                if (celeryState === 'PENDING' || celeryState === 'PROGRESS') {
                    // 任务还在跑，直接恢复进度条 + 轮询
                    startProgress(snap.title || '任务处理中', ReviewCurrentTotal.value)
                    updateProgress(data.current || 0, data.name || '')
                    reviewProgress.value.current = data.current || 0
                    reviewProgress.value.total = ReviewCurrentTotal.value
                    isAutoReviewing.value = true

                    if (!pollingTimerReview.value) {
                        pollingTimerReview.value = setInterval(getReviewProgress, 2000)
                    }
                    return
                }

                if (celeryState === 'SUCCESS') {
                    // 没有下一个，全部完成
                    await clearReviewTaskState()
                    return
                }

                // FAILURE / REVOKED / 未知状态
                await clearReviewTaskState()
                ElMessageBox.alert('上次任务以失败或取消!', '提示', {
                confirmButtonText: '知道了',
                type: 'error'
                });
            } catch (err) {
                // 后端报错了 (可能是 task_id 已被 Celery 清理)
                await clearReviewTaskState()
            }
        }


        // 查询进度
        const getReviewProgress = async () => {
            if (!ReviewTaskId.value) {
                clearInterval(pollingTimerReview.value)
                pollingTimerReview.value = null
                isAutoReviewing.value = false;
                reviewProgress.value = { current: 0, total: 0 };
                stopProgress();
                await clearReviewTaskState()
                return
            }

            pollCountReview.value++
            if (pollCountReview.value >= MAX_POLL_COUNT) {
                ElMessage.info('轮询次数已达上限，已停止轮询');
                clearInterval(pollingTimerReview.value)
                pollingTimerReview.value = null
                isAutoReviewing.value = false;
                reviewProgress.value = { current: 0, total: 0 };
                stopProgress();
                await clearReviewTaskState()
                return
            }
            try {
                const response = await axios.get(`/get-progress/${ReviewTaskId.value}`);

//                if (response.data.meta?.current === 1) {
//                    startProgress('自动审查', response.data.meta?.total);
//                }

                if (response.data.code === 0) {
                    const current = response.data.meta?.current || 0
                    updateProgress(current, response.data.meta?.name || 'Unknown');

                    reviewProgress.value.current = current

                    if (response.data.state === 'SUCCESS'){
                        clearInterval(pollingTimerReview.value)
                        pollingTimerReview.value = null
                        await fetchAllAlignments();
                        isAutoReviewing.value = false;
                        reviewProgress.value = { current: 0, total: 0 };
                        stopProgress();
                        await clearReviewTaskState()
                        await fetchIssues()

                        await refreshAlignmentReq2code();

                        ElMessageBox.alert('审查完成!', '提示', {
                        confirmButtonText: '知道了',
                        type: 'success'
                        });
                    }

                    if (response.data.state === 'FAILURE'){
                        clearInterval(pollingTimerReview.value)
                        pollingTimerReview.value = null
                        await fetchAllAlignments();
                        isAutoReviewing.value = false;
                        reviewProgress.value = { current: 0, total: 0 };
                        stopProgress();
                        await clearReviewTaskState()
                        await fetchIssues()

                        await refreshAlignmentReq2code();

                        ElMessageBox.alert('审查失败!', '提示', {
                        confirmButtonText: '知道了',
                        type: 'error'
                        });
                    }
                }
            } catch (error) {

                clearInterval(pollingTimerReview.value)
                pollingTimerReview.value = null
                isAutoReviewing.value = false;
                reviewProgress.value = { current: 0, total: 0 };
                stopProgress();
                await clearReviewTaskState()
//                    ElMessage.warning(`查询进度失败: ${error.message}`);
                ElMessageBox.alert('网络发生波动，请重新发起任务!', '提示', {
                        confirmButtonText: '知道了',
                        type: 'error'
                });

//                console.log(errorCount.value)
//                console.log(errorMax)
//                errorCount.value++
            } finally {
//                pollCountReview.value++
            }
        }

        // const switchToCodeBlockMode = () => {
        //     blockType.value = 'doc';
        //     rightSidebarMode.value = 'alignment';
        // }
        // const forceRefresh = async () => {
        //     blockType.value = 'code';
        //     await nextTick()
        //     blockType.value = 'doc';
        // }
        const refreshAlignmentReq2code = async () => {
            rightSidebarMode.value = 'code';
            await nextTick()
            rightSidebarMode.value = 'alignment';
            viewMode.value = 'all';
            alignType.value = 'req2code'
        }


        const startAutoReview = async (reviewType) => {
            if (isAutoReviewing.value) {
                ElMessage.warning('自动审查正在进行中，请稍候...');
                return;
            }
            await AutoCodeSplit();

            isAutoReviewing.value = true;
            reviewProgress.value = { current: 0, total: 0 };
            ElMessage.info('开始自动审查，正在分析对齐关系...');

            try {
                let groupedByDoc = {}
                let total = 0
                let promptType = ''
                let unreviewed = [];
                let totalReviewCount = 0; // 纯代码审查或文实一致性审查的所有对齐数量
                let reviewedCount = 0; // 纯代码审查或文实一致性审查的以审查数量

                await fetchAllAlignments();

                if (reviewType === 'reviewCode'){
                    promptType = reviewType

                    // 收集所有已对齐但未审查的需求点 纯代码审查
                    Object.keys(allAlignments.value).forEach(docFile => {
                        const alignments = allAlignments.value[docFile] || [];
                        alignments.forEach(alignment => {

                            // 新增统计逻辑
                            if (alignment.codeRanges && alignment.codeRanges.length > 0 && alignment.isCodeReview === 1) {
                                totalReviewCount++;
                                if (alignment.isReviewed) {
                                    reviewedCount++
                                }
                            }

                            if (alignment.codeRanges && alignment.codeRanges.length > 0 && !alignment.isReviewed &&
                                alignment.isCodeReview === 1) {
                                unreviewed.push({ docFile, alignment });
                            }
                        });
                    });
                } else {
                    // 收集所有已对齐但未审查的需求点 文实一致性审查
                    Object.keys(allAlignments.value).forEach(docFile => {
                        const alignments = allAlignments.value[docFile] || [];
                        alignments.forEach(alignment => {

                            // 新增统计逻辑
//                            if (alignment.codeRanges && alignment.codeRanges.length > 0 && alignment.isCodeReview === 0) {
//                                totalReviewCount++;
//                                if (alignment.isReviewed) {
//                                    reviewedCount++
//                                }
//                            }
//
//                            if (alignment.codeRanges && alignment.codeRanges.length > 0 && !alignment.isReviewed &&
//                                alignment.isCodeReview === 0) {
//                                unreviewed.push({ docFile, alignment });
//                            }
                            if (alignment.isCodeReview === 0 && alignment.is_alignment === 1) {
                                totalReviewCount++;
                                if (alignment.isReviewed) {
                                    reviewedCount++
                                }
                            }

                            if (alignment.isCodeReview === 0 && alignment.is_alignment === 1 && !alignment.isReviewed) {
                                unreviewed.push({ docFile, alignment });
                            }
                        });
                    });
                }


                total = unreviewed.length;
                if (unreviewed.length === 0)
                {
                    ElMessage.success(`所有块均已审查完成！`);
                    isAutoReviewing.value = false;
                    return;
                }

                // 按文档分组处理
                unreviewed.forEach(({ docFile, alignment }) => {
                    if (!groupedByDoc[docFile]) {
                        groupedByDoc[docFile] = [];
                    }
                    groupedByDoc[docFile].push(alignment);
                });


                const urlParams = new URLSearchParams(window.location.search);
                const projectId = urlParams.get('project_id');
                // 调用后端进行审查
                const reviewResponse = await axios.post('/api/review-alignment', {
                    projectPath: projectPath.value,
                    project_id: projectId,
                    requirement_files: groupedByDoc,
                    promptType: promptType,
                    reviewedCount: reviewedCount || 0,
                    totalReviewCount: totalReviewCount
                });

                if (reviewResponse.data.status === 'success'){
                ReviewTaskId.value = reviewResponse.data.task_id;
                ReviewCurrentTotal.value = totalReviewCount
                startProgress('自动审查', totalReviewCount, reviewedCount);
                reviewProgress.value.total = totalReviewCount;
                reviewProgress.value.current = reviewedCount;

                // 开始轮询进度
                pollingTimerReview.value = setInterval(getReviewProgress, 2000);
                } else {
                ElMessage.warning('任务启动失败')
                }

                // 重新加载所有对齐数据和问题单
                await fetchAllAlignments();
                await fetchAlignments(); // 确保右侧面板显示最新状态
                await fetchIssues();

//                ElMessage.success(`自动审查完成！`);
            } catch (error) {
                console.error('自动审查过程中出现错误:', error);
                ElMessage.error(`自动审查失败: ${error.message}`);
            } finally {
                await refreshAlignmentReq2code();
//                isAutoReviewing.value = false;
//                reviewProgress.value = { current: 0, total: 0 };
                // 停止进度显示
//                stopProgress();
            }
        };

        // 加载所有文档的对齐数据用于统计
        const fetchAllAlignments = async () => {

            if (!projectPath.value) return;

            const alignments = {};
            projectFiles.value.doc_files.forEach(docFile => {
                alignments[docFile] = [];
            });

            const pickRangeFile = (ranges = []) => {
                if (!Array.isArray(ranges)) return '';
                const firstRange = ranges.find(item => item && typeof item === 'object');
                if (!firstRange) return '';
                return firstRange.filename || firstRange.documentId || '';
            };

            try {
                const urlParams = new URLSearchParams(window.location.search);
                const projectId = urlParams.get('project_id');
                const response = await axios.get(`/project/alignments?path=${encodeURIComponent(projectPath.value)}&project_id=${projectId}`);

                if (response.data.status === 'success' && response.data.data) {
                    Object.values(response.data.data).forEach(alignment => {
                        const docFile = pickRangeFile(alignment.docRanges);
                        const codeFile = pickRangeFile(alignment.codeRanges);
                        const bucketKey = docFile || codeFile || '__ungrouped__';

                        if (!alignments[bucketKey]) {
                            alignments[bucketKey] = [];
                        }
                        alignments[bucketKey].push(alignment);
                    });
                }
            } catch (err) {
            }
            
            allAlignments.value = alignments;
        };

        // 加载问题单数据
        const fetchIssues = async () => {
            try {

                const params = {
                        issue_page: issuePage.value,
                        issue_page_size: issuePageSize.value
                    }
                if (issuesSelectedCategory.value) {
                    params.category = issuesSelectedCategory.value
                }

                issuesLoading.value = true;
                const urlParams = new URLSearchParams(window.location.search);
                const projectId = urlParams.get('project_id');
                const response = await axios.get(`/project/issues?path=${encodeURIComponent(projectPath.value)}&project_id=${projectId}`, {params});

                if (response.data.status === 'success') {
                    const issuesData = response.data.data || [];
                    issueTotal.value = response.data.total
                    issueStatusStats.value = {
                        all: Number(response.data.issue_status_stats?.all || 0),
                        confirmed: Number(response.data.issue_status_stats?.confirmed || 0),
                        false_positive: Number(response.data.issue_status_stats?.false_positive || 0),
                        unchecked: Number(response.data.issue_status_stats?.unchecked || 0)
                    }

                    // Compatibility: enrich old issues lacking brief fields
                    for (const issue of issuesData) {
                        // Initialize per-issue editing state
                        if (issue._isEditing === undefined) issue._isEditing = false;
                        if (!issue.briefRequirement || !issue.briefCode) {
                            try {
                                const alignment = await fetchAlignmentById(issue.alignmentId);
                                if (alignment) {
                                    issue.briefRequirement = alignment.docRanges && alignment.docRanges[0]
                                        ? alignment.docRanges[0].content.substring(0, 100) + (alignment.docRanges[0].content.length > 100 ? '...' : '')
                                        : '无相关需求';

                                    issue.briefCode = alignment.codeRanges && alignment.codeRanges[0]
                                        ? alignment.codeRanges[0].content.substring(0, 100) + (alignment.codeRanges[0].content.length > 100 ? '...' : '')
                                        : '无相关代码';
                                }
                            } catch (err) {
                                // 如果获取对齐关系失败，使用默认值
                                issue.briefRequirement = issue.briefRequirement || '无相关需求';
                                issue.briefCode = issue.briefCode || '无相关代码';
                            }
                        }
                    }

                    const levelOrder = { 'high': 0, 'medium': 1, 'low': 2 };
                    issuesData.sort((a, b) => {
                        const levelA = levelOrder[a.level] !== undefined ? levelOrder[a.level] : 3;
                        const levelB = levelOrder[b.level] !== undefined ? levelOrder[b.level] : 3;
                        return levelA - levelB;
                    });

                    issues.value = issuesData;
                    refreshIssueIds(issuesData)
                }
            
            } catch (error) {
                console.error('获取问题单数据失败:', error);
                issues.value = [];
                issueStatusStats.value = {
                    all: 0,
                    confirmed: 0,
                    false_positive: 0,
                    unchecked: 0
                };
            } finally {
                issuesLoading.value = false;
            }
        };


        // 切换分类重置到第一页
        const issuesFilterByCategory = () => {
            issuePage.value = 1
            fetchIssues()
        }

        const handleSizeChange = (val) => {
            issuePageSize.value = val
            issuePage.value = 1
            fetchIssues()
        }

        const handleCurrentChange = (val) => {
            issuePage.value = val
            fetchIssues()
        }
            
        const fetchProjectMetadata = async () => {
            if (!projectPath.value) {
                ElMessage.error("项目路径不存在，无法加载文件列表。");
                return;
            }

            try {
                const response = await axios.get(`/project/metadata?path=${encodeURIComponent(projectPath.value)}`);
                if (response.data.status === 'success') {
                    const metadata = response.data.metadata;
                    projectFiles.value.code_files = metadata.code_files || [];
                    projectFiles.value.doc_files = metadata.doc_files || [];
                    projectName.value = metadata.project_name || projectName.value; //urlParams.get('name')
                    codeFileLines.value = metadata.code_file_lines || {};
                    codeScale.value = metadata.code_scale || 0;
                    projectCallGraphMetadata.value = normalizeCallGraphMetadata(metadata.call_graph);

                    allAlignments.value = {};
                    await fetchAlignments();
                    await fetchAlignmentSidebarPage();
                    await fetchSidebarBlocksPage(true);
                } else {
                    ElMessage.error(`加载项目元数据失败: ${response.data.message}`);
                }
            } catch (err) {
                console.error("Error fetching project metadata:", err);
                ElMessage.error(`加载项目元数据失败: ${err.message}`);
                                ElMessage.error(`加载项目元数据失败: ${err.message}`);
            }
        };

        const fetchStatsMetadata = async () => {
            if (!projectPath.value) {
                return;
            }

            const response = await axios.get(`/project/metadata?path=${encodeURIComponent(projectPath.value)}`);
            if (response.data.status !== 'success') {
                throw new Error(response.data.message || '加载统计元数据失败');
            }

            const metadata = response.data.metadata || {};
            projectFiles.value.code_files = metadata.code_files || [];
            projectFiles.value.doc_files = metadata.doc_files || [];
            projectName.value = metadata.project_name || projectName.value;
            codeFileLines.value = metadata.code_file_lines || {};
            codeScale.value = metadata.code_scale || 0;
            projectCallGraphMetadata.value = normalizeCallGraphMetadata(metadata.call_graph);
        };

        const fetchStatsBlocks = async () => {
            if (!projectPath.value) {
                return;
            }

            const urlParams = new URLSearchParams(window.location.search);
            const projectId = urlParams.get('project_id');

            const [docResponse, codeResponse] = await Promise.all([
                axios.get('/api/get-doc-blocks', {
                    params: {
                        projectPath: projectPath.value,
                        project_id: projectId
                    }
                }),
                axios.get('/api/get-code-blocks', {
                    params: {
                        projectPath: projectPath.value,
                        project_id: projectId
                    }
                })
            ]);

            if (docResponse.data.status !== 'success') {
                throw new Error(docResponse.data.message || '加载需求块失败');
            }
            if (codeResponse.data.status !== 'success') {
                throw new Error(codeResponse.data.message || '加载代码块失败');
            }

            docBlocks.value = docResponse.data.data || [];
            codeBlocks.value = codeResponse.data.data || [];
        };

        const refreshStatsData = async ({ silent = false } = {}) => {
            if (!projectPath.value) {
                return;
            }

            try {
                statsRefreshing.value = true;
                await fetchStatsMetadata();
                await fetchStatsBlocks();
                await fetchAllAlignments();
                await fetchIssues();
                if (!silent) {
                    ElMessage.success('统计数据已刷新');
                }
            } catch (error) {
                console.error('刷新统计数据失败:', error);
                if (!silent) {
                    ElMessage.error(`刷新统计失败: ${error.message}`);
                }
            } finally {
                statsRefreshing.value = false;
            }
        };

        const fetchFileContent = async (fileName, fileType, preserveNavigation=false) => {
            if(fileType==='doc')resetDocSearch();else resetCodeSearch();
            if(!preserveNavigation)paneNavigationEpoch[fileType]++;
            sourceLoadEpoch[fileType]++; sourceLoadAbort[fileType]?.abort();
            disposePane(fileType);
            paneFocus[fileType]=null;
            if(fileType==='doc'){selectedDocContent.value='';docPage.value=1;}else{selectedCodeContent.value='';codePage.value=1;}
            if (!projectPath.value) {
                ElMessage.error("项目路径不存在，无法加载文件内容。");
                return;
            }
            try {
                // 确保对齐视图被激活
                if (activeView !== 'alignmentView' && activeView !== 'detailView') {
                    switchView('alignment');
                }

                try {
                    if (fileType === 'doc') {
                        selectedDocFile.value = fileName;
                        selectedDocRawContent.value = '';
                        docPageRanges.value = [];
//                        await renderDocPage(1, fileName);
                        await fetchDocFiles();

                        if (isFiltered.value) {
                            filteredAlignments.value = null;
                            isFiltered.value = false;
                        }

                        await fetchAlignments();
                        if (rightSidebarMode.value === 'alignment') {
                            await fetchAlignmentSidebarPage();
                        } else if (blockType.value === 'doc' || viewMode.value === 'current') {
                            await fetchSidebarBlocksPage(true);
                        }
                    } else if (fileType === 'code') {
                        selectedCodeFile.value = fileName;
                        selectedCodeRawContent.value = '';
                        codePageRanges.value = [];
//                        await renderCodePage(1, fileName);
                        await fetchCodeFiles();

                        await fetchAlignments();
                        if (rightSidebarMode.value === 'alignment') {
                            await fetchAlignmentSidebarPage();
                        } else if (blockType.value === 'code' || viewMode.value === 'current') {
                            await fetchSidebarBlocksPage(true);
                        }
                    }
                } catch (e) {
                    console.error(e);
                    ElMessage.error(`渲染失败: ${e.message}`);
                }
            } catch (err) {
                console.error("Error fetching file content:", err);
                ElMessage.error(`加载文件内容失败: ${err.message}`);
            }
        };

        const fetchRawFileContentOnly = async (fileName, fileType) => {
            const response = await axios.get(`/project/file-content?path=${encodeURIComponent(projectPath.value)}&filename=${encodeURIComponent(fileName)}&type=${fileType}`);
            if (response.data.status !== 'success') {
                throw new Error(response.data.message || '加载文件内容失败');
            }
            const source=normalizeSource(response.data.content,fileType);
            sourceContexts.set(fileType+':'+fileName,describeSource(source,{file:fileName,projectId:new URLSearchParams(location.search).get('project_id'),type:fileType}));
            return source;
        };

        const resetManualAlignFromBlock = () => {
            manualAlignFromBlock.value = false;
            manualActionTab.value = 'createAlignment';
            existingAlignTab.value = 'req2code';
            selectedExistingAlignmentId.value = '';
            newBlockName.value = '';
            currentCodeSelectionBlock.value = null;
            callGraphEnabled.value = false;
            callGraphStartMode.value = 'line';
            callGraphBidirectional.value = false;
            callGraphDepth.value = 3;
            clearCallGraphPreviewState();
        };

        const getSelectionRawContent = async (selection) => {
            if (!selection || !selection.documentId) return '';
            const selectionType = selection.type === 'code' ? 'code' : 'doc';
            if (selectionType === 'doc' && selection.documentId === selectedDocFile.value && selectedDocRawContent.value) {
                return selectedDocRawContent.value;
            }
            if (selectionType === 'code' && selection.documentId === selectedCodeFile.value && selectedCodeRawContent.value) {
                return selectedCodeRawContent.value;
            }
            return await fetchRawFileContentOnly(selection.documentId, selectionType);
        };

        const resolveDocSelectionRange = async (selection) => {
            const resolved = {
                start: Number(selection?.start),
                end: Number(selection?.end),
                startLine: Number(selection?.startLine),
                endLine: Number(selection?.endLine)
            };

            if (Number.isFinite(resolved.startLine) && Number.isFinite(resolved.endLine)) {
                return resolved;
            }

            const docFileContent = await getSelectionRawContent(selection);
            const { startLine, endLine } = convertOffsetToLineNumbers(
                docFileContent,
                resolved.start,
                resolved.end,
                'doc'
            );
            resolved.startLine = startLine;
            resolved.endLine = endLine;
            return resolved;
        };

        const resolveCodeSelectionRange = async (selection) => {
            const resolved = {
                start: Number(selection?.start),
                end: Number(selection?.end),
                startLine: Number(selection?.startLine),
                endLine: Number(selection?.endLine)
            };

            const hasOffsets = Number.isFinite(resolved.start) && Number.isFinite(resolved.end);
            const hasLines = Number.isFinite(resolved.startLine) && Number.isFinite(resolved.endLine);

            if (hasOffsets && hasLines) {
                return resolved;
            }

            const codeFileContent = await getSelectionRawContent(selection);
            if (!hasOffsets && hasLines) {
                const offsets = getOffsetsFromLineRange(codeFileContent, resolved.startLine, resolved.endLine);
                resolved.start = offsets.start;
                resolved.end = offsets.end;
                return resolved;
            }

            const { startLine, endLine } = convertOffsetToLineNumbers(
                codeFileContent,
                resolved.start,
                resolved.end
            );
            resolved.startLine = startLine;
            resolved.endLine = endLine;
            return resolved;
        };
        
        const getCurrentCodeBlocks = async () => {
            if (!selectedCodeFile.value) return [];
            let blocks = currentCodeBlocksForHighlight.value || [];
            if (!blocks.length || !blocks.some(block => block.file === selectedCodeFile.value)) {
                await loadAndRenderCodeBlocks(true);
                blocks = currentCodeBlocksForHighlight.value || [];
            }
            return blocks.filter(block => block.file === selectedCodeFile.value);
        };
 
        const findFirstIntersectingCodeBlockForLines = async (fileName, startLine, endLine) => {
            const blocks = await getCurrentCodeBlocks();
            return blocks.find(block => {
                if (block.file !== fileName || !Array.isArray(block.range) || block.range.length !== 2) {
                    return false;
                }
                return Math.max(Number(block.range[0]), Number(startLine)) <= Math.min(Number(block.range[1]), Number(endLine));
            }) || null;
        };
 
        const buildCodeRangeFromBlock = async (block) => {
            if (!block) return null;
            const fileName = block.file || block.filename || selectedCodeFile.value;
            const blockStartLine = Array.isArray(block.range) ? Number(block.range[0]) : Number(block.startLine);
            const blockEndLine = Array.isArray(block.range) ? Number(block.range[1]) : Number(block.endLine);
            let content = block.code || block.content || '';
            let start = block.start == null ? NaN : Number(block.start);
            let end = block.end == null ? NaN : Number(block.end);
            const codeFileContent = (fileName === selectedCodeFile.value && selectedCodeRawContent.value)
                ? selectedCodeRawContent.value
                : await fetchRawFileContentOnly(fileName, 'code');
            if (!Number.isFinite(start) || !Number.isFinite(end)) {
                const offsets = getOffsetsFromLineRange(codeFileContent, blockStartLine, blockEndLine);
                start = offsets.start;
                end = offsets.end;
            }
            if (!content) {
                content = sliceFileSource(codeFileContent, start, end, 'code');
            }
            return {
                documentId: fileName,
                filename: fileName,
                start,
                end,
                startLine: blockStartLine,
                endLine: blockEndLine,
                content,
                ...metadataForExistingRange({ ...block, filename: fileName, start, end, content }, codeFileContent, 'code', fileName),
            };
        };

        const buildCodeRangeFromCurrentCodeSelection = async () => {
            if (!currentSelection.value || currentSelection.value.type !== 'code') {
                return null;
            }
            const { start, end, startLine, endLine } = await resolveCodeSelectionRange(currentSelection.value);
            const fileName = currentSelection.value.documentId;
            let content = currentSelection.value.content || '';
            if (!content && Number.isFinite(start) && Number.isFinite(end)) {
                const codeFileContent = await getSelectionRawContent(currentSelection.value);
                content = sliceFileSource(codeFileContent, start, end, 'code');
            }
            return {
                documentId: fileName,
                filename: fileName,
                start,
                end,
                startLine,
                endLine,
                content,
                ...metadataForExistingRange({ ...currentSelection.value, filename: fileName, start, end, content }, await getSelectionRawContent(currentSelection.value), 'code', fileName),
            };
        };

        const getCodeRangeIdentity = (range) => {
            if (!range) return null;
            const fileName = range.documentId || range.filename || range.file || '';
            const start = Number(range.start);
            const end = Number(range.end);
            const startLine = Number(range.startLine);
            const endLine = Number(range.endLine);
            return { fileName, start, end, startLine, endLine };
        };

        const isSameCodeRangeByIdentity = (left, right) => {
            const a = getCodeRangeIdentity(left);
            const b = getCodeRangeIdentity(right);
            if (!a || !b || a.fileName !== b.fileName) return false;
            if (Number.isFinite(a.start) && Number.isFinite(a.end) && Number.isFinite(b.start) && Number.isFinite(b.end)) {
                return a.start === b.start && a.end === b.end;
            }
            return Number.isFinite(a.startLine) && Number.isFinite(a.endLine) &&
                Number.isFinite(b.startLine) && Number.isFinite(b.endLine) &&
                a.startLine === b.startLine && a.endLine === b.endLine;
        };

        const isCodeRangeStrictlyContaining = (containerRange, innerRange) => {
            const container = getCodeRangeIdentity(containerRange);
            const inner = getCodeRangeIdentity(innerRange);
            if (!container || !inner || container.fileName !== inner.fileName) return false;
            if (
                Number.isFinite(container.start) &&
                Number.isFinite(container.end) &&
                Number.isFinite(inner.start) &&
                Number.isFinite(inner.end)
            ) {
                return container.start <= inner.start &&
                    container.end >= inner.end &&
                    (container.start !== inner.start || container.end !== inner.end);
            }
            if (
                Number.isFinite(container.startLine) &&
                Number.isFinite(container.endLine) &&
                Number.isFinite(inner.startLine) &&
                Number.isFinite(inner.endLine)
            ) {
                return container.startLine <= inner.startLine &&
                    container.endLine >= inner.endLine &&
                    (container.startLine !== inner.startLine || container.endLine !== inner.endLine);
            }
            return false;
        };
 
        const buildCodeBlockDataFromRange = (codeRange) => {
            if (!codeRange) {
                return null;
            }
            const fileName = codeRange.filename || codeRange.file || codeRange.documentId || selectedCodeFile.value;
            const startLine = Number(codeRange.startLine);
            const endLine = Number(codeRange.endLine);
            if (!fileName || !Number.isFinite(startLine) || !Number.isFinite(endLine)) {
                return null;
            }
            return {
                name: codeRange.name || getCodeBlockFunctionName({ content: codeRange.content || '' }),
                file: fileName,
                filename: fileName,
                range: [startLine, endLine],
                startLine,
                endLine,
                content: codeRange.content || '',
                code: codeRange.content || '',
                type: codeRange.type || 'function',
            };
        };
 
        const persistCodeBlockData = async (blockData) => {
            if (!blockData) {
                return true;
            }
            const urlParams = new URLSearchParams(window.location.search);
            const projectId = urlParams.get('project_id');
            const blockResp = await axios.post('/api/add-block', {
                projectPath: projectPath.value,
                blockType: 'code',
                blockData,
                projectId
            });
            if (blockResp.data?.status === 'error') {
                throw new Error(blockResp.data?.message || '未知错误');
            }
            return true;
        };
 
        const persistCallGraphResolvedBlocksIfNeeded = async () => {
            if (!callGraphEnabled.value || !Array.isArray(callGraphResolvedCodeRanges.value) || callGraphResolvedCodeRanges.value.length === 0) {
                return true;
            }
            for (const codeRange of callGraphResolvedCodeRanges.value) {
                const blockData = buildCodeBlockDataFromRange(codeRange);
                if (!blockData) {
                    continue;
                }
                await persistCodeBlockData(blockData);
            }
            return true;
        };
 
        const resolveCurrentCodeSelectionBlock = async () => {
            if (!currentSelection.value || currentSelection.value.type !== 'code') {
                return null;
            }
            if (manualAlignFromBlock.value && currentCodeSelectionBlock.value) {
                return currentCodeSelectionBlock.value;
            }
            const { startLine, endLine } = await resolveCodeSelectionRange(currentSelection.value);
            const matchedBlock = await findFirstIntersectingCodeBlockForLines(
                currentSelection.value.documentId,
                startLine,
                endLine
            );
            currentCodeSelectionBlock.value = matchedBlock;
            return matchedBlock;
        };

        const resolveCurrentCodeSelectionTarget = async () => {
            if (!currentSelection.value || currentSelection.value.type !== 'code') {
                return null;
            }
            const { startLine, endLine } = await resolveCodeSelectionRange(currentSelection.value);
            if (callGraphStartMode.value === 'line') {
                return {
                    block: null,
                    file: currentSelection.value.documentId,
                    startLine,
                    endLine,
                };
            }
            const block = await resolveCurrentCodeSelectionBlock();
            if (block) {
                return {
                    block,
                    file: block.file || block.filename || currentSelection.value.documentId,
                    startLine: Array.isArray(block.range) ? Number(block.range[0]) : Number(block.startLine),
                    endLine: Array.isArray(block.range) ? Number(block.range[1]) : Number(block.endLine),
                };
            }
            return {
                block: null,
                file: currentSelection.value.documentId,
                startLine,
                endLine,
            };
        };

        const resolveCodeRangesForManualAlignment = async () => {
            if (manualAlignFromBlock.value) {
                const block = await resolveCurrentCodeSelectionBlock();
                if (block) {
                    const codeRange = await buildCodeRangeFromBlock(block);
                    return codeRange ? [codeRange] : [];
                }
            }

            const selectedCodeRange = await buildCodeRangeFromCurrentCodeSelection();
            if (!selectedCodeRange) {
                return [];
            }

            if (callGraphEnabled.value && callGraphResolvedCodeRanges.value.length > 0) {
                const ranges = [selectedCodeRange];
                for (const codeRange of callGraphResolvedCodeRanges.value) {
                    if (!codeRange) continue;
                    if (isSameCodeRangeByIdentity(codeRange, selectedCodeRange)) continue;
                    // 选中函数内部几行时，调用图预览通常会返回中心整函数；手动对齐应保留用户真实选区。
                    if (isCodeRangeStrictlyContaining(codeRange, selectedCodeRange)) continue;
                    if (ranges.some(existing => isSameCodeRangeByIdentity(existing, codeRange))) continue;
                    ranges.push(codeRange);
                }
                return ranges;
            }

            return [selectedCodeRange];
        };
 
        const getSuggestedBlockName = (type) => {
            if (!currentSelection.value) return '';
            if (type === 'doc') {
                return extractPlainTextFromMarkdown(currentSelection.value.content || '', 40) || '需求块';
            }
            const block = currentCodeSelectionBlock.value;
            if (block) {
                return getCodeBlockFunctionName(block);
            }
            return getCodeBlockFunctionName({ content: currentSelection.value.content });
        };
 
        const initializeManualActionState = ({ defaultTab = null } = {}) => {
            if (defaultTab) {
                manualActionTab.value = defaultTab;
            } else {
                manualActionTab.value = 'createAlignment';
            }
            selectedExistingAlignmentId.value = '';
            newAlignmentName.value = '';
            newBlockName.value = currentSelection.value
                ? getSuggestedBlockName(currentSelection.value.type === 'code' ? 'code' : 'doc')
                : '';
        };
        
        const buildFileTree = (files, fileType) => {
            const tree = [];
            const root = {};

            files.forEach(path => {
                // 兼容'\'和'/'两种路径分隔符
                const parts = path.replace(/\\/g, '/').split('/');
                let currentLevel = root;

                parts.forEach((part, index) => {
                    if (!currentLevel[part]) {
                        currentLevel[part] = {};
                    }

                    if (index === parts.length - 1) {
                        // 这是文件节点
                        currentLevel[part].__isFile = true;
                        currentLevel[part].__path = path;
                        currentLevel[part].__fileType = fileType;
                    }
                    currentLevel = currentLevel[part];
                });
            });

            const convertToTreeNodes = (node, pathPrefix = '') => {
                return Object.keys(node).map(key => {
                    const currentPath = pathPrefix ? `${pathPrefix}/${key}` : key;
                    if (key.startsWith('__')) return null;

                    const childNode = node[key];
                    if (childNode.__isFile) {
                        return {
                            label: key,
                            path: childNode.__path,
                            type: 'file',
                            fileType: childNode.__fileType,
                            icon: childNode.__fileType === 'doc' ? 'fas fa-file-word' : 'fas fa-file-code'
                        };
                    } else {
                        return {
                            label: key,
                            path: currentPath,
                            type: 'directory',
                            fileType: fileType,
                            icon: 'fas fa-folder',
                            children: convertToTreeNodes(childNode, currentPath).filter(n => n)
                        };
                    }
                }).filter(n => n);
            };

            return convertToTreeNodes(root);
        };
        
        //监听 projectFiles.value.doc_files 变化
        watch(
          () => projectFiles.value.doc_files,
          (newFiles) => {
            docFileTree.value = buildFileTree(newFiles, 'doc');
          },
          { immediate: true }
        );
        
        //监听 projectFiles.value.code_files 变化
        watch(
          () => projectFiles.value.code_files,
          (newFiles) => {
            codeFileTree.value = buildFileTree(newFiles, 'code');
          },
          { immediate: true }
        );
 
        //const docFileTree = computed(() => buildFileTree(projectFiles.value.doc_files, 'doc'));
        //const codeFileTree = computed(() => buildFileTree(projectFiles.value.code_files, 'code'));

        const handleNodeClick = (data) => {
            if (data.type === 'file') {
                fetchFileContent(data.path, data.fileType);
            }
        };

        // ===== 文件右键菜单：选中整个文件 =====
        const contextMenuVisible = Vue.ref(false)
        const contextMenuX = Vue.ref(0)
        const contextMenuY = Vue.ref(0)
        const contextMenuNode = Vue.ref(null)

        // 右键文件节点：记录位置和节点数据（文件夹不弹菜单）
        const handleNodeContextmenu = (event, data) => {
          if (data.type !== 'file') return
          event.preventDefault()
          contextMenuNode.value = data
          contextMenuX.value = event.clientX
          contextMenuY.value = event.clientY
          contextMenuVisible.value = true
        }

        // 点击页面其他地方时关闭菜单
        document.addEventListener('click', () => { contextMenuVisible.value = false })

        // 循环分页，取回代码文件的完整纯文本（各页是完整内容的连续切片，直接拼接）
        const fetchWholeCodeContent = async (fileName) => {
          let page = 1
          let totalPages = 1
          const parts = []
          do {
            const response = await axios.get('/project/file-content', {
              params: { path: projectPath.value, filename: fileName, type: 'code', page }
            })
            if (response.data.status !== 'success') {
              throw new Error(response.data.message || '读取文件内容失败')
            }
            parts.push(response.data.content || '')
            totalPages = response.data.pagination?.total_pages || 1
            page++
          } while (page <= totalPages)
          return parts.join('')
        }

        // 右键菜单点击：全选文件并弹出对齐弹窗（复用 prepareCodeSelectionDialog）
        const selectWholeFile = async () => {
          const data = contextMenuNode.value
          contextMenuVisible.value = false
          if (!data) return

          // 只允许代码文件
          if (data.fileType && data.fileType !== 'code') {
            ElMessage.warning('只有代码文件支持此操作')
            return
          }

          try {
            // 1. 先走现有的文件加载流程，保证 selectedCodeFile / 视图状态一致
            await fetchFileContent(data.path, data.fileType)

            // 2. 取完整文件内容（所有分页拼接）
            const content = await fetchWholeCodeContent(data.path)
            if (!content.trim()) {
              ElMessage.warning('文件内容为空')
              return
            }

            // 行数：末尾有换行时去掉最后一段空串
            const lineCount = content.endsWith('\n')
              ? content.split('\n').length - 1
              : content.split('\n').length

            // 3. 构造与鼠标选中完全一致的 payload，复用现有弹窗
            await prepareCodeSelectionDialog({
              type: 'code',
              documentId: selectedCodeFile.value,
              start: 0,
              end: createOffsetIndex(content).length,
              startLine: 1,
              endLine: lineCount,
              content
            })
          } catch (e) {
            console.error(e)
            ElMessage.error('选中整个文件失败：' + e.message)
          }
        }

        /***********************
         * 文件上传
         ***********************/
        // 记录文件操作的类型
        const selectionModeTmp = ref('')

        const addFile = (fileType, selectionMode) => {
          if (fileType === 'doc') {
            dialogParseDocMethodVisible.value = true;
            selectionModeTmp.value = selectionMode;
            return;
          }
          // 其他类型直接上传
          startUpload(fileType, selectionMode, 'default');
        };

        const handleConfirmParseDocMethod = () => {
          if (selectionModeTmp.value === 'manual-alignment') {
              chooseManualAlignmentFile(parseDocMethod.value, {
                expandCallGraph: manualImportExpandCallGraph.value,
                callGraphDepth: manualImportCallGraphDepth.value
              });
          } else if (selectionModeTmp.value === 'folder') {
              startUpload('doc', 'folder', parseDocMethod.value);
          } else {
              startUpload('doc', 'file', parseDocMethod.value);
          }
          dialogParseDocMethodVisible.value = false;
        };
        
        const manualImportReportVisible = ref(false);
        const manualImportReport = ref({ summary: {}, details: [], failures: [], message: '' });
        const manualImportActiveTab = ref('success');
        const manualImportDetailPage = ref(1);
        const manualImportFailurePage = ref(1);
        const manualImportCurrentDetail = computed(() =>
            manualImportReport.value.details[manualImportDetailPage.value - 1] || null);
        const manualImportCurrentFailure = computed(() =>
            manualImportReport.value.failures[manualImportFailurePage.value - 1] || null);
        const manualImportRecomputeLoading = ref(false);
        const manualImportConfirmLoading = ref(false);
        const manualImportResultExpandCallGraph = ref(true);
        const manualImportResultCallGraphDepth = ref(1);
        const manualImportGraphPreviews = ref([]);
        const manualImportGraphWarnings = ref([]);
        const manualImportGraphError = ref('');
        const manualImportGraphNeedsRefresh = computed(() => {
            const detail = manualImportCurrentDetail.value;
            if (!detail || !manualImportResultExpandCallGraph.value) return false;
            return detail.preview_expand_call_graph !== true
                || Number(detail.preview_call_graph_depth || 0) !== Number(manualImportResultCallGraphDepth.value || 1);
        });
        const manualImportStageLabels = {
            parse: '标记解析', locate: '需求原文定位', code_match: '入口函数匹配',
            code_source: '代码文件读取', database: '数据库保存', upload: '文件上传或转换'
        };
        const resetManualImportDetailControls = (detail = manualImportCurrentDetail.value) => {
            manualImportGraphPreviews.value = Array.isArray(detail?.call_graph_previews)
                ? detail.call_graph_previews : [];
            manualImportGraphWarnings.value = Array.isArray(detail?.call_graph_warnings)
                ? detail.call_graph_warnings : [];
            manualImportGraphError.value = detail?.call_graph_error || '';
            if (manualImportGraphPreviews.value.length) {
                nextTick(() => renderManualImportCallGraphs().catch(error => {
                    console.warn('恢复导入结果调用图预览失败:', error);
                }));
            }
        };
        watch(manualImportCurrentDetail, detail => resetManualImportDetailControls(detail));
        const manualImportGraphTransforms = new Map();
        const applyManualImportGraphTransform = (index) => {
            const wrapper = document.getElementById(`manual-import-call-graph-${index}`);
            const transform = manualImportGraphTransforms.get(index);
            if (!wrapper || !transform) return;
            wrapper.style.transform = `translate(${transform.x}px, ${transform.y}px) scale(${transform.zoom})`;
        };
        const fitManualImportGraph = (index) => {
            const viewport = document.getElementById(`manual-import-call-graph-viewport-${index}`);
            const wrapper = document.getElementById(`manual-import-call-graph-${index}`);
            const svg = wrapper?.querySelector('svg');
            if (!viewport || !wrapper || !svg) return;
            wrapper.style.transform = 'translate(0px, 0px) scale(1)';
            const svgRect = svg.getBoundingClientRect();
            const availableWidth = Math.max(viewport.clientWidth - 32, 160);
            const availableHeight = Math.max(viewport.clientHeight - 32, 160);
            const zoom = Math.max(0.08, Math.min(1, availableWidth / Math.max(svgRect.width, 1),
                availableHeight / Math.max(svgRect.height, 1)));
            manualImportGraphTransforms.set(index, {
                zoom,
                x: (viewport.clientWidth - svgRect.width * zoom) / 2,
                y: (viewport.clientHeight - svgRect.height * zoom) / 2,
            });
            applyManualImportGraphTransform(index);
        };
        const initializeManualImportGraphViewport = (index) => {
            const viewport = document.getElementById(`manual-import-call-graph-viewport-${index}`);
            const wrapper = document.getElementById(`manual-import-call-graph-${index}`);
            const svg = wrapper?.querySelector('svg');
            if (!viewport || !wrapper || !svg) return;
            svg.removeAttribute('width');
            svg.style.width = 'auto';
            svg.style.height = 'auto';
            svg.style.maxWidth = 'none';
            wrapper.style.transformOrigin = '0 0';
            if (!viewport.dataset.manualGraphBound) {
                let dragging = false;
                let startX = 0;
                let startY = 0;
                let originX = 0;
                let originY = 0;
                viewport.addEventListener('wheel', event => {
                    event.preventDefault();
                    const current = manualImportGraphTransforms.get(index) || { zoom: 1, x: 0, y: 0 };
                    const rect = viewport.getBoundingClientRect();
                    const mouseX = event.clientX - rect.left;
                    const mouseY = event.clientY - rect.top;
                    const nextZoom = Math.max(0.08, Math.min(6, current.zoom * (event.deltaY > 0 ? 0.9 : 1.1)));
                    const ratio = nextZoom / current.zoom;
                    manualImportGraphTransforms.set(index, {
                        zoom: nextZoom,
                        x: mouseX - (mouseX - current.x) * ratio,
                        y: mouseY - (mouseY - current.y) * ratio,
                    });
                    applyManualImportGraphTransform(index);
                }, { passive: false });
                viewport.addEventListener('mousedown', event => {
                    if (event.button !== 0) return;
                    const current = manualImportGraphTransforms.get(index) || { zoom: 1, x: 0, y: 0 };
                    dragging = true;
                    startX = event.clientX;
                    startY = event.clientY;
                    originX = current.x;
                    originY = current.y;
                    viewport.classList.add('is-dragging');
                });
                window.addEventListener('mousemove', event => {
                    if (!dragging) return;
                    const current = manualImportGraphTransforms.get(index) || { zoom: 1, x: 0, y: 0 };
                    manualImportGraphTransforms.set(index, {
                        zoom: current.zoom,
                        x: originX + event.clientX - startX,
                        y: originY + event.clientY - startY,
                    });
                    applyManualImportGraphTransform(index);
                });
                window.addEventListener('mouseup', () => {
                    dragging = false;
                    viewport.classList.remove('is-dragging');
                });
                viewport.addEventListener('dblclick', () => fitManualImportGraph(index));
                viewport.dataset.manualGraphBound = 'true';
            }
            requestAnimationFrame(() => fitManualImportGraph(index));
        };
        const renderManualImportCallGraphs = async () => {
            await nextTick();
            for (let index = 0; index < manualImportGraphPreviews.value.length; index += 1) {
                const preview = manualImportGraphPreviews.value[index];
                const element = document.getElementById(`manual-import-call-graph-${index}`);
                if (!element || !preview?.mermaid_code) continue;
                await renderMermaidIntoElement(element, preview.mermaid_code, `manual-import-call-graph-${index}`);
                initializeManualImportGraphViewport(index);
            }
        };
        const recomputeManualImportCallGraph = async () => {
            const detail = manualImportCurrentDetail.value;
            if (!detail || !Array.isArray(detail.entry_code_block_ids) || !detail.entry_code_block_ids.length) {
                manualImportGraphError.value = '当前导入结果缺少入口代码块，请重新上传对齐文件。';
                return;
            }
            manualImportRecomputeLoading.value = true;
            manualImportGraphError.value = '';
            manualImportGraphWarnings.value = [];
            manualImportGraphPreviews.value = [];
            try {
                const projectId = new URLSearchParams(window.location.search).get('project_id') || '';
                const response = await axios.post('/api/manual-alignments/recompute-call-graph', {
                    projectPath: projectPath.value,
                    project_id: projectId,
                    alignment_id: detail.alignment_id,
                    entry_code_block_ids: detail.entry_code_block_ids,
                    expand_call_graph: manualImportResultExpandCallGraph.value,
                    call_graph_depth: manualImportResultCallGraphDepth.value,
                    preview_only: true,
                }, { timeout: 120000 });
                if (response.data?.status !== 'success') {
                    throw new Error(response.data?.message || '重新计算调用图失败');
                }
                const nextExpanded = Number(response.data.expanded_code_blocks || 0);
                const detailIndex = manualImportDetailPage.value - 1;
                manualImportReport.value.details[detailIndex] = {
                    ...detail,
                    code_block_count: Number(response.data.code_block_count || 0),
                    expanded_code_blocks: nextExpanded,
                    preview_call_graph_depth: Number(response.data.call_graph_depth || 1),
                    preview_expand_call_graph: Boolean(response.data.expand_call_graph),
                    call_graph_previews: Array.isArray(response.data.previews) ? response.data.previews : [],
                    call_graph_warnings: response.data.warnings || [],
                    call_graph_error: '',
                };
                manualImportGraphPreviews.value = Array.isArray(response.data.previews)
                    ? response.data.previews : [];
                manualImportGraphWarnings.value = response.data.warnings || [];
                if (manualImportResultExpandCallGraph.value && !manualImportGraphPreviews.value.length) {
                    manualImportGraphError.value = '调用范围已更新，但当前入口没有可展示的调用关系。';
                }
                try {
                    await renderManualImportCallGraphs();
                } catch (renderError) {
                    console.warn('调用图范围已更新，但预览渲染失败:', renderError);
                    manualImportGraphError.value = `调用范围已更新，但图形预览失败：${renderError.message || renderError}`;
                }
                ElMessage.success(response.data.message || '当前条目的调用图预览已生成');
            } catch (error) {
                console.error('重新计算导入结果调用图失败:', error);
                manualImportGraphError.value = error.response?.data?.message || error.message || '重新计算调用图失败';
            } finally {
                manualImportRecomputeLoading.value = false;
            }
        };
        const showManualImportReport = (data, fallbackMessage = '') => {
            const details = Array.isArray(data?.details) ? data.details.slice() : [];
            const failures = Array.isArray(data?.failures) ? data.failures.slice() : [];
            if (!failures.length && fallbackMessage) {
                failures.push({ title: '文件未能导入', stage: 'upload', message: fallbackMessage,
                    requested_functions: [], content: '' });
            }
            manualImportReport.value = {
                summary: data?.summary || {}, details, failures,
                message: data?.message || fallbackMessage || '导入完成，请查看未导入条目。'
            };
            manualImportActiveTab.value = details.length ? 'success' : 'failure';
            manualImportDetailPage.value = 1;
            manualImportFailurePage.value = 1;
            manualImportResultExpandCallGraph.value = Boolean(data?.summary?.expand_call_graph);
            manualImportResultCallGraphDepth.value = Number(data?.summary?.call_graph_depth || 1);
            resetManualImportDetailControls(details[0] || null);
            manualImportReportVisible.value = true;
        };
        const confirmManualAlignmentImport = async () => {
            const items = manualImportReport.value.details || [];
            if (!items.length) {
                ElMessage.warning('没有待确认导入的成功条目');
                return;
            }
            manualImportConfirmLoading.value = true;
            try {
                const projectId = new URLSearchParams(window.location.search).get('project_id') || '';
                const response = await axios.post('/api/manual-alignments/confirm-import', {
                    projectPath: projectPath.value,
                    project_id: projectId,
                    expand_call_graph: manualImportResultExpandCallGraph.value,
                    call_graph_depth: manualImportResultCallGraphDepth.value,
                    items: items.map(item => ({
                        index: item.index,
                        alignment_id: item.alignment_id,
                        title: item.title,
                        source_filename: item.source_filename,
                        matched_functions: item.matched_functions,
                        entry_code_block_ids: item.entry_code_block_ids,
                        staged_requirement: item.staged_requirement,
                    })),
                }, { timeout: 300000 });
                if (response.data?.status !== 'success') {
                    throw new Error(response.data?.message || '确认导入失败');
                }
                alignType.value = 'req2code';
                viewMode.value = 'all';
                alignmentPage.value = 1;
                await Promise.allSettled([
                    fetchProjectMetadata(), fetchAllAlignments(), fetchAlignments(),
                    fetchAlignmentSidebarPage(), fetchSidebarBlocksPage(true),
                    refreshStatsData({ silent: true }),
                ]);
                manualImportReportVisible.value = false;
                ElMessage.success({
                    message: response.data.message || `已确认导入 ${items.length} 条对齐关系`,
                    duration: 6000,
                    showClose: true,
                });
            } catch (error) {
                console.error('确认导入对齐关系失败:', error);
                ElMessage.error(error.response?.data?.message || error.message || '确认导入失败');
            } finally {
                manualImportConfirmLoading.value = false;
            }
        };
        const uploadManualAlignmentFile = async () => {
          try {
            await ElMessageBox.confirm(
              '上传文件仅用于解析待导入的对齐关系，不会加入项目文件列表，也不会立即写入数据库。解析完成后可统一设置调用图，并在结果弹窗中点击“确认导入”；届时仅替换成功条目对应的重叠关系并清理其问题单。是否继续？',
              '增量导入对齐关系',
              {
                confirmButtonText: '继续上传',
                cancelButtonText: '取消',
                type: 'warning'
              }
            );
          } catch (error) {
            if (error === 'cancel' || error === 'close') return;
            ElMessage.error(`打开上传确认失败：${error.message || error}`);
            return;
          }
          selectionModeTmp.value = 'manual-alignment';
          manualImportExpandCallGraph.value = false;
          manualImportCallGraphDepth.value = 1;
          dialogParseDocMethodVisible.value = true;
        };

        const chooseManualAlignmentFile = (manualParseDocMethod = 'default', options = {}) => {
          const input = document.createElement('input');
          input.type = 'file';
          input.accept = '.docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document';
          input.onchange = async (event) => {
            const file = event.target.files?.[0];
            if (!file) return;
            if (!file.name.toLowerCase().endsWith('.docx')) {
              ElMessage.warning('请选择 DOCX 格式的对齐文件');
              return;
            }
            const loading = ElLoading.service({
              lock: true,
              text: '正在提取对齐关系并定位需求原文…',
              background: 'rgba(0, 0, 0, 0.45)'
            });
            try {
              const formData = new FormData();
              formData.append('file', file);
              formData.append('projectPath', projectPath.value);
              formData.append('project_id', new URLSearchParams(window.location.search).get('project_id') || '');
              formData.append('parseDocMethod', manualParseDocMethod);
              formData.append('expand_call_graph', options.expandCallGraph ? 'true' : 'false');
              formData.append('call_graph_depth', String(options.callGraphDepth || 1));
              formData.append('preview_only', 'true');
              //formData.append('replaceExistingAlignments', 'true');
              const response = await axios.post('/api/manual-alignments/import', formData, {
                timeout: 120000
              });
              if (response.data.status !== 'success') {
                showManualImportReport(response.data, response.data.message || '上传对齐文件失败');
                return;
              }
              const summary = response.data.summary || {};
              const hasFailures = Array.isArray(response.data.failures) && response.data.failures.length > 0;
              // Parsing is only staged here. No alignment is written until the user confirms the result dialog.
              showManualImportReport(response.data);
              if (!hasFailures) ElMessage.success({
                message: `解析完成，共 ${summary.generated_alignments || 0} 条待确认导入`,
                duration: 5000,
                showClose: true,
              });
            } catch (error) {
              const data = error.response?.data;
              const message = data?.message || error.message || '未知错误';
              showManualImportReport(data, `上传对齐文件失败：${message}`);
            } finally {
              loading.close();
            }
          };
          input.click();
        };

        // ================== startUpload：改成功分支和进度回调 ==================
        const startUpload = (fileType, selectionMode, parseDocMethod) => {
          const input = document.createElement('input');
          input.type = 'file';
          input.multiple = true;
          if (selectionMode === 'folder') {
            input.multiple = true;
            input.webkitdirectory = true;
            selectionModeTmp.value = '';
          }
          if (fileType === 'doc') {
            input.accept = '.md,.docx,.doc';
          }
          input.onchange = async (e) => {
            const files = e.target.files;
            if (!files || files.length === 0) {
              return;
            }

            const formData = new FormData();
            formData.append('path', projectPath.value);
            formData.append('fileType', fileType);
            formData.append('parseDocMethod', parseDocMethod);
            formData.append('project_id', getProjectId());
            for (let i = 0; i < files.length; i++) {
              const path = files[i].webkitRelativePath || files[i].name;
              formData.append('files', files[i], path);
            }

            // 【改】每次上传创建一张独立卡片
            const card = reactive({
              id: ++uploadTaskSeq,
              taskId: null,
              text: '文件上传中...',
              percent: 0,
              timer: null
            })
            uploadTasks.value.push(card)

            try {
              const response = await axios.post('/project/upload-files-async', formData, {
                headers: {
                  'Content-Type': 'multipart/form-data'
                },
                onUploadProgress: (ev) => {
                  if (ev.total) {
                    card.percent = Math.round(ev.loaded * 100 / ev.total)   // 【改】更新自己的卡片
                  }
                }
              });

              if (response.data.status === 'success') {
                card.taskId = response.data.task_id     // 【改】记录到卡片上
                startUploadPolling(card)                // 【改】卡片自己轮询
              } else {
                removeUploadTask(card)
                ElMessageBox.alert(`上传失败: ${response.data.message}`, '提示', {
                  confirmButtonText: '知道了',
                  type: 'error'
                });
              }
            } catch (err) {
              removeUploadTask(card)                    // 【改】只移除自己的卡片
              console.error("Error uploading files:", err);
              ElMessageBox.alert(`上传文件时发生网络错误: ${err.message}`, '提示', {
                confirmButtonText: '知道了',
                type: 'error'
              });
            }
          };
          input.click();
        };
         
        // ================== 轮询：每张卡片一个定时器 ==================
        const startUploadPolling = (card) => {
          card.text = '文档处理中，请稍候...'
          card.percent = null

          card.timer = setInterval(async () => {
            try {
              const res = await axios.get(`/api/upload-task-status/${card.taskId}`)
              const data = res.data.data
              if (!data) return

              if (data.state === 'PENDING') {
                card.text = '排队等待中...'
                card.percent = null
              } else if (data.state === 'PROCESSING') {
                card.text = data.title || '文档处理中...'
                card.percent = data.currentProgress ?? null
              } else if (data.state === 'SUCCESS') {
                removeUploadTask(card)
                ElMessageBox.alert('文件上传成功！', '提示', {
                  confirmButtonText: '知道了',
                  type: 'success'
                })
                await fetchProjectMetadata()
              } else if (data.state === 'FAILURE') {
                removeUploadTask(card)
                ElMessageBox.alert(`上传失败: ${data.title || '处理失败'}`, '提示', {
                  confirmButtonText: '知道了',
                  type: 'error'
                })
              }
            } catch (e) {
              console.error('[upload] 轮询出错:', e)
            }
          }, 2000)
        }

        // ================== 移除卡片（同时清掉它的定时器） ==================
        const removeUploadTask = (card) => {
          if (card.timer) {
            clearInterval(card.timer)
          }
          uploadTasks.value = uploadTasks.value.filter(t => t.id !== card.id)
        }

        // ================== 页面加载时恢复所有进行中的上传任务 ==================
        const resumeUploadTaskIfRunning = async () => {
          try {
            const res = await axios.get(`/api/upload-task-running/${getProjectId()}`)
            const list = res.data.data || []
            for (const item of list) {
              const card = reactive({
                id: ++uploadTaskSeq,
                taskId: item.taskId,
                text: item.title || '文档处理中...',
                percent: null,
                timer: null
              })
              uploadTasks.value.push(card)
              startUploadPolling(card)
            }
          } catch (e) { /* 查询失败不影响页面正常使用 */ }
        }

        /***********************
         * 统计数据计算
         ***********************/
        const normalizeDocBlockKey = (block) => {
            if (!block) return '';
            const filename = block.filename || block.documentId || '';
            const start = block.start ?? '';
            const end = block.end ?? '';
            return `${filename}::${start}::${end}`;
        };

        const normalizeCodeBlockKey = (block) => {
            if (!block) return '';
            const filename = block.file || block.filename || block.documentId || '';
            const startLine = block.startLine ?? (Array.isArray(block.range) ? block.range[0] : '');
            const endLine = block.endLine ?? (Array.isArray(block.range) ? block.range[1] : '');
            return `${filename}::${startLine}::${endLine}`;
        };

        const requirementStats = computed(() => {
            const stats = {};
            const docBlockMap = new Map();

            projectFiles.value.doc_files.forEach(docFile => {
                stats[docFile] = {
                    totalBlocks: 0,
                    alignedBlocks: new Set()
                };
            });

            (docBlocks.value || []).forEach(block => {
                const file = block.filename || block.documentId || '';
                if (!stats[file]) {
                    stats[file] = {
                        totalBlocks: 0,
                        alignedBlocks: new Set()
                    };
                }
                stats[file].totalBlocks += 1;
                docBlockMap.set(normalizeDocBlockKey(block), file);
            });

            allAlignmentItems.value.forEach(alignment => {
                if (Number(alignment.isCodeReview || 0) === 1) {
                    return;
                }
                (alignment.docRanges || []).forEach(range => {
                    const file = docBlockMap.get(normalizeDocBlockKey(range));
                    if (file && stats[file]) {
                        stats[file].alignedBlocks.add(normalizeDocBlockKey(range));
                    }
                });
            });

            const result = {};
            Object.entries(stats).forEach(([file, value]) => {
                result[file] = {
                    totalBlocks: value.totalBlocks,
                    alignedBlocks: value.alignedBlocks.size
                };
            });
            return result;
        });

        const totalRequirements = computed(() => {
            return Object.values(requirementStats.value).reduce((sum, stat) => sum + stat.totalBlocks, 0);
        });

        const totalAlignedRequirements = computed(() => {
            return Object.values(requirementStats.value).reduce((sum, stat) => sum + stat.alignedBlocks, 0);
        });

        const allAlignmentItems = computed(() => {
            const seen = new Set();
            const items = [];

            Object.values(allAlignments.value).forEach(alignments => {
                alignments.forEach(alignment => {
                    if (!alignment || !alignment.id || seen.has(alignment.id)) {
                        return;
                    }
                    seen.add(alignment.id);
                    items.push(alignment);
                });
            });

            return items;
        });

        const totalReviewedRequirements = computed(() => {
            return allAlignmentItems.value.filter(alignment => alignment.isReviewed).length;
        });

        const alignmentCountByType = computed(() => {
            const stats = {
                req2code: 0,
                code2req: 0,
                codeReview: 0
            };

            allAlignmentItems.value.forEach(alignment => {
                if (Number(alignment.isCodeReview || 0) === 1) {
                    stats.codeReview += 1;
                } else if (alignment.align_type === 'req2code') {
                    stats.req2code += 1;
                } else if (alignment.align_type === 'code2req') {
                    stats.code2req += 1;
                }
            });

            return stats;
        });

        const alignmentCountRows = computed(() => ([
            { key: 'req2code', label: '需求->代码', value: alignmentCountByType.value.req2code },
            { key: 'code2req', label: '代码->需求', value: alignmentCountByType.value.code2req },
            { key: 'codeReview', label: '纯代码审查', value: alignmentCountByType.value.codeReview }
        ]));

        const reviewProgressByType = computed(() => {
            const stats = {
                req2code: { total: 0, reviewed: 0 },
                code2req: { total: 0, reviewed: 0 },
                codeReview: { total: 0, reviewed: 0 }
            };

            allAlignmentItems.value.forEach(alignment => {
                let key = null;

                if (Number(alignment.isCodeReview || 0) === 1) {
                    key = 'codeReview';
                } else if (alignment.align_type === 'req2code') {
                    key = 'req2code';
                } else if (alignment.align_type === 'code2req') {
                    key = 'code2req';
                }

                if (!key) {
                    return;
                }

                stats[key].total += 1;
                if (alignment.isReviewed) {
                    stats[key].reviewed += 1;
                }
            });

            return stats;
        });

        const reviewProgressRows = computed(() => ([
            { key: 'req2code', label: '需求->代码', ...reviewProgressByType.value.req2code },
            { key: 'code2req', label: '代码->需求', ...reviewProgressByType.value.code2req },
            { key: 'codeReview', label: '纯代码审查', ...reviewProgressByType.value.codeReview }
        ]));

        const issueStatusRows = computed(() => ([
            { key: 'confirmed', label: '已确认', value: issueStatusStats.value.confirmed || 0, statusClass: 'confirmed' },
            { key: 'false_positive', label: '误报', value: issueStatusStats.value.false_positive || 0, statusClass: 'false_positive' },
            { key: 'unchecked', label: '未检查', value: issueStatusStats.value.unchecked || 0, statusClass: 'unconfirmed' },
            { key: 'all', label: '全部', value: issueStatusStats.value.all || 0, statusClass: '' }
        ]));

        const codeFileStats = computed(() => {
            const stats = {};
            const codeBlockMap = new Map();
            projectFiles.value.code_files.forEach(codeFile => {
                stats[codeFile] = {
                    totalBlocks: 0,
                    alignedBlocks: new Set(),
                    codeReviewBlocks: new Set(),
                    reviewedCodeReviewBlocks: new Set()
                };
            });

            (codeBlocks.value || []).forEach(block => {
                const file = block.file || block.filename || block.documentId || '';
                if (!stats[file]) {
                    stats[file] = {
                        totalBlocks: 0,
                        alignedBlocks: new Set(),
                        codeReviewBlocks: new Set(),
                        reviewedCodeReviewBlocks: new Set()
                    };
                }
                stats[file].totalBlocks += 1;
                codeBlockMap.set(normalizeCodeBlockKey(block), file);
            });

            allAlignmentItems.value.forEach(alignment => {
                (alignment.codeRanges || []).forEach(range => {
                    const key = normalizeCodeBlockKey(range);
                    const file = codeBlockMap.get(key);
                    if (!file || !stats[file]) {
                        return;
                    }

                    if (Number(alignment.isCodeReview || 0) === 1) {
                        stats[file].codeReviewBlocks.add(key);
                        if (alignment.isReviewed) {
                            stats[file].reviewedCodeReviewBlocks.add(key);
                        }
                    } else {
                        stats[file].alignedBlocks.add(key);
                    }
                });
            });

            const result = {};
            Object.entries(stats).forEach(([file, value]) => {
                result[file] = {
                    totalBlocks: value.totalBlocks,
                    alignedBlocks: value.alignedBlocks.size,
                    codeReviewBlocks: value.codeReviewBlocks.size,
                    reviewedCodeReviewBlocks: value.reviewedCodeReviewBlocks.size
                };
            });
            return result;
        });
        
        
        
        /***********************
         * 需求分解功能
         ***********************/
        
        // 清空项目所有结果的函数
        const clearAllResults = async () => {
            try {
                const urlParams = new URLSearchParams(window.location.search);
                const projectId = urlParams.get('project_id');
                const response = await axios.post('/api/clear-project-results', {
                    projectPath: projectPath.value,
                    project_id: projectId
                });
                
                if (response.data.status === 'success') {
                    // 清空前端状态
                    alignmentResults.value = [];
                    issues.value = [];
                    selectedIssue.value = null;
                    selectedIssueIds.value = new Set();
                    selectedDocFile.value = null;
                    selectedCodeFile.value = null;
                    
                    // 重新获取项目文件信息
                    await fetchProjectMetadata();
                } else {
                    throw new Error(response.data.message || '清空失败');
                }
            } catch (error) {
                console.error('清空结果时出现错误:', error);
                ElMessage.error(`清空失败: ${error.message}`);
                throw error;
            }
        };
        
        const startAutoSplit = async () => {
            if (projectFiles.value.doc_files.length === 0) {
                ElMessage.warning('请先添加需求文档');
                return;
            }
            
            // 显示确认对话框
            try {
                await ElMessageBox.confirm(
                    '需求分解将替换当前需求块，并重建需求块对应的初始化对齐关系；不会清空代码块或其他对齐关系。是否继续？',
                    '确认需求分解',
                    {
                        confirmButtonText: '确定分解',
                        cancelButtonText: '取消',
                        type: 'warning',
                        confirmButtonClass: 'el-button--danger'
                    }
                );
            } catch {
                return; // 用户取消操作
            }
            
            try {
                const urlParams = new URLSearchParams(window.location.search);
                const projectId = urlParams.get('project_id');
                ElMessage.info('开始需求分解...');
                const response = await axios.post('api/requirement-decomposition',{
                    projectPath: projectPath.value,
                    project_id: projectId
                });
                if(response.data.status==='success'){
                    ElMessage.success('需求分解完成！');
                    await loadAndRenderDocBlocks();
                    await fetchAlignments();
                    await fetchAllAlignments();
                }
                else{
                    ElMessage.error(`需求分解失败: ${response.data.message}`);
                }

            } catch (error) {
                console.error('需求分解过程中出现错误:', error);
                ElMessage.error(`需求分解失败: ${error.message}`);
            }
        }

        const splitDialogVisible = ref(false);
        const splitLoading = ref(false);

        const startAutoMarkdownSplit = async () => {
            if (projectFiles.value.doc_files.length === 0) {
                ElMessage.warning('请先添加需求文档');
                return;
            }
            splitDialogVisible.value = true;

        }

        const handleSplit = async (mode) => {
            if (splitLoading.value) return;
            splitLoading.value = true;

            try {
                const urlParams = new URLSearchParams(window.location.search);
                const projectId = urlParams.get('project_id');

                // 根据用户选择类型决定要不要清空数据
                if (mode === 'clear') {
                    await axios.post('/api/clear-project-results', {
                        projectPath: projectPath.value,
                        project_id: projectId
                    });

                    // 刷新界面状态
                    await fetchAlignments();
                    await fetchIssues();
                }

                const response = await axios.post('api/auto-markdown-split',{
                    projectPath: projectPath.value,
                    project_id: projectId
                });

                if(response.data.status==='success'){
                    ElMessage.success('自动分解完成！');
                    await loadAndRenderDocBlocks();
                    await fetchAlignments();
                    await fetchAllAlignments();
                    await fetchAlignmentSidebarPage();
                    splitDialogVisible.value = false;
                }
                else{
                    ElMessage.error(`自动分解失败: ${response.data.message}`);
                }

            } catch (error) {
                console.error('自动分解过程中出现错误:', error);
                ElMessage.error(`自动分解失败: ${error.message}`);
            } finally {
                splitLoading.value = false;
            }
        }

        // 在点击纯代码审查时判断有没有代码分解过，如果没有就自动进行代码分解(不清空一致性审查数据)
        const AutoCodeSplit = async () => {
            if (projectFiles.value.code_files.length === 0) {
                ElMessage.warning('请先添加代码文件');
                return;
            }
            try {
                const response = await axios.post('/api/code-decomposition', {
                    projectPath: projectPath.value
                });
                if (response.data.status === 'success') {
                    projectCallGraphMetadata.value = normalizeCallGraphMetadata({
                        status: response.data.call_graph_status,
                        error_message: response.data.call_graph_message,
                    });
                    ElMessage.success('代码分解完成！');
                    await loadAndRenderCodeBlocks();
                } else {
                    ElMessage.error(`代码分解失败: ${response.data.message}`);
                }

                // 1. 获取代码分块
                const chunksResponse = await axios.get('/api/get-code-chunks', {
                    params: { projectPath: projectPath.value }
                });
                const codeBlocks = chunksResponse.data.data || [];
                if (codeBlocks.length === 0) {
                    ElMessage.warning('未找到代码分块，请检查代码分解结果');
                    return;
                }

                const urlParams = new URLSearchParams(window.location.search);
                const projectId = urlParams.get('project_id');

                // 调用后端添加数据
                const result = await axios.post('/api/add-code-data', {
                    project_id: projectId,
                    code_blocks: codeBlocks,
                });

            } catch (error) {
                ElMessage.error(`代码块入库失败: ${error.message}`);
            }
        }


        const startAutoCodeSplit = async (isOneClick = true) => {
            if (projectFiles.value.code_files.length === 0) {
                ElMessage.warning('请先添加代码文件');
                return;
            }
            if (isOneClick) {
                try {
                    await ElMessageBox.confirm(
                        '代码分解将替换当前代码块并重建调用图；不会清空需求块或已有对齐关系。是否继续？',
                        '确认代码分解',
                        {
                            confirmButtonText: '确定分解',
                            cancelButtonText: '取消',
                            type: 'warning',
                            confirmButtonClass: 'el-button--danger'
                        }
                    );
                } catch {
                    return;
                }
            }
            try {
                const response = await axios.post('/api/code-decomposition', {
                    projectPath: projectPath.value
                });
                if (response.data.status === 'success') {
                     projectCallGraphMetadata.value = normalizeCallGraphMetadata({
                        status: response.data.call_graph_status,
                        error_message: response.data.call_graph_message,
                    });
                    ElMessage.success('代码分解完成！');
                    await loadAndRenderCodeBlocks();
                    await fetchAlignments();
                    await fetchAllAlignments();
                } else {
                    ElMessage.error(`代码分解失败: ${response.data.message}`);
                }
            } catch (error) {
                console.error('代码分解过程中出现错误:', error);
                ElMessage.error(`代码分解失败: ${error.message}`);
            }
            // 获取所有代码块，进行入库操作，方便单个的纯代码审查
            try {
                // 1. 获取代码分块
                const chunksResponse = await axios.get('/api/get-code-chunks', {
                    params: { projectPath: projectPath.value }
                });
                const codeBlocks = chunksResponse.data.data || [];
                if (codeBlocks.length === 0) {
                    ElMessage.warning('未找到代码分块，请检查代码分解结果');
                    return;
                }

                const urlParams = new URLSearchParams(window.location.search);
                const projectId = urlParams.get('project_id');

                // 调用后端添加数据
                const result = await axios.post('/api/add-code-data', {
                    project_id: projectId,
                    code_blocks: codeBlocks,
                });

                // 刷新列表
                await refreshBlocksAndAlignments()

            } catch (error) {
                ElMessage.error(`代码块入库失败: ${error.message}`);
            }
        };

        /***********************
         * 自动对齐功能
         ***********************/
        const ensureRequirementDecompositionReady = async () => {
            if (projectFiles.value.doc_files.length === 0) {
                ElMessage.warning('请先添加需求文档');
                return false;
            }

            try {
                const chunksResponse = await axios.get('/api/get-requirement-chunks', {
                    params: { projectPath: projectPath.value }
                });
                const requirements = chunksResponse.data.data || [];
                if (requirements.length > 0) {
                    return true;
                }
            } catch (error) {
                console.error('检查需求分解结果失败:', error);
            }

            ElMessage.info('未找到需求分解结果，正在进行需求分解...');

            let success = false;
            const projectId = getProjectId();
            try {
                const respAnno = await axios.post('api/requirement-decomposition', {
                    projectPath: projectPath.value,
                    project_id: projectId
                });
                if (respAnno.data && respAnno.data.status === 'success') {
                    success = true;
                }
            } catch (e) {
                console.warn('基于标注的需求分解失败，将尝试自动Markdown分解:', e);
            }

            if (!success) {
                try {
                    const respAuto = await axios.post('api/auto-markdown-split', {
                        projectPath: projectPath.value,
                        project_id: projectId
                    });
                    if (respAuto.data && respAuto.data.status === 'success') {
                        success = true;
                    }
                } catch (e) {
                    console.error('自动Markdown需求分解失败:', e);
                }
            }

            if (!success) {
                ElMessage.error('需求分解失败，请检查项目文档或标注结果');
                return false;
            }

            await loadAndRenderDocBlocks();
            await fetchAlignments();
            await fetchAllAlignments();

            try {
                const chunksResponse = await axios.get('/api/get-requirement-chunks', {
                    params: { projectPath: projectPath.value }
                });
                const requirements = chunksResponse.data.data || [];
                if (requirements.length > 0) {
                    ElMessage.success('需求分解完成，已生成需求块');
                    return true;
                }
            } catch (error) {
                console.error('需求分解完成后检查结果失败:', error);
            }

            ElMessage.error('需求分解完成但未找到有效需求块，请检查项目配置');
            return false;
        };

        const ensureCodeDecompositionReady = async () => {
            if (projectFiles.value.code_files.length === 0) {
                ElMessage.warning('请先添加代码文件');
                return false;
            }

            try {
                const chunksResponse = await axios.get('/api/get-code-chunks', {
                    params: { projectPath: projectPath.value }
                });
                const codeBlocks = chunksResponse.data.data || [];
                if (codeBlocks.length > 0) {
                    return true;
                }
            } catch (error) {
                console.error('检查代码分解结果失败:', error);
            }

            ElMessage.info('未找到代码分解结果，正在进行代码分解...');

            let success = false;
            try {
                const resp = await axios.post('/api/code-decomposition', {
                    projectPath: projectPath.value
                });
                if (resp.data && resp.data.status === 'success') {
                    projectCallGraphMetadata.value = normalizeCallGraphMetadata({
                        status: resp.data.call_graph_status,
                        error_message: resp.data.call_graph_message,
                    });
                    success = true;
                }
            } catch (e) {
                console.error('代码分解失败:', e);
            }

            if (!success) {
                ElMessage.error('代码分解失败，请检查项目代码目录');
                return false;
            }

            await loadAndRenderCodeBlocks();

            try {
                const chunksResponse = await axios.get('/api/get-code-chunks', {
                    params: { projectPath: projectPath.value }
                });
                const codeBlocks = chunksResponse.data.data || [];
                if (codeBlocks.length > 0) {
                    ElMessage.success('代码分解完成，已生成代码块');
                    return true;
                }
            } catch (error) {
                console.error('代码分解完成后检查结果失败:', error);
            }

            ElMessage.error('代码分解完成但未找到有效代码块，请检查项目配置');
            return false;
        };

        const ensureDecompositionReady = async () => {
            const reqOk = await ensureRequirementDecompositionReady();
            if (!reqOk) return false;
            const codeOk = await ensureCodeDecompositionReady();
            if (!codeOk) return false;
            return true;
        };

        const stopAutoAlignment = async () => {
            if (!AlignTaskId.value) return;

            try {
                await axios.post(`/api/stop-task/${AlignTaskId.value}`)
                clearInterval(pollingTimer.value)
                pollingTimer.value = null
                isAutoAligning.value = false;
                stopProgress();
                await clearTaskState()
            } catch (err) {
                ElMessage.warning(`停止失败: ${err.message}`);
            }
        };

        const getProjectId = () => {
            const urlParams = new URLSearchParams(window.location.search);
            return urlParams.get('project_id') || ''
        }

        /**
         * 清理 localStorage (任务完成/失败/过期时调用)
         *
         */
        const clearTaskState = async () => {
            // 调用后端清理
            const projectId = getProjectId()
            try {
                await axios.post('/api/task-snapshot/clear', {project_id: projectId, category: 'align'});
            } catch (e) {
                // 静默失败
            }

            localStorage.removeItem(STORAGE_ALIGN_KEY())
        }


        const forceResetState = () => {
            if (pollingTimer.value) {
                clearInterval(pollingTimer.value)
                pollingTimer.value = null
            }
            AlignTaskId.value = ''
            nextTaskId.value = null
            nextTaskTotal.value = 0
            AlignCurrentTotal.value = 0
            isAutoAligning.value = false
            stopProgress()
        }

        /**
         * 页面刷新后恢复任务状态
         * 先读 localStorage, 在调后端 //get-progress/<task_id> 确认Celery任务还活着
         */
        const restoreTaskState = async () => {
            const projectId = getProjectId()
            if (!projectId) return;

            try {
                // 从后端读快照，代替localStorage
                const resp = await axios.get(`/api/task-snapshot/${projectId}/align`);
                const snap = resp.data?.data;

                // 没有进行中的任务
                if (!snap || !snap.isRunning) return;

                // 恢复变量 (从 snap 读，不再从state读）
                AlignTaskId.value = snap.taskId || ''
                nextTaskId.value = snap.nextTaskId || null
                AlignCurrentTotal.value = snap.currentTotal || 0
                nextTaskTotal.value = snap.task2Total || 0

                if (!snap.nextTaskId && (snap.task2Total || 0) > 0) {
                    AlignCurrentTotal.value = snap.task2Total
                } else {
                    AlignCurrentTotal.value = snap.currentTotal || 0
                }

                if (!AlignTaskId.value) return;

                // 1. 先查当前任务在 Celery 里的真实状态
                const statusResp = await axios.get(`/get-progress/${AlignTaskId.value}`);
                const data = statusResp.data?.data || {};
                const celeryState = data.state ?? 'PENDING';

                // 2. 根据状态决定怎么恢复
                if (celeryState === 'PENDING' || celeryState === 'PROGRESS') {
                    // 任务还在跑，直接恢复进度条 + 轮询
                    startProgress(snap.title || '任务处理中', AlignCurrentTotal.value)
                    updateProgress(data.current || 0, data.name || '')
                    alignmentProgress.value.current = data.current || 0
                    alignmentProgress.value.total = AlignCurrentTotal.value
                    isAutoAligning.value = true

                    if (!pollingTimer.value) {
                        pollingTimer.value = setInterval(getProgress, 2000)
                    }
                    return
                }

                if (celeryState === 'SUCCESS') {
                    // 当前任务已完成，看看有没有下一个
                    if (nextTaskId.value) {
                        // 查一下 task2 的状态
                        const resp2 = await axios.get(`/get-progress/${nextTaskId.value}`);
                        const d2Current = resp2.data.meta?.current;
                        const d2Name = resp2.data.meta?.name;
                        const s2 = resp2.data.state ?? 'PENDING';

                        if (s2 === 'PENDING' || s2 === 'PROGRESS') {
                            // task2 还在跑，切换到 task2 恢复
                            AlignTaskId.value = nextTaskId.value
                            nextTaskId.value = null
                            AlignCurrentTotal.value = nextTaskTotal.value > 0
                                ? nextTaskTotal.value
                                : (snap.task2Total || snap.currentTotal)

                            startProgress('对齐处理', AlignCurrentTotal.value)
                            updateProgress(d2Current, d2Name)
                            alignmentProgress.value.current = d2Current ?? 0
                            alignmentProgress.value.total = AlignCurrentTotal.value
                            isAutoAligning.value = true

                            if (!pollingTimer.value) {
                                pollingTimer.value = setInterval(getProgress, 2000)
                            }
                            return
                        }

                        // task2 也结束了 (SUCCESS / FAILURE / REVOKED)
                        await clearTaskState()
                        if (s2 === 'SUCCESS') {
                            ElMessageBox.alert('对齐完成!', '提示', {
                            confirmButtonText: '知道了',
                            type: 'success'
                            });
                        } else {
                            ElMessageBox.alert('查询进度失败!', '提示', {
                            confirmButtonText: '知道了',
                            type: 'error'
                            });
                        }
                        return
                    }
                    // 没有下一个，全部完成
                    await clearTaskState()
                    return
                }

                // FAILURE / REVOKED / 未知状态
                await clearTaskState()
                ElMessageBox.alert('上次任务以失败或取消!', '提示', {
                confirmButtonText: '知道了',
                type: 'error'
                });
            } catch (err) {
                // 后端报错了 (可能是 task_id 已被 Celery 清理)
                await clearTaskState()
            }
        }


        const progressPolling = ref(false);
        // 查询进度
        const getProgress = async () => {
            if (!AlignTaskId.value) {
                clearInterval(pollingTimer.value)
                pollingTimer.value = null
                isAutoAligning.value = false;
                stopProgress();
                await clearTaskState()
                return
            }
            pollCount.value++
            if (pollCount.value >= MAX_POLL_COUNT) {
                ElMessage.info('轮询次数已达上限，已停止轮询');
                clearInterval(pollingTimer.value)
                pollingTimer.value = null
                isAutoAligning.value = false;
                stopProgress();
                await clearTaskState()
                return
            }

            if (progressPolling.value) return;
            progressPolling.value = true;

            const taskIdAtStart = AlignTaskId.value;

            try {
                const response = await axios.get(`/get-progress/${AlignTaskId.value}`);
                if (response.data.code !== 0) return;

                if (AlignTaskId.value !== taskIdAtStart) return;
                if (!pollingTimer.value) return;

                const current = response.data.meta?.current || 0
                const name = response.data.meta?.name || 'Unknown'
                updateProgress(current, name);

                const state = response.data.state;
                alignmentProgress.value.current = current

                if (state === 'SUCCESS'){
                    if (nextTaskId.value){
                        AlignTaskId.value = nextTaskId.value;
                        nextTaskId.value = null;

                        stopProgress();
                        startProgress('自动对齐 (需求 → 代码)', nextTaskTotal.value, nextTaskCurrent.value)
                        alignmentProgress.value.total = nextTaskTotal.value;
                        alignmentProgress.value.current = nextTaskCurrent.value;

                        return;
                    }

                    clearInterval(pollingTimer.value)
                    pollingTimer.value = null
                    await fetchAllAlignments();
                    isAutoAligning.value = false;
                    stopProgress();

                    await clearTaskState()
//                        ElMessage.success('对齐完成！');
                    ElMessageBox.alert('对齐完成!', '提示', {
                        confirmButtonText: '知道了',
                        type: 'success'
                    });
                    }
                if (state === 'FAILURE'){
                    clearInterval(pollingTimer.value)
                    pollingTimer.value = null
                    await fetchAllAlignments();
                    isAutoAligning.value = false;
                    stopProgress();
                    await clearTaskState()
                    ElMessageBox.alert(response.data.message, '提示', {
                        confirmButtonText: '知道了',
                        type: 'error'
                    });
                }



            } catch (error) {

                clearInterval(pollingTimer.value)
                pollingTimer.value = null
                isAutoAligning.value = false;
                stopProgress();
                await clearTaskState()
                ElMessageBox.alert('网络发生波动，请重新发起任务!', '提示', {
                        confirmButtonText: '知道了',
                        type: 'error'
                });

//                errorCount.value++

//                ElMessage.warning(`查询进度失败: ${error.message}`);
            } finally {
                progressPolling.value = false;
            }
        }

        const startAutoAlignmentReqToCode = async () => {
            if (isAutoAligning.value) return;
            isAutoAligning.value = true;
            ElMessage.info('开始自动对齐（需求 → 代码）...');

            try {
                const ready = await ensureDecompositionReady();
                if (!ready) {
                    isAutoAligning.value = false;
                    stopProgress();
                    return;
                }
                const urlParams = new URLSearchParams(window.location.search);
                const projectId = urlParams.get('project_id');
                 // 0. 获取需求分块
                const chunksResponse = await axios.get('/api/get-requirement-chunks', {
                    params: { projectPath: projectPath.value, projectId: projectId }
                });
                const requirements = chunksResponse.data.data || [];
                const all_align = chunksResponse.data.all_align_count || requirements.length
                const y_align = chunksResponse.data.y_align_count || 0
                if (requirements.length === 0 && y_align !== 0) {
                    ElMessage.warning('已对齐完毕，可重新对齐');
                    isAutoAligning.value = false;
                    return;
                }else if (requirements.length === 0) {
                    ElMessage.warning('未找到需求分块，请检查需求分解结果');
                    isAutoAligning.value = false;
                    return;
                }

                // 1. 代码摘要，先存入数据库
                ElMessage.warning('正在进行代码摘要...');

                const abstractResponse = await axios.post('/api/get-code-abstract', {
                    projectPath: projectPath.value,
                    project_id: projectId,
                    requirements: requirements,
                    abstract_length: projectFiles.value.code_files.length,
                    y_align: y_align,
                    all_align: all_align,
                    expand_call_graph: alignExpandCallGraph.value,
                    call_graph_depth: alignCallGraphDepth.value
                });

//                const codeFileAbstract = abstractResponse.data.status === 'success' ? abstractResponse.data.data : {};

                if (abstractResponse.data.status === 'success'){
                    AlignTaskId.value = abstractResponse.data.task1_id;
                    nextTaskId.value = abstractResponse.data.task2_id;
                    nextTaskTotal.value = all_align
                    nextTaskCurrent.value = y_align
                    AlignCurrentTotal.value = projectFiles.value.code_files.length
                    // 初始化进度
                    startProgress('代码摘要', AlignCurrentTotal.value);
                    alignmentProgress.value.total = AlignCurrentTotal.value;
                    alignmentProgress.value.current = 0;

                    // 开始轮询进度
                    pollingTimer.value = setInterval(getProgress, 2000);
                } else {
                    ElMessage.warning('任务启动失败')
                }

            } catch (error) {
                ElMessage.error(`对齐失败: ${error.message}`);
            } finally {
//                isAutoAligning.value = false;
//                stopProgress();
            }
        };

        const startAutoAlignmentCodeToReq = async () => {
            if (isAutoAligning.value) return;
            isAutoAligning.value = true;
            ElMessage.info('开始自动对齐（代码 → 需求）...');

            try {
                const ready = await ensureDecompositionReady();
                if (!ready) {
                    isAutoAligning.value = false;
                    stopProgress();
                    return;
                }

                const urlParams = new URLSearchParams(window.location.search);
                const projectId = urlParams.get('project_id');

                // 1. 获取代码分块
                const chunksResponse = await axios.get('/api/get-code-chunks', {
                    params: { projectPath: projectPath.value, projectId: projectId }
                });
                const codeBlocks = chunksResponse.data.data || [];
                const all_align = chunksResponse.data.all_align_count || codeBlocks.length
                const y_align = chunksResponse.data.y_align_count || 0
                if (codeBlocks.length === 0 && y_align !== 0) {
                    ElMessage.warning('已对齐完毕，可重新对齐');
                    isAutoAligning.value = false;
                    return;
                } else if (codeBlocks.length === 0) {
                    ElMessage.warning('未找到代码分块，请检查代码分解结果');
                    isAutoAligning.value = false;
                    return;
                }


                const abstractResponse = await axios.post('/api/align-code-to-requirement-for', {
                    projectPath: projectPath.value,
                    project_id: projectId,
                    codeBlocks: codeBlocks,
                    y_align: y_align,
                    all_align: all_align
                });

                // 初始化进度
                startProgress('自动对齐 (代码 → 需求)', all_align, y_align);
                alignmentProgress.value.total = all_align;
                alignmentProgress.value.current = y_align;

                if (abstractResponse.data.status === 'success'){
                    AlignTaskId.value = abstractResponse.data.task_id;
                    AlignCurrentTotal.value = all_align

                    // 开始轮询进度
                    pollingTimer.value = setInterval(getProgress, 2000);
                } else {
                    ElMessage.warning('任务启动失败')
                }

            } catch (error) {
                ElMessage.error(`对齐失败: ${error.message}`);
            } finally {
//                isAutoAligning.value = false;
//                stopProgress();
            }
        };

        const startAutoAlignmentWithDirection = async (direction) => {
            if (direction === 'reqToCode') {
                await startAutoAlignmentReqToCode();
            } else if (direction === 'codeToReq') {
                await startAutoAlignmentCodeToReq();
            }
        };





        /***********************
         * 状态计算函数
         ***********************/
        const getMatchedAlignmentIdForBlock = (block, type, requireCodeReview = false) => {
            if (!block) return null;
            if (type === 'code' && requireCodeReview) {
                return block.matchedCodeReviewAlignmentId || null;
            }
            return block.matchedAlignmentId || null;
        };

        const getBlockStatus = (block, type, requireCodeReview) => {
            const matchedAlignmentId = getMatchedAlignmentIdForBlock(block, type, requireCodeReview);
            const reviewed = requireCodeReview ? block?.matchedCodeReviewReviewed : block?.matchedAlignmentReviewed;
            if (!matchedAlignmentId) {
                return {
                    status: 'unaligned',
                    text: '未分解',
                    type: 'warning'
                };
            }
            if (reviewed) {
                return {
                    status: 'reviewed',
                    text: '已审查',
                    type: 'success'
                };
            } else {
                return {
                    status: 'unreviewed',
                    text: '未审查',
                    type: 'warning'
                };
            }
        };

        const hasCodeReview = computed(() => {
            return (codeBlocks.value || []).some(block => !!block.matchedCodeReviewAlignmentId) ||
                (currentCodeBlocksForHighlight.value || []).some(block => !!block.matchedCodeReviewAlignmentId);
        })


        const getAlignmentStatus = (alignment) => {
//            const noDoc = !alignment.docRanges || alignment.docRanges.length === 0;
//            const noCode = !alignment.codeRanges || alignment.codeRanges.length === 0;
            if (!alignment.is_alignment) {
                return {
                    status: 'unaligned',
                    text: '未对齐',
                    type: 'info'
                };
            }

            if (alignment.isReviewed) {
                return {
                    status: 'reviewed',
                    text: '已审查',
                    type: 'success'
                };
            }

            return {
                status: 'unreviewed',
                text: '未审查',
                type: 'warning'
            };
        };

        watch(alignType, (newType) => {
            alignmentPage.value = 1;
            fetchAlignmentSidebarPage()
        })
        const sidebarAlignments = computed(() => {
            if (isFiltered.value && filteredAlignments.value) {
                return filteredAlignments.value;
            }
            return sidebarAlignmentItems.value || [];
        });

        /***********************
         * 对齐关系创建
         ***********************/
        const handleDocSelection = async (event) => {
            const selection = window.getSelection();
            //console.log("User selection:", selection ? selection.toString() : 'null');
            if (!selection || !selection.rangeCount || selection.isCollapsed) return;

            const range = selection.getRangeAt(0);
            const editorDiv = document.querySelector('.content-text-doc');

            if (editorDiv && editorDiv.contains(range.commonAncestorContainer)) {
                let start, end;
                try { [start, end] = getSourceDocumentRange(editorDiv, range); }
                catch (error) { ElMessage.warning(error.message); return; }
                if (end - start > 0) {
                    const file=selectedDocFile.value,metadata=selectionSourceMetadata('doc');
                    const docContent = await ensureCurrentRawFileContent('doc');
                    if(file!==selectedDocFile.value || metadata._sourceContext.contentRevision!==sourceContexts.get('doc:'+file)?.contentRevision)return;
                    currentSelection.value = {
                        type: 'doc',
                        ...metadata,
                        documentId: selectedDocFile.value,
                        start,
                        end,
                        content: sliceFileSource(docContent, start, end, 'doc')
                    };
                    resetManualAlignFromBlock();
                    initializeManualActionState();
                    showAlignmentDialog.value = true;
                    //newAlignmentName.value = '';
                }
            }
        };

        const createBlockOnly = async (type) => {
            if (!currentSelection.value) {
                ElMessage.warning('请先选择文本。');
                return;
            }
            const currentCodeContent = type === 'code' ? await ensureCurrentRawFileContent('code') : '';
            const customBlockName = (newBlockName.value || '').trim();

            const buildBlockDataFromSelection = (selectionType) => {
                let blockData = {};
                if (selectionType === 'doc') {
                    blockData = {
                        ...currentSelection.value,
                        name: customBlockName || extractPlainTextFromMarkdown(currentSelection.value.content || '', 40) || '需求块',
                        filename: currentSelection.value.documentId,
                        _sourceContext: currentSelection.value._sourceContext,
                        start: currentSelection.value.start,
                        end: currentSelection.value.end,
                        content: currentSelection.value.content
                    };
                } else if (selectionType === 'code') {
                    const { startLine, endLine } = convertOffsetToLineNumbers(
                        currentCodeContent,
                        currentSelection.value.start,
                        currentSelection.value.end
                    );
                    blockData = {
                        ...currentSelection.value,
                        name: customBlockName || getCodeBlockFunctionName(currentCodeSelectionBlock.value || { content: currentSelection.value.content }),
                        file: currentSelection.value.documentId,
                        range: [startLine, endLine],
                        content: currentSelection.value.content
                    };
                }
                return blockData;
            };

            const blockData = buildBlockDataFromSelection(type);
            const urlParams = new URLSearchParams(window.location.search);
            const projectId = urlParams.get('project_id');

            try {
                const response = await axios.post('/api/add-block', {
                    projectPath: projectPath.value,
                    blockType: type,
                    blockData: blockData,
                    projectId: projectId
                });

                if (response.data.status === 'success') {
                    ElMessage.success(response.data.message);
                    showAlignmentDialog.value = false;
                    showCodeSelectionDialog.value = false;
                    // 刷新块列表 (如果需要)
                    // 暂时没有刷新块列表的API调用，因为块通常是在加载时获取的。
                    // 但为了即时反馈，我们可以在前端手动更新列表，或者重新加载页面
                    // 这里选择简单的提示成功，因为块视图可能需要刷新才能看到。
                    currentSelection.value = null;
                    resetManualAlignFromBlock();
                    await refreshCurrentSelectionHighlights();
                } else if (response.data.status === 'warning') {
                    ElMessage.warning(response.data.message);
                } else {
                    ElMessage.error('添加块失败: ' + response.data.message);
                }
            } catch (error) {
                console.error('Error adding block:', error);
                ElMessage.error('添加块失败: ' + (error.response?.data?.message || error.message));
            }
        };

        const buildBlockDataFromCurrentSelection = async () => {
            if (!currentSelection.value) return null;
            const selectionType = currentSelection.value.type === 'code' ? 'code' : 'doc';
            if (selectionType === 'doc') {
                return {
                    blockType: 'doc',
                    blockData: {
                        name: extractPlainTextFromMarkdown(currentSelection.value.content || '', 40) || '需求块',
                        filename: currentSelection.value.documentId,
                        _sourceContext: currentSelection.value._sourceContext,
                        start: currentSelection.value.start,
                        end: currentSelection.value.end,
                        content: currentSelection.value.content
                    }
                };
            }

            const codeFileContent = await ensureCurrentRawFileContent('code');
            const { startLine, endLine } = convertOffsetToLineNumbers(
                codeFileContent,
                currentSelection.value.start,
                currentSelection.value.end
            );
            return {
                blockType: 'code',
                blockData: {
                    name: getCodeBlockFunctionName({ content: currentSelection.value.content }),
                    file: currentSelection.value.documentId,
                    range: [startLine, endLine],
                    content: currentSelection.value.content
                }
            };
        };
        
        const persistCurrentSelectionBlockIfNeeded = async () => {
            if (!currentSelection.value || manualAlignFromBlock.value) {
                return true;
            }
            const blockPayload = await buildBlockDataFromCurrentSelection();
            if (!blockPayload) {
                return true;
            }
            if (blockPayload.blockType === 'code') {
                await persistCodeBlockData(blockPayload.blockData);
                return true;
            }
            const urlParams = new URLSearchParams(window.location.search);
            const projectId = urlParams.get('project_id');
            const blockResp = await axios.post('/api/add-block', {
                projectPath: projectPath.value,
                blockType: blockPayload.blockType,
                blockData: blockPayload.blockData,
                projectId: projectId
            });
            if (blockResp.data?.status === 'error') {
                throw new Error(blockResp.data?.message || '未知错误');
            }
            return true;
        };
        
        const createAlignment = async (autoAddHeadFileState) => {
            const id = generateUUIDLike();

            if (!currentSelection.value) {
                ElMessage.warning('请先选择文本。');
                return;
            }
            if (!newAlignmentName.value.trim()) {
                if (currentSelection.value.type === 'code') {
                    const block = await resolveCurrentCodeSelectionBlock();
                    if (block) {
                        newAlignmentName.value = getCodeBlockFunctionName(block);
                    } else {
                        newAlignmentName.value = currentSelection.value.content.substring(0, 20).trim();
                    }
                } else if (manualAlignFromBlock.value) {
                    newAlignmentName.value = extractPlainTextFromMarkdown(currentSelection.value.content, 20);
                } else {
                    // 需求块：从实际选中的完整parse元素中提取纯文本作为名称
                    const docElement = document.getElementById('doc-content');
                    if (docElement) {
                        const selection = window.getSelection();
                        if (selection.rangeCount > 0) {
                            const range = selection.getRangeAt(0);
                            const [startOffset, endOffset] = getSourceDocumentRange(docElement, range);
                            
                            // 从原始文档内容中提取对应范围的文本
                            const docFileContent = await ensureCurrentRawFileContent('doc');
                            const selectedText = sliceFileSource(docFileContent, startOffset, endOffset, 'doc');
                            const extractedName = extractPlainTextFromMarkdown(selectedText, 20);
                            newAlignmentName.value = extractedName;
                        } else {
                            // 如果没有选择范围，使用原来的逻辑作为后备
                            const extractedName = extractPlainTextFromMarkdown(currentSelection.value.content, 20);
                            newAlignmentName.value = extractedName;
                        }
                    } else {
                        // 如果找不到文档元素，使用原来的逻辑作为后备
                        const extractedName = extractPlainTextFromMarkdown(currentSelection.value.content, 20);
                        newAlignmentName.value = extractedName;
                    }
                }
            }

            const newAlignment = {
                id: id,
                name: newAlignmentName.value.trim(),
                isReviewed: false,
                reviewThoughts: '',
                docRanges: [],
                codeRanges: [],
                align_type: currentSelection.value.type === 'code' ? 'code2req' : 'req2code'
            };

            if (currentSelection.value.type === 'code') {
                const codeRanges = await resolveCodeRangesForManualAlignment();

                if (codeRanges.length === 0) {
                    ElMessage.warning('当前代码选区未命中可添加的代码块');
                    return;
                }
                newAlignment.codeRanges.push(...codeRanges);    
            } else {
                const { start, end, startLine, endLine } = await resolveDocSelectionRange(currentSelection.value);

                newAlignment.docRanges.push({
                    ...currentSelection.value,
                    start: start,
                    end: end,
                    filename: currentSelection.value.documentId, // 添加文件名
                    startLine: startLine, // 添加起始行号
                    endLine: endLine // 添加结束行号
                });
            }

            // 先将当前选中内容保存为块（写入 doc_blocks/code_blocks jsonl）
            if (!manualAlignFromBlock.value) {
                try {
                    await persistCurrentSelectionBlockIfNeeded();
                    await persistCallGraphResolvedBlocksIfNeeded();
                } catch (err) {
                    console.error('创建对齐关系前保存块失败:', err);
                    ElMessage.error('创建对齐关系前保存块失败: ' + (err.response?.data?.message || err.message));
                    return;
                }
            }

            // 更新前端UI
            alignmentResults.value.push(newAlignment);
            showAlignmentDialog.value = false;
            showCodeSelectionDialog.value = false;
            resetManualAlignFromBlock();

            // 发送到后端保存

            // 发送到后端保存
            try {
                const urlParams = new URLSearchParams(window.location.search);
                const projectId = urlParams.get('project_id');
                await axios.post(
                    `/project/alignments?path=${encodeURIComponent(projectPath.value)}&project_id=${projectId}&state=${autoAddHeadFileState}`,
                    newAlignment
                );

                // 更新所有对齐数据以保持统计信息同步
                await fetchAllAlignments();
                //await fetchAlignmentSidebarPage();
                //await fetchSidebarBlocksPage(false);
                await refreshCurrentSelectionHighlights({ refreshAlignments: true });

                ElMessage.success('对齐关系创建成功');
            } catch (err) {
                console.error("Error saving alignment:", err);
                ElMessage.error(`保存对齐关系失败: ${err.message}`);
                // 可选：如果保存失败，可以从UI中移除刚添加的项
                alignmentResults.value.pop();
            }
        };







        // 刷新对齐关系和高亮
        const refreshAlignments = async () => {
            try {                
                await fetchAlignments();
                await fetchAlignmentSidebarPage();
            } catch (error) {
                console.error('刷新对齐关系失败:', error);
                ElMessage.error(`刷新失败: ${error.message}`);
            }
        };

        // 同时刷新块列表和对齐关系
        const refreshBlocksAndAlignments = async () => {
             await refreshAlignments();
             await refreshBlocks();
        };
        
        const refreshCurrentSelectionHighlights = async ({ refreshAlignments: shouldRefreshAlignments = false } = {}) => {
            if (shouldRefreshAlignments) {
                await fetchAlignments();
                await fetchAlignmentSidebarPage();
            }
            await fetchSidebarBlocksPage(false);
            if (selectedDocFile.value) {
                await loadAndRenderDocBlocks(true);
            }
            if (selectedCodeFile.value) {
                await loadAndRenderCodeBlocks(true);
            }
        };

        watch(statusFilters, async () => {
            if (rightSidebarMode.value === 'alignment') {
                await fetchAlignmentSidebarPage();
            }
        }, { deep: true });

        watch([viewMode, rightSidebarMode, blockType], async () => {
            clearBatchSelection();
            currentSelectedBlockIndex.value = -1;
            if (rightSidebarMode.value === 'alignment') {
                await fetchAlignmentSidebarPage();
            } else {
                await fetchSidebarBlocksPage(true);
            }
        });

        watch([selectedDocFile, selectedCodeFile], async () => {
            currentDocBlocksForHighlight.value = [];
            currentCodeBlocksForHighlight.value = [];
            if (rightSidebarMode.value === 'alignment') {
                await fetchAlignmentSidebarPage();
            } else {
                await fetchSidebarBlocksPage(true);
            }
        });

        const goToAlignmentPage = async (page) => {
            const targetPage = Math.min(Math.max(page, 1), alignmentTotalPages.value);
            if (targetPage === alignmentPage.value) return;
            alignmentPage.value = targetPage;
            if (rightSidebarMode.value === 'alignment') {
                await fetchAlignmentSidebarPage();
            }
        };

        const goToBlockPage = async (page) => {
            const totalPages = blockType.value === 'doc' ? docBlockTotalPages.value : codeBlockTotalPages.value;
            const pageRef = blockType.value === 'doc' ? docBlockPage : codeBlockPage;
            const targetPage = Math.min(Math.max(page, 1), totalPages);
            if (targetPage === pageRef.value) return;
            pageRef.value = targetPage;
            if (rightSidebarMode.value === 'block') {
                await fetchSidebarBlocksPage(false);
            }
        };

        // 刷新筛选状态下的对齐列表
        const refreshFilteredAlignments = () => {
            if (isFiltered.value) {
                // 重新应用当前的筛选条件
                const currentFilteredIds = filteredAlignments.value.map(a => a.id);
                filteredAlignments.value = alignmentResults.value.filter(alignment => 
                    currentFilteredIds.includes(alignment.id)
                );
            }
        };
        // 显示全部对齐关系
        const showAllAlignments = () => {
            filteredAlignments.value = null;
            isFiltered.value = false;
        };

        const currentSelectedBlockIndex = ref(-1);

        const getBlockKey = (block, type) => {
            if (!block) return '';
            if (type === 'doc') {
                const filename = block.filename || block.documentId || '';
                return `${filename}:${Number(block.start) || 0}-${Number(block.end) || 0}`;
            }
            const filename = block.file || block.filename || '';
            const startLine = Array.isArray(block.range) ? Number(block.range[0]) || 0 : 0;
            const endLine = Array.isArray(block.range) ? Number(block.range[1]) || 0 : 0;
            return `${filename}:${startLine}-${endLine}`;
        };

        const resetReviewDialogNavigationContext = () => {
            reviewDialogSource.value = 'alignment';
            reviewDialogBlockType.value = null;
            reviewDialogCurrentBlockKey.value = null;
            currentReviewIssueId.value = null;
        };

        const syncReviewDialogContext = ({ source = 'alignment', block = null, blockType = null, issue = null } = {}) => {
            reviewDialogSource.value = source;
            reviewDialogBlockType.value = source === 'block' ? blockType : null;
            reviewDialogCurrentBlockKey.value = source === 'block' ? getBlockKey(block, blockType) : null;
            currentReviewIssueId.value = source === 'issue' ? issue?.id || null : null;
            if (source === 'issue' && issue) {
                selectedIssue.value = issue;
            }
        };

        const openReviewDetail = async (alignment, context = {}) => {
            if (!alignment) return;
            syncReviewDialogContext(context);
            selectedReviewAlignment.value = alignment;
            showReviewDialog.value = true;
            switchView('detail');
            await nextTick();
            await loadDetailCallGraph(alignment);
        };

        const returnToAlignmentView = () => {
            showReviewDialog.value = false;
            detailCallGraphRequestSeq += 1;
            clearDetailCallGraphState();
            switchView('alignment');
        };

        const scrollToIssueInList = (issueId) => {
            if (!issueId) return;
            nextTick(() => {
                const el = document.getElementById(`issue-row-${issueId}`);
                if (el) scrollWithin(el,el.closest('.alignment-list,.el-scrollbar__wrap') || el.parentElement);
            });
        };

        // 滚动侧边栏到指定块
        const scrollToBlockInSidebar = (index) => {
            currentSelectedBlockIndex.value = index;
            nextTick(() => {
                const el = document.getElementById(`block-item-${index}`);
                if (el) {
                    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
                }
            });
        };

        const getAlignmentIndicesForBlock = (alignment, block, type) => {
            let docIndex = 0;
            let codeIndex = 0;
            if (!alignment || !block) return { docIndex, codeIndex };

            if (type === 'doc' && alignment.docRanges) {
                const blockFile = block.filename || block.documentId;
                const blockStart = Number(block.start);
                const blockEnd = Number(block.end);
                const matchedDocIndex = alignment.docRanges.findIndex(range =>
                    getDocRangeFile(range) === blockFile &&
                    Number(range.start) < blockEnd &&
                    Number(range.end) > blockStart
                );
                if (matchedDocIndex !== -1) docIndex = matchedDocIndex;
            }

            if (type === 'code' && alignment.codeRanges) {
                const blockFile = block.file || block.filename;
                const blockStartLine = Array.isArray(block.range) ? Number(block.range[0]) : NaN;
                const blockEndLine = Array.isArray(block.range) ? Number(block.range[1]) : NaN;
                const matchedCodeIndex = alignment.codeRanges.findIndex(range => {
                    const rangeFile = getCodeRangeFile(range);
                    if (rangeFile !== blockFile) return false;

                    const rangeStartLine = Number(range.startLine);
                    const rangeEndLine = Number(range.endLine);
                    if (Number.isFinite(blockStartLine) && Number.isFinite(blockEndLine) &&
                        Number.isFinite(rangeStartLine) && Number.isFinite(rangeEndLine)) {
                        return Math.max(rangeStartLine, blockStartLine) <= Math.min(rangeEndLine, blockEndLine);
                    }

                    return false;
                });
                if (matchedCodeIndex !== -1) codeIndex = matchedCodeIndex;
            }

            return { docIndex, codeIndex };
        };

        const refreshIssueIds = (issues) => {
            issueAlignmentIds.value.clear()
//            console.log(issues)
            for (let i = 0; i < issues.length; i++) {
                const issue = issues[i]
                if (issue.alignmentId) {
                    issueAlignmentIds.value.add(issue.alignmentId)
                }
            }

        }

        const blockHasIssue = (block) => {
            if (blockType.value !== 'code') return;

            const matchedId = getMatchedAlignmentIdForBlock(block, blockType.value, true)
//            console.log(matchedId)
            if (matchedId) {
                return issueAlignmentIds.value.has(matchedId)
            }
            return false
        }

        const alignmentHasIssue = (alignment) => {
//            console.log(alignment.id)
//            console.log(issueAlignmentIds.value)
            return alignment && alignment.id && issueAlignmentIds.value.has(alignment.id)
        }

        // 处理块列表点击
        const handleBlockItemClick = async (block, index) => {
            currentSelectedBlockIndex.value = index;

            let isCodeReview = false;
            if (blockType.value === 'code'){
                isCodeReview = true
            }

            let matchedAlignment = findAlignmentForSidebarBlock(block, blockType.value, isCodeReview);

            if (!matchedAlignment) {
                const matchedId = getMatchedAlignmentIdForBlock(block, blockType.value);
                if (matchedId) {
                    matchedAlignment = await fetchAlignmentById(matchedId);
                }
            }
            if (matchedAlignment) {
                const { docIndex, codeIndex } = getAlignmentIndicesForBlock(matchedAlignment, block, blockType.value);
                await selectAlignment(matchedAlignment, docIndex, codeIndex);
                scrollToBlockInSidebar(index);
                return;
            }

            if (blockType.value === 'doc') {
                const range = {
                    ...block, content:block.content,
                    documentId: block.filename,
                    filename: block.filename,
                    start: block.start,
                    end: block.end
                };

                clearLinkedAll();
                await applyDocYellowRange(range);
                return;
            }

            if (selectedCodeFile.value !== block.file) {
                await fetchFileContent(block.file, 'code');
            }
            await nextTick();

            const content = await ensureCurrentRawFileContent('code');
            if (!content) return;

            const offsets = getOffsetsFromLineRange(content, block.range[0], block.range[1]);
            const range = {
                ...block, content:createOffsetIndex(content).slice(offsets.start,offsets.end),
                documentId: block.file,
                filename: block.file,
                start: offsets.start,
                end: offsets.end,
                startLine: block.range[0],
                endLine: block.range[1]
            };

            clearLinkedAll();
            await applyCodeYellowRange(range);
        };

        const getCodeBlockText = (block) => {
            if (!block) return '';
            return (block.code || block.content || '').toString();
        };

        const getCodeBlockFunctionName = (block) => {
            const explicitName = (block?.name || '').toString().trim();
            if (explicitName) return explicitName;
            const text = getCodeBlockText(block);
            if (!text.trim()) return '代码块';
            const lines = text.split('\n').map(line => line.trim()).filter(Boolean);
            const firstMeaningful = lines.find(line =>
                !line.startsWith('//') && !line.startsWith('/*') && !line.startsWith('*')
            );
            const rawName = (firstMeaningful || lines[0] || '代码块').replace(/\s*\{$/, '').trim();
            return rawName.length > 60 ? `${rawName.slice(0, 60)}...` : rawName;
        };

        const getDocBlockDisplayName = (block) => {
            if (!block) return '需求块';
            const explicitName = (block.name || '').toString().trim();
            if (explicitName) return explicitName;
            const extracted = extractPlainTextFromMarkdown(block.content || '', 40);
            return extracted || '需求块';
        };

        const getBlockDisplayName = (block, type) => {
            if (type === 'doc') return getDocBlockDisplayName(block);
            return getCodeBlockFunctionName(block);
        };

        const getBlockMetaText = (block, type) => {
            if (!block) return '';
            if (type === 'doc') {
                return block.filename || block.documentId || '未知文件';
            }
            const filename = block.file || block.filename || '未知文件';
            const startLine = Array.isArray(block.range) ? block.range[0] : '?';
            const endLine = Array.isArray(block.range) ? block.range[1] : '?';
            return `${filename} (${startLine}-${endLine})`;
        };

        const getBlockPreviewText = (block, type) => {
            if (!block) return '无内容';
            const raw = (type === 'code' ? getCodeBlockText(block) : (block.content || '')).toString().trim();
            if (!raw) return '无内容';
            return raw.length > 50 ? `${raw.substring(0, 50)}...` : raw;
        };

        const findAlignmentForSidebarBlock = (block, type, requireCodeReview = false) => {
            if (!block) return null;
            const matchedId = getMatchedAlignmentIdForBlock(block, type, requireCodeReview);
            if (matchedId) {
                return (alignmentResults.value || []).find(alignment => alignment.id === matchedId) ||
                    (sidebarAlignmentItems.value || []).find(alignment => alignment.id === matchedId) ||
                    null;
            }
            if (type === 'doc') {
                const filename = block.filename || block.documentId;
                const start = Number(block.start);
                const end = Number(block.end);
                return alignmentResults.value.find(alignment =>
                    (alignment.docRanges || []).some(docRange =>
                        (docRange.documentId || docRange.filename) === filename &&
                        Number(docRange.start) < end &&
                        Number(docRange.end) > start
                    )
                ) || null;
            }
            const filename = block.file || block.filename;
            const startLine = Array.isArray(block.range) ? Number(block.range[0]) : NaN;
            const endLine = Array.isArray(block.range) ? Number(block.range[1]) : NaN;
            if (requireCodeReview) {
                return alignmentResults.value.find(alignment => alignment.isCodeReview === 1 &&
                    (alignment.codeRanges || []).some(codeRange => {
                        const codeFile = codeRange.documentId || codeRange.filename;
                        if (codeFile !== filename) return false;
                        if (!Number.isNaN(startLine) && !Number.isNaN(endLine) &&
                            codeRange.startLine !== undefined && codeRange.endLine !== undefined) {
    //                        return Math.max(Number(codeRange.startLine), startLine) <= Math.min(Number(codeRange.endLine), endLine);
                            // 精确匹配纯代码审查的alignment数据
                            return Number(codeRange.startLine) === startLine && Number(codeRange.endLine) === endLine;
                        }
                        return false;
                    })
                ) || null;
            }

            return alignmentResults.value.find(alignment =>
                (!requireCodeReview || alignment.isCodeReview === 1) &&
                (alignment.codeRanges || []).some(codeRange => {
                    const codeFile = codeRange.documentId || codeRange.filename;
                    if (codeFile !== filename) return false;
                    if (!Number.isNaN(startLine) && !Number.isNaN(endLine) &&
                        codeRange.startLine !== undefined && codeRange.endLine !== undefined) {
                        return Math.max(Number(codeRange.startLine), startLine) <= Math.min(Number(codeRange.endLine), endLine);
                    }
                    return false;
                })
            ) || null;
        };

        const handleBlockItemContextMenu = async (event, block, index, type) => {
            event.preventDefault();
            await handleBlockItemClick(block, index);
            showBlockContextMenu(event, block, type);
        };

        const selectSourceAtom = async event => {
            const atom=event.target.closest('[data-source-atom]');
            if(!atom || atom.dataset.sourceAtom==='break')return false;
            const pane=atom.closest('.content-text-doc,.content-text-code');
            if(!pane || !pane.querySelector('[data-source-rendering="mapped-v2"]')?.contains(atom))return false;
            event.preventDefault();
            const range=document.createRange();range.selectNode(atom);
            const selection=window.getSelection();selection.removeAllRanges();selection.addRange(range);
            await (pane.matches('.content-text-code')?handleCodeSelection(event):handleDocSelection(event));
            return true;
        };
        const handleSourceKeydown = event => {
            if((event.key==='Enter' || event.key===' ') && event.target.matches('[data-source-atom]'))selectSourceAtom(event);
            if(event.key==='Escape' && !event.target.closest('input,textarea,[contenteditable="true"]'))cancelSelection();
        };
        // 根据事件坐标获取高亮块
        const hitTarget = (record,type,records) => {
            const target=document.createElement('span');
            target.dataset.type=type;target.dataset.rangeStart=record.start;target.dataset.rangeEnd=record.end;
            target.dataset.alignmentId=record.alignmentId || '';
            target._sourceRecord=record;target._sourceCandidates=records;
            return target;
        };
        const getHighlightBlockAtEvent = event => {
            if(event._sourceChosenTarget)return event._sourceChosenTarget;
            const type=event.target.closest('.content-text-doc')?'doc':event.target.closest('.content-text-code')?'code':null;
            if(!type)return null;
            const records=controllerFor(type)?.hit(event.clientX,event.clientY) || [];
            const unique=[...new Map(records.map(r=>[r.alignmentId?`a:${r.alignmentId}`:r.id,r])).values()];
            return unique.length?hitTarget(unique[0],type,unique):null;
        };
        const chooseHitTarget = async event => {
            const target=getHighlightBlockAtEvent(event);if(!target)return null;
            const all=target._sourceCandidates || [];
            const records=rightSidebarMode.value==='block'?all.filter(r=>r.kind==='block'):all.filter(r=>r.alignmentId);
            const candidates=records.length?records:all;
            if(candidates.length<2){event._sourceChosenTarget=hitTarget(candidates[0],target.dataset.type,all);return event._sourceChosenTarget;}
            const chosen=await new Promise(resolve=>{
                let settled=false;
                const finish=value=>{if(!settled){settled=true;resolve(value);}};
                ElMessageBox({title:`此处关联 ${candidates.length} ${candidates.every(r=>r.kind==='block')?'个块':candidates.every(r=>r.alignmentId)?'条对齐关系':'个对象'}，请选择`,showConfirmButton:false,
                    message:Vue.h('div',{class:'source-overlap-options'},candidates.map(record=>Vue.h('button',{
                        type:'button',onClick:()=>{finish(record);ElMessageBox.close();},
                    },`${record.kind==='block'?'块':record.kind==='review'?'纯代码审查':'对齐关系'} · ${record.label || record.id}`))),
                    callback:()=>finish(null),
                }).catch(()=>finish(null));
            });
            if(!chosen)return null;
            event._sourceChosenTarget=hitTarget(chosen,target.dataset.type,all);return event._sourceChosenTarget;
        };

        const expandedAlignmentIds = ref([]);

        const toggleAlignmentExpansion = (id) => {
            const idx = expandedAlignmentIds.value.indexOf(id);
            if (idx !== -1) {
                expandedAlignmentIds.value.splice(idx, 1);
            } else {
                expandedAlignmentIds.value.push(id);
            }
        };

        // 处理新高亮块的点击事件
        const handleHighlightBlockClick = async (event) => {
            if(event.target.closest('a,button,input,textarea,select'))return;
            if(event.altKey && await selectSourceAtom(event))return;
            // 若当前存在真实文本选中，则优先文本操作，不触发块联动跳转
            const selection = window.getSelection();
            if (selection?.rangeCount && !selection.isCollapsed) {
                return;
            }

            const target = await chooseHitTarget(event);
            if (!target) {if(event.type==='click')await selectSourceAtom(event);return;}

            const type = target.getAttribute('data-type');
            const rangeStart = parseInt(target.getAttribute('data-range-start'));
            const rangeEnd = parseInt(target.getAttribute('data-range-end'));
            let matchedBlockSidebarIndex = -1;
            await revealSidebarBlock(target._sourceRecord?.block,type);

            // 块视图联动逻辑
            if (rightSidebarMode.value === 'block') {
                 // 自动切换块类型以匹配点击的块
                 if (blockType.value !== type) {
                     blockType.value = type;
                     await nextTick();
                 }
                 
                 const blocks = displayedBlocks.value;
                 let index = -1;
                 
                 if (type === 'doc') {
                     index = blocks.findIndex(b => 
                         b.filename === selectedDocFile.value && 
                         Math.abs(b.start - rangeStart) < 2 && 
                         Math.abs(b.end - rangeEnd) < 2
                     );
                 } else {
                     // 代码块匹配：将偏移量转换为行号进行比较
                     const codeFileContent = await ensureCurrentRawFileContent('code');
                     const { startLine, endLine } = convertOffsetToLineNumbers(codeFileContent, rangeStart, rangeEnd);
                     
                     index = blocks.findIndex(b => {
                         if (b.file !== selectedCodeFile.value) return false;
                         if (b.range && b.range.length === 2) {
                             // 检查行号范围是否有交集
                             const bStart = b.range[0];
                             const bEnd = b.range[1];
                             return Math.max(bStart, startLine) <= Math.min(bEnd, endLine);
                         }
                         return false;
                     });
                 }
                 
                 if (index !== -1) {
                     scrollToBlockInSidebar(index);
                    matchedBlockSidebarIndex = index;
                 }
            }

            const alignmentIdAttr = target.getAttribute('data-alignment-id') || '';
            const alignmentIds = alignmentIdAttr.split(',').filter(id => id);
            if(target._sourceRecord?.kind==='block'){await applyCurrentBlockYellow(target,type);return;}
            const alignmentId = alignmentIds[0] || null;

            let alignment = null;
            if (alignmentId) {
                alignment = alignmentResults.value.find(a => a.id === alignmentId) || null;
            }

            if (!alignment) {
                if (type === 'code') {
                    alignment = await findAlignmentByCodeRange(rangeStart, rangeEnd);
                } else if (type === 'doc') {
                    alignment = findAlignmentByDocRange(rangeStart, rangeEnd);
                }
            }
            
            if (!alignment) {await applyCurrentBlockYellow(target,type);return;}

            // Calculate indices
            let docIndex = 0;
            let codeIndex = 0;

            if (type === 'doc' && alignment.docRanges) {
                // Find index of the clicked range in alignment.docRanges
                const idx = alignment.docRanges.findIndex(r => 
                    getDocRangeFile(r) === selectedDocFile.value &&
                    Math.max(r.start, rangeStart) < Math.min(r.end, rangeEnd)
                );
                if (idx !== -1) docIndex = idx;
            } else if (type === 'code' && alignment.codeRanges) {
                 // Convert clicked range offsets to line numbers for better matching
                 const codeFileContent = await ensureCurrentRawFileContent('code');
                 const { startLine, endLine } = convertOffsetToLineNumbers(codeFileContent, rangeStart, rangeEnd);
                 
                 const idx = alignment.codeRanges.findIndex(r => {
                    if (getCodeRangeFile(r) !== selectedCodeFile.value) return false;
                    
                    // Prioritize line number intersection check
                    if (r.startLine !== undefined && r.endLine !== undefined) {
                        return Math.max(r.startLine, startLine) <= Math.min(r.endLine, endLine);
                    }
                    
                    // Fallback to offset intersection check
                    return Math.max(r.start, rangeStart) < Math.min(r.end, rangeEnd);
                });
                if (idx !== -1) codeIndex = idx;
            }

            if(Number.isInteger(target._sourceRecord?.rangeIndex)){if(type==='doc')docIndex=target._sourceRecord.rangeIndex;else codeIndex=target._sourceRecord.rangeIndex;}
            await selectAlignment(alignment, docIndex, codeIndex);
            if (rightSidebarMode.value === 'block' && matchedBlockSidebarIndex !== -1) {
                scrollToBlockInSidebar(matchedBlockSidebarIndex);
            }
        };

        // 选中对齐关系的核心逻辑
        let alignmentNavigationEpoch=0;
        const selectAlignment = async (alignment, docIndex = 0, codeIndex = 0) => {
            const epoch=++alignmentNavigationEpoch;
            if (!alignment) return;
            currentSelectedAlignmentId.value = alignment.id;
            currentDocBlockIndex.value = docIndex;
            currentCodeBlockIndex.value = codeIndex;

            // 右键或反向联动时也要确保对应列表项展开
            //if (!expandedAlignmentIds.value.includes(alignment.id)) {
            //    expandedAlignmentIds.value.push(alignment.id);
            //}

            // statusFilters.value = ['unaligned', 'unreviewed', 'reviewed'];
            await nextTick();
            await scrollToAlignmentInSidebar(alignment.id);
            if(epoch!==alignmentNavigationEpoch)return;

            clearLinkedAll();
            applyAlignmentYellow(alignment.id);

            if (alignment.docRanges && alignment.docRanges.length > 0) {
                const targetDocIndex = (docIndex >= 0 && docIndex < alignment.docRanges.length) ? docIndex : 0;
                await applyDocYellowRange(alignment.docRanges[targetDocIndex]);
                if(epoch!==alignmentNavigationEpoch)return;
            }
            if (alignment.codeRanges && alignment.codeRanges.length > 0) {
                const targetCodeIndex = (codeIndex >= 0 && codeIndex < alignment.codeRanges.length) ? codeIndex : 0;
                await applyCodeYellowRange(alignment.codeRanges[targetCodeIndex]);
            }
        };

        // 侧边栏点击处理
        const handleAlignmentItemClick = async (alignment) => {
            await selectAlignment(alignment);
        };

        // 滚动侧边栏到指定对齐项
        const scrollWithin = (element,container) => {
            if(!element || !container)return;
            const a=element.getBoundingClientRect(),b=container.getBoundingClientRect();
            container.scrollTo({top:Math.max(0,container.scrollTop+a.top-b.top-container.clientHeight/2+a.height/2),behavior:'smooth'});
        };
        const scrollToAlignmentInSidebar = async alignmentId => {
            const intent=alignmentNavigationEpoch;
            let element=document.getElementById(`alignment-item-${alignmentId}`);
            if(!element && rightSidebarMode.value==='alignment') {
                const response=await axios.get('/project/alignments',{params:{
                    path:projectPath.value,project_id:new URLSearchParams(location.search).get('project_id'),
                    view_mode:viewMode.value,selected_doc_file:selectedDocFile.value || '',selected_code_file:selectedCodeFile.value || '',
                    keyword:alignmentSearchKeyword.value,status_filters:statusFilters.value.join(','),include_code_review:alignType.value==='code2req'?'reviewed_only':0,align_type:alignType.value,
                }});
                if(intent!==alignmentNavigationEpoch)return;
                const rows=Array.isArray(response.data.data)?response.data.data:Object.values(response.data.data || {});
                const index=rows.findIndex(item=>String(item.id)===String(alignmentId));
                if(index>=0){alignmentPage.value=Math.floor(index/alignmentPageSize.value)+1;await fetchAlignmentSidebarPage();await nextTick();}
                element=document.getElementById(`alignment-item-${alignmentId}`);
            }
            if(intent!==alignmentNavigationEpoch)return;
            if(element){scrollWithin(element,element.closest('.alignment-list,.el-scrollbar__wrap') || element.parentElement);applyAlignmentYellow(alignmentId);}
        };
        const revealSidebarBlock = async (block,type) => {
            if(!block || rightSidebarMode.value!=='block')return;
            blockType.value=type;
            const file=type==='doc'?selectedDocFile.value:selectedCodeFile.value;
            const response=await axios.get(`/api/get-${type}-blocks`,{params:{projectPath:projectPath.value,
                project_id:new URLSearchParams(location.search).get('project_id'),filename:viewMode.value==='current'?file:''}});
            const index=(response.data.data || []).findIndex(item=>String(item.id)===String(block.id));
            if(index<0)return;
            const size=type==='doc'?docBlockPageSize.value:codeBlockPageSize.value;
            if(type==='doc')docBlockPage.value=Math.floor(index/size)+1;else codeBlockPage.value=Math.floor(index/size)+1;
            await fetchSidebarBlocksPage();await nextTick();scrollToBlockInSidebar(index%size);
        };

        // 需求块导航
        const navigateDocBlock = async (step) => {
            if (!currentSelectedAlignmentId.value) return;
            const alignment = alignmentResults.value.find(a => a.id === currentSelectedAlignmentId.value);
            if (!alignment || !alignment.docRanges || alignment.docRanges.length === 0) return;

            let newIndex = currentDocBlockIndex.value + step;
            if (newIndex < 0) newIndex = 0;
            if (newIndex >= alignment.docRanges.length) newIndex = alignment.docRanges.length - 1;
            
            if (newIndex !== currentDocBlockIndex.value) {
                currentDocBlockIndex.value = newIndex;
                const docRange = alignment.docRanges[newIndex];
                
                if (selectedDocFile.value !== docRange.documentId) {
                    await fetchFileContent(docRange.documentId, 'doc');
                }
                await nextTick();
                clearDocYellow();
                await applyDocYellowRange(docRange);
            }
        };

        // 代码块导航
        const navigateCodeBlock = async (step) => {
            if (!currentSelectedAlignmentId.value) return;
            const alignment = alignmentResults.value.find(a => a.id === currentSelectedAlignmentId.value);
            if (!alignment || !alignment.codeRanges || alignment.codeRanges.length === 0) return;

            let newIndex = currentCodeBlockIndex.value + step;
            if (newIndex < 0) newIndex = 0;
            if (newIndex >= alignment.codeRanges.length) newIndex = alignment.codeRanges.length - 1;
            
            if (newIndex !== currentCodeBlockIndex.value) {
                currentCodeBlockIndex.value = newIndex;
                const codeRange = alignment.codeRanges[newIndex];
                
                if (selectedCodeFile.value !== codeRange.documentId) {
                    await fetchFileContent(codeRange.documentId, 'code');
                }
                await nextTick();
                clearCodeYellow();
                await applyCodeYellowRange(codeRange);
            }
        };

        const navigateToSpecificBlock = async (alignment, type, index) => {
            // Ensure alignment is selected
            if (currentSelectedAlignmentId.value !== alignment.id) {
                await selectAlignment(alignment);
            }

            if (type === 'doc') {
                if (alignment.docRanges && index >= 0 && index < alignment.docRanges.length) {
                    currentDocBlockIndex.value = index;
                    const docRange = alignment.docRanges[index];
                    if (selectedDocFile.value !== docRange.documentId) {
                        await fetchFileContent(docRange.documentId, 'doc');
                    }
                    await nextTick();
                    clearDocYellow();
                    await applyDocYellowRange(docRange);
                }
            } else if (type === 'code') {
                if (alignment.codeRanges && index >= 0 && index < alignment.codeRanges.length) {
                    currentCodeBlockIndex.value = index;
                    const codeRange = alignment.codeRanges[index];
                    if (selectedCodeFile.value !== codeRange.documentId) {
                        await fetchFileContent(codeRange.documentId, 'code');
                    }
                    await nextTick();
                    clearCodeYellow();
                    await applyCodeYellowRange(codeRange);
                }
            }
        };

        const clearDocYellow = () => {paneFocus.doc=null;paneNavigationEpoch.doc++;controllerFor('doc')?.setFocus([]);};
        const clearCodeYellow = () => {paneFocus.code=null;paneNavigationEpoch.code++;controllerFor('code')?.setFocus([]);};

        const clearAlignmentYellow = () => {
            if (linkedAlignmentIdPersist) {
                const container = document.getElementById(`alignment-item-${linkedAlignmentIdPersist}`);
                const el = container?.querySelector('.alignment-list-item') || container;
                if (el) el.classList.remove('linked-yellow');
                linkedAlignmentIdPersist = null;
            }
        };

        const clearLinkedAll = () => {
            clearDocYellow();
            clearCodeYellow();
            clearAlignmentYellow();
        };

        const cancelSelection = () => {
            alignmentNavigationEpoch++;
            currentSelectedAlignmentId.value = null;
            currentDocBlockIndex.value = 0;
            currentCodeBlockIndex.value = 0;
            currentSelectedBlockIndex.value = -1;
            clearLinkedAll();
        };

        const applyAlignmentYellow = (alignmentId) => {
            clearAlignmentYellow();
            const container = document.getElementById(`alignment-item-${alignmentId}`);
            const el = container?.querySelector('.alignment-list-item') || container;
            if (el) {
                el.classList.add('linked-yellow');
                linkedAlignmentIdPersist = alignmentId;
            }
        };

        const focusSourceRange = async (range,type) => {
            if(!range)return;
            const epoch=++paneNavigationEpoch[type];
            paneFocus[type]=null;controllerFor(type)?.setFocus([]);
            const file=range.filename || range.documentId || range.file;
            const elements=await (type==='doc'?ensureDocFileAndPageForRange(range):ensureCodeFileForRange(range));
            if(epoch!==paneNavigationEpoch[type])return;
            if(!elements.length){ElMessage.warning('未找到可见原文，请检查文件或重新定位此范围');return;}
            const source=type==='doc'?selectedDocRawContent.value:selectedCodeRawContent.value;
            const checked=adaptSourceRange(range,source,sourceContexts.get(type+':'+file),{kind:type});
            if(checked.status!=='verified')return;
            const focus={start:checked.value.start,end:checked.value.end,file};
            paneFocus[type]=focus;
            const c=controllerFor(type);c?.setFocus([focus]);c?.scroll(focus.start,focus.end);
        };
        const applyDocYellowRange = range => focusSourceRange(range,'doc');
        const applyCodeYellowRange = range => focusSourceRange(range,'code');
        const applyCurrentBlockYellow = (target,type) => focusSourceRange({
            filename:type==='doc'?selectedDocFile.value:selectedCodeFile.value,
            start:Number(target.getAttribute('data-range-start')),end:Number(target.getAttribute('data-range-end')),
            content: sliceFileSource(type==='doc'?selectedDocRawContent.value:selectedCodeRawContent.value,Number(target.getAttribute('data-range-start')),Number(target.getAttribute('data-range-end'))),
            _sourceContext:sourceContexts.get(type+':'+(type==='doc'?selectedDocFile.value:selectedCodeFile.value)),
        },type);

        // 处理需求高亮块的右键点击事件
        const handleHighlightBlockRightClick = async (event) => {
            if(event.target.closest('a,button,input,textarea,select'))return;
            const selection=window.getSelection();
            if(selection?.rangeCount && !selection.isCollapsed){event.preventDefault();await handleDocSelection(event);return;}
            event.preventDefault(); // 阻止默认右键菜单
            
            const target = await chooseHitTarget(event);
            if (!target) return;

            const type = target.getAttribute('data-type');
            // 只处理文档类型的高亮块
            if (type !== 'doc') return;

            const rangeStart = parseInt(target.getAttribute('data-range-start'));
            const rangeEnd = parseInt(target.getAttribute('data-range-end'));

            if (isNaN(rangeStart) || isNaN(rangeEnd)) return;

            // 查找与此高亮块对应的对齐关系
            const correspondingAlignment = target._sourceRecord?.alignment || null;
            const block = target._sourceRecord?.block || findDocBlockByRange(rangeStart, rangeEnd);
            
            if (!correspondingAlignment) {
                if (block) {
                    showBlockContextMenu(event, block, 'doc');
                }
                applyCurrentBlockYellow(target, 'doc');
                // 未对齐块在块视图模式下也需要联动跳转并高亮
                handleHighlightBlockClick(event);
                return;
            }

            // 已对齐高亮块优先使用对齐关系菜单，确保可直接查看所属对齐关系详情
            showContextMenu(event, correspondingAlignment, block, 'doc');

            // 同时执行左键点击的功能（代码跳转和对齐关系筛选）
            handleHighlightBlockClick(event);
        };

        // 根据文档范围查找对应的对齐关系
        const findAlignmentByDocRange = (rangeStart, rangeEnd) => {
            return alignmentResults.value.find(alignment => {
                if (!shouldRenderAlignmentAsAlignedBlock(alignment)) {
                    return false;
                }
                return alignment.docRanges && alignment.docRanges.some(docRange =>
                    docRange.documentId === selectedDocFile.value &&
                    // 检查范围是否有交集
                    docRange.end > rangeStart && docRange.start < rangeEnd
                );
            });
        };

        // 代码高亮块右键菜单处理函数
        const handleCodeHighlightBlockRightClick = async (event) => {
            if(event.target.closest('a,button,input,textarea,select'))return;
            const selection=window.getSelection();
            if(selection?.rangeCount && !selection.isCollapsed){event.preventDefault();await handleCodeSelection(event);return;}
            event.preventDefault(); // 阻止默认右键菜单
            
            const target = await chooseHitTarget(event);
            if (!target) return;

            const type = target.getAttribute('data-type');
            // 只处理代码类型的高亮块
            if (type !== 'code') return;

            const rangeStart = parseInt(target.getAttribute('data-range-start'));
            const rangeEnd = parseInt(target.getAttribute('data-range-end'));

            if (isNaN(rangeStart) || isNaN(rangeEnd)) return;

            await ensureCurrentRawFileContent('code');
            // 查找与此高亮块对应的对齐关系（返回第一个匹配的）
            const correspondingAlignment = target._sourceRecord?.alignment || null;
            const block = target._sourceRecord?.block || findCodeBlockByRange(rangeStart, rangeEnd);
            
            if (!correspondingAlignment) {
                if (block) {
                    showBlockContextMenu(event, block, 'code');
                }
                applyCurrentBlockYellow(target, 'code');
                // 未对齐块在块视图模式下也需要联动跳转并高亮
                handleHighlightBlockClick(event);
                return;
            }

            // 已对齐高亮块优先使用对齐关系菜单，确保可直接查看所属对齐关系详情
            showContextMenu(event, correspondingAlignment, block, 'code');

            // 同时执行左键点击的功能（代码跳转和对齐关系筛选）
            handleHighlightBlockClick(event);
        };

        const handleAlignmentDirectionSelect = async (direction) => {
            showAlignmentDirectionDialog.value = false;
            if (!direction) return;
            if (alignmentDirectionMode.value === 'auto') {
                try {
                    await doStartAlignment(direction);
                } catch (error) {
                    if (error !== 'cancel' && error !== 'close') {
                        ElMessage.error(`自动对齐失败: ${error.message}`);
                    }
                }
            } else if (alignmentDirectionMode.value === 'restart') {

                await ElMessageBox.confirm(
                        '这将清除已有的对齐结果，是否继续？',
                        '自动对齐',
                        {
                            confirmButtonText: '继续',
                            cancelButtonText: '取消',
                            type: 'warning'
                        }
                    );
                await doStartAlignment(direction);
            }
        };
        
        
        const doStartAlignment = async (direction) => {
            if (alignmentDirectionMode.value === 'auto') {
                await fetchAlignments();
                await startAutoAlignmentWithDirection(direction);
            } else if (alignmentDirectionMode.value === 'restart') {
                try {
                    const urlParams = new URLSearchParams(window.location.search);
                    const projectId = urlParams.get('project_id');
                    const response = await axios.post('/api/clear-code-ranges', {
                        projectPath: projectPath.value,
                        project_id: projectId
                    });

                    if (response.data.status === 'success') {
                        removeAllHighlights();
                        await fetchAlignments();
                        await startAutoAlignmentWithDirection(direction);
                    } else {
                        throw new Error(response.data.message || '清除代码范围失败');
                    }
                } catch (error) {
                    console.error('重新对齐失败:', error);
                    ElMessage.error(`重新对齐失败: ${error.message}`);
                }
            }


        };

        // 根据代码范围查找对应的对齐关系（返回第一个匹配的）
        const findAlignmentByCodeRange = async (rangeStart, rangeEnd) => {
            // 尝试转换为行号进行查找
            const codeFileContent = await ensureCurrentRawFileContent('code');
            const { startLine, endLine } = convertOffsetToLineNumbers(codeFileContent, rangeStart, rangeEnd);

            return alignmentResults.value.find(alignment => {
                if (!shouldRenderAlignmentAsAlignedBlock(alignment)) {
                    return false;
                }
                return alignment.codeRanges && alignment.codeRanges.some(codeRange => {
                    if (codeRange.documentId !== selectedCodeFile.value) return false;

                    // 优先使用行号交集判断
                    if (codeRange.startLine !== undefined && codeRange.endLine !== undefined) {
                        return Math.max(codeRange.startLine, startLine) <= Math.min(codeRange.endLine, endLine);
                    }

                    // 降级使用偏移量交集判断
                    return codeRange.end > rangeStart && codeRange.start < rangeEnd;
                });
            });
        };

        // 处理对齐结果中代码片段的点击事件（反向映射）
        const handleAlignmentCodeRangeClick = async (codeRange) => {
            await applyCodeYellowRange(codeRange);
        };

        // 处理对齐结果中需求片段的点击事件（反向映射）
        const handleAlignmentDocRangeClick = async (docRange) => {
            await applyDocYellowRange(docRange);
        };

        // 滚动到第一个筛选结果的代码区域
        const scrollToFirstFilteredCodeRange = async () => {
            if (!filteredAlignments.value || filteredAlignments.value.length === 0) return;
            
            const firstAlignment = filteredAlignments.value[0];
            if (!firstAlignment.codeRanges || firstAlignment.codeRanges.length === 0) return;
            
            const firstCodeRange = firstAlignment.codeRanges[0];
            
            await applyCodeYellowRange(firstCodeRange);
        };

        // 滚动到第一个筛选结果的文档区域
        const scrollToFirstFilteredDocRange = async () => {
            if (!filteredAlignments.value || filteredAlignments.value.length === 0) return;
            
            const firstAlignment = filteredAlignments.value[0];
            if (!firstAlignment.docRanges || firstAlignment.docRanges.length === 0) return;
            
            const firstDocRange = firstAlignment.docRanges[0];
            
            await applyDocYellowRange(firstDocRange);
        };

        const getCallGraphWrapperId = (index = 0) => (
            index === 0 ? 'code-call-graph-wrapper' : `code-call-graph-wrapper-${index}`
        );
        const getCallGraphViewportId = (index = 0) => (
            index === 0 ? 'code-call-graph-viewport' : `code-call-graph-viewport-${index}`
        );

        const renderCallGraphPreview = async () => {
            await nextTick();
            if (!Array.isArray(callGraphPreviewItems.value) || callGraphPreviewItems.value.length === 0) {
                const wrapper = document.getElementById(getCallGraphWrapperId(0));
                if (wrapper) {
                    wrapper.innerHTML = '';
                }
                return;
            }

            if (callGraphPreviewItems.value.length === 1) {
                const wrapper = document.getElementById(getCallGraphWrapperId(0));
                if (!wrapper) {
                    throw new Error('调用图容器未挂载');
                }
                if (!callGraphMermaid.value) {
                    wrapper.innerHTML = '';
                    return;
                }
                await renderMermaidIntoElement(wrapper, callGraphMermaid.value, 'code-call-graph');
                initializeCallGraphViewport(0);
                return;
            }

            for (let index = 0; index < callGraphPreviewItems.value.length; index += 1) {
                const item = callGraphPreviewItems.value[index];
                const wrapper = document.getElementById(`code-call-graph-wrapper-${index}`);
                if (!wrapper) {
                    continue;
                }
                if (!item?.mermaid_code) {
                    wrapper.innerHTML = '';
                    continue;
                }
                await renderMermaidIntoElement(wrapper, item.mermaid_code, `code-call-graph-${index}`);
            }
        };

        const refreshCallGraphPreview = async () => {
            if (!showCodeSelectionDialog.value || !callGraphEnabled.value) {
                return;
            }
            if (!currentCodeSelectionSupportsCallGraph.value) {
                callGraphError.value = currentCodeSelectionCallGraphHint.value;
                callGraphMermaid.value = '';
                callGraphPreviewItems.value = [];
                callGraphResolvedCodeRanges.value = [];
                return;
            }

            const target = await resolveCurrentCodeSelectionTarget();
            if (!target || !target.file || !Number.isFinite(target.startLine) || !Number.isFinite(target.endLine)) {
                callGraphError.value = '当前选区无法解析为有效代码范围';
                callGraphMermaid.value = '';
                callGraphPreviewItems.value = [];
                callGraphResolvedCodeRanges.value = [];
                return;
            }

            callGraphLoading.value = true;
            callGraphWarnings.value = [];
            callGraphError.value = '';
            try {
                const urlParams = new URLSearchParams(window.location.search);
                const projectId = urlParams.get('project_id');
                const response = await axios.post('/api/call-graph/preview', {
                    projectPath: projectPath.value,
                    project_id: projectId,
                    file: target.file,
                    startLine: target.startLine,
                    endLine: target.endLine,
                    maxDepth: callGraphDepth.value,
                    startMode: callGraphStartMode.value,
                    bidirectional: callGraphBidirectional.value,
                });
                if (response.data?.call_graph_status) {
                    projectCallGraphMetadata.value = normalizeCallGraphMetadata({
                        status: response.data.call_graph_status,
                        error_message: response.data?.status === 'success' ? '' : response.data?.message,
                    });
                }
                if (response.data?.status !== 'success') {
                    callGraphError.value = response.data?.message || '调用图预览失败';
                    callGraphMermaid.value = '';
                    callGraphPreviewItems.value = [];
                    callGraphResolvedCodeRanges.value = [];
                    return;
                }
                callGraphWarnings.value = response.data.warnings || [];
                const previews = Array.isArray(response.data.previews) ? response.data.previews : [];
                callGraphCenterBlock.value = response.data.center_block || null;
                callGraphCenterFunction.value = response.data.center_function || null;
                callGraphResolvedCodeRanges.value = response.data.code_ranges || [];
                callGraphPreviewItems.value = previews;
                callGraphMermaid.value = (previews[0]?.mermaid_code) || response.data.mermaid_code || '';
                await renderCallGraphPreview();
            } catch (error) {
                console.error('调用图预览失败:', error);
                callGraphError.value = error.response?.data?.message || error.message || '调用图预览失败';
                callGraphMermaid.value = '';
                callGraphPreviewItems.value = [];
                callGraphResolvedCodeRanges.value = [];
            } finally {
                callGraphLoading.value = false;
            }
        };

        const getCallGraphViewport = (index = 0) => document.getElementById(getCallGraphViewportId(index));
        const getCallGraphWrapper = (index = 0) => document.getElementById(getCallGraphWrapperId(index));

        const applyCallGraphTransform = () => {
            const wrapper = getCallGraphWrapper(0);
            if (!wrapper) {
                return;
            }
            wrapper.style.transform = `translate(${callGraphPanX.value}px, ${callGraphPanY.value}px) scale(${callGraphZoom.value})`;
        };

        const resetCallGraphViewport = () => {
            callGraphZoom.value = 1;
            callGraphPanX.value = 0;
            callGraphPanY.value = 0;
            applyCallGraphTransform();
        };

        const zoomCallGraph = (factor) => {
            const viewport = getCallGraphViewport(0);
            const wrapper = getCallGraphWrapper(0);
            const svg = wrapper?.querySelector('svg');
            if (!viewport || !wrapper || !svg) {
                return;
            }
            const rect = viewport.getBoundingClientRect();
            const centerX = rect.width / 2;
            const centerY = rect.height / 2;
            const oldZoom = callGraphZoom.value;
            const nextZoom = Math.max(0.1, Math.min(6, oldZoom * factor));
            const zoomRatio = nextZoom / oldZoom;
            callGraphPanX.value = centerX - (centerX - callGraphPanX.value) * zoomRatio;
            callGraphPanY.value = centerY - (centerY - callGraphPanY.value) * zoomRatio;
            callGraphZoom.value = nextZoom;
            applyCallGraphTransform();
        };

        const fitCallGraphToViewport = () => {
            const viewport = getCallGraphViewport(0);
            const wrapper = getCallGraphWrapper(0);
            const svg = wrapper?.querySelector('svg');
            if (!viewport || !wrapper || !svg) {
                return;
            }
            wrapper.style.transform = 'translate(0px, 0px) scale(1)';
            const svgRect = svg.getBoundingClientRect();
            const availableWidth = Math.max(viewport.clientWidth - 32, 120);
            const availableHeight = Math.max(viewport.clientHeight - 32, 120);
            const scaleX = availableWidth / Math.max(svgRect.width, 1);
            const scaleY = availableHeight / Math.max(svgRect.height, 1);
            const nextZoom = Math.max(0.1, Math.min(6, Math.min(scaleX, scaleY, 1)));
            callGraphZoom.value = nextZoom;
            callGraphPanX.value = (viewport.clientWidth - svgRect.width * nextZoom) / 2;
            callGraphPanY.value = (viewport.clientHeight - svgRect.height * nextZoom) / 2;
            applyCallGraphTransform();
        };

        const initializeCallGraphViewport = (index = 0) => {
            const viewport = getCallGraphViewport(index);
            const wrapper = getCallGraphWrapper(index);
            const svg = wrapper?.querySelector('svg');
            if (!viewport || !wrapper || !svg) {
                return;
            }

            svg.removeAttribute('width');
            svg.style.width = 'auto';
            svg.style.height = 'auto';
            svg.style.maxWidth = 'none';
            svg.style.display = 'block';
 
            if (!viewport.dataset.bound) {
                let dragging = false;
                let startX = 0;
                let startY = 0;
                let originX = 0;
                let originY = 0;
 
                viewport.addEventListener('wheel', (event) => {
                    event.preventDefault();
                    const rect = viewport.getBoundingClientRect();
                    const mouseX = event.clientX - rect.left;
                    const mouseY = event.clientY - rect.top;
                    const oldZoom = callGraphZoom.value;
                    const zoomFactor = event.deltaY > 0 ? 0.9 : 1.1;
                    const nextZoom = Math.max(0.1, Math.min(6, oldZoom * zoomFactor));
                    const zoomRatio = nextZoom / oldZoom;
                    callGraphPanX.value = mouseX - (mouseX - callGraphPanX.value) * zoomRatio;
                    callGraphPanY.value = mouseY - (mouseY - callGraphPanY.value) * zoomRatio;
                    callGraphZoom.value = nextZoom;
                    applyCallGraphTransform();
                }, { passive: false });
 
                viewport.addEventListener('mousedown', (event) => {
                    dragging = true;
                    startX = event.clientX;
                    startY = event.clientY;
                    originX = callGraphPanX.value;
                    originY = callGraphPanY.value;
                    viewport.classList.add('is-dragging');
                });
 
                window.addEventListener('mousemove', (event) => {
                    if (!dragging) {
                        return;
                    }
                    callGraphPanX.value = originX + (event.clientX - startX);
                    callGraphPanY.value = originY + (event.clientY - startY);
                    applyCallGraphTransform();
                });
 
                window.addEventListener('mouseup', () => {
                    if (!dragging) {
                        return;
                    }
                    dragging = false;
                    viewport.classList.remove('is-dragging');
                });
 
                viewport.dataset.bound = 'true';
            }

            if (index === 0) {
                requestAnimationFrame(() => {
                    fitCallGraphToViewport();
                });
            }
        };

        const FPGA_SUFFIXES = ['.v', '.vh', '.vhd', '.sv', '.vlog', '.svh'];

        const isFpgaFile = (fileName) => {
          if (!fileName || typeof fileName !== 'string') return false;
          const lower = fileName.toLowerCase();
          return FPGA_SUFFIXES.some(s => lower.endsWith(s))
        }

        // 取文件名
        const getCodeSelectionFileName = (selection) => {
          const block = currentCodeSelectionBlock.value;
          const fromBlock = block && (block.file || block.filename);
          if (typeof fromBlock === 'string' && fromBlock.trim()) return fromBlock.trim();
          const fromSelection = selection && (selection.documentId || selection.filename || selection.file);
          if (typeof fromSelection === 'string' && fromSelection.trim()) return fromSelection.trim();
          console.log(selection)
          console.log(block)
          return '';
        }

        const prepareCodeSelectionDialog = async (selection, sourceBlock = null) => {
            currentSelection.value = selection;
            resetManualAlignFromBlock();
            manualAlignFromBlock.value = !!sourceBlock;
            currentCodeSelectionBlock.value = sourceBlock;
            if (currentSelection.value?.type === 'code') {
                const resolvedRange = await resolveCodeSelectionRange(currentSelection.value);
                currentSelection.value = {
                    ...currentSelection.value,
                    ...resolvedRange,
                };
            }
            initializeManualActionState();
            showCodeSelectionDialog.value = true;
            callGraphEnabled.value = false;
        };
        
        // 处理代码选择
        const handleCodeSelection = async (event) => {
            const selection = window.getSelection();
            //console.log("Code selection:", selection ? selection.toString() : 'null');
            if (!selection || !selection.rangeCount || selection.isCollapsed) return;

            const range = selection.getRangeAt(0);
            const editorDiv = document.querySelector('.content-text-code');

            if (editorDiv && editorDiv.contains(range.commonAncestorContainer)) {
                let start, end;
                try { [start, end] = getSourceDocumentRange(editorDiv, range); }
                catch (error) { ElMessage.warning(error.message); return; }
                if (end - start > 0) {
                    const file=selectedCodeFile.value,metadata=selectionSourceMetadata('code');
                    const codeContent = await ensureCurrentRawFileContent('code');
                    if(file!==selectedCodeFile.value || metadata._sourceContext.contentRevision!==sourceContexts.get('code:'+file)?.contentRevision)return;
                    const { startLine, endLine } = convertOffsetToLineNumbers(codeContent, start, end);
                    const selectionPayload = {
                        type: 'code',
                        ...metadata,
                        documentId: selectedCodeFile.value,
                        start,
                        end,
                        startLine,
                        endLine,
                        content: sliceFileSource(codeContent, start, end, 'code')
                    };
                    //await ensureProjectAlignmentsLoaded();
                    resetManualAlignFromBlock();
                    //showCodeSelectionDialog.value = true;
                    //newAlignmentName.value = '';
                    await prepareCodeSelectionDialog(selectionPayload);
                }
            }
        };
        
        
        const isSameRangeEntry = (existingRange, nextRange) => {
            if (!existingRange || !nextRange) return false;
            const existingFile = existingRange.documentId || existingRange.filename || existingRange.file || '';
            const nextFile = nextRange.documentId || nextRange.filename || nextRange.file || '';
            if (existingFile !== nextFile) return false;

            const existingStart = Number(existingRange.start);
            const existingEnd = Number(existingRange.end);
            const nextStart = Number(nextRange.start);
            const nextEnd = Number(nextRange.end);
            if (Number.isFinite(existingStart) && Number.isFinite(existingEnd) &&
                Number.isFinite(nextStart) && Number.isFinite(nextEnd)) {
                return existingStart === nextStart && existingEnd === nextEnd;
            }

            const existingLineRange = Array.isArray(existingRange.range) ? existingRange.range : [];
            const nextLineRange = Array.isArray(nextRange.range) ? nextRange.range : [];
            const existingStartLine = Number.isFinite(Number(existingRange.startLine))
                ? Number(existingRange.startLine)
                : Number(existingLineRange[0]);
            const existingEndLine = Number.isFinite(Number(existingRange.endLine))
                ? Number(existingRange.endLine)
                : Number(existingLineRange[1]);
            const nextStartLine = Number.isFinite(Number(nextRange.startLine))
                ? Number(nextRange.startLine)
                : Number(nextLineRange[0]);
            const nextEndLine = Number.isFinite(Number(nextRange.endLine))
                ? Number(nextRange.endLine)
                : Number(nextLineRange[1]);
            return Number.isFinite(existingStartLine) && Number.isFinite(existingEndLine) &&
                Number.isFinite(nextStartLine) && Number.isFinite(nextEndLine) &&
                existingStartLine === nextStartLine && existingEndLine === nextEndLine;
        };

        const dedupeRangeEntries = (ranges = []) => {
            const result = [];
            ranges.forEach(range => {
                if (!range) return;
                if (result.some(existing => isSameRangeEntry(existing, range))) return;
                result.push(range);
            });
            return result;
        };
        
        // 添加到现有对齐关系
        const addToAlignment = async (alignment, autoAddHeadFileState) => {
            if (!currentSelection.value || !alignment) return;

            if (currentSelection.value.type === 'code') {
                const codeRanges = await resolveCodeRangesForManualAlignment();
                if (!codeRanges.length) {
                    ElMessage.warning('当前代码选区未命中可添加的代码块');
                    return;
                }

                const newRanges = codeRanges.filter(codeRange => !((alignment.codeRanges || []).some(range => isSameRangeEntry(range, codeRange))));
                if (!newRanges.length) {    
                    showCodeSelectionDialog.value = false;
                    resetManualAlignFromBlock();
                    currentSelection.value = null;
                    ElMessage.info('该代码块已存在于当前对齐关系中');
                    return;
                }

                alignment.codeRanges = dedupeRangeEntries([...(alignment.codeRanges || []), ...newRanges]);
            }

            showCodeSelectionDialog.value = false;
            resetManualAlignFromBlock();
            
            // 保存当前选择信息，因为稍后会清空currentSelection
            const selectionInfo = currentSelection.value;
            currentSelection.value = null;

            try {
                const urlParams = new URLSearchParams(window.location.search);
                const projectId = urlParams.get('project_id');
                await axios.post(
                    `/project/alignments?path=${encodeURIComponent(projectPath.value)}&file=${encodeURIComponent(selectedDocFile.value)}&kind=doc&project_id=${projectId}&state=${autoAddHeadFileState}`,
                    alignment
                );
                
                // 更新所有对齐数据以保持统计信息同步
                await fetchAllAlignments();
                //await fetchAlignments();
                //await fetchAlignmentSidebarPage();
                //await fetchSidebarBlocksPage(false);
                await refreshCurrentSelectionHighlights({ refreshAlignments: true });
                
                ElMessage.success('已添加到对齐关系');
            } catch (err) {
                console.error("Error updating alignment:", err);
                ElMessage.error(`更新对齐关系失败: ${err.message}`);
            }
        };

        // 添加需求范围到现有对齐关系
        const addDocToAlignment = async (alignment) => {
            if (!currentSelection.value || !alignment) return;

            const { start, end, startLine, endLine } = await resolveDocSelectionRange(currentSelection.value);

            const docRange = {
                documentId: currentSelection.value.documentId,
                filename: currentSelection.value.documentId, // 文件名
                start: start,
                end: end,
                startLine: startLine, // 起始行号
                endLine: endLine, // 结束行号
                content: currentSelection.value.content
            };
            
            if ((alignment.docRanges || []).some(range => isSameRangeEntry(range, docRange))) {
                showAlignmentDialog.value = false;
                resetManualAlignFromBlock();
                currentSelection.value = null;
                ElMessage.info('该需求块已存在于当前对齐关系中');
                return;
            }

            alignment.docRanges = dedupeRangeEntries([...(alignment.docRanges || []), docRange]);
            
            showAlignmentDialog.value = false;
            resetManualAlignFromBlock();
            
            // 保存当前选择信息，因为稍后会清空currentSelection
            const selectionInfo = currentSelection.value;
            currentSelection.value = null;

            try {
                const urlParams = new URLSearchParams(window.location.search);
                const projectId = urlParams.get('project_id');
                await axios.post(
                    `/project/alignments?path=${encodeURIComponent(projectPath.value)}&file=${encodeURIComponent(selectedDocFile.value)}&kind=doc&project_id=${projectId}`,
                    alignment
                );
                
                // 更新所有对齐数据以保持统计信息同步
                await fetchAllAlignments();
                //await fetchAlignments();
                //await fetchAlignmentSidebarPage();
                //await fetchSidebarBlocksPage(false);
                await refreshCurrentSelectionHighlights({ refreshAlignments: true });
                
                ElMessage.success('已添加到对齐关系');
            } catch (err) {
                console.error("Error updating alignment:", err);
                ElMessage.error(`更新对齐关系失败: ${err.message}`);
            }
        };

        const addToSelectedExistingAlignment = async (autoAddHeadFileState) => {
            if (!selectedExistingAlignmentId.value) {
                ElMessage.warning('请选择要添加到的对齐关系');
                return;
            }

            const alignment = await fetchAlignmentById(selectedExistingAlignmentId.value);
            if (!alignment) {
                selectedExistingAlignmentId.value = '';
                ElMessage.warning('所选对齐关系已不存在，请重新选择');
                return;
            }
            alignment.docRanges = dedupeRangeEntries(alignment.docRanges || []);
            alignment.codeRanges = dedupeRangeEntries(alignment.codeRanges || []);

            try {
                await persistCurrentSelectionBlockIfNeeded();
                await persistCallGraphResolvedBlocksIfNeeded();
            } catch (err) {
                console.error('添加到已有对齐关系前保存块失败:', err);
                ElMessage.error('添加到已有对齐关系前保存块失败: ' + (err.response?.data?.message || err.message));
                return;
            }
            if (currentSelection.value?.type === 'code') {
                await addToAlignment(alignment, autoAddHeadFileState);
                return;
            }

            await addDocToAlignment(alignment);
        };
        
        const submitManualAction = async () => {
            const autoAddHeadFileState = autoAddHeadFile.value
            const selectionType = currentSelection.value?.type === 'code' ? 'code' : 'doc';
            if (manualActionTab.value === 'existing') {
                await addToSelectedExistingAlignment(autoAddHeadFileState);
                return;
            }
            if (manualActionTab.value === 'createAlignment') {
                await createAlignment(autoAddHeadFileState);
                return;
            }
            if (manualActionTab.value === 'createBlock') {
                await createBlockOnly(selectionType);
            }
        };
        
        // 导出表单相关状态
        const showExportDialog = ref(false);
        const exportForm = ref({
            productName: 'AAA软件',
            issueId: 'BBB',
            productId: 'CCC',
            discoveryMethod: '代码审查',
            issueTracking: 'DDD',
            issueCategories: ['文档', '编码'],
            exportPath: projectPath.value || '',
            selectedFolderName: '',
            selectedFolderHandle: null,
            filterStatuses: ['confirmed', 'false_positive', 'unconfirmed'],  // 状态筛选
            onlySelected: false                                              // 仅导出勾选项
        });

        // 计算当前筛选条件下将导出的问题单数量
        const getExportableIssues = () => {
            let result = [...issues.value];

            // 如果启用"仅导出勾选项"，仅按勾选过滤，忽略状态筛选
            if (exportForm.value.onlySelected && selectedIssueIds.value.size > 0) {
                result = result.filter(i => selectedIssueIds.value.has(i.id));
                return result;
            }

            // 按状态筛选
            const statuses = exportForm.value.filterStatuses || [];
            if (statuses.length > 0) {
                result = result.filter(i => {
                    const s = i.status || 'unconfirmed';
                    return statuses.includes(s);
                });
            }

            return result;
        };

        // 导出数量提示文本
        const getExportCountText = () => {
            const count = getExportableIssues().length;
            const total = issues.value.length;
            if (exportForm.value.onlySelected && selectedIssueIds.value.size > 0) {
                return `当前将导出 ${count} 条问题单（仅导出已勾选的 ${selectedIssueIds.value.size} 条，含全部状态）。`;
            }
            if (count === total) {
                return `当前将导出全部 ${total} 条问题单。`;
            }
            return `当前将导出 ${count} 条问题单（共 ${total} 条，按状态筛选）。`;
        };

        // 打开导出对话框
        const openExportDialog = () => {
            // 默认全选状态
            if (!exportForm.value.filterStatuses || exportForm.value.filterStatuses.length === 0) {
                exportForm.value.filterStatuses = ['confirmed', 'false_positive', 'unconfirmed'];
            }
            // 如果有勾选的问题单，默认仅导出勾选项；否则导出全部
            exportForm.value.onlySelected = selectedIssueIds.value.size > 0;
            showExportDialog.value = true;
        };

        // 确认导出
        const confirmExport = async () => {
            try {
                const exportableIssues = getExportableIssues();
                const secretLevel =  urlParams.get('secretLevel');
                if (exportableIssues.length === 0) {
                    ElMessage.warning('没有符合条件的问题单可导出');
                    return;
                }
                // 调用后端API生成docx文件
                const response = await axios.post('/project/export-issues-download', {
                    issues: exportableIssues,
                    formData: exportForm.value,
                    project_id: getProjectId(),
                    secret_level: secretLevel
                });

                if (response.data.status === 'success') {
                    ElMessage.success('导出任务已创建, 请在导出记录中查看')
                    
                    showExportDialog.value = false;
                } else {
                    ElMessage.error('导出失败：' + response.data.message);
                }
            } catch (error) {
                console.error('导出问题单失败:', error);
                ElMessage.error('导出失败：' + error.message);
            }
        };

        // 下载文件
        const handleDownload = (filename, params = {}) => {
            if (!filename) {
                ElMessage.warning('文件不存在')
                return
            }

            const query = new URLSearchParams(params).toString();
            const downloadUrl = query
                ? `/project/download-file/${filename}?${query}`
                : `/project/download-file/${filename}`;
            // const downloadUrl = `/project/download-file/${filename}`;
            const link = document.createElement('a');
            link.href = downloadUrl;
            link.download = filename;
            document.body.appendChild(link);
            link.click();
            document.body.removeChild(link);
        }


        // ========== 一键入库相关 ==========
        const showBatchKbDialog = ref(false);
        const batchKbForm = ref({
            filterStatuses: ['confirmed', 'false_positive', 'unconfirmed'],
            onlySelected: false
        });

        // 计算当前筛选条件下将入库的问题单
        const getBatchKbIssues = () => {
            let result = [...issues.value];

            // 如果启用"仅入库勾选项"，仅按勾选过滤，忽略状态筛选
            if (batchKbForm.value.onlySelected && selectedIssueIds.value.size > 0) {
                result = result.filter(i => selectedIssueIds.value.has(i.id));
                return result;
            }

            // 按状态筛选
            const statuses = batchKbForm.value.filterStatuses || [];
            if (statuses.length > 0) {
                result = result.filter(i => {
                    const s = i.status || 'unconfirmed';
                    return statuses.includes(s);
                });
            }

            return result;
        };

        // 入库数量提示文本
        const getBatchKbCountText = () => {
            const count = getBatchKbIssues().length;
            const total = issues.value.length;
            if (batchKbForm.value.onlySelected && selectedIssueIds.value.size > 0) {
                return `当前将入库 ${count} 条问题单（仅入库已勾选的 ${selectedIssueIds.value.size} 条，含全部状态）。`;
            }
            if (count === total) {
                return `当前将入库全部 ${total} 条问题单。`;
            }
            return `当前将入库 ${count} 条问题单（共 ${total} 条，按状态筛选）。`;
        };

        // 打开一键入库范围选择弹窗
        const openBatchIssueToKB = () => {
            if (issues.value.length === 0) {
                ElMessage.warning('没有问题单可入库');
                return;
            }
            // 默认全选状态
            if (!batchKbForm.value.filterStatuses || batchKbForm.value.filterStatuses.length === 0) {
                batchKbForm.value.filterStatuses = ['confirmed', 'false_positive', 'unconfirmed'];
            }
            // 如果有勾选的问题单，默认仅入库勾选项；否则入库全部
            batchKbForm.value.onlySelected = selectedIssueIds.value.size > 0;
            showBatchKbDialog.value = true;
        };

        // 确认选择范围，打开知识库入库主界面
        const confirmBatchIssueToKB = async () => {
            const targetIssues = getBatchKbIssues();

            if (targetIssues.length === 0) {
                ElMessage.warning('没有符合条件的问题单可入库');
                return;
            }

            // 关闭范围选择弹窗
            showBatchKbDialog.value = false;

            // 将问题单格式化为 openReviewDialogWithData 所需的结构
            const formattedIssues = targetIssues.map(issue => ({
                id: issue.displayId || `issue_${issue.id}`,
                summary: issue.summary || issue.title || '问题单',
                content: issue.description || '',
                desc: issue.description || '',
                opinion: '待人工处理',
                trace_id: issue.alignmentId || '',
                severity: issue.level || 'low',
                status: issue.status || 'unconfirmed'
            }));

            // 打开知识库入库审查弹窗
            await openReviewDialogWithData(formattedIssues, 'issue');
        };

        // 删除项目
        const deleteProject = async () => {
            try {
                const result = await ElMessageBox.confirm(
                    '这将删除服务器上的项目文件，确认删除？',
                    '删除项目',
                    {
                        confirmButtonText: '确认删除',
                        cancelButtonText: '取消',
                        type: 'warning',
                        confirmButtonClass: 'el-button--danger'
                    }
                );

                if (result === 'confirm') {
                    const urlParams = new URLSearchParams(window.location.search);
                    const projectId = urlParams.get('project_id');
                    // 调用后端API删除项目
                    const response = await axios.delete('/project/delete', {
                        data: {path: projectPath.value, project_id: projectId}
                    });
                    
                    if (response.data.status === 'success') {
                        window.location.href = '/';
                    } else {
                        ElMessage.error('删除失败：' + response.data.message);
                    }
                }
            } catch (error) {
                if (error !== 'cancel') {
                    console.error('删除项目失败:', error);
                    ElMessage.error('删除失败：' + (error.response?.data?.message || error.message));
                }
            }
        };

        /***********************
         * 问题单管理
         ***********************/
        const issues = ref([]);
        const selectedIssue = ref(null);
        const selectedIssueIds = ref(new Set());

        const isIssueSelected = (issue) => {
            return selectedIssueIds.value.has(issue.id);
        };

        const allIssuesSelected = computed(() => {
            return issues.value.length > 0 && issues.value.every(i => selectedIssueIds.value.has(i.id));
        });

        const someIssuesSelected = computed(() => {
            if (issues.value.length === 0) return false;
            const selectedCount = issues.value.filter(i => selectedIssueIds.value.has(i.id)).length;
            return selectedCount > 0 && selectedCount < issues.value.length;
        });

        const toggleIssueSelection = (issue) => {
            const newSet = new Set(selectedIssueIds.value);

            if (newSet.has(issue.id)) {
                newSet.delete(issue.id);
            } else {
                newSet.add(issue.id);
            }
            selectedIssueIds.value = newSet;

            if (newSet.size === 1) {
                // 单选
                const targetId = Array.from(newSet)[0];
                const targetIssue = issues.value.find(item => String(item.id) === String(targetId));

                if (targetIssue) {
                    selectedIssue.value = targetIssue;
                }
            } else {
                // 多选 置空
                selectedIssue.value = null;
            }
        };

        const selectAllIssues = () => {
            if (allIssuesSelected.value) {
                selectedIssueIds.value = new Set();
            } else {
                selectedIssueIds.value = new Set(issues.value.map(i => i.id));
            }
        };

        // // 弃用，同步勾选框
        const selectIssue = (issue) => {
            selectedIssue.value = issue;
            // 切换多选状态
            toggleIssueSelection(issue);
        };

        const syncIssueStatusLocally = (issueId, newStatus) => {
            const idx = issues.value.findIndex(i => i.id === issueId);
            if (idx > -1) {
                const updatedIssue = { ...issues.value[idx], status: newStatus };
                issues.value.splice(idx, 1, updatedIssue);
                if (selectedIssue.value && selectedIssue.value.id === issueId) {
                    selectedIssue.value = updatedIssue;
                }
                return updatedIssue;
            }

            if (selectedIssue.value && selectedIssue.value.id === issueId) {
                selectedIssue.value = { ...selectedIssue.value, status: newStatus };
                return selectedIssue.value;
            }

            return null;
        };

        const confirmIssue = async () => {
            const selectedIds = Array.from(selectedIssueIds.value);
            if (selectedIds.length === 0) {
                if (!selectedIssue.value) {
                    ElMessage.warning('请先选择一个问题单。');
                    return;
                }
                // 单条确认（向后兼容）
                try {
                    const urlParams = new URLSearchParams(window.location.search);
                    const projectId = urlParams.get('project_id');
                    const updatedIssue = { ...selectedIssue.value, status: 'confirmed' };
                    const response = await axios.put(
                        `/project/issues/${selectedIssue.value.id}?path=${encodeURIComponent(projectPath.value)}&project_id=${projectId}`,
                        updatedIssue
                    );

                    if (response.data.status === 'success') {
                        syncIssueStatusLocally(selectedIssue.value.id, 'confirmed');
                    } else {
                        ElMessage.error('确认失败：' + response.data.message);
                    }
                } catch (error) {
                    console.error('Error confirming issue:', error);
                    ElMessage.error('确认失败：' + (error.response?.data?.message || error.message));
                }
                return;
            }

            // 批量确认
            try {
                const urlParams = new URLSearchParams(window.location.search);
                const projectId = urlParams.get('project_id');
                const response = await axios.post(
                    `/project/issues/batch-update?path=${encodeURIComponent(projectPath.value)}&project_id=${projectId}`,
                    { issue_ids: selectedIds, status: 'confirmed' }
                );

                if (response.data.status === 'success') {
                    selectedIds.forEach(id => syncIssueStatusLocally(id, 'confirmed'));
                    selectedIssueIds.value = new Set();
                    ElMessage.success(`已确认 ${response.data.updated_count} 条问题单`);
                } else {
                    ElMessage.error('批量确认失败：' + response.data.message);
                }
            } catch (error) {
                console.error('Error batch confirming issues:', error);
                ElMessage.error('批量确认失败：' + (error.response?.data?.message || error.message));
            }
        };

        // 将选中的问题单标记为误报
        const markFalsePositive = async () => {
            const selectedIds = Array.from(selectedIssueIds.value);
            if (selectedIds.length === 0) {
                if (!selectedIssue.value) {
                    ElMessage.warning('请先选择一个问题单。');
                    return;
                }
                // 单条标记（向后兼容）
                try {
                    const urlParams = new URLSearchParams(window.location.search);
                    const projectId = urlParams.get('project_id');
                    const updatedIssue = { ...selectedIssue.value, status: 'false_positive' };
                    const response = await axios.put(
                        `/project/issues/${selectedIssue.value.id}?path=${encodeURIComponent(projectPath.value)}&project_id=${projectId}`,
                        updatedIssue
                    );

                    if (response.data.status === 'success') {
                        syncIssueStatusLocally(selectedIssue.value.id, 'false_positive');
                    } else {
                        ElMessage.error('标记失败：' + response.data.message);
                    }
                } catch (error) {
                    console.error('Error marking false positive:', error);
                    ElMessage.error('标记失败：' + (error.response?.data?.message || error.message));
                }
                return;
            }

            // 批量标记
            try {
                const urlParams = new URLSearchParams(window.location.search);
                const projectId = urlParams.get('project_id');
                const response = await axios.post(
                    `/project/issues/batch-update?path=${encodeURIComponent(projectPath.value)}&project_id=${projectId}`,
                    { issue_ids: selectedIds, status: 'false_positive' }
                );

                if (response.data.status === 'success') {
                    selectedIds.forEach(id => syncIssueStatusLocally(id, 'false_positive'));
                    selectedIssueIds.value = new Set();
                    ElMessage.success(`已标记 ${response.data.updated_count} 条问题单为误报`);
                } else {
                    ElMessage.error('批量标记失败：' + response.data.message);
                }
            } catch (error) {
                console.error('Error batch marking false positive:', error);
                ElMessage.error('批量标记失败：' + (error.response?.data?.message || error.message));
            }
        };

        // 循环切换问题单状态
        const cycleIssueStatus = async (issue) => {
            let newStatus;
            
            // 状态循环：未确认 -> 已确认 -> 误报 -> 未确认
            switch (issue.status) {
                case 'unconfirmed':
                case undefined:
                case null:
                    newStatus = 'confirmed';
                    break;
                case 'confirmed':
                    newStatus = 'false_positive';
                    break;
                case 'false_positive':
                    newStatus = 'unconfirmed';
                    break;
                default:
                    newStatus = 'confirmed';
            }

            try {
                const urlParams = new URLSearchParams(window.location.search);
                const projectId = urlParams.get('project_id');
                const updatedIssue = { ...issue, status: newStatus };
                const response = await axios.put(
                    `/project/issues/${issue.id}?path=${encodeURIComponent(projectPath.value)}&project_id=${projectId}`,
                    updatedIssue
                );

                if (response.data.status === 'success') {
                    const syncedIssue = syncIssueStatusLocally(issue.id, newStatus);
                    if (syncedIssue) {
                        issue.status = syncedIssue.status;
                    } else {
                        issue.status = newStatus;
                    }
                } else {
                    ElMessage.error('状态更新失败：' + response.data.message);
                }
            } catch (error) {
                console.error('Error updating issue status:', error);
                ElMessage.error('状态更新失败：' + (error.response?.data?.message || error.message));
            }
        };

        // 删除选中的问题单 可多选批量删除
        const deleteSelectedIssue = async () => {
            if (!selectedIssue.value && (!selectedIssueIds.value || selectedIssueIds.value.size === 0)) {
                ElMessage.warning('请先选择一个问题单。');
                return;
            }

            try {
                const urlParams = new URLSearchParams(window.location.search);
                const projectId = urlParams.get('project_id');
                let response;
                // 判断是之前逻辑selectedIssue 还是新的逻辑selectedIssueIds
                if (selectedIssueIds.value) {
                    response = await axios.delete(
                        `/project/issues/all?path=${encodeURIComponent(projectPath.value)}&project_id=${projectId}`, {
                            data: {ids: Array.from(selectedIssueIds.value)}
                    });
                } else {
                    response = await axios.delete(
                        `/project/issues/${selectedIssue.value.id}?path=${encodeURIComponent(projectPath.value)}&project_id=${projectId}`
                    );
                }
                if (response.data.status === 'success') {
                    // 刷新页面数据
                    // const deletedIds = new Set();
                    //
                    // if (selectedIssueIds.value && selectedIssueIds.value.size > 0) {
                    //     selectedIssueIds.value.forEach(id => deletedIds.add(String(id)));
                    // }
                    //
                    // if (selectedIssue.value && selectedIssue.value.id) {
                    //     deletedIds.add(String(selectedIssue.value.id));
                    // }
                    //
                    // const deletedCount = deletedIds.size
                    // issues.value = issues.value.filter(item => !deletedIds.has(String(item.id)));
                    // issueTotal.value = Math.max(0, issueTotal.value - deletedCount)

                    await fetchIssues()

                    selectedIssue.value = null;
                    selectedIssueIds.value = new Set();
                } else {
                    ElMessage.error('删除失败：' + response.data.message);
                }
            } catch (error) {
                console.error('Error deleting issue:', error);
                ElMessage.error('删除失败：' + (error.response?.data?.message || error.message));
            }
        };

        const ignoreIssue = async () => {
            if (!selectedIssue.value) {
                ElMessage.warning('请先选择一个问题单。');
                return;
            }

            try {
                const urlParams = new URLSearchParams(window.location.search);
                const projectId = urlParams.get('project_id');
                const response = await axios.delete(
                    `/project/issues/${selectedIssue.value.id}?path=${encodeURIComponent(projectPath.value)}&project_id=${projectId}`
                );

                if (response.data.status === 'success') {
                    const index = issues.value.indexOf(selectedIssue.value);
                    if (index > -1) {
                        issues.value.splice(index, 1);
                    }
                    selectedIssue.value = null;
                    selectedIssueIds.value = new Set();
                    ElMessage.info('问题单已忽略。');
                } else {
                    ElMessage.error('删除失败：' + response.data.message);
                }
            } catch (error) {
                console.error('Error deleting issue:', error);
                ElMessage.error('删除失败：' + (error.response?.data?.message || error.message));
            }
        };

        // 问题单严重等级文本映射
        const issueLevelText = (level) => {
            if (!level) return '';
            switch (level.toLowerCase()) {
                case 'high': return '重大';
                case 'medium': return '严重';
                case 'low': return '一般';
                default: return level;
            }
        };

        // 刷新问题单排序
        const refreshIssuesSorting = () => {
            const levelOrder = { 'high': 0, 'medium': 1, 'low': 2 };
            issues.value.sort((a, b) => {
                const levelA = levelOrder[a.level] !== undefined ? levelOrder[a.level] : 3;
                const levelB = levelOrder[b.level] !== undefined ? levelOrder[b.level] : 3;
                return levelA - levelB;
            });
        };

        /***********************
         * 自动对齐和审查切换功能
         ***********************/
        const openAlignmentDirectionDialog = (mode) => {
            alignmentDirectionMode.value = mode;
            showAlignmentDirectionDialog.value = true;
            alignExpandCallGraph.value = false;
            alignCallGraphDepth.value = 1;
        };

        const toggleAutoAlignment = async () => {

            if (isAutoAligning.value) {
                if (!AlignTaskId.value) return;

                try {
                    await axios.post(`/api/stop-task/${AlignTaskId.value}`)
                    clearInterval(pollingTimer.value)
                    pollingTimer.value = null
                    isAutoAligning.value = false;
                    stopProgress();
                    await clearTaskState()
                    ElMessage.info('已停止自动对齐');
                } catch (err) {
                    ElMessage.warning(`停止失败: ${err.message}`);
                }
            } else {
                openAlignmentDirectionDialog('auto');
            }
        };

        const toggleAutoReview = async (reviewType) => {
            if (isAutoReviewing.value) {
                // 停止审查
                await axios.post(`/api/stop-task/${ReviewTaskId.value}`)
                clearInterval(pollingTimerReview.value)
                pollingTimerReview.value = null
                isAutoReviewing.value = false;
                reviewProgress.value = { current: 0, total: 0 };
                // 停止进度显示
                stopProgress();
                await clearReviewTaskState()
                ElMessage.info('已停止自动审查');
            } else {

                showReview.value = false;
                // 开始审查
                await startAutoReview(reviewType);
            }
        };

        // 需求反生成
        const RequirementReverse = async () => {
            if (isReverseRequirement.value) {
                // 停止审查
                isReverseRequirement.value = false;
                await axios.post(`/api/stop-task/${ReverseTaskId.value}`)
                clearInterval(pollingTimerReverse.value)
                pollingTimerReverse.value = null
                isReverseRequirement.value = false;
                reverseProgress.value = { current: 0, total: 0 };
                // 停止进度显示
                stopProgress();
                await clearReverseTaskState()
                ElMessage.info('停止');
            } else {

                showReverseDialog.value = false;
                // 开始生成
                await startReverseRequirement();
                ElMessage.info('开始');
            }
        };

        // 开始需求反生成
        const startReverseRequirement = async () => {
            try {
                const projectId = getProjectId()
                // 调用后端进行生成
                const Response = await axios.post('/api/reverse_requirements', {
                    project_id: projectId,
                    selected_reverse: selectedReverse.value
                });
                if (Response.data.status === 'success'){
                    let stats = Response.data.stats
                    isReverseRequirement.value = true;
                    ReverseTaskId.value = Response.data.task_id;
                    ReverseCurrentTotal.value = stats.total
                    startProgress('需求反生成', stats.total, stats.generated);
                    reverseProgress.value.total = stats.total;
                    reverseProgress.value.current = stats.generated;

                    // 开始轮询进度
                    pollingTimerReverse.value = setInterval(getReverseProgress, 2000);
                } else {
                    ElMessage.warning(`任务启动失败: ${Response.data.message}`);
                }

            } catch (err) {

                console.log(err.message)
                ElMessage.warning(`错误: ${err.message}`)
            }
        }

        // 查询进度
        const getReverseProgress = async () => {
            if (!ReverseTaskId.value) {
                clearInterval(pollingTimerReverse.value)
                pollingTimerReverse.value = null
                isReverseRequirement.value = false;
                reverseProgress.value = { current: 0, total: 0 };
                stopProgress();
                await clearReverseTaskState()
                return
            }

            pollCountReverse.value++
            if (pollCountReverse.value >= MAX_POLL_COUNT) {
                ElMessage.info('轮询次数已达上限，已停止轮询');
                clearInterval(pollingTimerReverse.value)
                pollingTimerReverse.value = null
                isReverseRequirement.value = false;
                reverseProgress.value = { current: 0, total: 0 };
                stopProgress();
                await clearReverseTaskState()
                return
            }
            try {
                const response = await axios.get(`/get-progress/${ReverseTaskId.value}`);

                if (response.data.code === 0) {
                    const current = response.data.meta?.current || 0
                    updateProgress(current, response.data.meta?.name || 'Unknown');

                    reverseProgress.value.current = current

                    if (response.data.state === 'SUCCESS'){
                        clearInterval(pollingTimerReverse.value)
                        pollingTimerReverse.value = null
                        isReverseRequirement.value = false;
                        reverseProgress.value = { current: 0, total: 0 };
                        stopProgress();
                        await clearReverseTaskState()
                        ElMessageBox.alert('需求反生成完毕!', '提示', {
                        confirmButtonText: '知道了',
                        type: 'success'
                        });
                    }

                    if (response.data.state === 'FAILURE'){
                        clearInterval(pollingTimerReverse.value)
                        pollingTimerReverse.value = null
                        isReverseRequirement.value = false;
                        reverseProgress.value = { current: 0, total: 0 };
                        stopProgress();
                        await clearReverseTaskState()
                        ElMessageBox.alert('需求反生成失败!', '提示', {
                        confirmButtonText: '知道了',
                        type: 'error'
                        });
                    }
                }
            } catch (error) {

                clearInterval(pollingTimerReverse.value)
                pollingTimerReverse.value = null
                isReverseRequirement.value = false;
                reverseProgress.value = { current: 0, total: 0 };
                stopProgress();
                await clearReverseTaskState()
                ElMessageBox.alert('网络发生波动，请重新发起任务!', '提示', {
                        confirmButtonText: '知道了',
                        type: 'error'
                });

//                console.log(errorCount.value)
//                console.log(errorMax)
//                errorCount.value++
            } finally {
//                pollCountReview.value++
            }
        }

        const clearReverseTaskState = async () => {
            // 调用后端清理
            const projectId = getProjectId()
            try {
                await axios.post('/api/task-snapshot/clear', {project_id: projectId, category: 'reverse'});
            } catch (e) {
                // 静默失败
            }
        }

        const restoreReverseTaskState = async () => {
            const projectId = getProjectId()
            if (!projectId) return;

            try {

                // 从后端读快照，代替localStorage
                const resp = await axios.get(`/api/task-snapshot/${projectId}/reverse`);
                const snap = resp.data?.data;

                // 没有进行中的任务
                if (!snap || !snap.isRunning) return;

                // 恢复变量
                ReverseTaskId.value = snap.taskId ?? ''
                ReverseCurrentTotal.value = snap.currentTotal ?? 0

                if (!ReverseTaskId.value) return;

                // 1. 先查当前任务在 Celery 里的真实状态
                const statusResp = await axios.get(`/get-progress/${ReverseTaskId.value}`);
                const data = statusResp.data?.data || {};
                const celeryState = data.state ?? 'PENDING';

                // 2. 根据状态决定怎么恢复
                if (celeryState === 'PENDING' || celeryState === 'PROGRESS') {
                    // 任务还在跑，直接恢复进度条 + 轮询
                    startProgress(snap.title || '任务处理中', ReverseCurrentTotal.value)
                    updateProgress(data.current || 0, data.name || '')
                    reverseProgress.value.current = data.current || 0
                    reverseProgress.value.total = ReverseCurrentTotal.value
                    isReverseRequirement.value = true;

                    if (!pollingTimerReverse.value) {
                        pollingTimerReverse.value = setInterval(getReverseProgress, 2000)
                    }
                    return
                }

                if (celeryState === 'SUCCESS') {
                    // 没有下一个，全部完成
                    await clearReverseTaskState()
                    return
                }

                // FAILURE / REVOKED / 未知状态
                await clearReverseTaskState()
                ElMessageBox.alert('上次任务以失败或取消!', '提示', {
                confirmButtonText: '知道了',
                type: 'error'
                });
            } catch (err) {
                // 后端报错了 (可能是 task_id 已被 Celery 清理)
                await clearReverseTaskState()
            }
        }

        const forceResetReverseState = () => {
            if (pollingTimerReverse.value) {
                clearInterval(pollingTimerReverse.value)
                pollingTimerReverse.value = null
            }
            ReverseTaskId.value = ''
            ReverseCurrentTotal.value = 0
            isReverseRequirement.value = false
            stopProgress()
        }


        /***********************
         * 重新对齐和重新审查功能
         ***********************/
        const doRestartAlignment = async (direction) => {
            if (alignmentDirectionMode.value === 'auto') {
                await fetchAlignments();
                await startAutoAlignmentWithDirection(direction);
            } else if (alignmentDirectionMode.value === 'restart') {
                try {
                    const urlParams = new URLSearchParams(window.location.search);
                    const projectId = urlParams.get('project_id');
                    const response = await axios.post('/api/clear-code-ranges', {
                        projectPath: projectPath.value,
                        project_id: projectId
                    });

                    if (response.data.status === 'success') {
                        removeAllHighlights();
                        await fetchAlignments();
                        await startAutoAlignmentWithDirection(direction);
                    } else {
                        throw new Error(response.data.message || '清除代码范围失败');
                    }
                } catch (error) {
                    console.error('重新对齐失败:', error);
                    ElMessage.error(`重新对齐失败: ${error.message}`);
                }
            }


        };

        const restartAlignment = async () => {
            if (isAutoAligning.value) {
                ElMessage.warning('当前正在自动对齐，请先停止');
                return;
            }
            openAlignmentDirectionDialog('restart');
        };

        const restartReview = async (reviewType) => {
            try {
                const result = await ElMessageBox.confirm(
                    '这将清除已有的审查结果，然后重新开始自动审查。确认继续？',
                    '重新审查',
                    {
                        confirmButtonText: '确认',
                        cancelButtonText: '取消',
                        type: 'warning'
                    }
                );

                if (result === 'confirm') {
                    const urlParams = new URLSearchParams(window.location.search);
                    const projectId = urlParams.get('project_id');
                    // 调用后端清除审查结果
                    const response = await axios.post('/api/clear-review-results', {
                        projectPath: projectPath.value,
                        project_id: projectId,
                        reviewType: reviewType || ''
                    });
                    
                    if (response.data.status === 'success') {
                        // 清空前端审查相关状态
                        issues.value = [];
                        selectedIssue.value = null;
                        selectedIssueIds.value = new Set();
                        
                        // 重新获取对齐数据（更新审查状态）
                        // await fetchAllAlignments(); // 移除 fetchAllAlignments 调用
                        await fetchAlignments();
                                                
                        // 开始自动审查
                        await startAutoReview(reviewType);
                    } else {
                        throw new Error(response.data.message || '清除审查结果失败');
                    }
                }
            } catch (error) {
                if (error !== 'cancel') {
                    console.error('重新审查失败:', error);
                    ElMessage.error(`重新审查失败: ${error.message}`);
                }
            }finally {
                await refreshAlignmentReq2code();
            }
        };

        /***********************
         * 对齐结果与右键菜单管理
         ***********************/
        const contextMenu = ref({
            visible: false,
            top: 0,
            left: 0,
            selectedAlignment: null,
            selectedBlock: null,
            selectedBlockType: null,
        });

        const showContextMenu = (event, alignment, block = null, blockType = null) => {
            // 触发左键选中逻辑
            handleAlignmentItemClick(alignment);

            contextMenu.value.visible = true;
            contextMenu.value.selectedAlignment = alignment;
            contextMenu.value.selectedBlock = block;
            contextMenu.value.selectedBlockType = blockType;

            // 先设置菜单可见，以便获取菜单尺寸
            nextTick(() => {
                const menuElement = document.querySelector('.context-menu');
                if (!menuElement) return;

                const menuRect = menuElement.getBoundingClientRect();
                const viewportWidth = window.innerWidth;
                const viewportHeight = window.innerHeight;
                
                let left = event.clientX;
                let top = event.clientY;

                // 检查右边界，如果菜单会超出右边界，则显示在鼠标左侧
                if (left + menuRect.width > viewportWidth) {
                    left = event.clientX - menuRect.width;
                }

                // 检查下边界，如果菜单会超出下边界，则显示在鼠标上方
                if (top + menuRect.height > viewportHeight) {
                    top = event.clientY - menuRect.height;
                }

                // 确保菜单不会超出左边界和上边界
                left = Math.max(0, left);
                top = Math.max(0, top);

                contextMenu.value.left = left;
                contextMenu.value.top = top;
            });

            // 添加一个全局点击事件监听器来隐藏菜单
            document.addEventListener('click', hideContextMenu);
        };

        const showBlockContextMenu = (event, block, blockType) => {
            contextMenu.value.visible = true;
            contextMenu.value.selectedAlignment = null;
            contextMenu.value.selectedBlock = block;
            contextMenu.value.selectedBlockType = blockType;

            nextTick(() => {
                const menuElement = document.querySelector('.context-menu');
                if (!menuElement) return;

                const menuRect = menuElement.getBoundingClientRect();
                const viewportWidth = window.innerWidth;
                const viewportHeight = window.innerHeight;

                let left = event.clientX;
                let top = event.clientY;

                if (left + menuRect.width > viewportWidth) {
                    left = event.clientX - menuRect.width;
                }
                if (top + menuRect.height > viewportHeight) {
                    top = event.clientY - menuRect.height;
                }

                contextMenu.value.left = Math.max(0, left);
                contextMenu.value.top = Math.max(0, top);
            });

            document.addEventListener('click', hideContextMenu);
        };

        const hideContextMenu = () => {
            contextMenu.value.visible = false;
            //contextMenu.value.selectedAlignment = null;
            //contextMenu.value.selectedBlock = null;
            //contextMenu.value.selectedBlockType = null;
            // 移除监听器，避免内存泄漏
            document.removeEventListener('click', hideContextMenu);
        };

        const getAlignmentDirectionByType = (alignment) => {
            return alignment?.align_type === 'code2req' ? 'code-to-doc' : 'doc-to-code';
        };

        const refreshAlignmentAndBlockViews = async (blockTypeForMenu = null) => {
            await fetchAllAlignments();
            await fetchAlignments();
            await fetchAlignmentSidebarPage();
            await fetchSidebarBlocksPage(false);

            if (blockTypeForMenu === 'doc') {
                await loadAndRenderDocBlocks(true);
            } else if (blockTypeForMenu === 'code') {
                await loadAndRenderCodeBlocks(true);
            }
        };

        const requestClearAlignmentTarget = async (alignmentId) => {
            const urlParams = new URLSearchParams(window.location.search);
            const projectId = urlParams.get('project_id');
            const response = await axios.post('/api/clear-alignment-target', {
                projectPath: projectPath.value,
                alignmentId,
                project_id: projectId
            });
            if (response.data?.status !== 'success') {
                throw new Error(response.data?.message || '清空手动对齐失败');
            }
            return response.data.data || null;
        };

        const clearAlignmentTargetFromContextMenu = async () => {
            const alignment = contextMenu.value.selectedAlignment;
            if (!alignment) return;

            const targetLabel = alignment.align_type === 'code2req' ? '需求块' : '代码块';
            try {
                await ElMessageBox.confirm(
                    `确定要删除 "${alignment.name}" 中的${targetLabel}吗？删除后会保留源块，并清空该条对齐关系的审查结果。`,
                    '删除对齐结果',
                    {
                        confirmButtonText: '确定',
                        cancelButtonText: '取消',
                        type: 'warning'
                    }
                );
                await requestClearAlignmentTarget(alignment.id);
                hideContextMenu();
                await refreshAlignmentAndBlockViews(alignment.align_type === 'code2req' ? 'doc' : 'code');
                ElMessage.success('已删除对齐结果结果');
            } catch (error) {
                if (error === 'cancel' || error === 'close') return;
                ElMessage.error(`删除对齐结果失败: ${error.message}`);
            }
        };

//        const restartSelectedAlignmentFromContextMenu = async () => {
//            const alignment = contextMenu.value.selectedAlignment;
//            if (!alignment) return;
//            try {
//                await ElMessageBox.confirm(
//                    `确定要重新对齐 "${alignment.name}" 吗？这会先清空目标侧块与审查结果，再按当前方向重新对齐。`,
//                    '重新对齐',
//                    {
//                        confirmButtonText: '确定',
//                        cancelButtonText: '取消',
//                        type: 'warning'
//                    }
//                );
//                const clearedAlignmentData = await requestClearAlignmentTarget(alignment.id);
//                hideContextMenu();
//                await performSingleAlignment(
//                    {
//                        ...alignment,
//                        ...(clearedAlignmentData || {}),
//                        isReviewed: false,
//                        reviewThoughts: ''
//                    },
//                    getAlignmentDirectionByType(alignment),
//                    ''
//                );
//            } catch (error) {
//                if (error === 'cancel' || error === 'close') return;
//                ElMessage.error(`重新对齐失败: ${error.message}`);
//            }
//        };


        const renameAlignment = async () => {
            if (!contextMenu.value.selectedAlignment) return;
            const alignment = alignmentResults.value.find(a => a.id === contextMenu.value.selectedAlignment.id);
            if (!alignment) return;

            const oldName = alignment.name;
            const newName = prompt('请输入新的名称：', oldName);

            if (newName && newName.trim() !== '' && newName.trim() !== oldName) {
                alignment.name = newName.trim();
                try {
                    const urlParams = new URLSearchParams(window.location.search);
                    const projectId = urlParams.get('project_id');
                    await axios.post(
                        `/project/alignments?path=${encodeURIComponent(projectPath.value)}&file=${encodeURIComponent(selectedDocFile.value)}&kind=doc&project_id=${projectId}`,
                        alignment
                    );
                    await fetchAllAlignments();
//                    await fetchAlignments();
                    await fetchAlignmentSidebarPage();
                } catch (err) {
                    // 如果后端更新失败，则恢复前端的名称
                    alignment.name = oldName;
                    console.error("Error renaming alignment:", err);
                    ElMessage.error(`重命名失败: ${err.message}`);
                }
            }
        };

        const deleteAlignmentAndJumpNext = () => {
            if (!selectedReviewAlignment.value) return;
            const alignmentToDelete = selectedReviewAlignment.value;

            ElMessageBox.confirm(`确定要取消对齐关系 "${alignmentToDelete.name}" 吗？`, '取消对齐', {
                confirmButtonText: '确定',
                cancelButtonText: '取消',
                type: 'warning'
            }).then(async () => {
                try {
                    const urlParams = new URLSearchParams(window.location.search);
                    const projectId = urlParams.get('project_id');
                    await axios.delete(`/project/alignment?path=${encodeURIComponent(projectPath.value)}&id=${alignmentToDelete.id}&project_id=${projectId}`);
//                    showReviewDialog.value = false;
                    // 跳转到下一个
                    await navigateReviewDetail(1);
                    await fetchAlignmentSidebarPage();
                } catch (err) {
                    console.error("Error deleting alignment:", err);
                    ElMessage.error(`删除失败: ${err.message}`);
                }
            }).catch(() => { });
        }

        const deleteBlockAndJumpNext = () => {
            const block = contextMenu.value.selectedBlock;
            const blockTypeForMenu = contextMenu.value.selectedBlockType;
            if (!block || !blockTypeForMenu) return;


                ElMessageBox.confirm('确定删除当前代码块吗？', '删除块',
                    {
                        confirmButtonText: '删除',
                        cancelButtonText: '取消',
                        type: 'warning',
                        confirmButtonClass: 'el-button--danger'
                    }
                ).then(async () => {
                    try {
                        const urlParams = new URLSearchParams(window.location.search);
                        const projectId = urlParams.get('project_id');
                        const response = await axios.post('/api/delete-block', {
                            projectPath: projectPath.value,
                            blockType: blockTypeForMenu,
                            blockData: block,
                            project_id: projectId
                        });
                        if (response.data.status === 'success') {
                            hideContextMenu();
                            await navigateReviewBlock(1)
                            await refreshAlignmentAndBlockViews(blockTypeForMenu);
                            ElMessage.success(response.data.message || '删除成功');
                        } else {
                            ElMessage.warning(response.data.message || '删除失败');
                        }
                    } catch (err) {
                        console.error("Error deleting alignment:", err);
                        ElMessage.error(`删除失败: ${err.message}`);
                    }
                }).catch(() => { });
        };

        const deleteAlignment = () => {
            if (!contextMenu.value.selectedAlignment) return;
            const alignmentToDelete = contextMenu.value.selectedAlignment;

            ElMessageBox.confirm(`确定要取消对齐关系 "${alignmentToDelete.name}" 吗？`, '取消对齐', {
                confirmButtonText: '确定',
                cancelButtonText: '取消',
                type: 'warning'
            }).then(async () => {
                try {
                    const urlParams = new URLSearchParams(window.location.search);
                    const projectId = urlParams.get('project_id');
                    await axios.delete(`/project/alignment?path=${encodeURIComponent(projectPath.value)}&id=${alignmentToDelete.id}&project_id=${projectId}`);
                    const index = alignmentResults.value.findIndex(a => a.id === alignmentToDelete.id);
                    if (index > -1) {
                        // 移除对应的高亮
                        alignmentResults.value.splice(index, 1);
                        // 更新所有对齐数据以保持统计信息同步
                        // await fetchAllAlignments(); // 移除 fetchAllAlignments 调用，使用 fetchAlignments 代替
                        await fetchAlignments();
                        
                        // 刷新筛选状态下的对齐列表
                        refreshFilteredAlignments();
                        await fetchAlignmentSidebarPage();
                        
                        ElMessage.info('对齐关系已取消。');
                    }
                } catch (err) {
                    console.error("Error deleting alignment:", err);
                    ElMessage.error(`删除失败: ${err.message}`);
                }
            }).catch(() => { });
        };
        
        
        //==========调整提示词的功能=============
        
         // 执行操作（使用 currentPrompt）
        async function SetPrompt() {
          // 1. 先弹出提示词设置对话框
          showPromptDialog.value = true
          // 2. 加载默认提示词
          await loadDefaultPrompt()
        }
        
        // 可选：在组件挂载时自动恢复
        onMounted(() => {
          // 问题单分页
          fetchIssues()

          // 如果需要默认页是“对齐”，可以设置
          innerActiveA.value = 'req-code-align'
          innerActiveB.value = 'req-code-align-kbs'
          loadDefaultPrompt()

          forceResetState()
          forceResetReviewState()
          forceResetReverseState()

          // 恢复当前项目的任务
          restoreTaskState()
          restoreReviewTaskState()
          restoreReverseTaskState()
        })

        onBeforeUnmount(() => {
            splitResizeObserver?.disconnect();
            sidebarAlignmentEpoch++;sidebarBlocksEpoch++;
            for(const [selector,contextHandler] of [['.content-text-doc',handleHighlightBlockRightClick],['.content-text-code',handleCodeHighlightBlockRightClick]]) {
                const pane=document.querySelector(selector);
                pane?.removeEventListener('click',handleHighlightBlockClick);
                pane?.removeEventListener('contextmenu',contextHandler);
                pane?.removeEventListener('keydown',handleSourceKeydown);
            }
            resetDocSearch();resetCodeSearch();searchHighlightStyle?.remove();clearTimeout(alignmentSearchTimer);
            disposeHighlights();
            for(const type of ['doc','code']){sourceLoadEpoch[type]++;sourceLoadAbort[type]?.abort();}
         // 页面关闭时清理轮询
         if (pollingTimer.value){
             clearInterval(pollingTimer.value)
             pollingTimer.value = null
             clearInterval(pollingTimerReview.value)
             pollingTimerReview.value = null
             clearInterval(pollingTimerReverse.value)
             pollingTimerReverse.value = null
         }
         uploadTasks.value.forEach(t => t.timer && clearInterval(t.timer))
         clearInterval(alignmentTaskState.pollTimer)
        })

        // 从后端加载
        const loadDefaultPrompt = async () => {
          const normalizePrompt = (value) => (typeof value === 'string' ? value : '')
          try {
            const res = await axios.get('/get_prompts')
            //console.log(res)
            const data = await res.data
            const req2Code = normalizePrompt(data.Req2CodeAlign)
            const code2Req = normalizePrompt(data.Code2ReqAlign)
            const review = normalizePrompt(data.review)
            const reviewCode = normalizePrompt(data.reviewCode)
            const req2CodeKbs = normalizePrompt(data.Req2CodeAlignKbs)
            const code2ReqKbs = normalizePrompt(data.Code2ReqAlignKbs)
            const reviewKbs = normalizePrompt(data.reviewKbs)
            const reviewCodeKbs = normalizePrompt(data.reviewCodeKbs)

            if (req2Code) defaultReq2CodeAlignPrompt.value = req2Code
            if (code2Req) defaultCode2ReqAlignPrompt.value = code2Req
            if (review) defaultReviewPrompt.value = review
            if (reviewCode) defaultCodeReviewPrompt.value = reviewCode
            if (req2CodeKbs) defaultReq2CodeAlignPromptKbs.value = req2CodeKbs
            if (code2ReqKbs) defaultCode2ReqAlignPromptKbs.value = code2ReqKbs
            if (reviewKbs) defaultReviewPromptKbs.value = reviewKbs
            if (reviewCodeKbs) defaultCodeReviewPromptKbs.value = reviewCodeKbs

            currentReq2CodeAlignPrompt.value = req2Code || defaultReq2CodeAlignPrompt.value
            currentCode2ReqAlignPrompt.value = code2Req || defaultCode2ReqAlignPrompt.value
            currentReviewPrompt.value = review || defaultReviewPrompt.value
            currentCodeReviewPrompt.value = reviewCode || defaultReviewPrompt.value
            currentReq2CodeAlignPromptKbs.value = req2CodeKbs || defaultReq2CodeAlignPromptKbs.value
            currentCode2ReqAlignPromptKbs.value = code2ReqKbs || defaultCode2ReqAlignPromptKbs.value
            currentReviewPromptKbs.value = reviewKbs || defaultReviewPromptKbs.value
            currentCodeReviewPromptKbs.value = reviewCodeKbs || defaultCodeReviewPromptKbs.value
          } catch (err) {
            console.error('Error loading prompts:', err)
            currentReq2CodeAlignPrompt.value = defaultReq2CodeAlignPrompt.value
            currentCode2ReqAlignPrompt.value = defaultCode2ReqAlignPrompt.value
            currentReviewPrompt.value = defaultReviewPrompt.value
            currentCodeReviewPrompt.value = defaultCodeReviewPrompt.value
            currentReq2CodeAlignPromptKbs.value = defaultReq2CodeAlignPromptKbs.value
            currentCode2ReqAlignPromptKbs.value = defaultCode2ReqAlignPromptKbs.value
            currentReviewPromptKbs.value = defaultReviewPromptKbs.value
            currentCodeReviewPromptKbs.value = defaultCodeReviewPromptKbs.value
          }
        }

        // 恢复默认（调用后端 API）
        const restorePromptDefault = async () => {
          const outerTab = outerActive.value
          let tab = ''
          if (outerTab === 'moduleA') {
            tab = innerActiveA.value
          } else {
            tab = innerActiveB.value
          }
          try {
            const res = await fetch('/restore_default', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ tab })
            })
            const data = await res.json()

            // 根据当前 tab 更新对应输入框
            if (tab === 'req-code-align') {
              currentReq2CodeAlignPrompt.value = data.default_prompt
            } 
            else if (tab === 'code-req-align'){
              currentCode2ReqAlignPrompt.value = data.default_prompt
            }
            else if (tab === 'review') {
              currentReviewPrompt.value = data.default_prompt
            }
            else if (tab === 'review-code') {
              currentCodeReviewPrompt.value = data.default_prompt
            }
            else if (tab === 'req-code-align-kbs'){
              currentReq2CodeAlignPromptKbs.value = data.default_prompt
            }
            else if (tab === 'code-req-align-kbs'){
              currentCode2ReqAlignPromptKbs.value = data.default_prompt
            }
            else if (tab === 'review-kbs'){
              currentReviewPromptKbs.value = data.default_prompt
            }
            else if (tab === 'review-code-kbs'){
              currentCodeReviewPromptKbs.value = data.default_prompt
            }

            ElMessage.success('已恢复默认提示词')
          } catch (err) {
            ElMessage.error('恢复失败')
          }
        }
        
        // 保存
        const savePrompt = async () => {
          const outerTab = outerActive.value
          let tab = ''
          if (outerTab === 'moduleA') {
            tab = innerActiveA.value
          } else {
            tab = innerActiveB.value
          }
          //const content = tab === 'req-code-align' ? currentReq2CodeAlignPrompt.value : currentCode2ReqAlignPrompt : currentReviewPrompt.value
          let content = ''
          if (tab === 'req-code-align') {
              content = currentReq2CodeAlignPrompt.value
            } 
            else if (tab === 'code-req-align'){
              content = currentCode2ReqAlignPrompt.value
            }
            else if (tab === 'review'){
              content = currentReviewPrompt.value
            }
            else if (tab === 'review-code'){
              content = currentCodeReviewPrompt.value
            }
            else if (tab === 'req-code-align-kbs'){
              content = currentReq2CodeAlignPromptKbs.value
            }
            else if (tab === 'code-req-align-kbs'){
              content = currentCode2ReqAlignPromptKbs.value
            }
            else if (tab === 'review-kbs'){
              content = currentReviewPromptKbs.value
            }
            else if (tab === 'review-code-kbs'){
              content = currentCodeReviewPromptKbs.value
            }

          try {
            const res = await fetch('/save_prompt', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ outerTab, tab, content })
            })
            
            
            // 检查响应是否成功
            if (!res.ok) {
              throw new Error(`请求失败! status: ${res.status}`)
            }
            
            const data = await res.json()
              if (data && data.error) {
                throw new Error(data.error)
              }
            ElMessage.success('保存成功')
          } catch (err) {
            console.error('错误详情：', err)
            ElMessage.error('保存失败')
          }
        }
        
        // 打开弹窗
        const openPromptDialog = () => {
          showPromptDialog.value = true
          loadDefaultPrompt()
        }

        // 关闭弹窗
        const closePromptModal = () => {
          showPromptDialog.value = false
        }  
        //=====================================================
        
        
        //==========调整附加的对齐提示词的功能=============
        
        // 复制预设文字
        const copyAndClose = (text) => {
          if (navigator.clipboard && window.isSecureContext) {
            navigator.clipboard.writeText(text)
              .then(() => {
                ElMessage.success('已复制: ' + text)
              })
              .catch(() => {
                // 降级
                const input = document.createElement('input')
                input.value = text
                document.body.appendChild(input)
                input.select()
                document.execCommand('copy')
                document.body.removeChild(input)
                ElMessage.success('已复制: ' + text)
              })
          } else {
            // 降级
            const input = document.createElement('input')
            input.value = text
            document.body.appendChild(input)
            input.select()
            document.execCommand('copy')
            document.body.removeChild(input)
            ElMessage.success('已复制: ' + text)
          }
        }
        
        
        // 执行对齐操作（使用 currentPrompt）
        async function PromptAlignment() {
          // 1. 先弹出提示词设置对话框
          showAlignPromptDialog.value = true
          alignExpandCallGraph.value = false;
          alignCallGraphDepth.value = 1;
          // 2. 加载默认提示词
          //await loadDefaultAlignPrompt()
        }
        
        
        // 备用，可改成从后端加载
         const loadDefaultAlignPrompt = async () => {
          try {
            AddAlignPrompt.value = "现在的对齐结果是错误的"
          } catch (err) {
            console.error('Error loading prompts:', err)
          }
        }

        // 关闭对话框
        function closeAlignPromptModal() {
          showAlignPromptDialog.value = false
        }

        // 执行对齐（在应用后）
        async function executeAlignment() {
          // 1. 获取用户的输入
          const userPrompt= AddAlignPrompt.value;
          // 
          await closeAlignPromptModal()
          // 2. 执行对齐逻辑
          await singleAlignment(userPrompt)
        }
        //=======================
        
        // 单独对齐功能
        const singleAlignment = async (userPrompt) => {
            if (!contextMenu.value.selectedAlignment) return;
            const alignment = contextMenu.value.selectedAlignment;
            ElMessageBox({
                title:'选择对齐方向',
                message: `对齐操作将清除"${alignment.name}" 当前已有的对齐和审查结果。\n\n请选择以哪一方为基准进行对齐：`,
                showCancelButton: true,
                confirmButtonText: '代码 -> 需求',
                cancelButtonText: '需求 -> 代码',
                distinguishCancelAndClose: true,
                type: 'warning',
                closeOnClickModal: true,
                closeOnPressEscape: true
            })
            .then(async ()=>{
                await performSingleAlignment(alignment, 'code-to-doc', userPrompt);
            })
            .catch(async (action) =>{
                if(action === 'cancel'){
                    await performSingleAlignment(alignment, 'doc-to-code', userPrompt);
                }
            });
        };

        // 对齐任务状态（异步改造新增），两个方向各自独立
        const alignmentTaskState = reactive({
          'doc-to-code': { isRunning: false },
          'code-to-doc': { isRunning: false },
          'review': { isRunning: false },
          pollTimer: null,
        })
        const runningAlignments = reactive(new Set())      // 执行中 → 转圈（必须用 reactive 包 Set，ref 感知不到 add/delete）
        const consumedFailedTasks = reactive(new Set())    // 已消费（不再计入）的失败任务 taskId，防止重复计数
        const prevTasks = {                                // 上一轮轮询各方向的任务列表，用于发现"刚结束"的任务
          'doc-to-code': [],
          'code-to-doc': [],
          'review': [],
        }
        // 本轮轮询的汇总计数，全部结束时统一弹窗
        const roundResults = reactive({ succeededCount: 0, failedCount: 0 })


        // 执行单独对齐
        const performSingleAlignment = async (alignment, direction, userPrompt) => {
            try {
                
                const ready = await ensureDecompositionReady();
                const urlParams = new URLSearchParams(window.location.search);
                const projectId = urlParams.get('project_id');
                if (!ready) return;

                if (alignment.isReviewed) {
                    await axios.post('/api/clear-alignment-review', {
                        projectPath: projectPath.value,
                        alignmentId: alignment.id,
                        project_id: projectId
                    });
                }

                const updatedAlignment = {
                    ...alignment,
                    isReviewed: false,
                    reviewThoughts: ''
                };
                let alignResponse
                // 需求-代码方向
                if (direction === 'doc-to-code') {
                    //console.log("用户输入的提示词是：", userPrompt)
                    //return;
                    // 0. 代码摘要，先存入数据库
                    ElMessage.warning('正在进行代码摘要...');
                    const urlParams = new URLSearchParams(window.location.search);
                    const projectId = urlParams.get('project_id');
                    const abstractResponse = await axios.get('/api/get-code-abstract', {
                        params: { projectPath: projectPath.value, project_id: projectId }
                    });
                    const codeFileAbstract = abstractResponse.data.status === 'success' ? abstractResponse.data.data : {};
                    
                    // 1. 调用后端对齐接口
                    alignResponse = await axios.post('/api/align-requirement-to-project-addprompt', {
                        docRanges: updatedAlignment.docRanges || [],
                        codeRanges: updatedAlignment.codeRanges || [],
                        align_id: updatedAlignment.id,
                        new_alignment: updatedAlignment,
                        codeFileAbstract: codeFileAbstract,
                        projectPath: projectPath.value,
                        userInputPrompt: userPrompt,  //增加用户的输入作为提示词
                        project_id: projectId,
                        expand_call_graph: alignExpandCallGraph.value,
                        call_graph_depth: alignCallGraphDepth.value
                    });

                }
                // 代码-需求方向
                else {
                    //console.log("用户输入的提示词是：", userPrompt)
                    alignResponse = await axios.post('/api/align-code-to-requirement-addprompt', {
                        codeRanges: updatedAlignment.codeRanges || [],
                        align_id: updatedAlignment.id,
                        new_alignment: updatedAlignment,
                        projectPath: projectPath.value,
                        userInputPrompt: userPrompt,  //增加用户的输入作为提示词
                        project_id: projectId,
                        docRanges: updatedAlignment.docRanges || [],
                    });

                }

                // 后端异步执行，拿到 task_id 即可，不等结果
                if (alignResponse.data.status !== 'success') {
                  throw new Error(alignResponse.data?.message || '对齐任务提交失败');
                }

                runningAlignments.add(alignment.id)
                alignmentTaskState[direction].isRunning = true
                startTaskPolling(projectId)    // 不传 direction，函数内部同时盯两个方向

            } catch (error) {
                console.error('单独对齐失败:', error);
//                ElMessage.error(`对齐失败: ${error.message}`);
                ElMessageBox.alert(`对齐失败: ${error.message}`, '提示', {
                        confirmButtonText: '知道了',
                        type: 'error'
                    });
            }
        };

        // 轮询对齐任务状态（数组版：一个接口返回该方向所有需要关注的任务）
        // 成功判定：上一轮有、这一轮从列表消失的任务（成功结束后端 is_running=0，查不到了）
        // 失败判定：state === 'FAILURE' 的任务
        const startTaskPolling = (projectId) => {
          clearInterval(alignmentTaskState.pollTimer)

          alignmentTaskState.pollTimer = setInterval(async () => {
            let allStopped = true
            const activeAids = new Set() //本轮两个方向所有再跑项的 aid 汇总

            for (const [direction, category] of [['doc-to-code', 'single_req2code'], ['code-to-doc', 'single_code2req'],
            ['review', 'single_review']]) {
              try {
                const res = await axios.get(`/api/alignment-task-snapshot/${projectId}/${category}`)
                if (res.data.status !== 'success') continue

                // 兼容数组 / 单个对象 / 空
                const raw = res.data.data
                const taskList = Array.isArray(raw) ? raw : (raw ? [raw] : [])
                const activeTasks = taskList.filter(t => t.state !== 'FAILURE')
                const failedTasks = taskList.filter(t => t.state === 'FAILURE')
                const currentIds = new Set(taskList.map(t => t.taskId))

                // 1. 新出现的失败任务 → 计数 + 停止转圈（不弹窗）
                for (const t of failedTasks) {
                  if (!consumedFailedTasks.has(t.taskId)) {
                    consumedFailedTasks.add(t.taskId)
                    const aid = t.alignmentId ?? t.alignment_id
                    if (aid) runningAlignments.delete(aid)
                    roundResults.failedCount++
                  }
                }

                // 2. 上一轮有、这一轮消失的任务 = 刚成功结束 → 计数 + 停止转圈（不弹窗）
                for (const t of (prevTasks[direction] || [])) {
                  if (!currentIds.has(t.taskId) && !consumedFailedTasks.has(t.taskId)) {
                    const aid = t.alignmentId ?? t.alignment_id
                    if (aid) runningAlignments.delete(aid)
                    roundResults.succeededCount++
                  }
                }
                prevTasks[direction] = taskList   // 记录本轮列表，供下轮对比

                if (activeTasks.length === 0) {
                  if (alignmentTaskState[direction].isRunning) {
                    alignmentTaskState[direction].isRunning = false
                    if (direction === 'review') {
                      // 刷新对齐数据
                      await fetchAlignments();
                      await fetchAllAlignments();
                      await fetchIssues();

                      await refreshAlignmentReq2code();
                    } else {
                      await refreshAlignmentAndBlockViews(category)
                    }
                  }
                  continue
                }

                alignmentTaskState[direction].isRunning = true
                allStopped = false

                activeTasks.forEach(t => {
                  const aid = t.alignmentId ?? t.alignment_id
                  if (aid) activeAids.add(aid)
                })

              } catch (e) {
                console.error(`轮询任务状态失败 (${direction}):`, e)
                // 网络抖动不停止轮询
                if (alignmentTaskState[direction].isRunning) allStopped = false
              }
            }

            // 两个方向都处理完后，统一同步一次转圈集合
            for (const aid of [...runningAlignments]) {
              if (!activeAids.has(aid)) runningAlignments.delete(aid)
            }
            activeAids.forEach(aid => runningAlignments.add(aid))

            // 两个方向都确认没有任务了，停掉定时器
            if (allStopped) {
              clearInterval(alignmentTaskState.pollTimer)
              alignmentTaskState.pollTimer = null
              runningAlignments.clear()

              // 本轮全部结束，统一弹一个汇总框
              if (roundResults.failedCount > 0) {
                ElMessageBox.alert(
                  `${roundResults.failedCount} 条任务失败`,
                  '对齐结果',
                  { type: 'error', confirmButtonText: '知道了' }
                )
              } else if (roundResults.succeededCount > 0) {
                ElMessageBox.alert('全部任务执行成功', '执行结果', { type: 'success', confirmButtonText: '知道了' })
              }
              roundResults.succeededCount = 0
              roundResults.failedCount = 0
            }
          }, 2000)  // 2 秒一次，可按后端压力调整
        }

        // 页面加载时恢复正在执行的对齐任务状态（两个方向都查）
        // 离场期间的成败一律忽略：清空汇总计数，失败任务静默消费
        const resumeAlignmentTask = async () => {
          const urlParams = new URLSearchParams(window.location.search)
          const projectId = urlParams.get('project_id')
          if (!projectId) return

          // 离场期间的成败不补报
          roundResults.succeededCount = 0
          roundResults.failedCount = 0

          let anyRunning = false
          for (const [direction, category] of [['doc-to-code', 'single_req2code'], ['code-to-doc', 'single_code2req'],
          ['review', 'single_review']]) {
            try {
              const res = await axios.get(`/api/alignment-task-snapshot/${projectId}/${category}`)
              if (res.data.status !== 'success') continue

              const raw = res.data.data
              const taskList = Array.isArray(raw) ? raw : (raw ? [raw] : [])

              // 刷新回来看到的失败任务：静默消费（失败发生在离场期间，不提示不计数）
              taskList.filter(t => t.state === 'FAILURE').forEach(t => {
                consumedFailedTasks.add(t.taskId)
              })
              prevTasks[direction] = taskList   // 把当前快照记为基准，之后消失的任务才算"新结束"

              const activeTasks = taskList.filter(t => t.state !== 'FAILURE')

              // 恢复真正在执行的任务：标状态、转圈、重启轮询
              if (activeTasks.length > 0) {
                alignmentTaskState[direction].isRunning = true
                activeTasks.forEach(t => {
                  const aid = t.alignmentId ?? t.alignment_id
                  if (aid) runningAlignments.add(aid)
                })
                anyRunning = true
              }
            } catch (e) {
              console.error(`恢复任务状态失败 (${direction}):`, e)
            }
          }

          if (anyRunning) {
            startTaskPolling(projectId)
          }
        }
        
        
        //==========调整附加的审查提示词的功能=============
        
        // 执行审查操作（使用 currentPrompt）
        async function PromptReview() {
          // 1. 先弹出提示词设置对话框
          showReviewPromptDialog.value = true
          // 2. 加载默认提示词
           //await loadDefaultReviewPrompt()
        }
        
        // 备用，可改成从后端加载
         const loadDefaultReviewPrompt = async () => {
          try {
            AddReviewPrompt.value = "现在的审查结果是错误的"
          } catch (err) {
            console.error('Error loading prompts:', err)
          }
        }

        // 关闭对话框
        function closeReviewPromptModal() {
          showReviewPromptDialog.value = false
        }

        // 执行审查（在应用后）
        async function executeReview(promptType) {
          // 1. 获取用户的输入
          const userPrompt= AddReviewPrompt.value;

          // 2. 执行对齐逻辑
          await singleReview(userPrompt, promptType)

          // 3. 关闭弹窗
          showSingleReview.value = false

          await refreshAlignmentReq2code();
        }
        //=======================
        
        
        // 单独审查功能
        const singleReview = async (userPrompt, promptType) => {
            if (!contextMenu.value.selectedAlignment) return;
                const alignment = contextMenu.value.selectedAlignment;
            if (!promptType){
                // 检查是否有代码对齐
                if (!alignment.codeRanges || alignment.codeRanges.length === 0) {
                    ElMessage.warning('该对齐关系还没有代码对齐，请先进行对齐');
                    return;
                }
            }


            // 检查是否已审查
            if (alignment.isReviewed) {
                ElMessageBox.confirm(
                    `对齐关系 "${alignment.name}" 已审查过。重新审查将清空历史结果（审查思考与关联问题单），是否继续？`,
                    '确认重新审查',
                    {
                        confirmButtonText: '重新审查',
                        cancelButtonText: '取消',
                        type: 'warning'
                    }
                ).then(async () => {
                    try {
                        const urlParams = new URLSearchParams(window.location.search);
                        const projectId = urlParams.get('project_id');
                        // First clear previous review results for this alignment
                        const resp = await axios.post('/api/clear-alignment-review', {
                            projectPath: projectPath.value,
                            docFile: selectedDocFile.value,
                            alignmentId: alignment.id,
                            project_id: projectId
                        });

                        if (resp.data && resp.data.status === 'success') {
                            const removed = resp.data.removedIssues || 0;
                            ElMessage.success(`已清空历史审查结果（删除关联问题单 ${removed} 条）。`);
                        } else {
                            throw new Error(resp.data?.message || '清理历史审查结果失败');
                        }

                        // Refresh alignments and issues after clearing
                        await fetchAlignments();
                        await fetchAllAlignments();
                        await fetchIssues();

                        // Then perform re-review
                        await performSingleReview(alignment, userPrompt, promptType);
                    } catch (err) {
                        console.error('清理并重新审查失败:', err);
                        ElMessage.error(`清理或重新审查失败: ${err.message}`);
                    }
                }).catch(() => {});
            } else {
                await performSingleReview(alignment, userPrompt, promptType);
            }
        };

        // 执行单独审查
        const performSingleReview = async (alignment, userPrompt, promptType) => {
            try {
                ElMessage.info(`开始为 "${alignment.name}" 进行审查...`);
                const urlParams = new URLSearchParams(window.location.search);
                const projectId = urlParams.get('project_id');
                // 调用后端审查API
                const reviewResponse = await axios.post('/api/review-alignment-addprompt', {
                    projectPath: projectPath.value,
                    docFile: selectedDocFile.value,
                    alignment: alignment,
                    align_id: alignment.id,
                    project_id: projectId,
                    userInputPrompt: userPrompt, //增加用户的输入作为提示词
                    promptType: promptType
                });

                // 后端异步执行，拿到 task_id 即可，不等结果
                if (reviewResponse.data.status !== 'success') {
                  throw new Error(reviewResponse.data?.message || '审查任务提交失败')
                }

                runningAlignments.add(alignment.id)
                alignmentTaskState['review'].isRunning = true
                startTaskPolling(projectId)

            } catch (error) {
                await refreshAlignmentReq2code();
                console.error('单独审查失败:', error);
//                ElMessage.error(`审查失败: ${error.message}`);
                ElMessageBox.alert(`审查失败: ${error.message}`, '提示', {
                        confirmButtonText: '知道了',
                        type: 'error'
                    });
            }
        };

        const removealldocRange = async (docFileName) => {
            const urlParams = new URLSearchParams(window.location.search);
            const projectId = urlParams.get('project_id');
            try {
                await axios.delete(`/project/alignment?path=${encodeURIComponent(projectPath.value)}&selected_doc_file=${docFileName}&all=all&project_id=${projectId}`);
            } catch (err) {
                console.error("Error deleting alignment:", err);
                ElMessage.error(`删除失败: ${err.message}`);
            }
            await refreshAlignmentReq2code();
        }

        // 删除对齐关系中的范围
        const removeRange = async (alignment, type, index) => {
            // 保存要删除的范围信息，用于精确移除高亮
            const rangeToRemove = type === 'doc' ? alignment.docRanges[index] : alignment.codeRanges[index];
            
            if (type === 'doc') {
                alignment.docRanges.splice(index, 1);
            } else {
                alignment.codeRanges.splice(index, 1);
            }

            // 精确移除被删除范围的高亮
            if (rangeToRemove) {
                // removeSpecificHighlights([rangeToRemove], type, alignment.id);
            }

            // 当删除所有代码范围或所有需求范围时，重置为未审查/未对齐
            const noCode = alignment.codeRanges.length === 0;
            const noDoc = alignment.docRanges.length === 0;
            if (noCode || noDoc) {
                alignment.isReviewed = false;
                alignment.reviewThoughts = '';
            }

            // 如果对齐关系中没有范围了，删除整个对齐关系
            if (noDoc && noCode) {
                const idx = alignmentResults.value.indexOf(alignment);
                if (idx !== -1) {
                    try {
                        const urlParams = new URLSearchParams(window.location.search);
                        const projectId = urlParams.get('project_id');
                        await axios.delete(`/project/alignment?path=${encodeURIComponent(projectPath.value)}&id=${alignment.id}&project_id=${projectId}`);
                        alignmentResults.value.splice(idx, 1);
                        await fetchAlignments(); // Fetch alignments again to sync state
                        await fetchAllAlignments();
                    } catch (err) {
                        console.error("Error deleting alignment:", err);
                        ElMessage.error(`删除失败: ${err.message}`);
                    }
                }
            } else {
                try {
                    const urlParams = new URLSearchParams(window.location.search);
                    const projectId = urlParams.get('project_id');
                    await axios.post(
                        `/project/alignments?path=${encodeURIComponent(projectPath.value)}&file=${encodeURIComponent(selectedDocFile.value)}&kind=doc&project_id=${projectId}`,
                        alignment
                    );
                    // 重新获取对齐关系以更新状态
                    await fetchAlignments();
                    await fetchAllAlignments();
                } catch (err) {
                    console.error("Error updating alignment:", err);
                    ElMessage.error(`更新失败: ${err.message}`);
                }
            }
            
            // 重新渲染块，以更新颜色（从对齐色变回分解色）
            if (type === 'doc') {
                await loadAndRenderDocBlocks(true); // Force reload to refresh highlights
            } else {
                await loadAndRenderCodeBlocks(true); // Force reload to refresh highlights
            }
            
            // 刷新筛选状态下的对齐列表
            // refreshFilteredAlignments();
        };

        const findDocBlockByRange = (rangeStart, rangeEnd) => {
            return (currentDocBlocksForHighlight.value || []).find(block =>
                block.filename === selectedDocFile.value &&
                block.start === rangeStart &&
                block.end === rangeEnd
            ) || null;
        };

        const findCodeBlockByRange = (rangeStart, rangeEnd) => {
            return (currentCodeBlocksForHighlight.value || []).find(block => {
                if (block.file !== selectedCodeFile.value) return false;
                if (!Array.isArray(block.range) || block.range.length !== 2) return false;
                const offsets = getOffsetsFromLineRange(selectedCodeRawContent.value || '', block.range[0], block.range[1]);
                return offsets.start === rangeStart && offsets.end === rangeEnd;
            }) || null;
        };

        const alignBlockFromContextMenu = async () => {
            const block = contextMenu.value.selectedBlock;
            const blockTypeForMenu = contextMenu.value.selectedBlockType;
            if (!block || !blockTypeForMenu) return;

            const id = generateUUIDLike();
            const newAlignment = {
                id: id,
                name: getBlockDisplayName(block, blockTypeForMenu),
                isReviewed: false,
                reviewThoughts: '',
                docRanges: [],
                codeRanges: []
            };

            if (blockTypeForMenu === 'doc') {
                const content = block.content || '';
                const docContent = await ensureCurrentRawFileContent('doc');
                const { startLine, endLine } = convertOffsetToLineNumbers(
                    docContent,
                    block.start,
                    block.end
                );
                newAlignment.docRanges.push({
                    documentId: block.filename,
                    filename: block.filename,
                    start: block.start,
                    end: block.end,
                    content: content,
                    startLine: startLine,
                    endLine: endLine
                });
            } else {
                const content = await ensureCurrentRawFileContent('code');
                const startLine = block.range[0];
                const endLine = block.range[1];
                const offsets = getOffsetsFromLineRange(content, startLine, endLine);
                newAlignment.codeRanges.push({
                    documentId: block.file,
                    filename: block.file,
                    start: offsets.start,
                    end: offsets.end,
                    startLine: startLine,
                    endLine: endLine,
                    content: block.code || block.content || ''
                });
            }

            try {
                const urlParams = new URLSearchParams(window.location.search);
                const projectId = urlParams.get('project_id');
                await axios.post(
                    `/project/alignments?path=${encodeURIComponent(projectPath.value)}&project_id=${projectId}`,
                    newAlignment
                );
                hideContextMenu();
                await refreshAlignmentAndBlockViews(blockTypeForMenu);

                // 复用已有单条对齐流程：需求块默认需求->代码，代码块默认代码->需求
                const direction = blockTypeForMenu === 'doc' ? 'doc-to-code' : 'code-to-doc';
                await performSingleAlignment(newAlignment, direction, '');
            } catch (error) {
                console.error('块对齐失败:', error);
                ElMessage.error(`块对齐失败: ${error.message}`);
            }
        };

        const manualAlignBlockFromContextMenu = async () => {
            const block = contextMenu.value.selectedBlock;
            const blockTypeForMenu = contextMenu.value.selectedBlockType;
            if (!block || !blockTypeForMenu) {
                ElMessage.warning('请从需求块或代码块上使用手动对齐');
                hideContextMenu();
                return;
            }

            try {
                if (blockTypeForMenu === 'doc') {
                    currentSelection.value = {
                        type: 'doc',
                        documentId: block.filename || block.documentId,
                        start: Number(block.start),
                        end: Number(block.end),
                        startLine: Number(block.startLine),
                        endLine: Number(block.endLine),
                        content: block.content || ''
                    };
                    manualAlignFromBlock.value = true;
                    //newAlignmentName.value = '';
                    initializeManualActionState();
                    hideContextMenu();
                    showAlignmentDialog.value = true;
                    return;
                }

                const range = Array.isArray(block.range) ? block.range : [];
                const selection = {
                    type: 'code',
                    documentId: block.file || block.filename,
                    start: Number(block.start),
                    end: Number(block.end),
                    startLine: Number(range[0] ?? block.startLine),
                    endLine: Number(range[1] ?? block.endLine),
                    content: block.code || block.content || ''
                };

                if (!(Number.isFinite(selection.start) && Number.isFinite(selection.end))) {
                    const codeFileContent = await getSelectionRawContent(selection);
                    const offsets = getOffsetsFromLineRange(codeFileContent, selection.startLine, selection.endLine);
                    selection.start = offsets.start;
                    selection.end = offsets.end;
                }

                currentSelection.value = selection;
                manualAlignFromBlock.value = true;
                //newAlignmentName.value = '';
                //await ensureProjectAlignmentsLoaded();
                hideContextMenu();
                //showCodeSelectionDialog.value = true;
                await prepareCodeSelectionDialog(selection, block);
            } catch (error) {
                console.error('打开手动对齐弹窗失败:', error);
                ElMessage.error(`打开手动对齐弹窗失败: ${error.message}`);
            }
        };

        const deleteBlockFromContextMenu = async () => {
            const block = contextMenu.value.selectedBlock;
            const blockTypeForMenu = contextMenu.value.selectedBlockType;
            if (!block || !blockTypeForMenu) return;

            try {
                await ElMessageBox.confirm(
                    `确定删除当前${blockTypeForMenu === 'doc' ? '需求' : '代码'}块吗？`,
                    '删除块',
                    {
                        confirmButtonText: '删除',
                        cancelButtonText: '取消',
                        type: 'warning',
                        confirmButtonClass: 'el-button--danger'
                    }
                );

                const urlParams = new URLSearchParams(window.location.search);
                const projectId = urlParams.get('project_id');
                const response = await axios.post('/api/delete-block', {
                    projectPath: projectPath.value,
                    blockType: blockTypeForMenu,
                    blockData: block,
                    project_id: projectId
                });

                if (response.data.status === 'success') {
                    hideContextMenu();
                    await refreshAlignmentAndBlockViews(blockTypeForMenu);
                    ElMessage.success(response.data.message || '删除成功');
                } else {
                    ElMessage.warning(response.data.message || '删除失败');
                }
            } catch (error) {
                if (error === 'cancel' || error === 'close') return;
                console.error('删除块失败:', error);
                ElMessage.error(`删除块失败: ${error.message}`);
            }
        };

        const renameBlockFromContextMenu = async () => {
            const block = contextMenu.value.selectedBlock;
            const blockTypeForMenu = contextMenu.value.selectedBlockType;
            if (!block || !blockTypeForMenu) return;

            try {
                const result = await ElMessageBox.prompt(
                    `请输入新的${blockTypeForMenu === 'doc' ? '需求块' : '代码块'}名称`,
                    '重命名块',
                    {
                        confirmButtonText: '确定',
                        cancelButtonText: '取消',
                        inputValue: getBlockDisplayName(block, blockTypeForMenu),
                        inputValidator: (value) => {
                            if (!value || !value.trim()) return '名称不能为空';
                            return true;
                        }
                    }
                );

                const urlParams = new URLSearchParams(window.location.search);
                const projectId = urlParams.get('project_id');
                const response = await axios.post('/api/rename-block', {
                    projectPath: projectPath.value,
                    blockType: blockTypeForMenu,
                    blockData: block,
                    name: result.value.trim(),
                    project_id: projectId
                });

                if (response.data.status !== 'success') {
                    throw new Error(response.data.message || '重命名失败');
                }

                hideContextMenu();
                if (blockTypeForMenu === 'doc') {
                    await loadAndRenderDocBlocks(true);
                } else {
                    await loadAndRenderCodeBlocks(true);
                }
                await fetchSidebarBlocksPage(false);
                ElMessage.success('块重命名成功');
            } catch (error) {
                if (error === 'cancel' || error === 'close') return;
                ElMessage.error(`块重命名失败: ${error.message}`);
            }
        };

        const getCodeReviewAlignmentIdForBlock = (block) => {
            if (!block) return null;
            return block.matchedCodeReviewAlignmentId || null;
        };

        const getCodeReviewAlignmentForBlock = async (block) => {
            const alignmentId = getCodeReviewAlignmentIdForBlock(block);
            if (!alignmentId) return null;
            return await fetchAlignmentById(alignmentId);
        };

        const reviewBlockFromContextMenu = async () => {
            if (contextMenu.value.selectedBlockType !== 'code') return;
            const block = contextMenu.value.selectedBlock;
            const alignment = await getCodeReviewAlignmentForBlock(block);
            if (!alignment) {
                ElMessage.warning('当前代码块暂无可审查的对齐关系');
                return;
            }
            contextMenu.value.selectedAlignment = alignment;
            hideContextMenu();
            PromptReview();
        };

        const showBlockReviewResultFromContextMenu = async () => {
            if (contextMenu.value.selectedBlockType !== 'code') return;
            const block = contextMenu.value.selectedBlock;
            const alignment = await getCodeReviewAlignmentForBlock(block);
            if (!alignment) {
                ElMessage.warning('当前代码块暂无可查看详情的审查结果');
                return;
            }
            syncReviewDialogContext({
                source: 'block',
                block,
                blockType: contextMenu.value.selectedBlockType
            });
            currentSelectedBlockIndex.value = displayedBlocks.value.findIndex(
                item => getBlockKey(item, contextMenu.value.selectedBlockType) === getBlockKey(block, contextMenu.value.selectedBlockType)
            );
            hideContextMenu();
            await openReviewDetail(alignment, {
                source: 'block',
                block,
                blockType: contextMenu.value.selectedBlockType
            });
        };

        
        
        const showReviewResult = () => {
            openReviewDetail(contextMenu.value.selectedAlignment, { source: 'alignment' });
            hideContextMenu();
        };

        const getIssueById = (issueId) => {
            return issues.value.find(issue => issue.id === issueId);
        };

        const getIssuesByAlignmentId = (alignmentId) => {
            return issues.value.filter(issue => issue.alignmentId === alignmentId);
        };

        const toggleEditIssue = (issue) => {
            // Set other issues to non-editing; toggle only current issue
            issues.value.forEach(i => {
                if (i.id !== issue.id && i._isEditing) {
                    // Optional: revert other items' content when cancelling edit
                    // i.description = i.description;
                }
                i._isEditing = (i.id === issue.id) ? !issue._isEditing : false;
            });

            if (issue._isEditing) {
                // Backup content when entering edit mode
                issueContentBeforeEdit.value = issue.description;
            } else {
                // Optional: restore original content when exiting edit mode
                // issue.description = issueContentBeforeEdit.value; // 如需恢复请取消注释
            }
        };

        const updateIssueContentOnBlur = (event, issue) => {
            // Update model when editor loses focus
            if (issue._isEditing) {
                issue.description = event.target.innerText;
            }
        };

        const saveIssue = async (issue) => {
            issue._isEditing = false; // Exit edit mode
            try {
                const urlParams = new URLSearchParams(window.location.search);
                const projectId = urlParams.get('project_id');
                const response = await axios.post('/project/issue/update', {
                    path: projectPath.value,
                    issueId: issue.id,
                    description: issue.description,
                    level: issue.level,
                    project_id: projectId
                });
                if (response.data.status === 'success') {
                } else {
                    ElMessage.error(response.data.message || '保存失败');
                    // Optional: rollback content
                    issue.description = issueContentBeforeEdit.value;
                }
            } catch (error) {
                console.error('保存问题单失败:', error);
                ElMessage.error('保存问题单时发生错误');
                issue.description = issueContentBeforeEdit.value;
            }
        };

        // 删除指定问题单（审查结果详情弹窗中的每条问题单）
        const deleteIssue = async (issue) => {
            if (!issue) return;

            try {
                const result = await ElMessageBox.confirm(
                    `确定删除问题单 ${issue.displayId || ''} 吗？`,
                    '删除问题单',
                    {
                        confirmButtonText: '删除',
                        cancelButtonText: '取消',
                        type: 'warning',
                        confirmButtonClass: 'el-button--danger'
                    }
                );

                if (result === 'confirm') {
                    const urlParams = new URLSearchParams(window.location.search);
                    const projectId = urlParams.get('project_id');
                    const response = await axios.delete(
                        `/project/issues/${issue.id}?path=${encodeURIComponent(projectPath.value)}&project_id=${projectId}`
                    );

                    if (response.data.status === 'success') {
                        const idx = issues.value.findIndex(i => i.id === issue.id);
                        if (idx > -1) {
                            issues.value.splice(idx, 1);
                        }
                        if (selectedIssue.value && selectedIssue.value.id === issue.id) {
                            selectedIssue.value = null;
                            selectedIssueIds.value = new Set();
                        }
                        ElMessage.success('问题单已删除');
                    } else {
                        ElMessage.error('删除失败：' + (response.data.message || '未知错误'));
                    }
                }
            } catch (error) {
                if (error === 'cancel') return; // 用户取消不提示错误
                console.error('删除问题单失败:', error);
                ElMessage.error('删除失败：' + (error.response?.data?.message || error.message));
            }
        };

        // const showIssueDetail = async (issue) => {
            // if (!issue) return;

            // try {
                // const targetAlignment = await fetchAlignmentById(issue.alignmentId);
                // if (targetAlignment) {
                    // selectedReviewAlignment.value = targetAlignment;
                    // showReviewDialog.value = true;
                // } else {
                    // ElMessage.warning(`未找到ID为 ${issue.alignmentId} 的对齐关系`);
                // }
            // } catch (error) {
                // console.error('加载对齐关系详情失败:', error);
                // ElMessage.error(`加载失败: ${error.message}`);
            // }
        // };
        
        const showIssueDetail = async (issue) => {
            if (!issue) return;

            try {
                const targetAlignment = await fetchAlignmentById(issue.alignmentId);
                if (targetAlignment) {
                    await openReviewDetail(targetAlignment, { source: 'issue', issue });
                    scrollToIssueInList(issue.id);
                } else {
                    ElMessage.warning(`未找到ID为 ${issue.alignmentId} 的对齐关系`);
                }
                
            } catch (error) {
                console.error('加载对齐关系详情失败:', error);
                ElMessage.error(`加载失败: ${error.message}`);
            }
        };

        /***********************
         * Split Panel 宽度变化监听器
         ***********************/
        // 设置split-panel宽度变化监听器
        let splitResizeObserver=null;
        const setupSplitPanelResizeListener = () => {
            splitResizeObserver?.disconnect();
            splitResizeObserver=new ResizeObserver(()=>{controllerFor('doc')?.schedule();controllerFor('code')?.schedule();});
            for(const selector of ['.req-panel','.code-panel','.el-splitter']) {
                const element=document.querySelector(selector);if(element)splitResizeObserver.observe(element);
            }
        };

        /***********************
         * 生命周期
         ***********************/
        onMounted(async () => {
            await fetchProjectMetadata();
            await refreshStatsData({ silent: true });
            // 先加载分解块数据，再加载对齐数据
            await loadAndRenderDocBlocks();
            await loadAndRenderCodeBlocks();
            await fetchAlignments();
            await fetchAlignmentSidebarPage();
            
            // 添加点击高亮需求片段的事件监听器
            const docPanel = document.querySelector('.content-text-doc');
            
            if (docPanel) {
                docPanel.addEventListener('click', handleHighlightBlockClick);
                docPanel.addEventListener('keydown',handleSourceKeydown);
                docPanel.addEventListener('contextmenu', handleHighlightBlockRightClick);
            }
            
            // 添加点击高亮代码片段的事件监听器
            const codePanel = document.querySelector('.content-text-code');
            if (codePanel) {
                codePanel.addEventListener('click', handleHighlightBlockClick);
                codePanel.addEventListener('keydown',handleSourceKeydown);
                codePanel.addEventListener('contextmenu', handleCodeHighlightBlockRightClick);
            }

            // 添加split-panel宽度变化监听器
            setupSplitPanelResizeListener();
        });

        // 重置当前项目内存数据（不会修改后端文件），并移除页面高亮
        const resetProjectState = () => {
            // 基本信息
            projectName.value = '未命名项目';
            projectPath.value = '';

            // 文件列表
            projectFiles.value = { code_files: [], doc_files: [], meta_files: ['metadata.json'] };

            // 选中与内容
            selectedDocFile.value = '';
            selectedCodeFile.value = '';
            selectedDocContent.value = '';
            selectedCodeContent.value = '';
            codePageRanges.value = [];
            currentCodePage.value = 1;
            codePageStartLine.value = 1;
            selectedDocRawContent.value = '';
            selectedCodeRawContent.value = '';
            docPageRanges.value = [];
            currentDocPage.value = 1;

            // 对齐与审查状态
            alignmentResults.value = [];
            allAlignments.value = {};
            filteredAlignments.value = null;
            isFiltered.value = false;
            currentSelection.value = null;
            resetManualAlignFromBlock();
            newAlignmentName.value = '';

            // 问题单
            issues.value = [];
            selectedIssue.value = null;
            selectedIssueIds.value = new Set();

            // 任务与进度
            isAutoAligning.value = false;
            isAutoReviewing.value = false;
            alignmentProgress.value = { current: 0, total: 0 };
            reviewProgress.value = { current: 0, total: 0 };
            reverseProgress.value = { current: 0, total: 0 };

            // 弹窗
            showAlignmentDialog.value = false;
            showCodeSelectionDialog.value = false;
            showReviewDialog.value = false;
            selectedReviewAlignment.value = null;
            resetReviewDialogNavigationContext();
            
            // 清理流程图状态
            currentFlowchart.value = null;
            isGeneratingFlowchart.value = false;
            flowchartError.value = null;
            
            // 清理需求反生成状态
            currentReverseRequirement.value = null;
            isGeneratingReverse.value = false;
            reverseError.value = null;
            isViewingFlowchart.value = false;

            // 清理页面上的高亮元素
            try {
                // Remove decomposition highlights
                clearDecompositionHighlights('doc');
                clearDecompositionHighlights('code');
                
                // Remove alignment highlights
                removeAllHighlights('doc');
                removeAllHighlights('code');
                
            } catch (e) {
                console.warn('清理高亮时出错:', e);
            }

            // 如果有必要，关闭上下文菜单
            try { contextMenu.value.visible = false; } catch (e) {}

            // 暴露到全局，供外部调用（如关闭按钮）
            window.resetProjectState = resetProjectState;
        };

        /***********************
         * 需求反生成相关方法
         ***********************/
        //const generateReverseRequirement = async () => {
        //    if (!selectedReviewAlignment.value) {
			
		const clearReverseRequirementState = () => {
            currentReverseRequirement.value = null;
            currentFlowchart.value = null;
            reverseError.value = null;
        };

        const getFlowchartContainer = () => document.getElementById('svg-flowchart');

        const normalizeFlowchartCode = (flowchartCode) => {
            if (typeof flowchartCode !== 'string') {
                return '';
            }
            return flowchartCode.replace(/\\n/g, '\n').trim();
        };

        const getFlowchartPayload = (responseData) => normalizeFlowchartCode(
            responseData?.mermaidCode || responseData?.flowchartCode || responseData?.svgCode || ''
        );

        const looksLikeSvgMarkup = (flowchartCode) => (
            typeof flowchartCode === 'string' && flowchartCode.trim().startsWith('<svg')
        );

        const sanitizeSvgMarkup = (svgMarkup) => {
            const normalized = normalizeFlowchartCode(svgMarkup);
            if (!normalized) {
                throw new Error('SVG内容为空');
            }

            const parser = new DOMParser();
            const doc = parser.parseFromString(normalized, 'image/svg+xml');
            const parserError = doc.querySelector('parsererror');
            const root = doc.documentElement;
            if (parserError || !root || root.nodeName.toLowerCase() !== 'svg') {
                throw new Error('流程图内容不是有效的SVG');
            }

            const allowedTags = new Set(['svg', 'g', 'rect', 'polygon', 'line', 'path', 'text', 'tspan']);
            const allowedAttrs = {
                svg: new Set(['xmlns', 'width', 'height', 'viewBox', 'version']),
                g: new Set(['transform']),
                rect: new Set(['x', 'y', 'width', 'height', 'rx', 'ry', 'fill', 'stroke', 'stroke-width']),
                polygon: new Set(['points', 'fill', 'stroke', 'stroke-width']),
                line: new Set(['x1', 'y1', 'x2', 'y2', 'fill', 'stroke', 'stroke-width']),
                path: new Set(['d', 'fill', 'stroke', 'stroke-width']),
                text: new Set(['x', 'y', 'dx', 'dy', 'fill', 'font-size', 'font-family', 'font-weight', 'text-anchor']),
                tspan: new Set(['x', 'y', 'dx', 'dy', 'fill', 'font-size', 'font-family', 'font-weight', 'text-anchor'])
            };

            const sanitizeNode = (node, ownerDocument, isRoot = false) => {
                if (node.nodeType === Node.TEXT_NODE) {
                    return ownerDocument.createTextNode(node.textContent || '');
                }
                if (node.nodeType !== Node.ELEMENT_NODE) {
                    return null;
                }

                const localName = (node.localName || '').toLowerCase();
                if (!allowedTags.has(localName)) {
                    return null;
                }

                const cleanNode = ownerDocument.createElementNS('http://www.w3.org/2000/svg', localName);
                const allowedForNode = allowedAttrs[localName] || new Set();
                Array.from(node.attributes || []).forEach((attr) => {
                    const attrName = (attr.localName || attr.name || '').trim();
                    if (allowedForNode.has(attrName) && attr.value != null) {
                        cleanNode.setAttribute(attrName, attr.value);
                    }
                });

                if (isRoot) {
                    if (!cleanNode.getAttribute('xmlns')) {
                        cleanNode.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
                    }
                    if (!cleanNode.getAttribute('version')) {
                        cleanNode.setAttribute('version', '1.1');
                    }
                }

                Array.from(node.childNodes || []).forEach((child) => {
                    const cleanChild = sanitizeNode(child, ownerDocument, false);
                    if (cleanChild) {
                        cleanNode.appendChild(cleanChild);
                    }
                });

                return cleanNode;
            };

            const cleanDoc = document.implementation.createDocument('http://www.w3.org/2000/svg', 'svg', null);
            const cleanRoot = sanitizeNode(root, cleanDoc, true);
            if (!cleanRoot) {
                throw new Error('流程图SVG没有可渲染的内容');
            }

            cleanDoc.replaceChild(cleanRoot, cleanDoc.documentElement);
            return new XMLSerializer().serializeToString(cleanRoot);
        };

        const renderSvgFlowchart = async (svgMarkup) => {
            const element = getFlowchartContainer();
            if (!element) {
                throw new Error('未找到流程图容器');
            }
            element.innerHTML = sanitizeSvgMarkup(svgMarkup);
        };

        const renderMermaidIntoElement = async (element, mermaidCode, idPrefix = 'mermaid-graph') => {
            if (!element) {
                throw new Error('未找到流程图容器');
            }
            element.innerHTML = '';
            const { svg } = await mermaid.render(`${idPrefix}-${Date.now()}`, mermaidCode);
            element.innerHTML = svg;
        };

        const clearDetailCallGraphState = () => {
            detailCallGraphLoading.value = false;
            detailCallGraphError.value = '';
            detailCallGraphWarnings.value = [];
            detailCallGraphMermaid.value = '';
            detailCallGraphFunction.value = null;
            detailCallGraphZoom.value = 1;
            detailCallGraphPanX.value = 0;
            detailCallGraphPanY.value = 0;
            if (detailCallGraphWrapper.value) {
                detailCallGraphWrapper.value.innerHTML = '';
            }
        };

        const applyDetailCallGraphTransform = () => {
            if (!detailCallGraphWrapper.value) return;
            detailCallGraphWrapper.value.style.transform =
                `translate(${detailCallGraphPanX.value}px, ${detailCallGraphPanY.value}px) scale(${detailCallGraphZoom.value})`;
        };

        const fitDetailCallGraphToViewport = () => {
            const viewport = detailCallGraphViewport.value;
            const wrapper = detailCallGraphWrapper.value;
            const svg = wrapper?.querySelector('svg');
            if (!viewport || !wrapper || !svg) return;

            wrapper.style.transform = 'translate(0px, 0px) scale(1)';
            const svgRect = svg.getBoundingClientRect();
            const availableWidth = Math.max(viewport.clientWidth - 24, 120);
            const availableHeight = Math.max(viewport.clientHeight - 24, 120);
            const scaleX = availableWidth / Math.max(svgRect.width, 1);
            const scaleY = availableHeight / Math.max(svgRect.height, 1);
            const nextZoom = Math.max(0.1, Math.min(1, scaleX, scaleY));
            detailCallGraphZoom.value = nextZoom;
            detailCallGraphPanX.value = (viewport.clientWidth - svgRect.width * nextZoom) / 2;
            detailCallGraphPanY.value = (viewport.clientHeight - svgRect.height * nextZoom) / 2;
            applyDetailCallGraphTransform();
        };

        const initializeDetailCallGraphViewport = () => {
            const viewport = detailCallGraphViewport.value;
            const wrapper = detailCallGraphWrapper.value;
            const svg = wrapper?.querySelector('svg');
            if (!viewport || !wrapper || !svg) return;

            svg.removeAttribute('width');
            svg.style.width = 'auto';
            svg.style.height = 'auto';
            svg.style.maxWidth = 'none';
            svg.style.display = 'block';

            if (!viewport.dataset.bound) {
                let dragging = false;
                let startX = 0;
                let startY = 0;
                let originX = 0;
                let originY = 0;

                viewport.addEventListener('wheel', (event) => {
                    event.preventDefault();
                    const rect = viewport.getBoundingClientRect();
                    const mouseX = event.clientX - rect.left;
                    const mouseY = event.clientY - rect.top;
                    const oldZoom = detailCallGraphZoom.value;
                    const nextZoom = Math.max(
                        0.1,
                        Math.min(6, oldZoom * (event.deltaY > 0 ? 0.9 : 1.1))
                    );
                    const zoomRatio = nextZoom / oldZoom;
                    detailCallGraphPanX.value = mouseX - (mouseX - detailCallGraphPanX.value) * zoomRatio;
                    detailCallGraphPanY.value = mouseY - (mouseY - detailCallGraphPanY.value) * zoomRatio;
                    detailCallGraphZoom.value = nextZoom;
                    applyDetailCallGraphTransform();
                }, { passive: false });

                viewport.addEventListener('mousedown', (event) => {
                    if (event.button !== 0) return;
                    dragging = true;
                    startX = event.clientX;
                    startY = event.clientY;
                    originX = detailCallGraphPanX.value;
                    originY = detailCallGraphPanY.value;
                    viewport.classList.add('is-dragging');
                });

                window.addEventListener('mousemove', (event) => {
                    if (!dragging) return;
                    detailCallGraphPanX.value = originX + event.clientX - startX;
                    detailCallGraphPanY.value = originY + event.clientY - startY;
                    applyDetailCallGraphTransform();
                });

                window.addEventListener('mouseup', () => {
                    if (!dragging) return;
                    dragging = false;
                    viewport.classList.remove('is-dragging');
                });

                viewport.dataset.bound = 'true';
            }

            requestAnimationFrame(() => fitDetailCallGraphToViewport());
        };

        const loadDetailCallGraph = async (alignment = selectedReviewAlignment.value) => {
            const requestSeq = ++detailCallGraphRequestSeq;
            clearDetailCallGraphState();

            const codeRange = alignment?.codeRanges?.[0];
            if (!codeRange) {
                return;
            }

            const file = codeRange.filename || codeRange.file || codeRange.documentId || '';
            const range = Array.isArray(codeRange.range) ? codeRange.range : [];
            const startLine = Number(codeRange.startLine ?? range[0]);
            const endLine = Number(codeRange.endLine ?? range[1] ?? startLine);
            if (!file || !Number.isFinite(startLine) || !Number.isFinite(endLine)) {
                detailCallGraphError.value = '代码入口缺少有效文件或行号，无法生成调用图。';
                return;
            }

            detailCallGraphLoading.value = true;
            try {
                const urlParams = new URLSearchParams(window.location.search);
                const projectId = urlParams.get('project_id');
                const response = await axios.post('/api/call-graph/preview', {
                    projectPath: projectPath.value,
                    project_id: projectId,
                    file,
                    startLine,
                    endLine,
                    maxDepth: 3,
                    startMode: 'function',
                    bidirectional: true,
                });

                if (requestSeq !== detailCallGraphRequestSeq || selectedReviewAlignment.value?.id !== alignment?.id) {
                    return;
                }
                if (response.data?.status !== 'success') {
                    detailCallGraphError.value = response.data?.message || '调用图查询失败。';
                    return;
                }

                detailCallGraphWarnings.value = response.data.warnings || [];
                const previews = Array.isArray(response.data.previews) ? response.data.previews : [];
                const mermaidCode = previews[0]?.mermaid_code || response.data.mermaid_code || '';
                detailCallGraphFunction.value = response.data.center_function || null;
                detailCallGraphMermaid.value = mermaidCode;
                if (!mermaidCode) {
                    detailCallGraphError.value = '当前代码入口没有可展示的调用关系。';
                    return;
                }

                // 结束加载状态后让 Vue 挂载 SVG 容器，再执行 Mermaid 渲染。
                detailCallGraphLoading.value = false;
                await nextTick();
                if (requestSeq !== detailCallGraphRequestSeq) return;
                await renderMermaidIntoElement(
                    detailCallGraphWrapper.value,
                    mermaidCode,
                    'detail-call-graph'
                );
                initializeDetailCallGraphViewport();
            } catch (error) {
                if (requestSeq !== detailCallGraphRequestSeq) return;
                console.error('详情页调用图加载失败:', error);
                detailCallGraphError.value = error.response?.data?.message || error.message || '调用图加载失败。';
            } finally {
                if (requestSeq === detailCallGraphRequestSeq) {
                    detailCallGraphLoading.value = false;
                }
            }
        };

        const renderFlowchart = async (flowchartCode) => {
            const normalized = normalizeFlowchartCode(flowchartCode);
            if (!normalized) {
                return;
            }

            await nextTick();
            const element = getFlowchartContainer();
            if (!element) {
                throw new Error('未找到流程图容器');
            }

            element.innerHTML = '';
            if (looksLikeSvgMarkup(normalized)) {
                await renderSvgFlowchart(normalized);
                return;
            }

            try {
                await renderMermaidIntoElement(element, normalized, 'mermaid-flowchart');
            } catch (mermaidError) {
                throw new Error('旧版Mermaid流程图渲染失败: ' + (mermaidError?.message || '未知错误'));
            }
        };

        const loadReverseRequirementCache = async (alignment = selectedReviewAlignment.value) => {
            if (!alignment) {
                clearReverseRequirementState();
                return;
            }
            const requestSeq = ++reverseRequestSeq;
            clearReverseRequirementState();
            try {
                const urlParams = new URLSearchParams(window.location.search);
                const projectId = urlParams.get('project_id');
                const response = await axios.post('/api/generate-reverse-requirement', {
                    alignment_id: alignment.id,
                    project_id: projectId,
                    cacheOnly: true
                });
                if (
                    requestSeq !== reverseRequestSeq ||
                    !showReviewDialog.value ||
                    !selectedReviewAlignment.value ||
                    selectedReviewAlignment.value.id !== alignment.id
                ) {
                    return;
                }
                if (response.data.status === 'success' && response.data.cached) {
                    currentReverseRequirement.value = response.data.generatedRequirement;
                    const flowchartCode = getFlowchartPayload(response.data);
                    if (flowchartCode) {
                        currentFlowchart.value = flowchartCode;
                        try {
                            await renderFlowchart(flowchartCode);
                        } catch (renderError) {
                            reverseError.value = renderError.message;
                        }
                    }
                }
            } catch (error) {
                if (requestSeq !== reverseRequestSeq) return;
                console.error('加载需求反生成缓存失败:', error);
                reverseError.value = '加载需求反生成缓存失败';
            }
        };
        const generateReverseRequirement = async (options = {}) => {
            const { forceRegenerate = false } = options;
            const alignment = selectedReviewAlignment.value;
            if (!alignment) {
                ElMessage.error('未选择对齐关系');
                return;
            }
            
			const requestSeq = ++reverseRequestSeq;
            isGeneratingReverse.value = true;
            clearReverseRequirementState();

            try {
                // 构建需求和代码内容
                const docRanges = alignment.docRanges || [];
                const codeRanges = alignment.codeRanges || [];
                
                if (codeRanges.length === 0) {
                    reverseError.value = '未找到相关代码范围';
                    ElMessage.error('未找到相关代码范围');
                    return;
                }

                // 构建需求内容
                let requirementContent = "";
                for (const docRange of docRanges) {
                    requirementContent += docRange.content + "\n";
                }

                // 构建代码内容
                let codeContent = "";
                for (const codeRange of codeRanges) {
                    codeContent += `文件: ${codeRange.filename}\n`;
                    codeContent += `代码:\n${codeRange.content}\n\n`;
                }
                const urlParams = new URLSearchParams(window.location.search);
                const projectId = urlParams.get('project_id');

                const response = await axios.post('/api/generate-reverse-requirement', {
                    alignment_id: alignment.id,
					requirementContent: requirementContent,
                    codeContent: codeContent,
                    project_id: projectId,
                    forceRegenerate: forceRegenerate
                });
				
				if (
                    requestSeq !== reverseRequestSeq ||
                    !showReviewDialog.value ||
                    !selectedReviewAlignment.value ||
                    selectedReviewAlignment.value.id !== alignment.id
                ) {
                    return;
                }

                if (response.data.status === 'success') {
                    currentReverseRequirement.value = response.data.generatedRequirement;

                    const flowchartCode = getFlowchartPayload(response.data);
                    if (flowchartCode) {
                        currentFlowchart.value = flowchartCode;
                        try {
                            await renderFlowchart(flowchartCode);
                        } catch (renderError) {
                            reverseError.value = renderError.message;
                        }
                    } else if (response.data.flowchartWarning) {
                        reverseError.value = response.data.flowchartWarning;
                        ElMessage.warning('需求已生成，但流程图生成失败');
                    }
                } else {
                    reverseError.value = response.data.message || '需求反生成失败';
                    ElMessage.error(reverseError.value);
                }
            } catch (error) {
                console.error('需求反生成时出错:', error);
                reverseError.value = '网络错误或服务器异常';
                ElMessage.error('需求反生成失败');
            } finally {
                if (requestSeq === reverseRequestSeq) {
                    isGeneratingReverse.value = false;
                }
            }
        };

        const regenerateReverseRequirement = () => {
            generateReverseRequirement({ forceRegenerate: true });
        };

        /***********************
         * 流程图相关方法
         ***********************/
        const generateFlowchart = async () => {
            if (!selectedReviewAlignment.value) {
                ElMessage.error('未选择对齐关系');
                return;
            }

            isGeneratingFlowchart.value = true;
            flowchartError.value = null;

            try {
                // 构建代码内容字符串
                const codeRanges = selectedReviewAlignment.value.codeRanges || [];
                if (codeRanges.length === 0) {
                    flowchartError.value = '未找到相关代码范围';
                    ElMessage.error('未找到相关代码范围');
                    return;
                }

                let codeContent = "";
                for (const codeRange of codeRanges) {
                    codeContent += `文件: ${codeRange.filename}\n`;
                    codeContent += `代码:\n${codeRange.content}\n\n`;
                }

                const response = await axios.post('/api/generate-flowchart', {
                    codeContent: codeContent
                });

                if (response.data.status === 'success') {
                    const flowchartCode = getFlowchartPayload(response.data);
                    currentFlowchart.value = flowchartCode;

                    try {
                        await renderFlowchart(flowchartCode);
                    } catch (renderError) {
                        console.error('流程图渲染错误:', renderError);
                        flowchartError.value = renderError.message;
                    }
                } else {
                    flowchartError.value = response.data.message || '生成流程图失败';
                    ElMessage.error(flowchartError.value);
                }
            } catch (error) {
                console.error('生成流程图时出错:', error);
                flowchartError.value = '网络错误或服务器异常';
                ElMessage.error('生成流程图失败');
            } finally {
                isGeneratingFlowchart.value = false;
            }
        };

        const regenerateFlowchart = () => {
            currentFlowchart.value = null;
            generateFlowchart();
        };

        const clearFlowchart = () => {
            currentFlowchart.value = null;
            flowchartError.value = null;
        };

        // 查看流程图功能
        const viewFlowchart = async () => {
            if (!currentFlowchart.value) {
                ElMessage.error('没有可查看的流程图');
                return;
            }

            try {
                isViewingFlowchart.value = true;
                let svgData = '';
                const normalized = normalizeFlowchartCode(currentFlowchart.value);

                if (looksLikeSvgMarkup(normalized)) {
                    svgData = sanitizeSvgMarkup(normalized);
                } else {
                    const element = getFlowchartContainer();
                    if (!element) {
                        throw new Error('未找到流程图元素');
                    }

                    const svgElement = element.querySelector('svg');
                    if (!svgElement) {
                        throw new Error('当前流程图尚未成功渲染，无法查看');
                    }

                    svgData = new XMLSerializer().serializeToString(svgElement.cloneNode(true));
                }
                
                // 获取HTML模板并替换占位符
                const templateResponse = await fetch('/templates/flowchart-viewer.html');
                if (!templateResponse.ok) {
                    throw new Error('无法加载流程图查看器模板');
                }
                
                let htmlContent = await templateResponse.text();
                htmlContent = htmlContent.replace('{{SVG_CONTENT}}', svgData);
                htmlContent = htmlContent.replace('{{TIMESTAMP}}', new Date().toLocaleString('zh-CN'));
                
                // 创建Blob并在新标签页中打开
                const blob = new Blob([htmlContent], { type: 'text/html;charset=utf-8' });
                const url = URL.createObjectURL(blob);
                
                // 在新标签页中打开
                const newWindow = window.open(url, '_blank');
                
                if (newWindow) {
                    // 等待一段时间后清理URL对象
                    setTimeout(() => {
                        URL.revokeObjectURL(url);
                    }, 1000);
                } else {
                    URL.revokeObjectURL(url);
                    ElMessage.error('无法打开新标签页，请检查浏览器弹窗设置');
                }
                
            } catch (error) {
                console.error('查看流程图时出错:', error);
                ElMessage.error('查看流程图失败: ' + error.message);
            } finally {
                isViewingFlowchart.value = false;
            }
        };

        // 生成行号数组的辅助函数
        const getLineNumbers = (startLine, endLine) => {
            const numbers = [];
            for (let i = startLine; i <= endLine; i++) {
                numbers.push(i);
            }
            return numbers;
        };
         // 点击目录项，平滑滚动到对应需求块
        const scrollToDocRange = (id) => {
            if (id == null || id === undefined || id === '') return
            const el = document.getElementById('doc-range-' + id)
            if (el) {
                el.scrollIntoView({ behavior: 'smooth', block: 'start'})
                activeDocRangeId.value = String(id)
            }
        }


        // 点击目录项，平滑滚动到对应代码块
        const scrollToRange = (index) => {

            // console.log('scrollToRange被调用，index=',index)
            if (index == null) return
            const el = document.getElementById('range-' + index)
            // console.log('查到的元素，el=',el)
            // console.log('sectionRef.value', sectionRef.value)
            if (el && sectionRef.value) {
                el.scrollIntoView({ behavior: 'smooth', block: 'start'})
                activeRangeId.value = String(index)
            } else {
                console.log('条件不满足, el 或 sectionRef.value为空')
            }
        }

        const initScrollListener = () => {
            if (!sectionRef.value) return
            const container = sectionRef.value

            const codeRanges = document.querySelectorAll('.code-range')
            const docRanges = document.querySelectorAll('.doc-range')


            if (container._scrollHandler) {
                container.removeEventListener('scroll', container._scrollHandler)
            }

            const onScroll = () => {
                const containerCenter = container.scrollTop + container.clientHeight / 2
                let codeClosestId = null
                let codeMinDistance = Infinity
                for (const range of codeRanges) {
                    const rangeCenter = range.offsetTop + range.clientHeight / 2
                    const distance = Math.abs(rangeCenter - containerCenter)

                    if (distance < codeMinDistance) {
                        codeMinDistance = distance
                        codeClosestId = range.id.replace('range-', '')
                    }
                }

                if (codeClosestId !== null){
                    activeRangeId.value = String(codeClosestId)
                }

                // ============== 【新增】处理需求内容 (.doc-range) ================
                let docClosestId = null
                let docMinDistance = Infinity

                for (const range of docRanges) {
                    const rangeCenter = range.offsetTop + range.clientHeight / 2
                    const distance = Math.abs(rangeCenter - containerCenter)
                    if (distance < docMinDistance) {
                        docMinDistance = distance
                        docClosestId = range.id.replace('doc-range-', '')
                    }
                }
                if (docClosestId !== null) {
                    activeDocRangeId.value = String(docClosestId)
                }

            }
            container.addEventListener('scroll', onScroll)
            container._scrollHandler = onScroll
        }

        watch(() => selectedReviewAlignment.value?.codeRanges, (newVal) => {
            if (newVal && newVal.length > 0){
                setTimeout(() => {
                    initScrollListener()
                }, 300)




            }
        }, { deep: true})


        onMounted(() => {
            if (selectedReviewAlignment.value?.codeRanges?.length > 0){
                nextTick(() => initScrollListener())
            }
        })

        onUnmounted(() => {
            const container = sectionRef.value
            if (container && container._onScroll){
                container.removeEventListener('scroll', container._onScroll)
            }
        })



        // 刷新高亮
        const refreshHighlights = () => {
            try {
                // 调用utils.js中的updateHighlightPositions函数重新计算高亮位置
                if (typeof updateHighlightPositions === 'function') {
                    updateHighlightPositions('doc');
                    updateHighlightPositions('code');
                    ElMessage.success('高亮位置已刷新');
                } else {
                    console.error('updateHighlightPositions函数未找到');
                    ElMessage.error('刷新失败：函数未找到');
                }
            } catch (error) {
                console.error('刷新高亮时出错:', error);
                ElMessage.error('刷新高亮失败');
            }
        };

        const navigateReviewAlignment = async (step) => {
            if (!selectedReviewAlignment.value) return;
            const currentList = sidebarAlignmentItems.value || [];
            const currentIndex = currentList.findIndex(a => a.id === selectedReviewAlignment.value.id);
            if (currentIndex === -1) return;

            let newIndex = currentIndex + step;
            if (newIndex < 0) {
                ElMessage.info('已经是当前页的第一个对齐结果了');
                return;
            }
            if (newIndex >= currentList.length) {
                ElMessage.info('已经是当前页的最后一个对齐结果了');
                return;
            }

            const nextAlignment = currentList[newIndex];
            selectedReviewAlignment.value = nextAlignment;
            syncReviewDialogContext({ source: 'alignment' });
            clearReverseRequirementState();
            // 同步更新外部选中状态
            await handleAlignmentItemClick(nextAlignment);
            await loadDetailCallGraph(nextAlignment);
            if (activeReviewTab.value === 'requirement-reverse') {
                loadReverseRequirementCache(nextAlignment);
            }
        };

        const navigateReviewBlock = async (step) => {
            const blockListType = reviewDialogBlockType.value || blockType.value;
            if (blockListType !== 'code') {
                ElMessage.info('当前块类型不支持查看审查详情');
                return;
            }

            const currentBlocks = (blockListType === 'doc' ? docBlocks.value : codeBlocks.value) || [];
            if (!currentBlocks.length) return;

            const currentIndex = currentBlocks.findIndex(
                block => getBlockKey(block, blockListType) === reviewDialogCurrentBlockKey.value
            );
            if (currentIndex === -1) return;

            for (let newIndex = currentIndex + step; newIndex >= 0 && newIndex < currentBlocks.length; newIndex += step) {
                const nextBlock = currentBlocks[newIndex];
                const nextAlignment = await getCodeReviewAlignmentForBlock(nextBlock);
                if (!nextAlignment) {
                    continue;
                }
                contextMenu.value.selectedBlock = nextBlock;
                contextMenu.value.selectedBlockType = blockListType;
                syncReviewDialogContext({
                    source: 'block',
                    block: nextBlock,
                    blockType: blockListType
                });
                selectedReviewAlignment.value = nextAlignment;
                clearReverseRequirementState();
                currentSelectedBlockIndex.value = newIndex;
                scrollToBlockInSidebar(newIndex);
                await handleAlignmentItemClick(nextAlignment);
                await loadDetailCallGraph(nextAlignment);
                if (activeReviewTab.value === 'requirement-reverse') {
                    loadReverseRequirementCache(nextAlignment);
                }
                return;
            }

            ElMessage.info(step < 0 ? '已经是当前块列表中第一个有审查结果的代码块了' : '已经是当前块列表中最后一个有审查结果的代码块了');
        };

        const navigateReviewIssue = async (step) => {
            const currentIssues = issues.value || [];
            if (!currentIssues.length || !currentReviewIssueId.value) return;

            const currentIndex = currentIssues.findIndex(issue => issue.id === currentReviewIssueId.value);
            if (currentIndex === -1) return;

            const newIndex = currentIndex + step;
            if (newIndex < 0) {
                ElMessage.info('已经是当前问题单列表的第一个问题单了');
                return;
            }
            if (newIndex >= currentIssues.length) {
                ElMessage.info('已经是当前问题单列表的最后一个问题单了');
                return;
            }

            const nextIssue = currentIssues[newIndex];
            const nextAlignment = await fetchAlignmentById(nextIssue.alignmentId);
            if (!nextAlignment) {
                ElMessage.warning(`未找到ID为 ${nextIssue.alignmentId} 的对齐关系`);
                return;
            }

            syncReviewDialogContext({ source: 'issue', issue: nextIssue });
            selectedReviewAlignment.value = nextAlignment;
            clearReverseRequirementState();
            scrollToIssueInList(nextIssue.id);
            await handleAlignmentItemClick(nextAlignment);
            await loadDetailCallGraph(nextAlignment);
            if (activeReviewTab.value === 'requirement-reverse') {
                loadReverseRequirementCache(nextAlignment);
            }
        };

        const navigateReviewDetail = async (step) => {
            if (reviewDialogSource.value === 'block') {
                await navigateReviewBlock(step);
                return;
            }
            if (reviewDialogSource.value === 'issue') {
                await navigateReviewIssue(step);
                return;
            }
            await navigateReviewAlignment(step);
        };

        const deleteDetailAndJumpNext = async () => {
            if (reviewDialogSource.value === 'block') {
                deleteBlockAndJumpNext()
                return;
            }
            if (reviewDialogSource.value === 'issue') {
//                ElMessage.info('issue')
//                await deleteSelectedIssue()
                return;
            }
            deleteAlignmentAndJumpNext();
        };

        /***********************
         * 监听器
         ***********************/
        // 监听选项卡切换，当切换到需求反生成选项卡时自动发送请求
        watch(activeReviewTab, (newTab, oldTab) => {
            if (newTab === 'requirement-reverse' && selectedReviewAlignment.value) {
                loadReverseRequirementCache(selectedReviewAlignment.value);
            }
        });

        // 监听问题单详情弹窗关闭事件，重置选项卡到第一个选项
        watch(showReviewDialog, (newValue, oldValue) => {
            if (oldValue === true && newValue === false) {
                // 弹窗从打开状态变为关闭状态，重置选项卡
                activeReviewTab.value = 'issues';
                reverseRequestSeq += 1;
                isGeneratingReverse.value = false;
                clearReverseRequirementState();
                resetReviewDialogNavigationContext();
            }
        });

        // ============================================================
        // [RAG 模块] 知识库管理逻辑
        // ============================================================

        // --- 1. 状态定义 ---
        const showCreateKBDialog = ref(false); // 新建弹窗显示状态
        const isBuildingKB = ref(false);       // 构建按钮Loading状态
        
        // 新建表单数据
        const kbCreationForm = ref({
            name: '',
            type: 'rule', // 默认选中'编程规则'
            file: null,
            fileName: ''
        });

        // ============================================================
        // 知识库审查与入库逻辑
        // ============================================================
        const showImportReviewDialog = ref(false);
        const importStep = ref(0);
        const importDocType = ref('issue');
        
        // 文件源相关
        const fileSourceMode = ref('server'); // 'server' or 'local'
        const serverFileList = ref([]);
        const selectedServerFile = ref('');
        const importFileList = ref([]); // 本地上传文件列表

        // 审查相关
        const previewTableData = ref([]);
        const selectedReviewItems = ref([]);
        const targetKbName = ref('');

        const importMode = ref('new');
        const selectedExistingKb = ref('');

        // 计算属性：当前类型可用于追加的知识库
        const existingKbsForAppend = computed(() => {
            let targetType = importDocType.value === 'history_align' ? 'align' : importDocType.value;
            return kbAppList.value.filter(kb => kb.type === targetType);
        });

        // 去除空格
        watch(targetKbName, (newVal) => {
            if (newVal && newVal.indexOf(' ') !== -1) {
                targetKbName.value = newVal.replace(/\s+/g, '');
            }
        });
        
        // 状态
        const isUploading = ref(false);
        const isCommitting = ref(false);
        const reviewTableRef = ref(null);

        // 详情弹窗
        const showDetailDialog = ref(false);
        const currentDetailItem = ref(null);
        
        // 监听文档类型变化，不再赋予默认硬编码名字，只清空当前输入
        watch(importDocType, (newVal) => {
            targetKbName.value = '';
            selectedExistingKb.value = '';
        }, { immediate: true });

        const loadInitData = async () => {
            if (!isDirectImportMode.value) {
                importStep.value = 0;
                importFileList.value = [];
                previewTableData.value = [];
            }
            await fetchServerFiles(); 
            await fetchKbAppData();
        };
        
        // 获取服务器 testdata 文件列表
        const fetchServerFiles = async () => {
            try {
                const res = await axios.get('/api/list-testdata');
                if (res.data.status === 'success') {
                    serverFileList.value = res.data.files;
                }
            } catch (e) { console.error(e); }
        };

        // 2. 本地文件选择回调
        const handleImportFileChange = (file, fileList) => {
            if (fileList.length > 1) fileList.splice(0, 1);
            importFileList.value = fileList;
        };

        // 3. 开始解析
        const startPreview = async () => {
            const formData = new FormData();
            formData.append('doc_type', importDocType.value);
            
            if (fileSourceMode.value === 'server') {
                if (!selectedServerFile.value) {
                    ElMessage.warning('请选择一个服务器文件');
                    return;
                }
                formData.append('use_server_file', 'true');
                formData.append('filename', selectedServerFile.value);
            } else {
                if (importFileList.value.length === 0) {
                    ElMessage.warning('请先选择本地文件');
                    return;
                }
                formData.append('use_server_file', 'false');
                formData.append('file', importFileList.value[0].raw);
            }
            
            isUploading.value = true;
            try {
                const response = await axios.post('/preview', formData, {
                    headers: { 'Content-Type': 'multipart/form-data' }
                });

                if (response.data.status === 'success') {
                    previewTableData.value = response.data.data;
                    
                    if (previewTableData.value.length === 0) {
                        ElMessage.warning("未解析到有效数据，请检查文档格式或选择正确的文档类型");
                    } else {
                        importStep.value = 1; 
                        // 自动全选
                        await nextTick();
                        if (reviewTableRef.value) {
                            reviewTableRef.value.toggleAllSelection();
                        }
                    }
                } else {
                    ElMessage.error(`解析失败: ${response.data.message}`);
                }
            } catch (error) {
                console.error(error);
                ElMessage.error('请求发生错误');
            } finally {
                isUploading.value = false;
            }
        };

        // 4. 查看详情
        const viewDetail = (row) => {
            currentDetailItem.value = row;
            showDetailDialog.value = true;
        };

        // 5. 提交入库
        const handleReviewSelectionChange = (val) => {
            selectedReviewItems.value = val;
        };

        const submitToKb = async () => {
            let finalKbName = '';
            
            if (importMode.value === 'new') {
                if (!targetKbName.value) {
                    ElMessage.warning('请输入新知识库名称');
                    return;
                }
                finalKbName = targetKbName.value;
            } else {
                if (!selectedExistingKb.value) {
                    ElMessage.warning('请选择要追加的知识库');
                    return;
                }
                finalKbName = selectedExistingKb.value;
            }

            isCommitting.value = true;
            try {
                // 调用新增加的独立 API，专门处理项目视图下的内存条目入库
                const response = await axios.post('/api/rag/add_items', {
                    kbName: finalKbName,
                    kbType: importDocType.value,
                    append: importMode.value === 'append',
                    items: selectedReviewItems.value, // 前端选中的条目数组
                    projectPath: projectPath.value
                });

                if (response.data.status === 'success') {
                    ElMessage.success(response.data.message || '入库成功！');
                    showImportReviewDialog.value = false;
                    // 刷新左侧边栏弹窗中的知识库列表
                    await fetchKbAppData(); 
                } else {
                    ElMessage.error(`入库失败: ${response.data.message}`);
                }
            } catch (error) {
                ElMessage.error('入库请求出错');
                console.error(error);
            } finally {
                isCommitting.value = false;
            }
        };
        
        // 标记是否为“直接导入模式”（用于隐藏文件上传步骤）
        const isDirectImportMode = ref(false);

        /**
         * 通用函数：将内存数据填入审查弹窗
         * @param {Array} rawDataList - 待入库的数据列表
         * @param {String} dataType - 数据类型 ('history_align' | 'issue' | 'rule')
         */
        const openReviewDialogWithData = async (rawDataList, dataType) => {
            if (!rawDataList || rawDataList.length === 0) {
                ElMessage.warning('没有有效数据可供入库');
                return;
            }

            await fetchKbAppData();

            // 1. 开启直接模式
            isDirectImportMode.value = true;
            importDocType.value = dataType; // 设置类型，会自动触发 targetKbName 的 watch 更新

            // 2. 格式化数据（适配表格显示）
            const formattedData = rawDataList.map(item => {
                let id = item.id || `auto_${Date.now()}`;
                let summary = '';
                let content = '';

                if (dataType === 'history_align') {
                    // === 格式化：对齐结果 ===
                    summary = item.name || '未命名对齐项';
                    // 拼接 Doc + Code 作为检索内容
                    const docText = (item.docRanges || []).map(r => r.content).join('\n');
                    const codeText = (item.codeRanges || []).map(r => r.content).join('\n');
                    content = `【需求描述】\n${docText}\n\n【实现代码】\n${codeText}`;
                } 
                else if (dataType === 'issue') {
                    // === 格式化：问题单 ===
                    id = item.id || `issue_${Date.now()}`;
                    summary = item.summary || item.title || '审查发现的问题';
                    // 构造标准的问题单内容格式
                    content = item.content || item.description || '';
                    if (!content && item.review_comments) {
                         content = `【问题描述】\n${item.review_comments}\n\n【关联对齐项】\n${item.name || '未知'}`;
                    }
                }

                return {
                    id: id,
                    summary: summary.substring(0, 80) + (summary.length > 80 ? '...' : ''),
                    content: content,
                    full_data: item, // 保留原始数据
                    type: dataType === 'history_align' ? '历史对齐' : '问题单'
                };
            });

            // 3. 填充数据并跳转
            previewTableData.value = formattedData;
            importStep.value = 1;
            showImportReviewDialog.value = true;

            nextTick(() => {
                if (reviewTableRef.value) {
                    reviewTableRef.value.toggleAllSelection();
                }
            });
        };

        // --- 按钮事件 1：对齐结果入库 ---
        const addAlignmentToKB = async () => {
            if (!selectedReviewAlignment.value) return;
            await openReviewDialogWithData([selectedReviewAlignment.value], 'history_align');
        };

        // --- 按钮事件 2：问题单入库 (支持多条) ---
        const addIssueToKB = async () => {
            const item = selectedReviewAlignment.value;
            if (!item) return;
            
            // 尝试获取该对齐项下所有的已生成问题单
            const existingIssues = getIssuesByAlignmentId(item.id);
            let targetIssuesList = [];

            if (existingIssues && existingIssues.length > 0) {
                // 【修改点】Case A: 遍历所有问题单，全部加入列表
                targetIssuesList = existingIssues.map(issue => ({
                    // 构造符合入库弹窗的数据结构
                    id: issue.displayId || `issue_${Date.now()}_${Math.random().toString(36).substr(2, 5)}`,
                    summary: issue.summary,
                    content: issue.description, // 使用问题单里的描述作为主要内容
                    
                    // 构造 full_data (用于 metadata)
                    desc: issue.description,
                    opinion: '待人工处理',
                    trace_id: item.id,
                    severity: issue.level,
                    status: issue.status
                }));
            } else {
                // Case B: 没有现成的问题单，使用审查意见构造一个默认的
                targetIssuesList.push({
                    id: `issue_${item.id}`,
                    summary: `审查问题: ${item.name || '未知需求'}`,
                    content: item.review_comments 
                            ? `【审查意见】\n${item.review_comments}` 
                            : `【问题描述】\n(请在此处补充详细问题描述...)\n\n【关联对齐项】\n${item.name || '未知'}`,
                    desc: item.review_comments || '',
                    opinion: '待处理',
                    trace_id: item.id
                });
            }

            // 打开入库弹窗，传入所有问题单
            await openReviewDialogWithData(targetIssuesList, 'issue');
        };
        const openHistoryExportDialog = async () => {
            showHistoryExportDialog.value = true;
            await loadTasks()
            // 轮询
            startIssuesPolling()
        }

        const loadTasks = async () => {
            try {
                const response = await axios.get('/project/export-tasks', {
                    params: { project_id: getProjectId() }
                })
                if (response.data.status === 'success') {
                    exportTasks.value = response.data.data || []
                }
            } catch (error) {
                console.log('加载导出记录失败', error)
            }
        }

        const startIssuesPolling = () => {
            if (pollTimerIssues.value) return

            // 检查列表里有没有 pending/processing
            const hasProcessing = exportTasks.value.some(t => t.status === 'pending' || t.status === 'processing')

            if (!hasProcessing){
                return
            }

            // 开始轮询

            pollTimerIssues.value = setInterval(async () => {
                try {
                    const response = await axios.get('/project/export-tasks', {
                        params: { project_id: getProjectId() }
                    })

                    if (response.data.status !== 'success') return

                    // 用task_id 做key，更新现有列表
                    const latestMap = {}
                    response.data.data.forEach(t => {
                        latestMap[t.task_id] = t
                    })

                    let stillProcessing = false

                    exportTasks.value.forEach((task, index) => {
                        const latest = latestMap[task.task_id]
                        if (latest) {
                            // 状态发生变化时提示
                            if (task.status !== 'success' && latest.status === 'success') {
                                ElMessage.success('导出任务完成')
                            } else if (task.status !== 'failure' && latest.status === 'failure') {
                                ElMessage.error('导出失败: ' + (latest.error_msg || '未知错误'))
                            }

                            // 更新数据
                            exportTasks.value[index] = {
                                ...task,
                                status: latest.status,
                                filename: latest.filename,
                                error_msg: latest.error_msg,
                                completed_at: latest.completed_at
                            }
                        }
                        // 检查这条任务是否还在进行中
                        if (
                            exportTasks.value[index].status === 'pending' ||
                            exportTasks.value[index].status === 'processing'
                        ) {
                            stillProcessing = true
                        }
                    })

                    // 全部完成，停止轮询
                    if (!stillProcessing) {
                        stopIssuesPolling()
                        ElMessage.success('所有导出任务已完成')
                    }

                } catch (error) {
                    ElMessageBox.alert('网络发生波动，请重新发起任务!', '提示', {
                            confirmButtonText: '知道了',
                            type: 'error'
                    });
                }
            }, 2000)
        }

        const stopIssuesPolling = () => {
            if (pollTimerIssues.value) {
                clearInterval(pollTimerIssues.value)
                pollTimerIssues.value = null
            }
        }

        const IssuesDialogClose = () => {
            stopIssuesPolling()
            showHistoryExportDialog.value = false
        }

        const IssuesHistoryRefresh = async () => {
            isRefreshing.value = true
            await loadTasks()
            isRefreshing.value = false
        }

        // ========== 权限 & 徽标 ==========
        const isAdmin = ref(false);
        const pendingCount = ref(0);
        const initAdmin = async () => {
          // 按你项目实际改：localStorage / cookie / 接口 获取角色
          try {
            const res = await axios.get('/login/current_user');
            if (res.data.code === 200) {
              isAdmin.value = res.data.data.role === 'admin';
              const savedModel = res.data.data.default_model_key || 'modelA';
              selectModel.value = savedModel;
              activeModel.value = savedModel;
              currentUserID.value = res.data.data.user_id;
              try {
                const res = await axios.post('/api/select-model', { model: savedModel, type: "init" });
                modelList.value = res.data.data
              } catch (e) {
                // 静默失败，保留 UI 默认值
              }
            }
          } catch (e) {
            // 静默失败
          }
        };

        const fetchPendingCount = async () => {
          if (!isAdmin.value) return;
          try {
            const res = await axios.get('/api/feedback/pending_count');
            if (res.data.code === 200) {
              pendingCount.value = res.data.data.count;
            }
          } catch (e) {
            // 静默失败
          }
        };

        // ========== 反馈提交弹窗 ==========
        const feedbackVisible = ref(false);
        const formRef = ref();
        const submitting = ref(false);
        const form = ref({
          title: '',
          feedback_type: 1,
          expect_resolve_time: '',
          content: ''
        });

        const rules = {
          title: [
            { required: true, message: '请输入反馈标题', trigger: 'blur' },
            { min: 2, max: 50, message: '长度在 2 到 50 个字符', trigger: 'blur' }
          ],
          feedback_type: [
            { required: true, message: '请选择反馈类型', trigger: 'change' }
          ],
          content: [
            { required: true, message: '请输入反馈内容', trigger: 'blur' },
            { min: 5, message: '内容至少 5 个字符', trigger: 'blur' }
          ]
        };

        const disabledDate = (time) => {
          return time.getTime() < Date.now() - 86400000;
        };

        const openFeedbackDialog = () => {
          feedbackVisible.value = true;
          form.value = { title: '', feedback_type: 1, expect_resolve_time: '', content: '' };
          setTimeout(() => formRef.value?.resetFields(), 0);
        };

        const handleSubmit = async () => {
          const valid = await formRef.value.validate().catch(() => false);
          if (!valid) return;

          submitting.value = true;
          try {
            const res = await axios.post('/api/feedback/submit', form.value);
            if (res.data.code === 200) {
              ElMessage.success('反馈提交成功，我们会尽快处理！');
              feedbackVisible.value = false;
              form.value = { title: '', feedback_type: 1, expect_resolve_time: '', content: '' };
            } else {
              ElMessage.error(res.data.msg || '提交失败');
            }
          } catch (err) {
            ElMessage.error(err.response?.data?.msg || '网络错误');
          } finally {
            submitting.value = false;
          }
        };

        // ========== 反馈列表弹窗 ==========
        const feedbackListVisible = ref(false);
        const loading = ref(false);
        const tableData = ref([]);
        const total = ref(0);
        const query = ref({
          page: 1,
          page_size: 10,
          feedback_type: null,
          status: null
        });

        const statusTagType = (status) => {
          const map = { 0: 'warning', 1: 'success', 2: 'info' };
          return map[status] || 'info';
        };

        const openFeedbackList = () => {
          feedbackListVisible.value = true;
          query.value.page = 1;
          fetchList();
        };

        // 模型选择下拉框
        const selectModel = ref('modelA')
        const activeModel = ref('modelA')
        const loadingModel = ref(false)
        const modelList = ref([])

        const onModelChange = async (value) => {
            if (value === activeModel.value){
                return
            }

            if (loadingModel.value) return

            loadingModel.value = true
            try {
                const res = await axios.post('/api/select-model', { model: value });
                modelList.value = res.data.data
                activeModel.value = value;
            } catch{
                selectModel.value = activeModel.value;
                ElMessage.error('设置模型失败');
            } finally {
                loadingModel.value = false;
            }
        };

        // ********************操作日志弹窗********************
        // 弹窗显隐
        const logDialogVisible = ref(false);
        // 表格数据 & 加载状态
        const logLoading = ref(false);
        const logList = ref([]);
        const logTotal = ref(0);
        // 分页参数
        const logPage = ref(1);
        const logPageSize = ref(10);
        const logSortField = ref('created_at');
        const logSortOrder = ref('desc');
        // 筛选参数
        const logOperationType = ref(null);
        const logModelKey = ref(null);

        const openLogDialog = () => {
            logDialogVisible.value = true;
            fetchLogList();

            // 测试用
            // feedbackListVisible.value = true;

        };

        const fetchLogList = async () => {
            logLoading.value = true;
            try {
                const res = await axios.get('/api/user_log/user_operation_logs', { params: { page: logPage.value, page_size: logPageSize.value, sort_field: logSortField.value, sort_order: logSortOrder.value, operation_type: logOperationType.value, model_key: logModelKey.value } });
                if (res.data.code === 200) {
                    logList.value = res.data.data.list;
                    logTotal.value = res.data.data.total;
                }
            } catch (err) {
                ElMessage.error('获取操作日志失败');
            } finally {
                logLoading.value = false;
            }
        };


        const handleLogSortChange = (column) => {
            logSortField.value = column.prop;
            // Element Plus 排序顺序：ascending / descending / null
            if (column.order === 'ascending') {
                logSortField.value = column.prop;
                logSortOrder.value = 'asc';
            } else if (column.order === 'descending') {
                logSortField.value = column.prop;
                logSortOrder.value = 'desc';
            } else {
                // 取消排序时恢复默认排序
                logSortField.value = 'created_at';
                logSortOrder.value = 'desc';
            }
            // 排序变化时回到第一页
            logPage.value = 1;
            fetchLogList();
        };
        
        // 对话框关闭事件（可选，用于刷新其他数据）
        const handleLogDialogClosed = () => {
            // 例如刷新未读日志数量
            // fetchLogSummary();
        };
  

        const handleLogPageChange = (page) => {
            logPage.value = page;
            fetchLogList();
        };
        
        const fetchList = async () => {
          loading.value = true;
          try {
            const res = await axios.get('/api/feedback/list', { params: query.value });
            if (res.data.code === 200) {
              tableData.value = res.data.data.list;
              total.value = res.data.data.total;
            }
          } catch (err) {
            ElMessage.error('获取列表失败');
          } finally {
            loading.value = false;
          }
        };

        const handleStatusChange = async (row, status) => {
          try {
            await ElMessageBox.confirm('确定要变更该反馈状态吗？', '提示', { type: 'warning', confirmButtonText: '确定', cancelButtonText: '取消'});
            const res = await axios.post('/api/feedback/update_status', { id: row.id, status });
            if (res.data.code === 200) {
              ElMessage.success('状态更新成功');
              fetchList();
            } else {
              ElMessage.error(res.data.msg);
            }
          } catch {
            // 取消
          }
        };

        // c/c++ 手动对齐的时候是否自动加入.h头文件
        const STORAGE_PREFIX = 'app';
        const cache = new Map();
        const currentUserID = ref(-1);
        const isCPPPrCFileBool =ref(true);

        const readStorage = (key, defaultValue) => {
            try {
                const raw = localStorage.getItem(key);
                return raw === null ? defaultValue : JSON.parse(raw);
            } catch {
                return defaultValue;
            }
        };

        const writeStorage = (key, val) => {
            try {
                localStorage.setItem(key, JSON.stringify(val));
            } catch {
                // 忽略写入失败
            }
        };

        const usePersistentSwitch = (storageKey, defaultValue = false) => {
            const key = STORAGE_PREFIX + storageKey;

            if (cache.has(key)) return cache.get(key);

            const value = ref(readStorage(key, defaultValue));

            let syncing = false;

            watch(
              value,
              (val) => {
                  if (syncing) return;
                  writeStorage(key, val);
              },
              {flush: 'sync'}
            );

            value.refresh = () => {
              const latest = readStorage(key, defaultValue);
              if (latest === value.value) return;
              syncing = true;
              value.value = latest;
              syncing = false;
            }

            if (typeof window !== 'undefined') {
              window.addEventListener('storage', (e) => {
                  if (e.key !== key) return;
                  value.refresh();
              });
            }

            cache.set(key, value);
            return value;
        };

        const CPP_EXTENSIONS = new Set([
            '.c', '.h',
            '.cpp', '.cc', '.cxx', '.c++',
            '.hpp', '.hh', '.hxx', '.h++',
            '.inl', '.ipp', '.ixx', '.cppm',
            '.tcc', '.tpp',
        ]);

        const isCPPPrCFile = () => {
            const fileName = selectedCodeFile.value
            const index = fileName.lastIndexOf('.')
            if (index === -1) return false;

            const ext = fileName.slice(index).toLowerCase();
            return CPP_EXTENSIONS.has(ext);
        };

        watch(showCodeSelectionDialog, (open) => {
            isCPPPrCFileBool.value = isCPPPrCFile();
            if (open) autoAddHeadFile.refresh();
        });

        const autoAddHeadFile = usePersistentSwitch('autoAddHeadFile', false);

        // ================= 手动对齐 =================
        // project_id：改成你页面上实际的项目 id 变量，没有就固定 1
        const alignProjectId = getProjectId();
        // 项目路径：保存/修改时传给后端，用于计算 codeRanges 的 start/end 偏移
        const alignProjectPath = new URLSearchParams(location.search).get('path') || '';
        // 从手动对齐弹窗打开"添加代码到对齐关系"时，隐藏操作面板
        const codeSelectionHideOpPanel = ref(false);

        const alignDialogVisible = ref(false);
        const alignSaving = ref(false);
        const alignTreeRef = ref(null);

        // ---- 左栏：需求块列表 ----
        const alignReqList = ref([]);
        const alignReqTotal = ref(0);
        const alignReqPage = ref(1);
        const alignReqLoading = ref(false);
        const alignSelectedReqIds = ref([]); // 当前选中的需求块 id

        // ---- 中栏：对齐记录列表 ----
        const alignRecordList = ref([]);
        const alignRecordTotal = ref(0);
        const alignRecordPage = ref(1);
        const alignRecordLoading = ref(false);
        const activeAlignRecordId = ref(null); // 当前点击的对齐记录 id
        const alignRecordCheckedIds = ref([]); // 多选删除：勾选的对齐记录 id 数组

        // ---- 右栏：代码树 ----
        const alignTreeLoading = ref(false);
        const alignFileChildrenMap = reactive({}); // 文件 -> 子节点缓存

        // ---- 调用图关联扩展 ----
        const alignExpandCallGraph = ref(false);
        const alignCallGraphDepth = ref(1); // 调用图扩展深度（1~8，默认 1 = 只带直接关联）

        const openManualAlign = () => {
          alignSelectedReqIds.value = [];
          activeAlignRecordId.value = null;
          alignReqPage.value = 1;
          alignRecordPage.value = 1;
          alignDialogVisible.value = true; // @open 里统一加载
          alignOriginalCodeIds.value = [];
          alignExpandCallGraph.value = false;
          alignCallGraphDepth.value = 1;
        };

        // 弹窗打开时加载需求列表 + 对齐记录（代码树 lazy 自动加载一级文件）
        const loadAlignData = async () => {
          await loadAlignmentList();
          loadAlignReqList();
        };

        // ---- 接口1：需求块列表 ----
        // locateDocId 可选：传了就带 doc_block_id 参数，后端返回其所在页（B 方案）
        const loadAlignReqList = async (locateDocId) => {
          alignReqLoading.value = true;
          try {
            const params = {
              project_id: alignProjectId,
              page: alignReqPage.value,
              page_size: 20,
            };
            if (locateDocId != null) params.doc_block_id = locateDocId;
            const res = await axios.get('/api/alignment/doc_blocks', { params });
            if (res.data.code !== 0) throw new Error(res.data.msg || '接口返回异常');
            const data = res.data.data;
            alignReqList.value = (data.list || []).slice().sort((a, b) => {
              const isEn = (n) => /^[A-Za-z]/.test((n || '').trim()) ? 0 : 1;
              const g = isEn(a.name) - isEn(b.name);
              if (g !== 0) return g;
              return (a.name || '').localeCompare(b.name || '', 'zh-Hans-CN');
            });
            alignReqTotal.value = data.total || 0;
            alignReqPage.value = data.page; // 定位时后端返回的是实际页码，同步分页器
          } catch (e) {
            ElementPlus.ElMessage.error('加载需求块失败：' + e.message);
          } finally {
            alignReqLoading.value = false;
          }
        };

        // ---- 新增接口：对齐记录列表 ----
        const loadAlignmentList = async () => {
          alignRecordLoading.value = true;
          try {
            const res = await axios.get('/api/alignment/alignments', {
              params: { project_id: alignProjectId, page: alignRecordPage.value, page_size: 20 },
            });
            if (res.data.code !== 0) throw new Error(res.data.msg || '接口返回异常');
            alignRecordList.value = res.data.data.list || [];
            alignRecordTotal.value = res.data.data.total || 0;
          } catch (e) {
            ElementPlus.ElMessage.error('加载对齐记录失败：' + e.message);
          } finally {
            alignRecordLoading.value = false;
          }
        };

        // ---- 接口3：拉取某文件下代码块（带缓存） ----
        const fetchAlignFileBlocks = async (file) => {
          if (alignFileChildrenMap[file]) return alignFileChildrenMap[file];
          const res = await axios.get('/api/alignment/code_blocks', {
            params: { project_id: alignProjectId, file, page: 1, page_size: 100 },
          });
          if (res.data.code !== 0) throw new Error(res.data.msg || '接口返回异常');
          const nodes = (res.data.data.list || []).map(b => ({
            id: b.id, // code_blocks.id，与 code_ids 对应
            file,
            label: b.name || `代码块 ${b.id}`,
            type: b.type,
            startLine: b.startLine,
            endLine: b.endLine,
            aligned: b.aligned,
            isLeaf: true,
          }));
          alignFileChildrenMap[file] = nodes;
          return nodes;
        };

        // ---- 接口2/3：代码树懒加载 ----
        const loadAlignCodeNode = async (node, resolve) => {
          if (node.level === 0) {
            alignTreeLoading.value = true;
            try {
              const res = await axios.get('/api/alignment/code_files', {
                params: { project_id: alignProjectId },
              });
              if (res.data.code !== 0) throw new Error(res.data.msg || '接口返回异常');
              resolve((res.data.data || []).map(f => ({
                id: 'file_' + f.file,
                label: f.file,
                count: f.count,
                isFile: true,
                file: f.file,
              })));
            } catch (e) {
              ElementPlus.ElMessage.error('加载代码文件失败：' + e.message);
              resolve([]);
            } finally {
              alignTreeLoading.value = false;
            }
            return;
          }
          if (node.data && node.data.isFile) {
            try {
              resolve(await fetchAlignFileBlocks(node.data.file));
            } catch (e) {
              ElementPlus.ElMessage.error('加载代码块失败：' + e.message);
              resolve([]);
            }
            return;
          }
          resolve([]);
        };
        // 点需求快：修改模式下标记 需求变更了
        const alignReqChanged = ref(false);
        const alignOriginalCodeIds = ref([]); // 修改模式时的原始 code_ids
        // ---- 点击需求块：仅单选（不再触发反选，需求与代码互不联动） ----
        const handleAlignReqClick = (req) => {
          alignSelectedReqIds.value = [req.id];
          if (activeAlignRecordId.value) alignReqChanged.value = true;
        };

        // ---- 点击对齐块：同时反选需求块和代码块 ----
        const handleAlignRecordClick = async (item) => {
          // 再点一次当前激活的对齐块: 取消选中, 退回新增模式
          if (activeAlignRecordId.value === item.id) {
            activeAlignRecordId.value = null;
            alignOriginalCodeIds.value = [];
            alignSelectedReqIds.value = [];
            alignTreeRef.value && alignTreeRef.value.setCheckedKeys([]);
            return
          }
          alignReqChanged.value = false;  // 刚进修改模式，需求还没动

          activeAlignRecordId.value = item.id;
          const docIds = item.doc_block_ids || [];
          alignSelectedReqIds.value = [...docIds];
          alignOriginalCodeIds.value = [...(item.code_ids || [])];

          // 定位跳页: 用第一个需求块定位到它所在页
          // (多个需求块可能跨页，当前页的都会高亮， 不在的翻页后看不到高亮是正常的)
          if (docIds.length) {
            loadAlignReqList(docIds[0]);
          }

          // 1) 反选需求：带 doc_block_id 调接口1，后端返回所在页，同步分页并高亮
          if (item.doc_block_id != null) {
            loadAlignReqList(item.doc_block_id);
          }

          // 2) 反选代码树：locate 定位文件，展开 + 勾选
          const tree = alignTreeRef.value;
          if (!item.code_ids || !item.code_ids.length) {
            tree && tree.setCheckedKeys([]);
            return;
          }
          try {
            const res = await axios.post('/api/alignment/locate', { code_ids: item.code_ids });
            if (res.data.code !== 0) throw new Error(res.data.msg || '接口返回异常');
            const locateMap = res.data.data || {}; // { 文件名: [code_id...] }
            const files = Object.keys(locateMap);
            if (!files.length) return;
            // 未加载的文件先拉取子节点
            for (const file of files) {
              await fetchAlignFileBlocks(file);
            }
            // 展开文件节点（未加载过的节点展开时 lazy load 会命中缓存）
            files.forEach(f => {
              const node = tree.getNode('file_' + f);
              if (node && !node.expanded) node.expand();
            });
            await nextTick();
            await new Promise(r => setTimeout(r, 50)); // 等懒加载子节点挂载
            tree.setCheckedKeys(files.flatMap(f => locateMap[f]));
          } catch (e) {
            ElementPlus.ElMessage.error('定位代码块失败：' + e.message);
          }
        };

        // 清空树选中
        const clearAlignSelection = () => {
          activeAlignRecordId.value = null;
          alignOriginalCodeIds.value = [];
          alignTreeRef.value && alignTreeRef.value.setCheckedKeys([]);
        };

        // ---- 确定：保存对齐 ----
        const confirmManualAlign = async () => {
          const docIds = alignSelectedReqIds.value;
          if (!docIds.length) {
            ElementPlus.ElMessage.warning('请选择一个需求块');
            return;
          }

          const checkedNodes = alignTreeRef.value.getCheckedNodes(false) || [];
          const codeIdSet = new Set();
          try {
            for (const n of checkedNodes) {
              if (n.isFile) {
                const children = await fetchAlignFileBlocks(n.file); // 有缓存，未加载才发请求
                children.forEach(c => codeIdSet.add(c.id));
              } else if (n.isLeaf) {
                codeIdSet.add(n.id);
              }
            }
          } catch (e) {
            ElementPlus.ElMessage.error('加载代码块失败: ' + e.message);
            return;
          }
          const codeIds = [...codeIdSet];
          if (!codeIds.length) {
            ElementPlus.ElMessage.warning('请选择至少一个代码块');
            return;
          }


          alignSaving.value = true;
          try {
            let expandAdded = 0;
            if (activeAlignRecordId.value) {
              const codeChanged = JSON.stringify([...alignOriginalCodeIds.value].sort()) !== JSON.stringify([...codeIds].sort());

              const payload = {
                id: activeAlignRecordId.value,
                project_id: alignProjectId,
                path: alignProjectPath,
                code_ids: codeIds,
                code_changed: codeChanged,
                expand_call_graph: alignExpandCallGraph.value,
                call_graph_depth: alignCallGraphDepth.value
              }
              if (alignReqChanged.value) payload.doc_block_ids = docIds; // 变更了才带
              // 修改已有对齐
              const res = await axios.post('/api/alignment/update', payload);
              if (res.data.code !== 0) throw new Error(res.data.msg || '接口返回异常');
              expandAdded = res.data.data?.expand_added || 0;
            } else {
              // 新增对齐
              const res = await axios.post('/api/alignment/save', {
                project_id: alignProjectId,
                path: alignProjectPath,
                doc_block_id: docIds[0],
                code_ids: codeIds,
                expand_call_graph: alignExpandCallGraph.value,
                call_graph_depth: alignCallGraphDepth.value
              });
              if (res.data.code !== 0) throw new Error(res.data.msg || '接口返回异常');
              expandAdded = res.data.data?.expand_added || 0;
            }
            ElementPlus.ElMessage.success(activeAlignRecordId.value ? '修改成功' : '对齐成功');
            // 新增成功后情况两侧选中状态，避免残留到下一次操作
            alignSelectedReqIds.value = [];
            alignTreeRef.value && alignTreeRef.value.setCheckedKeys([]);
            // alignDialogVisible.value = false;
            await loadAlignmentList();
          } catch (e) {
            ElementPlus.ElMessage.error('操作失败：' + e.message);
          } finally {
            alignSaving.value = false;
          }
        };

        // ---- 多选删除：勾选切换 ----
        const toggleAlignRecordCheck = (id) => {
          const idx = alignRecordCheckedIds.value.indexOf(id);
          if (idx >= 0) alignRecordCheckedIds.value.splice(idx, 1);
          else alignRecordCheckedIds.value.push(id);
        };

        // ---- 多选删除：批量删除勾选的对齐记录 ----
        const batchDeleteAlignRecords = async () => {
          const ids = [...alignRecordCheckedIds.value];
          if (!ids.length) {
            ElementPlus.ElMessage.warning('请先勾选要删除的对齐记录');
            return;
          }
          try {
            await ElementPlus.ElMessageBox.confirm(`确认删除选中的 ${ids.length} 条对齐记录吗？`, '提示', { type: 'warning' });
          } catch { return; } // 用户取消
          try {
            const res = await axios.post('/api/alignment/batch_delete', {
              ids,
              project_id: alignProjectId,
            });
            if (res.data.code !== 0) throw new Error(res.data.msg || '接口返回异常');
            ElementPlus.ElMessage.success(`已删除 ${res.data.data?.deleted ?? ids.length} 条对齐记录`);
            // 正在修改的记录被一起删掉时，退出修改模式
            if (activeAlignRecordId.value && ids.includes(activeAlignRecordId.value)) {
              activeAlignRecordId.value = null;
              alignReqChanged.value = false;
              alignOriginalCodeIds.value = [];
            }
            alignRecordCheckedIds.value = [];
            loadAlignmentList();  // 刷新对齐列表
            loadAlignReqList();   // 刷新需求列表状态
          } catch (e) {
            ElementPlus.ElMessage.error('批量删除失败：' + e.message);
          }
        };

        const deleteAlignRecord = async (item) => {
          try {
            await ElementPlus.ElMessageBox.confirm('确认删除这条对齐记录吗？', '提示', { type: 'warning' });
          } catch { return; } // 用户取消
          try {
            const res = await axios.post('/api/alignment/delete', {
              id: item.id,
              project_id: alignProjectId,
            });
            if (res.data.code !== 0) throw new Error(res.data.msg || '接口返回异常');
            ElementPlus.ElMessage.success('删除成功');
            if (activeAlignRecordId.value === item.id) {
              activeAlignRecordId.value = null;
              alignOriginalCodeIds.value = [];
            }

            loadAlignmentList();  // 刷新对齐列表
            loadAlignReqList();   // 刷新需求列表状态
          } catch (e) {
            ElementPlus.ElMessage.error('删除失败：' + e.message);
          }
        };

        // ================= 需求详情（Markdown 查看） =================
        const reqDetailVisible = ref(false);
        const reqDetailLoading = ref(false);
        const reqDetailData = ref({});
        const reqDetailHtml = ref('');

        const openReqDetail = async (req) => {
          reqDetailVisible.value = true;
          reqDetailLoading.value = true;
          reqDetailData.value = req; // 先用列表里的数据撑标题，content 拉回来再渲染
          reqDetailHtml.value = '';
          try {
            const res = await axios.get('/api/alignment/doc_block_detail', {
              params: { project_id: alignProjectId, doc_block_id: req.id },
            });
            if (res.data.code !== 0) throw new Error(res.data.msg || '接口返回异常');
            reqDetailData.value = res.data.data;
            // 详情与工作台共享同一个 AST 渲染核心。
            reqDetailHtml.value = renderMarkdownWithLatex(res.data.data.content || '（暂无内容）');
          } catch (e) {
            ElementPlus.ElMessage.error('加载需求详情失败：' + e.message);
            reqDetailVisible.value = false;
          } finally {
            reqDetailLoading.value = false;
          }
        };

        // ---- 从代码树打开"添加代码到对齐关系"弹窗 ----
        // 选中方式：右栏代码树勾选——文件节点 = 整个文件；代码块 = 同文件内合并为连续区间。
        // 构造与鼠标划选一致的 selectionPayload，之后复用现有 prepareCodeSelectionDialog，
        // 弹窗内后续操作与划选 / 右键"选中整个文件"完全一致。

        const openCodeSelectionFromAlignTree = async () => {
          const tree = alignTreeRef.value;
          if (!tree) return;
          const checked = tree.getCheckedNodes(false) || []; // 含文件节点（勾选文件时子节点会级联全选）
          if (!checked.length) {
            ElementPlus.ElMessage.warning('请先勾选一个代码文件或文件下的代码块');
            return;
          }
          const fileNodes = checked.filter(n => n.isFile);
          const leafNodes = checked.filter(n => n.isLeaf);

          // 限定同一文件（payload 是单文件单区间结构）
          const files = [...new Set([...fileNodes.map(n => n.file), ...leafNodes.map(n => n.file)])];
          if (files.length !== 1) {
            ElementPlus.ElMessage.warning('一次只能选择一个文件内的代码块');
            return;
          }
          const file = files[0];

          try {
            const content = await fetchWholeCodeContent(file);
            if (!content.trim()) {
              ElementPlus.ElMessage.warning('文件内容为空');
              return;
            }
            const lineCount = content.endsWith('\n')
              ? content.split('\n').length - 1
              : content.split('\n').length;

            let payload;
            if (fileNodes.length) {
              // 勾了文件节点 = 整个文件（口径与右键"选中整个文件"一致）
              payload = {
                type: 'code',
                documentId: file, // 与现有弹窗的 documentId 口径（文件路径）保持一致
                start: 0,
                end: createOffsetIndex(content).length,
                startLine: 1,
                endLine: lineCount,
                content,
              };
            } else {
              // 勾了若干代码块 = 合并为 min(startLine) ~ max(endLine) 的连续区间
              const startLine = Math.min(...leafNodes.map(n => n.startLine));
              const endLine = Math.max(...leafNodes.map(n => n.endLine));
              const offsets = getOffsetsFromLineRange(content, startLine, endLine);
              payload = {
                type: 'code',
                documentId: file,
                start: offsets.start,
                end: offsets.end,
                startLine,
                endLine,
                content: sliceFileSource(content, offsets.start, offsets.end, 'code'),
              };
            }

            // alignDialogVisible.value = false; // 关掉手动对齐弹窗，避免双层弹窗叠着
            codeSelectionHideOpPanel.value = true; // 标记来源是手动对齐弹窗
            await prepareCodeSelectionDialog(payload); // 页面已有函数，之后流程不变
          } catch (e) {
            console.error(e);
            ElementPlus.ElMessage.error('打开对齐弹窗失败：' + e.message);
          }
        };


        /* ================== 一键审查弹窗 ================== */
        const autoReviewVisible = ref(false);       // 弹窗是否显示
        const autoReviewSubmitting = ref(false);   // 是否提交中（防重复点击）

        // 表单状态（默认值严格对齐需求）
        const autoReviewForm = reactive({
            requirementSplit: 'auto',    // 'clear'=清空并分解 | 'auto'=自动分解
            codeSplit: 'auto',           // 固定 'auto'
            alignDirection: 'req2code',  // 'req2code'=需求->代码 | 'code2req'=代码->需求
            includeRelated: false,       // 是否含关联代码块
            relatedDepth: 1,             // 关联层数：1~5
            reviewMode: 'pureCode',   // 'consistency'=文实一致性 | 'pureCode'=纯代码
        });

        // 打开 / 关闭弹窗
        const openAutoReview = () => {
            autoReviewVisible.value = true;
        };
        const closeAutoReview = () => {
            autoReviewVisible.value = false;
        };

        // 关闭后重置表单（绑定 el-dialog 的 @closed）
        const resetAutoReviewForm = () => {
            autoReviewForm.requirementSplit = 'auto';
            autoReviewForm.codeSplit = 'auto';
            autoReviewForm.alignDirection = 'req2code';
            autoReviewForm.includeRelated = false;
            autoReviewForm.relatedDepth = 1;
            autoReviewForm.reviewMode = 'pureCode';
        };

        //等待自动对齐完成
        const waitForCondition = (cond, interval = 2000, timeout = 0) =>
            new Promise((resolve) => {
                    const start = Date.now();
                    const timer = setInterval(() =>{
                        if (cond()) { clearInterval(timer); resolve(true)}
                        else if (timeout && Date.now() - start > timeout) { clearInterval(timer); resolve(false) }
                    }, interval)
            })

        // 点击「确定」：二次确认 -> 依次调用现有的 4 个方法
        const confirmAutoReview = async () => {
            // 1. 二次确认；用户取消则返回，弹窗保持打开
            try {
                await ElMessageBox.confirm(
                    '点击确定后，将依次执行需求分解、代码分解、自动对齐、自动审查，过程中请勿关闭页面。是否继续？',
                    '二次确认',
                    {
                        confirmButtonText: '确定',
                        cancelButtonText: '取消',
                        type: 'warning',
                        closeOnClickModal: false,
                    }
                );
            } catch {
                return; // 用户取消
            }

            // 2. 按勾选依次调用已有的方法（前一个完成再调下一个）
            autoReviewSubmitting.value = true;
            try {
                // ① 需求分解：清空并分解 / 自动分解
                console.log("开始需求分解！")
                if (autoReviewForm.requirementSplit === 'clear') {
                    await handleSplit('clear');
                } else {
                    await handleSplit('auto');
                }

                // ② 代码分解：代码分解
                console.log("开始代码分解！")
                await startAutoCodeSplit(false);

                // ③ 自动对齐：需求→代码 / 代码→需求
                console.log("开始自动对齐！")
                await fetchAlignments();
                alignExpandCallGraph.value = autoReviewForm.includeRelated
                alignCallGraphDepth.value = autoReviewForm.relatedDepth;
                if (autoReviewForm.alignDirection === 'req2code') {
                    await startAutoAlignmentWithDirection('reqToCode');
                } else {
                    await startAutoAlignmentWithDirection('codeToReq');
                }

                // 等待自动对齐完成
                const alignDone = await waitForCondition(() => !isAutoAligning.value, 2000, 1000*60*60*24*2);
                if (!alignDone) {
                    ElMessage.warning("等待自动对齐超时， 任务可能仍在后台执行，将继续发送审查");
                }

                // ④ 自动审查：文实一致性 / 纯代码
                console.log("开始自动审查！")
                const reviewType = autoReviewForm.reviewMode === 'consistency'
                    ? 'review'        // 文实一致性审查
                    : 'reviewCode'    // 纯代码审查
                console.log("审查类型" + reviewType)
                await startAutoReview(reviewType);

                ElMessage.success('自动审查已触发');
                autoReviewVisible.value = false;
            } finally {
                autoReviewSubmitting.value = false;
            }
        };

        // ========== 生命周期 ==========
        onMounted(async () => {
          resumeUploadTaskIfRunning()
          await initAdmin();
          await fetchPendingCount();
          resumeAlignmentTask()
        });

        /***********************
         * 暴露到模板
         ***********************/
        return {
            manualImportReportVisible, manualImportReport, manualImportActiveTab,
            manualImportDetailPage, manualImportFailurePage,
            manualImportCurrentDetail, manualImportCurrentFailure, manualImportStageLabels,
            manualImportRecomputeLoading, manualImportConfirmLoading, manualImportResultExpandCallGraph,
            manualImportResultCallGraphDepth, manualImportGraphPreviews,
            manualImportGraphWarnings, manualImportGraphError, manualImportGraphNeedsRefresh,
            recomputeManualImportCallGraph, confirmManualAlignmentImport,
            callGraphWarnings, detailCallGraphWarnings,
            // 对齐块搜索
            alignmentSearchKeyword, showAlignmentSearch, toggleAlignmentSearch, showDocSearch, toggleDocSearch,
            showCodeSearch, toggleCodeSearch, handleAlignmentSearch,
            // doc/code 搜索
            docSearchKeyword, docSearching, docSearchHits, docGlobalIdx, docTotalCount,
            searchDocContent, jumpToDocHit, clearDocSearch,
            codeSearchKeyword, codeSearching, codeSearchHits, codeGlobalIdx, codeTotalCount,
            searchCodeContent, jumpToCodeHit, clearCodeSearch,
            // 一键审查
            autoReviewVisible,
            autoReviewSubmitting,
            autoReviewForm,
            openAutoReview,
            closeAutoReview,
            resetAutoReviewForm,
            confirmAutoReview,

            // 需求分解
            splitDialogVisible, splitLoading, handleSplit,

            runningAlignments,
            // 手动对齐
            alignDialogVisible, alignSaving, alignTreeRef, alignReqList, alignReqTotal, alignReqPage, alignReqLoading,
            alignSelectedReqIds, alignRecordList, alignRecordTotal, alignRecordPage, alignRecordLoading,
            activeAlignRecordId, alignTreeLoading, openManualAlign, loadAlignData, loadAlignReqList, loadAlignmentList,
            loadAlignCodeNode, handleAlignReqClick, handleAlignRecordClick, clearAlignSelection, confirmManualAlign,
            deleteAlignRecord, alignExpandCallGraph, alignCallGraphDepth,
            // 手动对齐-需求详情弹窗
            reqDetailVisible, reqDetailLoading, reqDetailData, reqDetailHtml, openReqDetail,
            // 手动对齐-查看代码调用图
            fetchWholeCodeContent, openCodeSelectionFromAlignTree, codeSelectionHideOpPanel,
            // 手动对齐-多选删除
            alignRecordCheckedIds, toggleAlignRecordCheck, batchDeleteAlignRecords,

            // code文件右键菜单对齐功能
            contextMenuVisible,
            contextMenuX,
            contextMenuY,
            handleNodeContextmenu,
            selectWholeFile,

            // 上传文件
            uploadTasks,
            uploadTaskState,
            // 问题反馈
            isAdmin,
            pendingCount,
            feedbackVisible,
            formRef,
            submitting,
            form,
            rules,
            disabledDate,
            openFeedbackDialog,
            handleSubmit,
            feedbackListVisible,
            loading,
            tableData,
            total,
            query,
            statusTagType,
            openFeedbackList,
            fetchList,
            handleStatusChange,
            fetchPendingCount,
            
            // 大模型选择
            onModelChange,
            selectModel,
            modelList,

            // 操作日志
            openLogDialog,
            logDialogVisible,
            logList,
            logTotal,
            logPage,
            logPageSize,
            logSortField,
            logSortOrder,
            logOperationType,
            logModelKey,
            fetchLogList,
            handleLogSortChange,
            handleLogPageChange,

            // c/c++ 手动对齐的时候是否自动加入.h头文件
            autoAddHeadFile,
            isCPPPrCFileBool,

            // 对齐视图/块视图匹配问题单变色
            blockHasIssue,
            alignmentHasIssue,
            // code分页
            codeFileHandleCurrentChange,
            codePage,
            codeTotal,
            // doc分页
            docFileHandleCurrentChange,
            docPage,
            docTotal,
            // 问题单分类
            issuesFilterByCategory,
            issuesSelectedCategory,
            issuesCategoryOptions,
            issueCategoryMap,
            // 对齐分页
            alignHandleSizeChange,
            alignHandleCurrentChange,
            alignmentPage,
            alignmentPageSize,
            alignmentTotal,
            // 块加载提示
            blockLoading,
            issuesLoading,
            // 问题单分页
            zhCnLocale,
            issuePage,
            issuePageSize,
            issueTotal,
            handleSizeChange,
            handleCurrentChange,
            // 问题单导出列表
            exportTasks,
            isRefreshing,
            IssuesHistoryRefresh,
            showHistoryExportDialog,
            openHistoryExportDialog,
            handleDownload,
            IssuesDialogClose,
            // 需求反生成
            showReverseDialog,
            isReverseRequirement,
            RequirementReverse,
            selectedReverse,
            reverseProgress,
            alignType,

            docTocRef,
            activeDocRangeId,
            isDocTocCollapsed,
            scrollToDocRange,
            deleteAlignmentAndJumpNext,
            deleteBlockAndJumpNext,
            deleteDetailAndJumpNext,
            reviewDialogSource,
            sectionRef,
            tocRef,
            activeRangeId,
            scrollToRange,
            isTocCollapsed,
            projectName,
            projectFiles,
            selectedDocFile,
            selectedCodeFile,
            selectedDocContent,
            selectedCodeContent,
            selectedDocRawContent,
            selectedCodeRawContent,
            currentDocPage,
            totalDocPages,
            goToDocFirstPage,
            goToDocPrevPage,
            goToDocNextPage,
            goToDocLastPage,
            currentCodePage,
            codePageStartLine,
            totalCodePages,
            goToCodeFirstPage,
            goToCodePrevPage,
            goToCodeNextPage,
            goToCodeLastPage,
            alignmentPage,
            alignmentTotal,
            alignmentTotalPages,
            docBlockPage,
            docBlockTotal,
            docBlockTotalPages,
            // 块分页-新增
            blockHandleSizeChange,
            blockHandleCurrentChange,
            blockCurrentPage,
            blockCurrentPageSize,
            blockCurrentTotal,
            // --
            codeBlockPage,
            codeBlockTotal,
            codeBlockTotalPages,
            goToAlignmentPage,
            goToBlockPage,
            handleDocSelection,
            showAlignmentDialog,
            showAlignmentDirectionDialog,
            currentSelection,
            newAlignmentName,
            createAlignment,
            createBlockOnly,
            alignmentResults,
            fetchFileContent,
            addFile,
            issues,
            selectedIssue,
            selectIssue,
            confirmIssue,
            ignoreIssue,
            docFileTree,
            codeFileTree,
            handleNodeClick,
            contextMenu,
            showContextMenu,
//            restartSelectedAlignmentFromContextMenu,
            clearAlignmentTargetFromContextMenu,
            alignBlockFromContextMenu,
            manualAlignBlockFromContextMenu,
            renameBlockFromContextMenu,
            reviewBlockFromContextMenu,
            showBlockReviewResultFromContextMenu,
            deleteBlockFromContextMenu,
            getCodeBlockFunctionName,
            renameAlignment,
            deleteAlignment,
            removeRange,
            getBlockStatus,
            hasCodeReview,
            getAlignmentStatus,
            handleCodeSelection,
            addToAlignment,
            addDocToAlignment,
            addToSelectedExistingAlignment,
            showCodeSelectionDialog,
            existingAlignTab,
            existingAlignmentsReq2Code,
            existingAlignmentsCode2Req,
            selectedExistingAlignmentId,
            manualAlignFromBlock,
            
            //手动对齐相关
            submitManualAction,
            currentCodeSelectionBlock,
            manualActionTab,
            currentExistingAlignments,
            manualAlignmentOptionTotal,
            manualAlignmentOptionLoading,
            manualAlignmentHasMore,
            searchManualAlignmentOptions,
            loadMoreManualAlignmentOptions,
            handleManualAlignmentSelectVisible,
            getAlignmentDocPreviewRanges,
            getAlignmentDocPreviewCount,
            hasExistingManualAlignments,
            newBlockName,
            renderingRangeWarnings,
            focusPageInfo,stepFocusPage,
            manualDocSelectionContent,
            manualCodeSelectionContent,
            manualCodeSelectionCounterStart,

            //调用图相关
            callGraphEnabled,
            callGraphStartMode,
            callGraphBidirectional,
            callGraphDepth,
            callGraphLoading,
            callGraphError,
            callGraphMermaid,
            callGraphPreviewItems,
            callGraphZoom,
            callGraphSupportsViewportControls,
            currentCodeSelectionSupportsCallGraph,
            currentCodeSelectionCallGraphHint,
            zoomCallGraph,
            fitCallGraphToViewport,
            resetCallGraphViewport,
            resetManualAlignFromBlock,
            removeFile,
            
            dialogParseDocMethodVisible,
            parseDocMethod,
            selectionModeTmp,
            manualImportExpandCallGraph,
            manualImportCallGraphDepth,
            handleConfirmParseDocMethod,
            uploadManualAlignmentFile,
			
            // 需求分解功能
            startAutoSplit,
            cancelSelection,
            refreshAlignments: fetchAlignments,
            startAutoMarkdownSplit,
            // 代码分解功能
            startAutoCodeSplit,
            // 自动对齐功能
            startAutoAlignmentReqToCode,
            startAutoAlignmentCodeToReq,
            stopAutoAlignment,
            isAutoAligning,
            alignmentProgress,
            toggleAutoAlignment,
            singleAlignment,
            handleAlignmentDirectionSelect,

            // 统计数据
            requirementStats,
            totalRequirements,
            totalAlignedRequirements,
            totalReviewedRequirements,
            allAlignmentItems,
            alignmentCountRows,
            reviewProgressRows,
            codeFileStats,
            issueStatusStats,
            issueStatusRows,
            refreshStatsData,
            statsRefreshing,

            // 自动审查功能
            startAutoReview,
            isAutoReviewing,
            reviewProgress,
            toggleAutoReview,
            singleReview,

            // 重新对齐和重新审查功能
            restartAlignment,
            restartReview,

            // 问题单数据
            fetchIssues,
            openExportDialog,
            getExportCountText,
            deleteProject,
            // 导出表单相关
            showExportDialog,
            exportForm,
            confirmExport,
            exportResults,
            // 一键入库相关
            showBatchKbDialog,
            batchKbForm,
            openBatchIssueToKB,
            confirmBatchIssueToKB,
            getBatchKbCountText,
            // 审查结果弹窗
            SetPrompt,
            showPromptDialog,
            outerActive,
            innerActiveA,
            innerActiveB,
            currentReq2CodeAlignPrompt,
            currentCode2ReqAlignPrompt,
            showReview,
            showSingleReview,
            showRestartReview,
            reviewMode,
            reviewModeKbs,
            currentReviewPrompt,
            currentCodeReviewPrompt,
            currentReq2CodeAlignPromptKbs,
            currentCode2ReqAlignPromptKbs,
            currentReviewPromptKbs,
            currentCodeReviewPromptKbs,
            restorePromptDefault,
            savePrompt,
            openPromptDialog,
            loadDefaultPrompt,
            closePromptModal,//设置提示词
            copyAndClose,
            PromptAlignment,
            AddAlignPrompt,
            showAlignPromptDialog,
            closeAlignPromptModal,
            executeAlignment,//对齐
            PromptReview,
            loadDefaultAlignPrompt,
            showReviewPromptDialog,
            singleReview,
            AddReviewPrompt,
            closeReviewPromptModal,
            executeReview,//审查
            showReviewDialog,
            loadDefaultReviewPrompt,
            selectedReviewAlignment,
            currentReviewIssueId,
            showReviewResult,
            openReviewDetail,
            returnToAlignmentView,
            detailCallGraphLoading,
            detailCallGraphError,
            detailCallGraphMermaid,
            detailCallGraphFunction,
            detailCallGraphCanvas,
            detailCallGraphViewport,
            detailCallGraphWrapper,
            navigateReviewDetail,
            getIssueById,
            getIssuesByAlignmentId,

            // 问题单相关
            selectedIssue,
            selectIssue,
            selectedIssueIds,
            isIssueSelected,
            allIssuesSelected,
            someIssuesSelected,
            toggleIssueSelection,
            selectAllIssues,
            confirmIssue,
            markFalsePositive,
            cycleIssueStatus,
            deleteSelectedIssue,
            deleteIssue,
            ignoreIssue,
            showIssueDetail,
            editingIssueId,
            issueContentBeforeEdit,
            toggleEditIssue,
            saveIssue,
            updateIssueContentOnBlur,
            refreshIssuesSorting,
            
            // Markdown渲染
            renderMarkdownWithLatex,

            //需求内容可编辑
            toggleEdit,
            handleRangeInput,
            getEditState,
            setEditorRef,


            // 筛选功能
            filteredAlignments,
            isFiltered,
            showAllAlignments,
            viewMode,
            rightSidebarMode,
            isRightSidebarControlsCollapsed,
            blockType,
            displayedBlocks,
            batchSelectionMode,
            batchDeleting,
            selectedBatchAlignments,
            selectedBatchBlocks,
            isBatchAlignmentSelected,
            isBatchBlockSelected,
            allPageAlignmentsSelected,
            somePageAlignmentsSelected,
            allPageBlocksSelected,
            somePageBlocksSelected,
            toggleBatchSelectionMode,
            toggleBatchAlignment,
            toggleBatchBlock,
            toggleSelectAllPageAlignments,
            toggleSelectAllPageBlocks,
            deleteSelectedAlignments,
            deleteSelectedBlocks,
            refreshBlocks,
            refreshBlocksAndAlignments,
            currentSelectedBlockIndex,
            handleBlockItemClick,
            handleBlockItemContextMenu,
            getBlockDisplayName,
            getBlockMetaText,
            getBlockPreviewText,
            statusFilters,
            sidebarAlignments,
            expandedAlignmentIds,
            toggleAlignmentExpansion,
            removeRange,
            navigateToSpecificBlock,
            
            // 反向映射功能
            handleAlignmentDocRangeClick,
            handleAlignmentCodeRangeClick,
            
            resetProjectState,
            activeReviewTab,
            issueLevelText,
            codeFileLines,
            codeScale,
            
            // 流程图相关
            currentFlowchart,
            isGeneratingFlowchart,
            flowchartError,
            generateFlowchart,
            regenerateFlowchart,
            clearFlowchart,
            viewFlowchart,
            
            // 需求反生成相关
            currentReverseRequirement,
            isGeneratingReverse,
            reverseError,
            isViewingFlowchart,
            generateReverseRequirement,
            regenerateReverseRequirement,
            
            // 联动相关
            currentSelectedAlignmentId,
            navigateDocBlock,
            navigateCodeBlock,
            handleAlignmentItemClick,
            navigateReviewAlignment,
            
            // 行号生成
            getLineNumbers,
            
            // 进度显示相关
            showProgress,
            progressTitle,
            currentProcessingFile,
            progressCurrent,
            progressTotal,
            progressPercentage,

            refreshAlignments,
            
            // RAG 相关
            showCreateKBDialog, // 弹窗状态
            kbCreationForm,     // 表单数据
            isBuildingKB,       // 构建Loading
            
            // 知识库审查相关导出
            showImportReviewDialog,
            importStep,
            importDocType,
            fileSourceMode,
            serverFileList,
            selectedServerFile,
            importFileList,
            previewTableData,
            selectedReviewItems,
            targetKbName,
            importMode,
            selectedExistingKb,
            existingKbsForAppend,
            isUploading,
            isCommitting,
            reviewTableRef,
            showDetailDialog,
            currentDetailItem,
            
            openImportReviewDialog: () => { showImportReviewDialog.value = true; }, // Simple open trigger
            loadInitData,
            fetchServerFiles,
            handleImportFileChange,
            startPreview,
            viewDetail,
            handleReviewSelectionChange,
            submitToKb,

            // KB App State
            showKbAppDialog,
            kbAppList,
            kbAppSearch,
            kbAppFilterType,
            selectedKbAppItems,
            isSavingKbApp,
            filteredKbAppList,
            areAllFilteredKbAppsSelected,
            hasAnyFilteredKbAppsSelected,
            openKbAppDialog,
            fetchKbAppData,
            isKbSelected,
            toggleKbSelection,
            selectAllFilteredKbApps,
            clearAllFilteredKbAppsSelection,
            saveKbAppSelection,
            getKbColor,
            getKbTypeName,
            formatRelativeTime,

            isDirectImportMode,
            addAlignmentToKB,
            addIssueToKB,
            handleDeleteBlock,
			
			
        };
    }
});


/****************************
 * 应用挂载
 ****************************/
 for (const [k, v] of Object.entries(ElementPlusIconsVue)) {
    app.component(k, v);
 }
app.use(ElementPlus, { locale: ElementPlus.zhCn});
app.mount('#app');

// 初始化默认视图
document.addEventListener('DOMContentLoaded', function() {
    // 确保DOM已加载完成后再初始化视图
    setTimeout(() => {
        switchView('alignment');
    }, 100);
});

// 全局关闭项目函数：调用组件内的重置函数，然后跳转到欢迎页
window.closeProject = async () => {
    try {
        if (window.resetProjectState && typeof window.resetProjectState === 'function') {
            window.resetProjectState();
        }
    } catch (err) {
        console.error('resetProjectState 调用失败:', err);
    }

    // 跳转到欢迎页面（根路径或 /welcome 可根据后端路由调整）
    window.location.href = '/';
};
