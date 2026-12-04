import io
from pathlib import Path
import tempfile
import unittest
import zipfile

from test_site_bundle import unpack


class BundleTests(unittest.TestCase):
    def make_archive(self, extras=(), migrations=True):
        archive = io.BytesIO()
        with zipfile.ZipFile(archive, "w") as bundle:
            bundle.writestr("worker/index.js", "export default {}")
            if migrations:
                bundle.writestr("migrations/0001_schema.sql", "SELECT 1;")
            for name in extras:
                bundle.writestr(name, "unexpected")
        archive.seek(0)
        return archive

    def test_extracts_only_expected_files(self):
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "bundle"
            unpack(self.make_archive(), output)
            self.assertEqual((output / "worker/index.js").read_text(), "export default {}")
            self.assertEqual((output / "migrations/0001_schema.sql").read_text(), "SELECT 1;")

    def test_rejects_file_that_could_overwrite_deployment_code(self):
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "bundle"
            with self.assertRaisesRegex(ValueError, "Unexpected member"):
                unpack(self.make_archive(["migrations/../../.github/scripts/test-site-deploy.sh"]), output)
            self.assertFalse(output.exists())

    def test_requires_migrations(self):
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "bundle"
            with self.assertRaisesRegex(ValueError, "must contain"):
                unpack(self.make_archive(migrations=False), output)
