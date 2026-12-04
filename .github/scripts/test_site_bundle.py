"""Copy only Worker JavaScript and migration SQL from an untrusted PR artifact."""
from pathlib import Path
import re
import shutil
import stat
import sys
import zipfile


def unpack(archive, output):
    with zipfile.ZipFile(archive) as bundle:
        valid = []
        names = set()
        for item in bundle.infolist():
            if item.is_dir() and item.filename in ("worker/", "migrations/"):
                continue
            path = item.filename
            is_worker = path == "worker/index.js"
            is_migration = re.fullmatch(r"migrations/[a-zA-Z0-9][a-zA-Z0-9_.-]*\.sql", path)
            mode = (item.external_attr >> 16) & 0xFFFF
            if not (is_worker or is_migration) or stat.S_ISLNK(mode) or path in names:
                raise ValueError(f"Unexpected member in test-site artifact: {path!r}")
            names.add(path)
            valid.append(item)
        if "worker/index.js" not in names or not any(name.startswith("migrations/") for name in names):
            raise ValueError("Artifact must contain the Worker and its migrations")
        if sum(item.file_size for item in valid) > 64 * 1024 * 1024:
            raise ValueError("Unpacked test-site artifact exceeds 64 MiB")
        output.mkdir()
        (output / "worker").mkdir()
        (output / "migrations").mkdir()
        for item in valid:
            with bundle.open(item) as source, (output / item.filename).open("xb") as target:
                shutil.copyfileobj(source, target)


if __name__ == "__main__":
    unpack(Path(sys.argv[1]), Path(sys.argv[2]))
