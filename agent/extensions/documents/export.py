"""Create native, editable files from the model's text and check them before delivery.

The input language is intentionally small. It does not evaluate code, open URLs,
load external templates or follow references to other workbooks.
"""
import csv
from datetime import date, datetime
from io import StringIO
from pathlib import Path
import re
import sys
from xml.sax.saxutils import escape

INK = "192E42"
TEAL = "006F68"
MUTED = "50697B"
TINT = "EAF4F3"
WHITE = "FFFFFF"
HEADER = re.compile(r"^(#{1,6})\s+(.+)$")
SPAN = re.compile(r"(\*\*.+?\*\*|`[^`]+`|(?<!\*)\*[^*]+\*(?!\*))")


def spans(value):
    for text in SPAN.split(value):
        if not text:
            continue
        if len(text) > 4 and text.startswith("**") and text.endswith("**"):
            yield text[2:-2], "bold"
        elif len(text) > 2 and text[0] == text[-1] == "*":
            yield text[1:-1], "italic"
        elif len(text) > 2 and text[0] == text[-1] == "`":
            yield text[1:-1], "code"
        else:
            yield text, "plain"


def plain(value):
    return "".join(part for part, _ in spans(value))


def cells(line):
    return [cell.strip().replace(r"\|", "|") for cell in re.split(r"(?<!\\)\|", line.strip().removeprefix("|").removesuffix("|"))]


def divider(line):
    return "|" in line and all(re.fullmatch(r":?-{2,}:?", cell) for cell in cells(line))


def table(rows):
    if not rows or not rows[0] or any(len(row) != len(rows[0]) for row in rows):
        raise ValueError("Use the same number of columns in every table row.")
    return rows


def blocks(source):
    lines = source.splitlines()
    i = 0
    while i < len(lines):
        line = lines[i].strip()
        i += 1
        if not line:
            continue
        if "|" in line and i < len(lines) and divider(lines[i]):
            i += 1
            rows = [cells(line)]
            while i < len(lines) and "|" in lines[i]:
                rows.append(cells(lines[i]))
                i += 1
            yield "table", table(rows)
        elif heading := HEADER.match(line):
            yield "h" + str(min(3, len(heading[1]))), heading[2]
        elif bullet := re.match(r"^[-*+]\s+(.+)", line):
            yield "bullet", bullet[1]
        elif numbered := re.match(r"^\d+[.)]\s+(.+)", line):
            yield "number", numbered[1]
        elif line not in {"---", "***"}:
            yield "body", line


def word(source, output):
    from docx import Document
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn
    from docx.shared import Inches, Pt, RGBColor

    doc = Document()
    section = doc.sections[0]
    section.left_margin = section.right_margin = Inches(0.9)
    section.top_margin = section.bottom_margin = Inches(0.8)
    for name, size, color in [("Normal", 11, INK), ("Heading 1", 22, INK), ("Heading 2", 16, TEAL), ("Heading 3", 13, TEAL)]:
        style = doc.styles[name]
        style.font.name, style.font.size, style.font.color.rgb = "Calibri", Pt(size), RGBColor.from_string(color)
        style.paragraph_format.space_after = Pt(7)
    paragraphs, tables = [], []

    def fill(paragraph, value, header=False):
        for part, style in spans(value):
            run = paragraph.add_run(part)
            if style == "bold" or header:
                run.bold = True
            if style == "italic":
                run.italic = True
            if style == "code":
                run.font.name = "Consolas"
            if header:
                run.font.color.rgb = RGBColor.from_string(WHITE)

    for kind, value in blocks(source):
        if kind != "table":
            style = {"h1": "Heading 1", "h2": "Heading 2", "h3": "Heading 3", "bullet": "List Bullet", "number": "List Number"}.get(kind, "Normal")
            fill(doc.add_paragraph(style=style), value)
            paragraphs.append(plain(value))
            continue
        if len(value[0]) > 12:
            raise ValueError("Word tables can have up to 12 columns. Use Excel for wider data.")
        grid = doc.add_table(rows=0, cols=len(value[0]))
        grid.style = "Light Shading Accent 1"
        for index, row in enumerate(value):
            record = grid.add_row()
            if not index:
                record._tr.get_or_add_trPr().append(OxmlElement("w:tblHeader"))
            for cell, text in zip(record.cells, row):
                shade = OxmlElement("w:shd")
                shade.set(qn("w:fill"), TEAL if not index else TINT if index % 2 == 0 else WHITE)
                cell._tc.get_or_add_tcPr().append(shade)
                p = cell.paragraphs[0]
                p.paragraph_format.space_before = p.paragraph_format.space_after = Pt(4)
                fill(p, text, not index)
        tables.append([[plain(cell) for cell in row] for row in value])
    if not paragraphs and not tables:
        raise ValueError("The document is empty.")
    doc.save(output)
    saved = Document(output)
    if [p.text for p in saved.paragraphs] != paragraphs or [
        [[cell.text for cell in row.cells] for row in grid.rows] for grid in saved.tables
    ] != tables:
        raise ValueError("The saved Word content did not match the supplied paragraphs and tables.")
    return f"Reopened Word document and checked {len(paragraphs)} paragraphs and {len(tables)} tables."


def sheets(source):
    # Only treat headings as sheet boundaries outside quoted CSV fields.
    name, lines, quoted = "Sheet1", [], False
    for line in source.splitlines():
        heading = HEADER.match(line.strip()) if not quoted else None
        if heading:
            if any(part.strip() for part in lines):
                yield name, rows_from_text(lines)
            name, lines = heading[2].strip(), []
        else:
            lines.append(line)
            if line.count('"') % 2:
                quoted = not quoted
    if any(part.strip() for part in lines):
        yield name, rows_from_text(lines)


def rows_from_text(lines):
    while lines and not lines[0].strip():
        lines.pop(0)
    if len(lines) > 1 and divider(lines[1]):
        return table([[plain(cell) for cell in cells(line)] for i, line in enumerate(lines) if i != 1 and line.strip()])
    delimiter = "\t" if "\t" in lines[0] else ","
    return table([row for row in csv.reader(StringIO("\n".join(lines)), delimiter=delimiter, strict=True) if row])


def formula(text):
    from openpyxl.formula.tokenizer import Tokenizer
    functions = {"SUM", "SUMIF", "SUMIFS", "AVERAGE", "AVERAGEIF", "COUNT", "COUNTIF", "COUNTA", "MAX", "MIN", "ROUND", "ROUNDUP", "ROUNDDOWN", "ABS", "IF", "IFERROR", "AND", "OR", "MEDIAN", "PRODUCT", "SQRT", "SUMPRODUCT", "SUBTOTAL", "DATE", "YEAR", "MONTH", "DAY"}
    if len(text) > 8192:
        raise ValueError("The spreadsheet formula is too long.")
    tokens = Tokenizer(text).items
    if not tokens:
        raise ValueError("Empty spreadsheet formula.")
    nesting = 0
    for token in tokens:
        if token.type == "FUNC" and token.subtype == "OPEN" and token.value[:-1].upper() not in functions:
            raise ValueError("Use a supported local arithmetic or summary function in Excel.")
        if token.type == "OPERAND" and token.subtype == "RANGE" and not re.fullmatch(
            r"(?:(?:'[\w .-]+'|[\w.]+)!)?\$?[A-Za-z]{1,3}\$?[1-9]\d{0,6}(?::\$?[A-Za-z]{1,3}\$?[1-9]\d{0,6})?", token.value
        ):
            raise ValueError("Excel formulas can reference only cells or ranges in this workbook.")
        if token.subtype in {"OPEN", "CLOSE"}:
            nesting += 1 if token.subtype == "OPEN" else -1
        if token.type in {"ARRAY", "LITERAL"} or token.subtype == "ERROR" or nesting < 0:
            raise ValueError("Unsupported spreadsheet formula.")
    if nesting or tokens[-1].type in {"OPERATOR-INFIX", "OPERATOR-PREFIX"}:
        raise ValueError("Incomplete spreadsheet formula.")
    return text


def typed_cell(text):
    value = text.strip()
    if not value:
        return None, None
    if len(text) > 32767:
        raise ValueError("An Excel cell exceeds its 32,767 character limit.")
    if value.startswith("'"):
        return value[1:], "@"
    if value.startswith("="):
        return formula(value), "General"
    if re.fullmatch(r"\d{4}-\d\d-\d\d", value):
        return date.fromisoformat(value), "yyyy-mm-dd"
    numeric = re.fullmatch(r"([-+]?)([$€£]?)(0|[1-9]\d*|[1-9]\d{0,2}(?:,\d{3})+)(\.\d+)?(%)?", value)
    if not numeric:
        return text, "@"
    sign, unit, integer, fraction, percent = numeric.groups()
    digits = integer.replace(",", "")
    if len(digits + (fraction or "").lstrip(".")) > 15 or (not unit and not fraction and not percent and sign == "+"):
        return text, "@"
    number = float(sign + digits + fraction) if fraction else int(sign + digits)
    precision = max(2 if unit else 0, len(fraction or "") - 1)
    mask = ("0" if percent else "#,##0") + (("." + ("0" * precision)) if precision else "")
    return (number / 100 if percent else number), (f'"{unit}"' if unit else "") + mask + (percent or "")


def excel(source, output):
    from openpyxl import Workbook, load_workbook
    from openpyxl.styles import Alignment, Font, PatternFill
    from openpyxl.utils import get_column_letter

    book = Workbook()
    book.remove(book.active)
    expected = {}
    for name, rows in sheets(source):
        if not name or len(name) > 31 or name.casefold() in {key.casefold() for key in expected}:
            raise ValueError("Use distinct sheet names of at most 31 characters.")
        if len(rows) > 50000 or len(rows[0]) > 256:
            raise ValueError("Split tables above 50,000 rows or 256 columns.")
        sheet = book.create_sheet(name)
        sheet.freeze_panes = "A2"
        sheet.sheet_view.showGridLines = False
        widths, data = [0] * len(rows[0]), []
        for i, row in enumerate(rows, 1):
            values = []
            for j, raw in enumerate(row, 1):
                value, mask = typed_cell(raw)
                cell = sheet.cell(i, j, value)
                if mask == "@":
                    cell.data_type = "s"
                if mask:
                    cell.number_format = mask
                cell.font = Font(name="Calibri", size=11, bold=i == 1, color=WHITE if i == 1 else INK)
                cell.fill = PatternFill("solid", fgColor=TEAL if i == 1 else TINT if i % 2 else WHITE)
                cell.alignment = Alignment(vertical="center", wrap_text=True)
                widths[j - 1] = max(widths[j - 1], min(55, len(raw) + 4))
                values.append((value, mask or "General", cell.data_type))
            if i == 1:
                sheet.row_dimensions[i].height = 25
            data.append(values)
        for j, width in enumerate(widths, 1):
            sheet.column_dimensions[get_column_letter(j)].width = max(13, width)
        if len(rows) > 1:
            sheet.auto_filter.ref = sheet.dimensions
        expected[name] = data
    if not expected:
        raise ValueError("Provide a CSV or Markdown table for the workbook.")
    book.save(output)
    saved = load_workbook(output, data_only=False, keep_links=False)
    count = formulas = 0
    try:
        if saved.sheetnames != list(expected):
            raise ValueError("The workbook sheet names changed.")
        for name, data in expected.items():
            for i, row in enumerate(data, 1):
                for j, (value, mask, kind) in enumerate(row, 1):
                    cell = saved[name].cell(i, j)
                    actual = cell.value.date() if isinstance(cell.value, datetime) else cell.value
                    if actual != value or cell.number_format != mask or (value is not None and cell.data_type != kind):
                        raise ValueError(f"Cell {name}!{cell.coordinate} did not round trip.")
                    count += 1
                    formulas += kind == "f"
    finally:
        saved.close()
    return f"Reopened workbook and checked {count} cells on {len(expected)} sheets. {formulas} formulas. Excel calculates formulas when opened."


def presentations(source, output):
    from pptx import Presentation
    from pptx.dml.color import RGBColor
    from pptx.enum.shapes import MSO_SHAPE
    from pptx.enum.text import MSO_ANCHOR, MSO_AUTO_SIZE
    from pptx.util import Inches, Pt
    from reportlab.pdfbase.pdfmetrics import stringWidth

    deck = Presentation()
    deck.slide_width, deck.slide_height = Inches(13.333), Inches(7.5)
    expected = []
    width = 11.88
    rgb = RGBColor.from_string

    def height(text, size, span, bold=False):
        # Reserve space for wrapping. CJK glyphs have approximately one em advance.
        font = "Helvetica-Bold" if bold else "Helvetica"
        maximum = span * 72 * 0.88
        rows, used = 1, 0
        for word in re.findall(r"[^\s\u3000-\u9fff]+ ?|[\u3000-\u9fff]|\s", text):
            length = size if ord(word[0]) >= 0x3000 else stringWidth(word, font, size)
            if length > maximum and used == 0:
                rows += int(length // maximum)
                used = length % maximum
            elif length + used > maximum:
                rows += 1 + int(length // maximum)
                used = length % maximum
            else:
                used += length
        return rows * size * 1.35 / 72 + 0.06

    def area(shape, value, size, color=INK, bold=False):
        frame = shape.text_frame
        frame.clear()
        frame.word_wrap = True
        frame.auto_size = MSO_AUTO_SIZE.NONE
        frame.vertical_anchor = MSO_ANCHOR.MIDDLE
        frame.margin_left = frame.margin_top = frame.margin_right = frame.margin_bottom = 0
        paragraph = frame.paragraphs[0]
        paragraph.space_before = paragraph.space_after = Pt(0)
        for part, style in spans(value):
            run = paragraph.add_run()
            run.text = part
            run.font.name = "Calibri" if style != "code" else "Consolas"
            run.font.size = Pt(size)
            run.font.bold = bold or style == "bold"
            run.font.italic = style == "italic"
            run.font.color.rgb = rgb(color)
        expected[-1].append(plain(value))

    def text(x, y, w, h, *args):
        area(slide.shapes.add_textbox(Inches(x), Inches(y), Inches(w), Inches(h)), *args)

    def begin(title):
        nonlocal slide, cursor, number
        if len(deck.slides) >= 100:
            raise ValueError("Split presentations above 100 slides into separate files.")
        slide = deck.slides.add_slide(deck.slide_layouts[6])
        expected.append([])
        slide.background.fill.solid()
        slide.background.fill.fore_color.rgb = rgb(WHITE)
        bar = slide.shapes.add_shape(MSO_SHAPE.RECTANGLE, Inches(0.72), Inches(0.48), Inches(0.65), Inches(0.065))
        bar.fill.solid()
        bar.fill.fore_color.rgb = rgb(TEAL)
        bar.line.fill.background()
        h = height(plain(title), 32, width, True)
        if h > 2.2:
            raise ValueError("Shorten this slide title to three lines.")
        text(0.72, 0.76, width, h, title, 32, INK, True)
        text(11.8, 6.94, 0.65, 0.28, f"{len(deck.slides):02}", 12, MUTED)
        cursor, number = 0.98 + h, 0

    def ensure(space):
        if cursor + space > 6.72:
            begin(current)
        if cursor + space > 6.72:
            raise ValueError("A slide paragraph or table row is too large. Split it into shorter points.")

    slide, cursor, number = None, 0, 0
    current = output.stem
    for kind, value in blocks(source):
        if kind in {"h1", "h2"}:
            current = value
            begin(current)
            continue
        if slide is None:
            current = "Overview"
            begin(current)
        if kind == "table":
            n = len(value[0])
            if n > 8:
                raise ValueError("Limit PowerPoint tables to eight columns.")
            font = 16 if n <= 5 else 14
            sizes = [max(height(plain(part), font, width / n - 0.22, True) for part in row) + 0.13 for row in value]
            first = 1
            while first < len(value) or first == 1:
                ensure(sizes[0] + (sizes[first] if first < len(sizes) else 0))
                selected, h = [0], sizes[0]
                while first < len(sizes) and cursor + h + sizes[first] <= 6.72:
                    selected.append(first)
                    h += sizes[first]
                    first += 1
                grid = slide.shapes.add_table(len(selected), n, Inches(0.72), Inches(cursor), Inches(width), Inches(h)).table
                for i, source_index in enumerate(selected):
                    grid.rows[i].height = Inches(sizes[source_index])
                    for j, item in enumerate(value[source_index]):
                        cell = grid.cell(i, j)
                        cell.fill.solid()
                        cell.fill.fore_color.rgb = rgb(TEAL if not i else TINT if i % 2 else "F5F8F9")
                        cell.margin_left = cell.margin_right = Inches(0.085)
                        cell.margin_top = cell.margin_bottom = Inches(0.04)
                        area(cell, item, font, WHITE if not i else INK, i == 0)
                cursor += h + 0.15
                if first >= len(value):
                    break
            continue
        point = kind in {"bullet", "number"}
        span = width - (0.54 if point else 0)
        size = 23 if kind == "h3" else 20
        h = height(plain(value), size, span, kind == "h3")
        ensure(h)
        if point:
            number += 1
            text(0.72, cursor, 0.48, min(h, 0.48), "•" if kind == "bullet" else f"{number}.", 19, TEAL, True)
        text(1.26 if point else 0.72, cursor, span, h, value, size, TEAL if kind == "h3" else INK, kind == "h3")
        cursor += h + 0.14
    if not deck.slides:
        raise ValueError("No slide content.")
    deck.save(output)
    saved = Presentation(output)
    checked = []
    for slide in saved.slides:
        content = []
        for shape in slide.shapes:
            if shape.has_table:
                content.extend(cell.text for cell in shape.table.iter_cells())
            elif shape.has_text_frame and shape.text:
                content.append(shape.text)
            if shape.left < 0 or shape.top < 0 or shape.left + shape.width > saved.slide_width or shape.top + shape.height > saved.slide_height:
                raise ValueError("A presentation element fell outside the slide.")
        checked.append(content)
    if expected != checked:
        raise ValueError("The slide content did not match the supplied text.")
    return f"Reopened presentation and checked text, tables and bounds on {len(expected)} slides."


def pdf(source, output):
    from collections import Counter
    from unicodedata import normalize
    import pypdfium2 as pdfium
    from reportlab.lib import colors
    from reportlab.lib.pagesizes import A4
    from reportlab.lib.styles import ParagraphStyle
    from reportlab.pdfbase import pdfmetrics
    from reportlab.pdfbase.cidfonts import UnicodeCIDFont
    from reportlab.pdfbase.ttfonts import TTFont
    from reportlab.platypus import LongTable, Paragraph, SimpleDocTemplate, Spacer, TableStyle

    for name, filename in (("Office", "Vera.ttf"), ("Office-B", "VeraBd.ttf"), ("Office-I", "VeraIt.ttf"), ("Office-BI", "VeraBI.ttf")):
        pdfmetrics.registerFont(TTFont(name, filename))
    pdfmetrics.registerFontFamily("Office", normal="Office", bold="Office-B", italic="Office-I", boldItalic="Office-BI")
    pdfmetrics.registerFont(UnicodeCIDFont("MSung-Light"))
    cjk = re.compile(r"[\u3000-\u9fff\uf900-\ufaff\uff00-\uffef]+")
    ink, teal, tint, muted = [colors.HexColor("#" + color) for color in [INK, TEAL, TINT, MUTED]]
    doc = SimpleDocTemplate(str(output), pagesize=A4, leftMargin=48, rightMargin=48, topMargin=60, bottomMargin=58,
                            title=next((plain(val) for kind, val in blocks(source) if kind == "h1"), "Report"))
    story, expected = [], []

    def paragraph(value, size, color, bold=False, **kwargs):
        html = []
        expected.append(plain(value))
        for part, style in spans(value):
            text = cjk.sub(lambda m: f'<font name="MSung-Light">{m[0]}</font>', escape(part))
            tag = {"bold": "b", "italic": "i"}.get(style)
            html.append(f"<{tag}>{text}</{tag}>" if tag else text)
        rendered = "".join(html)
        return Paragraph(f"<b>{rendered}</b>" if bold else rendered, ParagraphStyle(
            "content", fontName="Office", fontSize=size, leading=size * 1.45, textColor=color,
            wordWrap="CJK" if cjk.search(value) else None, **kwargs
        ))

    def decorate(canvas, doc):
        canvas.saveState()
        canvas.setStrokeColor(teal)
        canvas.setLineWidth(2)
        canvas.line(51, A4[1] - 42, A4[0] - 51, A4[1] - 42)
        canvas.setFont("Office", 9)
        canvas.setFillColor(muted)
        canvas.drawRightString(A4[0] - 51, 32, str(doc.page))
        canvas.restoreState()

    number = 0
    for kind, value in blocks(source):
        if kind == "table":
            if len(value[0]) > 12:
                raise ValueError("Use Excel for tables wider than 12 columns.")
            rows = [[paragraph(cell, 9, colors.white if not i else ink, i == 0) for cell in row] for i, row in enumerate(value)]
            grid = LongTable(rows, colWidths=[(doc.width - 12) / len(rows[0])] * len(rows[0]), repeatRows=1, splitInRow=1)
            grid.setStyle(TableStyle([
                ("BACKGROUND", (0, 0), (-1, 0), teal), ("ROWBACKGROUNDS", (0, 1), (-1, -1), [colors.white, tint]),
                ("VALIGN", (0, 0), (-1, -1), "TOP"), ("TOPPADDING", (0, 0), (-1, -1), 6),
                ("BOTTOMPADDING", (0, 0), (-1, -1), 6), ("LINEBELOW", (0, -1), (-1, -1), 0.6, teal),
            ]))
            story.extend([grid, Spacer(1, 13)])
        elif kind.startswith("h"):
            number = 0
            size = {"h1": 22, "h2": 15, "h3": 12}[kind]
            story.append(paragraph(value, size, ink if kind == "h1" else teal, True, spaceBefore=9, spaceAfter=8, keepWithNext=True))
        elif kind in {"bullet", "number"}:
            number += 1
            label = "•" if kind == "bullet" else f"{number}."
            story.append(paragraph(f"{label}  {value}", 10.5, ink, leftIndent=16, firstLineIndent=-13, spaceAfter=6))
        else:
            story.append(paragraph(value, 10.5, ink, spaceAfter=9))
    if not story:
        raise ValueError("No PDF content.")
    doc.build(story, onFirstPage=decorate, onLaterPages=decorate)
    saved = pdfium.PdfDocument(output)
    actual = []
    pages = len(saved)
    try:
        for page in saved:
            layer = page.get_textpage()
            actual.append(layer.get_text_bounded())
            layer.close()
            page.close()
    finally:
        saved.close()

    def characters(items):
        return Counter("".join(normalize("NFKC", "".join(items)).split()))

    if not pages or characters(expected) - characters(actual):
        raise ValueError("Some text was not readable after saving the PDF. Try Word for additional scripts or symbols.")
    return f"Reopened PDF and checked extracted text across {pages} pages."


def export(source, output):
    text = source.read_text(encoding="utf-8").strip()
    if not text:
        raise ValueError("The document would be empty.")
    fence = re.fullmatch(r"```(?:csv|tsv|markdown|md|text)?\s*\n([\s\S]+?)\n```", text, re.I)
    if fence:
        text = fence[1]
    return {".docx": word, ".xlsx": excel, ".pptx": presentations, ".pdf": pdf}[output.suffix](text, output)


if __name__ == "__main__":
    try:
        print(export(Path(sys.argv[1]), Path(sys.argv[2])))
    except Exception as exc:
        sys.exit(f"Could not create the document. {exc}")
