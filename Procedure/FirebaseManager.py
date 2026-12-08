import hashlib
import json
import logging
import sqlite3
import threading
import time
import uuid
from contextlib import closing
from pathlib import Path

import firebase_admin
from firebase_admin import credentials, db

logger = logging.getLogger(__name__)


UNIT_BY_INSTRUMENT = {'PID': 'ppb', 'TSI': 'mg/m³'}


class ProjectUnitError(ValueError):
    """A project cannot contain incomparable concentrations."""


def normalize_unit(unit):
    if not isinstance(unit, str):
        return None
    v = unit.strip().lower()
    if v == 'ppb':
        return 'ppb'
    if v in ('mg/m³', 'mg/m3', 'mg/m^3'):
        return 'mg/m³'
    return None


def measured_units(rows):
    units = set()
    for row in rows:
        if not isinstance(row, dict) or row.get('status') == 'Unmatched' or row.get('conc') is None:
            continue
        unit = normalize_unit(row.get('conc_unit'))
        if unit is None:
            raise ProjectUnitError('專案含濃度單位缺漏或未知的紀錄，請先確認原始資料。')
        units.add(unit)
    return units


def outbox_path(base_dir, url, project):
    scope = hashlib.sha256((url.rstrip('/') + '\n' + project).encode()).hexdigest()
    return Path(base_dir) / 'pending_uploads' / (scope + '.sqlite3')


def pending_units(base_dir, url, project):
    path = outbox_path(base_dir, url, project)
    if not path.exists():
        return set()
    with closing(sqlite3.connect(str(path), timeout=5)) as conn:
        return measured_units(json.loads(row[0]) for row in conn.execute('SELECT payload FROM pending'))


def check_project_unit(base_dir, url, project, unit, claim=False):
    """Check legacy history, durable local outbox and the shared project-unit lock.
    A failed read is not treated as an empty project. Claim only at Start/import.
    """
    expected = normalize_unit(unit)
    if expected is None:
        raise ProjectUnitError('只支援 PID (ppb) 或 TSI (mg/m³)。')
    root = db.reference(project, url=url)
    history = root.child('history').get()
    rows = history.values() if isinstance(history, dict) else (history or [])
    units = measured_units(rows) | pending_units(base_dir, url, project)
    lock = root.child('settings/measurement_unit')
    locked = lock.get()
    if locked is not None:
        normalized = normalize_unit(locked)
        if normalized is None:
            raise ProjectUnitError('專案濃度單位設定無效，請先確認原始資料。')
        units.add(normalized)
    if len(units) > 1 or (units and expected not in units):
        raise ProjectUnitError('同一專案不可混用 PID (ppb) 與 TSI (mg/m³)；請使用其他專案名稱或先整理既有資料。')
    if claim:
        def reserve(current):
            if current is not None and normalize_unit(current) != expected:
                raise ProjectUnitError('專案已鎖定其他濃度單位，請使用其他專案名稱。')
            return expected
        lock.transaction(reserve)
    return expected


class FirebaseManager:
    BATCH_SIZE = 50
    STOP_FLUSH_SEC = 8.0
    HTTP_TIMEOUT_SEC = 5.0

    def __init__(self, key_path, db_url):
        self.key_path = key_path
        self.db_url = db_url
        self.project_name = None
        self.data_queue = None  # retained for existing setup; Process uses durable enqueue()
        self.running = False
        self._path = None
        self._session = uuid.uuid4().hex
        self._wake = threading.Event()
        self._finish = threading.Event()
        self._lock = threading.Lock()
        self._backup_warning = ""
        self._state = ('connecting', '等待連線中...')
        self._exit = ('stopped', '使用者手動停止')
        self._stop_deadline = None
        self.final_status = None
        self.final_status_sent = False
        self._initialize_firebase()

    def _initialize_firebase(self):
        if not firebase_admin._apps:
            cred = credentials.Certificate(self.key_path)
            firebase_admin.initialize_app(cred, {'databaseURL': self.db_url,
                                                   'httpTimeout': self.HTTP_TIMEOUT_SEC})

    def _connect(self):
        conn = sqlite3.connect(str(self._path), timeout=5)
        conn.execute('PRAGMA synchronous=FULL')
        return conn

    def prepare(self, base_dir):
        """One durable outbox per database URL and project, independent of CSV files."""
        folder = Path(base_dir) / 'pending_uploads'
        folder.mkdir(parents=True, exist_ok=True)
        self._path = outbox_path(base_dir, self.db_url, self.project_name)
        with closing(self._connect()) as conn, conn:
            conn.execute('''CREATE TABLE IF NOT EXISTS pending (
                id INTEGER PRIMARY KEY AUTOINCREMENT, record_key TEXT UNIQUE NOT NULL,
                session TEXT NOT NULL, payload TEXT NOT NULL)''')

    def enqueue(self, data):
        """Commit before returning; no dependency on network or sender progress."""
        key = f'p{int(time.time() * 1000):013d}_{uuid.uuid4().hex}'
        payload = json.dumps(data, ensure_ascii=False, allow_nan=False, separators=(',', ':'))
        with closing(self._connect()) as conn, conn:
            conn.execute('INSERT INTO pending(record_key, session, payload) VALUES (?, ?, ?)',
                         (key, self._session, payload))
        self._wake.set()

    def pending_count(self):
        with closing(self._connect()) as conn:
            return conn.execute('SELECT COUNT(*) FROM pending').fetchone()[0]

    def _batch(self):
        with closing(self._connect()) as conn:
            return conn.execute('SELECT id, record_key, session, payload FROM pending ORDER BY id LIMIT ?',
                                (self.BATCH_SIZE,)).fetchall()

    def _ack(self, batch):
        with closing(self._connect()) as conn, conn:
            conn.executemany('DELETE FROM pending WHERE id = ?', [(row[0],) for row in batch])

    @staticmethod
    def _state_from(d_status):
        return {
            'Connecting': ('connecting', '等待連線中...'),
            'Stopping': ('connecting', '正在停止，完成尾端濃度配對...'),
            'Conc Lost': ('conc_lost', 'Conc 連線失敗'),
            'GPS Lost': ('gps_lost', 'GPS 連線失敗'),
            'V': ('gps_lost', 'GPS 連線失敗'),
            'All Lost': ('all_lost', 'GPS 和 Conc 皆連線失敗'),
        }.get(d_status, ('active', '連線成功'))

    def set_state(self, d_status):
        state = self._state_from(d_status)
        with self._lock:
            if state == self._state or self._finish.is_set():
                return
            self._state = state
        self._wake.set()

    def set_backup_warning(self, message):
        """Separate backup health from sensor connection status; no network call here."""
        with self._lock:
            self._backup_warning = message
        self._wake.set()

    def finish(self, reason='stopped'):
        """Called only after acquisition/merger has finished writing its tail."""
        with self._lock:
            if self._finish.is_set():
                return
            self._exit = {
                'stopped': ('stopped', '使用者手動停止'),
                'timeout': ('timeout', '儀器逾時停止，請重新開始'),
                'error': ('stopped', '本機資料處理異常，請檢查日誌'),
            }[reason]
            self._stop_deadline = time.monotonic() + self.STOP_FLUSH_SEC
            self._finish.set()
        self._wake.set()

    def stop(self):
        self.finish()

    def run(self):
        """Single sender. Network calls never hold a SQLite connection/transaction.
        Acknowledged batches alone are deleted; retry uses the identical history keys.
        """
        self.running = True
        last_sent_state = None
        last_sent_warning = None
        last_warn = float('-inf')
        try:
            root = db.reference(self.project_name, url=self.db_url)
            while True:
                self._wake.clear()
                with self._lock:
                    finishing = self._finish.is_set()
                    deadline = self._stop_deadline
                    state = self._state
                    backup_warning = self._backup_warning
                batch = self._batch()
                if finishing and (not batch or time.monotonic() >= deadline):
                    break
                updates = {}
                latest = None
                for _, key, session, payload in batch:
                    data = json.loads(payload)
                    updates[f'history/{key}'] = data
                    # Old-session replay restores history without overwriting current latest.
                    if session == self._session and data.get('status') == 'A':
                        latest = data
                if latest is not None:
                    updates['latest'] = latest
                # Never derive current device status from replayed/historical measurements.
                if not finishing and state != last_sent_state:
                    updates['status/state'], updates['status/message'] = state
                if not finishing and backup_warning != last_sent_warning:
                    updates['status/backup_warning'] = backup_warning
                if not updates:
                    self._wake.wait(0.25)
                    continue
                try:
                    root.update(updates)
                except Exception as exc:
                    now = time.monotonic()
                    if now - last_warn >= 10:
                        logger.warning('Firebase 同步失敗，待傳資料已保存在本機: %s', type(exc).__name__)
                        last_warn = now
                    if self._finish.is_set():
                        break
                    self._wake.wait(1.0)
                    continue
                if batch:
                    self._ack(batch)
                if 'status/state' in updates:
                    last_sent_state = state
                if 'status/backup_warning' in updates:
                    last_sent_warning = backup_warning
        except Exception:
            # Data is still on disk; surface errors instead of treating them as upload success.
            logger.exception('Firebase 同步程序異常')
            raise
        finally:
            self.running = False
            if self._finish.is_set():
                state, message = self._exit
                try:
                    pending = self.pending_count()
                    if pending:
                        message += f'；{pending} 筆待補傳（已存本機）'
                    logger.info('Firebase 停止：%s；待補傳 %s 筆', state, pending)
                    # Preserve the desired final status so the idle Controller can retry on reconnection.
                    self.final_status = {'state': state, 'message': message, 'backup_warning': self._backup_warning}
                    db.reference(f'{self.project_name}/status', url=self.db_url).update(self.final_status)
                    self.final_status_sent = True
                except Exception as exc:
                    logger.warning('無法回報停止狀態，請查看本機待傳資料及日誌: %s', type(exc).__name__)
