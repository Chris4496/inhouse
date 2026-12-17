"""Generate deterministic test-only Office files using the bundled interpreter."""
from pathlib import Path
import json
import os
import sys

from openpyxl import Workbook
from PIL import Image, ImageDraw, ImageFont
from reportlab.lib.utils import ImageReader
from reportlab.pdfgen.canvas import Canvas

folder = Path(sys.argv[1])
values = json.loads(sys.argv[2])
folder.mkdir(exist_ok=True, parents=True)
invoice = Canvas(str(folder / "invoice.pdf"), pagesize=(540, 300), invariant=1)
invoice.setFont("Helvetica", 22)
invoice.drawString(36, 180, "Estimate: USD 980")
invoice.drawString(36, 130, "See signed final approval on the next page.")
invoice.showPage()
pic = Image.new("RGB", (1024, 320), "white")
font = ImageFont.truetype("C:/Windows/Fonts/arial.ttf" if os.name == "nt" else "/System/Library/Fonts/Helvetica.ttc", 48)
ImageDraw.Draw(pic).text((30, 120), f"Final approval: USD {values['fee']}", font=font, fill="black")
invoice.drawImage(ImageReader(pic), 12, 60, 512, 160)
invoice.showPage()
invoice.save()

book = Workbook()
book.active.title = "Control"
book.active.append(["Status", "Delivery code"])
book.active.append(["Expired", "ZA-01"])
book.active.append(["Active", values["route"]])
sheet = book.create_sheet("Shipments")
sheet.append(["Code", "Quantity", "USD price", "Total rebate USD"])
sheet.append(["ZA-01", 25, 80, 0])
sheet.append(["ZZ-02", 12, 120, 46])
sheet.append([values["route"], values["quantity"], values["cap"], 32])
sheet.append(["ZY-03", 118, 120, 50])
book.save(folder / "dispatch.xlsx")
