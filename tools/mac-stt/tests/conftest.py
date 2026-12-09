"""Make bench.py and shim/ importable under `python -I -m pytest tools/mac-stt/tests`
(isolated mode puts neither the script directory nor the CWD on sys.path)."""
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
for p in (ROOT, ROOT / "shim"):
    if str(p) not in sys.path:
        sys.path.insert(0, str(p))
