"""Read machine-checkable properties from finished artifacts. No access to writer internals or answer keys."""
from datetime import date, datetime
import json
from pathlib import Path
import sys


def inspect_docx(path):
    from docx import Document
    doc = Document(path)
    result = {"headings": [p.text for p in doc.paragraphs if p.style.name.startswith("Heading ")],
              "tables": len(doc.tables),
              "text": "\n".join(p.text for p in doc.paragraphs)}
    for i, table in enumerate(doc.tables[:10], 1):
        result[f"table:{i}"] = [[cell.text.strip() for cell in row.cells] for row in table.rows]
    return result


def inspect_xlsx(path):
    from openpyxl import load_workbook
    book = load_workbook(path, read_only=True, data_only=False, keep_links=False)
    try:
        result = {"sheets": book.sheetnames}
        for sheet in book.worksheets[:10]:
            for index, row in enumerate(sheet.iter_rows(max_row=50, max_col=16), 1):
                if index == 1:
                    header = [cell.value for cell in row]
                    while header and header[-1] is None:
                        header.pop()
                    result[f"header:{sheet.title}"] = header
                for cell in row:
                    if cell.value is None:
                        continue
                    ref = f"{sheet.title}!{cell.coordinate}"
                    value = cell.value.date() if isinstance(cell.value, datetime) else cell.value
                    result[ref] = value.isoformat() if isinstance(value, date) else value
                    result[f"type:{ref}"] = cell.data_type
                    result[f"format:{ref}"] = cell.number_format
        return result
    finally:
        book.close()


def inspect_pptx(path):
    from pptx import Presentation
    slides = Presentation(path).slides
    result = {"slides": len(slides)}
    for i, slide in enumerate(slides, 1):
        text = [s.text.strip() for s in slide.shapes if s.has_text_frame and s.text.strip()]
        result[f"slide:{i}"] = "\n".join(text)
        tables = [shape.table for shape in slide.shapes if shape.has_table]
        result[f"slide:{i}:tables"] = len(tables)
        for j, table in enumerate(tables, 1):
            result[f"slide:{i}:table:{j}"] = [[cell.text.strip() for cell in row.cells] for row in table.rows]
    return result


def inspect_pdf(path):
    import pypdfium2 as pdfium
    doc = pdfium.PdfDocument(path)
    try:
        result = {"pages": len(doc)}
        for i in range(min(len(doc), 10)):
            page = doc[i]
            text = page.get_textpage()
            result[f"page:{i + 1}"] = " ".join(text.get_text_bounded().split())
            text.close()
            page.close()
        return result
    finally:
        doc.close()


readers = {".docx": inspect_docx, ".xlsx": inspect_xlsx, ".pptx": inspect_pptx, ".pdf": inspect_pdf}
results = {}
for filename, requested in json.load(sys.stdin).items():
    path = Path(filename)
    if not path.is_file():
        results[filename] = {"error": "missing output"}
        continue
    try:
        properties = readers[path.suffix.lower()](path)
        results[filename] = {"properties": {key: properties[key] for key in requested if key in properties}}
    except (OSError, ValueError, KeyError, IndexError, TypeError, RuntimeError) as error:
        results[filename] = {"error": f"unreadable {path.suffix} ({type(error).__name__})"}
    except Exception as error:
        # File parsers use different exception classes for truncated ZIP packages and malformed XML.
        if isinstance(error, ImportError):
            raise
        results[filename] = {"error": f"invalid {path.suffix} ({type(error).__name__})"}
print(json.dumps(results, ensure_ascii=True, allow_nan=False))
