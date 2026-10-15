# -*- coding: utf-8 -*-
"""
docx 案例集解析模块（图片解析版）
支持：24 年格式（概述/机理分析/纠正措施/启示）
     25 年格式（软件基本功能+问题表述/问题分析/改正措施/经验与启示）
两种文档：
     parse_typical_cases —— 标准多案例文档（一级=部分，二级=类别，三级=案例标题，四级=小节）
     parse_single_case   —— 备用单案例模板（标题=首行居中段落，小节=关键词行之后的标题）
     parse_doc_auto      —— 自动探测路由（可选便捷入口；项目内也可自行用
                            detect_document_structure 探测后直接调上面两个函数）

相比原版新增：
     1. 正文图片提取（DrawingML a:blip + VML v:imagedata），临时保存到 image_dir，
        正文留占位符 [图片: filename]，文件名记入 case['image_files']
     2. 解析完成后自动调用多模态大模型批量解析图片（fill_case_images）：
        把占位符替换为解析文本，替换发生在入库之前，add_cases 无需改动；
        发送前自动做格式转换（convert_for_llm）：emf/wmf（Visio/Excel 粘贴的矢量图）、
        tiff 等大模型不识别的格式统一转 png，png/jpg/gif/webp/bmp 原样直发；
        解析结束后删除全部图片文件并清空 image_files（图片无保存使用需求）
     3. parse_typical_cases / parse_single_case / parse_doc_auto 增加可选参数
        image_dir / model_type / query_llm，全部不传时行为与原版完全一致；
        三者同时传入时才走图片提取+大模型解析，文档无图时不会调用大模型
"""

import os
import re
import uuid
import base64
from docx import Document
from docx.oxml.ns import qn
from docx.table import Table
from docx.text.paragraph import Paragraph
from docx.enum.text import WD_ALIGN_PARAGRAPH

from app.agent import query_llm

try:
    import olefile
except ImportError:
    olefile = None

# OLEObject 的命名空间 python-docx 的 qn() 里没有，必须用完整 Clark 记法
NS_OFFICE = 'urn:schemas-microsoft-com:office:office'
# 图片相关的命名空间（DrawingML / VML / 关系）
NS_DRAWING_A = 'http://schemas.openxmlformats.org/drawingml/2006/main'
NS_VML = 'urn:schemas-microsoft-com:vml'
NS_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'

# 标准文档中：二级标题=类别，三级标题=案例，四级标题=小节
CATEGORY_HEADING_LEVEL = 2
CASE_HEADING_LEVEL = 3
SECTION_HEADING_LEVEL = 4

# 小节名 -> 字段映射（24/25 年兼容）
SECTION_FIELD_MAP = [
    ('概述', 'summary'), ('软件基本功能', 'summary'), ('问题表述', 'summary'),
    ('机理分析', 'cause'), ('问题分析', 'cause'),
    ('纠正措施', 'fix'), ('改正措施', 'fix'),
    ('启示', 'lesson'),
]

# 图片占位符替换时需要遍历的文本字段（visio_files/image_files 是列表，不在此列）
IMAGE_TEXT_FIELDS = ['title', 'domain', 'category', 'intro', 'summary',
                     'bad_code', 'good_code', 'cause', 'fix', 'lesson', 'keywords']

# 图片 MIME 类型（content_type -> 扩展名），用于保存图片时确定后缀
_IMAGE_EXT = {
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/gif': '.gif',
    'image/webp': '.webp',
    'image/bmp': '.bmp',
    'image/x-emf': '.emf',
    'image/x-wmf': '.wmf',
    'image/tiff': '.tiff',
}

# 扩展名 -> MIME 类型，用于 base64 data URI（发大模型）
_IMAGE_MIME = {
    'png': 'image/png',
    'jpg': 'image/jpeg',
    'jpeg': 'image/jpeg',
    'gif': 'image/gif',
    'webp': 'image/webp',
    'bmp': 'image/bmp',
}

# ---------------------------------------------------------------------------
# 批量提示词模板：要求大模型按 imageN: 逐图输出，保证回复可被解析
# （移植自 md_image_pipeline，针对案例集文档中的流程图/表格/代码截图做了强调）
# ---------------------------------------------------------------------------
DOC_IMAGE_PROMPT_TEMPLATE = (
    "你是图像转录引擎，不是助手。你的唯一任务是把图片中的内容忠实转录为文字，"
    "不做任何理解、补全、修正或美化。\n"
    "\n"
    "一、输出格式\n"
    "1. 共 {n} 张图片，按传入顺序输出，每张一段，段首必须为 \"imageN:\"（N 从 1 开始）。\n"
    "2. 图片内容为代码或程序文本时，\"imageN:\" 后紧跟一个带语言标记的 Markdown 代码块"
    "（语言未知用 text）；非代码内容则直接输出纯文本。\n"
    "3. 禁止任何开场白、总结、\"同上\"、\"见上文\"、省略号占位；无法辨认的字符用 [?] 单处标记，"
    "整张图完全无法识别则输出 \"imageN: [无法识别]\"。\n"
    "\n"
    "二、逐字符忠实原则（最高优先级）\n"
    "1. 所见即所得：原图写什么就写什么，包括拼写错误、错误变量名、错误缩进、多余空格、"
    "中文标点、已注释掉的代码、乱码。绝不允许\"帮它改对\"。\n"
    "2. 绝不补全：不因语法不完整而添加缺失的括号、冒号、引号、import、结尾换行；"
    "不因上下文而推测被裁切的部分。\n"
    "3. 易混字符按字形判定：0/O/o、1/l/I/|、2/Z、5/S、8/B、`/'/\"、;/:、./,、"
    "()与[]与{{}}、==与=、!=与!==、->与=>、<<与<、\\与/。"
    "拿不准时照字形写并用 [?] 标注该字符，不要自行选择\"更合理\"的那个。\n"
    "\n"
    "三、缩进与换行（代码类图片的核心）\n"
    "1. 缩进必须按像素级视觉对齐还原：能分辨 Tab 与空格时原样保留；不能分辨时统一用空格，"
    "且每级缩进量必须与图中相邻行的对齐关系一致（宁可数空格数，不可凭语法猜测层级）。\n"
    "2. 空行必须保留：连续空行、首尾空行、块之间的空行，数量与原图一致。\n"
    "3. 换行以图中实际断行为准：编辑器里自动折行不算换行；图中出现明确的新起一行才算新行。"
    "行尾续行符（如 \\、-）若存在则原样写出。\n"
    "4. 行内连续空格、对齐用的空白（如赋值号对齐、注释对齐）尽量保留；长行不得自行拆行或合并。\n"
    "\n"
    "四、结构与排版类图片\n"
    "- 表格：用 Markdown 表格还原，行列数、空单元格、表头与原图一致。\n"
    "- 流程图/架构图：用缩进列表 + 箭头文字还原节点名与连线方向，节点名逐字抄录。\n"
    "- 界面截图/终端/日志：逐行抄录可见文字，含提示符、命令、输出、时间戳；"
    "布局结构用缩进列表简要还原。\n"
    "\n"
    "五、自检（输出前 silently 执行，不要输出自检过程）\n"
    "- 行数是否与图中可见行数一致？\n"
    "- 每行缩进空格数是否与相邻行保持图中相同的对齐关系？\n"
    "- 是否出现了图中没有的 import、括号、分号、注释或说明文字？若有，删除。\n"
    "- 是否使用了 \"同上/如下/省略\"？若有，改写为完整内容。\n"
    "\n"
    "现在严格按以上规则处理以下 {n} 张图片。"
)

# Visio 流程图专用提示词：转录为 Mermaid 代码块（参考 query_flow_chart 的
# FLOWCHART_MERMAID_PROMPT_TEMPLATE 约束：graph TD、基本语法、禁样式指令）
# Visio 组与普通图片组分开发送，两组不混在同一批
VSD_MERMAID_PROMPT_TEMPLATE = (
    "你是流程图转录引擎。你的唯一任务是把流程图图片转录为 Mermaid 代码，"
    "不做任何解释、分析或扩展。\n"
    "\n"
    "一、输出格式\n"
    "1. 共 {n} 张流程图图片，按传入顺序输出，每张一段，段首必须为 \"imageN:\"（N 从 1 开始）。\n"
    "2. \"imageN:\" 后紧跟一个 ```mermaid 代码块；禁止任何开场白、总结、解释性文字；"
    "整张图完全无法识别则输出 \"imageN: [无法识别]\"。\n"
    "\n"
    "二、Mermaid 代码要求\n"
    "1. 第一行必须是 graph TD（自上而下布局）；\n"
    "2. 节点数量控制在 6-15 个，节点文案逐字抄录原图、使用简洁中文、单个节点不超过 12 个字；\n"
    "3. 只使用基本语法：方框[]、菱形{{}}（判断分支）、圆角()、连线 -->、"
    "连线文本用 |文字| 标注（是/否/通过/失败等）；\n"
    "4. 禁止使用 style、classDef、linkStyle 等样式指令；\n"
    "5. 节点连线方向和判断分支必须与原图一致，不得自行增删节点。\n"
    "6. 若一张图片中包含多个相互独立的流程图(无连线连接),必须分别转录, 每个流程图输出一个独立的 ```mermaid 代码块, 不得遗漏或合并; \n"
    "\n"
    "现在严格按以上规则处理以下 {n} 张流程图图片。"
)


# ==================== 基础工具 ====================

def iter_block_items(parent):
    """按文档顺序遍历段落和表格"""
    from docx.document import Document as _Document
    if isinstance(parent, _Document):
        parent_elm = parent.element.body
    else:
        parent_elm = parent._element
    for child in parent_elm.iterchildren():
        if child.tag == qn('w:p'):
            yield Paragraph(child, parent)
        elif child.tag == qn('w:tbl'):
            yield Table(child, parent)


def table_to_text(table):
    """表格转文本（按行拼接，单元格用 | 分隔）"""
    lines = []
    for row in table.rows:
        cells = [c.text.strip() for c in row.cells]
        lines.append(' | '.join(cells))
    return '\n'.join(lines)


def extract_textbox_text(para):
    """提取段落中文本框（w:txbxContent）内的文字"""
    texts = []
    for txbx in para._p.findall('.//' + qn('w:txbxContent')):
        for p in txbx.findall(qn('w:p')):
            t = ''.join(node.text or '' for node in p.iter(qn('w:t')))
            if t.strip():
                texts.append(t.strip())
    return '\n'.join(texts)


def _outline_level(pPr):
    """从 pPr 里读 outlineLvl（0 起始，9=正文），转成 1 起始的标题级别"""
    if pPr is None:
        return None
    el = pPr.find(qn('w:outlineLvl'))
    if el is None:
        return None
    val = el.get(qn('w:val'))
    if val is None or not val.isdigit():
        return None
    v = int(val)
    return v + 1 if 0 <= v <= 8 else None


def get_heading_level(para):
    """获取段落标题级别：先看样式名（Heading N/标题 N），再看段落和样式上的 outlineLvl"""
    name = (para.style.name or '').strip()
    m = re.match(r'^(?:heading|标题)\s*(\d+)$', name, re.IGNORECASE)
    if m:
        return int(m.group(1))
    level = _outline_level(para._p.pPr)
    if level is not None:
        return level
    try:
        level = _outline_level(para.style.element.pPr)
        if level is not None:
            return level
    except Exception:
        pass
    return None


def is_centered(para):
    """段落是否居中（段落属性或样式属性）"""
    if para.alignment == WD_ALIGN_PARAGRAPH.CENTER:
        return True
    try:
        if para.style.alignment == WD_ALIGN_PARAGRAPH.CENTER:
            return True
    except Exception:
        pass
    return False


def match_section_field(text):
    """判断标题是否为小节，返回对应字段名，不是则返回 None。
    parse_single_case 中案例标题在关键词行之前已通过居中段落取走，
    关键词行之后出现的标题只可能是小节，纯关键词匹配即可，
    不要用编号/长度判断（Word 自动编号不在 paragraph.text 里，案例标题长短不固定）。"""
    t = text.strip()
    for kw, field in SECTION_FIELD_MAP:
        if kw in t:
            return field
    return None


# ==================== Visio OLE 提取 ====================

def extract_from_ole10native(data):
    """从 Ole10Native 流里提取内嵌文件（按魔数找文件头）"""
    # .vsdx 是 zip
    idx = data.find(b'PK\x03\x04')
    if idx >= 0:
        return data[idx:], '.vsdx'
    # .vsd 是 OLE 复合文件
    idx = data.find(b'\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1')
    if idx >= 0:
        return data[idx:], '.vsd'
    return data, '.bin'


def save_ole_blob(blob, save_path_base):
    """识别 OLE blob 类型并保存。Visio 嵌入对象的整个 OLE 容器就是合法 .vsd 文件。
    返回保存的文件名。"""
    data, ext = blob, '.bin'
    if olefile is not None:
        import io
        try:
            ole = olefile.OleFileIO(io.BytesIO(blob))
            streams = ['/'.join(s) for s in ole.listdir()]
            stream_text = ' '.join(streams)
            if 'VisioDocument' in stream_text or 'Visio Document' in stream_text:
                # 嵌入的 Visio OLE 容器结构与独立 .vsd 一致，整个 blob 直接保存
                data, ext = blob, '.vsd'
            elif 'Package' in stream_text:
                pkg = ole.openstream('Package').read()
                if pkg[:2] == b'PK':
                    data, ext = pkg, '.vsdx'
                else:
                    data, ext = pkg, '.bin'
            else:
                for s in streams:
                    if s.endswith('Ole10Native') or 'Ole10Native' in s:
                        raw = ole.openstream(s.split('/')).read()
                        data, ext = extract_from_ole10native(raw)
                        break
            ole.close()
        except Exception:
            pass
    path = save_path_base + ext
    with open(path, 'wb') as f:
        f.write(data)
    return os.path.basename(path)


def extract_ole_objects(para, doc_part, save_dir, doc_tag, counter):
    """提取段落中的 OLE 对象（Visio 等），保存文件并返回占位符与文件名列表"""
    placeholders = []
    saved_files = []
    for ole in para._p.findall('.//{%s}OLEObject' % NS_OFFICE):
        rid = ole.get('{%s}id' % NS_REL)
        if not rid:
            continue
        try:
            part = doc_part.related_parts[rid]
            blob = part.blob
        except Exception:
            continue
        base = os.path.join(save_dir, '{}_{}_{}'.format(doc_tag, 'ole', counter[0]))
        counter[0] += 1
        filename = save_ole_blob(blob, base)
        saved_files.append(filename)
        placeholders.append('[Visio对象: {}]'.format(filename))
    return placeholders, saved_files


# ==================== 图片提取（新增） ====================

def _save_image_part(part, save_dir, doc_tag, counter):
    """把图片 part 存盘，返回文件名。扩展名优先取 partname 后缀，否则按 content_type 推断"""
    ext = os.path.splitext(str(part.partname))[1].lower()
    if ext not in ('.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.emf', '.wmf', '.tiff', '.tif'):
        ext = _IMAGE_EXT.get(getattr(part, 'content_type', ''), '.png')
    filename = '{}_{}_{}{}'.format(doc_tag, 'img', counter[0], ext)
    counter[0] += 1
    path = os.path.join(save_dir, filename)
    with open(path, 'wb') as f:
        f.write(part.blob)
    return filename


def _extract_images_from_element(elm, doc_part, save_dir, doc_tag, counter):
    """从任意 XML 元素里提取图片（DrawingML a:blip + VML v:imagedata）。
    返回 (占位符列表, 文件名列表)。外链图片（r:link）不处理。"""
    placeholders = []
    saved_files = []
    rids = []
    # DrawingML 图片（现代 Word 默认嵌入方式）
    for blip in elm.findall('.//{%s}blip' % NS_DRAWING_A):
        rid = blip.get('{%s}embed' % NS_REL)
        if rid:
            rids.append(rid)
    # VML 图片（老版本 Word / 兼容模式文档）
    for imgdata in elm.findall('.//{%s}imagedata' % NS_VML):
        rid = imgdata.get('{%s}id' % NS_REL)
        if rid:
            rids.append(rid)

    seen = set()
    for rid in rids:
        if rid in seen:
            continue
        seen.add(rid)
        try:
            part = doc_part.related_parts[rid]
            ctype = getattr(part, 'content_type', '') or ''
            if not ctype.startswith('image/'):
                continue
            filename = _save_image_part(part, save_dir, doc_tag, counter)
        except Exception:
            continue
        saved_files.append(filename)
        placeholders.append('[图片: {}]'.format(filename))
    return placeholders, saved_files


def extract_images(para, doc_part, save_dir, doc_tag, counter):
    """提取段落中的图片，保存文件并返回占位符与文件名列表（与 extract_ole_objects 同构）"""
    return _extract_images_from_element(para._p, doc_part, save_dir, doc_tag, counter)


# ==================== 案例结构 ====================

def _new_case(title='', category=''):
    return {
        'title': title,
        'domain': '',  # 文档中没有，置空
        'category': category,
        'intro': '',
        'summary': '',
        'bad_code': '',
        'good_code': '',
        'cause': '',
        'fix': '',
        'lesson': '',
        'keywords': '',
        'visio_files': [],
        'image_files': [],  # 新增：案例内图片文件名列表（临时存 image_dir，
        # fill_case_images 解析完成后删除图片并清空该字段）
    }


def _append_field(case, field, text):
    """字段内容追加（多段用换行连接）"""
    if not text:
        return
    if case[field]:
        case[field] += '\n' + text
    else:
        case[field] = text


# ==================== 解析入口 ====================

def parse_typical_cases(source, visio_dir, image_dir=None, model_type=None):
    """标准多案例文档解析（层级驱动）。
    一级标题跳过（部分名不入字段），二级=类别，三级=案例标题，四级=小节。
    案例标题需其后紧跟【关键词】行才确认（防止误拆分）。
    关键词行之前的正文进 intro，表格丢弃；关键词行之后的表格进当前小节。
    image_dir 传入时同时提取正文图片（临时保存+留占位符 [图片: filename]）；
    image_dir / model_type / query_llm 同时传入时，解析完成后自动用大模型
    解析图片并把占位符替换为解析内容（入库前完成），随后删除图片文件。"""
    os.makedirs(visio_dir, exist_ok=True)
    if image_dir:
        os.makedirs(image_dir, exist_ok=True)
    doc = Document(source)
    doc_part = doc.part
    doc_tag = uuid.uuid4().hex[:6]
    counter = [0]
    img_counter = [0]

    cases = []
    current_case = None
    current_field = None
    current_category = ''
    pending_title = None  # 候选案例标题（三级标题），等待关键词行确认
    before_keywords = False  # 是否处于 标题与关键词行之间

    for block in iter_block_items(doc):
        if isinstance(block, Table):
            # 标题与关键词行之间的表格丢弃；其余表格进当前小节字段
            if current_case is not None and not before_keywords and current_field:
                _append_field(current_case, current_field, table_to_text(block))
            # 表格里的图片也要提取（表格转文本会丢图），占位符同样进当前小节
            if image_dir and current_case is not None and not before_keywords and current_field:
                ph, saved = _extract_images_from_element(block._tbl, doc_part, image_dir, doc_tag, img_counter)
                if saved:
                    current_case['image_files'].extend(saved)
                    _append_field(current_case, current_field, '\n'.join(ph))
            continue

        text = block.text.strip()
        level = get_heading_level(block)

        # --- 标题处理 ---
        if level == CATEGORY_HEADING_LEVEL:
            current_category = text
            continue
        if level == CASE_HEADING_LEVEL:
            # 三级标题：作为候选案例标题，等关键词行确认
            pending_title = text
            before_keywords = True
            current_field = None
            continue
        if level == SECTION_HEADING_LEVEL and current_case is not None:
            field = match_section_field(text)
            current_field = field  # 匹配不到则为 None，后续内容丢弃
            continue
        if level is not None:
            # 其他级别标题跳过（封面/目录/一级标题等）
            continue

        # --- 文本框（代码示例）---
        tb_text = extract_textbox_text(block)
        if tb_text and current_case is not None:
            if current_field == 'cause':
                _append_field(current_case, 'bad_code', tb_text)
                _append_field(current_case, 'cause', tb_text)
            elif current_field == 'fix':
                _append_field(current_case, 'good_code', tb_text)
                _append_field(current_case, 'fix', tb_text)
            continue

        # --- OLE 对象（Visio）---
        placeholders, saved = extract_ole_objects(block, doc_part, visio_dir, doc_tag, counter)
        if saved:
            if current_case is not None:
                current_case['visio_files'].extend(saved)
                if current_field:
                    _append_field(current_case, current_field, '\n'.join(placeholders))
            continue

        # --- 图片（新增）：占位符进当前字段，图片临时存 image_dir（解析完成后删除）---
        # 与 OLE 分支不同：图片和文字共存的段落，文字不丢弃，继续走正文逻辑
        if image_dir and current_case is not None and not before_keywords and current_field:
            ph, saved_imgs = extract_images(block, doc_part, image_dir, doc_tag, img_counter)
            if saved_imgs:
                current_case['image_files'].extend(saved_imgs)
                _append_field(current_case, current_field, '\n'.join(ph))

        if not text:
            continue

        # --- 关键词行（案例确认锚点）---
        if '【关键词】' in text or text.startswith('关键词'):
            kw = re.sub(r'^[【\[]?关键词[】\]]?[:：]?\s*', '', text).strip()
            if pending_title is not None:
                # 确认新案例
                current_case = _new_case(pending_title, current_category)
                current_case['keywords'] = kw
                cases.append(current_case)
                pending_title = None
            elif current_case is not None:
                current_case['keywords'] = kw
            before_keywords = False
            continue

        # --- 正文 ---
        if before_keywords:
            # 标题与关键词行之间的正文 = 简介
            if current_case is not None:
                _append_field(current_case, 'intro', text)
            continue

        if current_case is not None and current_field:
            _append_field(current_case, current_field, text)

    # 图片大模型解析 + 占位符替换（入库前完成）
    if image_dir and model_type:
        fill_case_images(cases, image_dir, model_type, visio_dir=visio_dir)

    return cases


def parse_single_typical_case(source, visio_dir, image_dir=None, model_type=None):
    """备用单案例模板解析。
    标题 = 【关键词】行之前第一个居中的非标题段落，取不到置空。
    关键词行之后（started=True）文档只剩小节，标题纯关键词匹配即可。
    image_dir 传入时同时提取正文图片（临时保存+留占位符 [图片: filename]）；
    image_dir / model_type / query_llm 同时传入时，解析完成后自动用大模型
    解析图片并把占位符替换为解析内容（入库前完成），随后删除图片文件。"""
    os.makedirs(visio_dir, exist_ok=True)
    if image_dir:
        os.makedirs(image_dir, exist_ok=True)
    doc = Document(source)
    doc_part = doc.part
    doc_tag = uuid.uuid4().hex[:6]
    counter = [0]
    img_counter = [0]

    case = _new_case()
    started = False  # 是否已过关键词行
    title_done = False  # 标题是否已取
    current_field = None

    for block in iter_block_items(doc):
        if isinstance(block, Table):
            # 关键词行之前的表格丢弃，之后的进当前小节
            if started and current_field:
                _append_field(case, current_field, table_to_text(block))
            if image_dir and started and current_field:
                ph, saved = _extract_images_from_element(block._tbl, doc_part, image_dir, doc_tag, img_counter)
                if saved:
                    case['image_files'].extend(saved)
                    _append_field(case, current_field, '\n'.join(ph))
            continue

        text = block.text.strip()
        level = get_heading_level(block)

        # --- 标题：关键词行之前取第一个居中非标题段落 ---
        if not started and not title_done and text and level is None and is_centered(block):
            case['title'] = text
            title_done = True
            continue

        # --- 小节标题 ---
        if started and level is not None:
            field = match_section_field(text)
            if field:
                current_field = field
            continue

        # --- 文本框 ---
        tb_text = extract_textbox_text(block)
        if tb_text:
            if current_field == 'cause':
                _append_field(case, 'bad_code', tb_text)
                _append_field(case, 'cause', tb_text)
            elif current_field == 'fix':
                _append_field(case, 'good_code', tb_text)
                _append_field(case, 'fix', tb_text)
            continue

        # --- OLE 对象 ---
        placeholders, saved = extract_ole_objects(block, doc_part, visio_dir, doc_tag, counter)
        if saved:
            case['visio_files'].extend(saved)
            if current_field:
                _append_field(case, current_field, '\n'.join(placeholders))
            continue

        # --- 图片（新增）：占位符进当前字段，图片临时存 image_dir（解析完成后删除）---
        if image_dir and started and current_field:
            ph, saved_imgs = extract_images(block, doc_part, image_dir, doc_tag, img_counter)
            if saved_imgs:
                case['image_files'].extend(saved_imgs)
                _append_field(case, current_field, '\n'.join(ph))

        if not text or level is not None:
            continue

        # --- 关键词行 ---
        if '【关键词】' in text or text.startswith('关键词'):
            kw = re.sub(r'^[【\[]?关键词[】\]]?[:：]?\s*', '', text).strip()
            case['keywords'] = kw
            started = True
            continue

        # --- 正文 ---
        if started and current_field:
            _append_field(case, current_field, text)

    # 图片大模型解析 + 占位符替换（入库前完成）
    cases = [case] if started else []
    if cases and image_dir and model_type:
        fill_case_images(cases, image_dir, model_type, visio_dir=visio_dir)

    return cases


# ==================== 大模型图片解析（移植自 md_image_pipeline） ====================

# 大模型可直接识别的图片格式（无需转换直接发送）
_LLM_OK_EXT = ('.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp')


# emf/wmf 是矢量图（Visio/Excel/CAD 粘贴进 Word 的常见格式），
# 多模态大模型接口基本都不接受，必须转 png；tiff 多数模型也不支持，一并转


def convert_for_llm(image_path):
    """把大模型不识别的图片格式转换为 png，返回转换后的文件路径。

    - png/jpg/jpeg/gif/webp/bmp：原样返回；
    - tiff：用 Pillow 转 png；
    - emf/wmf：用 LibreOffice（soffice）转 png；
    - 转换失败返回原路径（大模型大概率识别失败，该图占位符会被保留，不阻断流程）。
    """
    ext = os.path.splitext(image_path)[1].lower()
    if ext in _LLM_OK_EXT:
        return image_path

    out_path = os.path.splitext(image_path)[0] + '_llm.png'

    # tiff 等 Pillow 能读的格式：直接转
    try:
        from PIL import Image
        with Image.open(image_path) as im:
            im.convert('RGB').save(out_path, 'PNG')
        return out_path
    except Exception:
        pass

    # emf/wmf 矢量图：Pillow 读不了，走 DocConverter（与 vsd 同一个转换通道）
    converted = convert_visio_to_png(image_path, os.path.dirname(out_path))
    if converted:
        # 输出为 <原名>.png，改名到目标路径
        if os.path.abspath(converted) != os.path.abspath(out_path):
            os.replace(converted, out_path)
        return out_path

    return image_path


def convert_visio_to_png(vsd_path, render_dir, remote_api=None):
    """把 Visio 文件（.vsd/.vsdx）渲染成 png，供多模态大模型解析。
    通过 DocConverter：Windows 本地 LibreOffice，Linux 走远程转换接口。
    返回渲染出的 png 路径；失败返回 None（占位符保留，不阻断流程）。
    注意：.vsd 源文件保留不动，渲染出的 png 是临时文件。"""
    try:
        from utils.word_parser import DocConverter
        return DocConverter().convert_vsd_to_png(vsd_path, render_dir)
    except Exception as e:
        print('Visio 渲染失败（{} -> png）: {}'.format(vsd_path, e))
        return None


def image_to_content_list(image_path, text=''):
    """读取图片，转成多模态大模型读取图片的 content_list 格式。
    图片以 base64 data URI 形式内嵌，可直接作为大模型接口的 content 传入。"""
    if not os.path.isfile(image_path):
        print('找不到图片：{}'.format(image_path))
        return []

    with open(image_path, 'rb') as f:
        b64 = base64.b64encode(f.read()).decode('ascii')

    ext = os.path.splitext(image_path)[1].lstrip('.').lower()
    mime = _IMAGE_MIME.get(ext, 'image/png')

    return [
        {'type': 'text', 'text': text},
        {'type': 'image_url', 'image_url': {'url': 'data:{};base64,{}'.format(mime, b64)}},
    ]


def build_batch_content_list(image_paths, prompt=None):
    """把多张图片组装成一个多模态 content_list，一次请求发给大模型。
    prompt 默认使用 DOC_IMAGE_PROMPT_TEMPLATE（按 imageN: 输出）。"""
    if not image_paths:
        print('image_paths 为空，没有可发送的图片')
        return []

    n = len(image_paths)
    text = prompt or DOC_IMAGE_PROMPT_TEMPLATE.format(n=n)

    content_list = [{'type': 'text', 'text': text}]
    for path in image_paths:
        single = image_to_content_list(path)
        image_item = next(
            (item for item in single if item.get('type') == 'image_url'), None
        )
        if image_item is None:
            print('图片转 content_list 失败：{}'.format(path))
        else:
            content_list.append(image_item)
    return content_list if len(content_list) > 1 else []


# 从大模型回复中解析 imageN 段（与 md_image_pipeline 相同的双正则 + 兜底策略）：
# STRICT 要求标记在行首（防止正文里的 "image2:" 字样误切），优先使用；
# LOOSE 允许任意位置，用于 STRICT 未覆盖到的序号作补充。
RE_IMAGE_BLOCK_STRICT = re.compile(
    r'(?:^|\r?\n)[ \t]*image\s*(\d+)\s*[:：]\s*(.*?)'
    r'(?=(?:^|\r?\n)[ \t]*image\s*\d+\s*[:：]|\Z)',
    re.IGNORECASE | re.DOTALL,
)
RE_IMAGE_BLOCK_LOOSE = re.compile(
    r'image\s*(\d+)\s*[:：]\s*(.*?)(?=image\s*\d+\s*[:：]|\Z)',
    re.IGNORECASE | re.DOTALL,
)
RE_IMAGE_LINE = re.compile(r'image\s*(\d+)\s*[:：]\s*(.*)$', re.IGNORECASE)


def parse_batch_reply(reply, image_paths):
    """从大模型回复中解析出每张图片对应的内容。
    返回 {图片路径: 对应内容}；回复中缺失的图片路径补空字符串，保证覆盖全部图片。"""
    if not isinstance(reply, str) or not reply.strip():
        print('大模型回复为空')
        return {}

    # 图片发送顺序 -> imageN 标识：第 N 张图片 = imageN（与提示词约定一致，不依赖文件名）
    id_to_path = {'image{}'.format(i + 1): p for i, p in enumerate(image_paths)}

    def _blocks(pattern):
        out = {}
        for idx, content in pattern.findall(reply):
            key = 'image' + str(int(idx))  # 归一化：IMAGE 1 / image01 / image 2 -> image1/image2
            if key in id_to_path:
                out[key] = content.strip()
        return out

    # 先按 STRICT（行首标记，不易被正文误切）切块；
    # STRICT 未覆盖到的序号再用 LOOSE 补充（如 image1: 紧跟在上文同行时）
    blocks = _blocks(RE_IMAGE_BLOCK_STRICT)
    for key, content in _blocks(RE_IMAGE_BLOCK_LOOSE).items():
        blocks.setdefault(key, content)

    # 兜底：仍无任何命中时，逐行匹配 "imageN: 内容"
    if not blocks:
        for line in reply.splitlines():
            line = line.strip()
            m = RE_IMAGE_LINE.match(line)
            if m:
                key = 'image' + str(int(m.group(1)))
                if key in id_to_path:
                    blocks[key] = m.group(2).strip()

    # 序号 -> 路径，缺失的图片补空字符串，保证返回 dict 覆盖全部图片
    result = {id_to_path[k]: v for k, v in blocks.items()}
    for p in image_paths:
        result.setdefault(p, '')
    return result


def _query_image_group(send_paths, prompt_template, model_type, query_llm, batch_size):
    """把一组图片按 batch_size 分批调大模型解析，返回 {发送路径: 解析内容}。
    普通图片组和 Visio 组提示词不同，通过该函数分别调用、互不混批。"""
    parsed = {}
    for i in range(0, len(send_paths), batch_size):
        batch = send_paths[i:i + batch_size]
        # 模板含 {n} 时替换为实际张数，自定义提示词没有 {n} 则原样使用
        text = prompt_template.format(n=len(batch)) if '{n}' in prompt_template else prompt_template
        content_list = build_batch_content_list(batch, text)
        if not content_list:
            print('本批图片转 content_list 全部失败，跳过：{}'.format(batch))
            continue
        try:
            resp = query_llm(message=content_list, model_type=model_type)
        except Exception as e:
            print('图片解析批次调用大模型失败（跳过该批）: {}'.format(e))
            continue
        parsed.update(parse_batch_reply(resp.content, batch))
    return parsed


def _is_valid_mermaid(content):
    """校验 Visio 解析结果是否为 Mermaid 代码（参考 query_flow_chart 的基本校验）"""
    if not content:
        return False
    cl = content.lower()
    return 'mermaid' in cl or 'graph' in cl or 'flowchart' in cl


def fill_case_images(cases, image_dir, model_type, visio_dir=None, batch_size=10, prompt=None):
    """用多模态大模型解析案例中的图片/Visio 图，并把占位符替换为解析内容。

    处理两类对象
    ----
    - image_files：正文直接插入的位图（extract_images 提取），占位符 [图片: filename]；
    - visio_files：Visio OLE 嵌入对象（extract_ole_objects 提取，.vsd/.vsdx），
      占位符 [Visio对象: filename]，先用 LibreOffice 渲染成 png 再发大模型。

    参数
    ----
    cases      : parse_typical_cases / parse_single_case 的返回列表（就地修改）
    image_dir  : 位图保存目录（解析时 extract_images 的 save_dir）
    model_type : 大模型标识（透传给 query_llm）
    visio_dir  : Visio 文件保存目录（解析时 extract_ole_objects 的 save_dir），
                 传入时 Visio 图也参与大模型解析
    batch_size : 每次请求携带的图片数（默认 10，图片多时自动分批）
    prompt     : 可选，自定义提示词；默认 DOC_IMAGE_PROMPT_TEMPLATE

    替换与清理规则
    ----
    - 占位符被解析内容整体替换，替换发生在入库之前，add_cases 无需改动；
    - 解析失败/回复为空/转换失败的图：占位符原样保留，不阻断整体流程；
    - 大模型调用抛异常：记录并跳过该批，其余批次继续；
    - 流程结束后删除位图原图与全部临时 png，并清空 case['image_files']
      （位图无保存使用需求）；
    - Visio 的 .vsd/.vsdx 源文件保留（原有附件功能不动），case['visio_files'] 保留，
      只删除渲染出的临时 png。
    """
    if not cases:
        return cases

    # 汇总待解析对象：（文件路径, 占位符前缀），按出现顺序去重
    items = []
    seen = set()
    for case in cases:
        for name in case.get('image_files', []):
            p = os.path.join(image_dir, name)
            if os.path.isfile(p) and p not in seen:
                seen.add(p)
                items.append((p, '图片'))
        if visio_dir:
            for name in case.get('visio_files', []):
                if not name.lower().endswith(('.vsd', '.vsdx')):
                    continue
                p = os.path.join(visio_dir, name)
                if os.path.isfile(p) and p not in seen:
                    seen.add(p)
                    items.append((p, 'Visio对象'))

    if not items:
        return cases

    # 发送前统一转换为大模型可识别的 png，并分成两组：
    # 普通图片组（convert_for_llm 转格式，用转录提示词）
    # Visio 组（convert_visio_to_png 渲染，用 Mermaid 提示词）
    # send_to_orig 记录 发送路径 -> 原始路径，解析回复时映射回原始文件名做占位符替换
    # tmp_files 记录需要清理的临时文件（位图原图 + 转换/渲染出的 png）
    normal_sends = []
    vsd_sends = []
    send_to_orig = {}
    tmp_files = []
    render_dir = image_dir or visio_dir
    for p, marker in items:
        if marker == 'Visio对象':
            sp = convert_visio_to_png(p, render_dir)
            if sp is None:
                continue
            tmp_files.append(sp)  # 渲染出的临时 png，用完即删（vsd 源文件保留）
            vsd_sends.append(sp)
        else:
            sp = convert_for_llm(p)
            tmp_files.append(p)  # 位图原图用完即删
            if sp != p:
                tmp_files.append(sp)  # 转换出的临时 png
            normal_sends.append(sp)
        send_to_orig[sp] = p
    marker_of_orig = {p: marker for p, marker in items}

    if not normal_sends and not vsd_sends:
        return cases

    try:
        # 两组分别分批调大模型：普通图片转录，Visio 转 Mermaid 代码块
        parsed = {}
        for sp, content in _query_image_group(normal_sends, prompt or DOC_IMAGE_PROMPT_TEMPLATE,
                                              model_type, query_llm, batch_size).items():
            parsed[send_to_orig.get(sp, sp)] = content
        for sp, content in _query_image_group(vsd_sends, VSD_MERMAID_PROMPT_TEMPLATE,
                                              model_type, query_llm, batch_size).items():
            # Mermaid 结果校验：不含 mermaid/graph/flowchart 视为失败，占位符保留
            if content and not _is_valid_mermaid(content):
                print('Visio 解析结果不是 Mermaid 代码，视为失败（占位符保留）: {}'.format(sp))
                content = ''
            parsed[send_to_orig.get(sp, sp)] = content

        # 占位符替换：原始文件名 -> 解析内容（内容为空的保留占位符）
        # 两类占位符都处理：[图片: name] 和 [Visio对象: name]
        for case in cases:
            if not case.get('image_files') and not case.get('visio_files'):
                continue
            for field in IMAGE_TEXT_FIELDS:
                text = case.get(field)
                if not text or ('[图片:' not in text and '[Visio对象:' not in text):
                    continue
                for p, content in parsed.items():
                    if not content:
                        continue
                    name = os.path.basename(p)
                    marker = marker_of_orig.get(p, '图片')
                    text = text.replace('[{}: {}]'.format(marker, name), content.rstrip())
                case[field] = text
    finally:
        # 无论解析成功与否，删除位图原图与全部临时 png，并清空 image_files 引用；
        # Visio 源文件与 visio_files 字段保留
        for p in set(tmp_files):
            try:
                if os.path.isfile(p):
                    os.remove(p)
            except Exception:
                pass
        for case in cases:
            if case.get('image_files'):
                case['image_files'] = []

    return cases


# ==================== 自动路由入口 ====================

def parse_doc_auto(source, visio_dir, image_dir=None, model_type=None, query_llm=None):
    """自动探测文档类型：存在三级标题 -> 标准多案例；否则 -> 单案例模板。

    image_dir / model_type / query_llm 三个参数同时传入时，
    解析完成后自动用大模型解析图片、把占位符替换为解析内容并删除图片文件；
    不传时行为与原版完全一致（不提取图片、不调大模型）。"""
    import io
    if hasattr(source, 'read'):
        data = source.read()
    else:
        with open(source, 'rb') as f:
            data = f.read()

    doc = Document(io.BytesIO(data))
    is_multi = False
    for p in doc.paragraphs:
        if get_heading_level(p) == CASE_HEADING_LEVEL:
            is_multi = True
            break

    if is_multi:
        cases = parse_typical_cases(io.BytesIO(data), visio_dir, image_dir, model_type, query_llm)
    else:
        cases = parse_single_typical_case(io.BytesIO(data), visio_dir, image_dir, model_type, query_llm)

    return cases


def probe(file_path):
    """调试工具：打印每个段落的标题级别、样式名、文本前40字"""
    doc = Document(file_path)
    for p in doc.paragraphs:
        t = p.text.strip()
        if t:
            print('[{}] {:<15} | {}'.format(get_heading_level(p), p.style.name, t[:40]))


# ============ 结构探测函数 (核心修改) ============
def detect_document_structure(doc):
    """
    扫描文档，判断标题层级结构，返回解析策略配置
    策略定义：
    1. 'standard': 存在 Level 3 (案例) 和 Level 4 (小节)
    2. 'level1_all': 最高级是 Level 1，且没有 Level 2/3。靠关键词区分案例和小节。
    3. 'level1_l2': 存在 Level 1 (案例) 和 Level 2 (小节)。
    """
    levels_found = set()
    has_l1 = False
    has_l2 = False
    has_l3 = False

    # 第一次扫描：统计存在的标准标题级别
    for block in iter_block_items(doc):
        if isinstance(block, Paragraph):
            level = get_heading_level(block)
            if level:
                levels_found.add(level)
                if level == 1: has_l1 = True
                if level == 2: has_l2 = True
                if level == 3: has_l3 = True

    # 策略判断
    if has_l3:
        # 标准模式：Level 3 = 案例，Level 4 = 小节
        return 'standard'

    if has_l1 and not has_l2 and not has_l3:
        # 场景 B1：所有标题都是 Level 1
        # 需要靠关键词区分：包含“案例/问题”的是案例，包含“概述/机理”的是小节
        return 'level1_all'

    if has_l1 and has_l2 and not has_l3:
        # 场景 B2：Level 1 = 案例，Level 2 = 小节
        return 'level1_l2'

    # 兜底：如果既没有 L3，也没有 L1，或者结构混乱
    return 'unknown'


if __name__ == '__main__':
    file_path = r"C:\Users\Administrator\Desktop\知识库文档(公开)\案例\2025年案例模板（公开）.docx"
    # file_path = r"C:\Users\Administrator\Desktop\知识库文档(公开)\案例\2024年示例(公开).docx"
    # file_path = r"C:\Users\Administrator\Desktop\知识库文档(公开)\案例\2025年示例(公开).docx"
    # probe(r'C:\Users\Administrator\Desktop\知识库文档(公开)\案例\2025年案例模板（公开）.docx')
    # cases = parse_typical_cases(r'C:\Users\Administrator\Desktop\知识库文档(公开)\案例\2024年示例(公开).docx', visio_dir='visio_files')
    # cases = parse_typical_cases(r'C:\Users\Administrator\Desktop\知识库文档(公开)\案例\2025年示例(公开).docx', visio_dir='visio_files')
    # cases = parse_single_typical_case(r'C:\Users\Administrator\Desktop\知识库文档(公开)\案例\2025年案例模板（公开）.docx', visio_dir='visio_files')

    if os.path.exists(file_path):
        # 先探测结构
        doc = Document(file_path)
        mode = detect_document_structure(doc)
        print(f"=== 检测到文档结构模式: {mode} ===")

        if mode == 'standard':
            cases = parse_typical_cases(file_path, visio_dir='visio_files', image_dir='image_files', model_type='modelE')
        else:
            cases = parse_single_typical_case(file_path, visio_dir='visio_files', image_dir='image_files', model_type='modelE')

        print(f'共解析出 {len(cases)} 个案例')
        for i, c in enumerate(cases, 1):
            print(f'===== 案例{i}: {c["title"]} =====')
            print(c)
            print('visio_files:', c['visio_files'])
            print("-" * 30)
    else:
        print(f"文件未找到：{file_path}")
