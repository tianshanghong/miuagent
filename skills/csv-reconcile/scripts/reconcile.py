"""Reconcile a bank CSV against a ledger CSV using only the standard library."""
import csv
from pathlib import Path
import sys


ROOT = Path(__file__).resolve().parent.parent
DEFAULT_BANK = ROOT / "assets" / "bank.csv"
DEFAULT_LEDGER = ROOT / "assets" / "ledger.csv"


def load_rows(path: Path) -> list[dict]:
    with path.open(newline="", encoding="utf-8") as handle:
        reader = csv.DictReader(handle)
        rows = []
        for row in reader:
            rows.append({
                "date": (row.get("date") or "").strip(),
                "description": (row.get("description") or "").strip(),
                "amount": (row.get("amount") or "").strip(),
            })
        return rows


def main() -> None:
    bank_path = Path(sys.argv[1]) if len(sys.argv) > 1 else DEFAULT_BANK
    ledger_path = Path(sys.argv[2]) if len(sys.argv) > 2 else DEFAULT_LEDGER
    bank = load_rows(bank_path)
    ledger = load_rows(ledger_path)

    ledger_by_date: dict[str, list[tuple[int, dict]]] = {}
    for index, entry in enumerate(ledger):
        ledger_by_date.setdefault(entry["date"], []).append((index, entry))

    matched = 0
    amount_mismatches = []
    unmatched_bank = []
    used_ledger_indices = set()
    for bank_entry in bank:
        candidates = ledger_by_date.get(bank_entry["date"], [])
        match_index = None
        for ledger_index, ledger_entry in candidates:
            if ledger_index in used_ledger_indices:
                continue
            if ledger_entry["amount"] == bank_entry["amount"] and ledger_entry["description"] == bank_entry["description"]:
                match_index = ledger_index
                break
        if match_index is not None:
            used_ledger_indices.add(match_index)
            matched += 1
            continue
        near_index = None
        near = None
        for ledger_index, ledger_entry in candidates:
            if ledger_index in used_ledger_indices:
                continue
            if ledger_entry["description"] == bank_entry["description"] and ledger_entry["amount"] != bank_entry["amount"]:
                near_index = ledger_index
                near = ledger_entry
                break
        if near is not None and near_index is not None:
            used_ledger_indices.add(near_index)
            amount_mismatches.append((bank_entry, near))
        else:
            unmatched_bank.append(bank_entry)

    unmatched_ledger = [
        entry for index, entry in enumerate(ledger)
        if index not in used_ledger_indices
    ]

    print(f"Matched: {matched}")
    print(f"Amount mismatches: {len(amount_mismatches)}")
    for bank_entry, ledger_entry in amount_mismatches:
        print(f"  {bank_entry['date']} {bank_entry['description']}: bank {bank_entry['amount']} vs ledger {ledger_entry['amount']}")
    print(f"Unmatched bank: {len(unmatched_bank)}")
    for entry in unmatched_bank:
        print(f"  {entry['date']} {entry['description']} {entry['amount']}")
    print(f"Unmatched ledger: {len(unmatched_ledger)}")
    for entry in unmatched_ledger:
        print(f"  {entry['date']} {entry['description']} {entry['amount']}")


if __name__ == "__main__":
    main()
