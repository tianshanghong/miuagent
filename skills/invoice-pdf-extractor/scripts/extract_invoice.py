"""Extract key invoice fields from a PDF text layer with PyMuPDF."""
from pathlib import Path
import sys

import fitz


FIELDS = (
    "Invoice Number",
    "Vendor",
    "Bill To",
    "Issue Date",
    "Due Date",
    "Subtotal",
    "Tax",
    "Total Due",
)


def extract_fields(text: str) -> dict:
    found = {}
    for line in text.splitlines():
        stripped = line.strip()
        if ":" not in stripped:
            continue
        key, value = stripped.split(":", 1)
        key = key.strip()
        if key in FIELDS:
            found[key] = value.strip()
    return found


def main() -> None:
    path = Path(sys.argv[1]) if len(sys.argv) > 1 else Path("sample-invoice.pdf")
    if not path.exists():
        raise SystemExit(f"Invoice PDF not found: {path}")
    document = fitz.open(str(path))
    try:
        text = "".join(page.get_text() for page in document)
    finally:
        document.close()
    fields = extract_fields(text)
    for name in FIELDS:
        print(f"{name}: {fields.get(name, 'not found')}")


if __name__ == "__main__":
    main()
