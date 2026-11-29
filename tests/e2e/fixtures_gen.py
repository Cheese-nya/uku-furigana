"""Deterministic real PDF and EPUB fixture generator for opaque-box E2E tests.

Uses pycairo + PyGObject (Pango/PangoCairo) + Pillow + Python stdlib (zipfile, hashlib).
Never imports or inspects `app/` internals.
"""

from __future__ import annotations

import argparse
import hashlib
import io
import re
import shutil
import struct
import zipfile
from dataclasses import dataclass
from pathlib import Path

import cairo
import gi
from PIL import Image, ImageDraw, ImageFont

gi.require_version("Pango", "1.0")
gi.require_version("PangoCairo", "1.0")
from gi.repository import Pango, PangoCairo  # noqa: E402

E2E_DIR = Path(__file__).resolve().parent
REPO_ROOT = E2E_DIR.parents[1]
DEFAULT_FIXTURES_DIR = E2E_DIR / ".generated_fixtures"
NOTO_TTF = REPO_ROOT / "public" / "fonts" / "NotoSansJP-Regular.ttf"

ENCRYPTED_PDF_PASSWORD = "uku-secret"
FIXED_PDF_ISO_DATE = "2026-01-01T00:00:00+00:00"
FIXED_ZIP_DATE_TIME = (2026, 1, 1, 0, 0, 0)

_PDF_PADDING = bytes.fromhex(
    "28bf4e5e4e758a4164004e56fffa0108"
    "2e2e00b6d0683e802f0ca9fe6453697a"
)


def _rc4(key: bytes, data: bytes) -> bytes:
    s = list(range(256))
    j = 0
    klen = len(key)
    for i in range(256):
        j = (j + s[i] + key[i % klen]) & 0xFF
        s[i], s[j] = s[j], s[i]
    out = bytearray(len(data))
    i = 0
    j = 0
    for idx, byte in enumerate(data):
        i = (i + 1) & 0xFF
        j = (j + s[i]) & 0xFF
        s[i], s[j] = s[j], s[i]
        out[idx] = byte ^ s[(s[i] + s[j]) & 0xFF]
    return bytes(out)


def _pad_pdf_password(pwd: str) -> bytes:
    raw = pwd.encode("latin-1", errors="replace")[:32]
    return (raw + _PDF_PADDING)[:32]


def _pdf_escape_literal(raw: bytes) -> bytes:
    out = bytearray()
    for b in raw:
        if b in (0x28, 0x29, 0x5C):  # ( ) \
            out.append(0x5C)
            out.append(b)
        elif b == 0x0A:
            out.extend(b"\\n")
        elif b == 0x0D:
            out.extend(b"\\r")
        else:
            out.append(b)
    return bytes(out)


def _pdf_unescape_literal(inner: bytes) -> bytes:
    out = bytearray()
    i = 0
    n = len(inner)
    while i < n:
        b = inner[i]
        if b != 0x5C:
            out.append(b)
            i += 1
            continue
        i += 1
        if i >= n:
            break
        esc = inner[i]
        i += 1
        if esc == ord("n"):
            out.append(0x0A)
        elif esc == ord("r"):
            out.append(0x0D)
        elif esc == ord("t"):
            out.append(0x09)
        elif esc == ord("b"):
            out.append(0x08)
        elif esc == ord("f"):
            out.append(0x0C)
        elif esc in (0x0A, 0x0D):
            if esc == 0x0D and i < n and inner[i] == 0x0A:
                i += 1
        elif 0x30 <= esc <= 0x37:
            digits = bytes([esc])
            for _ in range(2):
                if i < n and 0x30 <= inner[i] <= 0x37:
                    digits += bytes([inner[i]])
                    i += 1
                else:
                    break
            out.append(int(digits, 8) & 0xFF)
        else:
            out.append(esc)
    return bytes(out)


def _encrypt_pdf_strings_in_dict_bytes(body: bytes, obj_key: bytes) -> bytes:
    """Encrypt PDF literal (...) and hex <...> strings inside an object body outside streams."""
    out = bytearray()
    i = 0
    n = len(body)
    while i < n:
        ch = body[i]
        if ch == 0x25:  # % comment
            nl = body.find(b"\n", i)
            if nl < 0:
                out.extend(body[i:])
                break
            out.extend(body[i : nl + 1])
            i = nl + 1
        elif ch == 0x28:  # ( literal string
            depth = 1
            j = i + 1
            while j < n and depth > 0:
                c = body[j]
                if c == 0x5C:
                    j += 2
                    continue
                if c == 0x28:
                    depth += 1
                elif c == 0x29:
                    depth -= 1
                j += 1
            raw_plain = _pdf_unescape_literal(body[i + 1 : j - 1])
            enc = _rc4(obj_key, raw_plain)
            out.append(0x28)
            out.extend(_pdf_escape_literal(enc))
            out.append(0x29)
            i = j
        elif ch == 0x3C:
            if i + 1 < n and body[i + 1] == 0x3C:  # << dict opener
                out.extend(b"<<")
                i += 2
            else:
                end = body.find(b">", i + 1)
                if end < 0:
                    out.extend(body[i:])
                    break
                hex_bytes = re.sub(rb"\s+", b"", body[i + 1 : end])
                if len(hex_bytes) % 2 == 1:
                    hex_bytes += b"0"
                raw_plain = bytes.fromhex(hex_bytes.decode("ascii"))
                enc = _rc4(obj_key, raw_plain)
                out.append(0x3C)
                out.extend(enc.hex().encode("ascii"))
                out.append(0x3E)
                i = end + 1
        elif ch == 0x3E and i + 1 < n and body[i + 1] == 0x3E:
            out.extend(b">>")
            i += 2
        else:
            out.append(ch)
            i += 1
    return bytes(out)


def _rebuild_pdf14_with_xref(
    header: bytes,
    objects: list[tuple[int, int, bytes]],
    root_num: int,
    info_num: int | None,
    encrypt_num: int | None = None,
    file_id: bytes | None = None,
) -> bytes:
    buf = bytearray()
    buf.extend(header)
    offsets: dict[int, int] = {}
    for obj_num, gen_num, body in sorted(objects, key=lambda item: item[0]):
        offsets[obj_num] = len(buf)
        buf.extend(f"{obj_num} {gen_num} obj\n".encode("ascii"))
        buf.extend(body)
        if not body.endswith(b"\n"):
            buf.extend(b"\n")
        buf.extend(b"endobj\n")

    max_obj = max(offsets.keys(), default=0)
    xref_pos = len(buf)
    buf.extend(f"xref\n0 {max_obj + 1}\n".encode("ascii"))
    buf.extend(b"0000000000 65535 f \n")
    for obj_num in range(1, max_obj + 1):
        off = offsets.get(obj_num)
        if off is None:
            buf.extend(b"0000000000 65535 f \n")
        else:
            buf.extend(f"{off:010d} 00000 n \n".encode("ascii"))

    buf.extend(b"trailer\n<<\n")
    buf.extend(f"  /Size {max_obj + 1}\n".encode("ascii"))
    buf.extend(f"  /Root {root_num} 0 R\n".encode("ascii"))
    if info_num is not None:
        buf.extend(f"  /Info {info_num} 0 R\n".encode("ascii"))
    if encrypt_num is not None:
        buf.extend(f"  /Encrypt {encrypt_num} 0 R\n".encode("ascii"))
    if file_id is not None:
        id_hex = file_id.hex()
        buf.extend(f"  /ID [ <{id_hex}> <{id_hex}> ]\n".encode("ascii"))
    buf.extend(b">>\nstartxref\n")
    buf.extend(f"{xref_pos}\n%%EOF\n".encode("ascii"))
    return bytes(buf)


def _parse_pdf14_objects(pdf_bytes: bytes) -> tuple[bytes, list[tuple[int, int, bytes]], int, int | None]:
    first_obj = re.search(rb"\b\d+\s+\d+\s+obj\b", pdf_bytes)
    assert first_obj is not None, "Invalid PDF 1.4 fixture source"
    header = pdf_bytes[: first_obj.start()]
    objects: list[tuple[int, int, bytes]] = []
    pos = first_obj.start()
    obj_re = re.compile(rb"(\d+)\s+(\d+)\s+obj\r?\n")
    while True:
        m = obj_re.search(pdf_bytes, pos)
        if not m:
            break
        obj_num = int(m.group(1))
        gen_num = int(m.group(2))
        body_start = m.end()
        end_m = re.search(rb"\r?\nendobj\b", pdf_bytes[body_start:])
        if not end_m:
            # Handle single-line `N 0 obj ... endobj`
            end_m = re.search(rb"endobj\b", pdf_bytes[body_start:])
            assert end_m is not None
        body = pdf_bytes[body_start : body_start + end_m.start()]
        objects.append((obj_num, gen_num, body))
        pos = body_start + end_m.end()

    root_m = re.search(rb"/Root\s+(\d+)\s+0\s+R", pdf_bytes)
    info_m = re.search(rb"/Info\s+(\d+)\s+0\s+R", pdf_bytes)
    assert root_m is not None
    root_num = int(root_m.group(1))
    info_num = int(info_m.group(1)) if info_m else None
    return header, objects, root_num, info_num


def _encrypt_pdf14_rc4(pdf_bytes: bytes, user_password: str, owner_password: str = "uku-owner") -> bytes:
    """Apply PDF Standard RC4-40 (V=1, R=2) encryption to a PDF 1.4 byte stream."""
    header, objects, root_num, info_num = _parse_pdf14_objects(pdf_bytes)
    file_id = hashlib.md5(b"uku-furigana-e2e-encrypted-pdf-id").digest()
    padded_owner = _pad_pdf_password(owner_password)
    padded_user = _pad_pdf_password(user_password)

    # Algorithm 3 (R=2)
    owner_key = hashlib.md5(padded_owner).digest()[:5]
    o_val = _rc4(owner_key, padded_user)

    # Algorithm 2 (R=2, P=-4 = 0xFFFFFFFC little-endian)
    perm_int = -4
    perm_le = struct.pack("<i", perm_int)
    enc_key = hashlib.md5(padded_user + o_val + perm_le + file_id).digest()[:5]

    # Algorithm 4 (R=2)
    u_val = _rc4(enc_key, _PDF_PADDING)

    encrypted_objects: list[tuple[int, int, bytes]] = []
    for obj_num, gen_num, body in objects:
        obj_key = hashlib.md5(enc_key + struct.pack("<IH", obj_num, gen_num)[:5]).digest()[:10]
        stream_m = re.search(rb"\bstream\r?\n", body)
        if stream_m:
            dict_part = body[: stream_m.start()]
            stream_data_start = stream_m.end()
            endstream_idx = body.rfind(b"endstream")
            assert endstream_idx > stream_data_start
            raw_stream = body[stream_data_start:endstream_idx]
            if raw_stream.endswith(b"\r\n"):
                stream_payload = raw_stream[:-2]
                stream_tail = b"\r\n"
            elif raw_stream.endswith(b"\n"):
                stream_payload = raw_stream[:-1]
                stream_tail = b"\n"
            else:
                stream_payload = raw_stream
                stream_tail = b""
            enc_dict = _encrypt_pdf_strings_in_dict_bytes(dict_part, obj_key)
            enc_stream = _rc4(obj_key, stream_payload)
            new_body = enc_dict + b"stream\n" + enc_stream + stream_tail + b"endstream"
        else:
            new_body = _encrypt_pdf_strings_in_dict_bytes(body, obj_key)
        encrypted_objects.append((obj_num, gen_num, new_body))

    encrypt_num = max(o[0] for o in encrypted_objects) + 1
    encrypt_dict = (
        f"<<\n"
        f"  /Filter /Standard\n"
        f"  /V 1\n"
        f"  /R 2\n"
        f"  /Length 40\n"
        f"  /P {perm_int}\n"
        f"  /O <{o_val.hex()}>\n"
        f"  /U <{u_val.hex()}>\n"
        f">>"
    ).encode("ascii")
    encrypted_objects.append((encrypt_num, 0, encrypt_dict))
    return _rebuild_pdf14_with_xref(
        header,
        encrypted_objects,
        root_num=root_num,
        info_num=info_num,
        encrypt_num=encrypt_num,
        file_id=file_id,
    )


def _add_page_labels_to_pdf14(pdf_bytes: bytes, nums_expr: str) -> bytes:
    header, objects, root_num, info_num = _parse_pdf14_objects(pdf_bytes)
    updated: list[tuple[int, int, bytes]] = []
    for obj_num, gen_num, body in objects:
        if obj_num == root_num:
            idx = body.rfind(b">>")
            assert idx >= 0
            insertion = f"\n  /PageLabels << /Nums [ {nums_expr} ] >>\n".encode("ascii")
            body = body[:idx] + insertion + body[idx:]
        updated.append((obj_num, gen_num, body))
    return _rebuild_pdf14_with_xref(header, updated, root_num=root_num, info_num=info_num)


def _draw_pango_text(
    cr: cairo.Context,
    text: str,
    x: float,
    y: float,
    width: float,
    font_desc: str,
    color: tuple[float, float, float] = (0.08, 0.08, 0.1),
    vertical: bool = False,
) -> float:
    cr.save()
    cr.set_source_rgb(*color)
    layout = PangoCairo.create_layout(cr)
    layout.set_font_description(Pango.FontDescription(font_desc))
    if vertical:
        ctx = layout.get_context()
        ctx.set_base_gravity(Pango.Gravity.EAST)
        layout.set_width(int(width * Pango.SCALE))
        layout.set_text(text, -1)
        cr.translate(x, y)
        cr.rotate(3.141592653589793 / 2.0)
        PangoCairo.show_layout(cr, layout)
        _, logical = layout.get_pixel_extents()
        cr.restore()
        return float(logical.height)
    layout.set_width(int(width * Pango.SCALE))
    layout.set_text(text, -1)
    cr.move_to(x, y)
    PangoCairo.show_layout(cr, layout)
    _, logical = layout.get_pixel_extents()
    cr.restore()
    return float(logical.height)


def _pil_to_cairo_surface(image: Image.Image) -> cairo.ImageSurface:
    rgba = image.convert("RGBA")
    r, g, b, a = rgba.split()
    bgra = Image.merge("RGBA", (b, g, r, a))
    buf = bytearray(bgra.tobytes())
    return cairo.ImageSurface.create_for_data(
        buf, cairo.FORMAT_ARGB32, rgba.width, rgba.height, rgba.width * 4
    )


def _render_japanese_page_image(
    lines: list[str],
    size: tuple[int, int] = (1240, 1754),
    font_size: int = 48,
    bg: tuple[int, int, int] = (255, 255, 255),
    fg: tuple[int, int, int] = (20, 20, 20),
    ruby_pairs: list[tuple[str, str]] | None = None,
    vertical: bool = False,
) -> Image.Image:
    img = Image.new("RGB", size, bg)
    draw = ImageDraw.Draw(img)
    if not lines and not ruby_pairs:
        return img
    font = ImageFont.truetype(str(NOTO_TTF), font_size)
    if ruby_pairs:
        ruby_font = ImageFont.truetype(str(NOTO_TTF), max(18, int(font_size * 0.36)))
        y = 180
        for base, rt in ruby_pairs:
            x = 140
            draw.text((x + 6, y - int(font_size * 0.48)), rt, font=ruby_font, fill=fg)
            draw.text((x, y), base, font=font, fill=fg)
            y += int(font_size * 2.5)
        return img

    if vertical:
        col_x = size[0] - 200
        for line in lines:
            y = 180
            for ch in line:
                draw.text((col_x, y), ch, font=font, fill=fg)
                y += int(font_size * 1.35)
            col_x -= int(font_size * 2.1)
        return img

    y = 180
    for line in lines:
        draw.text((120, y), line, font=font, fill=fg)
        y += int(font_size * 1.9)
    return img


def _create_deterministic_pdf_surface(buf: io.BytesIO, width: float, height: float) -> cairo.PDFSurface:
    surface = cairo.PDFSurface(buf, width, height)
    surface.restrict_to_version(cairo.PDFVersion.VERSION_1_4)
    surface.set_metadata(cairo.PDFMetadata.CREATE_DATE, FIXED_PDF_ISO_DATE)
    surface.set_metadata(cairo.PDFMetadata.MOD_DATE, FIXED_PDF_ISO_DATE)
    return surface


def _render_image_pdf(images: list[Image.Image], page_size: tuple[float, float] = (595.0, 842.0)) -> bytes:
    buf = io.BytesIO()
    surface = _create_deterministic_pdf_surface(buf, *page_size)
    cr = cairo.Context(surface)
    for img in images:
        img_surface = _pil_to_cairo_surface(img)
        cr.save()
        cr.scale(page_size[0] / img.width, page_size[1] / img.height)
        cr.set_source_surface(img_surface, 0, 0)
        cr.paint()
        cr.restore()
        surface.show_page()
    surface.finish()
    return buf.getvalue()


def _build_text_styled_pdf() -> bytes:
    buf = io.BytesIO()
    surface = _create_deterministic_pdf_surface(buf, 595, 842)
    surface.set_metadata(cairo.PDFMetadata.TITLE, "吾輩は猫である（原書PDF）")
    surface.set_metadata(cairo.PDFMetadata.AUTHOR, "夏目漱石")
    cr = cairo.Context(surface)

    # Page 1
    cr.set_source_rgb(0.98, 0.96, 0.92)
    cr.rectangle(0, 0, 595, 842)
    cr.fill()
    cr.set_source_rgb(0.72, 0.11, 0.11)
    cr.rectangle(64, 68, 8, 34)
    cr.fill()

    surface.add_outline(
        cairo.PDF_OUTLINE_ROOT,
        "第1章 吾輩は猫である",
        "page=1 pos=[0 0]",
        cairo.PDFOutlineFlags.OPEN,
    )
    _draw_pango_text(
        cr,
        "第1章　吾輩は猫である",
        84,
        70,
        440,
        "Noto Serif CJK JP Bold 20",
        color=(0.72, 0.11, 0.11),
    )
    _draw_pango_text(
        cr,
        "吾輩は猫である。名前はまだ無い。\n"
        "今日は学校の図書館で日本語の本を読みました。\n"
        "小日向先生と放課後に約束した。",
        84,
        140,
        440,
        "Noto Sans CJK JP 14",
        color=(0.1, 0.1, 0.12),
    )
    surface.show_page()

    # Page 2
    cr.set_source_rgb(0.98, 0.96, 0.92)
    cr.rectangle(0, 0, 595, 842)
    cr.fill()
    surface.add_outline(
        cairo.PDF_OUTLINE_ROOT,
        "第2章 図書館の約束",
        "page=2 pos=[0 0]",
        cairo.PDFOutlineFlags.OPEN,
    )
    _draw_pango_text(
        cr,
        "第2章　図書館の約束",
        84,
        70,
        440,
        "Noto Serif CJK JP Bold 20",
        color=(0.12, 0.25, 0.55),
    )
    _draw_pango_text(
        cr,
        "図書館の窓から夕暮れの空が見えた。\n"
        "猫は静かな廊下を歩いて部屋へ戻った。",
        84,
        140,
        440,
        "Noto Sans CJK JP 14",
        color=(0.1, 0.1, 0.12),
    )
    surface.show_page()
    surface.finish()
    return buf.getvalue()


def _build_scanned_pdf() -> bytes:
    p1 = _render_japanese_page_image(
        [
            "吾輩は猫である。名前はまだ無い。",
            "今日は学校の図書館で日本語の本を読みました。",
        ]
    )
    p2 = _render_japanese_page_image(
        [
            "明日は図書館で小日向さんと勉強する。",
            "静かな夕暮れの教室で約束を思い出した。",
        ]
    )
    return _render_image_pdf([p1, p2])


def _build_hybrid_pdf() -> bytes:
    buf = io.BytesIO()
    surface = _create_deterministic_pdf_surface(buf, 595, 842)
    surface.set_metadata(cairo.PDFMetadata.TITLE, "ハイブリッド原書PDF")
    cr = cairo.Context(surface)

    # Page 1: embedded native text
    _draw_pango_text(
        cr,
        "第1章　本文のページ",
        72,
        72,
        450,
        "Noto Serif CJK JP Bold 18",
        color=(0.1, 0.2, 0.45),
    )
    _draw_pango_text(
        cr,
        "吾輩は猫である。小日向先生と図書館で話した。\n"
        "次のページにはスキャン画像が収録されている。",
        72,
        130,
        450,
        "Noto Sans CJK JP 14",
    )
    surface.show_page()

    # Page 2: pure scanned image (0 PDF text items)
    scan_img = _render_japanese_page_image(
        [
            "第二章　スキャン図版",
            "図書館の案内図と蔵書目録を確認する。",
        ]
    )
    img_surface = _pil_to_cairo_surface(scan_img)
    cr.save()
    cr.scale(595.0 / scan_img.width, 842.0 / scan_img.height)
    cr.set_source_surface(img_surface, 0, 0)
    cr.paint()
    cr.restore()
    surface.show_page()
    surface.finish()
    return buf.getvalue()


def _build_multipage_pdf(pages: int, title: str, chapters_every: int = 3) -> bytes:
    buf = io.BytesIO()
    surface = _create_deterministic_pdf_surface(buf, 595, 842)
    surface.set_metadata(cairo.PDFMetadata.TITLE, title)
    cr = cairo.Context(surface)

    for page_idx in range(pages):
        page_num = page_idx + 1
        if page_idx % chapters_every == 0:
            chap_num = page_idx // chapters_every + 1
            surface.add_outline(
                cairo.PDF_OUTLINE_ROOT,
                f"第{chap_num}章",
                f"page={page_num} pos=[0 0]",
                cairo.PDFOutlineFlags.OPEN,
            )
            _draw_pango_text(
                cr,
                f"第{chap_num}章　物語の続き",
                72,
                72,
                450,
                "Noto Serif CJK JP Bold 18",
                color=(0.15, 0.25, 0.45),
            )
        _draw_pango_text(
            cr,
            f"第{page_num}ページ：今日は図書館で日本語の台本を読む。\n"
            f"小日向さんと放課後の約束をした。",
            72,
            140,
            450,
            "Noto Sans CJK JP 14",
        )
        surface.show_page()
    surface.finish()
    return buf.getvalue()


def _build_vertical_tategaki_pdf() -> bytes:
    buf = io.BytesIO()
    surface = _create_deterministic_pdf_surface(buf, 595, 842)
    surface.set_metadata(cairo.PDFMetadata.TITLE, "縦書き原書PDF")
    cr = cairo.Context(surface)
    _draw_pango_text(
        cr,
        "吾輩は猫である。\n名前はまだ無い。\n図書館で本を読む。\n小日向先生と夕暮れの空を見た。",
        500,
        80,
        620,
        "Noto Serif CJK JP 16",
        vertical=True,
    )
    surface.show_page()
    surface.finish()
    return buf.getvalue()


def _build_vertical_scanned_pdf() -> bytes:
    img = _render_japanese_page_image(
        ["吾輩は猫である", "名前はまだ無い", "図書館の本を読む"],
        vertical=True,
    )
    return _render_image_pdf([img])


def _build_printed_ruby_scan_pdf() -> bytes:
    img = _render_japanese_page_image(
        lines=[],
        font_size=54,
        ruby_pairs=[
            ("吾輩は猫である", "わがはい"),
            ("図書館へ行く", "としょかん"),
        ],
    )
    return _render_image_pdf([img])


def _build_blank_scan_pdf() -> bytes:
    blank = _render_japanese_page_image(lines=[])
    return _render_image_pdf([blank])


def _build_encrypted_pdf() -> bytes:
    buf = io.BytesIO()
    surface = _create_deterministic_pdf_surface(buf, 595, 842)
    surface.set_metadata(cairo.PDFMetadata.TITLE, "暗号化PDFテスト")
    cr = cairo.Context(surface)
    _draw_pango_text(
        cr,
        "暗号化PDFの解除に成功しました。\n吾輩は猫である。図書館で本を読む。",
        72,
        90,
        450,
        "Noto Sans CJK JP 15",
    )
    surface.show_page()
    surface.finish()
    return _encrypt_pdf14_rc4(buf.getvalue(), ENCRYPTED_PDF_PASSWORD)


def _build_page_labels_pdf() -> bytes:
    raw = _build_multipage_pdf(4, "ローマ数字ページラベルPDF", chapters_every=2)
    return _add_page_labels_to_pdf14(raw, "0 << /S /r >> 2 << /S /D >>")


def _make_png_bytes(width: int, height: int, text_lines: list[str] | None = None, bg=(248, 244, 236)) -> bytes:
    img = Image.new("RGB", (width, height), bg)
    if text_lines:
        draw = ImageDraw.Draw(img)
        font_size = max(18, min(48, width // 16))
        font = ImageFont.truetype(str(NOTO_TTF), font_size)
        y = max(40, height // 8)
        for line in text_lines:
            draw.text((max(36, width // 10), y), line, font=font, fill=(20, 20, 24))
            y += int(font_size * 1.9)
    out = io.BytesIO()
    img.save(out, format="PNG")
    return out.getvalue()


def _write_epub_zip(dest_path: Path, files: dict[str, bytes | str]) -> None:
    def _put(zf: zipfile.ZipFile, name: str, payload: bytes, compress_type: int) -> None:
        info = zipfile.ZipInfo(filename=name, date_time=FIXED_ZIP_DATE_TIME)
        info.compress_type = compress_type
        info.create_system = 0
        info.external_attr = 0o644 << 16
        zf.writestr(info, payload, compress_type=compress_type)

    with zipfile.ZipFile(dest_path, "w") as zf:
        if "mimetype" in files:
            mt = files["mimetype"]
            mt_bytes = mt.encode("utf-8") if isinstance(mt, str) else mt
            _put(zf, "mimetype", mt_bytes, zipfile.ZIP_STORED)
        for name, content in files.items():
            if name == "mimetype":
                continue
            payload = content.encode("utf-8") if isinstance(content, str) else content
            _put(zf, name, payload, zipfile.ZIP_DEFLATED)


def _build_styled_rich_epub(dest_path: Path) -> None:
    diagram_png = _make_png_bytes(420, 240, ["図版：図書館案内", "日本語の看板"], bg=(235, 242, 250))
    badge_svg = (
        '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="48" viewBox="0 0 120 48">'
        '<rect x="2" y="2" width="116" height="44" rx="10" fill="#1d4ed8"/>'
        '<text x="60" y="30" font-size="18" text-anchor="middle" fill="#ffffff">図1</text>'
        "</svg>"
    )
    theme_css = (
        "body { background-color: #f6efe2; color: #1f2937; font-family: serif; padding: 24px; }\n"
        "h1.chapter-title { color: #b91c1c; border-bottom: 2px solid #b91c1c; padding-bottom: 6px; }\n"
        ".callout { border: 2px solid #0f766e; background: #ecfeff; padding: 12px; border-radius: 8px; }\n"
        ".tategaki { writing-mode: vertical-rl; -webkit-writing-mode: vertical-rl; line-height: 1.9; }\n"
    )
    sub_css = (
        '@import "./theme.css";\n'
        "h1.nested-accent { color: #047857; font-weight: 700; }\n"
    )
    ch1 = (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<!DOCTYPE html>\n'
        '<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="ja" lang="ja">\n'
        '<head><title>第1章 吾輩は猫である</title>'
        '<link rel="stylesheet" type="text/css" href="../styles/theme.css"/>'
        '<script>window.__xss = 1;</script>'
        "</head>\n"
        '<body onload="window.__xss = 2">\n'
        '<h1 class="chapter-title">第1章　吾輩は猫である</h1>\n'
        '<div class="callout"><p><ruby>吾輩<rt>わがはい</rt></ruby>は猫である。名前はまだ無い。</p></div>\n'
        "<p>今日は学校の図書館で日本語の本を読みました。小日向先生とも話した。</p>\n"
        '<p><img src="../images/diagram.png" alt="図版" width="420" height="240"/></p>\n'
        '<p><img src="../images/badge.svg" alt="バッジ" width="120" height="48"/></p>\n'
        "</body></html>\n"
    )
    ch2 = (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<!DOCTYPE html>\n'
        '<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="ja" lang="ja">\n'
        '<head><title>第2章 銀河鉄道の夜</title>'
        '<link rel="stylesheet" type="text/css" href="../styles/theme.css"/></head>\n'
        '<body class="tategaki">\n'
        '<h1 class="chapter-title">第2章　銀河鉄道の夜</h1>\n'
        "<p>ジョバンニは図書館の前を通って家へ帰った。小日向さんも星を見上げた。</p>\n"
        "</body></html>\n"
    )
    ch3 = (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<!DOCTYPE html>\n'
        '<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="ja" lang="ja">\n'
        '<head><title>第3章 相対パス検証</title>'
        '<link rel="stylesheet" type="text/css" href="../Styles/sub.css"/></head>\n'
        "<body>\n"
        '<h1 class="chapter-title nested-accent">第3章　相対パスとSVG</h1>\n'
        "<p>入れ子ディレクトリの参照テストです。</p>\n"
        '<p><img src="../Images/%E5%9B%B31.svg" alt="図1" width="120" height="48"/></p>\n'
        "</body></html>\n"
    )
    nav = (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="ja">\n'
        "<head><title>目次</title></head><body>\n"
        '<nav epub:type="toc" id="toc"><ol>\n'
        '<li><a href="text/ch1.xhtml">第1章 吾輩は猫である</a></li>\n'
        '<li><a href="text/ch2.xhtml">第2章 銀河鉄道の夜</a></li>\n'
        '<li><a href="Text/ch%2003.xhtml">第3章 相対パス検証</a></li>\n'
        "</ol></nav></body></html>\n"
    )
    ncx = (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">\n'
        '<head><meta name="dtb:uid" content="urn:uuid:uku-styled-rich"/></head>\n'
        "<docTitle><text>リッチ装飾EPUB原書</text></docTitle>\n"
        "<navMap>\n"
        '<navPoint id="n1" playOrder="1"><navLabel><text>第1章 吾輩は猫である</text></navLabel><content src="text/ch1.xhtml"/></navPoint>\n'
        '<navPoint id="n2" playOrder="2"><navLabel><text>第2章 銀河鉄道の夜</text></navLabel><content src="text/ch2.xhtml"/></navPoint>\n'
        '<navPoint id="n3" playOrder="3"><navLabel><text>第3章 相対パス検証</text></navLabel><content src="Text/ch%2003.xhtml"/></navPoint>\n'
        "</navMap></ncx>\n"
    )
    opf = (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<package xmlns="http://www.idpf.org/2007/opf" unique-identifier="uid" version="3.0">\n'
        '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">\n'
        '<dc:identifier id="uid">urn:uuid:uku-styled-rich</dc:identifier>\n'
        "<dc:title>リッチ装飾EPUB原書</dc:title>\n"
        "<dc:creator>夏目漱石</dc:creator>\n"
        "<dc:language>ja</dc:language>\n"
        "</metadata>\n"
        "<manifest>\n"
        '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>\n'
        '<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>\n'
        '<item id="css-theme" href="styles/theme.css" media-type="text/css"/>\n'
        '<item id="css-sub-lower" href="Styles/theme.css" media-type="text/css"/>\n'
        '<item id="css-sub" href="Styles/sub.css" media-type="text/css"/>\n'
        '<item id="img-diagram" href="images/diagram.png" media-type="image/png" properties="cover-image"/>\n'
        '<item id="img-badge" href="images/badge.svg" media-type="image/svg+xml"/>\n'
        '<item id="img-zu1" href="Images/図1.svg" media-type="image/svg+xml"/>\n'
        '<item id="ch1" href="text/ch1.xhtml" media-type="application/xhtml+xml"/>\n'
        '<item id="ch2" href="text/ch2.xhtml" media-type="application/xhtml+xml"/>\n'
        '<item id="ch3" href="Text/ch%2003.xhtml" media-type="application/xhtml+xml"/>\n'
        "</manifest>\n"
        '<spine toc="ncx">\n'
        '<itemref idref="ch1"/>\n'
        '<itemref idref="ch2"/>\n'
        '<itemref idref="ch3"/>\n'
        "</spine></package>\n"
    )
    container = (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">\n'
        '<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>\n'
        "</container>\n"
    )
    _write_epub_zip(
        dest_path,
        {
            "mimetype": "application/epub+zip",
            "META-INF/container.xml": container,
            "OEBPS/content.opf": opf,
            "OEBPS/nav.xhtml": nav,
            "OEBPS/toc.ncx": ncx,
            "OEBPS/styles/theme.css": theme_css,
            "OEBPS/Styles/theme.css": theme_css,
            "OEBPS/Styles/sub.css": sub_css,
            "OEBPS/images/diagram.png": diagram_png,
            "OEBPS/images/badge.svg": badge_svg,
            "OEBPS/Images/図1.svg": badge_svg,
            "OEBPS/text/ch1.xhtml": ch1,
            "OEBPS/text/ch2.xhtml": ch2,
            "OEBPS/Text/ch 03.xhtml": ch3,
        },
    )


def _build_scanned_image_epub(dest_path: Path) -> None:
    p1_img = _render_japanese_page_image(
        [
            "吾輩は猫である。名前はまだ無い。",
            "図書館で本を読みました。",
        ]
    )
    p2_img = _render_japanese_page_image(
        [
            "小日向先生と約束した。",
            "明日の放課後に会いましょう。",
        ]
    )
    p1_buf, p2_buf = io.BytesIO(), io.BytesIO()
    p1_img.save(p1_buf, format="PNG")
    p2_img.save(p2_buf, format="PNG")

    page1 = (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="ja"><head><title>Page 1</title></head>'
        '<body><img src="../images/page1.png" alt="scan1" style="width:100%;height:auto;"/></body></html>\n'
    )
    page2 = (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="ja"><head><title>Page 2</title></head>'
        '<body><img src="../images/page2.png" alt="scan2" style="width:100%;height:auto;"/></body></html>\n'
    )
    nav = (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">'
        "<head><title>目次</title></head><body>"
        '<nav epub:type="toc"><ol>'
        '<li><a href="text/page1.xhtml">第1頁</a></li>'
        '<li><a href="text/page2.xhtml">第2頁</a></li>'
        "</ol></nav></body></html>\n"
    )
    opf = (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<package xmlns="http://www.idpf.org/2007/opf" unique-identifier="uid" version="3.0">\n'
        '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">\n'
        '<dc:identifier id="uid">urn:uuid:uku-scanned-epub</dc:identifier>\n'
        "<dc:title>スキャン画像版EPUB</dc:title>\n"
        "<dc:language>ja</dc:language>\n"
        '<meta property="rendition:layout">pre-paginated</meta>\n'
        "</metadata><manifest>\n"
        '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>\n'
        '<item id="img1" href="images/page1.png" media-type="image/png"/>\n'
        '<item id="img2" href="images/page2.png" media-type="image/png"/>\n'
        '<item id="p1" href="text/page1.xhtml" media-type="application/xhtml+xml"/>\n'
        '<item id="p2" href="text/page2.xhtml" media-type="application/xhtml+xml"/>\n'
        "</manifest><spine>"
        '<itemref idref="p1"/><itemref idref="p2"/>'
        "</spine></package>\n"
    )
    container = (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">'
        '<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>'
        "</container>\n"
    )
    _write_epub_zip(
        dest_path,
        {
            "mimetype": "application/epub+zip",
            "META-INF/container.xml": container,
            "OEBPS/content.opf": opf,
            "OEBPS/nav.xhtml": nav,
            "OEBPS/images/page1.png": p1_buf.getvalue(),
            "OEBPS/images/page2.png": p2_buf.getvalue(),
            "OEBPS/text/page1.xhtml": page1,
            "OEBPS/text/page2.xhtml": page2,
        },
    )


def _build_mixed_image_epub(dest_path: Path) -> None:
    sign_png = _make_png_bytes(640, 320, ["図書館の案内板", "吾輩は猫である"], bg=(255, 255, 255))
    tiny_icon = _make_png_bytes(16, 16, None, bg=(200, 40, 40))
    ch1 = (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="ja"><head><title>混合ページ</title></head>\n'
        "<body>\n"
        '<h1><img src="../images/icon.png" class="gaiji" alt="★" width="16" height="16"/>第一章　案内板の前で</h1>\n'
        "<p>駅前の通りを歩くと大きな看板が見えた。図書館への近道である。</p>\n"
        '<p><img src="../images/sign.png" alt="案内板" width="640" height="320"/></p>\n'
        "</body></html>\n"
    )
    opf = (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<package xmlns="http://www.idpf.org/2007/opf" unique-identifier="uid" version="3.0">\n'
        '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">\n'
        '<dc:identifier id="uid">urn:uuid:uku-mixed-epub</dc:identifier>\n'
        "<dc:title>本文画像混合EPUB</dc:title><dc:language>ja</dc:language>\n"
        "</metadata><manifest>\n"
        '<item id="icon" href="images/icon.png" media-type="image/png"/>\n'
        '<item id="sign" href="images/sign.png" media-type="image/png"/>\n'
        '<item id="ch1" href="text/ch1.xhtml" media-type="application/xhtml+xml"/>\n'
        "</manifest><spine><itemref idref=\"ch1\"/></spine></package>\n"
    )
    container = (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">'
        '<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>'
        "</container>\n"
    )
    _write_epub_zip(
        dest_path,
        {
            "mimetype": "application/epub+zip",
            "META-INF/container.xml": container,
            "OEBPS/content.opf": opf,
            "OEBPS/images/icon.png": tiny_icon,
            "OEBPS/images/sign.png": sign_png,
            "OEBPS/text/ch1.xhtml": ch1,
        },
    )


def _build_multi_image_epub(dest_path: Path) -> None:
    img_a = _make_png_bytes(600, 260, ["第一の看板：吾輩は猫である"], bg=(255, 255, 255))
    img_b = _make_png_bytes(600, 260, ["第二の看板：図書館へようこそ"], bg=(255, 255, 255))
    ch1 = (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="ja"><head><title>複数画像</title></head>\n'
        "<body>\n"
        '<p><img src="../images/a.png" alt="a" width="600" height="260"/></p>\n'
        '<p><img src="../images/b.png" alt="b" width="600" height="260"/></p>\n'
        "</body></html>\n"
    )
    opf = (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<package xmlns="http://www.idpf.org/2007/opf" unique-identifier="uid" version="3.0">\n'
        '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">\n'
        '<dc:identifier id="uid">urn:uuid:uku-multi-image-epub</dc:identifier>\n'
        "<dc:title>複数画像EPUB</dc:title><dc:language>ja</dc:language>\n"
        "</metadata><manifest>\n"
        '<item id="a" href="images/a.png" media-type="image/png"/>\n'
        '<item id="b" href="images/b.png" media-type="image/png"/>\n'
        '<item id="ch1" href="text/ch1.xhtml" media-type="application/xhtml+xml"/>\n'
        "</manifest><spine><itemref idref=\"ch1\"/></spine></package>\n"
    )
    container = (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">'
        '<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>'
        "</container>\n"
    )
    _write_epub_zip(
        dest_path,
        {
            "mimetype": "application/epub+zip",
            "META-INF/container.xml": container,
            "OEBPS/content.opf": opf,
            "OEBPS/images/a.png": img_a,
            "OEBPS/images/b.png": img_b,
            "OEBPS/text/ch1.xhtml": ch1,
        },
    )


def _build_vertical_tategaki_epub(dest_path: Path) -> None:
    appendix_png = _render_japanese_page_image(["付録：図書館の地図", "小日向町三丁目"], vertical=True)
    app_buf = io.BytesIO()
    appendix_png.save(app_buf, format="PNG")
    css = "html, body { writing-mode: vertical-rl; -webkit-writing-mode: vertical-rl; font-family: serif; line-height: 1.9; background: #faf7f0; color: #1f2421; }\n"
    ch1 = (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="ja"><head><title>縦書き第一章</title>'
        '<link rel="stylesheet" type="text/css" href="../styles/vert.css"/></head>'
        "<body><h1>第一夜　夢十夜</h1><p>こんな夢を見た。腕組をして枕元に坐っていると、静かな声がした。</p>"
        "<p>図書館の時計が鳴った。</p></body></html>\n"
    )
    appendix = (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="ja"><head><title>付録画像</title>'
        '<link rel="stylesheet" type="text/css" href="../styles/vert.css"/></head>'
        '<body><img src="../images/appendix.png" alt="付録" style="max-width:100%;height:auto;"/></body></html>\n'
    )
    nav = (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">'
        "<head><title>目次</title></head><body><nav epub:type=\"toc\"><ol>"
        '<li><a href="text/ch1.xhtml">第一夜 夢十夜</a></li>'
        '<li><a href="text/appendix.xhtml">付録図版</a></li>'
        "</ol></nav></body></html>\n"
    )
    opf = (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<package xmlns="http://www.idpf.org/2007/opf" unique-identifier="uid" version="3.0">\n'
        '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">\n'
        '<dc:identifier id="uid">urn:uuid:uku-vertical-epub</dc:identifier>\n'
        "<dc:title>縦書き小説EPUB</dc:title><dc:language>ja</dc:language>\n"
        "</metadata><manifest>\n"
        '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>\n'
        '<item id="css" href="styles/vert.css" media-type="text/css"/>\n'
        '<item id="appimg" href="images/appendix.png" media-type="image/png"/>\n'
        '<item id="ch1" href="text/ch1.xhtml" media-type="application/xhtml+xml"/>\n'
        '<item id="app" href="text/appendix.xhtml" media-type="application/xhtml+xml"/>\n'
        '</manifest><spine page-progression-direction="rtl">'
        '<itemref idref="ch1"/><itemref idref="app"/></spine></package>\n'
    )
    container = (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">'
        '<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>'
        "</container>\n"
    )
    _write_epub_zip(
        dest_path,
        {
            "mimetype": "application/epub+zip",
            "META-INF/container.xml": container,
            "OEBPS/content.opf": opf,
            "OEBPS/nav.xhtml": nav,
            "OEBPS/styles/vert.css": css,
            "OEBPS/images/appendix.png": app_buf.getvalue(),
            "OEBPS/text/ch1.xhtml": ch1,
            "OEBPS/text/appendix.xhtml": appendix,
        },
    )


def _build_no_toc_epub(dest_path: Path) -> None:
    ch1 = (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="ja"><head><title>一</title></head>'
        "<body><h1>冒頭の章</h1><p>目次がないEPUBの最初の段落です。</p></body></html>\n"
    )
    ch2 = (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="ja"><head><title>二</title></head>'
        "<body><h1>続く章</h1><p>図書館で静かに本を開いた。</p></body></html>\n"
    )
    opf = (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<package xmlns="http://www.idpf.org/2007/opf" unique-identifier="uid" version="3.0">\n'
        '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">\n'
        '<dc:identifier id="uid">urn:uuid:uku-no-toc-epub</dc:identifier>\n'
        "<dc:title>目次なしEPUB</dc:title><dc:language>ja</dc:language>\n"
        "</metadata><manifest>\n"
        '<item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>\n'
        '<item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/>\n'
        "</manifest><spine><itemref idref=\"ch1\"/><itemref idref=\"ch2\"/></spine></package>\n"
    )
    container = (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">'
        '<rootfiles><rootfile full-path="content.opf" media-type="application/oebps-package+xml"/></rootfiles>'
        "</container>\n"
    )
    _write_epub_zip(
        dest_path,
        {
            "mimetype": "application/epub+zip",
            "META-INF/container.xml": container,
            "content.opf": opf,
            "ch1.xhtml": ch1,
            "ch2.xhtml": ch2,
        },
    )


def _build_blank_image_epub(dest_path: Path) -> None:
    blank_png = _make_png_bytes(800, 1000, None, bg=(255, 255, 255))
    page = (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="ja"><head><title>白紙</title></head>'
        '<body><img src="blank.png" alt="blank" width="800" height="1000"/></body></html>\n'
    )
    opf = (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<package xmlns="http://www.idpf.org/2007/opf" unique-identifier="uid" version="3.0">\n'
        '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">\n'
        '<dc:identifier id="uid">urn:uuid:uku-blank-img-epub</dc:identifier>\n'
        "<dc:title>白紙画像EPUB</dc:title><dc:language>ja</dc:language>\n"
        "</metadata><manifest>\n"
        '<item id="b" href="blank.png" media-type="image/png"/>\n'
        '<item id="p" href="page.xhtml" media-type="application/xhtml+xml"/>\n'
        "</manifest><spine><itemref idref=\"p\"/></spine></package>\n"
    )
    container = (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">'
        '<rootfiles><rootfile full-path="content.opf" media-type="application/oebps-package+xml"/></rootfiles>'
        "</container>\n"
    )
    _write_epub_zip(
        dest_path,
        {
            "mimetype": "application/epub+zip",
            "META-INF/container.xml": container,
            "content.opf": opf,
            "blank.png": blank_png,
            "page.xhtml": page,
        },
    )


def _build_missing_container_epub(dest_path: Path) -> None:
    _write_epub_zip(
        dest_path,
        {
            "mimetype": "application/epub+zip",
            "OEBPS/readme.txt": "missing container.xml",
        },
    )


def _build_drm_encrypted_epub(dest_path: Path) -> None:
    enc_xml = (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container">\n'
        '  <EncryptedData xmlns="http://www.w3.org/2001/04/xmlenc#">\n'
        '    <EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#aes128-cbc"/>\n'
        '    <CipherData><CipherReference URI="OEBPS/text/ch1.xhtml"/></CipherData>\n'
        "  </EncryptedData>\n"
        "</encryption>\n"
    )
    container = (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">'
        '<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>'
        "</container>\n"
    )
    _write_epub_zip(
        dest_path,
        {
            "mimetype": "application/epub+zip",
            "META-INF/container.xml": container,
            "META-INF/encryption.xml": enc_xml,
            "OEBPS/content.opf": "<package/>",
        },
    )


@dataclass(frozen=True)
class FixtureSet:
    root: Path
    # PDFs
    text_styled_pdf: Path
    scanned_pdf: Path
    hybrid_pdf: Path
    multipage_12_pdf: Path
    multipage_24_pdf: Path
    page_labels_pdf: Path
    vertical_tategaki_pdf: Path
    vertical_scanned_pdf: Path
    printed_ruby_scan_pdf: Path
    blank_scan_pdf: Path
    empty_0b_pdf: Path
    corrupt_pdf: Path
    encrypted_pdf: Path
    extensionless_pdf: Path
    # EPUBs
    styled_rich_epub: Path
    scanned_image_epub: Path
    mixed_image_epub: Path
    multi_image_epub: Path
    vertical_tategaki_epub: Path
    no_toc_epub: Path
    blank_image_epub: Path
    empty_0b_epub: Path
    corrupt_epub: Path
    missing_container_epub: Path
    drm_encrypted_epub: Path
    extensionless_epub: Path
    # Plain / long text fixtures
    long_500_lines_txt: Path
    sample_txt: Path


def ensure_fixtures(fixtures_dir: Path | None = None, force: bool = False) -> FixtureSet:
    """Create all deterministic E2E fixtures if missing (or when force=True)."""
    root = (fixtures_dir or DEFAULT_FIXTURES_DIR).resolve()
    root.mkdir(parents=True, exist_ok=True)

    paths = FixtureSet(
        root=root,
        text_styled_pdf=root / "text_styled.pdf",
        scanned_pdf=root / "scanned.pdf",
        hybrid_pdf=root / "hybrid.pdf",
        multipage_12_pdf=root / "multipage_12.pdf",
        multipage_24_pdf=root / "multipage_24.pdf",
        page_labels_pdf=root / "page_labels.pdf",
        vertical_tategaki_pdf=root / "vertical_tategaki.pdf",
        vertical_scanned_pdf=root / "vertical_scanned.pdf",
        printed_ruby_scan_pdf=root / "printed_ruby_scan.pdf",
        blank_scan_pdf=root / "blank_scan.pdf",
        empty_0b_pdf=root / "empty_0b.pdf",
        corrupt_pdf=root / "corrupt.pdf",
        encrypted_pdf=root / "encrypted.pdf",
        extensionless_pdf=root / "document-1234",
        styled_rich_epub=root / "styled_rich.epub",
        scanned_image_epub=root / "scanned_image.epub",
        mixed_image_epub=root / "mixed_image.epub",
        multi_image_epub=root / "multi_image.epub",
        vertical_tategaki_epub=root / "vertical_tategaki.epub",
        no_toc_epub=root / "no_toc.epub",
        blank_image_epub=root / "blank_image.epub",
        empty_0b_epub=root / "empty_0b.epub",
        corrupt_epub=root / "corrupt.epub",
        missing_container_epub=root / "missing_container.epub",
        drm_encrypted_epub=root / "drm_encrypted.epub",
        extensionless_epub=root / "document-5678",
        long_500_lines_txt=root / "long_500_lines.txt",
        sample_txt=root / "sample_script.txt",
    )

    builders: list[tuple[Path, callable]] = [
        (paths.text_styled_pdf, lambda p: p.write_bytes(_build_text_styled_pdf())),
        (paths.scanned_pdf, lambda p: p.write_bytes(_build_scanned_pdf())),
        (paths.hybrid_pdf, lambda p: p.write_bytes(_build_hybrid_pdf())),
        (paths.multipage_12_pdf, lambda p: p.write_bytes(_build_multipage_pdf(12, "十二頁の長編PDF", chapters_every=3))),
        (paths.multipage_24_pdf, lambda p: p.write_bytes(_build_multipage_pdf(24, "二十四頁の大容量PDF", chapters_every=6))),
        (paths.page_labels_pdf, lambda p: p.write_bytes(_build_page_labels_pdf())),
        (paths.vertical_tategaki_pdf, lambda p: p.write_bytes(_build_vertical_tategaki_pdf())),
        (paths.vertical_scanned_pdf, lambda p: p.write_bytes(_build_vertical_scanned_pdf())),
        (paths.printed_ruby_scan_pdf, lambda p: p.write_bytes(_build_printed_ruby_scan_pdf())),
        (paths.blank_scan_pdf, lambda p: p.write_bytes(_build_blank_scan_pdf())),
        (paths.empty_0b_pdf, lambda p: p.write_bytes(b"")),
        (paths.corrupt_pdf, lambda p: p.write_bytes(b"%PDF-1.4\n1 0 obj << /Broken")),
        (paths.encrypted_pdf, lambda p: p.write_bytes(_build_encrypted_pdf())),
        (paths.extensionless_pdf, lambda p: p.write_bytes(_build_text_styled_pdf())),
        (paths.styled_rich_epub, _build_styled_rich_epub),
        (paths.scanned_image_epub, _build_scanned_image_epub),
        (paths.mixed_image_epub, _build_mixed_image_epub),
        (paths.multi_image_epub, _build_multi_image_epub),
        (paths.vertical_tategaki_epub, _build_vertical_tategaki_epub),
        (paths.no_toc_epub, _build_no_toc_epub),
        (paths.blank_image_epub, _build_blank_image_epub),
        (paths.empty_0b_epub, lambda p: p.write_bytes(b"")),
        (paths.corrupt_epub, lambda p: p.write_bytes(b"NOT_A_ZIP_ARCHIVE_BROKEN_EPUB")),
        (paths.missing_container_epub, _build_missing_container_epub),
        (paths.drm_encrypted_epub, _build_drm_encrypted_epub),
        (paths.extensionless_epub, _build_no_toc_epub),
        (
            paths.long_500_lines_txt,
            lambda p: p.write_text(
                "\n".join(f"第{i + 1}行：小日向さんと図書館で日本語の本を読みました。" for i in range(500)),
                encoding="utf-8",
            ),
        ),
        (
            paths.sample_txt,
            lambda p: p.write_text(
                "第1話　放課後の図書館\n小日向：今日は日本語の本を読みましょう。\n佐藤：わかりました。吾輩は猫であるを開きます。\n",
                encoding="utf-8",
            ),
        ),
    ]

    for path, builder in builders:
        if force or not path.exists():
            builder(path)

    return paths


def clean_fixtures(fixtures_dir: Path | None = None) -> None:
    target = (fixtures_dir or DEFAULT_FIXTURES_DIR).resolve()
    if target.exists():
        shutil.rmtree(target)


def main() -> None:
    parser = argparse.ArgumentParser(description="Generate or clean deterministic E2E PDF/EPUB fixtures.")
    parser.add_argument("--clean-fixtures", action="store_true", help="Remove generated fixtures directory.")
    parser.add_argument("--force", action="store_true", help="Rebuild all fixtures from scratch.")
    args = parser.parse_args()
    if args.clean_fixtures:
        clean_fixtures()
        print(f"Cleaned {DEFAULT_FIXTURES_DIR}")
        return
    fs = ensure_fixtures(force=args.force)
    print(f"Generated fixtures in {fs.root} ({len(list(fs.root.iterdir()))} files)")


if __name__ == "__main__":
    main()
