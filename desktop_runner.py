"""
Uku Furigana (浮く) - Desktop Launcher
Bundles static Next.js export with built-in HTTP server & PyWebView Window mode.
"""

import sys
import ntpath
import os
import platform
import re
import time
import math
import shutil
import socket
import hashlib
import logging
import subprocess
import threading
import urllib.error
import urllib.parse
import urllib.request
import json
from logging.handlers import RotatingFileHandler
from pathlib import Path
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import webview
from desktop_ocr import MAX_OCR_IMAGE_BYTES, is_apple_vision_available, recognize_image_bytes, validate_ocr_request
from desktop_pixiv import DesktopPixivSession


# Version of the running build; the packaging script can override it.
APP_VERSION = os.environ.get('UKU_APP_VERSION', '').strip() or 'unknown'

LOG_FORMAT = '%(asctime)s %(levelname)s %(name)s: %(message)s'
LOG_FILENAME = 'uku.log'
LOG_MAX_BYTES = 512 * 1024
LOG_BACKUP_COUNT = 2
LOG_TAIL_BYTES = 64 * 1024

UPDATE_VERSION_RE = re.compile(r'^\d+\.\d+\.\d+$')
SHA256_RE = re.compile(r'^[0-9a-f]{64}$')
UPDATE_FILENAME = 'UkuFurigana-v{version}.exe'
APPLY_SCRIPT_NAME = 'apply_update.bat'
CONNECT_TIMEOUT = 10
READ_TIMEOUT = 15
DOWNLOAD_CHUNK = 64 * 1024
APPLY_WAIT_SECONDS = 30
MAX_BOOK_SOURCE_BYTES = 512 * 1024 * 1024
MAX_OCR_CACHE_BODY_BYTES = 32 * 1024 * 1024
BOOK_STORAGE_CHUNK = 64 * 1024
VALID_BOOK_FORMATS = ('pdf', 'epub')
FORBIDDEN_PAGE_KEYS = frozenset({'__proto__', 'constructor', 'prototype'})
MAX_PREFERENCES_BODY_BYTES = 64 * 1024

PRECISION_MODEL_ID = 'findtext-centernet-v1'
PRECISION_MODEL_REVISION = 'c1061f171e1147ad25d619cbaad795606cc2df88'
PRECISION_MODEL_FILENAME = 'TextDetector.quant.onnx'
PRECISION_MODEL_URL = (
    'https://huggingface.co/lithium0003/findtextCenterNet/resolve/'
    f'{PRECISION_MODEL_REVISION}/{PRECISION_MODEL_FILENAME}'
)
PRECISION_MODEL_SIZE = 245386307
PRECISION_MODEL_SHA256 = '0bbd5abf3c8561dff23547715bda2900b065e3a25a9296f4530e7ae97af73866'
PRECISION_MODEL_LICENSE_TEXT = (
    'findtextCenterNet (lithium0003/findtextCenterNet)\n'
    f'Revision: {PRECISION_MODEL_REVISION}\n'
    'License: MIT\n'
    'Source: https://huggingface.co/lithium0003/findtextCenterNet\n'
)
VERIFIED_PRECISION_PLATFORMS = frozenset({'linux-x86_64'})


def log_file(data_dir):
    return Path(data_dir) / 'logs' / LOG_FILENAME


def setup_logging(data_dir, level=logging.INFO):
    """Send logs to <data_dir>/logs/uku.log, rotating at 512 KB with two backups."""
    path = log_file(data_dir)
    root = logging.getLogger()
    root.setLevel(level)
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
    except OSError as error:
        print(f'Logging disabled, cannot create {path.parent}: {error}', file=sys.stderr)
        return None
    formatter = logging.Formatter(LOG_FORMAT)
    for handler in root.handlers:
        if isinstance(handler, RotatingFileHandler) and os.path.abspath(handler.baseFilename) == os.path.abspath(path):
            handler.setFormatter(formatter)
            return path
    try:
        handler = RotatingFileHandler(path, maxBytes=LOG_MAX_BYTES, backupCount=LOG_BACKUP_COUNT, encoding='utf-8')
    except OSError as error:
        print(f'Logging disabled, cannot open {path}: {error}', file=sys.stderr)
        return None
    handler.setFormatter(formatter)
    root.addHandler(handler)
    return path


def install_exception_logging():
    """Record crashes in the log file instead of losing them with the window."""
    logger = logging.getLogger('uku.crash')

    def handle_uncaught(exc_type, exc_value, traceback):
        logger.critical('Uncaught exception', exc_info=(exc_type, exc_value, traceback))

    def handle_thread_exception(args):
        name = args.thread.name if args.thread is not None else 'unknown'
        logger.critical('Uncaught exception in thread %s', name, exc_info=(args.exc_type, args.exc_value, args.exc_traceback))

    sys.excepthook = handle_uncaught
    threading.excepthook = handle_thread_exception


def read_log_tail(path, limit=LOG_TAIL_BYTES):
    """Return the last `limit` bytes of the log as text; empty when unreadable."""
    try:
        with open(path, 'rb') as handle:
            handle.seek(0, os.SEEK_END)
            start = max(0, handle.tell() - limit)
            handle.seek(start)
            data = handle.read(limit)
    except (OSError, ValueError):
        return ''
    if start > 0:
        # Drop the partially captured first line.
        newline = data.find(b'\n')
        if newline >= 0:
            data = data[newline + 1:]
    return data.decode('utf-8', 'replace')


def cleanup_stale_backup(exe_path):
    """Remove the `.old` copy a previous self-update left next to the exe."""
    exe = Path(exe_path)
    backup = exe.parent / (exe.name + '.old')
    if not backup.is_file() or not exe.is_file():
        return False
    try:
        # A copy the previous run could not delete is only safe to remove once the
        # current exe is usable; a broken install keeps its backup.
        with open(exe, 'rb') as handle:
            if handle.read(2) != b'MZ':
                return False
        backup.unlink()
        return True
    except OSError:
        return False


def cleanup_update_dir(updates_dir):
    """Drop the helper script and half-finished downloads left by a previous run."""
    directory = Path(updates_dir)
    if not directory.is_dir():
        return
    leftovers = [directory / APPLY_SCRIPT_NAME, directory / 'apply_update.pid'] + sorted(directory.glob('*.exe.part'))
    for path in leftovers:
        try:
            path.unlink()
        except OSError:
            pass


def get_free_port():
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.bind(('127.0.0.1', 0))
    port = sock.getsockname()[1]
    sock.close()
    return port


def get_bundle_dir():
    if getattr(sys, 'frozen', False):
        # Running inside PyInstaller EXE bundle
        return os.path.join(sys._MEIPASS, 'out')
    else:
        # Running in regular Python dev environment
        return os.path.join(os.path.dirname(os.path.abspath(__file__)), 'out')


def _validate_book_id(book_id):
    if not isinstance(book_id, str) or not (0 < len(book_id) <= 512) or book_id.strip() == '':
        raise ValueError('invalid-book-id')
    if '\x00' in book_id or '/' in book_id or '\\' in book_id or '..' in book_id or book_id == '.':
        raise ValueError('invalid-book-id')
    return book_id


def _validate_page_key(page_key):
    if not isinstance(page_key, str) or not (0 < len(page_key) <= 1024) or page_key.strip() == '':
        raise ValueError('invalid-page-key')
    if page_key in FORBIDDEN_PAGE_KEYS:
        raise ValueError('invalid-page-key')
    if '\x00' in page_key or '\\' in page_key or page_key == '.':
        raise ValueError('invalid-page-key')
    if '..' in page_key.split('/'):
        raise ValueError('invalid-page-key')
    return page_key


def _safe_storage_name(raw_key):
    digest = hashlib.sha256(raw_key.encode('utf-8')).hexdigest()
    prefix = re.sub(r'[^A-Za-z0-9_-]+', '_', raw_key).strip('_')[:24]
    return f'{prefix}_{digest}' if prefix else digest


def _contained_path(base_dir, *parts):
    base = Path(base_dir).resolve()
    target = base.joinpath(*parts).resolve()
    if target != base and base not in target.parents:
        raise ValueError('path-escape')
    return target


def _atomic_write_json(target_path, payload):
    target_path.parent.mkdir(parents=True, exist_ok=True)
    temporary = target_path.parent / f'.{target_path.name}.{os.getpid()}.{threading.get_ident()}.tmp'
    try:
        with temporary.open('w', encoding='utf-8') as handle:
            json.dump(payload, handle, ensure_ascii=False)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, target_path)
    except Exception:
        try:
            temporary.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def _is_valid_ocr_page_result(value):
    if not isinstance(value, dict):
        return False
    pw = value.get('pageWidth')
    ph = value.get('pageHeight')
    if not (isinstance(pw, (int, float)) and not isinstance(pw, bool) and math.isfinite(pw)):
        return False
    if not (isinstance(ph, (int, float)) and not isinstance(ph, bool) and math.isfinite(ph)):
        return False
    return isinstance(value.get('boxes'), list)


def _extract_api_book_id(raw_path, prefix, allow_meta_suffix=False):
    if not raw_path.startswith(prefix):
        return None
    rest = raw_path[len(prefix):]
    is_meta = False
    if allow_meta_suffix and rest.endswith('/meta'):
        is_meta = True
        raw_book_id = rest[:-len('/meta')]
    else:
        raw_book_id = rest
    if not raw_book_id or '/' in raw_book_id or '\\' in raw_book_id:
        raise ValueError('invalid-book-id')
    lower = raw_book_id.lower()
    if '..' in lower or '%2e%2e' in lower or '%2f' in lower or '%5c' in lower or '%00' in lower:
        raise ValueError('invalid-book-id')
    book_id = _validate_book_id(urllib.parse.unquote(raw_book_id))
    return book_id, is_meta


class DesktopBookStorage:
    def __init__(self, data_dir):
        root = Path(data_dir)
        self._sources_dir = root / 'sources'
        self._ocr_cache_dir = root / 'ocr-cache'
        self._ocr_preferences_path = root / 'ocr-preferences.json'
        self._sources_lock = threading.Lock()
        self._ocr_lock = threading.Lock()
        self._ocr_preferences_lock = threading.Lock()
        self._logger = logging.getLogger('uku.storage')

    def _source_paths(self, book_id):
        _validate_book_id(book_id)
        safe_id = _safe_storage_name(book_id)
        bin_path = _contained_path(self._sources_dir, f'{safe_id}.bin')
        meta_path = _contained_path(self._sources_dir, f'{safe_id}.meta.json')
        return bin_path, meta_path

    def save_book_source_stream(self, book_id, fmt, file_name, mime_type, rfile, content_length):
        bin_path, meta_path = self._source_paths(book_id)
        if fmt not in VALID_BOOK_FORMATS:
            raise ValueError('invalid-book-format')
        if not isinstance(content_length, int) or content_length < 0:
            raise ValueError('invalid-content-length')
        if content_length > MAX_BOOK_SOURCE_BYTES:
            raise ValueError('payload-too-large')

        clean_name = file_name.strip() if isinstance(file_name, str) else ''
        if not clean_name:
            clean_name = f'{book_id}.{fmt}'
        default_mime = 'application/epub+zip' if fmt == 'epub' else 'application/pdf'
        clean_mime = mime_type.split(';')[0].strip() if isinstance(mime_type, str) else ''
        if not clean_mime:
            clean_mime = default_mime

        self._sources_dir.mkdir(parents=True, exist_ok=True)
        bin_tmp = self._sources_dir / f'.{bin_path.name}.{os.getpid()}.{threading.get_ident()}.tmp'
        bytes_written = 0
        try:
            with bin_tmp.open('wb') as handle:
                remaining = content_length
                while remaining > 0:
                    chunk = rfile.read(min(BOOK_STORAGE_CHUNK, remaining))
                    if not chunk:
                        raise ValueError('truncated-body')
                    handle.write(chunk)
                    bytes_written += len(chunk)
                    remaining -= len(chunk)
                handle.flush()
                os.fsync(handle.fileno())
            if bytes_written != content_length:
                raise ValueError('truncated-body')

            meta = {
                'bookId': book_id,
                'format': fmt,
                'fileName': clean_name,
                'mimeType': clean_mime,
                'byteLength': bytes_written,
                'updatedAt': int(time.time() * 1000),
            }
            with self._sources_lock:
                os.replace(bin_tmp, bin_path)
                _atomic_write_json(meta_path, meta)
            return meta
        except Exception:
            try:
                bin_tmp.unlink(missing_ok=True)
            except OSError:
                pass
            raise

    def _read_meta_unlocked(self, bin_path, meta_path):
        if not bin_path.is_file() or not meta_path.is_file():
            return None
        try:
            with meta_path.open('r', encoding='utf-8') as handle:
                meta = json.load(handle)
        except (OSError, ValueError):
            return None
        if not isinstance(meta, dict) or meta.get('format') not in VALID_BOOK_FORMATS:
            return None
        try:
            bin_size = bin_path.stat().st_size
        except OSError:
            return None
        return meta, bin_size

    def get_book_source_meta(self, book_id):
        bin_path, meta_path = self._source_paths(book_id)
        with self._sources_lock:
            result = self._read_meta_unlocked(bin_path, meta_path)
            if result is None:
                return None
            return result[0]

    def send_book_source(self, book_id, send_headers, wfile, include_body=True):
        bin_path, meta_path = self._source_paths(book_id)
        with self._sources_lock:
            result = self._read_meta_unlocked(bin_path, meta_path)
            if result is None:
                return False
            meta, bin_size = result
            send_headers(meta, bin_size)
            if not include_body:
                return True
            try:
                with bin_path.open('rb') as handle:
                    while True:
                        chunk = handle.read(BOOK_STORAGE_CHUNK)
                        if not chunk:
                            break
                        wfile.write(chunk)
            except (BrokenPipeError, ConnectionResetError):
                pass
            return True

    def delete_book_source(self, book_id):
        bin_path, meta_path = self._source_paths(book_id)
        with self._sources_lock:
            try:
                meta_path.unlink(missing_ok=True)
            except OSError:
                pass
            try:
                bin_path.unlink(missing_ok=True)
            except OSError:
                pass

    def _ocr_book_dir(self, book_id):
        _validate_book_id(book_id)
        safe_book = _safe_storage_name(book_id)
        return _contained_path(self._ocr_cache_dir, safe_book)

    def _ocr_page_path(self, book_id, page_key):
        _validate_page_key(page_key)
        book_dir = self._ocr_book_dir(book_id)
        safe_page = _safe_storage_name(page_key)
        return _contained_path(book_dir, f'{safe_page}.json')

    def save_ocr_pages(self, book_id, entries):
        if not isinstance(entries, list):
            raise ValueError('invalid-ocr-entries')
        validated = []
        for entry in entries:
            if not isinstance(entry, dict):
                raise ValueError('invalid-ocr-entry')
            page_key = _validate_page_key(entry.get('pageKey'))
            page_result = entry.get('pageResult')
            if not _is_valid_ocr_page_result(page_result):
                raise ValueError('invalid-ocr-page-result')
            path = self._ocr_page_path(book_id, page_key)
            validated.append((page_key, page_result, path))
        if not validated:
            return 0
        now_ms = int(time.time() * 1000)
        with self._ocr_lock:
            for page_key, page_result, path in validated:
                record = {
                    'bookId': book_id,
                    'pageKey': page_key,
                    'pageResult': page_result,
                    'updatedAt': now_ms,
                }
                _atomic_write_json(path, record)
        return len(validated)

    def load_ocr_page(self, book_id, page_key):
        path = self._ocr_page_path(book_id, page_key)
        with self._ocr_lock:
            if not path.is_file():
                return None
            try:
                with path.open('r', encoding='utf-8') as handle:
                    record = json.load(handle)
            except (OSError, ValueError):
                return None
            if not isinstance(record, dict) or record.get('pageKey') != page_key:
                return None
            if not _is_valid_ocr_page_result(record.get('pageResult')):
                return None
            return record

    def load_ocr_pages(self, book_id):
        book_dir = self._ocr_book_dir(book_id)
        pages = {}
        with self._ocr_lock:
            if not book_dir.is_dir():
                return pages
            for path in sorted(book_dir.glob('*.json')):
                if path.name.startswith('.'):
                    continue
                try:
                    with path.open('r', encoding='utf-8') as handle:
                        record = json.load(handle)
                    if not isinstance(record, dict):
                        raise ValueError('not-dict')
                    page_key = _validate_page_key(record.get('pageKey'))
                    page_result = record.get('pageResult')
                    if not _is_valid_ocr_page_result(page_result):
                        raise ValueError('invalid-page-result')
                    pages[page_key] = page_result
                except (OSError, ValueError) as error:
                    self._logger.warning('Skipping corrupt OCR cache file %s: %s', path, error)
            return pages

    def delete_ocr_cache(self, book_id):
        book_dir = self._ocr_book_dir(book_id)
        with self._ocr_lock:
            if book_dir.is_dir():
                shutil.rmtree(book_dir, ignore_errors=True)

    def load_ocr_precision(self):
        with self._ocr_preferences_lock:
            if not self._ocr_preferences_path.is_file():
                return {'preciseGlyphAlignment': False}
            try:
                with self._ocr_preferences_path.open('r', encoding='utf-8') as handle:
                    data = json.load(handle)
            except (OSError, ValueError):
                return {'preciseGlyphAlignment': False}
            if isinstance(data, dict) and isinstance(data.get('preciseGlyphAlignment'), bool):
                return {'preciseGlyphAlignment': data['preciseGlyphAlignment']}
            return {'preciseGlyphAlignment': False}

    def save_ocr_precision(self, enabled):
        if not isinstance(enabled, bool):
            raise ValueError('invalid-precision-setting')
        payload = {'preciseGlyphAlignment': enabled}
        with self._ocr_preferences_lock:
            _atomic_write_json(self._ocr_preferences_path, payload)
        return payload


def precision_platform_info():
    if sys.platform.startswith('linux'):
        system_name = 'linux'
    elif sys.platform == 'darwin':
        system_name = 'darwin'
    elif sys.platform == 'win32':
        system_name = 'win32'
    else:
        system_name = sys.platform
    machine = platform.machine().lower()
    if machine in ('amd64', 'x86_64', 'x64'):
        arch_name = 'x86_64'
    elif machine in ('arm64', 'aarch64'):
        arch_name = 'arm64'
    else:
        arch_name = machine or 'unknown'
    platform_key = f'{system_name}-{arch_name}'
    verified = platform_key in VERIFIED_PRECISION_PLATFORMS
    experimental = os.environ.get('UKU_ENABLE_EXPERIMENTAL_PRECISION', '').strip() == '1'
    return platform_key, verified, (verified or experimental)


class PrecisionModelManager:
    """On-demand desktop download, Range resume, SHA-256 verification, and serving of findtextCenterNet."""

    def __init__(
        self,
        data_dir,
        url=None,
        expected_sha256=PRECISION_MODEL_SHA256,
        expected_size=PRECISION_MODEL_SIZE,
    ):
        self._directory = Path(data_dir) / 'models' / PRECISION_MODEL_ID
        self._weights_path = self._directory / 'weights.onnx'
        self._partial_path = self._directory / 'weights.onnx.part'
        self._verified_path = self._directory / 'verified.json'
        self._license_path = self._directory / 'LICENSE.txt'
        self._url = url or os.environ.get('UKU_PRECISION_MODEL_URL', '').strip() or PRECISION_MODEL_URL
        self._expected_sha256 = expected_sha256
        self._expected_size = int(expected_size)
        self._lock = threading.Lock()
        self._cancel = threading.Event()
        self._thread = None
        self._phase = None  # Active background phase ('downloading' | 'verifying' | 'error') or None
        self._downloaded_bytes = 0
        self._error = None
        self._logger = logging.getLogger('uku.precision_model')

    def _is_verified_on_disk(self):
        if not self._weights_path.is_file():
            return False
        try:
            if self._weights_path.stat().st_size != self._expected_size:
                return False
            if self._verified_path.is_file():
                meta = json.loads(self._verified_path.read_text(encoding='utf-8'))
                if (
                    isinstance(meta, dict)
                    and meta.get('sha256') == self._expected_sha256
                    and meta.get('size') == self._expected_size
                ):
                    return True
            if file_sha256(self._weights_path) == self._expected_sha256:
                _atomic_write_json(
                    self._verified_path,
                    {
                        'id': PRECISION_MODEL_ID,
                        'revision': PRECISION_MODEL_REVISION,
                        'filename': PRECISION_MODEL_FILENAME,
                        'sha256': self._expected_sha256,
                        'size': self._expected_size,
                    },
                )
                return True
        except (OSError, ValueError):
            return False
        return False

    def _partial_size(self):
        try:
            if self._partial_path.is_file():
                size = self._partial_path.stat().st_size
                if 0 <= size < self._expected_size:
                    return size
        except OSError:
            pass
        return 0

    def status(self):
        platform_key, verified_platform, download_allowed = precision_platform_info()
        with self._lock:
            active_phase = self._phase
            active_bytes = self._downloaded_bytes
            active_error = self._error
        if active_phase in ('downloading', 'verifying'):
            total = self._expected_size
            progress = min(1.0, active_bytes / total) if total > 0 else 0.0
            return {
                'supported': True,
                'platformKey': platform_key,
                'verifiedPlatform': verified_platform,
                'downloadAllowed': download_allowed,
                'phase': active_phase,
                'downloadedBytes': active_bytes,
                'totalBytes': total,
                'progress': progress,
            }
        if self._is_verified_on_disk():
            return {
                'supported': True,
                'platformKey': platform_key,
                'verifiedPlatform': verified_platform,
                'downloadAllowed': download_allowed,
                'phase': 'ready',
                'downloadedBytes': self._expected_size,
                'totalBytes': self._expected_size,
                'progress': 1.0,
            }
        if active_phase == 'error':
            partial = self._partial_size()
            progress = min(0.99, partial / self._expected_size) if self._expected_size > 0 else 0.0
            payload = {
                'supported': True,
                'platformKey': platform_key,
                'verifiedPlatform': verified_platform,
                'downloadAllowed': download_allowed,
                'phase': 'error',
                'downloadedBytes': partial,
                'totalBytes': self._expected_size,
                'progress': progress,
            }
            if active_error:
                payload['error'] = active_error
            return payload
        partial = self._partial_size()
        phase = 'idle' if download_allowed else 'unverified'
        progress = min(0.99, partial / self._expected_size) if (download_allowed and self._expected_size > 0) else 0.0
        return {
            'supported': True,
            'platformKey': platform_key,
            'verifiedPlatform': verified_platform,
            'downloadAllowed': download_allowed,
            'phase': phase,
            'downloadedBytes': partial if download_allowed else 0,
            'totalBytes': self._expected_size,
            'progress': progress,
        }

    def start_download(self):
        if self._is_verified_on_disk():
            return 200, self.status()
        _, _, download_allowed = precision_platform_info()
        if not download_allowed:
            return 403, {'ok': False, 'error': 'unverified-platform'}
        with self._lock:
            if self._phase in ('downloading', 'verifying'):
                return 200, self.status()
        running = self._thread
        if running is not None and running.is_alive() and running is not threading.current_thread():
            running.join(3.0)
            if running.is_alive():
                return 409, {'ok': False, 'error': 'busy'}
        with self._lock:
            if self._phase in ('downloading', 'verifying'):
                return 200, self.status()
            self._cancel.clear()
            self._error = None
            self._downloaded_bytes = self._partial_size()
            self._phase = 'downloading'
        try:
            self._directory.mkdir(parents=True, exist_ok=True)
        except OSError as error:
            with self._lock:
                self._phase = 'error'
                self._error = str(error)
            return 500, {'ok': False, 'error': 'storage-error'}
        self._thread = threading.Thread(target=self._run_download, name='precision-model-download', daemon=True)
        self._thread.start()
        return 200, self.status()

    def cancel_download(self):
        self._cancel.set()
        running = self._thread
        if running is not None and running.is_alive() and running is not threading.current_thread():
            running.join(3.0)
        with self._lock:
            if self._phase in ('downloading', 'error'):
                self._phase = None
                self._error = None
        return self.status()

    def delete_model(self):
        self._cancel.set()
        running = self._thread
        if running is not None and running.is_alive() and running is not threading.current_thread():
            running.join(3.0)
        with self._lock:
            self._phase = None
            self._downloaded_bytes = 0
            self._error = None
        for path in (self._weights_path, self._partial_path, self._verified_path, self._license_path):
            try:
                path.unlink(missing_ok=True)
            except OSError:
                pass
        return self.status()

    def send_weights(self, send_headers, wfile, include_body=True):
        if not self._is_verified_on_disk():
            return False
        try:
            size = self._weights_path.stat().st_size
            send_headers(size)
            if not include_body:
                return True
            with self._weights_path.open('rb') as handle:
                while True:
                    chunk = handle.read(DOWNLOAD_CHUNK)
                    if not chunk:
                        break
                    wfile.write(chunk)
            return True
        except (BrokenPipeError, ConnectionResetError):
            return True
        except OSError:
            return False

    def _download_attempt(self, resume_from):
        headers = {'User-Agent': f'UkuFurigana/{APP_VERSION}'}
        if resume_from > 0:
            headers['Range'] = f'bytes={resume_from}-'
        request = urllib.request.Request(self._url, headers=headers)
        with urllib.request.urlopen(request, timeout=CONNECT_TIMEOUT) as response:
            _set_read_timeout(response, READ_TIMEOUT)
            status_code = getattr(response, 'status', 200)
            if resume_from > 0 and status_code == 206:
                mode = 'ab'
                written = resume_from
            else:
                mode = 'wb'
                written = 0
            with self._lock:
                self._downloaded_bytes = written
            with self._partial_path.open(mode) as handle:
                while True:
                    if self._cancel.is_set():
                        raise UpdateCancelled()
                    chunk = response.read(DOWNLOAD_CHUNK)
                    if not chunk:
                        break
                    handle.write(chunk)
                    written += len(chunk)
                    with self._lock:
                        self._downloaded_bytes = written

    def _run_download(self):
        try:
            resume_from = self._partial_size()
            try:
                self._download_attempt(resume_from)
            except urllib.error.HTTPError as error:
                if error.code == 416 and resume_from > 0:
                    try:
                        self._partial_path.unlink(missing_ok=True)
                    except OSError:
                        pass
                    self._download_attempt(0)
                else:
                    raise
            if self._cancel.is_set():
                raise UpdateCancelled()
            with self._lock:
                self._phase = 'verifying'
            if not self._partial_path.is_file() or self._partial_path.stat().st_size != self._expected_size:
                raise ValueError('size-mismatch')
            digest = file_sha256(self._partial_path)
            if digest != self._expected_sha256:
                raise ValueError('checksum-mismatch')
            self._license_path.write_text(PRECISION_MODEL_LICENSE_TEXT, encoding='utf-8')
            _atomic_write_json(
                self._verified_path,
                {
                    'id': PRECISION_MODEL_ID,
                    'revision': PRECISION_MODEL_REVISION,
                    'filename': PRECISION_MODEL_FILENAME,
                    'sha256': self._expected_sha256,
                    'size': self._expected_size,
                },
            )
            os.replace(self._partial_path, self._weights_path)
            with self._lock:
                self._phase = None
                self._downloaded_bytes = self._expected_size
                self._error = None
            self._logger.info('Precision model verified and ready at %s', self._weights_path)
        except UpdateCancelled:
            with self._lock:
                self._phase = None
                self._error = None
        except Exception as error:
            if isinstance(error, ValueError):
                try:
                    self._partial_path.unlink(missing_ok=True)
                except OSError:
                    pass
            self._logger.warning('Precision model download failed: %s', error)
            with self._lock:
                self._phase = 'error'
                self._error = str(error)


def start_http_server(web_dir, port, ready_event, pixiv_session=None, data_dir=None, precision_manager=None):
    """Start HTTP server and signal when ready."""
    book_storage = DesktopBookStorage(data_dir) if data_dir is not None else None
    if precision_manager is not None:
        precision_mgr = precision_manager
    elif data_dir is not None:
        precision_mgr = PrecisionModelManager(data_dir)
    else:
        precision_mgr = None

    class QuietHandler(SimpleHTTPRequestHandler):
        # The Windows registry can map .js/.mjs to text/plain, and module workers (pdf.js) refuse
        # anything but a JavaScript type; the dictionary shards must arrive as plain bytes.
        extensions_map = {
            **SimpleHTTPRequestHandler.extensions_map,
            '.js': 'text/javascript',
            '.mjs': 'text/javascript',
            '.json': 'application/json',
            '.gz': 'application/octet-stream',
            '.wasm': 'application/wasm',
            '.onnx': 'application/octet-stream',
        }

        def __init__(self, *args, **kwargs):
            super().__init__(*args, directory=web_dir, **kwargs)

        def end_headers(self):
            # Unlock SharedArrayBuffer and multi-threaded WASM SIMD for NDLOCR-Lite.
            self.send_header('Cross-Origin-Opener-Policy', 'same-origin')
            self.send_header('Cross-Origin-Embedder-Policy', 'credentialless')
            self.send_header('Cross-Origin-Resource-Policy', 'same-origin')
            super().end_headers()

        def log_message(self, format, *args):
            pass  # Suppress HTTP request logs

        def _send_json(self, status, payload):
            body = json.dumps(payload, ensure_ascii=False).encode('utf-8')
            self.send_response(status)
            self.send_header('Content-Type', 'application/json; charset=utf-8')
            self.send_header('Cache-Control', 'no-store')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _send_book_source_headers(self, meta, bin_size):
            fmt = meta.get('format', 'pdf')
            default_mime = 'application/epub+zip' if fmt == 'epub' else 'application/pdf'
            mime_type = str(meta.get('mimeType') or default_mime)
            file_name = str(meta.get('fileName') or f"{meta.get('bookId', 'book')}.{fmt}")
            self.send_response(200)
            self.send_header('Content-Type', mime_type)
            self.send_header('Content-Length', str(bin_size))
            self.send_header('Cache-Control', 'no-store')
            self.send_header('X-Book-Format', fmt)
            self.send_header('X-File-Name', urllib.parse.quote(file_name, safe=''))
            self.send_header('X-Book-Byte-Length', str(meta.get('byteLength', bin_size)))
            self.send_header('X-Book-Updated-At', str(meta.get('updatedAt', 0)))
            self.end_headers()

        def _handle_book_source_get(self, include_body):
            parsed = urllib.parse.urlsplit(self.path)
            if not parsed.path.startswith('/api/book-source/'):
                return False
            try:
                extracted = _extract_api_book_id(parsed.path, '/api/book-source/', allow_meta_suffix=True)
            except ValueError as error:
                self._send_json(400, {'ok': False, 'error': str(error)})
                return True
            if extracted is None:
                return False
            if book_storage is None:
                self._send_json(503, {'ok': False, 'error': 'storage-unconfigured'})
                return True
            book_id, is_meta = extracted
            if is_meta:
                meta = book_storage.get_book_source_meta(book_id)
                if meta is None:
                    self._send_json(404, {'ok': False, 'error': 'not-found'})
                    return True
                if include_body:
                    self._send_json(200, meta)
                else:
                    body = json.dumps(meta, ensure_ascii=False).encode('utf-8')
                    self.send_response(200)
                    self.send_header('Content-Type', 'application/json; charset=utf-8')
                    self.send_header('Cache-Control', 'no-store')
                    self.send_header('Content-Length', str(len(body)))
                    self.end_headers()
                return True
            found = book_storage.send_book_source(
                book_id,
                self._send_book_source_headers,
                self.wfile,
                include_body=include_body,
            )
            if not found:
                self._send_json(404, {'ok': False, 'error': 'not-found'})
            return True

        def _send_precision_weights_headers(self, size):
            self.send_response(200)
            self.send_header('Content-Type', 'application/octet-stream')
            self.send_header('Content-Length', str(size))
            self.send_header('Cache-Control', 'no-store')
            self.end_headers()

        def do_HEAD(self):
            parsed = urllib.parse.urlsplit(self.path)
            if parsed.path.startswith('/api/book-source/'):
                self._handle_book_source_get(include_body=False)
                return
            if parsed.path == '/api/ocr-precision-model/weights.onnx':
                if precision_mgr is None:
                    self._send_json(503, {'ok': False, 'error': 'storage-unconfigured'})
                    return
                if not precision_mgr.send_weights(self._send_precision_weights_headers, self.wfile, include_body=False):
                    self._send_json(404, {'ok': False, 'error': 'not-found'})
                return
            super().do_HEAD()

        def do_GET(self):
            parsed = urllib.parse.urlsplit(self.path)
            if parsed.path == '/api/native-ocr/status':
                available = is_apple_vision_available()
                self._send_json(200, {'available': available, 'engine': 'apple-vision' if available else None})
                return
            if parsed.path == '/api/ocr-preferences':
                if book_storage is None:
                    self._send_json(503, {'ok': False, 'error': 'storage-unconfigured'})
                    return
                self._send_json(200, book_storage.load_ocr_precision())
                return
            if parsed.path == '/api/ocr-precision-model/status':
                if precision_mgr is None:
                    self._send_json(503, {'ok': False, 'error': 'storage-unconfigured'})
                    return
                self._send_json(200, precision_mgr.status())
                return
            if parsed.path == '/api/ocr-precision-model/weights.onnx':
                if precision_mgr is None:
                    self._send_json(503, {'ok': False, 'error': 'storage-unconfigured'})
                    return
                if not precision_mgr.send_weights(self._send_precision_weights_headers, self.wfile, include_body=True):
                    self._send_json(404, {'ok': False, 'error': 'not-found'})
                return
            if parsed.path == '/api/pixiv-ajax' and pixiv_session is not None:
                status, result = pixiv_session.novel(urllib.parse.parse_qs(parsed.query).get('id', [''])[0])
                self._send_json(status, result)
                return
            if parsed.path.startswith('/api/book-source/'):
                self._handle_book_source_get(include_body=True)
                return
            if parsed.path.startswith('/api/ocr-cache/'):
                try:
                    extracted = _extract_api_book_id(parsed.path, '/api/ocr-cache/', allow_meta_suffix=False)
                except ValueError as error:
                    self._send_json(400, {'ok': False, 'error': str(error)})
                    return
                if book_storage is None:
                    self._send_json(503, {'ok': False, 'error': 'storage-unconfigured'})
                    return
                book_id, _ = extracted
                query = urllib.parse.parse_qs(parsed.query, keep_blank_values=True)
                if 'pageKey' in query:
                    page_key = query['pageKey'][0]
                    try:
                        _validate_page_key(page_key)
                    except ValueError as error:
                        self._send_json(400, {'ok': False, 'error': str(error)})
                        return
                    record = book_storage.load_ocr_page(book_id, page_key)
                    if record is None:
                        self._send_json(404, {'ok': False, 'error': 'not-found'})
                        return
                    self._send_json(200, record)
                    return
                pages = book_storage.load_ocr_pages(book_id)
                self._send_json(200, {'pages': pages})
                return
            super().do_GET()

        def do_PUT(self):
            parsed = urllib.parse.urlsplit(self.path)
            if parsed.path.startswith('/api/book-source/'):
                try:
                    extracted = _extract_api_book_id(parsed.path, '/api/book-source/', allow_meta_suffix=False)
                except ValueError as error:
                    self._send_json(400, {'ok': False, 'error': str(error)})
                    return
                if book_storage is None:
                    self._send_json(503, {'ok': False, 'error': 'storage-unconfigured'})
                    return
                book_id, _ = extracted
                raw_length = self.headers.get('Content-Length')
                if raw_length is None:
                    self._send_json(400, {'ok': False, 'error': 'invalid-content-length'})
                    return
                try:
                    content_length = int(raw_length)
                except ValueError:
                    self._send_json(400, {'ok': False, 'error': 'invalid-content-length'})
                    return
                if content_length < 0:
                    self._send_json(400, {'ok': False, 'error': 'invalid-content-length'})
                    return
                if content_length > MAX_BOOK_SOURCE_BYTES:
                    self._send_json(413, {'ok': False, 'error': 'payload-too-large'})
                    return
                fmt = (self.headers.get('X-Book-Format') or '').strip().lower()
                if fmt not in VALID_BOOK_FORMATS:
                    self._send_json(400, {'ok': False, 'error': 'invalid-book-format'})
                    return
                raw_name = self.headers.get('X-File-Name') or ''
                file_name = urllib.parse.unquote(raw_name) if raw_name else ''
                mime_type = self.headers.get('Content-Type') or ''
                try:
                    meta = book_storage.save_book_source_stream(
                        book_id, fmt, file_name, mime_type, self.rfile, content_length,
                    )
                except ValueError as error:
                    code = 413 if str(error) == 'payload-too-large' else 400
                    self._send_json(code, {'ok': False, 'error': str(error)})
                    return
                self._send_json(200, meta)
                return

            if parsed.path.startswith('/api/ocr-cache/'):
                try:
                    extracted = _extract_api_book_id(parsed.path, '/api/ocr-cache/', allow_meta_suffix=False)
                except ValueError as error:
                    self._send_json(400, {'ok': False, 'error': str(error)})
                    return
                if book_storage is None:
                    self._send_json(503, {'ok': False, 'error': 'storage-unconfigured'})
                    return
                book_id, _ = extracted
                raw_length = self.headers.get('Content-Length')
                if raw_length is None:
                    self._send_json(400, {'ok': False, 'error': 'invalid-content-length'})
                    return
                try:
                    content_length = int(raw_length)
                except ValueError:
                    self._send_json(400, {'ok': False, 'error': 'invalid-content-length'})
                    return
                if content_length <= 0 or content_length > MAX_OCR_CACHE_BODY_BYTES:
                    status = 413 if content_length > MAX_OCR_CACHE_BODY_BYTES else 400
                    self._send_json(status, {'ok': False, 'error': 'invalid-content-length'})
                    return
                raw_body = self.rfile.read(content_length)
                try:
                    payload = json.loads(raw_body.decode('utf-8'))
                except (UnicodeDecodeError, ValueError):
                    self._send_json(400, {'ok': False, 'error': 'invalid-json'})
                    return
                if not isinstance(payload, dict):
                    self._send_json(400, {'ok': False, 'error': 'invalid-payload'})
                    return
                if 'entries' in payload:
                    entries = payload['entries']
                elif 'pageKey' in payload and 'pageResult' in payload:
                    entries = [{'pageKey': payload['pageKey'], 'pageResult': payload['pageResult']}]
                else:
                    self._send_json(400, {'ok': False, 'error': 'invalid-payload'})
                    return
                try:
                    saved = book_storage.save_ocr_pages(book_id, entries)
                except ValueError as error:
                    self._send_json(400, {'ok': False, 'error': str(error)})
                    return
                self._send_json(200, {'ok': True, 'saved': saved})
                return

            if parsed.path == '/api/ocr-preferences':
                if book_storage is None:
                    self._send_json(503, {'ok': False, 'error': 'storage-unconfigured'})
                    return
                raw_length = self.headers.get('Content-Length')
                if raw_length is None:
                    self._send_json(400, {'ok': False, 'error': 'invalid-content-length'})
                    return
                try:
                    content_length = int(raw_length)
                except ValueError:
                    self._send_json(400, {'ok': False, 'error': 'invalid-content-length'})
                    return
                if content_length <= 0 or content_length > MAX_PREFERENCES_BODY_BYTES:
                    status = 413 if content_length > MAX_PREFERENCES_BODY_BYTES else 400
                    self._send_json(status, {'ok': False, 'error': 'invalid-content-length'})
                    return
                raw_body = self.rfile.read(content_length)
                try:
                    payload = json.loads(raw_body.decode('utf-8'))
                except (UnicodeDecodeError, ValueError):
                    self._send_json(400, {'ok': False, 'error': 'invalid-json'})
                    return
                if not isinstance(payload, dict) or not isinstance(payload.get('preciseGlyphAlignment'), bool):
                    self._send_json(400, {'ok': False, 'error': 'invalid-payload'})
                    return
                saved = book_storage.save_ocr_precision(payload['preciseGlyphAlignment'])
                self._send_json(200, saved)
                return

            self._send_json(404, {'ok': False, 'error': 'not-found'})

        def do_DELETE(self):
            parsed = urllib.parse.urlsplit(self.path)
            if parsed.path.startswith('/api/book-source/'):
                try:
                    extracted = _extract_api_book_id(parsed.path, '/api/book-source/', allow_meta_suffix=False)
                except ValueError as error:
                    self._send_json(400, {'ok': False, 'error': str(error)})
                    return
                if book_storage is None:
                    self._send_json(503, {'ok': False, 'error': 'storage-unconfigured'})
                    return
                book_id, _ = extracted
                book_storage.delete_book_source(book_id)
                self._send_json(200, {'ok': True})
                return
            if parsed.path.startswith('/api/ocr-cache/'):
                try:
                    extracted = _extract_api_book_id(parsed.path, '/api/ocr-cache/', allow_meta_suffix=False)
                except ValueError as error:
                    self._send_json(400, {'ok': False, 'error': str(error)})
                    return
                if book_storage is None:
                    self._send_json(503, {'ok': False, 'error': 'storage-unconfigured'})
                    return
                book_id, _ = extracted
                book_storage.delete_ocr_cache(book_id)
                self._send_json(200, {'ok': True})
                return
            if parsed.path == '/api/ocr-precision-model':
                if precision_mgr is None:
                    self._send_json(503, {'ok': False, 'error': 'storage-unconfigured'})
                    return
                self._send_json(200, precision_mgr.delete_model())
                return
            self._send_json(404, {'ok': False, 'error': 'not-found'})

        def do_POST(self):
            from urllib.parse import urlsplit
            parsed = urlsplit(self.path)
            if parsed.path == '/api/ocr-precision-model/download':
                if precision_mgr is None:
                    self._send_json(503, {'ok': False, 'error': 'storage-unconfigured'})
                    return
                status_code, payload = precision_mgr.start_download()
                self._send_json(status_code, payload)
                return
            if parsed.path == '/api/ocr-precision-model/cancel':
                if precision_mgr is None:
                    self._send_json(503, {'ok': False, 'error': 'storage-unconfigured'})
                    return
                self._send_json(200, precision_mgr.cancel_download())
                return
            if parsed.path != '/api/native-ocr':
                self._send_json(404, {'ok': False, 'error': 'not-found'})
                return
            try:
                content_length = int(self.headers.get('Content-Length') or '0')
            except ValueError:
                self._send_json(400, {'ok': False, 'error': 'invalid-content-length'})
                return
            if content_length <= 0 or content_length > MAX_OCR_IMAGE_BYTES:
                status = 413 if content_length > MAX_OCR_IMAGE_BYTES else 400
                self._send_json(status, {'ok': False, 'error': 'invalid-content-length'})
                return
            body = self.rfile.read(content_length)
            ok, err = validate_ocr_request(self.headers.get('Content-Type', ''), body)
            if not ok:
                status = 413 if err == 'payload-too-large' else 415 if err == 'unsupported-content-type' else 400
                self._send_json(status, {'ok': False, 'error': err})
                return
            status, payload = recognize_image_bytes(body)
            self._send_json(status, payload)

    # A slow authenticated Pixiv request must not block dictionary/worker assets.
    server = ThreadingHTTPServer(('127.0.0.1', port), QuietHandler)
    ready_event.set()  # Signal that server is bound and listening
    server.serve_forever()


def wait_for_server(port, timeout=10):
    """Block until the HTTP server responds on the given port."""
    url = f"http://127.0.0.1:{port}/"
    start = time.time()
    while time.time() - start < timeout:
        try:
            resp = urllib.request.urlopen(url, timeout=2)
            if resp.status == 200:
                return True
        except Exception:
            pass
        time.sleep(0.2)
    return False


import base64

# Library data versions the frontend reads (app/utils/libraryDatabase.ts); it migrates 1 and writes 2.
LIBRARY_VERSIONS = (1, 2)


def default_data_dir(base=None):
    if base:
        base = Path(base)
    elif sys.platform == 'darwin':
        base = Path.home() / 'Library' / 'Application Support'
    elif sys.platform.startswith('linux'):
        xdg_data = Path(os.environ.get('XDG_DATA_HOME', ''))
        base = xdg_data if xdg_data.is_absolute() else Path.home() / '.local' / 'share'
    else:
        base = Path(os.environ.get('LOCALAPPDATA') or Path.home() / '.local' / 'share')
    root = base / 'UkuFurigana'
    # Carry over data saved before the app was renamed from Furigana Dubbing Studio.
    legacy = base / 'FuriganaDubbingStudio'
    if not root.exists() and legacy.is_dir():
        try:
            legacy.rename(root)
        except OSError:
            return legacy
    return root


def _is_https_url(value):
    if not isinstance(value, str) or any(ch.isspace() for ch in value):
        return False
    if value.startswith('https://') and len(value) > len('https://'):
        return True
    # Test setup only: UKU_UPDATE_TEST_HOST=<host:port> lets the VM fetch from the host's fake release server.
    test_host = os.environ.get('UKU_UPDATE_TEST_HOST', '').strip()
    return bool(test_host) and value.startswith(f'http://{test_host}/')


def validate_update_args(args):
    """Normalise the JS download request or raise ValueError with a short error code."""
    if isinstance(args, str):
        # pywebview normally hands over an object, but accept a JSON string too.
        try:
            args = json.loads(args)
        except ValueError:
            raise ValueError('invalid-args') from None
    if not isinstance(args, dict):
        raise ValueError('invalid-args')
    version = args.get('version')
    if not isinstance(version, str) or not UPDATE_VERSION_RE.match(version):
        raise ValueError('invalid-version')
    url = args.get('url')
    if not _is_https_url(url):
        raise ValueError('invalid-url')
    mirror = args.get('mirrorUrl')
    if mirror in (None, ''):
        mirror = None
    elif not _is_https_url(mirror):
        raise ValueError('invalid-mirror-url')
    sha256 = args.get('sha256')
    if not isinstance(sha256, str) or not SHA256_RE.match(sha256):
        raise ValueError('invalid-sha256')
    size = args.get('size')
    # JS numbers arrive as int or float depending on how they were produced.
    if isinstance(size, float) and size.is_integer():
        size = int(size)
    if isinstance(size, bool) or not isinstance(size, int) or size <= 0:
        raise ValueError('invalid-size')
    return {'version': version, 'url': url, 'mirrorUrl': mirror, 'sha256': sha256, 'size': size}


class UpdateCancelled(Exception):
    pass


def http_download(url, destination, on_progress, is_cancelled):
    """Stream `url` into `destination`, reporting byte counts; raise on failure."""
    request = urllib.request.Request(url, headers={'User-Agent': f'UkuFurigana/{APP_VERSION}'})
    # The connect timeout doubles as the socket timeout, so raise it afterwards and
    # give reads 15 s: a mirror that stops sending is abandoned instead of hanging.
    with urllib.request.urlopen(request, timeout=CONNECT_TIMEOUT) as response:
        _set_read_timeout(response, READ_TIMEOUT)
        with open(destination, 'wb') as handle:
            while True:
                if is_cancelled():
                    raise UpdateCancelled()
                chunk = response.read(DOWNLOAD_CHUNK)
                if not chunk:
                    break
                handle.write(chunk)
                on_progress(len(chunk))


def _set_read_timeout(response, seconds):
    try:
        stream = getattr(response, 'fp', None)
        socket_holder = getattr(stream, '_sock', None)
        if socket_holder is None:
            socket_holder = getattr(getattr(stream, 'raw', None), '_sock', None)
        if socket_holder is not None:
            socket_holder.settimeout(seconds)
    except Exception:
        pass


def file_sha256(path):
    digest = hashlib.sha256()
    with open(path, 'rb') as handle:
        for chunk in iter(lambda: handle.read(DOWNLOAD_CHUNK), b''):
            digest.update(chunk)
    return digest.hexdigest()


def has_mz_header(path):
    with open(path, 'rb') as handle:
        return handle.read(2) == b'MZ'


def _bat_quote(path):
    return '"' + str(path).replace('%', '%%') + '"'


def relaunch_environment(environ=None):
    """Environment for the helper that restarts this onefile exe.

    A PyInstaller onefile app passes its extraction directory to the process it spawns through
    _MEIPASS2 / _PYI_* variables. A new instance that inherits them looks for DLLs in the old
    directory, which is gone by then ("Unable to load DLL 'WebView2Loader.dll'"), so strip them
    and ask the bootloader to start from a clean slate.
    """
    env = dict(os.environ if environ is None else environ)
    for key in [k for k in env if k == '_MEIPASS2' or k.startswith('_PYI_')]:
        del env[key]
    env['PYINSTALLER_RESET_ENVIRONMENT'] = '1'
    return env


def build_apply_script(pid, current_exe, new_exe):
    """Batch helper that swaps the exe once this process has exited.

    Only paths derived from sys.executable and the updates directory are
    interpolated; nothing here comes from the web page.

    The wait loop must not use a pipe (`tasklist | find`): the helper runs detached from a windowed
    app with no console, and a pipeline there aborts the whole script before it reaches the swap.
    """
    target = _bat_quote(current_exe)
    backup = _bat_quote(f'{current_exe}.old')
    package = _bat_quote(new_exe)
    pid_file = _bat_quote(ntpath.join(ntpath.dirname(str(new_exe)), 'apply_update.pid'))
    return '\r\n'.join([
        '@echo off',
        'setlocal',
        'set "TRIES=0"',
        ':wait',
        f'tasklist /NH /FI "PID eq {int(pid)}" > {pid_file} 2>nul',
        f'findstr /C:" {int(pid)} " {pid_file} >nul',
        'if errorlevel 1 goto swap',
        'set /a TRIES+=1',
        f'if %TRIES% GEQ {APPLY_WAIT_SECONDS} goto swap',
        # `timeout` fails without a console, so the detached helper sleeps with ping.
        'ping -n 2 127.0.0.1 >nul',
        'goto wait',
        ':swap',
        # Give the old WebView2 browser process time to exit: the new instance shares its user data
        # folder, and starting during that shutdown made the first page load fail.
        'ping -n 5 127.0.0.1 >nul',
        f'del /f /q {pid_file} >nul 2>&1',
        f'del /f /q {backup} >nul 2>&1',
        f'move /y {target} {backup} >nul 2>&1',
        'if errorlevel 1 goto relaunch_old',
        f'copy /y {package} {target} >nul 2>&1',
        'if errorlevel 1 goto rollback',
        f'start "" {target}',
        # The renamed old exe may still be loaded for a moment, so clean up after a short wait.
        'ping -n 5 127.0.0.1 >nul',
        f'del /f /q {package} >nul 2>&1',
        f'del /f /q {backup} >nul 2>&1',
        'del /f /q "%~f0" >nul 2>&1',
        'exit /b 0',
        ':rollback',
        f'move /y {backup} {target} >nul 2>&1',
        ':relaunch_old',
        f'if exist {target} start "" {target}',
        'del /f /q "%~f0" >nul 2>&1',
        'exit /b 1',
        '',
    ])


class UpdateDownloader:
    """One background download at a time, with hash and header verification."""

    def __init__(self, directory, fetch=None):
        self._directory = Path(directory)
        self._fetch = fetch or http_download
        self._lock = threading.Lock()
        self._state = {'phase': 'idle', 'progress': 0.0}
        self._thread = None
        self._cancel = threading.Event()
        self._logger = logging.getLogger('uku.update')

    def state(self):
        with self._lock:
            return dict(self._state)

    def package_path(self):
        with self._lock:
            version = self._state.get('version')
            ready = self._state.get('phase') == 'ready'
        if not ready or not version:
            return None
        return self._directory / UPDATE_FILENAME.format(version=version)

    def join(self, timeout=None):
        thread = self._thread
        if thread is not None:
            thread.join(timeout)

    def start(self, spec):
        version = spec['version']
        with self._lock:
            phase = self._state.get('phase')
            if self._state.get('version') == version and phase == 'ready':
                # Keep an already verified package instead of downloading it again.
                if (self._directory / UPDATE_FILENAME.format(version=version)).is_file():
                    return {'success': True}
            elif phase == 'downloading':
                if self._state.get('version') == version:
                    return {'success': True}
                return {'success': False, 'error': 'busy'}
        # A just-cancelled run may still be closing its part file; let it finish so two
        # threads never write the same file.
        running = self._thread
        if running is not None and running.is_alive() and running is not threading.current_thread():
            running.join(3.0)
            if running.is_alive():
                return {'success': False, 'error': 'busy'}
        with self._lock:
            if self._state.get('phase') == 'downloading':
                return {'success': False, 'error': 'busy'}
            self._cancel.clear()
            self._state = {'phase': 'downloading', 'progress': 0.0, 'version': version}
        try:
            self._directory.mkdir(parents=True, exist_ok=True)
            self._discard_other_versions(version)
        except OSError as error:
            self._fail(version, 'download-failed')
            self._logger.error('Cannot prepare update directory %s: %s', self._directory, error)
            return {'success': False, 'error': str(error)}
        self._logger.info('Downloading update %s', version)
        self._thread = threading.Thread(target=self._run, args=(spec,), name=f'update-{version}', daemon=True)
        self._thread.start()
        return {'success': True}

    def cancel(self):
        self._cancel.set()
        with self._lock:
            if self._state.get('phase') == 'downloading':
                self._state = {'phase': 'idle', 'progress': 0.0}
        return {'success': True}

    def _discard_other_versions(self, version):
        keep = UPDATE_FILENAME.format(version=version)
        for path in self._directory.iterdir():
            name = path.name
            if not name.startswith('UkuFurigana-v') or not (name.endswith('.exe') or name.endswith('.exe.part')):
                continue
            if name in (keep, keep + '.part'):
                continue
            try:
                path.unlink()
            except OSError:
                pass

    def _fail(self, version, error):
        with self._lock:
            self._state = {'phase': 'error', 'progress': 0.0, 'version': version, 'error': error}

    def _discard(self, path):
        try:
            path.unlink(missing_ok=True)
        except OSError:
            pass

    def _run(self, spec):
        version = spec['version']
        final_path = self._directory / UPDATE_FILENAME.format(version=version)
        partial_path = final_path.with_name(final_path.name + '.part')
        total = spec['size']
        received = [0]

        def on_progress(count):
            received[0] += count
            with self._lock:
                if self._state.get('phase') == 'downloading':
                    self._state['progress'] = min(1.0, received[0] / total)

        urls = [spec['url']]
        if spec.get('mirrorUrl'):
            urls.append(spec['mirrorUrl'])
        failure = None
        for url in urls:
            if self._cancel.is_set():
                failure = None
                break
            received[0] = 0
            with self._lock:
                if self._state.get('phase') == 'downloading':
                    self._state['progress'] = 0.0
            try:
                self._fetch(url, partial_path, on_progress, self._cancel.is_set)
                failure = None
                break
            except UpdateCancelled:
                failure = 'cancelled'
                break
            except Exception as error:
                failure = 'download-failed'
                self._logger.warning('Update download failed (%s): %s', url, error)
                self._discard(partial_path)

        if failure == 'cancelled' or self._cancel.is_set():
            self._discard(partial_path)
            self._logger.info('Update download cancelled')
            with self._lock:
                if self._state.get('phase') == 'downloading':
                    self._state = {'phase': 'idle', 'progress': 0.0}
            return
        if failure is not None:
            self._discard(partial_path)
            self._logger.error('Update download failed for %s', version)
            self._fail(version, failure)
            return

        try:
            digest = file_sha256(partial_path)
        except OSError as error:
            self._discard(partial_path)
            self._logger.error('Cannot read downloaded update: %s', error)
            self._fail(version, 'download-failed')
            return
        if digest != spec['sha256']:
            self._discard(partial_path)
            self._logger.error('Update checksum mismatch for %s', version)
            self._fail(version, 'checksum-mismatch')
            return
        try:
            valid_package = has_mz_header(partial_path)
        except OSError:
            valid_package = False
        if not valid_package:
            self._discard(partial_path)
            self._logger.error('Update for %s is not a Windows executable', version)
            self._fail(version, 'invalid-package')
            return
        try:
            os.replace(partial_path, final_path)
        except OSError as error:
            self._discard(partial_path)
            self._logger.error('Cannot store update: %s', error)
            self._fail(version, 'download-failed')
            return
        with self._lock:
            self._state = {'phase': 'ready', 'progress': 1.0, 'version': version}
        self._logger.info('Update %s verified and ready at %s', version, final_path)


class Api:
    def __init__(self, data_dir=None):
        self._window = None
        self._pixiv = DesktopPixivSession(self._pixiv_changed)
        # The HTTP port changes on every launch, so browser localStorage alone
        # cannot retain corrections. Store them outside the temporary EXE bundle.
        root = Path(data_dir) if data_dir else default_data_dir()
        self._logs_dir = root / 'logs'
        self._updates_dir = root / 'updates'
        self._downloader = UpdateDownloader(self._updates_dir)
        self._update_logger = logging.getLogger('uku.update')
        self._corrections_path = root / 'corrections.json'
        self._database_path = root / 'corrections-v2.json'
        self._library_path = root / 'library-v1.json'
        self._telemetry_path = root / 'telemetry-preferences.json'
        self._corrections_lock = threading.Lock()
        self._library_lock = threading.Lock()
        self._telemetry_lock = threading.Lock()
        self._book_storage = DesktopBookStorage(root)

    def load_corrections(self):
        with self._corrections_lock:
            if not self._corrections_path.exists():
                return {}
            with self._corrections_path.open(encoding='utf-8') as handle:
                data = json.load(handle)
            return data if isinstance(data, dict) else {}

    def save_corrections(self, data):
        try:
            if not isinstance(data, dict):
                return {'success': False, 'error': 'Invalid correction data'}
            with self._corrections_lock:
                self._corrections_path.parent.mkdir(parents=True, exist_ok=True)
                temporary = self._corrections_path.with_suffix('.tmp')
                with temporary.open('w', encoding='utf-8') as handle:
                    json.dump(data, handle, ensure_ascii=False)
                os.replace(temporary, self._corrections_path)
            return {'success': True}
        except Exception as error:
            return {'success': False, 'error': str(error)}

    def load_correction_database(self):
        with self._corrections_lock:
            path = self._database_path if self._database_path.exists() else self._corrections_path
            if not path.exists():
                return {'version': 2, 'glossary': {}, 'scripts': {}}
            with path.open(encoding='utf-8') as handle:
                data = json.load(handle)
            if not isinstance(data, dict):
                raise ValueError('Invalid correction database; original file retained')
            return data

    def save_correction_database(self, data):
        try:
            if not isinstance(data, dict) or data.get('version') != 2 or not isinstance(data.get('scripts'), dict) or not isinstance(data.get('glossary'), dict):
                return {'success': False, 'error': 'Invalid v2 correction database'}
            with self._corrections_lock:
                # Validate existing files before replacing: corrupt data must stay recoverable.
                for path in (self._database_path, self._corrections_path):
                    if path.exists():
                        with path.open(encoding='utf-8') as handle:
                            json.load(handle)
                self._database_path.parent.mkdir(parents=True, exist_ok=True)
                temporary = self._database_path.with_suffix('.tmp')
                with temporary.open('w', encoding='utf-8') as handle:
                    json.dump(data, handle, ensure_ascii=False)
                    handle.flush()
                    os.fsync(handle.fileno())
                os.replace(temporary, self._database_path)
            return {'success': True}
        except Exception as error:
            return {'success': False, 'error': str(error)}

    def load_library_database(self):
        """Return the persisted library, or None so the frontend can seed starter books.

        Version 1 files are returned as stored; the frontend migrates them and saves version 2.
        """
        with self._library_lock:
            if not self._library_path.exists():
                return None
            with self._library_path.open(encoding='utf-8') as handle:
                data = json.load(handle)
            if not isinstance(data, dict) or data.get('version') not in LIBRARY_VERSIONS or not isinstance(data.get('books'), dict):
                raise ValueError('Invalid library database; original file retained')
            return data

    def save_library_database(self, data):
        try:
            if not isinstance(data, dict) or data.get('version') not in LIBRARY_VERSIONS or not isinstance(data.get('books'), dict):
                return {'success': False, 'error': 'Invalid library database'}
            with self._library_lock:
                # Validate the existing file before replacing: a corrupt library
                # must stay recoverable instead of being overwritten.
                if self._library_path.exists():
                    with self._library_path.open(encoding='utf-8') as handle:
                        json.load(handle)
                self._library_path.parent.mkdir(parents=True, exist_ok=True)
                temporary = self._library_path.with_suffix('.tmp')
                with temporary.open('w', encoding='utf-8') as handle:
                    json.dump(data, handle, ensure_ascii=False)
                    handle.flush()
                    os.fsync(handle.fileno())
                os.replace(temporary, self._library_path)
            return {'success': True}
        except Exception as error:
            return {'success': False, 'error': str(error)}

    def load_telemetry_preferences(self):
        """Anonymous install/visitor ids, kept outside the per-launch HTTP origin.

        The web bundle gets a random localhost port on every launch, so localStorage
        alone would count one installation as new each time.
        """
        with self._telemetry_lock:
            if not self._telemetry_path.exists():
                return {}
            with self._telemetry_path.open(encoding='utf-8') as handle:
                data = json.load(handle)
            if not isinstance(data, dict):
                return {}
            return {key: value for key, value in data.items() if isinstance(key, str) and isinstance(value, str)}

    def save_telemetry_preferences(self, data):
        try:
            if not isinstance(data, dict):
                return {'success': False, 'error': 'Invalid telemetry preferences'}
            if not all(isinstance(key, str) and isinstance(value, str) for key, value in data.items()):
                return {'success': False, 'error': 'Invalid telemetry preferences'}
            with self._telemetry_lock:
                self._telemetry_path.parent.mkdir(parents=True, exist_ok=True)
                temporary = self._telemetry_path.with_suffix('.tmp')
                with temporary.open('w', encoding='utf-8') as handle:
                    json.dump(data, handle, ensure_ascii=False)
                    handle.flush()
                    os.fsync(handle.fileno())
                os.replace(temporary, self._telemetry_path)
                try:
                    os.chmod(self._telemetry_path, 0o600)
                except OSError:
                    pass
            return {'success': True}
        except Exception as error:
            return {'success': False, 'error': str(error)}

    def set_window(self, window):
        self._window = window

    def _pixiv_changed(self):
        if self._window is not None:
            try:
                self._window.evaluate_js("window.dispatchEvent(new Event('uku-pixiv-account-change'))")
            except Exception:
                pass

    def pixiv_account_status(self):
        return self._pixiv.status()

    def pixiv_account_login(self):
        return self._pixiv.login()

    def pixiv_account_logout(self):
        return self._pixiv.logout()

    def get_log(self):
        """Tail of logs/uku.log so the feedback panel can show native errors."""
        return read_log_tail(self._logs_dir / LOG_FILENAME)

    def update_download(self, args):
        if sys.platform.startswith('linux'):
            return {'success': False, 'error': 'unsupported-platform'}
        try:
            spec = validate_update_args(args)
        except ValueError as error:
            return {'success': False, 'error': str(error)}
        try:
            result = self._downloader.start(spec)
        except Exception as error:
            self._update_logger.exception('Cannot start update download')
            return {'success': False, 'error': str(error)}
        self._update_logger.info('update_download(%s) -> %s', spec['version'], result)
        return result

    def update_state(self):
        try:
            return self._downloader.state()
        except Exception as error:
            return {'phase': 'error', 'progress': 0.0, 'error': str(error)}

    def update_cancel(self):
        try:
            return self._downloader.cancel()
        except Exception:
            return {'success': False}

    def update_apply(self):
        try:
            if sys.platform != 'win32':
                return {'success': False, 'error': 'unsupported-platform'}
            if not getattr(sys, 'frozen', False):
                return {'success': False, 'error': 'not-frozen'}
            if self._downloader.state().get('phase') != 'ready':
                return {'success': False, 'error': 'no-update'}
            package = self._downloader.package_path()
            if package is None or not package.is_file():
                return {'success': False, 'error': 'no-update'}
            current_exe = Path(sys.executable)
            script = self._updates_dir / APPLY_SCRIPT_NAME
            self._updates_dir.mkdir(parents=True, exist_ok=True)
            # Write bytes so Windows does not translate the CRLF line ends again.
            script.write_bytes(build_apply_script(os.getpid(), current_exe, package).encode('utf-8'))
            flags = 0
            flags |= getattr(subprocess, 'DETACHED_PROCESS', 0x00000008)
            flags |= getattr(subprocess, 'CREATE_NEW_PROCESS_GROUP', 0x00000200)
            subprocess.Popen(
                ['cmd', '/c', str(script)],
                creationflags=flags,
                close_fds=True,
                cwd=str(current_exe.parent),
                env=relaunch_environment(),
            )
            self._update_logger.info('Update helper started for %s', package)
            self._schedule_quit()
            return {'success': True}
        except Exception as error:
            self._update_logger.exception('Cannot apply update')
            return {'success': False, 'error': str(error)}

    def _schedule_quit(self, delay=0.5):
        def quit_app():
            window = self._window
            try:
                if window is not None:
                    window.destroy()
                    return
            except Exception:
                pass
            os._exit(0)

        threading.Timer(delay, quit_app).start()

    def save_file(self, filename, base64_data):
        """Open native Windows Save File Dialog and write base64 file data."""
        try:
            if not self._window:
                return {'success': False, 'error': 'Window not ready'}

            ext = os.path.splitext(filename)[1].lower()
            if ext == '.docx':
                file_types = ('Word Document (*.docx)', 'All files (*.*)')
            elif ext == '.srt':
                file_types = ('SubRip Subtitle (*.srt)', 'All files (*.*)')
            else:
                file_types = ('Text Document (*.txt)', 'All files (*.*)')

            file_path = self._window.create_file_dialog(
                webview.SAVE_DIALOG,
                save_filename=filename,
                file_types=file_types
            )

            if file_path:
                if isinstance(file_path, (list, tuple)):
                    if not file_path:
                        return {'success': False, 'error': 'Cancelled'}
                    file_path = file_path[0]

                raw_bytes = base64.b64decode(base64_data)
                with open(file_path, 'wb') as f:
                    f.write(raw_bytes)
                return {'success': True, 'path': file_path}
            else:
                return {'success': False, 'error': 'Cancelled'}
        except Exception as e:
            return {'success': False, 'error': str(e)}


def _write_startup_error(data_dir, message):
    candidates = [
        Path(os.path.dirname(sys.executable if getattr(sys, 'frozen', False) else __file__)) / 'error.log',
        Path(data_dir) / 'error.log',
    ]
    if sys.platform == 'darwin':
        candidates.reverse()
    for path in candidates:
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(message, encoding='utf-8')
            return
        except OSError:
            continue


def main():
    data_dir = default_data_dir()
    setup_logging(data_dir)
    install_exception_logging()
    logger = logging.getLogger('uku.app')
    logger.info('Starting Uku Furigana %s (data dir %s)', APP_VERSION, data_dir)
    if getattr(sys, 'frozen', False) and cleanup_stale_backup(sys.executable):
        logger.info('Removed leftover %s.old from a previous update', sys.executable)
    cleanup_update_dir(Path(data_dir) / 'updates')

    # Resolve static web assets directory
    web_dir = get_bundle_dir()

    if not os.path.exists(web_dir) or not os.path.isfile(os.path.join(web_dir, 'index.html')):
        logger.error('Static web build not found at: %s', web_dir)
        _write_startup_error(data_dir, f"Error: Static web build not found at: {web_dir}\n")
        sys.exit(1)

    # Pick a free port and start the embedded server
    port = get_free_port()
    ready_event = threading.Event()

    api = Api(data_dir)
    server_thread = threading.Thread(
        target=start_http_server,
        args=(web_dir, port, ready_event, api._pixiv),
        kwargs={'data_dir': data_dir},
        daemon=True,
    )
    server_thread.start()

    # Wait for the server thread to bind the port
    ready_event.wait(timeout=5)

    # Wait for the server to actually respond to HTTP requests
    if not wait_for_server(port, timeout=10):
        logger.error('HTTP server failed to start on port %s', port)
        _write_startup_error(data_dir, f"Error: HTTP server failed to start on port {port}\n")
        sys.exit(1)

    linux = sys.platform.startswith('linux')
    url = f"http://127.0.0.1:{port}/?desktop=1"
    if linux:
        url += '&update=manual'

    # Use PyWebView for a stable, dedicated application window with Native Save Dialog API bridge
    logger.info('Serving %s on port %s', web_dir, port)
    window = webview.create_window('浮く Uku Furigana', url, width=1280, height=830, js_api=api)
    api.set_window(window)
    api._pixiv.create_window(hidden=True)
    window.events.closed += api._pixiv.close
    # Test setup only: UKU_DEBUG_PORT opens WebView2's DevTools port so the update test can drive the page.
    debug_port = os.environ.get('UKU_DEBUG_PORT', '').strip()
    if debug_port.isdigit():
        webview.settings['REMOTE_DEBUGGING_PORT'] = int(debug_port)
    try:
        webview.start(gui='gtk' if linux else None, private_mode=False, storage_path=str(Path(data_dir) / 'webview'))
    finally:
        logger.info('Window closed, exiting')


if __name__ == '__main__':
    main()
