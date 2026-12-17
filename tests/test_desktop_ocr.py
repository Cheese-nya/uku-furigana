import json
import sys
import tempfile
import threading
import types
import unittest
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest.mock import MagicMock, patch

sys.modules.setdefault('webview', types.ModuleType('webview'))

import desktop_ocr


def _make_mock_vision_stack(include_revision3=True):
    mock_quartz = MagicMock()
    mock_extent = MagicMock()
    mock_extent.size.width = 1000.0
    mock_extent.size.height = 500.0
    mock_ci = MagicMock()
    mock_ci.extent.return_value = mock_extent
    mock_quartz.CIImage.imageWithData_.return_value = mock_ci

    mock_obs = MagicMock()
    mock_cand = MagicMock()
    mock_cand.string.return_value = 'テスト行'
    mock_cand.confidence.return_value = 0.94
    mock_obs.topCandidates_.return_value = [mock_cand]
    # Normalized Vision coords: origin.x=0.1, origin.y=0.7, size.width=0.4, size.height=0.1
    # Expected top-left pixels on 1000x500: x=100, w=400, h=50, y=(1 - 0.7 - 0.1)*500 = 100
    bb = MagicMock()
    bb.origin.x = 0.1
    bb.origin.y = 0.7
    bb.size.width = 0.4
    bb.size.height = 0.1
    mock_obs.boundingBox.return_value = bb

    mock_req = MagicMock()
    mock_req.results.return_value = [mock_obs]
    mock_handler = MagicMock()
    mock_handler.performRequests_error_.return_value = (True, None)

    vision_attrs = {
        'VNRequestTextRecognitionLevelAccurate': 0,
        'VNRecognizeTextRequest': MagicMock(),
        'VNImageRequestHandler': MagicMock(),
    }
    vision_attrs['VNRecognizeTextRequest'].alloc.return_value.init.return_value = mock_req
    vision_attrs['VNImageRequestHandler'].alloc.return_value.initWithCIImage_options_.return_value = mock_handler
    if include_revision3:
        vision_attrs['VNRecognizeTextRequestRevision3'] = 3

    mock_vision = types.SimpleNamespace(**vision_attrs)
    mock_nsdata = MagicMock()
    mock_nsdata.dataWithBytes_length_.return_value = object()
    return mock_quartz, mock_vision, mock_nsdata, mock_req


class DesktopOcrTests(unittest.TestCase):
    def test_validate_ocr_request_checks_mime_and_size(self):
        ok, err = desktop_ocr.validate_ocr_request('image/png; charset=utf-8', b'abc')
        self.assertTrue(ok)
        self.assertEqual(err, '')

        ok, err = desktop_ocr.validate_ocr_request('application/pdf', b'abc')
        self.assertFalse(ok)
        self.assertEqual(err, 'unsupported-content-type')

        ok, err = desktop_ocr.validate_ocr_request('image/jpeg', b'')
        self.assertFalse(ok)
        self.assertEqual(err, 'empty-body')

        huge = b'x' * (desktop_ocr.MAX_OCR_IMAGE_BYTES + 1)
        ok, err = desktop_ocr.validate_ocr_request('image/webp', huge)
        self.assertFalse(ok)
        self.assertEqual(err, 'payload-too-large')

    @unittest.skipIf(sys.platform == 'darwin', 'non-Darwin unavailability check')
    def test_non_darwin_reports_unavailable(self):
        self.assertFalse(desktop_ocr.is_apple_vision_available())
        status, payload = desktop_ocr.recognize_image_bytes(b'fake-jpeg')
        self.assertEqual(status, 501)
        self.assertEqual(payload.get('error'), 'apple-vision-unavailable')

    def test_mocked_vision_converts_bottom_left_bbox_to_top_left_pixels(self):
        mock_quartz, mock_vision, mock_nsdata, mock_req = _make_mock_vision_stack(include_revision3=True)

        with patch.object(desktop_ocr, '_load_vision', return_value=(mock_quartz, mock_vision, mock_nsdata)):
            status, payload = desktop_ocr.recognize_image_bytes(b'jpeg-bytes')

        self.assertEqual(status, 200)
        self.assertTrue(payload['ok'])
        self.assertEqual(payload['width'], 1000.0)
        self.assertEqual(payload['height'], 500.0)
        self.assertEqual(len(payload['boxes']), 1)
        box = payload['boxes'][0]
        self.assertAlmostEqual(box['x'], 100.0)
        self.assertAlmostEqual(box['y'], 100.0)
        self.assertAlmostEqual(box['width'], 400.0)
        self.assertAlmostEqual(box['height'], 50.0)
        self.assertEqual(box['text'], 'テスト行')

    def test_vision_uses_japanese_english_languages_and_revision3_when_available(self):
        mock_quartz, mock_vision, mock_nsdata, mock_req = _make_mock_vision_stack(include_revision3=True)

        with patch.object(desktop_ocr, '_load_vision', return_value=(mock_quartz, mock_vision, mock_nsdata)):
            status, payload = desktop_ocr.recognize_image_bytes(b'jpeg-bytes')

        self.assertEqual(status, 200)
        self.assertTrue(payload['ok'])
        mock_req.setRecognitionLanguages_.assert_called_once_with(['ja-JP', 'en-US'])
        languages_arg = mock_req.setRecognitionLanguages_.call_args[0][0]
        self.assertNotIn('zh-Hans', languages_arg)
        mock_req.setRevision_.assert_called_once_with(3)

    def test_vision_falls_back_cleanly_when_revision3_missing_or_unsupported(self):
        mock_quartz, mock_vision, mock_nsdata, mock_req = _make_mock_vision_stack(include_revision3=False)

        with patch.object(desktop_ocr, '_load_vision', return_value=(mock_quartz, mock_vision, mock_nsdata)):
            status, payload = desktop_ocr.recognize_image_bytes(b'jpeg-bytes')

        self.assertEqual(status, 200)
        self.assertTrue(payload['ok'])
        mock_req.setRevision_.assert_not_called()
        mock_req.setRecognitionLanguages_.assert_called_once_with(['ja-JP', 'en-US'])

        # Also verify graceful fallback if setRevision_ raises on older macOS runtimes.
        mock_quartz, mock_vision, mock_nsdata, mock_req = _make_mock_vision_stack(include_revision3=True)
        mock_req.setRevision_.side_effect = RuntimeError('revision unsupported')

        with patch.object(desktop_ocr, '_load_vision', return_value=(mock_quartz, mock_vision, mock_nsdata)):
            status, payload = desktop_ocr.recognize_image_bytes(b'jpeg-bytes')

        self.assertEqual(status, 200)
        self.assertTrue(payload['ok'])
        mock_req.setRevision_.assert_called_once_with(3)
        mock_req.setRecognitionLanguages_.assert_called_once_with(['ja-JP', 'en-US'])


class DesktopRunnerCrossOriginHeadersTests(unittest.TestCase):
    EXPECTED_HEADERS = {
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'credentialless',
        'Cross-Origin-Resource-Policy': 'same-origin',
    }

    def _assert_isolation_headers(self, headers):
        for name, expected in self.EXPECTED_HEADERS.items():
            self.assertEqual(headers.get_all(name), [expected], f'unexpected values for {name}')

    def test_http_server_sends_cross_origin_isolation_headers_on_static_and_json_responses(self):
        import desktop_runner

        servers = []

        def factory(address, handler):
            server = ThreadingHTTPServer(address, handler)
            servers.append(server)
            return server

        pixiv_session = types.SimpleNamespace(
            novel=lambda novel_id: (200, {'error': False, 'body': {'id': novel_id}})
        )
        ready = threading.Event()

        with tempfile.TemporaryDirectory() as directory:
            Path(directory, 'index.html').write_text('<!doctype html><html></html>', encoding='utf-8')
            Path(directory, 'model.wasm').write_bytes(b'\x00asm')

            with (
                patch.object(desktop_runner, 'ThreadingHTTPServer', side_effect=factory),
                patch.object(desktop_runner, 'recognize_image_bytes', return_value=(200, {'ok': True, 'boxes': []})),
            ):
                thread = threading.Thread(
                    target=desktop_runner.start_http_server,
                    args=(directory, 0, ready, pixiv_session),
                    daemon=True,
                )
                thread.start()
                self.assertTrue(ready.wait(timeout=3))
                port = servers[0].server_port
                try:
                    # Static HTML asset
                    with urllib.request.urlopen(f'http://127.0.0.1:{port}/index.html', timeout=3) as resp:
                        self.assertEqual(resp.status, 200)
                        self._assert_isolation_headers(resp.headers)

                    # Static WASM asset
                    with urllib.request.urlopen(f'http://127.0.0.1:{port}/model.wasm', timeout=3) as resp:
                        self.assertEqual(resp.status, 200)
                        self.assertEqual(resp.headers.get('Content-Type'), 'application/wasm')
                        self._assert_isolation_headers(resp.headers)

                    # JSON GET: /api/native-ocr/status
                    with urllib.request.urlopen(f'http://127.0.0.1:{port}/api/native-ocr/status', timeout=3) as resp:
                        self.assertEqual(resp.status, 200)
                        data = json.load(resp)
                        self.assertIn('available', data)
                        self.assertEqual(resp.headers.get_all('Cache-Control'), ['no-store'])
                        self._assert_isolation_headers(resp.headers)

                    # JSON GET: /api/pixiv-ajax
                    with urllib.request.urlopen(f'http://127.0.0.1:{port}/api/pixiv-ajax?id=42', timeout=3) as resp:
                        self.assertEqual(resp.status, 200)
                        self.assertEqual(json.load(resp)['body']['id'], '42')
                        self._assert_isolation_headers(resp.headers)

                    # JSON POST: /api/native-ocr
                    req = urllib.request.Request(
                        f'http://127.0.0.1:{port}/api/native-ocr',
                        data=b'fake-png',
                        headers={'Content-Type': 'image/png'},
                        method='POST',
                    )
                    with urllib.request.urlopen(req, timeout=3) as resp:
                        self.assertEqual(resp.status, 200)
                        self.assertTrue(json.load(resp)['ok'])
                        self._assert_isolation_headers(resp.headers)
                finally:
                    servers[0].shutdown()
                    servers[0].server_close()
                    thread.join(timeout=3)


if __name__ == '__main__':
    unittest.main()
