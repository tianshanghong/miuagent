"""Create a small sample invoice PDF with fpdf2 (offline Pyodide compatible)."""
from pathlib import Path
import sys

from fpdf import FPDF


def make_invoice(target: Path) -> None:
    pdf = FPDF()
    pdf.add_page()
    pdf.set_font("Helvetica", size=14)
    pdf.cell(0, 10, "INVOICE", new_x="LMARGIN", new_y="NEXT")
    pdf.set_font("Helvetica", size=11)
    lines = [
        "Invoice Number: INV-2026-0042",
        "Vendor: Paper Lantern Studio",
        "Bill To: Northwind Analytics",
        "Issue Date: 2026-02-01",
        "Due Date: 2026-02-15",
        "Subtotal: $119.50",
        "Tax: $9.00",
        "Total Due: $128.50",
    ]
    for line in lines:
        pdf.cell(0, 7, line, new_x="LMARGIN", new_y="NEXT")
    target.parent.mkdir(parents=True, exist_ok=True)
    pdf.output(str(target))


def main() -> None:
    target = Path(sys.argv[1]) if len(sys.argv) > 1 else Path("sample-invoice.pdf")
    make_invoice(target)
    print(f"Wrote {target}")


if __name__ == "__main__":
    main()
