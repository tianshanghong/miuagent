---
name: csv-reconcile
description: Reconcile a bank CSV export against a ledger CSV using plain Python csv parsing and report matched, mismatched, and unmatched entries.
---

# CSV Reconcile

Use this skill when the user wants a quick, deterministic reconciliation between two CSV files with `date`, `description`, and `amount` columns.

## Workflow

1. Confirm the two CSV files are in the workspace and note their paths. Sample files live in `assets/bank.csv` and `assets/ledger.csv`.
2. Run `python3 scripts/reconcile.py [bank.csv] [ledger.csv]`. With no arguments the script reads the bundled sample assets.
3. Read the printed summary: matched rows, amount mismatches on the same date, unmatched bank rows, and unmatched ledger rows.
4. Explain mismatches by date and description; never modify the source CSV files unless the user asks.

The script uses only the Python standard library (`csv`, `pathlib`) and performs no network requests.
