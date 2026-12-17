"""Offline extraction in bounded batches. Output goes into the caller's private scratch directory."""
import json
import os
from pathlib import Path
import subprocess
import sys

PDF_BATCH = 25
SHEET_BATCH = 5000
MAX_TEXT = 12 * 1024 * 1024
MAX_ROW = 32 * 1024


def recognize(page, destination):
    width, height = page.get_size()
    if min(width, height) <= 0:
        return ""
    bitmap = page.render(scale=min(3, 2400 / max(width, height)))
    try:
        bitmap.to_pil().save(destination)
    finally:
        bitmap.close()
    run = subprocess.run(
        [os.environ["INHOUSE_OCR"], str(destination), "stdout", "--psm", "6"],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=20, check=True,
    )
    return run.stdout.decode("utf-8").strip()


def pdf_pages(path, start, scratch, warnings):
    import pypdfium2 as pdfium

    doc = pdfium.PdfDocument(path)
    count = len(doc)
    if not 1 <= start <= count:
        raise ValueError(f"Page {start} is outside this {count}-page PDF.")
    end = min(start - 1 + PDF_BATCH, count)
    if end < count or start > 1:
        more = f" Continue with page={end + 1}." if end < count else ""
        warnings.append(f"PDF pages {start}-{end} of {count}.{more}")
    for index in range(start - 1, end):
        number = index + 1
        heading = f"## Page {number}"
        text = ""
        page = None
        try:
            page = doc[index]
            layer = page.get_textpage()
            try:
                text = layer.get_text_bounded().strip().replace("\r\n", "\n").replace("\r", "\n")
            finally:
                layer.close()
            # A page number or a searchable letterhead is not a usable text layer on a scan.
            image = any(page.get_objects(filter=[pdfium.raw.FPDF_PAGEOBJ_IMAGE]))
            if not text or (image and len("".join(text.split())) < 120):
                ocr = recognize(page, scratch / "page.png")
                if ocr:
                    heading += " (OCR)"
                    # Keep any embedded text the recognizer missed.
                    normalized = " ".join(ocr.split()).casefold()
                    extra = [line for line in text.splitlines() if " ".join(line.split()).casefold() not in normalized]
                    text = "\n".join([*extra, ocr])
                elif not text or image:
                    warnings.append(f"Page {number} may be incomplete. No text was recognized in its image.")
        except Exception:
            warnings.append(f"Page {number} could not be fully extracted. Check the original.")
        finally:
            if page is not None:
                page.close()
        yield f"{heading}\n{text or '[No readable text on this page]'}\n"
    doc.close()


def workbook_rows(path):
    if path.suffix.lower() == ".xls":
        import xlrd
        book = xlrd.open_workbook(path, on_demand=True)
        for sheet in book.sheets():
            for index in range(sheet.nrows):
                yield sheet.name, index + 1, sheet.row_values(index)
        book.release_resources()
        return
    from openpyxl import load_workbook
    book = load_workbook(path, read_only=True, data_only=False, keep_links=False)
    try:
        for sheet in book.worksheets:
            # Some exporters report A1:A1 even when more rows are present.
            sheet.reset_dimensions()
            for number, row in enumerate(sheet.iter_rows(values_only=True), 1):
                yield sheet.title, number, row
    finally:
        book.close()


def sheet_lines(path, batch, warnings):
    from openpyxl.utils import get_column_letter
    start = (batch - 1) * SHEET_BATCH
    previous = None
    size = 0
    clipped = 0
    for index, (sheet, row, values) in enumerate(workbook_rows(path)):
        if index < start:
            continue
        if index >= start + SHEET_BATCH:
            warnings.append(f"More spreadsheet rows available. Continue with page={batch + 1}.")
            break
        if sheet != previous:
            previous = sheet
            yield f"## Sheet: {sheet}\n"
        fields = []
        for col, value in enumerate(values, 1):
            if value is None or value == "":
                continue
            text = str(value).replace("\n", " ").replace("\r", " ")
            fields.append(f"{get_column_letter(col)}{row}: {text}")
        if fields:
            line = " | ".join(fields)
            if len(line) > MAX_ROW:
                clipped += 1
                line = line[:MAX_ROW] + " [row truncated]"
            size += len(line.encode("utf-8"))
            if size > MAX_TEXT:
                raise ValueError("This spreadsheet batch is too large. Export the required rows as CSV.")
            yield line + "\n"
    if clipped:
        warnings.append(f"{clipped} oversized row(s) were truncated. Inspect the workbook for missing cells.")
    if previous is None:
        raise ValueError("No rows in this spreadsheet batch.")


def extract(source, destination, start):
    warnings = []
    pdf = source.suffix.lower() == ".pdf"
    parts = pdf_pages(source, start, destination.parent, warnings) if pdf else sheet_lines(source, start, warnings)
    with destination.open("w", encoding="utf-8", newline="\n") as output:
        for part in parts:
            output.write(part)
            if output.tell() > MAX_TEXT:
                raise ValueError("Too much extracted text in this batch. Select a smaller source.")
    return {"warning": " ".join(warnings)}


if __name__ == "__main__":
    try:
        print(json.dumps(extract(Path(sys.argv[1]), Path(sys.argv[2]), int(sys.argv[3]))))
    except Exception as exc:
        sys.exit(f"Document extraction failed: {exc}")
