---
name: workspace-organizer
description: Inspect a workspace directory tree and print a safe, read-only file organization plan grouped by file type without moving or deleting anything.
---

# Workspace Organizer

Use this skill when the user wants to tidy a workspace but wants to review a plan before any files are moved.

## Workflow

1. Run `python3 scripts/plan_organize.py [directory]`. Without an argument it plans the current working directory.
2. The script only reads directory entries. It never creates, moves, renames, or deletes files.
3. Review the proposed folder groups (Images, Documents, Data, Code, Archives, Other), then ask the user to confirm before applying any moves manually.
4. Skip hidden directories (`node_modules`, `.git`, `__pycache__`, `dist`, `build`) when planning.

The script uses only the Python standard library (`pathlib`, `collections`) and never makes network requests.
