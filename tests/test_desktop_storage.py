from http.server import ThreadingHTTPServer
import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import types
import unittest
from unittest.mock import patch
import urllib.error
import urllib.parse
import urllib.request

# Storage does not require a GUI; isolate the launcher from pywebview here.
sys.modules.setdefault('webview', types.ModuleType('webview'))
spec = importlib.util.spec_from_file_location('desktop_runner', Path(__file__).resolve().parents[1] / 'desktop_runner.py')
launcher = importlib.util.module_from_spec(spec)
spec.loader.exec_module(launcher)


class DesktopCorrectionsTest(unittest.TestCase):
    def test_corrections_survive_new_api_instance_and_unicode_titles(self):
        with tempfile.TemporaryDirectory() as directory:
            api = launcher.Api(directory)
            self.assertEqual(api.load_corrections(), {})
            data = {'歪な鳥篭': [{'line': '二人で', 'start': 0, 'surface': '二人', 'reading': 'ふたり', 'type': 'hiragana'}]}
            self.assertTrue(api.save_corrections(data)['success'])
            self.assertEqual(launcher.Api(directory).load_corrections(), data)
            self.assertFalse((Path(directory) / 'corrections.tmp').exists())
            self.assertTrue(api.save_corrections({'歪な鳥篭': []})['success'])
            self.assertEqual(launcher.Api(directory).load_corrections(), {'歪な鳥篭': []})

    def test_v2_database_keeps_legacy_file_and_survives_restarts(self):
        with tempfile.TemporaryDirectory() as directory:
            api = launcher.Api(directory)
            legacy = {'台本': [{'line': '二人で', 'start': 0, 'surface': '二人', 'reading': 'ふたり', 'type': 'hiragana'}]}
            api.save_corrections(legacy)
            legacy_bytes = (Path(directory) / 'corrections.json').read_bytes()
            self.assertEqual(api.load_correction_database(), legacy)
            data = {'version': 2, 'glossary': {}, 'scripts': {'script:test': {'title': '改名', 'overrides': legacy['台本']}}}
            self.assertTrue(api.save_correction_database(data)['success'])
            self.assertEqual(launcher.Api(directory).load_correction_database(), data)
            self.assertEqual((Path(directory) / 'corrections.json').read_bytes(), legacy_bytes)
            self.assertFalse((Path(directory) / 'corrections-v2.tmp').exists())
            self.assertFalse(api.save_correction_database({'version': 3})['success'])
            self.assertEqual(api.load_correction_database(), data)

    def test_corrupt_database_is_not_replaced(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'corrections-v2.json'
            path.write_text('{broken', encoding='utf-8')
            api = launcher.Api(directory)
            with self.assertRaises(ValueError):
                api.load_correction_database()
            self.assertFalse(api.save_correction_database({'version': 2, 'glossary': {}, 'scripts': {}})['success'])
            self.assertEqual(path.read_text(encoding='utf-8'), '{broken')

    def test_invalid_data_does_not_replace_existing_corrections(self):
        with tempfile.TemporaryDirectory() as directory:
            api = launcher.Api(directory)
            api.save_corrections({'test': []})
            self.assertFalse(api.save_corrections(None)['success'])
            self.assertEqual(api.load_corrections(), {'test': []})


class DesktopLibraryTest(unittest.TestCase):
    def test_missing_library_returns_none_and_save_round_trips_across_restarts(self):
        with tempfile.TemporaryDirectory() as directory:
            api = launcher.Api(directory)
            self.assertIsNone(api.load_library_database())
            data = {'version': 1, 'books': {'book:1': {'title': '歪な鳥篭', 'content': '二人で行っておいで。'}}}
            self.assertTrue(api.save_library_database(data)['success'])
            self.assertEqual(launcher.Api(directory).load_library_database(), data)
            self.assertFalse((Path(directory) / 'library-v1.tmp').exists())
            updated = {'version': 1, 'books': {}}
            self.assertTrue(api.save_library_database(updated)['success'])
            self.assertEqual(api.load_library_database(), updated)
            # The frontend migrates version 1 and writes version 2 back.
            migrated = {'version': 2, 'books': {'book:1': {'title': '歪な鳥篭', 'category': 'other'}}}
            self.assertTrue(api.save_library_database(migrated)['success'])
            self.assertEqual(launcher.Api(directory).load_library_database(), migrated)

    def test_invalid_library_data_is_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            api = launcher.Api(directory)
            good = {'version': 1, 'books': {}}
            self.assertTrue(api.save_library_database(good)['success'])
            for bad in (None, [], {'version': 3, 'books': {}}, {'version': '2', 'books': {}}, {'version': 1}, {'version': 2, 'books': []}):
                self.assertFalse(api.save_library_database(bad)['success'])
            self.assertEqual(api.load_library_database(), good)

    def test_corrupt_library_file_is_never_overwritten(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'library-v1.json'
            path.write_text('{broken', encoding='utf-8')
            api = launcher.Api(directory)
            with self.assertRaises(ValueError):
                api.load_library_database()
            # A fresh save must refuse to clobber a corrupt file.
            self.assertFalse(api.save_library_database({'version': 1, 'books': {}})['success'])
            self.assertEqual(path.read_text(encoding='utf-8'), '{broken')
            self.assertFalse((Path(directory) / 'library-v1.tmp').exists())


class DesktopTelemetryPreferencesTest(unittest.TestCase):
    def test_ids_survive_new_api_instance(self):
        with tempfile.TemporaryDirectory() as directory:
            api = launcher.Api(directory)
            self.assertEqual(api.load_telemetry_preferences(), {})
            data = {'uku.telemetry.installId.v1': 'install-1', 'uku.telemetry.visitorId.v1': 'visitor-1'}
            self.assertTrue(api.save_telemetry_preferences(data)['success'])
            self.assertEqual(launcher.Api(directory).load_telemetry_preferences(), data)
            self.assertFalse((Path(directory) / 'telemetry-preferences.tmp').exists())
            if os.name == 'posix':
                self.assertEqual((Path(directory) / 'telemetry-preferences.json').stat().st_mode & 0o777, 0o600)

    def test_invalid_payload_is_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            api = launcher.Api(directory)
            self.assertTrue(api.save_telemetry_preferences({'uku.telemetry.installId.v1': 'install-1'})['success'])
            self.assertFalse(api.save_telemetry_preferences(None)['success'])
            self.assertFalse(api.save_telemetry_preferences({'key': 1})['success'])
            self.assertEqual(api.load_telemetry_preferences(), {'uku.telemetry.installId.v1': 'install-1'})


class DefaultDataDirTest(unittest.TestCase):
    def test_migrates_legacy_directory_once(self):
        with tempfile.TemporaryDirectory() as directory:
            legacy = Path(directory) / 'FuriganaDubbingStudio'
            legacy.mkdir()
            (legacy / 'library-v1.json').write_text('{}', encoding='utf-8')
            root = launcher.default_data_dir(directory)
            self.assertEqual(root, Path(directory) / 'UkuFurigana')
            self.assertEqual((root / 'library-v1.json').read_text(encoding='utf-8'), '{}')
            self.assertFalse(legacy.exists())

    def test_existing_new_directory_wins(self):
        with tempfile.TemporaryDirectory() as directory:
            (Path(directory) / 'UkuFurigana').mkdir()
            (Path(directory) / 'FuriganaDubbingStudio').mkdir()
            self.assertEqual(launcher.default_data_dir(directory), Path(directory) / 'UkuFurigana')
            self.assertTrue((Path(directory) / 'FuriganaDubbingStudio').exists())


def _start_test_server(web_dir, data_dir):
    servers = []
    def factory(address, handler):
        server = ThreadingHTTPServer(address, handler)
        servers.append(server)
        return server
    ready = threading.Event()
    patcher = patch.object(launcher, 'ThreadingHTTPServer', side_effect=factory)
    patcher.start()
    thread = threading.Thread(
        target=launcher.start_http_server,
        args=(web_dir, 0, ready, None),
        kwargs={'data_dir': data_dir},
        daemon=True,
    )
    thread.start()
    if not ready.wait(timeout=3):
        patcher.stop()
        raise RuntimeError('Test HTTP server did not start')
    return servers[0], thread, patcher


def _http_request(url, method='GET', data=None, headers=None):
    req = urllib.request.Request(url, data=data, headers=headers or {}, method=method)
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            return resp.status, dict(resp.headers.items()), resp.read()
    except urllib.error.HTTPError as err:
        try:
            return err.code, dict(err.headers.items()), err.read()
        finally:
            err.close()


class DesktopBookSourceStorageTest(unittest.TestCase):
    def test_binary_source_round_trip_restart_persistence_and_delete(self):
        with tempfile.TemporaryDirectory() as web_dir, tempfile.TemporaryDirectory() as data_dir:
            payload = b'%PDF-1.7\n\x00\x01\x02\xff' * 12000  # > 64KB chunk boundary
            server, thread, patcher = _start_test_server(web_dir, data_dir)
            try:
                base = f'http://127.0.0.1:{server.server_port}'
                book_url = f"{base}/api/book-source/{urllib.parse.quote('book:uuid-1', safe='')}"
                status, headers, body = _http_request(
                    book_url,
                    method='PUT',
                    data=payload,
                    headers={
                        'Content-Type': 'application/pdf',
                        'Content-Length': str(len(payload)),
                        'X-Book-Format': 'pdf',
                        'X-File-Name': urllib.parse.quote('銀河鉄道の夜.pdf', safe=''),
                    },
                )
                self.assertEqual(status, 200)
                self.assertIsNone(headers.get('Access-Control-Allow-Origin'))
                meta = json.loads(body.decode('utf-8'))
                self.assertEqual(meta['bookId'], 'book:uuid-1')
                self.assertEqual(meta['format'], 'pdf')
                self.assertEqual(meta['fileName'], '銀河鉄道の夜.pdf')
                self.assertEqual(meta['byteLength'], len(payload))

                # Ensure no leftover .tmp files
                sources_dir = Path(data_dir) / 'sources'
                self.assertEqual(list(sources_dir.glob('*.tmp')), [])

                status, _, meta_body = _http_request(f'{book_url}/meta', method='GET')
                self.assertEqual(status, 200)
                self.assertEqual(json.loads(meta_body.decode('utf-8'))['fileName'], '銀河鉄道の夜.pdf')

                status, head_headers, head_body = _http_request(book_url, method='HEAD')
                self.assertEqual(status, 200)
                self.assertEqual(head_body, b'')
                self.assertEqual(head_headers.get('X-Book-Format'), 'pdf')
                self.assertEqual(urllib.parse.unquote(head_headers.get('X-File-Name', '')), '銀河鉄道の夜.pdf')
                self.assertEqual(head_headers.get('Cache-Control'), 'no-store')
                self.assertIsNone(head_headers.get('Access-Control-Allow-Origin'))
            finally:
                server.shutdown()
                server.server_close()
                thread.join(timeout=3)
                patcher.stop()

            # Restart on a fresh ephemeral port and verify binary survives
            server2, thread2, patcher2 = _start_test_server(web_dir, data_dir)
            try:
                base2 = f'http://127.0.0.1:{server2.server_port}'
                book_url2 = f"{base2}/api/book-source/{urllib.parse.quote('book:uuid-1', safe='')}"
                status, get_headers, get_body = _http_request(book_url2, method='GET')
                self.assertEqual(status, 200)
                self.assertEqual(get_body, payload)
                self.assertEqual(get_headers.get('X-Book-Byte-Length'), str(len(payload)))
                self.assertIsNone(get_headers.get('Access-Control-Allow-Origin'))

                # Corrupt .meta.json returns 404 safely
                meta_files = list((Path(data_dir) / 'sources').glob('*.meta.json'))
                self.assertEqual(len(meta_files), 1)
                orig_meta = meta_files[0].read_bytes()
                meta_files[0].write_text('{corrupt', encoding='utf-8')
                status, _, _ = _http_request(book_url2, method='GET')
                self.assertEqual(status, 404)
                meta_files[0].write_bytes(orig_meta)

                # Idempotent DELETE
                status, _, _ = _http_request(book_url2, method='DELETE')
                self.assertEqual(status, 200)
                status, _, _ = _http_request(book_url2, method='DELETE')
                self.assertEqual(status, 200)
                status, _, _ = _http_request(book_url2, method='GET')
                self.assertEqual(status, 404)
            finally:
                server2.shutdown()
                server2.server_close()
                thread2.join(timeout=3)
                patcher2.stop()

    def test_book_source_rejects_traversal_bad_headers_and_unconfigured_storage(self):
        with tempfile.TemporaryDirectory() as web_dir, tempfile.TemporaryDirectory() as data_dir:
            server, thread, patcher = _start_test_server(web_dir, data_dir)
            try:
                base = f'http://127.0.0.1:{server.server_port}'
                for bad_seg in ('..', '..%2fsecret', '%2e%2e', 'foo%2fbar', 'foo%5cbar', 'a%00b'):
                    status, headers, _ = _http_request(f'{base}/api/book-source/{bad_seg}', method='GET')
                    self.assertEqual(status, 400, f'expected 400 for {bad_seg}')
                    self.assertIsNone(headers.get('Access-Control-Allow-Origin'))

                status, _, _ = _http_request(
                    f'{base}/api/book-source/book:badfmt',
                    method='PUT',
                    data=b'abc',
                    headers={'Content-Length': '3', 'X-Book-Format': 'txt'},
                )
                self.assertEqual(status, 400)
            finally:
                server.shutdown()
                server.server_close()
                thread.join(timeout=3)
                patcher.stop()

            # data_dir=None returns 503
            server_unconf, thread_unconf, patcher_unconf = _start_test_server(web_dir, None)
            try:
                base = f'http://127.0.0.1:{server_unconf.server_port}'
                status, _, _ = _http_request(f'{base}/api/book-source/book:1', method='GET')
                self.assertEqual(status, 503)
            finally:
                server_unconf.shutdown()
                server_unconf.server_close()
                thread_unconf.join(timeout=3)
                patcher_unconf.stop()


class DesktopOcrCacheStorageTest(unittest.TestCase):
    def test_ocr_cache_single_batch_corrupt_skip_security_and_delete(self):
        with tempfile.TemporaryDirectory() as web_dir, tempfile.TemporaryDirectory() as data_dir:
            server, thread, patcher = _start_test_server(web_dir, data_dir)
            try:
                base = f'http://127.0.0.1:{server.server_port}'
                url = f"{base}/api/ocr-cache/{urllib.parse.quote('book:ocr-1', safe='')}"
                url_other = f"{base}/api/ocr-cache/{urllib.parse.quote('book:ocr-2', safe='')}"

                page1 = {
                    'pageIndex': 0,
                    'pageWidth': 800,
                    'pageHeight': 1200,
                    'engineUsed': 'ndlocr-lite',
                    'elapsedMs': 14,
                    'warnings': [],
                    'boxes': [{'x': 10, 'y': 20, 'width': 30, 'height': 40, 'text': '一頁目', 'confidence': 0.95, 'role': 'main', 'vertical': True}],
                }
                epub_page = {
                    'pageIndex': 0,
                    'pageWidth': 600,
                    'pageHeight': 900,
                    'engineUsed': 'apple-vision',
                    'elapsedMs': 9,
                    'warnings': [],
                    'boxes': [{'x': 5, 'y': 10, 'width': 100, 'height': 24, 'text': '挿絵', 'confidence': 0.9, 'role': 'caption', 'vertical': False}],
                }

                payload = json.dumps({
                    'entries': [
                        {'pageKey': 'pdf:page:1', 'pageResult': page1},
                        {'pageKey': 'epub:OEBPS/page01.xhtml#img-0', 'pageResult': epub_page},
                    ],
                }).encode('utf-8')
                status, headers, _ = _http_request(
                    url,
                    method='PUT',
                    data=payload,
                    headers={'Content-Type': 'application/json', 'Content-Length': str(len(payload))},
                )
                self.assertEqual(status, 200)
                self.assertIsNone(headers.get('Access-Control-Allow-Origin'))

                other_payload = json.dumps({
                    'entries': [{'pageKey': 'pdf:page:1', 'pageResult': page1}],
                }).encode('utf-8')
                status, _, _ = _http_request(
                    url_other,
                    method='PUT',
                    data=other_payload,
                    headers={'Content-Type': 'application/json', 'Content-Length': str(len(other_payload))},
                )
                self.assertEqual(status, 200)

                # Single page query with encoded #, /, :
                q_url = f"{url}?pageKey={urllib.parse.quote('epub:OEBPS/page01.xhtml#img-0', safe='')}"
                status, _, body = _http_request(q_url, method='GET')
                self.assertEqual(status, 200)
                self.assertEqual(json.loads(body.decode('utf-8'))['pageResult'], epub_page)

                # Missing single page
                status, _, _ = _http_request(f'{url}?pageKey=pdf:page:99', method='GET')
                self.assertEqual(status, 404)

                # Corrupt one cached page file on disk -> batch GET skips it gracefully
                book1_dir = Path(data_dir) / 'ocr-cache' / launcher._safe_storage_name('book:ocr-1')
                self.assertTrue(book1_dir.is_dir())
                corrupt_target = next(book1_dir.glob('*.json'))
                corrupt_target.with_name('corrupt_extra.json').write_text('{bad json', encoding='utf-8')
                status, _, all_body = _http_request(url, method='GET')
                self.assertEqual(status, 200)
                pages = json.loads(all_body.decode('utf-8'))['pages']
                self.assertEqual(set(pages.keys()), {'pdf:page:1', 'epub:OEBPS/page01.xhtml#img-0'})

                # Security rejections
                for bad_key in ('../etc/passwd', 'a\\b', '__proto__', ''):
                    status, _, _ = _http_request(
                        f"{url}?pageKey={urllib.parse.quote(bad_key, safe='')}",
                        method='GET',
                    )
                    self.assertEqual(status, 400, f'expected 400 for pageKey={bad_key!r}')

                bad_put = json.dumps({'entries': [{'pageKey': '../evil', 'pageResult': page1}]}).encode('utf-8')
                status, _, _ = _http_request(
                    url,
                    method='PUT',
                    data=bad_put,
                    headers={'Content-Type': 'application/json', 'Content-Length': str(len(bad_put))},
                )
                self.assertEqual(status, 400)

                # Delete book:ocr-1 while keeping book:ocr-2
                status, _, _ = _http_request(url, method='DELETE')
                self.assertEqual(status, 200)
                status, _, empty_body = _http_request(url, method='GET')
                self.assertEqual(status, 200)
                self.assertEqual(json.loads(empty_body.decode('utf-8'))['pages'], {})
                status, _, other_body = _http_request(url_other, method='GET')
                self.assertEqual(status, 200)
                self.assertEqual(list(json.loads(other_body.decode('utf-8'))['pages'].keys()), ['pdf:page:1'])
            finally:
                server.shutdown()
                server.server_close()
                thread.join(timeout=3)
                patcher.stop()


if __name__ == '__main__':
    unittest.main()
