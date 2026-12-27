---
name: invoice-pdf-extractor
description: Generate a sample invoice PDF and extract invoice number, vendor, total, and due date using Python offline in the browser sandbox.
---

# Invoice PDF Extractor

Use this skill when the user wants to create a sample invoice PDF or extract structured invoice fields from a PDF without uploading it to a server.

## Workflow

1. Run `scripts/make_sample_pdf.py` to produce `sample-invoice.pdf` in the working directory.
2. Run `scripts/extract_invoice.py sample-invoice.pdf` to read the text layer with PyMuPDF and print simple `key: value` lines.
3. Prefer the existing text layer over OCR; if a field is absent, report it as `not found` rather than guessing.
4. Keep all generated PDFs inside `/dsh/workspace` so the user can download them.

For complex or scanned invoices without a clean text layer, use `document_render` to inspect page images and cross-check line items against the total printed on the invoice.

The scripts use only packages already pinned in the offline Pyodide catalog (`fpdf2` and `PyMuPDF`) and never make network requests.
