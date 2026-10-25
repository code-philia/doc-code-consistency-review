import base64
import os
import re
import subprocess

from utils.word_parser import VectorConverter
from .prompt import MD_IMAGE_PROMPT_TEMPLATE
from pathlib import Path

# ---------------------------------------------------------------------------
# 批量提示词模板：要求大模型按 imageN: 逐图输出，保证回复可被解析
# ---------------------------------------------------------------------------
BATCH_PROMPT_TEMPLATE = MD_IMAGE_PROMPT_TEMPLATE

# ---------------------------------------------------------------------------
# 通用正则：支持 <img> 标签与 Markdown ![]() 两种图片引用形式
# ---------------------------------------------------------------------------
IMG_TAG_SRC_RE = re.compile(r'<img\b[^>]*\bsrc\s*=\s*"([^"]+)"', re.IGNORECASE)
MD_IMG_RE = re.compile(r"!\[[^\]]*\]\(\s*([^)\s]+)\s*\)")

# 常见图片格式 -> MIME 类型
_IMAGE_MIME = {
    "png": "image/png",
    "jpg": "image/jpeg",
    "jpeg": "image/jpeg",
    "gif": "image/gif",
    "webp": "image/webp",
    "bmp": "image/bmp",
}


def _read_text(path: str) -> str:
    """读取文本文件（兼容带/不带 BOM，保留原换行）。"""
    with open(path, "r", encoding="utf-8-sig", newline="") as f:
        return f.read()


def _write_text(path: str, content: str) -> None:
    """写回文本文件（保留原换行风格，不自动转 \r\n）。"""
    with open(path, "w", encoding="utf-8", newline="") as f:
        f.write(content)


# ===========================================================================
# 函数1：读取 md 中的图片信息（图片名称）-> 拼接 media 目录下的完整路径
# ===========================================================================
def get_image_paths(md_path: str, media_dir: str = None) -> list[str]:
    """传入 md 文件路径，读取其中的图片信息（图片名称），拼接出完整路径。

    参数
    ----
    md_path : Markdown 文件路径
    media_dir : 图片 文件夹路径

    返回
    ----
    图片绝对路径列表（按文档中出现顺序去重），形如：
        ['<md目录>/media/image1.png', '<md目录>/media/image2.png', ...]

    规则
    ----
    - 图片路径固定为 md 同级目录下的 media 文件夹：<md目录>/media/<图片名称>；
    - 无论 md 里写的是 "media/image1.png"、"image1.png" 还是 "子目录/image1.png"，
      统一取图片文件名后拼到 media 目录下；
    - 同一张图在文档中多次出现时只保留一个路径（避免重复发给大模型）。
    """
    if not os.path.isfile(md_path):
        print(f"找不到 md 文件：{md_path}")
        return []

    text = _read_text(md_path)
    if not media_dir:
        md_dir = os.path.dirname(os.path.abspath(md_path))
        media_dir = os.path.join(md_dir, "media")

    # 转换
    # convert_vector_to_png(media_dir)
    VectorConverter().convert_dir(media_dir)

    # 收集文档中出现过的图片名称（两种引用形式都支持）
    names: list[str] = []
    for m in IMG_TAG_SRC_RE.finditer(text):          # <img src="media/image1.png" id="image1">
        names.append(os.path.basename(m.group(1).replace("\\", "/")))
    for m in MD_IMG_RE.finditer(text):               # ![alt](media/image1.png)
        names.append(os.path.basename(m.group(1).replace("\\", "/")))

    # 去重保序，并拼接为 media 目录下的完整路径
    paths: list[str] = []
    seen: set[str] = set()
    for name in names:
        if not name or name in seen:
            continue
        seen.add(name)
        paths.append(os.path.normpath(os.path.join(media_dir, name)))
    return paths


# ===========================================================================
# 函数2：读取图片 -> 转成多模态大模型的 content_list
# ===========================================================================
def image_to_content_list(image_path: str, text: str = "") -> list[dict]:
    """读取图片，转成多模态大模型读取图片的 content_list 格式。

    参数
    ----
    image_path : 图片完整路径
    text       : 可选的文字内容（如提示词/上下文），默认空字符串

    返回
    ----
    [
        {"type": "text", "text": "..."},
        {"type": "image_url", "image_url": {"url": "data:image/png;base64,...."}}
    ]
    其中图片以 base64 data URI 形式内嵌，可直接作为大模型接口的 content 传入。
    """
    if not os.path.isfile(image_path):
        print(f"找不到图片：{image_path}")
        return []

    with open(image_path, "rb") as f:
        b64 = base64.b64encode(f.read()).decode("ascii")

    ext = os.path.splitext(image_path)[1].lstrip(".").lower()
    mime = _IMAGE_MIME.get(ext, "image/png")

    return [
        {"type": "text", "text": text},
        {"type": "image_url", "image_url": {"url": f"data:{mime};base64,{b64}"}},
    ]


# ===========================================================================
# 函数3：遍历 data -> 读取 md -> 把对应内容写入对应图片下方
# ===========================================================================
def write_content_to_md(md_path: str, data: dict[str, str],
                        output: str | None = None) -> dict:
    """遍历函数3返回的 dict，读取 md，把每个图片路径对应的内容写入图片下方。

    参数
    ----
    md_path : Markdown 文件路径（作为传入参数）
    data    : 函数3返回的 dict {图片路径: 对应内容}（作为传入参数）；
              内容为空的键会被跳过
    output  : 可选，输出到新文件；None 表示就地覆盖原 md

    返回
    ----
    {
        "filled":      实际写入的图片数,
        "skipped":     传入 data 中未匹配到图片或内容为空的键列表,
        "content":     回填后的完整文档内容,
        "output_path": 实际写出的路径,
    }

    写入规则
    ----
    - 按 md 中出现的图片（<img> 或 ![]()）逐行匹配：取图片文件名与 data 的
      路径 key 的文件名对应；
    - 内容（纯文本字符串）直接写入图片引用行的下一行；
    - 同一张图在 md 中多次出现时，每个出现位置都会写入；
    - 该流程在 md 生成后只执行一次，不处理重复执行时替换旧内容的情况。
    """
    if not os.path.isfile(md_path):
        print(f"找不到 md 文件：{md_path}")

    text = _read_text(md_path)
    newline = "\r\n" if "\r\n" in text else "\n"
    lines = text.splitlines()

    # 图片文件名 -> 对应内容（key 为图片路径，这里取文件名做匹配）
    content_by_name: dict[str, str] = {}
    for image_path, content in (data or {}).items():
        if not content:
            continue
        name = os.path.basename(str(image_path).replace("\\", "/"))
        content_by_name[name] = str(content).rstrip()

    def _insert_for_line(i: int, src: str) -> bool:
        """在第 i 行（图片引用行）的下一行直接写入对应内容。"""
        name = os.path.basename(src.replace("\\", "/"))
        content = content_by_name.get(name)
        if not content:
            return False
        # 直接写入图片引用行的下一行
        lines[i + 1:i + 1] = ["\n" + content + "\n"]
        return True

    matched: set[str] = set()
    # 自下而上扫描，避免插入导致行号偏移
    for i in range(len(lines) - 1, -1, -1):
        line = lines[i]
        if "<img" in line.lower():
            m = IMG_TAG_SRC_RE.search(line)
            if m and _insert_for_line(i, m.group(1)):
                matched.add(os.path.basename(m.group(1).replace("\\", "/")))
        else:
            m = MD_IMG_RE.search(line)
            if m and _insert_for_line(i, m.group(1)):
                matched.add(os.path.basename(m.group(1).replace("\\", "/")))

    content = "\n".join(lines)
    if newline == "\r\n":
        content = content.replace("\n", "\r\n")
    if not content.endswith(newline):
        content += newline

    out_path = os.path.abspath(output) if output else os.path.abspath(md_path)
    _write_text(out_path, content)

    # 统计：传入但未写入的键（未匹配到图片 / 内容为空 / 已是相同内容）
    skipped = []
    for image_path in (data or {}):
        name = os.path.basename(str(image_path).replace("\\", "/"))
        if not (data or {}).get(image_path) or name not in matched:
            skipped.append(image_path)

    return {
        "filled": len(matched),
        "skipped": skipped,
        "content": content,
        "output_path": out_path,
    }


# ===========================================================================
# 函数4：遍历 data -> 读取 md -> 用对应内容直接替换对应图片
# ===========================================================================
def replace_image_with_content(md_path: str, data: dict[str, str],
                               output: str | None = None) -> dict:
    """遍历函数3返回的 dict，读取 md，用每个图片路径对应的内容直接替换该图片。

    与函数4 的区别：
        write_content_to_md          -> 内容写入图片引用行的下一行，图片保留；
        replace_image_with_content   -> 图片引用行本身被内容替换，图片不再保留。

    参数
    ----
    md_path : Markdown 文件路径（作为传入参数）
    data    : 函数3返回的 dict {图片路径: 对应内容}（作为传入参数）；
              内容为空的键会被跳过（对应图片原样保留）
    output  : 可选，输出到新文件；None 表示就地覆盖原 md

    返回
    ----
    {
        "replaced":    实际替换的图片名数量,
        "skipped":     传入 data 中未匹配到图片或内容为空的键列表,
        "content":     替换后的完整文档内容,
        "output_path": 实际写出的路径,
    }

    替换规则
    ----
    - 按 md 中出现的图片（<img> 或 ![]()）逐行匹配：取图片文件名与 data 的
      路径 key 的文件名对应；
    - 图片引用行被对应内容整体替换（内容含多行时按多行展开）；
    - 同一张图在 md 中多次出现时，每个出现位置都会被替换；
    - 该流程在 md 生成后只执行一次，不处理重复执行时替换旧内容的情况。
    """
    if not os.path.isfile(md_path):
        print(f"找不到 md 文件：{md_path}")

    text = _read_text(md_path)
    newline = "\r\n" if "\r\n" in text else "\n"
    lines = text.splitlines()

    # 图片文件名 -> 对应内容（key 为图片路径，这里取文件名做匹配）
    content_by_name: dict[str, str] = {}
    for image_path, content in (data or {}).items():
        if not content:
            continue
        name = os.path.basename(str(image_path).replace("\\", "/"))
        content_by_name[name] = str(content).rstrip()

    # 先收集要替换的位置 (行号, 内容)，再自下而上替换，避免行号偏移
    targets: list[tuple[int, str]] = []
    matched: set[str] = set()
    for i, line in enumerate(lines):
        src = None
        if "<img" in line.lower():
            m = IMG_TAG_SRC_RE.search(line)
            if m:
                src = m.group(1)
        else:
            m = MD_IMG_RE.search(line)
            if m:
                src = m.group(1)
        if src is None:
            continue
        name = os.path.basename(src.replace("\\", "/"))
        content = content_by_name.get(name)
        if not content:
            continue
        targets.append((i, content))
        matched.add(name)

    # 自下而上替换：图片引用行被内容整体替换（多行内容按行展开）
    for i, content in reversed(targets):
        lines[i:i + 1] = content.splitlines()

    content = "\n".join(lines)
    if newline == "\r\n":
        content = content.replace("\n", "\r\n")
    if not content.endswith(newline):
        content += newline

    out_path = os.path.abspath(output) if output else os.path.abspath(md_path)
    _write_text(out_path, content)

    # 统计：传入但未替换的键（未匹配到图片 / 内容为空）
    skipped = []
    for image_path in (data or {}):
        name = os.path.basename(str(image_path).replace("\\", "/"))
        if not (data or {}).get(image_path) or name not in matched:
            skipped.append(image_path)

    return {
        "replaced": len(matched),
        "skipped": skipped,
        "content": content,
        "output_path": out_path,
    }


# ---------------------------------------------------------------------------
# 函数5：把多张图片组装成一个 content_list（一次性发给大模型）
# ---------------------------------------------------------------------------
def build_batch_content_list(image_paths: list[str],
                             prompt: str | None = None) -> list[dict]:
    """把多张图片组装成一个多模态 content_list，一次请求发给大模型。

    参数
    ----
    image_paths : 图片路径列表（函数1 get_image_paths 的返回值）
    prompt      : 可选，提示词；默认使用 BATCH_PROMPT_TEMPLATE（按 imageN: 输出）

    返回
    ----
    [
        {"type": "text", "text": "请逐一解析以下 N 张图片……"},
        {"type": "image_url", "image_url": {"url": "data:image/png;base64,..."}},   # 第1张
        {"type": "image_url", "image_url": {"url": "data:image/png;base64,..."}},   # 第2张
        ...
    ]
    """
    if not image_paths:
        print("image_paths 为空，没有可发送的图片")
        return []

    n = len(image_paths)
    text = prompt or BATCH_PROMPT_TEMPLATE.format(n=n)

    content_list: list[dict] = [{"type": "text", "text": text}]
    for path in image_paths:
        # 复用函数2：单张图片 -> content_list，取其 image_url 项追加到批量列表
        single = image_to_content_list(path)
        image_item = next(
            (item for item in single if item.get("type") == "image_url"), None
        )
        if image_item is None:
            print(f"图片转 content_list 失败：{path}")
        else:
            content_list.append(image_item)
    #print(f"图片 URL: {image_paths}")
    print(f"图片一共有：{len(content_list)}")
    return content_list if len(content_list) > 1 else []


# ---------------------------------------------------------------------------
# 函数6：从大模型回复中解析出每张图片对应的内容
# ---------------------------------------------------------------------------
# 回复中的图片标记形如 "image1: 内容"（兼容 image 1 / IMAGE1 / image01 / 中文冒号；可跨行）。
#
# 匹配机制（如何确定回复中的哪段内容属于哪张图片）：
#   1. 发送给大模型时，content_list 按 image_paths 的顺序排列图片，
#      提示词要求大模型按 "image1:/image2:/..." 逐图输出，
#      其中 imageN 的 N 就是图片的发送序号（第 N 张）；
#   2. 解析时把序号与路径对应起来：第 N 张图片 -> "imageN"（不依赖文件名）；
#   3. 从回复中按 "imageN:" 标记切出每段内容，序号归一化后查回对应路径。
#
# 两个正则：
#   STRICT 要求标记出现在行首（仅允许前导空白）——图片内容正文里若恰好出现
#           "image2:" 这类字样，不会把内容误切，优先使用；
#   LOOSE  允许标记出现在任意位置——用于 STRICT 未覆盖到的序号（如大模型把
#           "image1: 内容" 紧跟在上文后同一行输出时）作补充。
RE_IMAGE_BLOCK_STRICT = re.compile(
    r"(?:^|\r?\n)[ \t]*image\s*(\d+)\s*[:：]\s*(.*?)"
    r"(?=(?:^|\r?\n)[ \t]*image\s*\d+\s*[:：]|\Z)",
    re.IGNORECASE | re.DOTALL,
)
RE_IMAGE_BLOCK_LOOSE = re.compile(
    r"image\s*(\d+)\s*[:：]\s*(.*?)(?=image\s*\d+\s*[:：]|\Z)",
    re.IGNORECASE | re.DOTALL,
)
RE_IMAGE_LINE = re.compile(r"image\s*(\d+)\s*[:：]\s*(.*)$", re.IGNORECASE)


def parse_batch_reply(reply: str, image_paths: list[str]) -> dict[str, str]:
    """从大模型回复中解析出每张图片对应的内容。

    参数
    ----
    reply      : 大模型返回的整段回复文本（纯文本字符串）
    image_paths: 图片路径列表（与发送给大模型时的顺序一致）

    返回
    ----
    {图片路径: 对应内容}，与 write_content_to_md 的入参 data 格式一致；
    回复中缺失的图片路径补空字符串，保证覆盖全部图片。
    """
    if not isinstance(reply, str) or not reply.strip():
        print("大模型回复为空")
        return {}

    # 图片发送顺序 -> imageN 标识：第 N 张图片 = imageN（与提示词约定一致，
    # 不依赖文件名；即使图片编号不连续或文件名不是 imageN 也能正确对应）
    id_to_path: dict[str, str] = {
        f"image{i + 1}": p for i, p in enumerate(image_paths)
    }

    def _blocks(pattern) -> dict[str, str]:
        out: dict[str, str] = {}
        for idx, content in pattern.findall(reply):
            key = "image" + str(int(idx))  # 归一化：IMAGE 1 / image01 / image 2 -> image1/image2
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
                key = "image" + str(int(m.group(1)))
                if key in id_to_path:
                    blocks[key] = m.group(2).strip()

    # 序号 -> 路径，缺失的图片补空字符串，保证返回 dict 覆盖全部图片
    result: dict[str, str] = {id_to_path[k]: v for k, v in blocks.items()}
    for p in image_paths:
        result.setdefault(p, "")
    return result


# 函数7 图片格式转换
def convert_vector_to_png(image_dir):
    try:
        image_dir = Path(image_dir)

        vector_files = []
        for ext in ("*.emf", "*.wmf",):
            vector_files.extend(image_dir.glob(ext))

        if not vector_files:
            print("没有找到 EMF/WMF 文件")

        for vec in vector_files:
            png = vec.with_suffix(".png")
            if png.exists():
                print(f"跳过 （已存在）: {png.name}")
                continue
            result = subprocess.run(
                ["soffice", "--headless", "--convert-to", "png",
                 str(vec), "--outdir", str(image_dir)],
                capture_output=True, text=True
            )

            if result.returncode == 0 and png.exists():
                print(f"转换成功！ {vec.name} -> {png.name}")
            else:
                print(f"转换失败: {vec.name}")
    except BaseException as e:
        print(f"转换过程中出错了： {e}")


if __name__ == "__main__":
    pass
