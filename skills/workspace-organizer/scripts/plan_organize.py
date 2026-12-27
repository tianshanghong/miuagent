"""Print a read-only organization plan for a workspace directory."""
from collections import defaultdict
from pathlib import Path
import sys


SKIP_DIRS = {".git", "node_modules", "__pycache__", "dist", "build", ".venv", "venv"}
GROUPS = {
    "Images": {".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg"},
    "Documents": {".pdf", ".docx", ".xlsx", ".pptx", ".txt", ".md"},
    "Data": {".csv", ".json", ".yaml", ".yml", ".sqlite", ".db", ".parquet"},
    "Code": {".py", ".ts", ".tsx", ".js", ".jsx", ".css", ".html", ".sh"},
    "Archives": {".zip", ".tar", ".gz", ".tgz", ".whl"},
}


def group_for(path: Path) -> str:
    suffix = path.suffix.lower()
    for name, extensions in GROUPS.items():
        if suffix in extensions:
            return name
    return "Other"


def collect_files(root: Path, limit: int = 200) -> list[Path]:
    files: list[Path] = []
    pending = [root]
    while pending and len(files) < limit:
        current = pending.pop(0)
        try:
            entries = sorted(current.iterdir(), key=lambda item: item.name)
        except OSError:
            continue
        for entry in entries:
            if len(files) >= limit:
                break
            if entry.name.startswith(".") or entry.name in SKIP_DIRS:
                continue
            if entry.is_dir():
                pending.append(entry)
            elif entry.is_file():
                files.append(entry)
    return files


def main() -> None:
    root = Path(sys.argv[1]) if len(sys.argv) > 1 else Path.cwd()
    root = root.resolve()
    if not root.is_dir():
        raise SystemExit(f"Not a directory: {root}")
    files = collect_files(root)
    groups: dict[str, list[Path]] = defaultdict(list)
    for path in files:
        groups[group_for(path)].append(path)
    print(f"Read-only organization plan for {root}")
    print(f"Files scanned: {len(files)}")
    for name in ("Images", "Documents", "Data", "Code", "Archives", "Other"):
        items = groups.get(name, [])
        if not items:
            continue
        print(f"\n[{name}] ({len(items)} files) -> move into {name.lower()}/")
        for path in items[:20]:
            print(f"  {path.relative_to(root)}")
        if len(items) > 20:
            print(f"  ... {len(items) - 20} more")


if __name__ == "__main__":
    main()
